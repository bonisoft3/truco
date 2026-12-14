package truco

// The native proof runs last: it copies a database per case on the stack's
// own server, and no suite after it shares the server with that work.
build: hostIntegration: suites: ["replay", "check-acceptance", "visual", "check-mecha-native"]
