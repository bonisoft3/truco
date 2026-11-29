package main

import (
	"fmt"
	"log"
	"time"

	signal "go.mau.fi/libsignal/logger"
	waLog "go.mau.fi/whatsmeow/util/log"
)

// Logger keeps whatsmeow's warnings and errors and drops its debug and info
// levels, which dump protocol nodes. Only errors, strings, numbers and
// durations are formatted: nodes, byte slices, keys and JIDs print as their
// type, so neither key material nor account identifiers reach the log.
type Logger struct{ module string }

func (l Logger) Warnf(msg string, args ...any)  { l.output("WARN", msg, args) }
func (l Logger) Errorf(msg string, args ...any) { l.output("ERROR", msg, args) }
func (Logger) Infof(string, ...any)             {}
func (Logger) Debugf(string, ...any)            {}
func (l Logger) Sub(module string) waLog.Logger { return Logger{module: l.module + "/" + module} }

func (l Logger) output(level, msg string, args []any) {
	log.Printf("[%s %s] %s", l.module, level, fmt.Sprintf(msg, Redact(args)...))
}

type redacted string

func (r redacted) String() string { return "<" + string(r) + ">" }

func Redact(args []any) []any {
	safe := make([]any, len(args))
	for i, arg := range args {
		switch arg.(type) {
		case string, bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64, time.Duration:
			safe[i] = arg
		case error:
			safe[i] = arg.(error).Error()
		default:
			safe[i] = redacted(fmt.Sprintf("%T", arg))
		}
	}
	return safe
}

// libsignal logs serialization failures through its own global logger.
type signalLogger struct{}

func (signalLogger) Debug(string, string) {}
func (signalLogger) Info(string, string)  {}
func (signalLogger) Warning(caller, message string) {
	log.Printf("[libsignal WARN] %s %s", caller, message)
}
func (signalLogger) Error(caller, message string) {
	log.Printf("[libsignal ERROR] %s %s", caller, message)
}
func (signalLogger) Configure(string) {}

func init() { signal.Logger = signalLogger{} }
