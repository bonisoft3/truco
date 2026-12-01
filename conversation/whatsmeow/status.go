package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"sync"
	"time"

	qrcode "github.com/skip2/go-qrcode"
)

// Status is the pairing page's state. Events name kinds, outcomes and
// revisions, never chat text or account identifiers.
type Status struct {
	mu         sync.Mutex
	Connection string   `json:"connection"`
	QR         string   `json:"qr"`
	Events     []string `json:"events"`
}

func (s *Status) Record(text string) {
	log.Print(text)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Events = append(s.Events, time.Now().UTC().Format(time.RFC3339)+" "+text)
	if len(s.Events) > 20 {
		s.Events = s.Events[len(s.Events)-20:]
	}
}

func (s *Status) SetConnection(connection string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Connection = connection
}

// Snapshot returns a thread-safe copy of connection, QR data URL, and recent events.
func (s *Status) Snapshot() (string, string, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	events := make([]string, len(s.Events))
	copy(events, s.Events)
	return s.Connection, s.QR, events
}

// SetQR shows a pairing code as a PNG data URL; an empty code hides it.
func (s *Status) SetQR(code string) error {
	url := ""
	if code != "" {
		png, err := qrcode.Encode(code, qrcode.Medium, 512)
		if err != nil {
			return err
		}
		url = "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.QR = url
	if code != "" {
		s.Connection = "Scan to link WhatsApp"
	}
	return nil
}

const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Truco · WhatsApp worker</title><style>body{font:18px system-ui;max-width:640px;margin:48px auto;padding:0 24px;background:#f4f4ed;color:#142e29}img{width:280px}pre{white-space:pre-wrap;font:14px monospace}code{background:#e1e5dc;padding:3px 6px}</style>
<h1>Truco on WhatsApp</h1><p id="connection"></p><img id="qr" hidden alt="WhatsApp linked-device pairing QR">
<ol><li>Started with <code>--pair</code>: on your phone, open WhatsApp → Linked devices → Link a device and scan this QR.</li><li>Open <strong>Message yourself</strong> and send <code>/truco</code>.</li><li>Send a choice number from the caption (or <code>01</code>–<code>03</code> to encobrir).</li></ol>
<p>This worker answers only in self-chat and the group named with <code>--group</code>; the group shares one hand against Nezinho. Only the linked account can send /truco to restart.</p><pre id="events"></pre><script src="/status.js"></script></html>`

const script = `async function refresh(){const r=await fetch('/status');if(!r.ok)throw Error('Status unavailable');const s=await r.json();document.getElementById('connection').textContent=s.connection;const q=document.getElementById('qr');q.hidden=!s.qr;if(s.qr)q.src=s.qr;document.getElementById('events').textContent=s.events.join('\n');setTimeout(refresh,1500)}refresh().catch(e=>{document.getElementById('connection').textContent=e.message})`

// Handler serves the page to GETs addressed to host only, as a loopback page
// rebinding cannot reach.
func (s *Status) Handler(host string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != host || r.Method != http.MethodGet {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'none'")
		var kind, body string
		switch r.URL.Path {
		case "/":
			kind, body = "text/html", page
		case "/status.js":
			kind, body = "text/javascript", script
		case "/status":
			s.mu.Lock()
			encoded, err := json.Marshal(s)
			s.mu.Unlock()
			if err != nil {
				panic(err)
			}
			kind, body = "application/json", string(encoded)
		default:
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", fmt.Sprintf("%s; charset=utf-8", kind))
		_, _ = w.Write([]byte(body))
	})
}
