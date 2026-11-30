package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

type fakeControlSession struct {
	mu       sync.Mutex
	hasDev   bool
	identity Identity
	groups   []*types.GroupInfo
	onEvent  func(any)
	onQR     func(whatsmeow.QRChannelItem)
	unlinked bool
}

func (f *fakeControlSession) HasDevice() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.hasDev
}

func (f *fakeControlSession) Identity() Identity {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.identity
}

type noopSender struct{}

func (noopSender) PrepareImage(context.Context, []byte, string) (Outgoing, error) { return "img", nil }
func (noopSender) PreparePoll(context.Context, string, []string) (Outgoing, error) {
	return "poll", nil
}
func (noopSender) PrepareText(context.Context, string) (Outgoing, error) { return "txt", nil }
func (noopSender) Send(context.Context, string, Outgoing) (string, error) {
	return "wa-msg-1", nil
}

func (f *fakeControlSession) Sender() Sender {
	return noopSender{}
}

func (f *fakeControlSession) JoinedGroups(context.Context) ([]*types.GroupInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.groups, nil
}

func (f *fakeControlSession) LIDLookup() LIDLookup { return nil }

func (f *fakeControlSession) DecryptPollVote(context.Context, *events.Message) (*waE2E.PollVoteMessage, error) {
	return nil, nil
}

func (f *fakeControlSession) StartPairing(_ context.Context, onEvent func(any), onQR func(whatsmeow.QRChannelItem)) error {
	f.mu.Lock()
	f.onEvent = onEvent
	f.onQR = onQR
	f.mu.Unlock()
	onQR(whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "mock-qr-payload"})
	return nil
}

func (f *fakeControlSession) ConnectExisting(_ context.Context, onEvent func(any)) error {
	f.mu.Lock()
	f.onEvent = onEvent
	f.mu.Unlock()
	return nil
}

func (f *fakeControlSession) Unlink(context.Context) error {
	f.mu.Lock()
	f.hasDev = false
	f.unlinked = true
	f.mu.Unlock()
	return nil
}

func (f *fakeControlSession) Disconnect() {}

func TestControlHandlerLifecycleAndSecurityGates(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var calls []string
	var provisionedSenders []string
	runtimeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode channel request %s: %v", r.URL.Path, err)
		}
		calls = append(calls, r.URL.Path)
		switch r.URL.Path {
		case "/conversation/channel/provision":
			if raw, ok := body["senders"].([]any); ok {
				for _, item := range raw {
					if s, ok := item.(string); ok {
						provisionedSenders = append(provisionedSenders, s)
					}
				}
			}
			_, _ = w.Write([]byte(`{}`))
		case "/conversation/channel/interrupted":
			_, _ = w.Write([]byte(`{"uncertain":0}`))
		case "/conversation/channel/receive":
			_, _ = w.Write([]byte(`{"outcome":"applied","notice":"ok","input":"start"}`))
		case "/conversation/channel/deliveries":
			_, _ = w.Write([]byte(`{"deliveries":[]}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer runtimeSrv.Close()

	dir := t.TempDir()
	db, container, err := openStore(ctx, dir)
	if err != nil {
		t.Fatalf("openStore: %v", err)
	}
	defer db.Close()
	defer container.Close()

	stateStore, err := newActiveGroupStore(ctx, db)
	if err != nil {
		t.Fatalf("newActiveGroupStore: %v", err)
	}

	selfJID := types.NewJID("5511999999999", types.DefaultUserServer)
	groupJID := types.NewJID("120363000000000001", types.GroupServer)
	friendPN := types.NewJID("5511888888888", types.DefaultUserServer)
	friendLID := types.JID{User: "147800000000001", Server: types.HiddenUserServer}

	fake := &fakeControlSession{
		groups: []*types.GroupInfo{
			{
				JID:       groupJID,
				GroupName: types.GroupName{Name: "Truco do Bar"},
				Participants: []types.GroupParticipant{
					{JID: friendLID, PhoneNumber: friendPN, LID: friendLID},
				},
			},
		},
	}

	ctrl, err := NewController(
		ctx,
		fake,
		stateStore,
		NewChannel(runtimeSrv.URL+"/conversation", "", "test-token"),
		&Status{},
		noopSender{},
		"",
		"test-operator-token",
	)
	if err != nil {
		t.Fatalf("NewController: %v", err)
	}

	handler := ctrl.ControlHandler("/whatsapp")

	// Health stays public for platform liveness checks; control endpoints fail closed without auth.
	healthReq := httptest.NewRequest(http.MethodGet, "https://localhost:10374/whatsapp/health", nil)
	healthRec := httptest.NewRecorder()
	handler.ServeHTTP(healthRec, healthReq)
	if healthRec.Code != http.StatusOK {
		t.Fatalf("GET /health = %d, want 200", healthRec.Code)
	}

	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/whatsapp/status", ""},
		{http.MethodGet, "/whatsapp/groups", ""},
		{http.MethodPost, "/whatsapp/pair", "{}"},
		{http.MethodPost, "/whatsapp/start", `{"groupJid":"` + groupJID.String() + `"}`},
		{http.MethodPost, "/whatsapp/unlink", "{}"},
	} {
		req := httptest.NewRequest(tc.method, "https://localhost:10374"+tc.path, strings.NewReader(tc.body))
		req.Header.Set("Origin", "https://localhost:10374")
		if tc.method == http.MethodPost {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated %s %s = %d (%s), want 401", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// Wrong operator token is rejected; wrong origin on /auth is rejected; valid /auth mints HttpOnly cookie.
	badAuthReq := httptest.NewRequest(http.MethodPost, "https://localhost:10374/whatsapp/auth", strings.NewReader(`{"token":"wrong"}`))
	badAuthReq.Header.Set("Origin", "https://localhost:10374")
	badAuthReq.Header.Set("Content-Type", "application/json")
	badAuthRec := httptest.NewRecorder()
	handler.ServeHTTP(badAuthRec, badAuthReq)
	if badAuthRec.Code != http.StatusUnauthorized {
		t.Fatalf("POST /auth bad token = %d, want 401", badAuthRec.Code)
	}

	crossAuthReq := httptest.NewRequest(http.MethodPost, "https://localhost:10374/whatsapp/auth", strings.NewReader(`{"token":"test-operator-token"}`))
	crossAuthReq.Header.Set("Origin", "https://evil.example")
	crossAuthReq.Header.Set("Content-Type", "application/json")
	crossAuthRec := httptest.NewRecorder()
	handler.ServeHTTP(crossAuthRec, crossAuthReq)
	if crossAuthRec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin POST /auth = %d, want 403", crossAuthRec.Code)
	}

	authReq := httptest.NewRequest(http.MethodPost, "https://localhost:10374/whatsapp/auth", strings.NewReader(`{"token":"test-operator-token"}`))
	authReq.Header.Set("Origin", "https://localhost:10374")
	authReq.Header.Set("X-Forwarded-Proto", "https")
	authReq.Header.Set("Content-Type", "application/json")
	authRec := httptest.NewRecorder()
	handler.ServeHTTP(authRec, authReq)
	if authRec.Code != http.StatusOK {
		t.Fatalf("POST /auth = %d (%s), want 200", authRec.Code, authRec.Body.String())
	}
	cookies := authRec.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != operatorCookieName || !cookies[0].HttpOnly || !cookies[0].Secure || cookies[0].SameSite != http.SameSiteStrictMode {
		t.Fatalf("unexpected operator cookie: %+v", cookies)
	}
	opCookie := cookies[0]

	statusReq := httptest.NewRequest(http.MethodGet, "https://localhost:10374/whatsapp/status", nil)
	statusReq.AddCookie(opCookie)
	statusRec := httptest.NewRecorder()
	handler.ServeHTTP(statusRec, statusReq)
	if statusRec.Code != http.StatusOK {
		t.Fatalf("GET /status = %d (%s), want 200", statusRec.Code, statusRec.Body.String())
	}
	var snap StatusSnapshot
	if err := json.Unmarshal(statusRec.Body.Bytes(), &snap); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if snap.State != StateUnpaired {
		t.Fatalf("initial state = %q, want %q", snap.State, StateUnpaired)
	}

	// Cross-origin POST even with valid operator cookie is rejected with 403; GET /groups while unpaired returns 409.
	badOriginReq := httptest.NewRequest(http.MethodPost, "https://localhost:10374/whatsapp/pair", strings.NewReader("{}"))
	badOriginReq.AddCookie(opCookie)
	badOriginReq.Header.Set("Origin", "https://evil.example")
	badOriginReq.Header.Set("Content-Type", "application/json")
	badOriginRec := httptest.NewRecorder()
	handler.ServeHTTP(badOriginRec, badOriginReq)
	if badOriginRec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin POST /pair = %d, want 403", badOriginRec.Code)
	}

	groupsUnpaired := httptest.NewRequest(http.MethodGet, "https://localhost:10374/whatsapp/groups", nil)
	groupsUnpaired.AddCookie(opCookie)
	groupsUnpairedRec := httptest.NewRecorder()
	handler.ServeHTTP(groupsUnpairedRec, groupsUnpaired)
	if groupsUnpairedRec.Code != http.StatusConflict {
		t.Fatalf("GET /groups while unpaired = %d, want 409", groupsUnpairedRec.Code)
	}

	// Same-origin POST /pair with operator cookie enters pairing state and exposes QR code.
	pairReq := httptest.NewRequest(http.MethodPost, "https://localhost:10374/whatsapp/pair", strings.NewReader("{}"))
	pairReq.AddCookie(opCookie)
	pairReq.Header.Set("Origin", "https://localhost:10374")
	pairReq.Header.Set("Content-Type", "application/json")
	pairRec := httptest.NewRecorder()
	handler.ServeHTTP(pairRec, pairReq)
	if pairRec.Code != http.StatusOK {
		t.Fatalf("POST /pair = %d (%s), want 200", pairRec.Code, pairRec.Body.String())
	}
	if err := json.Unmarshal(pairRec.Body.Bytes(), &snap); err != nil {
		t.Fatalf("decode pair status: %v", err)
	}
	if snap.State != StatePairing || !strings.HasPrefix(snap.QR, "data:image/png;base64,") {
		t.Fatalf("unexpected pair snapshot: %+v", snap)
	}

	// Bearer token works without Origin header (operator CLI / automation path).
	bearerStatusReq := httptest.NewRequest(http.MethodGet, "https://localhost:10374/whatsapp/status", nil)
	bearerStatusReq.Header.Set("Authorization", "Bearer test-operator-token")
	bearerStatusRec := httptest.NewRecorder()
	handler.ServeHTTP(bearerStatusRec, bearerStatusReq)
	if bearerStatusRec.Code != http.StatusOK {
		t.Fatalf("bearer GET /status = %d, want 200", bearerStatusRec.Code)
	}

	// Simulate WhatsApp connection completion.
	fake.mu.Lock()
	fake.hasDev = true
	fake.identity = Identity{PN: selfJID}
	fake.mu.Unlock()
	ctrl.onConnected()

	groupsReq := httptest.NewRequest(http.MethodGet, "https://localhost:10374/whatsapp/groups", nil)
	groupsReq.AddCookie(opCookie)
	groupsRec := httptest.NewRecorder()
	handler.ServeHTTP(groupsRec, groupsReq)
	if groupsRec.Code != http.StatusOK {
		t.Fatalf("GET /groups = %d (%s), want 200", groupsRec.Code, groupsRec.Body.String())
	}

	// Start table in selected group, normalizing participant PN + persisting activeGroup.
	startReq := httptest.NewRequest(http.MethodPost, "https://localhost:10374/whatsapp/start", strings.NewReader(`{"groupJid":"`+groupJID.String()+`"}`))
	startReq.AddCookie(opCookie)
	startReq.Header.Set("Origin", "https://localhost:10374")
	startReq.Header.Set("Content-Type", "application/json")
	startRec := httptest.NewRecorder()
	handler.ServeHTTP(startRec, startReq)
	if startRec.Code != http.StatusOK {
		t.Fatalf("POST /start = %d (%s), want 200", startRec.Code, startRec.Body.String())
	}
	loaded, err := stateStore.Load(ctx)
	if err != nil || loaded == nil || loaded.JID != groupJID.String() || loaded.Name != "Truco do Bar" {
		t.Fatalf("persisted activeGroup = %+v (err=%v), want %s", loaded, err, groupJID.String())
	}
	if len(provisionedSenders) == 0 || provisionedSenders[len(provisionedSenders)-1] != friendPN.String() {
		t.Fatalf("expected friend PN admitted in provisioned senders, got %v", provisionedSenders)
	}

	// Unlink clears device, state, and returns to unpaired.
	unlinkReq := httptest.NewRequest(http.MethodPost, "https://localhost:10374/whatsapp/unlink", strings.NewReader("{}"))
	unlinkReq.AddCookie(opCookie)
	unlinkReq.Header.Set("Origin", "https://localhost:10374")
	unlinkReq.Header.Set("Content-Type", "application/json")
	unlinkRec := httptest.NewRecorder()
	handler.ServeHTTP(unlinkRec, unlinkReq)
	if unlinkRec.Code != http.StatusOK {
		t.Fatalf("POST /unlink = %d (%s), want 200", unlinkRec.Code, unlinkRec.Body.String())
	}
	if snap := ctrl.Snapshot(); snap.State != StateUnpaired || snap.ActiveGroup != nil {
		t.Fatalf("expected unpaired after unlink, got %+v", snap)
	}
}

func TestDynamicSenderResolvesCreatedAndUnlinkedClient(t *testing.T) {
	ctx := context.Background()
	db, container, err := openStore(ctx, t.TempDir())
	if err != nil {
		t.Fatalf("openStore: %v", err)
	}
	defer db.Close()
	defer container.Close()

	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		t.Fatalf("GetFirstDevice: %v", err)
	}
	session := newWhatsmeowSession(container, device, nil)
	sender := session.Sender()

	// Before any client exists, dynamic sender fails loudly without nil pointer panic.
	if _, err := sender.Send(ctx, "123@s.whatsapp.net", "msg"); err == nil || !strings.Contains(err.Error(), "not connected") {
		t.Fatalf("Send before client created = %v, want not connected error", err)
	}

	// Creating the client after Sender() was captured is observed by the existing Sender.
	client := session.ensureClientLocked(func(any) {})
	if client == nil {
		t.Fatal("ensureClientLocked returned nil")
	}
	dyn := sender.(dynamicWhatsAppSender)
	resolved, err := dyn.current()
	if err != nil || resolved.Client != client {
		t.Fatalf("dynamic sender current() = (%v, %v), want created client %p", resolved.Client, err, client)
	}

	// Unlinking clears client and dynamic sender returns not connected again instead of holding a stale client.
	if err := session.Unlink(ctx); err != nil {
		t.Fatalf("Unlink: %v", err)
	}
	if _, err := dyn.current(); err == nil || !strings.Contains(err.Error(), "not connected") {
		t.Fatalf("dynamic sender after Unlink = %v, want not connected error", err)
	}
}
