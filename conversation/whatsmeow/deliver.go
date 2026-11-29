package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"sync"
)

// Outgoing is a part ready to send: media uploaded, poll built.
type Outgoing any

// Sender is WhatsApp as the delivery loop sees it. Prepare does everything
// that cannot reach the chat, so its failure leaves the part pending; Send's
// failure may have reached it.
type Sender interface {
	PrepareImage(ctx context.Context, png []byte, caption string) (Outgoing, error)
	PreparePoll(ctx context.Context, name string, options []string) (Outgoing, error)
	PrepareText(ctx context.Context, text string) (Outgoing, error)
	Send(ctx context.Context, conversation string, outgoing Outgoing) (string, error)
}

// Deliverer drains the runtime's outbox into WhatsApp.
type Deliverer struct {
	Channel *Channel
	Sender  Sender
	// Self is the self-chat conversation, whose caption is the private one.
	Self   func() string
	Record func(string)
}

func (d *Deliverer) prepare(ctx context.Context, part Delivery) (Outgoing, error) {
	switch part.Part {
	case "image":
		if part.Frame == nil {
			return nil, errors.New("image part without a frame")
		}
		encoded, ok := strings.CutPrefix(part.Frame.Image, "data:image/png;base64,")
		if !ok {
			return nil, errors.New("frame image is not a PNG data URL")
		}
		png, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			return nil, fmt.Errorf("frame image: %w", err)
		}
		return d.Sender.PrepareImage(ctx, png, Caption(*part.Frame, part.Conversation == d.Self()))
	case "controls":
		if part.Frame == nil {
			return nil, errors.New("controls part without a frame")
		}
		options, err := PollOptions(*part.Frame)
		if err != nil {
			return nil, err
		}
		return d.Sender.PreparePoll(ctx, pollName, options)
	case "notice":
		return d.Sender.PrepareText(ctx, part.Notice)
	}
	return nil, fmt.Errorf("unknown delivery part %q", part.Part)
}

// Deliver claims one part, sends it and settles it with WhatsApp's message ID.
// A failed send may still have reached the chat, so it is settled uncertain
// and returned: the worker stops for the operator.
func (d *Deliverer) Deliver(ctx context.Context, part Delivery) error {
	outgoing, err := d.prepare(ctx, part)
	if err != nil {
		return fmt.Errorf("preparing %s %s: %w", part.Part, part.ID, err)
	}
	if err := d.Channel.Claim(ctx, part.ID); err != nil {
		return err
	}
	providerID, err := d.Sender.Send(ctx, part.Conversation, outgoing)
	if err == nil && providerID == "" {
		err = errors.New("WhatsApp returned no message identity")
	}
	if err != nil {
		if settle := d.Channel.Uncertain(ctx, part.ID, err.Error()); settle != nil {
			return errors.Join(err, settle)
		}
		return fmt.Errorf("sending %s %s: %w", part.Part, part.ID, err)
	}
	if err := d.Channel.Sent(ctx, part.ID, providerID); err != nil {
		return err
	}
	if part.Frame != nil {
		d.Record(fmt.Sprintf("Delivered %s for revision %d.", part.Part, part.Frame.Revision))
	} else {
		d.Record(fmt.Sprintf("Delivered %s.", part.Part))
	}
	return nil
}

// Drain sends a chat's ready parts in order until none is ready.
func (d *Deliverer) Drain(ctx context.Context, conversation string) error {
	for {
		parts, err := d.Channel.Deliveries(ctx, []string{conversation})
		if err != nil {
			return err
		}
		if len(parts) == 0 {
			return nil
		}
		if err := d.Deliver(ctx, parts[0]); err != nil {
			return err
		}
	}
}

// Queue runs work in submission order per key; keys run independently. The
// first failure is fatal to the worker and goes to Failed.
type Queue struct {
	mu     sync.Mutex
	tails  map[string]chan struct{}
	Failed chan error
}

func NewQueue() *Queue {
	return &Queue{tails: map[string]chan struct{}{}, Failed: make(chan error, 1)}
}

func (q *Queue) Run(key string, work func() error) <-chan struct{} {
	q.mu.Lock()
	previous := q.tails[key]
	done := make(chan struct{})
	q.tails[key] = done
	q.mu.Unlock()
	go func() {
		defer close(done)
		if previous != nil {
			<-previous
		}
		if err := work(); err != nil {
			select {
			case q.Failed <- err:
			default:
			}
		}
	}()
	return done
}
