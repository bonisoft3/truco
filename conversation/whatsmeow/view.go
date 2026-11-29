package main

import (
	"fmt"
	"strings"
)

// Target and Frame are the runtime's public frame (render.ts), as deliveries carry it.
type Target struct {
	ID    string `json:"id"`
	Label string `json:"label"`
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

// Caption numbers every target in frame order, the order the runtime reads a
// number back in; the text is the Baileys worker's (channel-view.mjs).
func Caption(frame Frame, selfChat bool) string {
	lines := make([]string, len(frame.Targets))
	for i, target := range frame.Targets {
		lines[i] = fmt.Sprintf("%d. %s", i+1, target.Label)
	}
	list := strings.Join(lines, "\n")
	if selfChat {
		return "Truco · sua mesa contra Nezinho\nMande o número da jogada:\n" + list
	}
	return "Truco ao vivo · o grupo joga junto contra Nezinho.\nToque num botão ou mande o número da jogada:\n" + list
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
