import { assert, assertEquals } from "@std/assert";
import { normalizeBytes, pgliteDb } from "./db.ts";
import { DurableRuntime } from "./durable.ts";
import { targetAllowed, type Target, type View } from "./game.ts";
import { createConversationHandler } from "./http.ts";
import { validateDecision } from "./resolve.ts";
import {
  choiceSchema,
  CLARIFY_CHOICE,
  createCloudflareAiResolver,
  createOllamaResolver,
  createTsBifrostResolver,
  matchDeterministicTarget,
  parseChoiceResponse,
} from "./resolve.ts";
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

Deno.test("channels.json exposes only wired channels and embed routes allow same-origin framing", async () => {
  const runtime = new DurableRuntime(
    pgliteDb({query: async () => ({rows: []}), transaction: async fn => await fn({query: async () => ({rows: []})})}),
    () => Promise.reject(new Error("unused")),
  );
  const unconfigured = createConversationHandler({runtime, language: false, basePath: "/conversation"});
  const defaultRes = await unconfigured(new Request("https://truco.example/conversation/channels.json"));
  assertEquals(defaultRes.status, 200);
  const defaultBody = await defaultRes.json() as {channels: Array<Record<string, unknown>>};
  assertEquals(defaultBody.channels, [
    {
      id: "xmpp",
      name: "XMPP",
      available: true,
      modes: ["pvp", "bot"],
      webUrl: "./xmpp/",
      wsUrl: "wss://truco.example/conversation/xmpp-ws",
      domain: "truco.local",
    },
  ]);

  const configured = createConversationHandler({
    runtime,
    language: false,
    basePath: "/conversation",
    channels: {whatsappEnabled: true},
  });
  const cfgRes = await configured(new Request("http://127.0.0.1:8767/conversation/channels.json"));
  assertEquals(cfgRes.status, 200);
  const cfgBody = await cfgRes.json() as {channels: Array<Record<string, unknown>>};
  assertEquals(cfgBody.channels.map(c => c.id), ["xmpp", "whatsapp"]);
  assertEquals(cfgBody.channels[1], {
    id: "whatsapp",
    name: "WhatsApp",
    available: true,
    modes: ["bot"],
    statusUrl: "../whatsapp/status",
  });

  const embedRes = await configured(new Request("http://127.0.0.1:8767/conversation/embed/"));
  assertEquals(embedRes.status, 200);
  assert((embedRes.headers.get("content-security-policy") ?? "").includes("frame-ancestors 'self'"));
  const xmppRes = await configured(new Request("http://127.0.0.1:8767/conversation/xmpp/"));
  assertEquals(xmppRes.status, 200);
  assert((xmppRes.headers.get("content-security-policy") ?? "").includes("frame-ancestors 'self'"));
});

Deno.test("matchDeterministicTarget resolves exact, unique prefix, and unique word inputs without false positives", () => {
  const uniqueTargets: Target[] = [
    {id: "play-0", label: "Jogar 6♣ · carta 1", event: "play", payload: {slot: 0, covered: false}},
    {id: "play-1", label: "Jogar A♥ · carta 2", event: "play", payload: {slot: 1, covered: false}},
    {id: "covered-0", label: "Encobrir 6♣ · carta 1", event: "play", payload: {slot: 0, covered: true}},
    {id: "covered-1", label: "Encobrir A♥ · carta 2", event: "play", payload: {slot: 1, covered: true}},
    {id: "raise", label: "Pedir truco", event: "raise", payload: {}},
    {id: "fold", label: "Correr", event: "fold", payload: {}},
    {id: "next", label: "Próxima mão", event: "next", payload: {}},
  ];

  // Exact match
  assertEquals(matchDeterministicTarget("Correr", uniqueTargets)?.id, "fold");
  assertEquals(matchDeterministicTarget("jogar 6♣ · carta 1", uniqueTargets)?.id, "play-0");

  // Unique bounded prefix match
  assertEquals(matchDeterministicTarget("jogar 6", uniqueTargets)?.id, "play-0");
  assertEquals(matchDeterministicTarget("encobrir 6", uniqueTargets)?.id, "covered-0");
  assertEquals(matchDeterministicTarget("proxima", uniqueTargets)?.id, "next");
  assertEquals(matchDeterministicTarget("Próxima mão!", uniqueTargets)?.id, "next");

  // Unique single-word non-generic match
  assertEquals(matchDeterministicTarget("truco", uniqueTargets)?.id, "raise");
  assertEquals(matchDeterministicTarget("correr?", uniqueTargets)?.id, "fold");

  // False-match and ambiguity resistance
  for (const rejected of ["oi", "boa", "jogar", "encobrir", "pedir", "carta", "vamos jogar", "6", "jogar 1"]) {
    assertEquals(matchDeterministicTarget(rejected, uniqueTargets), undefined, `Unexpected match for "${rejected}"`);
  }

  // Two 6s in hand -> "jogar 6" must refuse as ambiguous
  const twoSixes: Target[] = [
    {id: "play-0", label: "Jogar 6♣ · carta 1", event: "play", payload: {slot: 0, covered: false}},
    {id: "play-1", label: "Jogar 6♦ · carta 2", event: "play", payload: {slot: 1, covered: false}},
  ];
  assertEquals(matchDeterministicTarget("jogar 6", twoSixes), undefined);
});

Deno.test("categorical choice resolvers send json_schema enum constraints to tsbifrost and Workers AI", async () => {
  const frame = {
    id: "f1",
    revision: 1,
    hand: 1,
    image: "",
    description: "Sua mão: 6♣, A♥",
    targets: [
      {id: "play-0", label: "Jogar 6♣ · carta 1", event: "play", payload: {slot: 0, covered: false}},
      {id: "raise", label: "Pedir truco", event: "raise", payload: {}},
    ] as Target[],
    primary: ["play-0"],
  };
  const schema = choiceSchema(frame);
  assertEquals(schema.properties.choice.enum, ["play-0", "raise", CLARIFY_CHOICE]);
  assertEquals(parseChoiceResponse({choice: "play-0"}, frame), {targets: ["play-0"], clarification: ""});
  assert(parseChoiceResponse('{"choice":"clarify"}', frame).targets.length === 0);

  let seenUrl = "";
  let seenBody: Record<string, unknown> = {};
  const bifrostResolve = createTsBifrostResolver("http://tsbifrost:8090/", async (input, init) => {
    seenUrl = String(input);
    seenBody = JSON.parse(String(init?.body ?? "{}"));
    return Response.json({choices: [{message: {content: JSON.stringify({choice: "play-0"})}}]});
  });
  const bifrostDecision = await bifrostResolve("joga o seis de paus", frame);
  assertEquals(seenUrl, "http://tsbifrost:8090/v1/chat/completions");
  assertEquals(seenBody.tier, "cheap");
  assertEquals((seenBody.response_format as {type: string}).type, "json_schema");
  assertEquals(bifrostDecision, {targets: ["play-0"], clarification: ""});

  let cfModel = "";
  let cfOpts: Record<string, unknown> = {};
  const cfResolve = createCloudflareAiResolver({
    run: async (model, input) => {
      cfModel = model;
      cfOpts = input;
      return {response: {choice: CLARIFY_CHOICE}};
    },
  });
  const cfDecision = await cfResolve("joga qualquer uma", frame);
  assertEquals(cfModel, "@cf/google/gemma-4-26b-a4b-it");
  assertEquals((cfOpts.response_format as {type: string}).type, "json_schema");
  assertEquals(cfDecision.targets, []);
  assert(cfDecision.clarification.length > 0);

  let ollamaUrl = "";
  let ollamaBody: Record<string, unknown> = {};
  const ollamaResolve = createOllamaResolver("http://127.0.0.1:11434/", "gemma4:e4b", async (input, init) => {
    ollamaUrl = String(input);
    ollamaBody = JSON.parse(String(init?.body ?? "{}"));
    return Response.json({message: {content: JSON.stringify({choice: "raise"})}});
  });
  const ollamaDecision = await ollamaResolve("pede truco aí", frame);
  assertEquals(ollamaUrl, "http://127.0.0.1:11434/api/chat");
  assertEquals(ollamaBody.model, "gemma4:e4b");
  assertEquals((ollamaBody.options as {temperature: number}).temperature, 0);
  assertEquals((ollamaBody.format as {properties: {choice: {enum: string[]}}}).properties.choice.enum, ["play-0", "raise", CLARIFY_CHOICE]);
  assertEquals(ollamaDecision, {targets: ["raise"], clarification: ""});
});

Deno.test("screen preserves decided trick cards and summarizes bot lead transitions", () => {
  // 6♣ = 2*4+3 = 11, A♠ = 7*4+1 = 29, Q♦ = 4*4+0 = 16
  const round2Lead = screen(sampleView({
    tricks: ["b"],
    plays: [
      {seat: "a", card: 11, covered: false, trick: 0},
      {seat: "b", card: 29, covered: false, trick: 0},
      {seat: "b", card: 16, covered: false, trick: 1},
    ],
  }));
  assert(round2Lead.includes("6♣︎×A♠︎ · ELES"), "Round 1 pill keeps both played cards");
  assert(round2Lead.includes("Nezinho levou com A♠︎ e puxou"), "Heading recaps the bot's Round 1 winning card");
  assert(round2Lead.includes("<figcaption>NEZINHO</figcaption>"), "Round 2 lead card stays on the table");

  const coveredTrick = screen(sampleView({
    tricks: ["b"],
    plays: [
      {seat: "a", card: 11, covered: false, trick: 0},
      {seat: "b", card: -1, covered: true, trick: 0},
      {seat: "b", card: 16, covered: false, trick: 1},
    ],
  }));
  assert(coveredTrick.includes("6♣︎×ENC · ELES"), "Covered play renders ENC in the trick pill");
  assert(coveredTrick.includes("Nezinho levou encoberta e puxou"), "Covered bot lead winner uses covered recap wording");

  const shoutAfterWin = screen(sampleView({
    phase: "wager",
    offer: 4,
    stake: 2,
    actions: ["accept", "fold", "raise"],
    tricks: ["b"],
    plays: [
      {seat: "a", card: 11, covered: false, trick: 0},
      {seat: "b", card: 29, covered: false, trick: 0},
    ],
  }));
  assert(shoutAfterWin.includes("6♣︎×A♠︎ · ELES"), "Decided trick pill remains visible above wager shout");
  assert(shoutAfterWin.includes(">TRUCO!<"), "Shout stays prominent in the center");

  const threeTricks = screen(sampleView({
    phase: "hand_over",
    result: "b",
    tricks: ["b", "a", "b"],
    available: [],
    actions: ["next", "resign"],
    plays: [
      {seat: "a", card: 11, covered: false, trick: 0},
      {seat: "b", card: 29, covered: false, trick: 0},
      {seat: "b", card: 16, covered: false, trick: 1},
      {seat: "a", card: 38, covered: false, trick: 1},
      {seat: "a", card: 28, covered: false, trick: 2},
      {seat: "b", card: 39, covered: false, trick: 2},
    ],
  }));
  assert(threeTricks.includes("6♣︎×A♠︎ · ELES"), "First trick pill present in hand_over");
  assert(threeTricks.includes("3♥︎×Q♦︎ · NÓS"), "Second trick pill orders NÓS × ELES consistently");
  assert(threeTricks.includes("A♦︎×3♣︎ · ELES"), "Third trick pill present in hand_over");
});

Deno.test("HTTP /channel/receive forwards covered: true on numeric choice inputs", async () => {
  const seen: unknown[] = [];
  const stubRuntime = {
    receive: async (input: unknown) => {
      seen.push(input);
      return {frame: null, trace: [], input: "in-1", outcome: "applied", notice: "", frames: []};
    },
  } as unknown as DurableRuntime;
  const handler = createConversationHandler({runtime: stubRuntime, channelToken: "secret-123", language: false, basePath: "/conversation"});
  const res = await handler(new Request("https://example.test/conversation/channel/receive", {
    method: "POST",
    headers: {"content-type": "application/json", authorization: "Bearer secret-123"},
    body: JSON.stringify({
      transport: "whatsapp",
      conversation: "5511999990001@s.whatsapp.net",
      message: "m-cov-1",
      sender: "5511999990001@s.whatsapp.net",
      kind: "choice",
      number: 1,
      covered: true,
    }),
  }));
  assertEquals(res.status, 200);
  assertEquals(seen[0], {
    transport: "whatsapp",
    conversation: "5511999990001@s.whatsapp.net",
    message: "m-cov-1",
    sender: "5511999990001@s.whatsapp.net",
    kind: "choice",
    quoted: undefined,
    number: 1,
    covered: true,
  });
});

Deno.test("DurableRuntime resolves WhatsApp covered numeric choices against visible targets without controls", async () => {
  const targets: Target[] = [
    {id: "play-0", label: "Jogar Q♣ · carta 1", event: "play", payload: {slot: 0, covered: false}},
    {id: "resign", label: "Abandonar partida", event: "resign", payload: {}},
    {id: "covered-0", label: "Encobrir Q♣ · carta 1", event: "play", payload: {slot: 0, covered: true}},
  ];
  const frameRow = {
    id: "frame-1",
    binding: "bind-1",
    room: "room-1",
    revision: "5",
    hand: 1,
    image: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    description: "Mesa",
    targets,
    primary: ["play-0"],
  };
  let revision = "5";
  const bindingRow = {
    id: "bind-1",
    transport: "whatsapp",
    conversation: "chat-1",
    audience: "shared-hand",
    player: "player-1",
    house: "house-1",
    room: "room-1",
    frame: "frame-1" as string | null,
    revoked_at: null,
  };
  const inputs: Array<{id: string; kind: string; body: Record<string, unknown>; outcome: string; notice: string}> = [];
  const commands: Array<{kind: string; payload: Record<string, unknown>}> = [];
  const deliveries: Array<{part: string}> = [{part: "image"}];

  let currentActor = "";
  const exec = async (sql: string, params: unknown[] = []) => {
    const q = sql.replace(/\s+/g, " ").trim();
    if (q.startsWith("SELECT set_config('request.jwt.claims'")) {
      currentActor = JSON.parse(params[0] as string).sub;
      return [];
    }
    if (q.startsWith("SET LOCAL ROLE") || q.startsWith("SELECT set_config") || q === "RESET ROLE") {
      if (q === "RESET ROLE") currentActor = "";
      return [];
    }
    if (q.startsWith("SELECT id, revoked_at FROM conversation.binding")) {
      return [{id: bindingRow.id, revoked_at: bindingRow.revoked_at}];
    }
    if (q.startsWith("SELECT * FROM conversation.binding")) return [{...bindingRow}];
    if (q.startsWith("SELECT sender FROM conversation.member")) return [{sender: "alice"}];
    if (q.startsWith("INSERT INTO conversation.input")) {
      inputs.push({
        id: params[0] as string,
        kind: params[4] as string,
        body: JSON.parse(params[6] as string),
        outcome: "received",
        notice: "",
      });
      return [];
    }
    if (q.startsWith("SELECT id, outcome, notice FROM conversation.input")) {
      const last = inputs[inputs.length - 1];
      return [{id: last.id, outcome: last.outcome, notice: last.notice}];
    }
    if (q.startsWith("SELECT cause FROM conversation.publication")) return [];
    if (q.startsWith("SELECT * FROM conversation.input WHERE binding")) {
      const pending = inputs.find(i => i.outcome === "received" || i.outcome === "resolved");
      return pending ? [{...pending, binding: bindingRow.id, source: null, decision: null}] : [];
    }
    if (q.startsWith("SELECT outcome FROM conversation.input WHERE id")) {
      const row = inputs.find(i => i.id === params[0]);
      return row ? [{outcome: row.outcome}] : [];
    }
    if (q.startsWith("SELECT frame, part FROM conversation.delivery")) return [{frame: "frame-1", part: "image"}];
    if (q.startsWith("SELECT id, binding, room, revision::text AS revision")) {
      return params[0] === frameRow.id ? [{...frameRow}] : [];
    }
    if (q.startsWith("SELECT revision::text AS revision, view FROM truco_match_seat")) {
      return [{
        revision,
        view: {
          phase: "playing",
          hand: [19],
          available: [0],
          actions: currentActor === "house-1" ? [] : ["play", "resign"],
          turn: "a",
          seat: "a",
          stake: 2,
          offer: 0,
          hand_no: 1,
          goal: 12,
          variant: "mineiro",
          score_a: 0,
          score_b: 0,
          games_a: 0,
          games_b: 0,
          result: "",
          winner: "",
          opponent_count: 3,
          tricks: [],
          plays: [],
          log: [],
        },
      }];
    }
    if (q.startsWith("INSERT INTO truco_match_command")) {
      const req = JSON.parse(params[2] as string);
      commands.push(req.event);
      revision = "6";
      return [];
    }
    if (q.startsWith("SELECT outcome, coalesce(reason")) return [{outcome: "accepted", reason: ""}];
    if (q.startsWith("UPDATE conversation.binding SET frame = NULL")) {
      bindingRow.frame = null;
      return [];
    }
    if (q.startsWith("UPDATE conversation.binding SET frame = $1")) {
      bindingRow.frame = params[0] as string;
      return [];
    }
    if (q.startsWith("INSERT INTO conversation.publication")) return [];
    if (q.startsWith("UPDATE conversation.publication")) return [];
    if (q.startsWith("INSERT INTO conversation.frame")) {
      frameRow.id = params[0] as string;
      frameRow.revision = String(params[3]);
      return [];
    }
    if (q.startsWith("INSERT INTO conversation.delivery")) {
      const m = q.match(/'(image|controls|notice)'/);
      if (m) deliveries.push({part: m[1]});
      return [];
    }
    if (q.startsWith("UPDATE conversation.input SET outcome")) {
      const row = inputs.find(i => i.id === params[2]);
      if (!row) return [];
      row.outcome = params[0] as string;
      row.notice = params[1] as string;
      return [{id: row.id}];
    }
    if (q.startsWith("SELECT CASE actor WHEN")) return [];
    if (q.startsWith("SELECT DISTINCT p.frame")) return [];
    throw new Error(`Unexpected query in test stub: ${q}`);
  };

  const stubDb = pgliteDb({
    query: async (sql, params) => ({rows: await exec(sql, params) as never[]}),
    transaction: async fn => await fn({query: async (sql, params) => ({rows: await exec(sql, params) as never[]})}),
  });

  const runtime = new DurableRuntime(stubDb, () => Promise.resolve({
    png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    description: "Mesa",
    targets,
    primary: ["play-0"],
  }));

  const badCov = await runtime.receive({
    transport: "whatsapp",
    conversation: "chat-1",
    message: "m-bad",
    sender: "alice",
    kind: "choice",
    number: 2,
    covered: true,
  });
  assertEquals(badCov.outcome, "refused");

  const okCov = await runtime.receive({
    transport: "whatsapp",
    conversation: "chat-1",
    message: "m-ok",
    sender: "alice",
    kind: "choice",
    number: 1,
    covered: true,
  });
  assertEquals(okCov.outcome, "applied");
  assertEquals(commands, [{kind: "play", payload: {slot: 0, covered: true}}]);
  assert(deliveries.every(d => d.part !== "controls"), "WhatsApp must emit images without controls polls");
});
