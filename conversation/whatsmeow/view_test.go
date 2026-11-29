package main

import (
	"fmt"
	"strings"
	"testing"
)

func frameOf(labels []string, primary ...string) Frame {
	frame := Frame{ID: "f-1", Revision: 3}
	for i, label := range labels {
		frame.Targets = append(frame.Targets, Target{ID: fmt.Sprintf("t%d", i), Label: label})
	}
	frame.Primary = primary
	return frame
}

func TestCaptionNumbersEveryTargetInBothChats(t *testing.T) {
	frame := frameOf([]string{"Aceitar", "Correr"}, "t0")
	self, group := Caption(frame, true), Caption(frame, false)
	// The Baileys worker's captions, so a chat sees no change at cutover.
	if self != "Truco · sua mesa contra Nezinho\nMande o número da jogada:\n1. Aceitar\n2. Correr" {
		t.Fatalf("self caption %q", self)
	}
	if group != "Truco ao vivo · o grupo joga junto contra Nezinho.\nToque num botão ou mande o número da jogada:\n1. Aceitar\n2. Correr" {
		t.Fatalf("group caption %q", group)
	}
}

func TestPollOptionsArePrimaryLabelsInPrimaryOrder(t *testing.T) {
	options, err := PollOptions(frameOf([]string{"Jogar 4♦", "Truco", "Correr"}, "t1", "t0"))
	if err != nil || strings.Join(options, "|") != "Truco|Jogar 4♦" {
		t.Fatalf("options %q, %v", options, err)
	}
	single, err := PollOptions(frameOf([]string{"Próxima mão"}, "t0"))
	if err != nil || len(single) != 1 {
		t.Fatalf("a single primary target is still a one-option poll: %q, %v", single, err)
	}
}

func TestPollOptionsCapAtTwelve(t *testing.T) {
	var labels, primary []string
	for i := range 14 {
		labels = append(labels, fmt.Sprintf("Opção %d", i))
		primary = append(primary, fmt.Sprintf("t%d", i))
	}
	options, err := PollOptions(frameOf(labels, primary...))
	if err != nil || len(options) != 12 || options[11] != "Opção 11" {
		t.Fatalf("options %q, %v", options, err)
	}
}

func TestPollOptionsRefuseFramesAVoteCouldNotName(t *testing.T) {
	for name, frame := range map[string]Frame{
		"no primary":      frameOf([]string{"Aceitar"}),
		"unknown primary": frameOf([]string{"Aceitar"}, "nope"),
		"repeated label":  frameOf([]string{"Jogar", "Jogar"}, "t0", "t1"),
		"empty label":     frameOf([]string{""}, "t0"),
	} {
		if _, err := PollOptions(frame); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}
