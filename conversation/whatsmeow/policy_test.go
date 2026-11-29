package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

func TestTransientDisconnectsReconnectAndLostSessionsExit(t *testing.T) {
	transient := []any{&events.Disconnected{}, &events.KeepAliveTimeout{ErrorCount: 2}, &events.KeepAliveRestored{}, &events.PairSuccess{}, &events.QRScannedWithoutMultidevice{}}
	for _, event := range transient {
		if connection, ok := Classify(event); !ok || connection.Exit != "" || connection.Ready {
			t.Errorf("%T: %+v", event, connection)
		}
	}
	if connection, _ := Classify(&events.Connected{}); !connection.Ready || connection.Exit != "" {
		t.Errorf("connected: %+v", connection)
	}
	fatal := []any{
		&events.LoggedOut{Reason: events.ConnectFailureLoggedOut},
		&events.LoggedOut{OnConnect: true, Reason: events.ConnectFailureMainDeviceGone},
		&events.StreamReplaced{},
		&events.TemporaryBan{Code: events.TempBanSentToTooManyPeople, Expire: time.Hour},
		&events.ClientOutdated{},
		&events.ConnectFailure{Reason: events.ConnectFailureReason(418)},
		&events.CATRefreshError{Error: errors.New("expired")},
		&events.StreamError{Code: "999"},
		&events.PairError{Error: errors.New("bad signature")},
	}
	for _, event := range fatal {
		if connection, ok := Classify(event); !ok || connection.Exit == "" {
			t.Errorf("%T must end the worker: %+v", event, connection)
		}
	}
	if _, ok := Classify(&events.Message{}); ok {
		t.Error("a message is not a connection event")
	}
}

func TestReconnectAttemptsAreBounded(t *testing.T) {
	if !AllowReconnect(1) || !AllowReconnect(maxReconnectAttempts-1) || AllowReconnect(maxReconnectAttempts) {
		t.Fatal("reconnects stop at the bound")
	}
	// whatsmeow waits 2s per failed attempt: the bound is the whole wait.
	total := time.Duration(0)
	for failures := range maxReconnectAttempts {
		total += time.Duration(failures) * 2 * time.Second
	}
	if total > 2*time.Minute {
		t.Fatalf("a bounded reconnect waits %v", total)
	}
}

func TestStatusPageServesLoopbackGETsOnly(t *testing.T) {
	status := &Status{Connection: "Connecting"}
	if err := status.SetQR("2@pairing-ref"); err != nil {
		t.Fatal(err)
	}
	status.Record("Linked.")
	handler := status.Handler("127.0.0.1:8772")
	request := func(method, host, path string) *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		r := httptest.NewRequest(method, "http://"+host+path, nil)
		handler.ServeHTTP(recorder, r)
		return recorder
	}
	answer := request(http.MethodGet, "127.0.0.1:8772", "/status")
	var body struct {
		Connection, QR string
		Events         []string
	}
	if err := json.NewDecoder(answer.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if body.Connection != "Scan to link WhatsApp" || !strings.HasPrefix(body.QR, "data:image/png;base64,") || len(body.Events) != 1 {
		t.Fatalf("status %+v", body)
	}
	if page := request(http.MethodGet, "127.0.0.1:8772", "/"); page.Code != 200 || !strings.Contains(page.Body.String(), "Message yourself") {
		t.Fatalf("page %d", page.Code)
	}
	for _, refused := range []*httptest.ResponseRecorder{request(http.MethodPost, "127.0.0.1:8772", "/"), request(http.MethodGet, "localhost:8772", "/"), request(http.MethodGet, "evil.test", "/status")} {
		if refused.Code != http.StatusForbidden {
			t.Fatalf("refused request answered %d", refused.Code)
		}
	}
	if missing := request(http.MethodGet, "127.0.0.1:8772", "/qr"); missing.Code != http.StatusNotFound {
		t.Fatalf("unknown path answered %d", missing.Code)
	}
}

func TestLogsNeverFormatKeysNodesOrAccounts(t *testing.T) {
	key := []byte{0xde, 0xad, 0xbe, 0xef}
	node := &waBinary.Node{Tag: "enc", Content: key}
	jid := types.NewJID("5511999990001", types.DefaultUserServer)
	line := fmt.Sprintf("%s %v %x %s %d %v", Redact([]any{"stream", node, key, jid, 503, errors.New("reset")})...)
	if strings.Contains(line, "dead") || strings.Contains(line, "5511999990001") || strings.Contains(line, "enc") {
		t.Fatalf("leaked: %s", line)
	}
	if !strings.Contains(line, "stream") || !strings.Contains(line, "503") || !strings.Contains(line, "reset") {
		t.Fatalf("lost the message: %s", line)
	}
}
