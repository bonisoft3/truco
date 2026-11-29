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
- **Discoverability (`#modal-online` + `/conversation/` hub)**:
  - Truco's online lobby (`apps/truco/arena.cue`, `#modal-online .play-in-chat`) exposes direct links to `/conversation/xmpp/` (instant browser guest chat via Converse.js) and `/conversation/` (the Channel Hub).
  - `GET /conversation/channels.json` reports the ordered channel catalog (`xmpp`, `telegram`, `discord`, `whatsapp` — Matrix dropped) from validated runtime configuration (`TELEGRAM_BOT_USERNAME`, `DISCORD_CLIENT_ID`, `WHATSAPP_BRIDGE_ENABLED`) so `/conversation/` shows live launch/invite links without embedding unconfigured runtime URLs inside the offline-first shell.
- **Channel adapters over `/conversation/channel/*`**:
  - **XMPP (`conversation/xmpp.ts` + `conversation/xmpp.html`)**: permissionless protocol floor supporting both PvP (public MUC table + private 1:1 DM hand) and vs-bot play.
  - **Personal WhatsApp linked device (`whatsmeow`)**: active adapter in `conversation/whatsmeow/` scoped strictly to **group vs bot (`shared-hand`)** + self-chat (no dedicated-number personal-account PvP; WhatsApp PvP waits until a WhatsApp Business number exists). Uses SQLite session persistence, explicit `senders` on `/channel/provision`, caption-numbered screenshots, primary-action polls (option SHA-256 digests), uncertain-send pause semantics, and `--runtime` / `CONVERSATION_CHANNEL_TOKEN`.
  - **Browser thin host (`/conversation/`)**: Channel Hub + built-in reference preview sharing the same `DurableRuntime` commands and cookie-scoped guest sessions.
  - **Planned PvP overlays**: **Telegram Bot API** (Group + 1:1 DM + inline buttons beneath screenshots) and **Discord Bot API** (public table channel + ephemeral private hand messages inside the channel), followed later by WhatsApp Business Cloud API when a business number is provisioned.
- **Tiers (`program.cue`)**:
  - `capabilities.raster: true` provisions Omnishell's `raster` service in Compose and as the `Raster` (`@cloudflare/containers` `Bridge`, `enableInternet = false`) Durable Object when `meta.cloudflare.workersPaid: true`.
  - `capabilities.hatches.conversation` declares `edge: { src: "conversation/dist/edge.js", route: "/conversation", secrets: ["CONVERSATION_CHANNEL_TOKEN"] }` alongside `door: { route: "/conversation", port: 8767 }` and the `cluster.surface.targets.conversation` Compose container.
- **WhatsApp worker (`conversation/whatsmeow/`)**:
  - Connects to `--runtime` / `TRUCO_CONVERSATION_URL` (default `http://127.0.0.1:8767/conversation`), authenticates via `--channel-token` file or `CONVERSATION_CHANNEL_TOKEN`, and passes explicit `senders` during `/channel/provision`.
  - Running `whatsmeow --pair` against a live phone and running live `wrangler deploy` remain manual operator steps.

See [[conversation-surface|Conversation surface]] and [[archive/2026-11-02-conversation-channels|Archived decision record: conversation channel adapters]].
