package main

import (
	"fmt"

	"go.mau.fi/whatsmeow/types/events"
)

// whatsmeow reconnects by itself after a remote close, a keepalive failure,
// a 503 stream error or a 500/503 connect failure, waiting 2s longer per
// failed attempt. The hook bounds that: after the last attempt the worker exits.
const maxReconnectAttempts = 10

// AllowReconnect answers whatsmeow's AutoReconnectHook given its failed-attempt count.
func AllowReconnect(failures int) bool { return failures < maxReconnectAttempts }

// Connection is what a whatsmeow event means for the worker.
type Connection struct {
	State string
	// Exit is a reason the session cannot continue; the worker stops non-zero.
	Exit string
	// Ready means the session is open: admit chats and drain their outboxes.
	Ready bool
}

// Classify maps connection events. Disconnected and keepalive trouble are
// transient: whatsmeow reconnects. Every PermanentDisconnect (logged out,
// replaced by another client with these keys, banned, outdated, unknown
// connect failure, CAT refresh failure), an unknown stream error and a pairing
// failure end the worker. Other events are not about the connection.
func Classify(event any) (Connection, bool) {
	switch e := event.(type) {
	case *events.Connected:
		return Connection{State: "Connected", Ready: true}, true
	case *events.Disconnected:
		return Connection{State: "Disconnected; reconnecting"}, true
	case *events.KeepAliveTimeout:
		return Connection{State: fmt.Sprintf("Keepalive failing (%d); reconnecting if it persists", e.ErrorCount)}, true
	case *events.KeepAliveRestored:
		return Connection{State: "Connected"}, true
	case *events.PairSuccess:
		return Connection{State: "Paired; connecting"}, true
	case *events.QRScannedWithoutMultidevice:
		return Connection{State: "Enable multi-device on the phone, then scan again"}, true
	case *events.PairError:
		return Connection{State: "Pairing failed", Exit: "pairing failed: " + e.Error.Error()}, true
	case *events.StreamError:
		return Connection{State: "Stream error", Exit: "unknown stream error " + e.Code}, true
	case events.PermanentDisconnect:
		description := e.PermanentDisconnectDescription()
		return Connection{State: "Disconnected: " + description, Exit: "WhatsApp ended the session: " + description}, true
	}
	return Connection{}, false
}
