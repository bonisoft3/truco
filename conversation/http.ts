import { HOST_ASSETS } from "./assets.generated.ts";
import { DurableRuntime, Refusal, type Input, type Transport } from "./durable.ts";
import { XmppHub } from "./xmpp.ts";

const BROWSER_BINDINGS = 256;
const GUEST_RATE_WINDOW_MS = 60_000;
const GUEST_RATE_LIMIT = 20;
const FORWARDED_HOST_RE = /^[a-z0-9._-]+(?::\d{1,5})?$/i;
const TELEGRAM_BOT_RE = /^[A-Za-z0-9_]{3,32}$/;
const DISCORD_CLIENT_ID_RE = /^\d{17,22}$/;

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const CSP = "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'";
const XMPP_CSP = "default-src 'self'; img-src 'self' data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'";

const STATIC_NAMES: Record<string, { asset: string; csp: string }> = {
  "/": {asset: "host.html", csp: CSP},
  "/host.js": {asset: "host.js", csp: CSP},
  "/host.css": {asset: "host.css", csp: CSP},
  "/oracle.svg": {asset: "oracle.svg", csp: CSP},
  "/xmpp/": {asset: "xmpp.html", csp: XMPP_CSP},
  "/xmpp/xmpp-client.js": {asset: "xmpp-client.js", csp: XMPP_CSP},
};

const ROUTES = [
  "/api/new",
  "/api/act",
  "/xmpp/guest",
  "/channel/provision",
  "/channel/admit",
  "/channel/revoke",
  "/channel/receive",
  "/channel/deliveries",
  "/channel/claim",
  "/channel/settle",
  "/channel/interrupted",
  "/channel/resend",
  "/channel/status",
  "/channel/xmpp/account",
];

const FRAME_IMAGE_RE = /^\/frames\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.png$/i;

function constantTimeEqual(a: string, b: string): boolean {
  const bytesA = new TextEncoder().encode(a);
  const bytesB = new TextEncoder().encode(b);
  const len = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < len; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

async function readBoundedText(request: Request, maxBytes = 8192): Promise<string | null> {
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function parseCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  const prefix = `${name}=`;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length);
  }
  return undefined;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

function clientKeyOf(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  return cfIp || "local";
}

function resolvePublicOrigin(request: Request, configuredOrigin?: string): string {
  if (configuredOrigin) return new URL(configuredOrigin).origin;
  const url = new URL(request.url);
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host"))?.split(",")[0]?.trim();
  if ((proto === "http" || proto === "https") && host && FORWARDED_HOST_RE.test(host)) {
    return `${proto}://${host}`;
  }
  return url.origin;
}

export type ChannelCatalogConfig = {
  telegramBot?: string;
  discordClientId?: string;
  whatsappEnabled?: boolean;
};

export type HandlerOptions = {
  runtime: DurableRuntime;
  channelToken?: string;
  language: boolean;
  modelName?: string;
  basePath: string;
  enforceHost?: string;
  publicOrigin?: string;
  xmppDomain?: string;
  channels?: ChannelCatalogConfig;
  upgradeWebSocket?: (request: Request, protocol: string) => { socket: WebSocket; response: Response };
};

function validateChannelCatalog(channels?: ChannelCatalogConfig): ChannelCatalogConfig {
  const telegramBot = channels?.telegramBot;
  if (telegramBot !== undefined && !TELEGRAM_BOT_RE.test(telegramBot)) {
    throw new Error(`Invalid Telegram bot username: ${telegramBot}`);
  }
  const discordClientId = channels?.discordClientId;
  if (discordClientId !== undefined && !DISCORD_CLIENT_ID_RE.test(discordClientId)) {
    throw new Error(`Invalid Discord client ID: ${discordClientId}`);
  }
  return {telegramBot, discordClientId, whatsappEnabled: Boolean(channels?.whatsappEnabled)};
}

function buildChannelCatalog(origin: string, prefix: string, xmppDomain: string, channels: ChannelCatalogConfig) {
  const wsOrigin = origin.replace(/^http(s?):\/\//, "ws$1://");
  const {telegramBot, discordClientId, whatsappEnabled} = channels;
  return [
    {
      id: "xmpp",
      name: "XMPP",
      available: true,
      modes: ["pvp", "bot"],
      webUrl: "./xmpp/",
      wsUrl: `${wsOrigin}${prefix}/xmpp-ws`,
      domain: xmppDomain,
    },
    {
      id: "telegram",
      name: "Telegram",
      available: Boolean(telegramBot),
      modes: ["pvp", "bot"],
      ...(telegramBot ? {botUrl: `https://t.me/${telegramBot}`, groupUrl: `https://t.me/${telegramBot}?startgroup=truco`} : {}),
    },
    {
      id: "discord",
      name: "Discord",
      available: Boolean(discordClientId),
      modes: ["pvp", "bot"],
      ...(discordClientId ? {inviteUrl: `https://discord.com/oauth2/authorize?client_id=${discordClientId}&scope=bot%20applications.commands`} : {}),
    },
    {
      id: "whatsapp",
      name: "WhatsApp",
      available: Boolean(whatsappEnabled),
      modes: ["bot"],
    },
  ];
}

export function createConversationHandler({
  runtime,
  channelToken,
  language,
  modelName,
  basePath,
  enforceHost,
  publicOrigin,
  xmppDomain = "truco.local",
  channels,
  upgradeWebSocket,
}: HandlerOptions) {
  const prefix = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  const channelCatalog = validateChannelCatalog(channels);
  const xmppHub = new XmppHub({runtime, domain: xmppDomain, language});
  const guestHits = new Map<string, number[]>();
  const allowNewGuest = (request: Request): boolean => {
    const now = Date.now();
    const key = clientKeyOf(request);
    if (guestHits.size > 128) {
      for (const [k, times] of guestHits) {
        if (!times.length || times[times.length - 1] <= now - GUEST_RATE_WINDOW_MS) guestHits.delete(k);
      }
    }
    const recent = (guestHits.get(key) ?? []).filter(t => t > now - GUEST_RATE_WINDOW_MS);
    if (recent.length >= GUEST_RATE_LIMIT) {
      guestHits.set(key, recent);
      return false;
    }
    recent.push(now);
    guestHits.set(key, recent);
    return true;
  };
  const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
    Response.json(body, {status, headers: {...HEADERS, ...extra}});

  async function routeChannel(path: string, input: Record<string, unknown>, string: (key: string, max?: number) => string | undefined) {
    if (path === "/channel/xmpp/account") {
      const username = string("username", 64), password = string("password", 256);
      if (!username || !password) throw new Refusal("XMPP username and password required");
      await runtime.createXmppAccount(username, password);
      return {username, jid: `${username}@${xmppHub.domain}`};
    }

    const transport = string("transport") as Transport | undefined;
    if (transport !== "whatsapp" && transport !== "xmpp") {
      throw new Refusal("Channel transport must be whatsapp or xmpp");
    }
    const id = string("id") ?? "";
    switch (path) {
      case "/channel/provision": {
        const audience = string("audience");
        const conversation = string("conversation");
        if (!conversation || (audience !== "private" && audience !== "shared-hand")) throw new Refusal("Conversation and audience required");
        const senders = Array.isArray(input.senders)
          ? input.senders.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 128)
          : [];
        if (Array.isArray(input.senders) && senders.length !== input.senders.length) throw new Refusal("Invalid sender list");
        return {binding: await runtime.provision(transport, conversation, audience, senders)};
      }
      case "/channel/admit": {
        const conversation = string("conversation"), sender = string("sender");
        if (!conversation || !sender) throw new Refusal("Conversation and sender required");
        await runtime.admitSender(transport, conversation, sender);
        return {};
      }
      case "/channel/revoke": {
        const conversation = string("conversation"), sender = string("sender");
        if (!conversation) throw new Refusal("Conversation required");
        if (sender) await runtime.revokeSender(transport, conversation, sender);
        else await runtime.revokeBinding(transport, conversation);
        return {};
      }
      case "/channel/receive": {
        const kind = string("kind");
        const base = {transport, conversation: string("conversation")!, message: string("message")!, sender: string("sender")!};
        if (!base.conversation || !base.message || !base.sender) throw new Refusal("Input identity required");
        const typed: Input = kind === "start" ? {...base, kind, scenario: input.scenario === "play" ? "play" : "wager"}
          : kind === "target" ? {...base, kind, frame: string("frame")!, target: string("target")!}
          : kind === "prompt" && string("prompt", 2000) && string("quoted")
            ? (() => {
              if (!language) throw new Refusal("Language is disabled in buttons-only mode");
              return {...base, kind, quoted: string("quoted"), prompt: string("prompt", 2000)!};
            })()
          : kind === "poll" && string("poll") && /^[0-9a-f]{64}$/.test(string("option", 64) ?? "")
            ? {...base, kind: "choice", quoted: string("poll"), option: string("option", 64)}
          : kind === "choice" && (Number.isInteger(input.number) || string("label", 64))
            ? {...base, kind, quoted: string("quoted"), ...(Number.isInteger(input.number) ? {number: input.number as number} : {label: string("label", 64)!})}
          : (() => { throw new Refusal("Unknown input kind"); })();
        const {outcome, notice, input: received} = await runtime.receive(typed);
        return {outcome, notice, input: received};
      }
      case "/channel/deliveries": {
        const conversations = input.conversations;
        if (!Array.isArray(conversations) || !conversations.length || conversations.some(c => typeof c !== "string")) throw new Refusal("Conversations required");
        return {deliveries: await runtime.deliveries(transport, conversations as string[])};
      }
      case "/channel/claim": await runtime.claim(id); return {};
      case "/channel/settle": {
        const sent = string("sent"), uncertain = string("uncertain", 200);
        if (Boolean(sent) === Boolean(uncertain)) throw new Refusal("Settle as sent or uncertain");
        await runtime.settleDelivery(id, sent ? {sent} : {uncertain: uncertain!});
        return {};
      }
      case "/channel/interrupted": return {uncertain: await runtime.interrupted(transport)};
      case "/channel/resend": await runtime.resend(id); return {};
      case "/channel/status": return await runtime.status();
    }
    throw new Error(`Unrouted channel path ${path}`);
  }

  return async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const resolvedOrigin = resolvePublicOrigin(request, publicOrigin);
    if (enforceHost && url.origin !== enforceHost) return new Response("Unexpected host", {status: 403});

    if (prefix && (url.pathname === prefix || url.pathname === `${prefix}/xmpp`) && request.method === "GET") {
      return new Response(null, {status: 302, headers: {location: `${url.pathname}/`, ...HEADERS}});
    }
    const relPath = prefix
      ? (url.pathname.startsWith(prefix + "/") ? url.pathname.slice(prefix.length) : null)
      : url.pathname;
    if (!relPath) return new Response("Not found", {status: 404});

    if (request.method === "GET" && relPath === "/health") {
      return json({ok: true});
    }

    if (request.method === "GET" && relPath === "/channels.json") {
      return json({channels: buildChannelCatalog(resolvedOrigin, prefix, xmppHub.domain, channelCatalog)});
    }

    if (request.method === "GET" && relPath === "/xmpp-ws") {
      if (!upgradeWebSocket) return new Response("WebSocket upgrade unavailable", {status: 501});
      const protocols = request.headers.get("sec-websocket-protocol") ?? "";
      if (!protocols.split(",").some(p => p.trim() === "xmpp")) {
        return new Response("Missing xmpp subprotocol", {status: 400});
      }
      const clientKey = clientKeyOf(request);
      const {socket, response} = upgradeWebSocket(request, "xmpp");
      xmppHub.attach(socket, resolvedOrigin, prefix, clientKey);
      return response;
    }

    if (request.method === "GET") {
      const frameMatch = FRAME_IMAGE_RE.exec(relPath);
      if (frameMatch) {
        const bytes = await runtime.frameImageForXmpp(frameMatch[1]);
        if (!bytes) return new Response("Not found", {status: 404});
        return new Response(bytes, {
          headers: {
            "content-type": "image/png",
            "cache-control": "private, max-age=3600",
            "x-content-type-options": "nosniff",
          },
        });
      }
      if (Object.hasOwn(STATIC_NAMES, relPath)) {
        const entry = STATIC_NAMES[relPath];
        const asset = HOST_ASSETS[entry.asset];
        return new Response(asset.body, {
          headers: {
            ...HEADERS,
            "content-type": `${asset.type}; charset=utf-8`,
            "content-security-policy": entry.csp,
          },
        });
      }
    }

    if (request.method !== "POST" || !ROUTES.includes(relPath)) return new Response("Not found", {status: 404});
    const channel = relPath.startsWith("/channel/");
    if (channel) {
      if (!channelToken) return new Response("Channel token not configured", {status: 503});
      const auth = request.headers.get("authorization") ?? "";
      const expected = `Bearer ${channelToken}`;
      if (!constantTimeEqual(auth, expected)) return new Response("Unauthorized channel", {status: 401});
    } else {
      const originHeader = request.headers.get("origin");
      if (!originHeader || (originHeader !== resolvedOrigin && originHeader !== url.origin)) {
        return new Response("Same-origin JSON required", {status: 403});
      }
    }
    if (!request.headers.get("content-type")?.startsWith("application/json")) {
      return new Response("JSON content-type required", {status: 403});
    }

    const text = await readBoundedText(request, 8192);
    if (text === null) return new Response("Request too large", {status: 413});
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return json({error: "Invalid JSON"}, 400);
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) return json({error: "Expected an object"}, 400);
    const string = (key: string, max = 128) =>
      typeof input[key] === "string" && (input[key] as string).length <= max ? input[key] as string : undefined;

    try {
      if (channel) return json(await routeChannel(relPath, input, string));
      const cookiePath = prefix || "/";
      const secureFlag = resolvedOrigin.startsWith("https://") ? "; Secure" : "";
      if (relPath === "/xmpp/guest") {
        if (!allowNewGuest(request)) {
          return json({error: "Too many XMPP guest requests"}, 429);
        }
        const parsedOrigin = new URL(resolvedOrigin);
        const websocketUrl = `${parsedOrigin.protocol === "https:" ? "wss:" : "ws:"}//${parsedOrigin.host}${prefix}/xmpp-ws`;
        const guestCookie = parseCookie(request.headers.get("cookie"), "truco-xmpp-guest");
        const guestParts = guestCookie?.split(".");
        const cookieUser = guestParts?.length === 2 ? guestParts[0] : undefined;
        const cookieSecret = guestParts?.length === 2 ? guestParts[1] : undefined;
        if (cookieUser && /^jogador-[0-9a-f]{8}$/.test(cookieUser) && cookieSecret && /^[0-9a-f]{32}$/.test(cookieSecret)) {
          const existingJid = `${cookieUser}@${xmppHub.domain}`;
          if (await runtime.lookup("xmpp", existingJid)) {
            const password = crypto.randomUUID();
            const secretHash = await sha256Hex(cookieSecret);
            if (await runtime.rotateXmppGuestPassword(cookieUser, secretHash, password)) {
              return json({jid: existingJid, password, botJid: xmppHub.botBareJid, websocketUrl}, 200, {
                "set-cookie": `truco-xmpp-guest=${cookieUser}.${cookieSecret}; HttpOnly; SameSite=Lax; Path=${cookiePath}${secureFlag}`,
              });
            }
          }
        }
        if (await runtime.countActiveGuests("xmpp") >= BROWSER_BINDINGS) {
          return json({error: "XMPP table limit reached"}, 409);
        }
        const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
        const username = `jogador-${suffix}`;
        const secret = crypto.randomUUID().replaceAll("-", "");
        const secretHash = await sha256Hex(secret);
        const password = crypto.randomUUID();
        const jid = `${username}@${xmppHub.domain}`;
        await runtime.createXmppAccount(username, password, {isGuest: true, guestSecretHash: secretHash});
        await runtime.provision("xmpp", jid, "private", [jid], {isGuest: true});
        return json({jid, password, botJid: xmppHub.botBareJid, websocketUrl}, 200, {
          "set-cookie": `truco-xmpp-guest=${username}.${secret}; HttpOnly; SameSite=Lax; Path=${cookiePath}${secureFlag}`,
        });
      }

      const cookie = parseCookie(request.headers.get("cookie"), "truco-session");
      const message = string("input");
      if (!message) return json({error: "Invalid action"}, 400);
      if (relPath === "/api/new") {
        let binding = cookie ? await runtime.lookup("browser", cookie) : undefined;
        const conversation = binding ? cookie! : crypto.randomUUID();
        if (!binding) {
          if (!allowNewGuest(request)) {
            return json({error: "Too many browser guest tables"}, 429);
          }
          if (await runtime.countActiveGuests("browser") >= BROWSER_BINDINGS) {
            return json({error: "Browser table limit reached"}, 409);
          }
          binding = await runtime.provision("browser", conversation, "private", [], {isGuest: true});
        }
        const answer = await runtime.receive({
          transport: "browser",
          conversation,
          message,
          sender: "browser",
          kind: "start",
          scenario: input.scenario === "wager" ? "wager" : "play",
        });
        return json({...answer, model: language ? (modelName ?? null) : null}, 200, {
          "set-cookie": `truco-session=${conversation}; HttpOnly; SameSite=Strict; Path=${cookiePath}${secureFlag}`,
        });
      }
      if (!cookie || !await runtime.lookup("browser", cookie)) {
        return json({error: "Sessão expirada. Abra uma nova mesa."}, 409);
      }
      const frame = string("frameId"), target = string("target"), prompt = string("prompt", 2000);
      if (!frame || Boolean(target) === Boolean(prompt)) return json({error: "Invalid action"}, 400);
      if (prompt && !language) return json({error: "Language is disabled in buttons-only mode"}, 400);
      const answer = await runtime.receive({
        transport: "browser",
        conversation: cookie,
        message,
        sender: "browser",
        ...(target ? {kind: "target" as const, frame, target} : {kind: "prompt" as const, frame, prompt: prompt!}),
      });
      return ["stale", "refused"].includes(answer.outcome) ? json({...answer, error: answer.notice}, 409) : json(answer);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return json({error: error.message}, 409);
    }
  };
}
