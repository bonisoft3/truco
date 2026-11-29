# Conversation channel adapters

Decision record (2026-11-02) · Status: **archived** (built for WhatsApp in `conversation/whatsmeow/` and XMPP in `conversation/xmpp.ts`; live contract lives in [[../conversation-implementation|Conversation surface implementation]]).

Truco's conversation runtime separates the game/durability core (`DurableRuntime` over `/conversation/channel/*`) from provider-specific transports.

- **Personal WhatsApp linked device (`whatsmeow`)**: active adapter in `apps/truco/conversation/whatsmeow/`. Uses SQLite session persistence, explicit sender admission on `/channel/provision`, caption-numbered screenshots, primary-action polls (matching option SHA-256 digests), uncertain-send pause semantics, and `--runtime` / `CONVERSATION_CHANNEL_TOKEN` targeting either Compose (`door`) or Cloudflare (`edge`).
- **Browser thin host (`/conversation/`)**: built-in reference adapter sharing the exact same `DurableRuntime` commands and cookie-scoped sessions.
- **Scoped XMPP-over-WebSocket + Converse.js (`/conversation/xmpp/` & `/conversation/xmpp-ws`)**: permissionless RFC 7395 WebSocket server inside the conversation hatch (`xmpp.ts`, `xmpp-xml.ts`) paired with vendored MPL-2.0 Converse.js 14.0.1 (OMEMO excluded). Gives automated Playwright CI and web users a real third-party chat client with non-anonymous MUC, `XEP-0066` inline screenshots, and `XEP-0313` MAM archive replay without external accounts or extra containers.
- **Future candidates**: Telegram Bot API, WhatsApp Business Cloud API, or Discord Interactions fit as stateless HTTP webhook modules beside `xmpp.ts` inside the same hatch.

See [[../conversation-surface|Conversation surface]] and [[../conversation-implementation|Conversation surface implementation]].
