package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waAdv"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func number(n int) *int { return &n }

func TestMessagesBecomeInputsOnlyThroughAdmittedShapes(t *testing.T) {
	type who struct{ fromMe, selfChat bool }
	self, member, linked := who{true, true}, who{false, false}, who{true, false}
	cases := []struct {
		name    string
		content Content
		who     who
		want    *Input
	}{
		{"a quoted number names its screenshot", Content{Text: "2", Quoted: "image"}, self, &Input{Kind: "choice", Number: number(2), Quoted: "image"}},
		{"a bare number needs no quote", Content{Text: "2"}, self, &Input{Kind: "choice", Number: number(2)}},
		{"zero prefix marks a covered play", Content{Text: "01"}, self, &Input{Kind: "choice", Number: number(1), Covered: true}},
		{"zero space digit marks a covered play", Content{Text: "0 2"}, member, &Input{Kind: "choice", Number: number(2), Covered: true}},
		{"quoted zero prefix keeps quoted message id", Content{Text: "03", Quoted: "image"}, member, &Input{Kind: "choice", Number: number(3), Covered: true, Quoted: "image"}},
		{"bare zero is not a numeric choice", Content{Text: "0"}, member, &Input{Kind: "choice", Label: "0"}},
		{"group members may answer by number", Content{Text: " 3 "}, member, &Input{Kind: "choice", Number: number(3)}},
		{"member short text is matched deterministically without LLM", Content{Text: "bora jogar"}, member, &Input{Kind: "choice", Label: "bora jogar"}},
		{"the linked account's group text is a label", Content{Text: "Aceitar"}, linked, &Input{Kind: "choice", Label: "Aceitar"}},
		{"self-chat words are deterministic choice labels", Content{Text: "Aceitar"}, self, &Input{Kind: "choice", Label: "Aceitar"}},
		{"only the linked account starts a table", Content{Text: "/truco"}, member, nil},
		{"non-owner /truco play is ignored", Content{Text: "/truco play"}, member, nil},
		{"the linked account starts a wager table", Content{Text: "/truco"}, linked, &Input{Kind: "start", Scenario: "wager"}},
		{"the linked account starts a wager table explicitly", Content{Text: "/truco wager"}, self, &Input{Kind: "start", Scenario: "wager"}},
		{"the linked account starts a direct play table", Content{Text: "/truco play"}, self, &Input{Kind: "start", Scenario: "play"}},
		{"stop command is not forwarded as a choice label", Content{Text: "/truco parar"}, linked, nil},
		{"a native button carries frame and target", Content{Button: "f-1:play-0"}, member, &Input{Kind: "target", Frame: "f-1", Target: "play-0"}},
		{"a button without a frame is nothing", Content{Button: "no-frame"}, member, nil},
		{"words quoting a message are interpreted", Content{Text: "truco nele!", Quoted: "image"}, member, &Input{Kind: "prompt", Quoted: "image", Prompt: "truco nele!"}},
		{"self-chat words quoting a message are interpreted", Content{Text: "truco nele!", Quoted: "image"}, self, &Input{Kind: "prompt", Quoted: "image", Prompt: "truco nele!"}},
		{"unquoted words are only matched against labels", Content{Text: "truco nele!"}, linked, &Input{Kind: "choice", Label: "truco nele!"}},
		{"member unquoted text stays choice-only (never prompt)", Content{Text: "truco nele!"}, member, &Input{Kind: "choice", Label: "truco nele!"}},
		{"three digits stay short label rather than numeric choice", Content{Text: "123"}, member, &Input{Kind: "choice", Label: "123"}},
		{"a label beyond 64 UTF-16 units is not sent", Content{Text: strings.Repeat("🂡", 33)}, linked, nil},
	}
	for _, c := range cases {
		if got := ChannelInput(c.content, c.who.fromMe, c.who.selfChat); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
	for _, cmd := range []string{"/truco parar", "/truco sair", "/truco stop"} {
		if !IsStopCommand(Content{Text: " " + cmd + " "}, true) {
			t.Errorf("%q with fromMe=true must be stop command", cmd)
		}
		if IsStopCommand(Content{Text: cmd}, false) {
			t.Errorf("%q with fromMe=false must not be stop command", cmd)
		}
	}
}

func TestContentReadsTextQuotesAndBaileysButtons(t *testing.T) {
	cases := []struct {
		message *waE2E.Message
		want    Content
	}{
		{&waE2E.Message{Conversation: proto.String("2")}, Content{Text: "2"}},
		{&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("2"),
			ContextInfo: &waE2E.ContextInfo{StanzaID: proto.String("image")}}}, Content{Text: "2", Quoted: "image"}},
		{&waE2E.Message{ButtonsResponseMessage: &waE2E.ButtonsResponseMessage{SelectedButtonID: proto.String("f:accept")}}, Content{Button: "f:accept"}},
		{&waE2E.Message{TemplateButtonReplyMessage: &waE2E.TemplateButtonReplyMessage{SelectedID: proto.String("f:fold")}}, Content{Button: "f:fold"}},
		{&waE2E.Message{InteractiveResponseMessage: &waE2E.InteractiveResponseMessage{InteractiveResponseMessage: &waE2E.InteractiveResponseMessage_NativeFlowResponseMessage_{
			NativeFlowResponseMessage: &waE2E.InteractiveResponseMessage_NativeFlowResponseMessage{ParamsJSON: proto.String(`{"id":"f:fold"}`)}}}}, Content{Button: "f:fold"}},
	}
	for _, c := range cases {
		if got := ContentOf(c.message); got != c.want {
			t.Errorf("%v: got %+v, want %+v", c.message, got, c.want)
		}
	}
	for _, params := range []string{"{}", "null", "invalid"} {
		message := &waE2E.Message{InteractiveResponseMessage: &waE2E.InteractiveResponseMessage{InteractiveResponseMessage: &waE2E.InteractiveResponseMessage_NativeFlowResponseMessage_{
			NativeFlowResponseMessage: &waE2E.InteractiveResponseMessage_NativeFlowResponseMessage{ParamsJSON: proto.String(params)}}}}
		if !ContentOf(message).InvalidReply {
			t.Errorf("%s must be an invalid reply", params)
		}
	}
}

func TestPollInputNeedsExactlyOneOption(t *testing.T) {
	digest := sha256.Sum256([]byte("Aceitar"))
	got := PollInput("poll-1", &waE2E.PollVoteMessage{SelectedOptions: [][]byte{digest[:]}})
	// The runtime matches this hex against SHA-256 of the frame's labels.
	if !reflect.DeepEqual(got, &Input{Kind: "poll", Poll: "poll-1", Option: hex.EncodeToString(digest[:])}) {
		t.Fatalf("got %+v", got)
	}
	if PollInput("poll-1", &waE2E.PollVoteMessage{}) != nil {
		t.Fatal("a retracted vote asks nothing")
	}
	if PollInput("poll-1", &waE2E.PollVoteMessage{SelectedOptions: [][]byte{digest[:], digest[:]}}) != nil {
		t.Fatal("a single-choice poll never reports two options")
	}
}

// account is a whatsmeow client on its own store, with no connection.
func account(t *testing.T, jid types.JID) *whatsmeow.Client {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "store.db")+"?_pragma=foreign_keys(1)")
	if err != nil {
		t.Fatal(err)
	}
	container := sqlstore.NewWithDB(db, "sqlite", Logger{module: "Test"})
	if err := container.Upgrade(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { container.Close() })
	device := container.NewDevice()
	device.ID = &jid
	// Placeholder signatures of the lengths the schema checks; nothing verifies them offline.
	device.Account = &waAdv.ADVSignedDeviceIdentity{Details: []byte{}, AccountSignature: make([]byte, 64), AccountSignatureKey: make([]byte, 32), DeviceSignature: make([]byte, 64)}
	if err := device.Save(context.Background()); err != nil {
		t.Fatal(err)
	}
	return whatsmeow.NewClient(device, Logger{module: "Test"})
}

// Forged votes, encrypted as the voter's client would, decrypt through the
// worker's store into the digest the runtime matches.
func TestPollVotesDecryptThroughTheSessionStore(t *testing.T) {
	ctx := context.Background()
	me := types.NewJID("5511999990001", types.DefaultUserServer)
	worker := account(t, types.NewADJID(me.User, 0, 7))
	group := types.NewJID("120363000000000001", types.GroupServer)
	secret := []byte(strings.Repeat("s", 32))
	poll := types.MessageID("3EB0POLL")
	labels := []string{"Aceitar", "Correr", "Pedir seis"}
	// whatsmeow stores a sent poll's secret under the chat and the linked account.
	for _, chat := range []types.JID{group, me} {
		if err := worker.Store.MsgSecrets.PutMessageSecret(ctx, chat, me, poll, secret); err != nil {
			t.Fatal(err)
		}
	}
	vote := func(voter *whatsmeow.Client, info types.MessageInfo, label string) *waE2E.PollUpdateMessage {
		t.Helper()
		if err := voter.Store.MsgSecrets.PutMessageSecret(ctx, info.Chat, me, poll, secret); err != nil {
			t.Fatal(err)
		}
		update, err := voter.EncryptPollVote(ctx, &info, &waE2E.PollVoteMessage{SelectedOptions: whatsmeow.HashPollOptions([]string{label})})
		if err != nil {
			t.Fatal(err)
		}
		return update
	}
	read := func(event *events.Message) *Input {
		t.Helper()
		decrypted, err := worker.DecryptPollVote(ctx, event)
		if err != nil {
			t.Fatal(err)
		}
		return PollInput(event.Message.GetPollUpdateMessage().GetPollCreationMessageKey().GetID(), decrypted)
	}
	expect := func(got *Input, label string) {
		t.Helper()
		digest := sha256.Sum256([]byte(label))
		if got == nil || got.Poll != string(poll) || got.Option != hex.EncodeToString(digest[:]) {
			t.Fatalf("got %+v for %s", got, label)
		}
	}

	member := types.NewJID("5511999990002", types.DefaultUserServer)
	memberVote := vote(account(t, member), types.MessageInfo{MessageSource: types.MessageSource{Chat: group, Sender: me, IsGroup: true}, ID: poll}, labels[1])
	expect(read(&events.Message{Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: group, Sender: member, IsGroup: true}, ID: "VOTE1"},
		Message: &waE2E.Message{PollUpdateMessage: memberVote}}), labels[1])

	// The linked account votes from the phone, another device of the same user.
	phone := account(t, me)
	for _, chat := range []types.JID{group, me} {
		own := vote(phone, types.MessageInfo{MessageSource: types.MessageSource{Chat: chat, Sender: me, IsFromMe: true, IsGroup: chat == group}, ID: poll}, labels[2])
		expect(read(&events.Message{Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: chat, Sender: me, IsFromMe: true, IsGroup: chat == group}, ID: "VOTE2"},
			Message: &waE2E.Message{PollUpdateMessage: own}}), labels[2])
	}

	unknown := proto.Clone(memberVote).(*waE2E.PollUpdateMessage)
	unknown.PollCreationMessageKey.ID = proto.String("3EB0OTHER")
	_, err := worker.DecryptPollVote(ctx, &events.Message{Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: group, Sender: member, IsGroup: true}, ID: "VOTE3"},
		Message: &waE2E.Message{PollUpdateMessage: unknown}})
	if !errors.Is(err, whatsmeow.ErrOriginalMessageSecretNotFound) {
		t.Fatalf("a vote on a poll this session never sent: %v", err)
	}
	forged := proto.Clone(memberVote).(*waE2E.PollUpdateMessage)
	forged.Vote.EncPayload[0] ^= 1
	if _, err := worker.DecryptPollVote(ctx, &events.Message{Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: group, Sender: member, IsGroup: true}, ID: "VOTE4"},
		Message: &waE2E.Message{PollUpdateMessage: forged}}); err == nil {
		t.Fatal("a tampered vote must not decrypt")
	}
	impostor := types.NewJID("5511999990003", types.DefaultUserServer)
	if _, err := worker.DecryptPollVote(ctx, &events.Message{Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: group, Sender: impostor, IsGroup: true}, ID: "VOTE5"},
		Message: &waE2E.Message{PollUpdateMessage: memberVote}}); err == nil {
		t.Fatal("a vote replayed under another sender must not decrypt")
	}
}

func TestSelfChatIsTheAccountByNumberOrLID(t *testing.T) {
	id := Identity{PN: types.NewJID("123", types.DefaultUserServer), LID: types.NewJID("456", types.HiddenUserServer)}
	for _, chat := range []types.JID{types.NewJID("123", types.DefaultUserServer), types.NewADJID("123", 0, 4), types.NewJID("456", types.HiddenUserServer)} {
		if !id.IsSelfChat(chat) {
			t.Errorf("%s is self-chat", chat)
		}
	}
	for _, chat := range []types.JID{types.NewJID("999", types.DefaultUserServer), types.NewJID("123", types.GroupServer), types.StatusBroadcastJID} {
		if id.IsSelfChat(chat) {
			t.Errorf("%s is not self-chat", chat)
		}
	}
}

func TestGroupSelectionRefusesZeroOrSeveralMatches(t *testing.T) {
	named := func(name, id string) *types.GroupInfo {
		return &types.GroupInfo{JID: types.NewJID(id, types.GroupServer), GroupName: types.GroupName{Name: name}}
	}
	groups := []*types.GroupInfo{named("Anais", "1"), named("Anais do Bob", "2"), named("Twice", "3"), named("Twice", "4")}
	if jid, err := SelectGroup(groups, "Anais do Bob"); err != nil || jid.User != "2" {
		t.Fatalf("exact match: %v %v", jid, err)
	}
	for _, name := range []string{"anais do bob", "Twice", "Missing"} {
		if _, err := SelectGroup(groups, name); err == nil {
			t.Errorf("%q must be refused", name)
		}
	}
}

type stubLIDLookup struct {
	pnByLID map[types.JID]types.JID
	err     error
}

func (s stubLIDLookup) GetPNForLID(_ context.Context, lid types.JID) (types.JID, error) {
	if s.err != nil {
		return types.EmptyJID, s.err
	}
	return s.pnByLID[lid.ToNonAD()], nil
}

func TestCanonicalSenderNormalizesPNAndLIDAcrossRosterAndStore(t *testing.T) {
	ctx := context.Background()
	groupPN := types.NewJID("5511999999999", types.DefaultUserServer)
	groupLID := types.NewJID("987654321", types.HiddenUserServer)
	storePN := types.NewJID("5511888888888", types.DefaultUserServer)
	storeLID := types.NewJID("123456789", types.HiddenUserServer)

	groupInfo := &types.GroupInfo{
		JID: types.NewJID("1203630001", types.GroupServer),
		Participants: []types.GroupParticipant{
			{JID: groupLID, PhoneNumber: groupPN, LID: groupLID},
		},
	}
	groupMap := GroupLIDMap(groupInfo)
	lookup := stubLIDLookup{pnByLID: map[types.JID]types.JID{storeLID: storePN}}

	admitted, err := NormalizeAdmittedSenders(ctx, []string{" 5511999999999:2@s.whatsapp.net ", "123456789@lid", "5511999999999@s.whatsapp.net"}, groupMap, lookup)
	if err != nil {
		t.Fatalf("normalize admitted senders: %v", err)
	}
	if len(admitted) != 2 || admitted[0] != "5511999999999@s.whatsapp.net" || admitted[1] != "5511888888888@s.whatsapp.net" {
		t.Fatalf("unexpected normalized admitted senders: %v", admitted)
	}

	// Incoming LID-addressed group message from phone-number-admitted friend resolves to the same canonical PN JID.
	gotGroup, err := CanonicalSender(ctx, types.JID{User: "987654321", Device: 4, Server: types.HiddenUserServer}, groupMap, nil)
	if err != nil || gotGroup != admitted[0] {
		t.Fatalf("expected %q for LID-addressed roster sender, got %q (err=%v)", admitted[0], gotGroup, err)
	}

	// Store fallback maps LIDs absent from the group roster snapshot.
	gotStore, err := CanonicalSender(ctx, types.JID{User: "123456789", Device: 2, Server: types.HiddenUserServer}, map[types.JID]types.JID{}, lookup)
	if err != nil || gotStore != admitted[1] {
		t.Fatalf("expected %q from store fallback, got %q (err=%v)", admitted[1], gotStore, err)
	}

	// Unmapped LID remains an isolated bare @lid JID without matching any PN.
	unmapped, err := CanonicalSender(ctx, types.JID{User: "555555", Device: 1, Server: types.HiddenUserServer}, groupMap, lookup)
	if err != nil || unmapped != "555555@lid" {
		t.Fatalf("expected unmapped bare @lid, got %q (err=%v)", unmapped, err)
	}

	if _, err := NormalizeAdmittedSenders(ctx, []string{"not-a-jid"}, groupMap, lookup); err == nil {
		t.Fatal("expected invalid admitted JID to fail loudly")
	}
	if _, err := CanonicalSender(ctx, groupLID, map[types.JID]types.JID{}, stubLIDLookup{err: errors.New("sqlite busy")}); err == nil {
		t.Fatal("expected LID store lookup error to surface")
	}
}
