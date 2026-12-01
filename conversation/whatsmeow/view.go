package main

import (
	"fmt"
	"strings"
)

// Target and Frame are the runtime's public frame (render.ts), as deliveries carry it.
type Target struct {
	ID      string         `json:"id"`
	Label   string         `json:"label"`
	Event   string         `json:"event,omitempty"`
	Payload map[string]any `json:"payload,omitempty"`
}

func (t Target) isCoveredPlay() bool {
	return t.Event == "play" && t.Payload["covered"] == true
}

type Frame struct {
	ID       string   `json:"id"`
	Revision int      `json:"revision"`
	Image    string   `json:"image"`
	Targets  []Target `json:"targets"`
	Primary  []string `json:"primary"`
}

// WhatsApp clients draw at most twelve poll options.
const maxPollOptions = 12

const pollName = "Nossa vez · escolha uma jogada"

func shortLabel(label string) string {
	if after, ok := strings.CutPrefix(label, "Jogar "); ok {
		if idx := strings.Index(after, " · carta "); idx >= 0 {
			after = after[:idx]
		}
		return after
	}
	if label == "Abandonar partida" {
		return "Abandonar"
	}
	return label
}

// Caption formats the visible choices (excluding covered-* duplicates, which
// use a 0-prefix like 01) into a compact image caption matching numeric input.
func Caption(frame Frame, _ bool) string {
	var cards, other []string
	var hasCovered bool
	num := 0
	for _, target := range frame.Targets {
		if target.isCoveredPlay() {
			hasCovered = true
			continue
		}
		num++
		entry := fmt.Sprintf("%d. %s", num, shortLabel(target.Label))
		if target.Event == "play" {
			cards = append(cards, entry)
		} else {
			other = append(other, entry)
		}
	}
	if num == 0 {
		return "Fim de partida · mande /truco play pra jogar outra."
	}
	var lines []string
	if len(cards) > 0 {
		cardLine := strings.Join(cards, " · ")
		if hasCovered {
			cardLine += " (ex: 01 encobre)"
		}
		lines = append(lines, cardLine)
	}
	if len(other) > 0 {
		lines = append(lines, strings.Join(other, " · "))
	}
	return "Mande o nº:\n" + strings.Join(lines, "\n")
}

// PollOptions are the frame's primary targets' labels, in primary order. A vote
// reports only the SHA-256 of an option's name, which the runtime matches
// against these labels, so they must be distinct and unaltered. Every target
// stays reachable by number from the caption, so the cap drops no choice.
func PollOptions(frame Frame) ([]string, error) {
	labels := make(map[string]string, len(frame.Targets))
	for _, target := range frame.Targets {
		labels[target.ID] = target.Label
	}
	var options []string
	seen := map[string]bool{}
	for _, id := range frame.Primary {
		label, ok := labels[id]
		if !ok {
			return nil, fmt.Errorf("frame %s names primary %q outside its targets", frame.ID, id)
		}
		if label == "" || seen[label] {
			return nil, fmt.Errorf("frame %s has an empty or repeated primary label", frame.ID)
		}
		seen[label] = true
		options = append(options, label)
	}
	if len(options) == 0 {
		return nil, fmt.Errorf("frame %s has controls without primary targets", frame.ID)
	}
	if len(options) > maxPollOptions {
		options = options[:maxPollOptions]
	}
	return options, nil
}
