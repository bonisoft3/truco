package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestChannelSendsEnvTokenBasePathAndSenders(t *testing.T) {
	t.Setenv("CONVERSATION_CHANNEL_TOKEN", "env-secret-token")

	var gotPath, gotAuth string
	var gotBody map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			t.Fatalf("decode body: %v", err)
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer server.Close()

	ch := NewChannel(server.URL+"/conversation/", "/nonexistent-token-file")
	if err := ch.Provision(context.Background(), "group@g.us", "shared-hand", "alice@s.whatsapp.net", "linked-account"); err != nil {
		t.Fatalf("Provision failed: %v", err)
	}
	if gotPath != "/conversation/channel/provision" {
		t.Fatalf("got path %q, want /conversation/channel/provision", gotPath)
	}
	if gotAuth != "Bearer env-secret-token" {
		t.Fatalf("got Authorization %q, want Bearer env-secret-token", gotAuth)
	}
	senders, ok := gotBody["senders"].([]any)
	if !ok || len(senders) != 2 || senders[0] != "alice@s.whatsapp.net" {
		t.Fatalf("got senders %#v, want [alice@s.whatsapp.net linked-account]", gotBody["senders"])
	}
}

func TestReceiveReturnsRefusalErrorOn409(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":"Sender is not admitted to this conversation"}`))
	}))
	defer server.Close()

	n := 1
	ch := NewChannel(server.URL, "", "secret")
	_, err := ch.Receive(context.Background(), "group@g.us", "m1", "stranger@s.whatsapp.net", Input{Kind: "choice", Number: &n})
	var refusal *RefusalError
	if !errors.As(err, &refusal) {
		t.Fatalf("expected *RefusalError on 409, got %v", err)
	}
}
