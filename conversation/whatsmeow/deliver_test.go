package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// port is a fake channel port holding deliveries in the runtime's states:
// pending, sending once claimed, then sent or uncertain. As in durable.ts, a
// part waiting on another is not ready until that one is sent.
type port struct {
	mu    sync.Mutex
	parts []*part
	calls []string
}

type part struct {
	Delivery
	after    string
	state    string
	provider string
	reason   string
}

func (p *port) find(id string) *part {
	for _, candidate := range p.parts {
		if candidate.ID == id {
			return candidate
		}
	}
	return nil
}

func (p *port) serve(t *testing.T, token string) *Channel {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			http.Error(w, "Unauthorized channel", http.StatusUnauthorized)
			return
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body["transport"] != "whatsapp" {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		p.mu.Lock()
		defer p.mu.Unlock()
		path := strings.TrimPrefix(r.URL.Path, "/channel/")
		id, _ := body["id"].(string)
		p.calls = append(p.calls, strings.TrimSpace(path+" "+id))
		refuse := func(message string) {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
		}
		switch path {
		case "deliveries":
			ready := []Delivery{}
			for _, candidate := range p.parts {
				if candidate.state == "pending" && (candidate.after == "" || p.find(candidate.after).state == "sent") {
					ready = append(ready, candidate.Delivery)
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"deliveries": ready})
		case "claim":
			if found := p.find(id); found == nil || found.state != "pending" {
				refuse("Delivery is not pending")
				return
			}
			p.find(id).state = "sending"
			_, _ = w.Write([]byte("{}"))
		case "settle":
			found := p.find(id)
			if found == nil || found.state != "sending" {
				refuse("Delivery is not being sent")
				return
			}
			if sent, ok := body["sent"].(string); ok {
				found.state, found.provider = "sent", sent
			} else {
				found.state, found.reason = "uncertain", body["uncertain"].(string)
			}
			_, _ = w.Write([]byte("{}"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	tokenFile := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(tokenFile, []byte(token), 0o600); err != nil {
		t.Fatal(err)
	}
	return NewChannel(server.URL, tokenFile)
}

type sent struct{ conversation, kind, text string }

// whatsapp is a fake Sender; failOn makes that kind's send fail after it may
// have reached the chat, failPrepare before anything could.
type whatsapp struct {
	mu          sync.Mutex
	sent        []sent
	options     [][]string
	failOn      string
	failPrepare string
	port        *port
}

type outgoing struct{ kind, text string }

func (f *whatsapp) prepare(kind, text string) (Outgoing, error) {
	if f.failPrepare == kind {
		return nil, errors.New("upload refused")
	}
	return outgoing{kind, text}, nil
}

func (f *whatsapp) PrepareImage(_ context.Context, _ []byte, caption string) (Outgoing, error) {
	return f.prepare("image", caption)
}

func (f *whatsapp) PreparePoll(_ context.Context, name string, options []string) (Outgoing, error) {
	f.mu.Lock()
	f.options = append(f.options, options)
	f.mu.Unlock()
	return f.prepare("poll", name)
}

func (f *whatsapp) PrepareText(_ context.Context, text string) (Outgoing, error) {
	return f.prepare("text", text)
}

func (f *whatsapp) Send(_ context.Context, conversation string, message Outgoing) (string, error) {
	out := message.(outgoing)
	// A send happens only while its part is claimed.
	f.port.mu.Lock()
	sending := 0
	for _, candidate := range f.port.parts {
		if candidate.state == "sending" {
			sending++
		}
	}
	f.port.mu.Unlock()
	if sending != 1 {
		return "", fmt.Errorf("send with %d claimed parts", sending)
	}
	if f.failOn == out.kind {
		return "", errors.New("connection reset")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, sent{conversation, out.kind, out.text})
	return fmt.Sprintf("wa-%d", len(f.sent)), nil
}

const self, group = "123@s.whatsapp.net", "120363000000000001@g.us"

func screen(revision int) *Frame {
	png := base64.StdEncoding.EncodeToString([]byte("\x89PNG\r\n\x1a\n"))
	return &Frame{ID: fmt.Sprintf("f-%d", revision), Revision: revision, Image: "data:image/png;base64," + png,
		Targets: []Target{{ID: "accept", Label: "Aceitar"}, {ID: "fold", Label: "Correr"}, {ID: "raise", Label: "Pedir seis"}}, Primary: []string{"accept", "fold"}}
}

func table(conversation string, revision int) []*part {
	image := &part{Delivery: Delivery{ID: fmt.Sprintf("%s-image-%d", conversation, revision), Part: "image", Conversation: conversation, Frame: screen(revision)}, state: "pending"}
	controls := &part{Delivery: Delivery{ID: fmt.Sprintf("%s-controls-%d", conversation, revision), Part: "controls", Conversation: conversation, Frame: screen(revision)},
		after: image.ID, state: "pending"}
	return []*part{image, controls}
}

func setup(t *testing.T, parts ...*part) (*port, *whatsapp, *Deliverer) {
	p := &port{parts: parts}
	fake := &whatsapp{port: p}
	return p, fake, &Deliverer{Channel: p.serve(t, "secret"), Sender: fake, Self: func() string { return self }, Record: func(string) {}}
}

func TestDrainSendsImageThenPollThenNoticeClaimedAndSettled(t *testing.T) {
	notice := &part{Delivery: Delivery{ID: "notice", Part: "notice", Conversation: group, Notice: "A imagem mudou."}, state: "pending"}
	p, fake, deliverer := setup(t, append(table(group, 4), notice)...)
	if err := deliverer.Drain(context.Background(), group); err != nil {
		t.Fatal(err)
	}
	kinds := []string{}
	for _, s := range fake.sent {
		kinds = append(kinds, s.kind)
	}
	if strings.Join(kinds, ",") != "image,poll,text" {
		t.Fatalf("sent %v", kinds)
	}
	if !strings.HasPrefix(fake.sent[0].text, "Mande o nº:") || fake.sent[1].text != pollName || fake.sent[2].text != "A imagem mudou." {
		t.Fatalf("sent %+v", fake.sent)
	}
	if strings.Join(fake.options[0], "|") != "Aceitar|Correr" {
		t.Fatalf("poll options %v", fake.options)
	}
	for i, candidate := range p.parts {
		if candidate.state != "sent" || candidate.provider != fmt.Sprintf("wa-%d", i+1) {
			t.Fatalf("part %s ended %s with %q", candidate.ID, candidate.state, candidate.provider)
		}
	}
	want := "deliveries,claim group-image-4,settle group-image-4,deliveries,claim group-controls-4,settle group-controls-4,deliveries,claim notice,settle notice,deliveries"
	if strings.Join(p.calls, ",") != strings.ReplaceAll(want, "group", group) {
		t.Fatalf("calls %v", p.calls)
	}
}

func TestSelfChatGetsCompactCaption(t *testing.T) {
	_, fake, deliverer := setup(t, table(self, 1)...)
	if err := deliverer.Drain(context.Background(), self); err != nil {
		t.Fatal(err)
	}
	if len(fake.sent) != 2 || !strings.HasPrefix(fake.sent[0].text, "Mande o nº:") || fake.sent[1].kind != "poll" {
		t.Fatalf("sent %+v", fake.sent)
	}
}

func TestAFailedSendIsUncertainAndStopsTheChat(t *testing.T) {
	p, fake, deliverer := setup(t, table(group, 2)...)
	fake.failOn = "poll"
	err := deliverer.Drain(context.Background(), group)
	if err == nil || !strings.Contains(err.Error(), "connection reset") {
		t.Fatalf("drain returned %v", err)
	}
	image, controls := p.parts[0], p.parts[1]
	if image.state != "sent" || controls.state != "uncertain" || controls.reason != "connection reset" {
		t.Fatalf("image %s, controls %s (%q)", image.state, controls.state, controls.reason)
	}
}

func TestAFailureBeforeSendingLeavesThePartPending(t *testing.T) {
	p, fake, deliverer := setup(t, table(group, 2)...)
	fake.failPrepare = "image"
	if err := deliverer.Drain(context.Background(), group); err == nil {
		t.Fatal("expected the upload failure")
	}
	if p.parts[0].state != "pending" || len(fake.sent) != 0 || strings.Contains(strings.Join(p.calls, ","), "claim") {
		t.Fatalf("image %s, sent %v, calls %v", p.parts[0].state, fake.sent, p.calls)
	}
}

func TestAClaimRefusalStopsBeforeSending(t *testing.T) {
	p, fake, deliverer := setup(t, table(group, 2)...)
	p.parts[0].state = "sending"
	err := deliverer.Deliver(context.Background(), p.parts[0].Delivery)
	if err == nil || !strings.Contains(err.Error(), "409") || len(fake.sent) != 0 {
		t.Fatalf("deliver returned %v, sent %v", err, fake.sent)
	}
}

func TestChannelErrorsCarryTheRuntimeReason(t *testing.T) {
	p, _, deliverer := setup(t)
	if err := os.WriteFile(deliverer.Channel.TokenFile, []byte("rotated"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := deliverer.Channel.Deliveries(context.Background(), []string{group})
	if err == nil || !strings.Contains(err.Error(), "401") || !strings.Contains(err.Error(), "Unauthorized channel") {
		t.Fatalf("got %v", err)
	}
	if len(p.calls) != 0 {
		t.Fatal("an unauthenticated request must not reach the port")
	}
}

func TestUncertainReasonsFitTheRuntimeBound(t *testing.T) {
	p, fake, deliverer := setup(t, table(group, 2)...)
	fake.failOn = "image"
	deliverer.Sender = longFailure{fake}
	if err := deliverer.Drain(context.Background(), group); err == nil {
		t.Fatal("expected the send failure")
	}
	if p.parts[0].state != "uncertain" || utf16Len(p.parts[0].reason) != 200 {
		t.Fatalf("reason of %d units", utf16Len(p.parts[0].reason))
	}
}

type longFailure struct{ *whatsapp }

func (l longFailure) Send(context.Context, string, Outgoing) (string, error) {
	return "", errors.New(strings.Repeat("🂡", 150))
}

func TestQueueOrdersEachKeyAndRunsKeysIndependently(t *testing.T) {
	queue := NewQueue()
	release := make(chan struct{})
	var mu sync.Mutex
	events := []string{}
	push := func(event string) {
		mu.Lock()
		events = append(events, event)
		mu.Unlock()
	}
	first := queue.Run("a", func() error { <-release; push("a1"); return nil })
	second := queue.Run("a", func() error { push("a2"); return nil })
	<-queue.Run("b", func() error { push("b"); return nil })
	mu.Lock()
	if strings.Join(events, ",") != "b" {
		t.Fatalf("one blocked chat stopped another: %v", events)
	}
	mu.Unlock()
	close(release)
	<-first
	<-second
	if strings.Join(events, ",") != "b,a1,a2" {
		t.Fatalf("events %v", events)
	}
	queue.Run("c", func() error { return errors.New("boom") })
	select {
	case err := <-queue.Failed:
		if err.Error() != "boom" {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("a failure must reach the worker")
	}
}

func TestImageMetadataExtractsDimensionsAndAspectPreservingThumbnail(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 780, 660))
	for y := range 660 {
		for x := range 780 {
			img.SetRGBA(x, y, color.RGBA{R: 158, G: 42, B: 36, A: 255})
		}
	}
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatal(err)
	}
	w, h, thumb, err := imageMetadata(pngBuf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if w != 780 || h != 660 {
		t.Fatalf("got dimensions %dx%d, want 780x660", w, h)
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(thumb))
	if err != nil {
		t.Fatalf("decode JPEG thumbnail: %v", err)
	}
	if cfg.Width != 160 || cfg.Height != 135 {
		t.Fatalf("thumbnail dimensions %dx%d, want 160x135", cfg.Width, cfg.Height)
	}
	if _, _, _, err := imageMetadata([]byte("not a png")); err == nil {
		t.Fatal("expected error for non-PNG bytes")
	}
}
