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

func TestCaptionNumbersVisibleTargetsCompactlyAndUsesZeroPrefixForCovered(t *testing.T) {
	playing := Frame{
		ID:       "f-play",
		Revision: 1,
		Targets: []Target{
			{ID: "play-0", Label: "Jogar Q♣ · carta 1", Event: "play", Payload: map[string]any{"slot": 0, "covered": false}},
			{ID: "play-1", Label: "Jogar Q♠ · carta 2", Event: "play", Payload: map[string]any{"slot": 1, "covered": false}},
			{ID: "play-2", Label: "Jogar Q♦ · carta 3", Event: "play", Payload: map[string]any{"slot": 2, "covered": false}},
			{ID: "raise", Label: "Pedir truco", Event: "raise"},
			{ID: "fold", Label: "Correr", Event: "fold"},
			{ID: "resign", Label: "Abandonar partida", Event: "resign"},
			{ID: "covered-0", Label: "Encobrir Q♣ · carta 1", Event: "play", Payload: map[string]any{"slot": 0, "covered": true}},
			{ID: "covered-1", Label: "Encobrir Q♠ · carta 2", Event: "play", Payload: map[string]any{"slot": 1, "covered": true}},
			{ID: "covered-2", Label: "Encobrir Q♦ · carta 3", Event: "play", Payload: map[string]any{"slot": 2, "covered": true}},
		},
	}
	wantPlay := "Mande o nº:\n1. Q♣ · 2. Q♠ · 3. Q♦ (ex: 01 encobre)\n4. Pedir truco · 5. Correr · 6. Abandonar"
	if got := Caption(playing, true); got != wantPlay {
		t.Fatalf("self playing caption:\ngot:  %q\nwant: %q", got, wantPlay)
	}
	if got := Caption(playing, false); got != wantPlay {
		t.Fatalf("group playing caption:\ngot:  %q\nwant: %q", got, wantPlay)
	}

	wager := frameOf([]string{"Pedir seis", "Aceitar", "Correr", "Abandonar partida"}, "accept", "fold")
	wantWager := "Mande o nº:\n1. Pedir seis · 2. Aceitar · 3. Correr · 4. Abandonar"
	if got := Caption(wager, false); got != wantWager {
		t.Fatalf("wager caption:\ngot:  %q\nwant: %q", got, wantWager)
	}

	handOver := frameOf([]string{"Próxima mão", "Abandonar partida"}, "next")
	wantHandOver := "Mande o nº:\n1. Próxima mão · 2. Abandonar"
	if got := Caption(handOver, true); got != wantHandOver {
		t.Fatalf("hand_over caption:\ngot:  %q\nwant: %q", got, wantHandOver)
	}

	finished := Frame{ID: "f-done", Revision: 9}
	wantFinished := "Fim de partida · mande /truco play pra jogar outra."
	if got := Caption(finished, false); got != wantFinished {
		t.Fatalf("finished caption:\ngot:  %q\nwant: %q", got, wantFinished)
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
