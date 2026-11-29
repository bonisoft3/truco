import { assert, assertEquals, assertThrows } from "@std/assert";
import { normalizeBytes, pgliteDb } from "./db.ts";
import { DurableRuntime } from "./durable.ts";
import { targetAllowed, type Target, type View } from "./game.ts";
import { createConversationHandler } from "./http.ts";
import { validateDecision } from "./resolve.ts";
import { screen } from "./screen.ts";

const play = (slot: number, covered = false): Target => ({id: `play-${slot}`, label: "card", event: "play", payload: {slot, covered}});

Deno.test("a rendered control is a target only while the projection permits its event and slot", () => {
  const view = {actions: ["play", "raise"], available: [1, 2]} as View;
  assert(targetAllowed(play(1), view) && targetAllowed(play(2, true), view), "Available slots are targets, face up or covered");
  assert(!targetAllowed(play(0), view), "A played slot must be excluded even if its button is still drawn");
  assert(!targetAllowed({id: "accept", label: "Aceitar", event: "accept", payload: {}}, view), "An event the machine does not offer is excluded");
});

Deno.test("model output cannot invent a target, execute while clarifying, or exceed the plan bound", () => {
  const frame = {targets: [play(0)]};
  for (const output of [
    {targets: ["resign"], clarification: ""},
    {targets: ["play-0"], clarification: "Which card?"},
    {targets: [], clarification: ""},
    {targets: Array(5).fill("play-0"), clarification: ""},
  ]) {
    let refused = false;
    try { validateDecision(output, frame); } catch { refused = true; }
    assert(refused, "Invalid resolver output passed validation");
  }
  assert(validateDecision({targets: [], clarification: "Qual carta?"}, frame).targets.length === 0, "Clarification should not execute");
});

const sampleView = (patch: Partial<View>): View => ({
  phase: "playing", hand: [28, 5, 38], available: [0, 1, 2], actions: ["play", "raise", "resign"], turn: "a", seat: "a",
  stake: 2, offer: 0, hand_no: 1, goal: 12, variant: "mineiro", score_a: 0, score_b: 0, games_a: 0, games_b: 0,
  result: "", winner: "", opponent_count: 3, tricks: [], plays: [], log: [], ...patch,
});

Deno.test("a call is named by its rung on the variant's ladder, not by what it is worth", () => {
  const html = screen(sampleView({phase: "wager", offer: 8, stake: 4, actions: ["accept", "fold", "raise"]}));
  assert(html.includes(">SEIS!<"), "Offer of 8 in Mineiro must shout seis");
  assert(html.includes('aria-label="Pedir nove"'), "The counter-raise is the next rung's name");
  assert(/id="play-0"[^>]*data-primary="false"[^>]*disabled/.test(html), "Cards are neither promoted nor playable while answering");
});

Deno.test("an ended hand replaces leftover cards with its closing line and counts decided rounds", () => {
  const html = screen(sampleView({phase: "hand_over", result: "a", tricks: ["b", "a", "a"], available: [2], actions: ["next", "resign"]}));
  assert(!html.includes('class="hand-card"'), "Unplayed cards must not be drawn once the hand is over");
  assert(html.includes("Próxima mão quando quiser."), "The closing line invites the next hand");
  assert(screen(sampleView({tricks: ["b", "a"]})).includes("RODADA 3"), "Two decided tricks put play in round three");
});

Deno.test("normalizeBytes handles Uint8Array, Buffer JSON, and hex strings", () => {
  assertEquals([...normalizeBytes(new Uint8Array([137, 80, 78, 71]))], [137, 80, 78, 71]);
  assertEquals([...normalizeBytes({type: "Buffer", data: [1, 2, 3]})], [1, 2, 3]);
  assertEquals([...normalizeBytes("\\x89504e47")], [0x89, 0x50, 0x4e, 0x47]);
});

Deno.test("HTTP handler rejects missing/invalid channel tokens and cross-origin browser requests", async () => {
  const noopDb = pgliteDb({
    query: async () => ({rows: []}),
    transaction: async fn => await fn({query: async () => ({rows: []})}),
  });
  const runtime = new DurableRuntime(noopDb, () => Promise.reject(new Error("unused")));

  const noToken = createConversationHandler({runtime, language: false, basePath: "/conversation"});
  const missingRes = await noToken(new Request("https://example.test/conversation/channel/status", {
    method: "POST",
    headers: {"content-type": "application/json"},
    body: JSON.stringify({transport: "whatsapp"}),
  }));
  assertEquals(missingRes.status, 503);

  const authed = createConversationHandler({runtime, channelToken: "secret-123", language: false, basePath: "/conversation"});
  const badBearer = await authed(new Request("https://example.test/conversation/channel/status", {
    method: "POST",
    headers: {"content-type": "application/json", authorization: "Bearer wrong"},
    body: JSON.stringify({transport: "whatsapp"}),
  }));
  assertEquals(badBearer.status, 401);

  const crossOrigin = await authed(new Request("https://example.test/conversation/api/new", {
    method: "POST",
    headers: {"content-type": "application/json", origin: "https://evil.test"},
    body: JSON.stringify({input: "m1"}),
  }));
  assertEquals(crossOrigin.status, 403);

  const redirect = await authed(new Request("https://example.test/conversation"));
  assertEquals(redirect.status, 302);
  assertEquals(redirect.headers.get("location"), "/conversation/");

  const health = await authed(new Request("https://example.test/conversation/health"));
  assertEquals(health.status, 200);
});

Deno.test("HTTP handler resolves reverse-proxied https origin and rate-limits XMPP guest floods", async () => {
  const noopDb = pgliteDb({
    query: async () => ({rows: []}),
    transaction: async fn => await fn({query: async () => ({rows: []})}),
  });
  const runtime = new DurableRuntime(noopDb, () => Promise.reject(new Error("unused")));
  const handler = createConversationHandler({
    runtime,
    channelToken: "secret-123",
    language: false,
    basePath: "/conversation",
  });

  // Reverse-proxied TLS origin (`https://public.example`) must accept `Origin: https://public.example`
  // even when the local request URL uses `http://`.
  const proxiedOk = await handler(new Request("http://127.0.0.1:8767/conversation/api/act", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://public.example",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "public.example",
    },
    body: JSON.stringify({input: "m1"}),
  }));
  // Session lookup fails with 409 rather than failing Origin check with 403.
  assertEquals(proxiedOk.status, 409);

  // Explicit PUBLIC_ORIGIN overrides request host.
  const pinnedHandler = createConversationHandler({
    runtime,
    channelToken: "secret-123",
    language: false,
    basePath: "/conversation",
    publicOrigin: "https://truco.bonisoft3.com",
  });
  const wrongOrigin = await pinnedHandler(new Request("http://127.0.0.1:8767/conversation/api/act", {
    method: "POST",
    headers: {"content-type": "application/json", origin: "https://evil.example"},
    body: JSON.stringify({input: "m1"}),
  }));
  assertEquals(wrongOrigin.status, 403);
  const pinnedOriginOk = await pinnedHandler(new Request("http://127.0.0.1:8767/conversation/api/act", {
    method: "POST",
    headers: {"content-type": "application/json", origin: "https://truco.bonisoft3.com"},
    body: JSON.stringify({input: "m1"}),
  }));
  assertEquals(pinnedOriginOk.status, 409);

  // Sliding-window rate limit triggers 429 on bursts of new XMPP guest requests from one client IP.
  const limitQuery = async <T = Record<string, unknown>>(sql: string): Promise<{ rows: T[] }> => {
    if (sql.includes("count(*)")) return {rows: [{count: 0}] as T[]};
    if (sql.includes("INSERT INTO conversation.xmpp_account")) return {rows: [{username: "jogador-test"}] as T[]};
    return {rows: [{id: "b-1", audience: "private", revoked_at: null}] as T[]};
  };
  const limitDb = pgliteDb({
    query: limitQuery,
    transaction: async fn => await fn({query: limitQuery}),
  });
  const limited = createConversationHandler({
    runtime: new DurableRuntime(limitDb, () => Promise.reject(new Error("unused"))),
    channelToken: "secret-123",
    language: false,
    basePath: "/conversation",
  });
  let lastStatus = 200;
  for (let i = 0; i < 21; i++) {
    const res = await limited(new Request("https://truco.example/conversation/xmpp/guest", {
      method: "POST",
      headers: {"content-type": "application/json", origin: "https://truco.example", "cf-connecting-ip": "203.0.113.9"},
      body: "{}",
    }));
    lastStatus = res.status;
  }
  assertEquals(lastStatus, 429);

  // Oversized streaming JSON body without Content-Length cancels early at 8 KB rather than buffering whole payload.
  let pulledChunks = 0;
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulledChunks >= 200) {
        controller.close();
        return;
      }
      pulledChunks++;
      controller.enqueue(new Uint8Array(1024).fill(0x61));
    },
  });
  const streamedTooLarge = await limited(new Request("https://truco.example/conversation/xmpp/guest", {
    method: "POST",
    headers: {"content-type": "application/json", origin: "https://truco.example"},
    body: oversizedStream,
  }));
  assertEquals(streamedTooLarge.status, 413);
  assert(pulledChunks <= 10, `Expected bounded stream cancellation within 10 chunks, pulled ${pulledChunks}`);

  const declaredTooLarge = await limited(new Request("https://truco.example/conversation/xmpp/guest", {
    method: "POST",
    headers: {"content-type": "application/json", "content-length": "100000", origin: "https://truco.example"},
    body: "{}",
  }));
  assertEquals(declaredTooLarge.status, 413);
});

Deno.test("channels.json exposes ordered channel hub metadata and rejects invalid channel config", async () => {
  const runtime = new DurableRuntime(
    pgliteDb({query: async () => ({rows: []}), transaction: async fn => await fn({query: async () => ({rows: []})})}),
    () => Promise.reject(new Error("unused")),
  );
  const unconfigured = createConversationHandler({runtime, language: false, basePath: "/conversation"});
  const defaultRes = await unconfigured(new Request("https://truco.example/conversation/channels.json"));
  assertEquals(defaultRes.status, 200);
  const defaultBody = await defaultRes.json() as {channels: Array<Record<string, unknown>>};
  assertEquals(defaultBody.channels.map(c => c.id), ["xmpp", "telegram", "discord", "whatsapp"]);
  assertEquals(defaultBody.channels[0], {
    id: "xmpp",
    name: "XMPP",
    available: true,
    modes: ["pvp", "bot"],
    webUrl: "./xmpp/",
    wsUrl: "wss://truco.example/conversation/xmpp-ws",
    domain: "truco.local",
  });
  assertEquals(defaultBody.channels[1], {id: "telegram", name: "Telegram", available: false, modes: ["pvp", "bot"]});
  assertEquals(defaultBody.channels[2], {id: "discord", name: "Discord", available: false, modes: ["pvp", "bot"]});
  assertEquals(defaultBody.channels[3], {id: "whatsapp", name: "WhatsApp", available: false, modes: ["bot"]});

  const configured = createConversationHandler({
    runtime,
    language: false,
    basePath: "/conversation",
    channels: {telegramBot: "truco_bar_bot", discordClientId: "123456789012345678", whatsappEnabled: true},
  });
  const cfgRes = await configured(new Request("http://127.0.0.1:8767/conversation/channels.json"));
  assertEquals(cfgRes.status, 200);
  const cfgBody = await cfgRes.json() as {channels: Array<Record<string, unknown>>};
  assertEquals(cfgBody.channels[1], {
    id: "telegram",
    name: "Telegram",
    available: true,
    modes: ["pvp", "bot"],
    botUrl: "https://t.me/truco_bar_bot",
    groupUrl: "https://t.me/truco_bar_bot?startgroup=truco",
  });
  assertEquals(cfgBody.channels[2], {
    id: "discord",
    name: "Discord",
    available: true,
    modes: ["pvp", "bot"],
    inviteUrl: "https://discord.com/oauth2/authorize?client_id=123456789012345678&scope=bot%20applications.commands",
  });
  assertEquals(cfgBody.channels[3], {id: "whatsapp", name: "WhatsApp", available: true, modes: ["bot"]});

  assertThrows(() => createConversationHandler({
    runtime,
    language: false,
    basePath: "/conversation",
    channels: {telegramBot: "bad bot!"},
  }));
  assertThrows(() => createConversationHandler({
    runtime,
    language: false,
    basePath: "/conversation",
    channels: {discordClientId: "not-a-snowflake"},
  }));
});
