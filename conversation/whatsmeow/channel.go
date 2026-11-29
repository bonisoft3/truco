package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// Delivery is one outbound part the runtime owes a chat.
type Delivery struct {
	ID           string `json:"id"`
	Part         string `json:"part"`
	Notice       string `json:"notice"`
	Conversation string `json:"conversation"`
	Audience     string `json:"audience"`
	Frame        *Frame `json:"frame"`
}

type Received struct {
	Outcome string `json:"outcome"`
	Notice  string `json:"notice"`
	Input   string `json:"input"`
}

// RefusalError represents an expected HTTP 409 policy or input refusal from the channel API.
type RefusalError struct {
	Path    string
	Message string
}

func (e *RefusalError) Error() string {
	return fmt.Sprintf("Truco server %d on %s: %s", http.StatusConflict, e.Path, e.Message)
}

// Channel is the conversation runtime's channel API (server.ts or edge hatch).
type Channel struct {
	Origin    string
	TokenFile string
	Token     string
	HTTP      *http.Client
}

func NewChannel(origin, tokenFile string, token ...string) *Channel {
	direct := ""
	if len(token) > 0 {
		direct = strings.TrimSpace(token[0])
	}
	return &Channel{
		Origin:    strings.TrimRight(origin, "/"),
		TokenFile: tokenFile,
		Token:     direct,
		HTTP:      &http.Client{Timeout: 3 * time.Minute},
	}
}

func (c *Channel) readToken() (string, error) {
	if c.Token != "" {
		return c.Token, nil
	}
	if env := strings.TrimSpace(os.Getenv("CONVERSATION_CHANNEL_TOKEN")); env != "" {
		return env, nil
	}
	raw, err := os.ReadFile(c.TokenFile)
	if err != nil {
		return "", fmt.Errorf("channel token: %w", err)
	}
	return strings.TrimSpace(string(raw)), nil
}

func (c *Channel) request(ctx context.Context, path string, body map[string]any, answer any) error {
	token, err := c.readToken()
	if err != nil {
		return err
	}
	body["transport"] = "whatsapp"
	encoded, err := json.Marshal(body)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.Origin+"/channel/"+path, bytes.NewReader(encoded))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("Content-Type", "application/json")
	response, err := c.HTTP.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		text, err := io.ReadAll(io.LimitReader(response.Body, 1024))
		if err != nil {
			return err
		}
		var refusal struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(text, &refusal) == nil && refusal.Error != "" {
			text = []byte(refusal.Error)
		}
		message := strings.TrimSpace(string(text))
		if response.StatusCode == http.StatusConflict {
			return &RefusalError{Path: path, Message: message}
		}
		return fmt.Errorf("Truco server %d on %s: %s", response.StatusCode, path, message)
	}
	if answer == nil {
		return nil
	}
	return json.NewDecoder(response.Body).Decode(answer)
}

func (c *Channel) Provision(ctx context.Context, conversation, audience string, senders ...string) error {
	body := map[string]any{"conversation": conversation, "audience": audience}
	if len(senders) > 0 {
		body["senders"] = senders
	}
	return c.request(ctx, "provision", body, nil)
}

func (c *Channel) Admit(ctx context.Context, conversation, sender string) error {
	return c.request(ctx, "admit", map[string]any{"conversation": conversation, "sender": sender}, nil)
}

func (c *Channel) Revoke(ctx context.Context, conversation, sender string) error {
	body := map[string]any{"conversation": conversation}
	if sender != "" {
		body["sender"] = sender
	}
	return c.request(ctx, "revoke", body, nil)
}

func (c *Channel) Receive(ctx context.Context, conversation, message, sender string, input Input) (Received, error) {
	fields, err := json.Marshal(input)
	if err != nil {
		return Received{}, err
	}
	body := map[string]any{}
	if err := json.Unmarshal(fields, &body); err != nil {
		return Received{}, err
	}
	body["conversation"], body["message"], body["sender"] = conversation, message, sender
	var answer Received
	return answer, c.request(ctx, "receive", body, &answer)
}

func (c *Channel) Deliveries(ctx context.Context, conversations []string) ([]Delivery, error) {
	var answer struct {
		Deliveries []Delivery `json:"deliveries"`
	}
	return answer.Deliveries, c.request(ctx, "deliveries", map[string]any{"conversations": conversations}, &answer)
}

func (c *Channel) Claim(ctx context.Context, id string) error {
	return c.request(ctx, "claim", map[string]any{"id": id}, nil)
}

func (c *Channel) Sent(ctx context.Context, id, providerID string) error {
	return c.request(ctx, "settle", map[string]any{"id": id, "sent": providerID}, nil)
}

// Uncertain bounds the reason as the runtime stores it.
func (c *Channel) Uncertain(ctx context.Context, id, reason string) error {
	for runes := []rune(reason); utf16Len(reason) > 200; reason = string(runes) {
		runes = runes[:len(runes)-1]
	}
	return c.request(ctx, "settle", map[string]any{"id": id, "uncertain": reason}, nil)
}

func (c *Channel) Interrupted(ctx context.Context) (int, error) {
	var answer struct {
		Uncertain int `json:"uncertain"`
	}
	return answer.Uncertain, c.request(ctx, "interrupted", map[string]any{}, &answer)
}
