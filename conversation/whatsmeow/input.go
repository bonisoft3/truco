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
	Covered  bool   `json:"covered,omitempty"`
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

var (
	coveredChoice = regexp.MustCompile(`^0\s*([1-9])$`)
	choiceNumber  = regexp.MustCompile(`^([1-9]|1[0-2])$`)
)

// The runtime bounds strings in UTF-16 units, as JavaScript counts them.
func utf16Len(text string) int { return len(utf16.Encode([]rune(text))) }

// IsStopCommand reports whether content asks the worker to close the active table in this chat.
func IsStopCommand(content Content, fromMe bool) bool {
	if !fromMe {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(content.Text)) {
	case "/truco parar", "/truco sair", "/truco stop":
		return true
	}
	return false
}

// ChannelInput mirrors channel-view.mjs's channelInput: nil when the message
// asks nothing of the game.
func ChannelInput(content Content, fromMe, _ bool) *Input {
	if content.Button != "" {
		frame, target, ok := strings.Cut(content.Button, ":")
		if !ok || frame == "" {
			return nil
		}
		return &Input{Kind: "target", Frame: frame, Target: target}
	}
	text := strings.TrimSpace(content.Text)
	lower := strings.ToLower(text)
	if fromMe {
		switch lower {
		case "/truco play":
			return &Input{Kind: "start", Scenario: "play"}
		case "/truco", "/truco wager", "/truco-probe":
			return &Input{Kind: "start", Scenario: "wager"}
		}
	}
	if strings.HasPrefix(lower, "/truco") {
		return nil
	}
	if m := coveredChoice.FindStringSubmatch(text); m != nil {
		number := int(m[1][0] - '0')
		return &Input{Kind: "choice", Number: &number, Covered: true, Quoted: content.Quoted}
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
	// Unquoted words from any admitted participant run deterministic choice matching only (no LLM).
	if text != "" && utf16Len(text) <= 64 {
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
