package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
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
)

const (
	StateUnpaired   = "unpaired"
	StatePairing    = "pairing"
	StateConnecting = "connecting"
	StateConnected  = "connected"
)

type ActiveGroup struct {
	JID  string `json:"jid"`
	Name string `json:"name"`
}

type ActiveChat struct {
	JID  string `json:"jid"`
	Kind string `json:"kind"`
	Name string `json:"name"`
}

type GroupSummary struct {
	JID          string `json:"jid"`
	Name         string `json:"name"`
	Participants int    `json:"participants"`
}

type CapacityInfo struct {
	Active int  `json:"active"`
	Max    int  `json:"max"`
	Full   bool `json:"full"`
}

type StatusSnapshot struct {
	State       string        `json:"state"`
	Connection  string        `json:"connection"`
	QR          string        `json:"qr,omitempty"`
	ActiveGroup *ActiveGroup  `json:"activeGroup,omitempty"`
	ActiveChats []ActiveChat  `json:"activeChats,omitempty"`
	ExpiresAt   int64         `json:"expiresAt,omitempty"`
	Capacity    *CapacityInfo `json:"capacity,omitempty"`
	Events      []string      `json:"events"`
}

// ControllerSession abstracts the WhatsApp client lifecycle so HTTP control routes are testable without live WhatsApp.
type ControllerSession interface {
	HasDevice() bool
	Identity() Identity
	Sender() Sender
	JoinedGroups(ctx context.Context) ([]*types.GroupInfo, error)
	GroupInfo(ctx context.Context, jid types.JID) (*types.GroupInfo, error)
	LIDLookup() LIDLookup
	DecryptPollVote(ctx context.Context, message *events.Message) (*waE2E.PollVoteMessage, error)
	StartPairing(ctx context.Context, onEvent func(any), onQR func(whatsmeow.QRChannelItem)) error
	ConnectExisting(ctx context.Context, onEvent func(any)) error
	Unlink(ctx context.Context) error
	Disconnect()
}

type whatsmeowSession struct {
	container *sqlstore.Container
	mu        sync.Mutex
	device    *store.Device
	client    *whatsmeow.Client
	onFail    func(error)
}

func newWhatsmeowSession(container *sqlstore.Container, device *store.Device, onFail func(error)) *whatsmeowSession {
	return &whatsmeowSession{container: container, device: device, onFail: onFail}
}

func (s *whatsmeowSession) HasDevice() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.device != nil && s.device.ID != nil
}

func (s *whatsmeowSession) ensureClientLocked(onEvent func(any)) *whatsmeow.Client {
	if s.client == nil {
		if s.device == nil {
			s.device = s.container.NewDevice()
		}
		client := whatsmeow.NewClient(s.device, Logger{module: "Client"})
		client.ManualHistorySyncDownload = true
		client.InitialAutoReconnect = true
		client.AutoReconnectHook = func(err error) bool {
			if AllowReconnect(client.AutoReconnectErrors) {
				return true
			}
			if s.onFail != nil {
				s.onFail(fmt.Errorf("gave up reconnecting after %d attempts: %w", client.AutoReconnectErrors, err))
			}
			return false
		}
		client.AddEventHandler(onEvent)
		s.client = client
	}
	return s.client
}

func (s *whatsmeowSession) Identity() Identity {
	s.mu.Lock()
	device := s.device
	s.mu.Unlock()
	if device == nil || device.ID == nil {
		return Identity{}
	}
	return Identity{PN: device.GetJID().ToNonAD(), LID: device.GetLID().ToNonAD()}
}

func (s *whatsmeowSession) Sender() Sender {
	return dynamicWhatsAppSender{session: s, connection: 3 * time.Minute}
}

type dynamicWhatsAppSender struct {
	session    *whatsmeowSession
	connection time.Duration
}

func (d dynamicWhatsAppSender) current() (WhatsApp, error) {
	d.session.mu.Lock()
	client := d.session.client
	d.session.mu.Unlock()
	if client == nil {
		return WhatsApp{}, errors.New("WhatsApp is not connected")
	}
	return WhatsApp{Client: client, Connection: d.connection}, nil
}

func (d dynamicWhatsAppSender) PrepareImage(ctx context.Context, png []byte, caption string) (Outgoing, error) {
	w, err := d.current()
	if err != nil {
		return nil, err
	}
	return w.PrepareImage(ctx, png, caption)
}

func (d dynamicWhatsAppSender) PreparePoll(ctx context.Context, name string, options []string) (Outgoing, error) {
	w, err := d.current()
	if err != nil {
		return nil, err
	}
	return w.PreparePoll(ctx, name, options)
}

func (d dynamicWhatsAppSender) PrepareText(ctx context.Context, text string) (Outgoing, error) {
	w, err := d.current()
	if err != nil {
		return nil, err
	}
	return w.PrepareText(ctx, text)
}

func (d dynamicWhatsAppSender) Send(ctx context.Context, conversation string, outgoing Outgoing) (string, error) {
	w, err := d.current()
	if err != nil {
		return "", err
	}
	return w.Send(ctx, conversation, outgoing)
}

func (s *whatsmeowSession) JoinedGroups(ctx context.Context) ([]*types.GroupInfo, error) {
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	if client == nil {
		return nil, errors.New("WhatsApp client unavailable")
	}
	return client.GetJoinedGroups(ctx)
}

func (s *whatsmeowSession) GroupInfo(ctx context.Context, jid types.JID) (*types.GroupInfo, error) {
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	if client == nil {
		return nil, errors.New("WhatsApp client unavailable")
	}
	return client.GetGroupInfo(ctx, jid)
}

func (s *whatsmeowSession) LIDLookup() LIDLookup {
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	if client == nil {
		return nil
	}
	return client.Store.LIDs
}

func (s *whatsmeowSession) DecryptPollVote(ctx context.Context, message *events.Message) (*waE2E.PollVoteMessage, error) {
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	if client == nil {
		return nil, errors.New("WhatsApp client unavailable")
	}
	return client.DecryptPollVote(ctx, message)
}

func (s *whatsmeowSession) StartPairing(ctx context.Context, onEvent func(any), onQR func(whatsmeow.QRChannelItem)) error {
	s.mu.Lock()
	client := s.ensureClientLocked(onEvent)
	s.mu.Unlock()
	codes, err := client.GetQRChannel(ctx)
	if err != nil {
		return err
	}
	go func() {
		for item := range codes {
			onQR(item)
		}
	}()
	return client.Connect()
}

func (s *whatsmeowSession) ConnectExisting(_ context.Context, onEvent func(any)) error {
	s.mu.Lock()
	client := s.ensureClientLocked(onEvent)
	s.mu.Unlock()
	return client.Connect()
}

func (s *whatsmeowSession) Unlink(ctx context.Context) error {
	s.mu.Lock()
	client := s.client
	device := s.device
	s.client = nil
	s.mu.Unlock()
	var errs []error
	if client != nil {
		if client.IsLoggedIn() {
			if err := client.Logout(ctx); err != nil {
				errs = append(errs, err)
			}
		}
		client.Disconnect()
	}
	if device != nil && device.ID != nil {
		if err := s.container.DeleteDevice(ctx, device); err != nil {
			errs = append(errs, err)
		}
	}
	s.mu.Lock()
	s.device = s.container.NewDevice()
	s.mu.Unlock()
	return errors.Join(errs...)
}

func (s *whatsmeowSession) Disconnect() {
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	if client != nil {
		client.Disconnect()
	}
}

type persistedChat struct {
	Info    ActiveChat
	Aliases []string
}

type activeGroupStore struct {
	db        *sql.DB
	sessionID string
}

func newActiveGroupStore(ctx context.Context, db *sql.DB) (*activeGroupStore, error) {
	if _, err := db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS truco_whatsapp_state (id INTEGER PRIMARY KEY CHECK (id = 1), group_jid TEXT NOT NULL, group_name TEXT NOT NULL)`); err != nil {
		return nil, fmt.Errorf("whatsapp state table: %w", err)
	}
	if _, err := db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS truco_whatsapp_chats (chat_jid TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, aliases_json TEXT NOT NULL)`); err != nil {
		return nil, fmt.Errorf("whatsapp chats table: %w", err)
	}
	if _, err := db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS truco_whatsapp_session_chats (session_id TEXT NOT NULL, chat_jid TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, aliases_json TEXT NOT NULL, PRIMARY KEY (session_id, chat_jid))`); err != nil {
		return nil, fmt.Errorf("whatsapp session chats table: %w", err)
	}
	return &activeGroupStore{db: db}, nil
}

func newScopedGroupStore(ctx context.Context, db *sql.DB, sessionID string) (*activeGroupStore, error) {
	store, err := newActiveGroupStore(ctx, db)
	if err != nil {
		return nil, err
	}
	store.sessionID = sessionID
	return store, nil
}

func clearAllScopedChats(ctx context.Context, db *sql.DB) error {
	if _, err := newActiveGroupStore(ctx, db); err != nil {
		return err
	}
	_, err := db.ExecContext(ctx, `DELETE FROM truco_whatsapp_session_chats`)
	return err
}

func (s *activeGroupStore) Load(ctx context.Context) (*ActiveGroup, error) {
	if s.sessionID != "" {
		return nil, nil
	}
	row := s.db.QueryRowContext(ctx, `SELECT group_jid, group_name FROM truco_whatsapp_state WHERE id = 1`)
	var g ActiveGroup
	if err := row.Scan(&g.JID, &g.Name); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &g, nil
}

func (s *activeGroupStore) Save(ctx context.Context, g ActiveGroup) error {
	if s.sessionID == "" {
		if _, err := s.db.ExecContext(ctx, `INSERT INTO truco_whatsapp_state (id, group_jid, group_name) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET group_jid = excluded.group_jid, group_name = excluded.group_name`, g.JID, g.Name); err != nil {
			return err
		}
	}
	return s.SaveChat(ctx, persistedChat{Info: ActiveChat{JID: g.JID, Kind: "group", Name: g.Name}, Aliases: []string{g.JID}})
}

func (s *activeGroupStore) LoadChats(ctx context.Context) ([]persistedChat, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if s.sessionID != "" {
		rows, err = s.db.QueryContext(ctx, `SELECT chat_jid, kind, name, aliases_json FROM truco_whatsapp_session_chats WHERE session_id = ? ORDER BY chat_jid`, s.sessionID)
	} else {
		rows, err = s.db.QueryContext(ctx, `SELECT chat_jid, kind, name, aliases_json FROM truco_whatsapp_chats ORDER BY chat_jid`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []persistedChat
	for rows.Next() {
		var c persistedChat
		var aliasesJSON string
		if err := rows.Scan(&c.Info.JID, &c.Info.Kind, &c.Info.Name, &aliasesJSON); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(aliasesJSON), &c.Aliases); err != nil {
			return nil, fmt.Errorf("decoding aliases for %s: %w", c.Info.JID, err)
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if s.sessionID == "" && len(out) == 0 {
		if legacy, err := s.Load(ctx); err != nil {
			return nil, err
		} else if legacy != nil {
			out = append(out, persistedChat{
				Info:    ActiveChat{JID: legacy.JID, Kind: "group", Name: legacy.Name},
				Aliases: []string{legacy.JID},
			})
		}
	}
	return out, nil
}

func (s *activeGroupStore) SaveChat(ctx context.Context, c persistedChat) error {
	rawAliases, err := json.Marshal(c.Aliases)
	if err != nil {
		return err
	}
	if s.sessionID != "" {
		_, err = s.db.ExecContext(ctx, `INSERT INTO truco_whatsapp_session_chats (session_id, chat_jid, kind, name, aliases_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id, chat_jid) DO UPDATE SET kind = excluded.kind, name = excluded.name, aliases_json = excluded.aliases_json`, s.sessionID, c.Info.JID, c.Info.Kind, c.Info.Name, string(rawAliases))
		return err
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO truco_whatsapp_chats (chat_jid, kind, name, aliases_json) VALUES (?, ?, ?, ?) ON CONFLICT(chat_jid) DO UPDATE SET kind = excluded.kind, name = excluded.name, aliases_json = excluded.aliases_json`, c.Info.JID, c.Info.Kind, c.Info.Name, string(rawAliases))
	return err
}

func (s *activeGroupStore) DeleteChat(ctx context.Context, chatJID string) error {
	if s.sessionID != "" {
		_, err := s.db.ExecContext(ctx, `DELETE FROM truco_whatsapp_session_chats WHERE session_id = ? AND chat_jid = ?`, s.sessionID, chatJID)
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM truco_whatsapp_chats WHERE chat_jid = ?`, chatJID); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM truco_whatsapp_state WHERE id = 1 AND group_jid = ?`, chatJID)
	return err
}

func (s *activeGroupStore) Clear(ctx context.Context) error {
	if s.sessionID != "" {
		_, err := s.db.ExecContext(ctx, `DELETE FROM truco_whatsapp_session_chats WHERE session_id = ?`, s.sessionID)
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM truco_whatsapp_chats`); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM truco_whatsapp_state WHERE id = 1`)
	return err
}

const (
	sessionGoodbyeText    = "Foi bom demais, pessoal! Deu minha hora no boteco — quando quiserem outra partida, é só parear de novo no lobby."
	chatStoppedText       = "Beleza, fechei a mesa por aqui! Quando quiserem outra, é só mandar /truco play."
	tableLimitReachedText = "Todas as mesas de WhatsApp do boteco estão ocupadas agora! Encerre uma com /truco parar ou aguarde liberar uma vaga."
)

type admittedChat struct {
	info      ActiveChat
	jid       types.JID
	aliases   []string
	groupLIDs map[types.JID]types.JID
}

// Controller manages SQLite session state, pairing, group/DM admission, keep-alive TTL, and message dispatch for the web lobby.
type Controller struct {
	session         ControllerSession
	store           *activeGroupStore
	channel         *Channel
	queue           *Queue
	status          *Status
	deliverer       *Deliverer
	baseCtx         context.Context
	sessionID       string
	publicHost      string
	operatorToken   string
	operatorCookie  string
	sessionTTL      time.Duration
	started         int64
	canAddTable     func() bool
	onConnectedHook func(pn string)
	onReleasedHook  func()

	mu           sync.Mutex
	state        string
	identity     Identity
	activeGroup  *ActiveGroup
	groupJID     types.JID
	groupLIDs    map[types.JID]types.JID
	chats        map[string]*admittedChat
	aliasToChat  map[string]string
	savedChats   []persistedChat
	admittedSelf bool
	selfPlayed   bool
	expiresAt    time.Time
	ttlTimer     *time.Timer
	pairCancel   context.CancelFunc
	inbox        chan *events.Message
}

func operatorCookieValue(token string) string {
	if token == "" {
		return ""
	}
	mac := hmac.New(sha256.New, []byte(token))
	_, _ = mac.Write([]byte("truco-whatsapp-operator-v1"))
	return hex.EncodeToString(mac.Sum(nil))
}

func parseSessionTTL(raw string) (time.Duration, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Hour, nil
	}
	if trimmed == "0" {
		return 0, nil
	}
	d, err := time.ParseDuration(trimmed)
	if err != nil {
		return 0, fmt.Errorf("invalid WHATSAPP_SESSION_TTL %q: %w", raw, err)
	}
	if d < 0 {
		return 0, fmt.Errorf("negative WHATSAPP_SESSION_TTL %q", raw)
	}
	return d, nil
}

func NewController(ctx context.Context, session ControllerSession, store *activeGroupStore, channel *Channel, status *Status, sender Sender, publicOrigin string, operatorToken string, sessionTTL time.Duration) (*Controller, error) {
	savedGroup, err := store.Load(ctx)
	if err != nil {
		return nil, err
	}
	savedChats, err := store.LoadChats(ctx)
	if err != nil {
		return nil, err
	}
	if sender == nil {
		sender = session.Sender()
	}
	trimmedToken := strings.TrimSpace(operatorToken)
	c := &Controller{
		session:        session,
		store:          store,
		channel:        channel,
		queue:          NewQueue(),
		status:         status,
		baseCtx:        ctx,
		publicHost:     normalizeOrigin(publicOrigin),
		operatorToken:  trimmedToken,
		operatorCookie: operatorCookieValue(trimmedToken),
		sessionTTL:     sessionTTL,
		started:        time.Now().Unix(),
		state:          StateUnpaired,
		activeGroup:    savedGroup,
		groupLIDs:      make(map[types.JID]types.JID),
		chats:          make(map[string]*admittedChat),
		aliasToChat:    make(map[string]string),
		savedChats:     savedChats,
		inbox:          make(chan *events.Message, 1024),
	}
	c.deliverer = &Deliverer{
		Channel: channel,
		Sender:  sender,
		Self:    c.self,
		Record:  status.Record,
	}
	if session.HasDevice() {
		c.state = StateConnecting
		c.status.SetConnection("Connecting")
	} else {
		c.status.SetConnection("Not linked")
	}
	go c.dispatchLoop(ctx)
	go c.watchQueue(ctx)
	return c, nil
}

func (c *Controller) ConnectOnBoot() error {
	c.mu.Lock()
	shouldConnect := c.state == StateConnecting && c.session.HasDevice()
	c.mu.Unlock()
	if !shouldConnect {
		return nil
	}
	return c.session.ConnectExisting(c.baseCtx, c.handleEvent)
}

func (c *Controller) conversationKey(chatJID string) string {
	return NamespaceConversation(c.sessionID, chatJID)
}

func (c *Controller) hasExtraTableGuardLocked() bool {
	return len(c.chats) > 0 || c.selfPlayed
}

func (c *Controller) allowExtraTable(alreadyActive bool) bool {
	if alreadyActive || c.canAddTable == nil {
		return true
	}
	c.mu.Lock()
	needsExtra := c.hasExtraTableGuardLocked()
	c.mu.Unlock()
	if !needsExtra {
		return true
	}
	return c.canAddTable()
}

func (c *Controller) ActiveTableCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == StateUnpaired {
		return 0
	}
	tables := len(c.chats)
	if c.selfPlayed {
		tables++
	}
	if tables < 1 {
		return 1
	}
	return tables
}

func (c *Controller) releaseCallback() {
	if c.onReleasedHook != nil {
		c.onReleasedHook()
	}
}

func (c *Controller) self() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.identity.PN.IsEmpty() {
		return ""
	}
	return c.conversationKey(c.identity.PN.String())
}

func (c *Controller) watchQueue(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case err := <-c.queue.Failed:
			if err != nil {
				c.status.Record("Queue error: " + err.Error())
			}
		}
	}
}

func (c *Controller) dispatchLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case message := <-c.inbox:
			c.receiveMessage(ctx, message)
		}
	}
}

func (c *Controller) handleEvent(event any) {
	if connection, ok := Classify(event); ok {
		c.status.SetConnection(connection.State)
		c.status.Record(connection.State + ".")
		if connection.Exit != "" {
			c.handleDisconnectExit(connection.State, connection.Exit)
			return
		}
		if connection.Ready {
			go c.onConnected()
		}
		return
	}
	if message, ok := event.(*events.Message); ok {
		select {
		case c.inbox <- message:
		default:
			c.status.Record("WhatsApp inbox full; dropped incoming message.")
		}
	}
}

func (c *Controller) sendText(ctx context.Context, conversation string, text string) error {
	outgoing, err := c.deliverer.Sender.PrepareText(ctx, text)
	if err != nil {
		return err
	}
	_, err = c.deliverer.Sender.Send(ctx, conversation, outgoing)
	return err
}

func (c *Controller) armSessionTTL() {
	if c.sessionTTL <= 0 {
		c.mu.Lock()
		if c.ttlTimer != nil {
			c.ttlTimer.Stop()
			c.ttlTimer = nil
		}
		c.expiresAt = time.Time{}
		c.mu.Unlock()
		return
	}
	c.mu.Lock()
	if c.ttlTimer != nil {
		c.ttlTimer.Stop()
	}
	c.expiresAt = time.Now().Add(c.sessionTTL)
	c.ttlTimer = time.AfterFunc(c.sessionTTL, c.expireSession)
	c.mu.Unlock()
}

func (c *Controller) expireSession() {
	c.mu.Lock()
	if c.state != StateConnected {
		c.mu.Unlock()
		return
	}
	seen := make(map[string]struct{}, len(c.chats)+1)
	var recipients []string
	for jid := range c.chats {
		if _, dup := seen[jid]; !dup {
			seen[jid] = struct{}{}
			recipients = append(recipients, jid)
		}
	}
	if c.selfPlayed && !c.identity.PN.IsEmpty() {
		selfStr := c.identity.PN.String()
		if _, dup := seen[selfStr]; !dup {
			recipients = append(recipients, selfStr)
		}
	}
	c.mu.Unlock()

	ctx, cancel := context.WithTimeout(c.baseCtx, 15*time.Second)
	defer cancel()
	sort.Strings(recipients)
	for _, recipient := range recipients {
		if err := c.sendText(ctx, recipient, sessionGoodbyeText); err != nil {
			c.status.Record("Goodbye notice failed: " + err.Error())
		}
	}
	c.status.Record("Session keep-alive limit reached; said goodbye and unlinked.")
	_ = c.Unlink(ctx)
}

func (c *Controller) handleDisconnectExit(stateText, exitReason string) {
	c.status.Record(exitReason)
	c.mu.Lock()
	cancel := c.pairCancel
	c.pairCancel = nil
	timer := c.ttlTimer
	c.ttlTimer = nil
	c.expiresAt = time.Time{}
	c.state = StateUnpaired
	c.identity = Identity{}
	c.admittedSelf = false
	c.selfPlayed = false
	c.groupJID = types.EmptyJID
	c.groupLIDs = make(map[types.JID]types.JID)
	c.activeGroup = nil
	c.chats = make(map[string]*admittedChat)
	c.aliasToChat = make(map[string]string)
	c.savedChats = nil
	c.mu.Unlock()
	if timer != nil {
		timer.Stop()
	}
	if cancel != nil {
		cancel()
	}
	_ = c.status.SetQR("")
	c.status.SetConnection(stateText)
	_ = c.store.Clear(c.baseCtx)
	_ = c.session.Unlink(c.baseCtx)
	c.releaseCallback()
}

func (c *Controller) onConnected() {
	id := c.session.Identity()
	if id.PN.IsEmpty() {
		c.status.Record("Connected without account identity.")
		return
	}
	if err := c.channel.Provision(c.baseCtx, c.conversationKey(id.PN.String()), "private", id.PN.String(), "linked-account"); err != nil {
		c.status.Record("Self-chat provision failed: " + err.Error())
		return
	}
	c.mu.Lock()
	c.identity = id
	c.admittedSelf = true
	c.state = StateConnected
	savedGroup := c.activeGroup
	savedChats := append([]persistedChat(nil), c.savedChats...)
	c.savedChats = nil
	c.mu.Unlock()
	_ = c.status.SetQR("")
	c.status.SetConnection("Connected")
	if c.onConnectedHook != nil {
		c.onConnectedHook(id.PN.String())
	}

	if len(savedChats) == 0 && savedGroup != nil && savedGroup.JID != "" {
		savedChats = []persistedChat{{
			Info:    ActiveChat{JID: savedGroup.JID, Kind: "group", Name: savedGroup.Name},
			Aliases: []string{savedGroup.JID},
		}}
	}
	for _, saved := range savedChats {
		switch saved.Info.Kind {
		case "dm":
			parsed, err := types.ParseJID(saved.Info.JID)
			if err != nil {
				c.status.Record("Saved chat invalid: " + err.Error())
				continue
			}
			if _, err := c.admitDirectChat(c.baseCtx, parsed, saved.Aliases...); err != nil {
				c.status.Record("Saved DM unavailable: " + err.Error())
			}
		default:
			if err := c.admitGroup(c.baseCtx, saved.Info.JID, false); err != nil {
				c.status.Record("Saved group unavailable: " + err.Error())
			}
		}
	}
	c.armSessionTTL()
	if uncertain, err := c.channel.Interrupted(c.baseCtx); err == nil && uncertain > 0 {
		c.status.Record(fmt.Sprintf("%d interrupted sends are uncertain.", uncertain))
	}
	c.drain(c.baseCtx, c.conversationKey(id.PN.String()))
	c.mu.Lock()
	chatJIDs := make([]string, 0, len(c.chats))
	for chatJID := range c.chats {
		chatJIDs = append(chatJIDs, chatJID)
	}
	c.mu.Unlock()
	sort.Strings(chatJIDs)
	for _, chatJID := range chatJIDs {
		c.drain(c.baseCtx, c.conversationKey(chatJID))
	}
}

func (c *Controller) drain(ctx context.Context, conversation string) <-chan struct{} {
	return c.queue.Run("send:"+conversation, func() error { return c.deliverer.Drain(ctx, conversation) })
}

func (c *Controller) lookupChat(chat types.JID) *admittedChat {
	bare := chat.ToNonAD().String()
	c.mu.Lock()
	defer c.mu.Unlock()
	if found, ok := c.chats[bare]; ok {
		return found
	}
	if canonical, ok := c.aliasToChat[bare]; ok {
		return c.chats[canonical]
	}
	return nil
}

func (c *Controller) removeAdmittedChat(ctx context.Context, conversation string) {
	c.mu.Lock()
	existing := c.chats[conversation]
	if existing != nil {
		delete(c.chats, conversation)
		for alias, target := range c.aliasToChat {
			if target == conversation {
				delete(c.aliasToChat, alias)
			}
		}
		if c.groupJID.String() == conversation {
			c.groupJID = types.EmptyJID
			c.groupLIDs = make(map[types.JID]types.JID)
		}
		if c.activeGroup != nil && c.activeGroup.JID == conversation {
			c.activeGroup = nil
		}
	}
	c.mu.Unlock()
	_ = c.channel.Revoke(ctx, c.conversationKey(conversation), "")
	_ = c.store.DeleteChat(ctx, conversation)
}

func (c *Controller) receiveMessage(ctx context.Context, message *events.Message) {
	c.mu.Lock()
	identity := c.identity
	admittedSelf := c.admittedSelf
	c.mu.Unlock()
	if !admittedSelf || identity.PN.IsEmpty() {
		return
	}

	chat := message.Info.Chat
	selfChat := identity.IsSelfChat(chat)
	content := ContentOf(message.Message)
	fromMe := message.Info.IsFromMe

	if fromMe && IsStopCommand(content, true) {
		if selfChat {
			c.mu.Lock()
			c.selfPlayed = false
			c.mu.Unlock()
			selfConv := c.conversationKey(identity.PN.String())
			_ = c.channel.Revoke(ctx, selfConv, "")
			_ = c.channel.Provision(ctx, selfConv, "private", identity.PN.String(), "linked-account")
			_ = c.sendText(ctx, identity.PN.String(), chatStoppedText)
			c.status.Record("Stopped self-chat.")
			return
		}
		if admitted := c.lookupChat(chat); admitted != nil {
			_ = c.sendText(ctx, admitted.info.JID, chatStoppedText)
			c.removeAdmittedChat(ctx, admitted.info.JID)
			c.status.Record(fmt.Sprintf("Stopped %s chat.", admitted.info.Kind))
		}
		return
	}

	var conversation, where string
	var groupLIDs map[types.JID]types.JID
	if selfChat {
		conversation, where = c.conversationKey(identity.PN.String()), "self-chat"
		if start := ChannelInput(content, fromMe, true); start != nil && start.Kind == "start" {
			c.mu.Lock()
			alreadySelf := c.selfPlayed
			c.mu.Unlock()
			if !c.allowExtraTable(alreadySelf) {
				_ = c.sendText(ctx, identity.PN.String(), tableLimitReachedText)
				return
			}
			c.mu.Lock()
			c.selfPlayed = true
			c.mu.Unlock()
		}
	} else if admitted := c.lookupChat(chat); admitted != nil {
		conversation, where, groupLIDs = c.conversationKey(admitted.info.JID), admitted.info.Kind, admitted.groupLIDs
	} else if fromMe {
		if start := ChannelInput(content, true, false); start != nil && start.Kind == "start" {
			if !c.allowExtraTable(false) {
				_ = c.sendText(ctx, chat.ToNonAD().String(), tableLimitReachedText)
				return
			}
			switch chat.Server {
			case types.GroupServer:
				info, err := c.session.GroupInfo(ctx, chat)
				if err != nil {
					c.status.Record("Group lookup failed: " + err.Error())
					return
				}
				admitted, err := c.admitGroupInfo(ctx, info, false)
				if err != nil {
					c.status.Record("Admit group failed: " + err.Error())
					return
				}
				conversation, where, groupLIDs = c.conversationKey(admitted.info.JID), "group", admitted.groupLIDs
			case types.DefaultUserServer, types.HiddenUserServer:
				admitted, err := c.admitDirectChat(ctx, chat)
				if err != nil {
					c.status.Record("Admit 1:1 chat failed: " + err.Error())
					return
				}
				conversation, where = c.conversationKey(admitted.info.JID), "dm"
			default:
				return
			}
		} else {
			return
		}
	} else {
		return
	}

	dispatchInboundMessage(
		ctx,
		conversation,
		where,
		selfChat,
		message,
		groupLIDs,
		c.session.LIDLookup(),
		c.session.DecryptPollVote,
		c.channel,
		c.queue,
		c.deliverer,
		c.status,
		func(err error) { c.status.Record(err.Error()) },
	)
}

func (c *Controller) Snapshot() StatusSnapshot {
	connection, qr, eventsList := c.status.Snapshot()
	c.mu.Lock()
	state := c.state
	var active *ActiveGroup
	if c.activeGroup != nil {
		copyGroup := *c.activeGroup
		active = &copyGroup
	}
	var chats []ActiveChat
	for _, entry := range c.chats {
		chats = append(chats, entry.info)
	}
	var expiresAt int64
	if !c.expiresAt.IsZero() {
		expiresAt = c.expiresAt.Unix()
	}
	c.mu.Unlock()
	sort.Slice(chats, func(i, j int) bool {
		if chats[i].Kind != chats[j].Kind {
			return chats[i].Kind < chats[j].Kind
		}
		return chats[i].JID < chats[j].JID
	})
	return StatusSnapshot{
		State:       state,
		Connection:  connection,
		QR:          qr,
		ActiveGroup: active,
		ActiveChats: chats,
		ExpiresAt:   expiresAt,
		Events:      eventsList,
	}
}

func (c *Controller) StartPair() (StatusSnapshot, error) {
	c.mu.Lock()
	switch c.state {
	case StateConnected, StatePairing, StateConnecting:
		c.mu.Unlock()
		return c.Snapshot(), nil
	}
	pairCtx, cancel := context.WithCancel(c.baseCtx)
	c.pairCancel = cancel
	c.state = StatePairing
	c.mu.Unlock()
	c.status.SetConnection("Generating pairing QR...")
	c.status.Record("Pairing requested.")

	err := c.session.StartPairing(pairCtx, c.handleEvent, func(item whatsmeow.QRChannelItem) {
		switch {
		case item.Event == whatsmeow.QRChannelEventCode:
			if qrErr := c.status.SetQR(item.Code); qrErr != nil {
				c.status.Record("QR encoding failed: " + qrErr.Error())
			}
		case item == whatsmeow.QRChannelSuccess:
			_ = c.status.SetQR("")
			c.status.SetConnection("Paired; connecting")
		default:
			c.status.Record(fmt.Sprintf("Pairing ended (%s).", item.Event))
			_ = c.status.SetQR("")
			c.mu.Lock()
			if c.state == StatePairing {
				c.state = StateUnpaired
			}
			c.pairCancel = nil
			c.mu.Unlock()
			c.status.SetConnection("Pairing expired; tap Connect to retry")
			c.session.Disconnect()
			c.releaseCallback()
		}
	})
	if err != nil {
		cancel()
		c.mu.Lock()
		c.pairCancel = nil
		c.state = StateUnpaired
		c.mu.Unlock()
		_ = c.status.SetQR("")
		c.status.SetConnection("Pairing failed")
		c.releaseCallback()
		return c.Snapshot(), err
	}
	return c.Snapshot(), nil
}

func (c *Controller) ListGroups(ctx context.Context) ([]GroupSummary, error) {
	c.mu.Lock()
	connected := c.state == StateConnected
	c.mu.Unlock()
	if !connected {
		return nil, &RefusalError{Path: "groups", Message: "WhatsApp is not connected"}
	}
	groups, err := c.session.JoinedGroups(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]GroupSummary, 0, len(groups))
	for _, g := range groups {
		if g == nil || g.JID.IsEmpty() {
			continue
		}
		out = append(out, GroupSummary{
			JID:          g.JID.String(),
			Name:         g.Name,
			Participants: len(g.Participants),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

func (c *Controller) recordAdmittedChat(entry *admittedChat) {
	c.mu.Lock()
	c.chats[entry.info.JID] = entry
	for _, alias := range entry.aliases {
		if alias != "" {
			c.aliasToChat[alias] = entry.info.JID
		}
	}
	c.aliasToChat[entry.info.JID] = entry.info.JID
	if entry.info.Kind == "group" {
		c.activeGroup = &ActiveGroup{JID: entry.info.JID, Name: entry.info.Name}
		c.groupJID = entry.jid
		c.groupLIDs = entry.groupLIDs
	}
	c.mu.Unlock()
}

func (c *Controller) admitDirectChat(ctx context.Context, chat types.JID, extraAliases ...string) (*admittedChat, error) {
	if existing := c.lookupChat(chat); existing != nil && existing.info.Kind == "dm" {
		return existing, nil
	}
	bare := chat.ToNonAD()
	canonicalStr, err := CanonicalSender(ctx, bare, nil, c.session.LIDLookup())
	if err != nil {
		return nil, err
	}
	canonicalJID, err := types.ParseJID(canonicalStr)
	if err != nil {
		canonicalJID = bare
		canonicalStr = bare.String()
	}
	seen := make(map[string]struct{})
	var aliases []string
	addAlias := func(a string) {
		a = strings.TrimSpace(a)
		if a == "" {
			return
		}
		if _, dup := seen[a]; !dup {
			seen[a] = struct{}{}
			aliases = append(aliases, a)
		}
	}
	addAlias(canonicalStr)
	addAlias(bare.String())
	for _, extra := range extraAliases {
		addAlias(extra)
	}
	senders := append([]string{"linked-account", "operator"}, aliases...)
	if err := c.channel.Provision(ctx, c.conversationKey(canonicalStr), "shared-hand", senders...); err != nil {
		return nil, err
	}
	name := canonicalJID.User
	if name == "" {
		name = canonicalStr
	}
	info := ActiveChat{JID: canonicalStr, Kind: "dm", Name: name}
	if err := c.store.SaveChat(ctx, persistedChat{Info: info, Aliases: aliases}); err != nil {
		return nil, err
	}
	entry := &admittedChat{info: info, jid: canonicalJID, aliases: aliases}
	c.recordAdmittedChat(entry)
	c.status.Record("Admitted 1:1 chat.")
	return entry, nil
}

func (c *Controller) admitGroupInfo(ctx context.Context, target *types.GroupInfo, startMatch bool) (*admittedChat, error) {
	if target == nil || target.JID.IsEmpty() {
		return nil, &RefusalError{Path: "start", Message: "group not found"}
	}
	groupLIDs := GroupLIDMap(target)
	rawParticipants := make([]string, 0, len(target.Participants))
	for _, p := range target.Participants {
		if !p.PhoneNumber.IsEmpty() {
			rawParticipants = append(rawParticipants, p.PhoneNumber.ToNonAD().String())
		} else if !p.JID.IsEmpty() {
			rawParticipants = append(rawParticipants, p.JID.ToNonAD().String())
		} else if !p.LID.IsEmpty() {
			rawParticipants = append(rawParticipants, p.LID.ToNonAD().String())
		}
	}
	normalized, err := NormalizeAdmittedSenders(ctx, rawParticipants, groupLIDs, c.session.LIDLookup())
	if err != nil {
		return nil, err
	}
	senders := append([]string{"linked-account", "operator"}, normalized...)
	groupStr := target.JID.ToNonAD().String()
	convKey := c.conversationKey(groupStr)
	if err := c.channel.Provision(ctx, convKey, "shared-hand", senders...); err != nil {
		return nil, err
	}
	if err := c.store.Save(ctx, ActiveGroup{JID: groupStr, Name: target.Name}); err != nil {
		return nil, err
	}
	entry := &admittedChat{
		info:      ActiveChat{JID: groupStr, Kind: "group", Name: target.Name},
		jid:       target.JID.ToNonAD(),
		aliases:   []string{groupStr},
		groupLIDs: groupLIDs,
	}
	c.recordAdmittedChat(entry)
	c.status.Record("Admitted group.")

	if startMatch {
		seq := c.started + time.Now().UnixNano()
		if _, err := c.channel.Receive(ctx, convKey, fmt.Sprintf("lobby-start-%d", seq), "operator", Input{Kind: "start", Scenario: "play"}); err != nil {
			return nil, err
		}
		<-c.drain(ctx, convKey)
	}
	return entry, nil
}

func (c *Controller) admitGroup(ctx context.Context, groupJID string, startMatch bool) error {
	groups, err := c.session.JoinedGroups(ctx)
	if err != nil {
		return fmt.Errorf("listing groups: %w", err)
	}
	var target *types.GroupInfo
	for _, g := range groups {
		if g != nil && g.JID.String() == groupJID {
			target = g
			break
		}
	}
	if target == nil {
		return &RefusalError{Path: "start", Message: fmt.Sprintf("group %s not found", groupJID)}
	}
	_, err = c.admitGroupInfo(ctx, target, startMatch)
	return err
}

func (c *Controller) StartGroup(ctx context.Context, groupJID string) (ActiveGroup, error) {
	c.mu.Lock()
	connected := c.state == StateConnected
	saved := c.activeGroup
	c.mu.Unlock()
	if !connected {
		return ActiveGroup{}, &RefusalError{Path: "start", Message: "WhatsApp is not connected"}
	}
	chosen := strings.TrimSpace(groupJID)
	if chosen == "" && saved != nil {
		chosen = saved.JID
	}
	if chosen == "" {
		return ActiveGroup{}, &RefusalError{Path: "start", Message: "groupJid is required"}
	}
	c.mu.Lock()
	_, alreadyAdmitted := c.chats[chosen]
	c.mu.Unlock()
	if !c.allowExtraTable(alreadyAdmitted) {
		return ActiveGroup{}, &RefusalError{Path: "start", Message: "Todas as mesas de WhatsApp estão ocupadas no momento"}
	}
	if err := c.admitGroup(ctx, chosen, true); err != nil {
		return ActiveGroup{}, err
	}
	c.mu.Lock()
	active := *c.activeGroup
	c.mu.Unlock()
	return active, nil
}

func (c *Controller) Unlink(ctx context.Context) error {
	c.mu.Lock()
	cancel := c.pairCancel
	c.pairCancel = nil
	timer := c.ttlTimer
	c.ttlTimer = nil
	c.expiresAt = time.Time{}
	identity := c.identity
	chatIDs := make([]string, 0, len(c.chats))
	for chatID := range c.chats {
		chatIDs = append(chatIDs, chatID)
	}
	c.state = StateUnpaired
	c.identity = Identity{}
	c.admittedSelf = false
	c.selfPlayed = false
	c.groupJID = types.EmptyJID
	c.groupLIDs = make(map[types.JID]types.JID)
	c.activeGroup = nil
	c.chats = make(map[string]*admittedChat)
	c.aliasToChat = make(map[string]string)
	c.savedChats = nil
	c.mu.Unlock()
	if timer != nil {
		timer.Stop()
	}
	if cancel != nil {
		cancel()
	}
	_ = c.status.SetQR("")
	c.status.SetConnection("Not linked")
	c.status.Record("Unlinked session.")
	for _, chatID := range chatIDs {
		_ = c.channel.Revoke(ctx, c.conversationKey(chatID), "")
	}
	if !identity.PN.IsEmpty() {
		_ = c.channel.Revoke(ctx, c.conversationKey(identity.PN.String()), "")
	}
	var errs []error
	if err := c.store.Clear(ctx); err != nil {
		errs = append(errs, err)
	}
	if err := c.session.Unlink(ctx); err != nil {
		errs = append(errs, err)
	}
	c.releaseCallback()
	return errors.Join(errs...)
}

func normalizeOrigin(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return ""
	}
	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host)
}

func requestOriginAllowed(r *http.Request, pinnedOrigin string) bool {
	origin := normalizeOrigin(r.Header.Get("Origin"))
	if origin == "" {
		return false
	}
	if pinnedOrigin != "" {
		return origin == pinnedOrigin
	}
	host := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Forwarded-Host")))
	if host == "" {
		host = strings.ToLower(strings.TrimSpace(r.Host))
	} else {
		host = strings.TrimSpace(strings.Split(host, ",")[0])
	}
	if host == "" {
		return false
	}
	protoHeader := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")))
	if protoHeader != "" {
		proto := strings.TrimSpace(strings.Split(protoHeader, ",")[0])
		return origin == proto+"://"+host
	}
	return origin == "https://"+host || origin == "http://"+host
}

func writeJSON(w http.ResponseWriter, statusCode int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(statusCode)
	_ = json.NewEncoder(w).Encode(payload)
}

const operatorCookieName = "truco-wa-operator"

func requestIsHTTPS(r *http.Request, pinnedOrigin string) bool {
	if strings.HasPrefix(pinnedOrigin, "https://") || r.TLS != nil {
		return true
	}
	protoHeader := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0]))
	return protoHeader == "https"
}

func (c *Controller) authorizeControl(r *http.Request) (authenticated bool, viaCookie bool) {
	if c.operatorToken == "" {
		return false, false
	}
	if auth := r.Header.Get("Authorization"); auth != "" {
		if token, ok := strings.CutPrefix(auth, "Bearer "); ok {
			if subtle.ConstantTimeCompare([]byte(strings.TrimSpace(token)), []byte(c.operatorToken)) == 1 {
				return true, false
			}
		}
	}
	if cookie, err := r.Cookie(operatorCookieName); err == nil && c.operatorCookie != "" {
		if subtle.ConstantTimeCompare([]byte(cookie.Value), []byte(c.operatorCookie)) == 1 {
			return true, true
		}
	}
	return false, false
}

func readJSONBody(r *http.Request) ([]byte, int, string) {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		return nil, http.StatusUnsupportedMediaType, "JSON content-type required"
	}
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, 8192+1))
	if err != nil {
		return nil, http.StatusBadRequest, "Failed reading request"
	}
	if len(rawBody) > 8192 {
		return nil, http.StatusRequestEntityTooLarge, "Request body too large"
	}
	return rawBody, 0, ""
}

func loadOrCreateOperatorToken(sessionDir string) (token string, source string, err error) {
	if env := strings.TrimSpace(os.Getenv("WHATSAPP_OPERATOR_TOKEN")); env != "" {
		return env, "WHATSAPP_OPERATOR_TOKEN", nil
	}
	tokenPath := filepath.Join(sessionDir, ".operator-token")
	raw, readErr := os.ReadFile(tokenPath)
	if readErr == nil {
		trimmed := strings.TrimSpace(string(raw))
		if trimmed == "" {
			return "", "", fmt.Errorf("empty operator token file %s", tokenPath)
		}
		return trimmed, tokenPath, nil
	}
	if !errors.Is(readErr, os.ErrNotExist) {
		return "", "", fmt.Errorf("reading operator token %s: %w", tokenPath, readErr)
	}
	var buf [32]byte
	if _, randErr := rand.Read(buf[:]); randErr != nil {
		return "", "", fmt.Errorf("generating operator token: %w", randErr)
	}
	generated := hex.EncodeToString(buf[:])
	if writeErr := os.WriteFile(tokenPath, []byte(generated+"\n"), 0o600); writeErr != nil {
		return "", "", fmt.Errorf("writing operator token %s: %w", tokenPath, writeErr)
	}
	return generated, tokenPath, nil
}

func (c *Controller) ControlHandler(basePath string) http.Handler {
	prefix := strings.TrimRight(basePath, "/")
	if prefix == "" {
		prefix = "/whatsapp"
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'self'")

		if r.URL.Path != prefix && !strings.HasPrefix(r.URL.Path, prefix+"/") {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Not found"})
			return
		}
		rel := strings.TrimPrefix(r.URL.Path, prefix)
		if r.Method == http.MethodGet && rel == "/health" {
			writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
			return
		}
		if c.operatorToken == "" {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "Operator authorization not configured"})
			return
		}
		if r.Method == http.MethodPost && rel == "/auth" {
			if !requestOriginAllowed(r, c.publicHost) {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "Same-origin request required"})
				return
			}
			rawBody, errStatus, errMsg := readJSONBody(r)
			if errStatus != 0 {
				writeJSON(w, errStatus, map[string]string{"error": errMsg})
				return
			}
			var body struct {
				Token string `json:"token"`
			}
			if len(strings.TrimSpace(string(rawBody))) > 0 {
				if err := json.Unmarshal(rawBody, &body); err != nil {
					writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Malformed JSON body"})
					return
				}
			}
			if subtle.ConstantTimeCompare([]byte(strings.TrimSpace(body.Token)), []byte(c.operatorToken)) != 1 {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Invalid operator token"})
				return
			}
			http.SetCookie(w, &http.Cookie{
				Name:     operatorCookieName,
				Value:    c.operatorCookie,
				Path:     prefix,
				HttpOnly: true,
				SameSite: http.SameSiteStrictMode,
				Secure:   requestIsHTTPS(r, c.publicHost),
			})
			writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
			return
		}

		isKnownRoute := (r.Method == http.MethodGet && (rel == "/status" || rel == "/groups")) ||
			(r.Method == http.MethodPost && (rel == "/pair" || rel == "/start" || rel == "/unlink"))
		if !isKnownRoute {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Not found"})
			return
		}

		authed, viaCookie := c.authorizeControl(r)
		if !authed {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Operator authorization required"})
			return
		}

		switch {
		case r.Method == http.MethodGet && rel == "/status":
			writeJSON(w, http.StatusOK, c.Snapshot())
		case r.Method == http.MethodGet && rel == "/groups":
			groups, err := c.ListGroups(r.Context())
			if err != nil {
				var refusal *RefusalError
				if errors.As(err, &refusal) {
					writeJSON(w, http.StatusConflict, map[string]string{"error": refusal.Message})
					return
				}
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"groups": groups})
		case r.Method == http.MethodPost && (rel == "/pair" || rel == "/start" || rel == "/unlink"):
			if (viaCookie || r.Header.Get("Origin") != "") && !requestOriginAllowed(r, c.publicHost) {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "Same-origin request required"})
				return
			}
			rawBody, errStatus, errMsg := readJSONBody(r)
			if errStatus != 0 {
				writeJSON(w, errStatus, map[string]string{"error": errMsg})
				return
			}
			switch rel {
			case "/pair":
				snapshot, err := c.StartPair()
				if err != nil {
					writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
					return
				}
				writeJSON(w, http.StatusOK, snapshot)
			case "/start":
				var body struct {
					GroupJID string `json:"groupJid"`
				}
				if len(strings.TrimSpace(string(rawBody))) > 0 {
					if err := json.Unmarshal(rawBody, &body); err != nil {
						writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Malformed JSON body"})
						return
					}
				}
				active, err := c.StartGroup(r.Context(), body.GroupJID)
				if err != nil {
					var refusal *RefusalError
					if errors.As(err, &refusal) {
						writeJSON(w, http.StatusConflict, map[string]string{"error": refusal.Message})
						return
					}
					writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"ok": true, "activeGroup": active})
			case "/unlink":
				if err := c.Unlink(r.Context()); err != nil {
					writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"ok": true})
			}
		}
	})
}

func runServe(listen, basePath, sessionDir, runtimeOrigin, tokenFile string) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	db, container, err := openStore(ctx, sessionDir)
	if err != nil {
		return err
	}
	defer db.Close()
	defer container.Close()
	store.SetOSInfo("Truco Boteco", [3]uint32{0, 1, 0})

	// Browser session cookies are ephemeral per container boot, so purge stale
	// device rows and scoped chats left by an earlier runtime.
	if devices, err := container.GetAllDevices(ctx); err != nil {
		return fmt.Errorf("listing stale devices: %w", err)
	} else {
		for _, dev := range devices {
			if dev != nil && dev.ID != nil {
				_ = container.DeleteDevice(ctx, dev)
			}
		}
	}
	if err := clearAllScopedChats(ctx, db); err != nil {
		return err
	}

	sessionTTL, err := parseSessionTTL(os.Getenv("WHATSAPP_SESSION_TTL"))
	if err != nil {
		return err
	}
	maxTables, err := parseMaxTables(os.Getenv("WHATSAPP_MAX_TABLES"))
	if err != nil {
		return err
	}

	channel := NewChannel(runtimeOrigin, tokenFile)
	pool, err := NewPool(PoolConfig{
		BaseCtx:      ctx,
		DB:           db,
		Container:    container,
		Channel:      channel,
		PublicOrigin: os.Getenv("PUBLIC_ORIGIN"),
		SessionTTL:   sessionTTL,
		MaxTables:    maxTables,
	})
	if err != nil {
		return err
	}
	log.Printf("WhatsApp multi-session pool ready (maxTables=%d, sessionTTL=%s)", maxTables, sessionTTL)

	server := &http.Server{
		Addr:              listen,
		Handler:           pool.Handler(basePath),
		ReadHeaderTimeout: 5 * time.Second,
	}
	serverErr := make(chan error, 1)
	go func() {
		serverErr <- server.ListenAndServe()
	}()

	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		pool.Shutdown(shutdownCtx)
		return server.Shutdown(shutdownCtx)
	case err := <-serverErr:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}
