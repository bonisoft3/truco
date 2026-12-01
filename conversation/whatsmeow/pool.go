package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow/store/sqlstore"
)

const (
	sessionCookieName     = "truco-wa-session"
	defaultMaxTables      = 10
	defaultMaxSessionsIP  = 3
	defaultPairRateLimit  = 6
	defaultPairRateWindow = 10 * time.Minute
	defaultPairingTimeout = 3 * time.Minute
)

func parseMaxTables(raw string) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return defaultMaxTables, nil
	}
	n, err := strconv.Atoi(trimmed)
	if err != nil {
		return 0, fmt.Errorf("invalid WHATSAPP_MAX_TABLES %q: %w", raw, err)
	}
	if n <= 0 {
		return 0, fmt.Errorf("WHATSAPP_MAX_TABLES must be positive, got %d", n)
	}
	return n, nil
}

// PoolConfig configures a multi-session WhatsApp Controller pool.
type PoolConfig struct {
	BaseCtx          context.Context
	DB               *sql.DB
	Container        *sqlstore.Container
	Channel          *Channel
	PublicOrigin     string
	SessionTTL       time.Duration
	MaxTables        int
	MaxSessionsPerIP int
	PairRateLimit    int
	PairRateWindow   time.Duration
	PairingTimeout   time.Duration
	SessionFactory   func(sessionID string, onFail func(error)) (ControllerSession, Sender, error)
	Now              func() time.Time
}

type poolEntry struct {
	id        string
	ip        string
	ctrl      *Controller
	cancel    context.CancelFunc
	pairTimer *time.Timer
	pn        string
	released  bool
}

// Pool isolates per-browser WhatsApp sessions inside one process under a global active-table cap.
type Pool struct {
	baseCtx          context.Context
	db               *sql.DB
	container        *sqlstore.Container
	channel          *Channel
	publicHost       string
	sessionTTL       time.Duration
	maxTables        int
	maxSessionsPerIP int
	pairRateLimit    int
	pairRateWindow   time.Duration
	pairingTimeout   time.Duration
	sessionFactory   func(sessionID string, onFail func(error)) (ControllerSession, Sender, error)
	now              func() time.Time

	mu       sync.Mutex
	sessions map[string]*poolEntry
	pairHits map[string][]time.Time
}

func NewPool(cfg PoolConfig) (*Pool, error) {
	if cfg.BaseCtx == nil {
		cfg.BaseCtx = context.Background()
	}
	if cfg.DB == nil {
		return nil, errors.New("Pool requires DB")
	}
	if cfg.Channel == nil {
		return nil, errors.New("Pool requires Channel")
	}
	if cfg.Container == nil && cfg.SessionFactory == nil {
		return nil, errors.New("Pool requires Container or SessionFactory")
	}
	maxTables := cfg.MaxTables
	if maxTables <= 0 {
		maxTables = defaultMaxTables
	}
	maxPerIP := cfg.MaxSessionsPerIP
	if maxPerIP <= 0 {
		maxPerIP = defaultMaxSessionsIP
	}
	rateLimit := cfg.PairRateLimit
	if rateLimit <= 0 {
		rateLimit = defaultPairRateLimit
	}
	rateWindow := cfg.PairRateWindow
	if rateWindow <= 0 {
		rateWindow = defaultPairRateWindow
	}
	pairTimeout := cfg.PairingTimeout
	if pairTimeout <= 0 {
		pairTimeout = defaultPairingTimeout
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	p := &Pool{
		baseCtx:          cfg.BaseCtx,
		db:               cfg.DB,
		container:        cfg.Container,
		channel:          cfg.Channel,
		publicHost:       normalizeOrigin(cfg.PublicOrigin),
		sessionTTL:       cfg.SessionTTL,
		maxTables:        maxTables,
		maxSessionsPerIP: maxPerIP,
		pairRateLimit:    rateLimit,
		pairRateWindow:   rateWindow,
		pairingTimeout:   pairTimeout,
		sessionFactory:   cfg.SessionFactory,
		now:              nowFn,
		sessions:         make(map[string]*poolEntry),
		pairHits:         make(map[string][]time.Time),
	}
	if p.sessionFactory == nil {
		p.sessionFactory = func(_ string, onFail func(error)) (ControllerSession, Sender, error) {
			device := p.container.NewDevice()
			sess := newWhatsmeowSession(p.container, device, onFail)
			return sess, sess.Sender(), nil
		}
	}
	return p, nil
}

func clientIP(r *http.Request) string {
	if cf := strings.TrimSpace(strings.Split(r.Header.Get("CF-Connecting-IP"), ",")[0]); cf != "" {
		return cf
	}
	if xff := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-For"), ",")[0]); xff != "" {
		return xff
	}
	if host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr)); err == nil && host != "" {
		return host
	}
	if trimmed := strings.TrimSpace(r.RemoteAddr); trimmed != "" {
		return trimmed
	}
	return "unknown"
}

func newSessionID() (string, error) {
	var buf [32]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", fmt.Errorf("generating session ID: %w", err)
	}
	return hex.EncodeToString(buf[:]), nil
}

func (p *Pool) capacityLocked() CapacityInfo {
	active := 0
	for _, entry := range p.sessions {
		if entry != nil && !entry.released {
			active += entry.ctrl.ActiveTableCount()
		}
	}
	return CapacityInfo{
		Active: active,
		Max:    p.maxTables,
		Full:   active >= p.maxTables,
	}
}

func (p *Pool) Capacity() CapacityInfo {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.capacityLocked()
}

func (p *Pool) canAddTable() bool {
	return !p.Capacity().Full
}

func (p *Pool) onSessionConnected(sessionID, pn string) {
	if pn == "" {
		return
	}
	p.mu.Lock()
	if cur := p.sessions[sessionID]; cur != nil {
		cur.pn = pn
		if cur.pairTimer != nil {
			cur.pairTimer.Stop()
			cur.pairTimer = nil
		}
	}
	var evicted []*poolEntry
	for id, other := range p.sessions {
		if id != sessionID && !other.released && other.pn == pn {
			other.released = true
			delete(p.sessions, id)
			if other.pairTimer != nil {
				other.pairTimer.Stop()
				other.pairTimer = nil
			}
			evicted = append(evicted, other)
		}
	}
	p.mu.Unlock()

	for _, entry := range evicted {
		go func(target *poolEntry) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			target.ctrl.status.Record("Disconnected: account paired in another session.")
			_ = target.ctrl.Unlink(ctx)
			target.cancel()
		}(entry)
	}
}

func (p *Pool) releaseSession(sessionID string) {
	p.mu.Lock()
	entry := p.sessions[sessionID]
	if entry == nil || entry.released {
		delete(p.sessions, sessionID)
		p.mu.Unlock()
		return
	}
	entry.released = true
	delete(p.sessions, sessionID)
	timer := entry.pairTimer
	entry.pairTimer = nil
	cancel := entry.cancel
	p.mu.Unlock()

	if timer != nil {
		timer.Stop()
	}
	if cancel != nil {
		cancel()
	}
}

func (p *Pool) expirePairing(sessionID string) {
	p.mu.Lock()
	entry := p.sessions[sessionID]
	if entry == nil || entry.released {
		p.mu.Unlock()
		return
	}
	p.mu.Unlock()

	if entry.ctrl.Snapshot().State != StatePairing {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	entry.ctrl.status.Record("Pairing timed out; released session slot.")
	_ = entry.ctrl.Unlink(ctx)
	p.releaseSession(sessionID)
}

func (p *Pool) lookupSession(r *http.Request) (string, *poolEntry) {
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil {
		return "", nil
	}
	id := strings.TrimSpace(cookie.Value)
	if id == "" {
		return "", nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	entry := p.sessions[id]
	if entry == nil || entry.released {
		return id, nil
	}
	return id, entry
}

func setSessionCookie(w http.ResponseWriter, prefix, value string, secure bool, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    value,
		Path:     prefix,
		MaxAge:   maxAge,
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   secure,
	})
}

func (p *Pool) createSession(r *http.Request) (*poolEntry, int, string) {
	ip := clientIP(r)
	now := p.now()
	cutoff := now.Add(-p.pairRateWindow)

	sessionID, err := newSessionID()
	if err != nil {
		return nil, http.StatusInternalServerError, err.Error()
	}
	sessCtx, sessCancel := context.WithCancel(p.baseCtx)
	status := &Status{Connection: "Connecting"}
	stateStore, err := newScopedGroupStore(sessCtx, p.db, sessionID)
	if err != nil {
		sessCancel()
		return nil, http.StatusInternalServerError, err.Error()
	}

	var ctrl *Controller
	session, sender, err := p.sessionFactory(sessionID, func(failErr error) {
		if ctrl != nil {
			ctrl.status.Record("Reconnect ended: " + failErr.Error())
		}
	})
	if err != nil {
		sessCancel()
		return nil, http.StatusInternalServerError, err.Error()
	}
	ctrl, err = NewController(sessCtx, session, stateStore, p.channel, status, sender, p.publicHost, "", p.sessionTTL)
	if err != nil {
		sessCancel()
		return nil, http.StatusInternalServerError, err.Error()
	}
	ctrl.sessionID = sessionID
	ctrl.canAddTable = p.canAddTable
	ctrl.onConnectedHook = func(pn string) { p.onSessionConnected(sessionID, pn) }
	ctrl.onReleasedHook = func() { p.releaseSession(sessionID) }

	entry := &poolEntry{
		id:     sessionID,
		ip:     ip,
		ctrl:   ctrl,
		cancel: sessCancel,
	}

	p.mu.Lock()
	var freshHits []time.Time
	for _, ts := range p.pairHits[ip] {
		if ts.After(cutoff) {
			freshHits = append(freshHits, ts)
		}
	}
	p.pairHits[ip] = freshHits
	if len(freshHits) >= p.pairRateLimit {
		p.mu.Unlock()
		sessCancel()
		return nil, http.StatusTooManyRequests, "Muitas tentativas de pareamento; aguarde alguns minutos."
	}

	ipCount := 0
	for _, existing := range p.sessions {
		if existing != nil && !existing.released && existing.ip == ip {
			ipCount++
		}
	}
	if ipCount >= p.maxSessionsPerIP {
		p.mu.Unlock()
		sessCancel()
		return nil, http.StatusTooManyRequests, "Você já atingiu o limite de sessões ativas neste endereço."
	}

	if p.capacityLocked().Full {
		p.mu.Unlock()
		sessCancel()
		return nil, http.StatusTooManyRequests, "Todas as mesas de WhatsApp estão ocupadas no momento."
	}

	p.pairHits[ip] = append(p.pairHits[ip], now)
	p.sessions[sessionID] = entry
	entry.pairTimer = time.AfterFunc(p.pairingTimeout, func() { p.expirePairing(sessionID) })
	p.mu.Unlock()

	return entry, 0, ""
}

func (p *Pool) Handler(basePath string) http.Handler {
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

		isKnownRoute := (r.Method == http.MethodGet && (rel == "/status" || rel == "/groups")) ||
			(r.Method == http.MethodPost && (rel == "/pair" || rel == "/start" || rel == "/unlink"))
		if !isKnownRoute {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Not found"})
			return
		}

		_, entry := p.lookupSession(r)

		switch {
		case r.Method == http.MethodGet && rel == "/status":
			capInfo := p.Capacity()
			if entry == nil {
				writeJSON(w, http.StatusOK, StatusSnapshot{
					State:      StateUnpaired,
					Connection: "Not linked",
					Capacity:   &capInfo,
					Events:     []string{},
				})
				return
			}
			snap := entry.ctrl.Snapshot()
			snap.Capacity = &capInfo
			writeJSON(w, http.StatusOK, snap)
		case r.Method == http.MethodGet && rel == "/groups":
			if entry == nil {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "WhatsApp session required"})
				return
			}
			groups, err := entry.ctrl.ListGroups(r.Context())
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
			if strings.EqualFold(r.Header.Get("Sec-Fetch-Site"), "cross-site") || !requestOriginAllowed(r, p.publicHost) {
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
				if entry != nil {
					snap := entry.ctrl.Snapshot()
					capInfo := p.Capacity()
					snap.Capacity = &capInfo
					writeJSON(w, http.StatusOK, snap)
					return
				}
				created, statusCode, errMessage := p.createSession(r)
				if statusCode != 0 {
					writeJSON(w, statusCode, map[string]string{"error": errMessage})
					return
				}
				snap, err := created.ctrl.StartPair()
				if err != nil {
					p.releaseSession(created.id)
					writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
					return
				}
				capInfo := p.Capacity()
				snap.Capacity = &capInfo
				setSessionCookie(w, prefix, created.id, requestIsHTTPS(r, p.publicHost), 0)
				writeJSON(w, http.StatusOK, snap)
			case "/start":
				if entry == nil {
					writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "WhatsApp session required"})
					return
				}
				var body struct {
					GroupJID string `json:"groupJid"`
				}
				if len(strings.TrimSpace(string(rawBody))) > 0 {
					if err := json.Unmarshal(rawBody, &body); err != nil {
						writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Malformed JSON body"})
						return
					}
				}
				active, err := entry.ctrl.StartGroup(r.Context(), body.GroupJID)
				if err != nil {
					var refusal *RefusalError
					if errors.As(err, &refusal) {
						writeJSON(w, http.StatusConflict, map[string]string{"error": refusal.Message})
						return
					}
					writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"ok": true, "activeGroup": active, "capacity": p.Capacity()})
			case "/unlink":
				if entry != nil {
					if err := entry.ctrl.Unlink(r.Context()); err != nil {
						p.releaseSession(entry.id)
						setSessionCookie(w, prefix, "", requestIsHTTPS(r, p.publicHost), -1)
						writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
						return
					}
					p.releaseSession(entry.id)
				}
				setSessionCookie(w, prefix, "", requestIsHTTPS(r, p.publicHost), -1)
				writeJSON(w, http.StatusOK, map[string]any{"ok": true, "capacity": p.Capacity()})
			}
		}
	})
}

func (p *Pool) Shutdown(_ context.Context) {
	p.mu.Lock()
	entries := make([]*poolEntry, 0, len(p.sessions))
	for id, entry := range p.sessions {
		if entry != nil && !entry.released {
			entry.released = true
			if entry.pairTimer != nil {
				entry.pairTimer.Stop()
				entry.pairTimer = nil
			}
			entries = append(entries, entry)
		}
		delete(p.sessions, id)
	}
	p.mu.Unlock()

	for _, entry := range entries {
		entry.ctrl.session.Disconnect()
		entry.cancel()
	}
}
