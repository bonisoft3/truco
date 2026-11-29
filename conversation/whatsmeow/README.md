# WhatsApp Truco worker (whatsmeow)

WhatsApp channel adapter for Truco's [[../../docs/conversation-surface|conversation surface]]: a linked device of a personal account, built on [whatsmeow](https://github.com/tulir/whatsmeow), speaking the `/channel/*` API of the [[../server.ts|conversation door]] or Cloudflare Worker edge hatch. It is polls-first.

Pins: Go 1.27.1 through this directory's `mise.toml` (with
`GOTOOLCHAIN=local`), `go.mau.fi/whatsmeow v0.0.0-20261028111316-d24d079a3755`,
`modernc.org/sqlite v1.61.0` (pure Go, so the binary is static) and the rest
in `go.sum`. The image builds on `golang:1.27.1-alpine` and runs on
`alpine/curl`, both by digest.

## Run

Start the Truco Compose stack (`../../saytw launch`) or deploy the Cloudflare Worker, then from this directory:

```sh
../../../saytw doctor
../../../saytw lint
../../../saytw test
../../../saytw build
CONVERSATION_CHANNEL_TOKEN=... ./truco-whatsmeow '--group=Exact group name' '--admit=5511999999999@s.whatsapp.net'
```

Flags: `--runtime` (or `TRUCO_CONVERSATION_URL`, default `http://127.0.0.1:8767/conversation`) selects the conversation runtime URL; `--group` selects the one joined group of that exact name, and none or several matches stop the worker before anything is sent; `--admit` (or `TRUCO_ADMIT_SENDERS`) admits comma-separated WhatsApp sender JIDs into the group binding; `--start` sends a new table to that group on launch; `--status-port` (default 8772) serves the status page on loopback; `--session` (default `.session`) holds the session store; `--channel-token` reads the bearer token file when `CONVERSATION_CHANNEL_TOKEN` is unset.

Without a linked session the worker refuses to start. `--pair` shows a pairing
QR on <http://127.0.0.1:8772> instead: run it only with the phone at hand,
since an unscanned QR expires and the worker then exits. The session is
`.session/whatsmeow.db`, a SQLite store in a `0700` directory, ignored by git;
it holds the device's keys and every sent poll's secret.

The image is `docker build -t truco-whatsmeow .`. It needs the runtime's
loopback origin, so it runs on the host network, with the session directory
and the channel token provided to it; the binary is the experiment's way to run.

## What it does

On connecting it provisions self-chat (`private`) and the group
(`shared-hand`), which sends nothing, marks parts in flight when it last
stopped `uncertain` (`/channel/interrupted`), then drains each chat's outbox.
Messages are admitted from those two chats only and become runtime inputs
keyed by their WhatsApp message ID, so a redelivered or offline message reads
its recorded outcome. History sync is not downloaded.

| Message | Input |
| --- | --- |
| `/truco` or `/truco-probe` from the linked account | `start` (wager) |
| One or two digits, quoting a message or not | `choice` by number |
| Other words quoting a message | `prompt`, interpreted only if the quote is a table's screenshot |
| The linked account's short unquoted group text | `choice` by label |
| A vote on a poll | `poll`: the poll's message ID and the chosen option's SHA-256 |
| A reply to the Baileys worker's native buttons | `target`, so screens sent before cutover stay usable |

A WhatsApp vote is encrypted under the poll's message secret, which whatsmeow
stored when this session sent the poll, and names its option only by SHA-256.
The worker decrypts it and passes the digest on; the runtime resolves the poll
through its `controls` delivery to that frame and matches the digest against
its primary labels. A retracted vote selects nothing and is ignored, as is a
vote on a poll this session did not send or one that fails to decrypt.

| Part | Sent as |
| --- | --- |
| `image` | the PNG with the caption numbering every target, the Baileys worker's text |
| `controls` | a single-choice poll of the frame's primary labels, in both chats |
| `notice` | text |

Primary targets are at most three, so the twelve-option cap never drops one;
every target stays reachable by number from the caption. A frame with one
primary target still gets a one-option poll, a tap that acts.

Each part is prepared first (image uploaded, poll built) while connected; a
failure there leaves it pending and stops the worker. It is then claimed, sent,
and settled `sent` with WhatsApp's message ID. A failed send is settled
`uncertain` and stops the worker non-zero: inspect `/channel/status` and
resend with `/channel/resend` only if it did not arrive. Chats drain
independently, each in order.

## Connection

whatsmeow reconnects by itself after a remote close, a keepalive failure, a
503 stream error, or a 500 or 503 connect failure, waiting two seconds longer
after each failed attempt; the worker allows ten attempts, then exits. On each
`Connected` it drains every admitted chat again. These end the worker: every
`PermanentDisconnect` (`LoggedOut`, which also deletes the stored session;
`StreamReplaced`, another client on these keys; `TemporaryBan`;
`ClientOutdated`; an unknown `ConnectFailure`; `CATRefreshError`), an unknown
`StreamError`, `PairError` and a pairing QR channel ending without success.
A part waits up to three minutes for a reconnect before it is given up unsent.

Logs carry whatsmeow's warnings and errors only. Its debug and info levels,
which dump protocol nodes, are dropped, and only strings, numbers and errors
are formatted into a line: nodes, byte slices, keys and JIDs print as their
type. whatsmeow's own messages may still name a chat in pre-formatted text.
The status page's events carry kinds, outcomes and revisions.

## Cutover and rollback

The runtime emits `controls` for self-chat too, so restart it from this tree
before cutover and only once the Baileys worker is stopped: that worker would
send a buttonless controls message to self-chat.

1. Stop the Baileys worker (`whatsapp/probe.mjs`, port 8768).
2. Restart the runtime from this tree (`../../../saytw launch`).
3. `./truco-whatsmeow --pair '--group=Anais do Bob'` and scan the QR at
   <http://127.0.0.1:8772> from WhatsApp → Linked devices. This is a new linked
   device beside the Baileys one.
4. Send `/truco` in Message yourself, vote in the poll; then in the group.
5. Unlink the Baileys device on the phone once this one has played a table.

Later starts omit `--pair`. Rollback: stop this worker, restart the runtime
from the commit before this change, start the Baileys worker; its `.auth`
session is untouched until unlinked. Polls sent by this worker cannot be read
by the Baileys worker; their tables continue by number.

## Checks

`go test` covers message-to-input mapping; votes forged by a member's and by
the linked account's own client, decrypted through a session store, plus a
vote on an unknown poll, a tampered one and one replayed under another sender;
poll options and their cap; the delivery loop against a fake channel port
(order, claim before send, `sent` with the provider ID, `uncertain` on a send
failure, pending on a prepare failure); the reconnect policy; the status page;
and log redaction. None of it reaches WhatsApp. Not yet shown on a phone: a
poll rendering in self-chat and in the group, and the linked account's own
votes arriving decryptable in either; a self-chat addressed by LID could store
the poll's secret under one address and receive votes under the other.
