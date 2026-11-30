package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

// LIDLookup resolves WhatsApp LIDs to verified phone-number JIDs.
type LIDLookup interface {
	GetPNForLID(ctx context.Context, lid types.JID) (types.JID, error)
}

// Identity is the linked account; its self-chat may be addressed by phone
// number or by LID.
type Identity struct{ PN, LID types.JID }

func (id Identity) IsSelfChat(chat types.JID) bool {
	chat = chat.ToNonAD()
	return (!id.PN.IsEmpty() && chat == id.PN) || (!id.LID.IsEmpty() && chat == id.LID)
}

// SelectGroupInfo is the one joined group named exactly name; none or several is
// an error raised before anything is sent.
func SelectGroupInfo(groups []*types.GroupInfo, name string) (*types.GroupInfo, error) {
	var matches []*types.GroupInfo
	for _, group := range groups {
		if group.Name == name {
			matches = append(matches, group)
		}
	}
	if len(matches) != 1 {
		return nil, fmt.Errorf("expected one exact group match for %s; found %d. Nothing sent", name, len(matches))
	}
	return matches[0], nil
}

// SelectGroup is the JID of the one joined group named exactly name.
func SelectGroup(groups []*types.GroupInfo, name string) (types.JID, error) {
	group, err := SelectGroupInfo(groups, name)
	if err != nil {
		return types.EmptyJID, err
	}
	return group.JID, nil
}

// GroupLIDMap indexes verified bare-LID -> bare-PN mappings from a group's participant roster.
func GroupLIDMap(group *types.GroupInfo) map[types.JID]types.JID {
	out := make(map[types.JID]types.JID)
	if group == nil {
		return out
	}
	for _, p := range group.Participants {
		if !p.LID.IsEmpty() && !p.PhoneNumber.IsEmpty() {
			out[p.LID.ToNonAD()] = p.PhoneNumber.ToNonAD()
		} else if p.JID.Server == types.HiddenUserServer && !p.PhoneNumber.IsEmpty() {
			out[p.JID.ToNonAD()] = p.PhoneNumber.ToNonAD()
		} else if p.JID.Server == types.DefaultUserServer && !p.LID.IsEmpty() {
			out[p.LID.ToNonAD()] = p.JID.ToNonAD()
		}
	}
	return out
}

// CanonicalSender maps a WhatsApp sender JID to a canonical bare PN JID when a verified mapping exists, else its bare JID.
func CanonicalSender(ctx context.Context, jid types.JID, groupLIDs map[types.JID]types.JID, lids LIDLookup) (string, error) {
	bare := jid.ToNonAD()
	if bare.Server == types.HiddenUserServer {
		if pn, ok := groupLIDs[bare]; ok && !pn.IsEmpty() {
			return pn.ToNonAD().String(), nil
		}
		if lids != nil {
			pn, err := lids.GetPNForLID(ctx, bare)
			if err != nil {
				return "", err
			}
			if !pn.IsEmpty() {
				return pn.ToNonAD().String(), nil
			}
		}
	}
	return bare.String(), nil
}

// NormalizeAdmittedSenders validates and canonicalizes user-supplied JIDs for /channel/provision.
func NormalizeAdmittedSenders(ctx context.Context, raw []string, groupLIDs map[types.JID]types.JID, lids LIDLookup) ([]string, error) {
	seen := make(map[string]struct{})
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" {
			continue
		}
		parsed, err := types.ParseJID(trimmed)
		if err != nil || parsed.User == "" || parsed.Server == "" {
			return nil, fmt.Errorf("invalid admitted sender JID %q", trimmed)
		}
		canonical, err := CanonicalSender(ctx, parsed, groupLIDs, lids)
		if err != nil {
			return nil, fmt.Errorf("normalizing admitted sender %q: %w", trimmed, err)
		}
		if _, dup := seen[canonical]; !dup {
			seen[canonical] = struct{}{}
			out = append(out, canonical)
		}
	}
	return out, nil
}

// WhatsApp sends through a whatsmeow client.
type WhatsApp struct {
	Client *whatsmeow.Client
	// A part waits this long for a reconnect before the worker gives up on it unsent.
	Connection time.Duration
}

func (w WhatsApp) connected() error {
	if w.Client == nil || !w.Client.WaitForConnection(w.Connection) {
		return errors.New("WhatsApp is not connected")
	}
	return nil
}

func (w WhatsApp) PrepareImage(ctx context.Context, png []byte, caption string) (Outgoing, error) {
	if err := w.connected(); err != nil {
		return nil, err
	}
	upload, err := w.Client.Upload(ctx, png, whatsmeow.MediaImage)
	if err != nil {
		return nil, fmt.Errorf("upload: %w", err)
	}
	return &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
		Caption:       proto.String(caption),
		Mimetype:      proto.String("image/png"),
		URL:           proto.String(upload.URL),
		DirectPath:    proto.String(upload.DirectPath),
		MediaKey:      upload.MediaKey,
		FileEncSHA256: upload.FileEncSHA256,
		FileSHA256:    upload.FileSHA256,
		FileLength:    proto.Uint64(upload.FileLength),
	}}, nil
}

// PreparePoll is a single-choice poll. Its message secret, which every vote
// is encrypted under, is stored by whatsmeow when the poll is sent.
func (w WhatsApp) PreparePoll(_ context.Context, name string, options []string) (Outgoing, error) {
	if err := w.connected(); err != nil {
		return nil, err
	}
	return w.Client.BuildPollCreation(name, options, 1), nil
}

func (w WhatsApp) PrepareText(_ context.Context, text string) (Outgoing, error) {
	if err := w.connected(); err != nil {
		return nil, err
	}
	return &waE2E.Message{Conversation: proto.String(text)}, nil
}

func (w WhatsApp) Send(ctx context.Context, conversation string, outgoing Outgoing) (string, error) {
	if w.Client == nil {
		return "", errors.New("WhatsApp is not connected")
	}
	to, err := types.ParseJID(conversation)
	if err != nil {
		return "", err
	}
	response, err := w.Client.SendMessage(ctx, to, outgoing.(*waE2E.Message))
	return response.ID, err
}
