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

type GroupSummary struct {
	JID          string `json:"jid"`
	Name         string `json:"name"`
	Participants int    `json:"participants"`
}

type StatusSnapshot struct {
	State       string       `json:"state"`
	Connection  string       `json:"connection"`
	QR          string       `json:"qr,omitempty"`
	ActiveGroup *ActiveGroup `json:"activeGroup,omitempty"`
	Events      []string     `json:"events"`
}

// ControllerSession abstracts the WhatsApp client lifecycle so HTTP control routes are testable without live WhatsApp.
type ControllerSession interface {
	HasDevice() bool
	Identity() Identity
	Sender() Sender
	JoinedGroups(ctx context.Context) ([]*types.GroupInfo, error)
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

type activeGroupStore struct{ db *sql.DB }

func newActiveGroupStore(ctx context.Context, db *sql.DB) (*activeGroupStore, error) {
	if _, err := db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS truco_whatsapp_state (id INTEGER PRIMARY KEY CHECK (id = 1), group_jid TEXT NOT NULL, group_name TEXT NOT NULL)`); err != nil {
		return nil, fmt.Errorf("whatsapp state table: %w", err)
	}
	return &activeGroupStore{db: db}, nil
}

func (s *activeGroupStore) Load(ctx context.Context) (*ActiveGroup, error) {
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
	_, err := s.db.ExecContext(ctx, `INSERT INTO truco_whatsapp_state (id, group_jid, group_name) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET group_jid = excluded.group_jid, group_name = excluded.group_name`, g.JID, g.Name)
	return err
}

func (s *activeGroupStore) Clear(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM truco_whatsapp_state WHERE id = 1`)
	return err
}

// Controller manages SQLite session state, pairing, group selection, and message dispatch for the web lobby.
type Controller struct {
	session        ControllerSession
	store          *activeGroupStore
	channel        *Channel
	queue          *Queue
	status         *Status
	deliverer      *Deliverer
	baseCtx        context.Context
	publicHost     string
	operatorToken  string
	operatorCookie string
	started        int64

	mu           sync.Mutex
	state        string
	identity     Identity
	activeGroup  *ActiveGroup
	groupJID     types.JID
	groupLIDs    map[types.JID]types.JID
	admittedSelf bool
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

func NewController(ctx context.Context, session ControllerSession, store *activeGroupStore, channel *Channel, status *Status, sender Sender, publicOrigin string, operatorToken string) (*Controller, error) {
	savedGroup, err := store.Load(ctx)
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
		started:        time.Now().Unix(),
		state:          StateUnpaired,
		activeGroup:    savedGroup,
		groupLIDs:      make(map[types.JID]types.JID),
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

func (c *Controller) self() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.identity.PN.IsEmpty() {
		return ""
	}
	return c.identity.PN.String()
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

func (c *Controller) handleDisconnectExit(stateText, exitReason string) {
	c.status.Record(exitReason)
	c.mu.Lock()
	cancel := c.pairCancel
	c.pairCancel = nil
	c.state = StateUnpaired
	c.identity = Identity{}
	c.admittedSelf = false
	c.groupJID = types.EmptyJID
	c.groupLIDs = make(map[types.JID]types.JID)
	c.activeGroup = nil
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	_ = c.status.SetQR("")
	c.status.SetConnection(stateText)
	_ = c.store.Clear(c.baseCtx)
	_ = c.session.Unlink(c.baseCtx)
}

func (c *Controller) onConnected() {
	id := c.session.Identity()
	if id.PN.IsEmpty() {
		c.status.Record("Connected without account identity.")
		return
	}
	if err := c.channel.Provision(c.baseCtx, id.PN.String(), "private", id.PN.String(), "linked-account"); err != nil {
		c.status.Record("Self-chat provision failed: " + err.Error())
		return
	}
	c.mu.Lock()
	c.identity = id
	c.admittedSelf = true
	c.state = StateConnected
	saved := c.activeGroup
	c.mu.Unlock()
	_ = c.status.SetQR("")
	c.status.SetConnection("Connected")

	if saved != nil && saved.JID != "" {
		if err := c.admitGroup(c.baseCtx, saved.JID, false); err != nil {
			c.status.Record("Saved group unavailable: " + err.Error())
		}
	}
	if uncertain, err := c.channel.Interrupted(c.baseCtx); err == nil && uncertain > 0 {
		c.status.Record(fmt.Sprintf("%d interrupted sends are uncertain.", uncertain))
	}
	c.drain(c.baseCtx, id.PN.String())
	c.mu.Lock()
	groupStr := ""
	if !c.groupJID.IsEmpty() {
		groupStr = c.groupJID.String()
	}
	c.mu.Unlock()
	if groupStr != "" {
		c.drain(c.baseCtx, groupStr)
	}
}

func (c *Controller) drain(ctx context.Context, conversation string) <-chan struct{} {
	return c.queue.Run("send:"+conversation, func() error { return c.deliverer.Drain(ctx, conversation) })
}

func (c *Controller) receiveMessage(ctx context.Context, message *events.Message) {
	c.mu.Lock()
	identity := c.identity
	groupJID := c.groupJID
	groupLIDs := c.groupLIDs
	admittedSelf := c.admittedSelf
	c.mu.Unlock()
	if !admittedSelf || identity.PN.IsEmpty() {
		return
	}

	chat := message.Info.Chat
	selfChat := identity.IsSelfChat(chat)
	var conversation, where string
	switch {
	case selfChat:
		conversation, where = identity.PN.String(), "self-chat"
	case !groupJID.IsEmpty() && chat == groupJID:
		conversation, where = groupJID.String(), "group"
	default:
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
	c.mu.Unlock()
	return StatusSnapshot{
		State:       state,
		Connection:  connection,
		QR:          qr,
		ActiveGroup: active,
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
		return err
	}
	senders := append([]string{"linked-account", "operator"}, normalized...)
	groupStr := target.JID.String()
	if err := c.channel.Provision(ctx, groupStr, "shared-hand", senders...); err != nil {
		return err
	}
	active := ActiveGroup{JID: groupStr, Name: target.Name}
	if err := c.store.Save(ctx, active); err != nil {
		return err
	}
	c.mu.Lock()
	c.activeGroup = &active
	c.groupJID = target.JID
	c.groupLIDs = groupLIDs
	c.mu.Unlock()
	c.status.Record("Admitted group.")

	if startMatch {
		seq := c.started + time.Now().UnixNano()
		if _, err := c.channel.Receive(ctx, groupStr, fmt.Sprintf("lobby-start-%d", seq), "operator", Input{Kind: "start", Scenario: "play"}); err != nil {
			return err
		}
		<-c.drain(ctx, groupStr)
	}
	return nil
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
	identity := c.identity
	groupJID := c.groupJID
	c.state = StateUnpaired
	c.identity = Identity{}
	c.admittedSelf = false
	c.groupJID = types.EmptyJID
	c.groupLIDs = make(map[types.JID]types.JID)
	c.activeGroup = nil
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	_ = c.status.SetQR("")
	c.status.SetConnection("Not linked")
	c.status.Record("Unlinked session.")
	if !groupJID.IsEmpty() {
		_ = c.channel.Revoke(ctx, groupJID.String(), "")
	}
	if !identity.PN.IsEmpty() {
		_ = c.channel.Revoke(ctx, identity.PN.String(), "")
	}
	var errs []error
	if err := c.store.Clear(ctx); err != nil {
		errs = append(errs, err)
	}
	if err := c.session.Unlink(ctx); err != nil {
		errs = append(errs, err)
	}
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
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return err
	}
	stateStore, err := newActiveGroupStore(ctx, db)
	if err != nil {
		return err
	}
	store.SetOSInfo("Truco Boteco", [3]uint32{0, 1, 0})

	operatorToken, tokenSource, err := loadOrCreateOperatorToken(sessionDir)
	if err != nil {
		return err
	}
	log.Printf("WhatsApp control endpoints require operator authorization (%s)", tokenSource)

	status := &Status{Connection: "Connecting"}
	channel := NewChannel(runtimeOrigin, tokenFile)
	var controller *Controller
	session := newWhatsmeowSession(container, device, func(err error) {
		if controller != nil {
			controller.status.Record("Reconnect ended: " + err.Error())
		}
	})
	controller, err = NewController(ctx, session, stateStore, channel, status, nil, os.Getenv("PUBLIC_ORIGIN"), operatorToken)
	if err != nil {
		return err
	}
	if err := controller.ConnectOnBoot(); err != nil {
		return err
	}
	defer session.Disconnect()

	server := &http.Server{
		Addr:              listen,
		Handler:           controller.ControlHandler(basePath),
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
		return server.Shutdown(shutdownCtx)
	case err := <-serverErr:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}
