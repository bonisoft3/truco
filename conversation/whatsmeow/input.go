package main

import (
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf16"

	"go.mau.fi/whatsmeow/proto/waE2E"
)

// Input is a /channel/receive body without its identity fields.
type Input struct {
	Kind     string `json:"kind"`
	Scenario string `json:"scenario,omitempty"`
	Frame    string `json:"frame,omitempty"`
	Target   string `json:"target,omitempty"`
	Number   *int   `json:"number,omitempty"`
	Label    string `json:"label,omitempty"`
	Quoted   string `json:"quoted,omitempty"`
	Prompt   string `json:"prompt,omitempty"`
	Poll     string `json:"poll,omitempty"`
	Option   string `json:"option,omitempty"`
}

// Content is a message reduced to what admission reads.
type Content struct {
	Text         string
	Quoted       string
	Button       string
	InvalidReply bool
}

// ContentOf reads text, its quote, and replies to the native buttons the
// Baileys worker sent, which stay tappable across a cutover. whatsmeow has
// already unwrapped ephemeral, view-once and device-sent envelopes.
func ContentOf(message *waE2E.Message) Content {
	if id := message.GetButtonsResponseMessage().GetSelectedButtonID(); id != "" {
		return Content{Button: id}
	}
	if id := message.GetTemplateButtonReplyMessage().GetSelectedID(); id != "" {
		return Content{Button: id}
	}
	if response := message.GetInteractiveResponseMessage().GetNativeFlowResponseMessage(); response != nil {
		var parsed struct {
			ID *string `json:"id"`
		}
		if json.Unmarshal([]byte(response.GetParamsJSON()), &parsed) != nil || parsed.ID == nil {
			return Content{InvalidReply: true}
		}
		return Content{Button: *parsed.ID}
	}
	text := message.GetConversation()
	if text == "" {
		text = message.GetExtendedTextMessage().GetText()
	}
	return Content{Text: text, Quoted: message.GetExtendedTextMessage().GetContextInfo().GetStanzaID()}
}

var choiceNumber = regexp.MustCompile(`^[0-9]{1,2}$`)

// The runtime bounds strings in UTF-16 units, as JavaScript counts them.
func utf16Len(text string) int { return len(utf16.Encode([]rune(text))) }

// ChannelInput mirrors channel-view.mjs's channelInput: nil when the message
// asks nothing of the game.
func ChannelInput(content Content, fromMe, selfChat bool) *Input {
	if content.Button != "" {
		frame, target, ok := strings.Cut(content.Button, ":")
		if !ok || frame == "" {
			return nil
		}
		return &Input{Kind: "target", Frame: frame, Target: target}
	}
	text := strings.TrimSpace(content.Text)
	if fromMe && (text == "/truco" || text == "/truco-probe") {
		return &Input{Kind: "start", Scenario: "wager"}
	}
	if choiceNumber.MatchString(text) {
		number := 0
		for _, digit := range text {
			number = number*10 + int(digit-'0')
		}
		return &Input{Kind: "choice", Number: &number, Quoted: content.Quoted}
	}
	// Words quoting a message are for the game only if it is a table's
	// screenshot, which the runtime checks before any model reads them.
	if content.Quoted != "" && text != "" && utf16Len(text) <= 2000 {
		return &Input{Kind: "prompt", Quoted: content.Quoted, Prompt: text}
	}
	// The linked account's choices in the group reach the worker as text.
	if fromMe && !selfChat && text != "" && utf16Len(text) <= 64 {
		return &Input{Kind: "choice", Label: text}
	}
	return nil
}

// PollInput is a decrypted single-choice vote on the poll message pollID. A
// vote names its option by SHA-256 only; a retraction selects nothing and
// asks nothing of the game.
func PollInput(pollID string, vote *waE2E.PollVoteMessage) *Input {
	selected := vote.GetSelectedOptions()
	if pollID == "" || len(selected) != 1 || len(selected[0]) != 32 {
		return nil
	}
	return &Input{Kind: "poll", Poll: pollID, Option: hex.EncodeToString(selected[0])}
}
