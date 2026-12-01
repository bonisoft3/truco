// Command whatsmeow is the Truco conversation's WhatsApp worker on a linked
// personal account, speaking the runtime's channel port (server.ts).
package main

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	_ "modernc.org/sqlite"
)

type Worker struct {
	client       *whatsmeow.Client
	channel      *Channel
	deliverer    *Deliverer
	queue        *Queue
	status       *Status
	groupName    string
	admitSenders []string
	start        bool
	started      int64
	fatal        chan error

	// Set once by admit, before ready closes.
	identity  Identity
	group     types.JID
	groupLIDs map[types.JID]types.JID
	admitted  []string
	ready     chan struct{}
	admitMu   sync.Mutex
	inbox     chan *events.Message
}

func (w *Worker) fail(err error) {
	select {
	case w.fatal <- err:
	default:
	}
}

func (w *Worker) self() string { return w.identity.PN.String() }

func (w *Worker) handle(event any) {
	if connection, ok := Classify(event); ok {
		w.status.SetConnection(connection.State)
		w.status.Record(connection.State + ".")
		if connection.Exit != "" {
			w.fail(errors.New(connection.Exit))
		}
		if connection.Ready {
			go w.connected()
		}
		return
	}
	if message, ok := event.(*events.Message); ok {
		select {
		case w.inbox <- message:
		default:
			w.fail(fmt.Errorf("whatsapp inbox full; refusing to drop message %s in %s", message.Info.ID, message.Info.Chat))
		}
	}
}

// connected admits the chats once, then drains every admitted outbox: parts
// may have become ready while the session was down.
func (w *Worker) connected() {
	ctx := context.Background()
	w.admitMu.Lock()
	defer w.admitMu.Unlock()
	if w.admitted == nil {
		if err := w.admit(ctx); err != nil {
			w.fail(err)
			return
		}
	}
	for _, conversation := range w.admitted {
		w.drain(ctx, conversation)
	}
}

// admit provisions self-chat and the selected group; that sends nothing.
func (w *Worker) admit(ctx context.Context) error {
	w.identity = Identity{PN: w.client.Store.GetJID().ToNonAD(), LID: w.client.Store.GetLID().ToNonAD()}
	if w.identity.PN.IsEmpty() {
		return errors.New("connected without an account identity")
	}
	if err := w.channel.Provision(ctx, w.self(), "private", w.self(), "linked-account"); err != nil {
		return err
	}
	admitted := []string{w.self()}
	if w.groupName != "" {
		groups, err := w.client.GetJoinedGroups(ctx)
		if err != nil {
			return fmt.Errorf("listing groups: %w", err)
		}
		groupInfo, err := SelectGroupInfo(groups, w.groupName)
		if err != nil {
			return err
		}
		w.group = groupInfo.JID
		w.groupLIDs = GroupLIDMap(groupInfo)
		normalizedAdmit, err := NormalizeAdmittedSenders(ctx, w.admitSenders, w.groupLIDs, w.client.Store.LIDs)
		if err != nil {
			return err
		}
		groupSenders := append([]string{"linked-account", "operator"}, normalizedAdmit...)
		if err := w.channel.Provision(ctx, w.group.String(), "shared-hand", groupSenders...); err != nil {
			return err
		}
		admitted = append(admitted, w.group.String())
		w.status.SetConnection("Connected — playing in the selected group and self-chat")
	} else {
		w.status.SetConnection("Connected — send /truco in Message yourself")
	}
	uncertain, err := w.channel.Interrupted(ctx)
	if err != nil {
		return err
	}
	if uncertain > 0 {
		w.status.Record(fmt.Sprintf("%d interrupted sends are uncertain; inspect /channel/status before resending.", uncertain))
	}
	w.admitted = admitted
	close(w.ready)
	if w.start && !w.group.IsEmpty() {
		group := w.group.String()
		w.queue.Run(group, func() error {
			if _, err := w.channel.Receive(ctx, group, fmt.Sprintf("launch-%d", w.started), "operator", Input{Kind: "start", Scenario: "wager"}); err != nil {
				return err
			}
			<-w.drain(ctx, group)
			return nil
		})
	}
	return nil
}

func (w *Worker) drain(ctx context.Context, conversation string) <-chan struct{} {
	return w.queue.Run("send:"+conversation, func() error { return w.deliverer.Drain(ctx, conversation) })
}

// dispatch reads messages in arrival order once chats are admitted; offline
// messages delivered right after connecting wait here instead of being dropped.
func (w *Worker) dispatch(ctx context.Context) {
	<-w.ready
	for message := range w.inbox {
		w.receive(ctx, message)
	}
}

func dispatchInboundMessage(
	ctx context.Context,
	conversation string,
	where string,
	selfChat bool,
	message *events.Message,
	groupLIDs map[types.JID]types.JID,
	lids LIDLookup,
	decryptVote func(context.Context, *events.Message) (*waE2E.PollVoteMessage, error),
	channel *Channel,
	queue *Queue,
	deliverer *Deliverer,
	status *Status,
	onFail func(error),
) {
	fromMe := message.Info.IsFromMe
	var input *Input
	if update := message.Message.GetPollUpdateMessage(); update != nil {
		vote, err := decryptVote(ctx, message)
		if errors.Is(err, whatsmeow.ErrOriginalMessageSecretNotFound) {
			status.Record(fmt.Sprintf("Poll vote in %s on a poll this session did not send; ignored.", where))
			return
		}
		if err != nil {
			status.Record(fmt.Sprintf("Poll vote in %s could not be decrypted; ignored.", where))
			return
		}
		input = PollInput(update.GetPollCreationMessageKey().GetID(), vote)
	} else {
		content := ContentOf(message.Message)
		if content.InvalidReply {
			status.Record("Malformed button reply ignored; game unchanged.")
			return
		}
		input = ChannelInput(content, fromMe, selfChat && fromMe)
	}
	// Redelivered and offline messages are admitted: the runtime records each
	// message ID once, and an old screen's choices are stale.
	if input == nil {
		status.Record(fmt.Sprintf("Message in %s (fromMe=%t) asks nothing of the game.", where, fromMe))
		return
	}
	sender := "linked-account"
	if !fromMe {
		var err error
		sender, err = CanonicalSender(ctx, message.Info.Sender, groupLIDs, lids)
		if err != nil {
			onFail(fmt.Errorf("resolving sender %s: %w", message.Info.Sender, err))
			return
		}
	}
	id := message.Info.ID
	queue.Run(conversation, func() error {
		answer, err := channel.Receive(ctx, conversation, id, sender, *input)
		if err != nil {
			var refusal *RefusalError
			if errors.As(err, &refusal) {
				status.Record(fmt.Sprintf("Refused %s in %s from %s: %s.", input.Kind, where, sender, refusal.Message))
				return nil
			}
			return err
		}
		status.Record(fmt.Sprintf("Input %s in %s: %s.", input.Kind, where, answer.Outcome))
		<-queue.Run("send:"+conversation, func() error { return deliverer.Drain(ctx, conversation) })
		return nil
	})
}

func (w *Worker) receive(ctx context.Context, message *events.Message) {
	chat := message.Info.Chat
	selfChat := w.identity.IsSelfChat(chat)
	var conversation, where string
	switch {
	case selfChat:
		conversation, where = w.self(), "self-chat"
	case chat == w.group:
		conversation, where = w.group.String(), "group"
	default:
		return
	}
	dispatchInboundMessage(
		ctx,
		conversation,
		where,
		selfChat,
		message,
		w.groupLIDs,
		w.client.Store.LIDs,
		w.client.DecryptPollVote,
		w.channel,
		w.queue,
		w.deliverer,
		w.status,
		w.fail,
	)
}

func openStore(ctx context.Context, directory string) (*sql.DB, *sqlstore.Container, error) {
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return nil, nil, err
	}
	if err := os.Chmod(directory, 0o700); err != nil {
		return nil, nil, err
	}
	path := filepath.Join(directory, "whatsmeow.db")
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)")
	if err != nil {
		return nil, nil, err
	}
	container := sqlstore.NewWithDB(db, "sqlite", Logger{module: "Store"})
	if err := container.Upgrade(ctx); err != nil {
		db.Close()
		return nil, nil, fmt.Errorf("session store: %w", err)
	}
	return db, container, nil
}

func run() error {
	serve := flag.Bool("serve", false, "serve HTTP control endpoints for in-app QR pairing and group selection")
	listen := flag.String("listen", "127.0.0.1:8772", "HTTP listen address in --serve mode")
	basePath := flag.String("base-path", "/whatsapp", "HTTP base path in --serve mode")
	group := flag.String("group", "", "exact name of the one joined group to play in")
	admitCSV := flag.String("admit", os.Getenv("TRUCO_ADMIT_SENDERS"), "comma-separated WhatsApp sender JIDs admitted in the group binding")
	start := flag.Bool("start", false, "send a new table to the group on launch")
	pair := flag.Bool("pair", false, "show a pairing QR when the session is not linked")
	statusPort := flag.Int("status-port", 8772, "loopback port of the status and pairing page")
	session := flag.String("session", ".session", "directory of the session store")
	channelPort := os.Getenv("TRUCO_CHANNEL_PORT")
	if channelPort == "" {
		channelPort = "8767"
	}
	defaultRuntime := resolveRuntimeOrigin(os.Getenv("TRUCO_CONVERSATION_URL"), os.Getenv("PUBLIC_ORIGIN"), channelPort)
	runtimeOrigin := flag.String("runtime", defaultRuntime, "conversation runtime base URL (e.g. http://127.0.0.1:8767/conversation or https://<worker>.workers.dev/conversation)")
	tokenFile := flag.String("channel-token", "../.channel-token-"+channelPort, "the runtime's channel credential file (falls back to CONVERSATION_CHANNEL_TOKEN env var)")
	flag.Parse()

	// The session store holds the account's keys.
	syscall.Umask(0o077)
	if *serve {
		return runServe(*listen, *basePath, *session, *runtimeOrigin, *tokenFile)
	}

	var admitSenders []string
	for _, s := range strings.Split(*admitCSV, ",") {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			admitSenders = append(admitSenders, trimmed)
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	_, container, err := openStore(ctx, *session)
	if err != nil {
		return err
	}
	defer container.Close()
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return err
	}
	if device.ID == nil && !*pair {
		return errors.New("no linked session: run with --pair while the phone is at hand")
	}
	store.SetOSInfo("Truco experiment", [3]uint32{0, 1, 0})

	status := &Status{Connection: "Connecting"}
	host := fmt.Sprintf("127.0.0.1:%d", *statusPort)
	listener, err := net.Listen("tcp", host)
	if err != nil {
		return err
	}
	server := &http.Server{Handler: status.Handler(host), ReadHeaderTimeout: 5 * time.Second}
	serverFailed := make(chan error, 1)
	go func() { serverFailed <- server.Serve(listener) }()
	defer server.Close()
	log.Printf("Status and pairing: http://%s", host)

	client := whatsmeow.NewClient(device, Logger{module: "Client"})
	// History is not read; WhatsApp's redelivered and offline messages are.
	client.ManualHistorySyncDownload = true
	client.InitialAutoReconnect = true
	worker := &Worker{client: client, channel: NewChannel(*runtimeOrigin, *tokenFile), queue: NewQueue(),
		status: status, groupName: *group, admitSenders: admitSenders, start: *start, started: time.Now().Unix(), fatal: make(chan error, 1),
		ready: make(chan struct{}), inbox: make(chan *events.Message, 1024)}
	worker.deliverer = &Deliverer{Channel: worker.channel, Sender: WhatsApp{Client: client, Connection: 3 * time.Minute},
		Self: worker.self, Record: status.Record}
	client.AutoReconnectHook = func(err error) bool {
		if AllowReconnect(client.AutoReconnectErrors) {
			return true
		}
		worker.fail(fmt.Errorf("gave up reconnecting after %d attempts: %w", client.AutoReconnectErrors, err))
		return false
	}
	client.AddEventHandler(worker.handle)
	go worker.dispatch(ctx)

	if device.ID == nil {
		codes, err := client.GetQRChannel(ctx)
		if err != nil {
			return err
		}
		go func() {
			for item := range codes {
				switch {
				case item.Event == whatsmeow.QRChannelEventCode:
					if err := status.SetQR(item.Code); err != nil {
						worker.fail(err)
					}
				case item == whatsmeow.QRChannelSuccess:
					if err := status.SetQR(""); err != nil {
						worker.fail(err)
					}
				default:
					worker.fail(fmt.Errorf("pairing ended (%s); run with --pair again", item.Event))
				}
			}
		}()
	}
	if err := client.Connect(); err != nil {
		return err
	}
	defer client.Disconnect()

	select {
	case <-ctx.Done():
		log.Print("Stopping.")
		return nil
	case err := <-worker.fatal:
		return err
	case err := <-worker.queue.Failed:
		return err
	case err := <-serverFailed:
		return err
	}
}

func resolveRuntimeOrigin(envRuntime, publicOrigin, channelPort string) string {
	if trimmed := strings.TrimSpace(envRuntime); trimmed != "" {
		return trimmed
	}
	if pub := strings.TrimRight(strings.TrimSpace(publicOrigin), "/"); pub != "" {
		return pub + "/conversation"
	}
	return "http://127.0.0.1:" + channelPort + "/conversation"
}

func main() {
	if err := run(); err != nil {
		log.Fatalf("whatsmeow worker: %v", err)
	}
}
