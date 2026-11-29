# Conversation surface

Status: promoted to `apps/truco/conversation/` over Truco's online match surface (`023_day_clock`, `024_conversation`); browser, PostgreSQL durability, Cloudflare Worker PGlite hatch, and unit/build gates verified; live WhatsApp QR pairing and live Cloudflare deploy remain manual operator steps.

The [[conversation-implementation|implementation guide]] documents the production runtime across Compose (`door` hatch) and Cloudflare Workers (`edge` hatch).

## Contract

A conversation surface presents one compact, player-specific screen above a secondary area of native actions and optional detail. Opening the keyboard displaces the secondary area. The screen still explains the current state and the decision the player faces. Native actions and language address the same rendered interaction targets; neither owns game rules.

The runtime drives Truco's existing 1v1 mecha match machine (`hybrid_truco_match`) through its public surface rows (`truco_match_open`, `truco_match_command`, `truco_match_seat`), giving conversation tables a 24-hour day clock (`clock: "day"`, `reserved: true`).

## Screen and interaction frame

One frame contains a revision, a PNG screenshot (rendered via Pronto's `raster` server), an accessible textual description, the visible controls bound to their entity and event payloads intersected with the seat's allowed `actions` and `available` slots, and up to three primary targets.

No card is promoted as a strategic recommendation. A response to a wager promotes `accept`, `fold`, and counter-`raise`; otherwise the primary controls expose the available cards without choosing one on the player's behalf.

Only the bound player's projected view reaches the renderer or language resolver. Full machine state stays in PostgreSQL / Cluster PGlite.

## Access control and isolation

- **Browser host** (`/conversation/`): per-session `HttpOnly; SameSite=Strict` cookie (`truco-session`), bounded active bindings (`256`), same-origin POST enforcement, CSP headers without inline scripts.
- **Channel API** (`/conversation/channel/*`): constant-time `Authorization: Bearer` against `CONVERSATION_CHANNEL_TOKEN` (fails closed with HTTP `503` when unset).
- **Explicit sender admission (Slice 3)**: non-browser bindings require an active row in `conversation.member (binding, sender)` (`revoked_at IS NULL`) before writing `conversation.input` or acting. `/channel/admit` and `/channel/revoke` take effect immediately for individual senders or whole bindings.
- **Frame isolation**: frame lookups filter by both `frame.id` and `binding.id`; a frame ID copied from another binding or room is refused as stale.
- **Retention**: `DurableRuntime.prune()` (`hatch.sweep()` on the Worker's hourly cron) removes settled deliveries, finished inputs, and unreferenced frames while preserving every active binding's current frame and any uncertain outbound delivery.
