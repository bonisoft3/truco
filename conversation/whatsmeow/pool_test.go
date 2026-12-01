package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func testPoolRuntime(t *testing.T, onReq func(path string, body map[string]any)) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode channel request %s: %v", r.URL.Path, err)
		}
		if onReq != nil {
			onReq(r.URL.Path, body)
		}
		switch r.URL.Path {
		case "/conversation/channel/provision", "/conversation/channel/revoke", "/conversation/channel/claim", "/conversation/channel/sent", "/conversation/channel/uncertain":
			_, _ = w.Write([]byte(`{}`))
		case "/conversation/channel/interrupted":
			_, _ = w.Write([]byte(`{"uncertain":0}`))
		case "/conversation/channel/deliveries":
			_, _ = w.Write([]byte(`{"deliveries":[]}`))
		case "/conversation/channel/receive":
			_, _ = w.Write([]byte(`{"outcome":"applied","notice":"","input":"m1"}`))
		default:
			t.Fatalf("unexpected channel path %s", r.URL.Path)
		}
	}))
}

func doPoolReq(handler http.Handler, method, path, ip, origin, secFetchSite, body string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.RemoteAddr = ip + ":12345"
	req.Header.Set("X-Forwarded-Proto", "https")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if secFetchSite != "" {
		req.Header.Set("Sec-Fetch-Site", secFetchSite)
	}
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, c := range cookies {
		if c != nil {
			req.AddCookie(c)
		}
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func findCookie(res *http.Response, name string) *http.Cookie {
	for _, c := range res.Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

func TestPoolIsolationCapacityCSRFCookiesAndEviction(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	db, container, err := openStore(ctx, t.TempDir())
	if err != nil {
		t.Fatalf("openStore: %v", err)
	}
	defer db.Close()
	defer container.Close()

	var (
		mu         sync.Mutex
		provisions []string
	)
	runtimeSrv := testPoolRuntime(t, func(path string, body map[string]any) {
		if path == "/conversation/channel/provision" {
			if conv, ok := body["conversation"].(string); ok {
				mu.Lock()
				provisions = append(provisions, conv)
				mu.Unlock()
			}
		}
	})
	defer runtimeSrv.Close()

	var (
		sessMu   sync.Mutex
		fakes    = make(map[string]*fakeControlSession)
		senders  = make(map[string]*recordingTextSender)
		sharedGP = types.NewJID("120363999000", types.GroupServer)
	)
	pool, err := NewPool(PoolConfig{
		BaseCtx:          ctx,
		DB:               db,
		Container:        container,
		Channel:          NewChannel(runtimeSrv.URL+"/conversation", "", "test-token"),
		PublicOrigin:     "https://truco.bonisoft3.com",
		SessionTTL:       time.Hour,
		MaxTables:        2,
		MaxSessionsPerIP: 2,
		PairRateLimit:    10,
		PairRateWindow:   time.Minute,
		PairingTimeout:   time.Minute,
		SessionFactory: func(sessionID string, _ func(error)) (ControllerSession, Sender, error) {
			sessMu.Lock()
			defer sessMu.Unlock()
			fake := &fakeControlSession{
				groups: []*types.GroupInfo{{
					JID:  sharedGP,
					Name: "Mesa Compartilhada",
					Participants: []types.GroupParticipant{
						{JID: types.NewJID("5511888888888", types.DefaultUserServer)},
					},
				}},
			}
			sender := &recordingTextSender{}
			fakes[sessionID] = fake
			senders[sessionID] = sender
			return fake, sender, nil
		},
	})
	if err != nil {
		t.Fatalf("NewPool: %v", err)
	}
	defer pool.Shutdown(ctx)

	handler := pool.Handler("/whatsapp")
	origin := "https://truco.bonisoft3.com"

	// Anonymous GET /status allocates no session/cookie and reports 0/2.
	st0 := doPoolReq(handler, http.MethodGet, "/whatsapp/status", "198.51.100.1", "", "", "")
	if st0.Code != http.StatusOK {
		t.Fatalf("GET /status = %d (%s)", st0.Code, st0.Body.String())
	}
	if len(st0.Result().Cookies()) != 0 {
		t.Fatalf("passive GET /status should not set cookie, got %+v", st0.Result().Cookies())
	}
	var snap StatusSnapshot
	if err := json.NewDecoder(st0.Body).Decode(&snap); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if snap.State != StateUnpaired || snap.Capacity == nil || snap.Capacity.Active != 0 || snap.Capacity.Max != 2 || snap.Capacity.Full {
		t.Fatalf("unexpected initial status: %+v", snap)
	}

	// CSRF guards reject missing/foreign Origin or cross-site Sec-Fetch-Site.
	if rec := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "198.51.100.1", "", "", "{}"); rec.Code != http.StatusForbidden {
		t.Fatalf("POST /pair without Origin = %d, want 403", rec.Code)
	}
	if rec := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "198.51.100.1", "https://evil.test", "", "{}"); rec.Code != http.StatusForbidden {
		t.Fatalf("POST /pair wrong Origin = %d, want 403", rec.Code)
	}
	if rec := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "198.51.100.1", origin, "cross-site", "{}"); rec.Code != http.StatusForbidden {
		t.Fatalf("POST /pair cross-site = %d, want 403", rec.Code)
	}
	if rec := doPoolReq(handler, http.MethodGet, "/whatsapp/groups", "198.51.100.1", "", "", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("GET /groups without cookie = %d, want 401", rec.Code)
	}

	// User A pairs -> gets isolated cookie & 1/2 capacity.
	pairA := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "198.51.100.1", origin, "same-origin", "{}")
	if pairA.Code != http.StatusOK {
		t.Fatalf("User A pair = %d (%s)", pairA.Code, pairA.Body.String())
	}
	cookieA := findCookie(pairA.Result(), sessionCookieName)
	if cookieA == nil || !cookieA.HttpOnly || !cookieA.Secure || cookieA.SameSite != http.SameSiteStrictMode || cookieA.Path != "/whatsapp" {
		t.Fatalf("invalid session cookie flags: %+v", cookieA)
	}
	var snapA StatusSnapshot
	_ = json.NewDecoder(pairA.Body).Decode(&snapA)
	if snapA.State != StatePairing || snapA.QR == "" || snapA.Capacity == nil || snapA.Capacity.Active != 1 || snapA.Capacity.Full {
		t.Fatalf("unexpected User A pair snapshot: %+v", snapA)
	}

	// User B without cookie sees unpaired state and 1/2 capacity (cannot see User A's QR).
	stB := doPoolReq(handler, http.MethodGet, "/whatsapp/status", "198.51.100.2", "", "", "")
	var snapBView StatusSnapshot
	_ = json.NewDecoder(stB.Body).Decode(&snapBView)
	if snapBView.State != StateUnpaired || snapBView.QR != "" || snapBView.Capacity == nil || snapBView.Capacity.Active != 1 {
		t.Fatalf("User B saw unexpected snapshot: %+v", snapBView)
	}

	// User B pairs -> capacity 2/2 (full).
	pairB := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "198.51.100.2", origin, "same-origin", "{}")
	if pairB.Code != http.StatusOK {
		t.Fatalf("User B pair = %d (%s)", pairB.Code, pairB.Body.String())
	}
	cookieB := findCookie(pairB.Result(), sessionCookieName)
	var snapB StatusSnapshot
	_ = json.NewDecoder(pairB.Body).Decode(&snapB)
	if snapB.Capacity == nil || snapB.Capacity.Active != 2 || !snapB.Capacity.Full {
		t.Fatalf("expected 2/2 full after User B pairs, got %+v", snapB.Capacity)
	}

	// User C cannot pair while 2/2 tables are occupied.
	pairC := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "198.51.100.3", origin, "same-origin", "{}")
	if pairC.Code != http.StatusTooManyRequests {
		t.Fatalf("User C pair while full = %d (%s), want 429", pairC.Code, pairC.Body.String())
	}

	// Connect both A and B on different phones and verify namespace isolation + extra table refusal while full.
	pnA := types.NewJID("5511888888888", types.DefaultUserServer)
	pnB := types.NewJID("5511777777777", types.DefaultUserServer)
	sessMu.Lock()
	fakeA := fakes[cookieA.Value]
	fakeB := fakes[cookieB.Value]
	senderA := senders[cookieA.Value]
	sessMu.Unlock()

	ctrlOf := func(id string) *Controller {
		pool.mu.Lock()
		defer pool.mu.Unlock()
		return pool.sessions[id].ctrl
	}

	fakeA.mu.Lock()
	fakeA.hasDev = true
	fakeA.identity = Identity{PN: pnA}
	fakeA.mu.Unlock()
	ctrlOf(cookieA.Value).onConnected()

	fakeB.mu.Lock()
	fakeB.hasDev = true
	fakeB.identity = Identity{PN: pnB}
	fakeB.mu.Unlock()
	ctrlOf(cookieB.Value).onConnected()

	// Both sessions can start their 1st game using their already-reserved slot even in the same group JID!
	ctrlOf(cookieA.Value).receiveMessage(ctx, &events.Message{
		Info:    types.MessageInfo{ID: "a1", Chat: sharedGP, Sender: pnA, IsFromMe: true},
		Message: &waE2E.Message{Conversation: proto.String("/truco play")},
	})
	ctrlOf(cookieB.Value).receiveMessage(ctx, &events.Message{
		Info:    types.MessageInfo{ID: "b1", Chat: sharedGP, Sender: pnB, IsFromMe: true},
		Message: &waE2E.Message{Conversation: proto.String("/truco play")},
	})
	expectedA := NamespaceConversation(cookieA.Value, sharedGP.String())
	expectedB := NamespaceConversation(cookieB.Value, sharedGP.String())
	if expectedA == expectedB || ExtractChatJID(expectedA) != sharedGP.String() {
		t.Fatalf("expected distinct namespaced conversations extracting to %s, got %q vs %q", sharedGP, expectedA, expectedB)
	}
	mu.Lock()
	joined := strings.Join(provisions, ",")
	mu.Unlock()
	if !strings.Contains(joined, expectedA) || !strings.Contains(joined, expectedB) {
		t.Fatalf("expected provisions for both %q and %q, got %q", expectedA, expectedB, joined)
	}

	// While capacity is 2/2, User A trying to open a 2nd concurrent table in self-chat gets refused politely.
	ctrlOf(cookieA.Value).receiveMessage(ctx, &events.Message{
		Info:    types.MessageInfo{ID: "a2", Chat: pnA, Sender: pnA, IsFromMe: true},
		Message: &waE2E.Message{Conversation: proto.String("/truco play")},
	})
	sentA := senderA.texts()
	if len(sentA) != 1 || sentA[0].text != tableLimitReachedText {
		t.Fatalf("expected tableLimitReachedText when starting 2nd chat at 2/2, got %+v", sentA)
	}

	// Unlinking User B drops active count to 1/2 (full=false), freeing a slot.
	unlinkB := doPoolReq(handler, http.MethodPost, "/whatsapp/unlink", "198.51.100.2", origin, "same-origin", "{}", cookieB)
	if unlinkB.Code != http.StatusOK {
		t.Fatalf("User B unlink = %d (%s)", unlinkB.Code, unlinkB.Body.String())
	}
	if capNow := pool.Capacity(); capNow.Active != 1 || capNow.Full {
		t.Fatalf("expected 1/2 after User B unlinks, got %+v", capNow)
	}

	// Connecting the same PN as User A in a new session automatically evicts the earlier session.
	pairDup := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "198.51.100.4", origin, "same-origin", "{}")
	if pairDup.Code != http.StatusOK {
		t.Fatalf("pairDup = %d", pairDup.Code)
	}
	cookieDup := findCookie(pairDup.Result(), sessionCookieName)
	sessMu.Lock()
	fakeDup := fakes[cookieDup.Value]
	sessMu.Unlock()
	fakeDup.mu.Lock()
	fakeDup.hasDev = true
	fakeDup.identity = Identity{PN: pnA}
	fakeDup.mu.Unlock()
	ctrlOf(cookieDup.Value).onConnected()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if pool.Capacity().Active == 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if capNow := pool.Capacity(); capNow.Active != 1 {
		t.Fatalf("expected duplicate PN session eviction leaving 1 active session, got %+v", capNow)
	}
}

func TestPoolPerIPCapsRateLimitAndPairingTimeout(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	db, container, err := openStore(ctx, t.TempDir())
	if err != nil {
		t.Fatalf("openStore: %v", err)
	}
	defer db.Close()
	defer container.Close()

	runtimeSrv := testPoolRuntime(t, nil)
	defer runtimeSrv.Close()

	now := time.Unix(1700000000, 0)
	var clockMu sync.Mutex
	pool, err := NewPool(PoolConfig{
		BaseCtx:          ctx,
		DB:               db,
		Container:        container,
		Channel:          NewChannel(runtimeSrv.URL+"/conversation", "", "test-token"),
		PublicOrigin:     "https://truco.bonisoft3.com",
		SessionTTL:       time.Hour,
		MaxTables:        10,
		MaxSessionsPerIP: 2,
		PairRateLimit:    2,
		PairRateWindow:   time.Minute,
		PairingTimeout:   60 * time.Millisecond,
		Now: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		},
		SessionFactory: func(string, func(error)) (ControllerSession, Sender, error) {
			return &fakeControlSession{}, noopSender{}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewPool: %v", err)
	}
	defer pool.Shutdown(ctx)

	handler := pool.Handler("/whatsapp")
	origin := "https://truco.bonisoft3.com"

	// IP creates 2 pairing sessions (within both per-IP concurrency=2 and rateLimit=2).
	p1 := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "203.0.113.10", origin, "same-origin", "{}")
	p2 := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "203.0.113.10", origin, "same-origin", "{}")
	if p1.Code != http.StatusOK || p2.Code != http.StatusOK {
		t.Fatalf("expected first two pairs ok, got %d and %d", p1.Code, p2.Code)
	}
	// 3rd attempt from same IP hits rate limit (or concurrency cap).
	p3 := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "203.0.113.10", origin, "same-origin", "{}")
	if p3.Code != http.StatusTooManyRequests {
		t.Fatalf("3rd pair from same IP = %d, want 429", p3.Code)
	}

	// Wait for pairing timeout (60ms) to automatically release both abandoned QR sessions!
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if pool.Capacity().Active == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if pool.Capacity().Active != 0 {
		t.Fatalf("expected abandoned pairing timeouts to free both slots, still %+v", pool.Capacity())
	}

	// Advance clock past PairRateWindow so same IP can pair again.
	clockMu.Lock()
	now = now.Add(2 * time.Minute)
	clockMu.Unlock()
	p4 := doPoolReq(handler, http.MethodPost, "/whatsapp/pair", "203.0.113.10", origin, "same-origin", "{}")
	if p4.Code != http.StatusOK {
		t.Fatalf("pair after rate window = %d (%s)", p4.Code, p4.Body.String())
	}
}
