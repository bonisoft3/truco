# Conversation surface implementation

Truco's conversation surface lives in `apps/truco/conversation/` and runs from one core across both deployment tiers:

- **Schema (`023_day_clock` + `024_conversation`)**:
  - `023_day_clock` widens `truco_match` turn timers up to 24 hours (`86400000` ms) and adds `clock: "day"` (restricted to `reserved: "true"` tables) to `hybrid_truco_match.truco_create`.
  - `024_conversation` creates the `conversation` schema (`REVOKE ALL ON SCHEMA conversation FROM PUBLIC`) with `binding` (`revoked_at`, `is_guest`, `'xmpp'` transport), `member` (`(binding, sender)` admission and revocation), `xmpp_account` (PBKDF2-SHA256 credentials, `is_guest`), `input`, `publication`, `frame`, and `delivery`.
- **Shared runtime (`durable.ts`, `screen.ts`, `render.ts`, `http.ts`, `game.ts`, `xmpp.ts`, `xmpp-xml.ts`)**:
  - `db.ts` defines a driver-agnostic `ConversationDb` / `ConversationTx` interface using parameterized `$1..$N` queries (`jsonb` payloads and `jsonb_array_elements_text`), plus `pgliteDb` for Cloudflare Workers. `postgres-db.ts` provides `postgresDb` for PostgreSQL 18 (`isolation level read committed` + `40P01` deadlock retry) without bundling TCP sockets into Worker JS.
  - `build.ts` resolves `converse.js`, `@fontsource/barlow*`, `@fontsource/noto-sans-symbols-2`, and `saxes` from `conversation/deno.lock`, inlines font faces and UI HTML/CSS/JS plus stake ladders (`machines/match.js`) into `assets.generated.ts`, extracts the MPL-2.0 Converse subset (omitting GPLv3 libomemo/curve25519) into `dist/converse/`, and bundles `edge.ts` into `dist/edge.js`.
  - `render.ts` calls Omnishell's headless Chromium `/raster` endpoint over either HTTP (`server.ts` -> `PRONTO_RASTER_URL`) or Cloudflare Container Durable Object (`edge.ts` -> `env.RASTER`).
  - `xmpp.ts` + `xmpp-xml.ts` implement a scoped RFC 7395 XMPP-over-WebSocket server (`/conversation/xmpp-ws`) backed by `saxes`, paired with **Converse.js 14.0.1** (`/conversation/xmpp/`), delivering each frame in two ordered parts (pure OOB PNG screenshot at `/conversation/frames/<id>.png` first, followed by numbered options below with `0`-prefixed covered plays like `01`), plus member-authorized non-anonymous MUC rooms (`XEP-0045`), replies (`XEP-0461`), and MAM archive replay (`XEP-0313`).
- **Discoverability (`#modal-online` + `/conversation/embed/`)**:
  - Truco's online lobby (`apps/truco/arena.cue`, `#modal-online .play-in-chat`) ends with a single **Jogar pelo chat** toggle (`#btn-open-chat`) that swaps `#modal-online` in-place to `#modal-chat-body` (`../conversation/embed/`, with `#btn-chat-back` to return to the bar).
  - `/conversation/embed/` exposes only currently wired channels: **WhatsApp · Grupo vs Bot** when `/whatsapp/status` responds (live QR pairing, group selector, start/unlink) and **XMPP** (`../xmpp/?embed=1`), with Converse.js themed to match Boteco Truco (`xmpp-boteco.css`).
  - `GET /conversation/channels.json` reports wired channel availability (`xmpp`, plus `whatsapp` when enabled) for `/conversation/`.
- **Channel adapters over `/conversation/channel/*`**:
  - **XMPP (`conversation/xmpp.ts` + `conversation/xmpp.html`)**: permissionless protocol floor supporting both PvP (public MUC table + private 1:1 DM hand) and vs-bot play, embeddable via `?embed=1`.
  - **Personal WhatsApp linked device (`whatsmeow` container hatch)**: modeled in `program.cue` as `capabilities.hatches.whatsapp` (`kind: "container"`, `door: { route: "/whatsapp", port: 8772 }`) backed by SQLite (`whatsmeow.db`) in `conversation/whatsmeow/`. Scoped strictly to **group vs bot (`shared-hand`)** + self-chat, exposing `/whatsapp/{health,status,groups,pair,start,unlink}` for in-app pairing and group table starts alongside its CLI mode. Running personal WhatsApp on Cloudflare (`edge` container + keep-alive + SQLite state sync) is deferred to the Cloudflare follow-up.
  - **Browser thin host (`/conversation/`)**: preview/inspector + wired channels over `DurableRuntime` commands and cookie-scoped guest sessions.
- **Tiers (`program.cue`)**:
  - `capabilities.raster: true` provisions Omnishell's `raster` service in Compose and as the `Raster` (`@cloudflare/containers` `Bridge`, `enableInternet = false`) Durable Object when `meta.cloudflare.workersPaid: true`.
  - `capabilities.hatches.conversation` declares `edge: { src: "conversation/dist/edge.js", route: "/conversation", secrets: ["CONVERSATION_CHANNEL_TOKEN"] }` alongside `door: { route: "/conversation", port: 8767 }` and the `cluster.surface.targets.conversation` Compose container.
- **WhatsApp worker (`conversation/whatsmeow/`)**:
  - Connects to `--runtime` / `TRUCO_CONVERSATION_URL` (default `http://127.0.0.1:8767/conversation`), authenticates via `--channel-token` file or `CONVERSATION_CHANNEL_TOKEN`, and passes explicit `senders` during `/channel/provision`.
  - Running `whatsmeow --pair` against a live phone and running live `wrangler deploy` remain manual operator steps.

See [[conversation-surface|Conversation surface]] and [[archive/2026-11-02-conversation-channels|Archived decision record: conversation channel adapters]].
