import { assert, assertEquals } from "@std/assert";
import { PGlite } from "@electric-sql/pglite";
import { browserTier } from "./test-sql.ts";
import { pgliteDb } from "./db.ts";
import { createHatch } from "./dist/edge.js";

const shellJson = new URL("../.pronto/shell/index.json", import.meta.url);
const appRoot = new URL("../", import.meta.url);
const sqlDir = new URL("../services/database/sql/", import.meta.url);

Deno.test("bundled dist/edge.js createHatch enforces channel auth, admission/revocation, role isolation, and sweep over PGlite", async () => {
  const db = await PGlite.create();
  try {
    const { migrations } = JSON.parse(await Deno.readTextFile(shellJson)) as { migrations: string[] };
    const ordered = migrations
      .map((rel) => ({ name: rel.split("/").pop()!, rel }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const seen = new Set(ordered.map((m) => m.name));
    for (const m of ordered) {
      await db.exec(browserTier(await Deno.readTextFile(new URL(m.rel, appRoot))));
    }
    const upgradeFiles: string[] = [];
    for await (const entry of Deno.readDir(sqlDir)) if (entry.isFile && entry.name.endsWith(".sql") && !seen.has(entry.name)) upgradeFiles.push(entry.name);
    for (const file of upgradeFiles.sort()) {
      await db.exec(browserTier(await Deno.readTextFile(new URL(file, sqlDir))));
    }

    // Verify pgliteDb transaction + asActor sets app_user and claims cleanly and resets role on exit.
    const adapter = pgliteDb(db);
    const claims = await adapter.transact(async tx =>
      await tx.asActor("00000000-0000-0000-0000-000000000042", async () => {
        return await tx.query<{role: string; claim: string; scopes: string}>(
          "SELECT current_user AS role, current_setting('request.jwt.claims', true) AS claim, current_setting('app.scopes', true) AS scopes",
        );
      })
    );
    assertEquals(claims, [{
      role: "app_user",
      claim: JSON.stringify({sub: "00000000-0000-0000-0000-000000000042"}),
      scopes: "public:,user:00000000-0000-0000-0000-000000000042",
    }]);

    const unset = createHatch({database: db, env: {}});
    const missingSecret = await unset.fetch(new Request("https://truco.example/conversation/channel/status", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({transport: "whatsapp"}),
    }));
    assertEquals(missingSecret.status, 503);

    const hatch = createHatch({
      database: db,
      env: {CONVERSATION_CHANNEL_TOKEN: "edge-secret-token"},
    });

    const redirect = await hatch.fetch(new Request("https://truco.example/conversation"));
    assertEquals(redirect.status, 302);
    assertEquals(redirect.headers.get("location"), "/conversation/");

    const html = await hatch.fetch(new Request("https://truco.example/conversation/"));
    assertEquals(html.status, 200);
    assert((await html.text()).includes("Truco"));

    const health = await hatch.fetch(new Request("https://truco.example/conversation/health"));
    assertEquals(health.status, 200);

    const ch = (path: string, body: unknown, token = "edge-secret-token") =>
      hatch.fetch(new Request(`https://truco.example/conversation/channel/${path}`, {
        method: "POST",
        headers: {"content-type": "application/json", authorization: `Bearer ${token}`},
        body: JSON.stringify({transport: "whatsapp", ...(body as Record<string, unknown>)}),
      }));

    assertEquals((await ch("status", {}, "wrong")).status, 401);
    const prov = await ch("provision", {conversation: "edge-chat-1", audience: "private", senders: ["alice"]});
    assertEquals(prov.status, 200);
    const {binding} = await prov.json() as {binding: string};

    // Unadmitted sender refused with 409 before entering the match.
    assertEquals((await ch("receive", {conversation: "edge-chat-1", message: "m1", sender: "eve", kind: "start", scenario: "play"})).status, 409);
    assertEquals((await ch("admit", {conversation: "edge-chat-1", sender: "eve"})).status, 200);

    const statusRes = await ch("status", {});
    assertEquals(statusRes.status, 200);
    const statusJson = await statusRes.json() as {
      bindings: {id: string; revoked_at: string | null}[];
      members: {binding: string; sender: string; revoked_at: string | null}[];
    };
    assert(statusJson.bindings.some(b => b.id === binding && b.revoked_at === null));
    assert(statusJson.members.some(m => m.binding === binding && m.sender === "eve" && m.revoked_at === null));

    assertEquals((await ch("revoke", {conversation: "edge-chat-1", sender: "eve"})).status, 200);
    assertEquals((await ch("receive", {conversation: "edge-chat-1", message: "m3", sender: "eve", kind: "choice", number: 1})).status, 409);
    assertEquals((await ch("revoke", {conversation: "edge-chat-1"})).status, 200);
    assertEquals((await ch("receive", {conversation: "edge-chat-1", message: "m4", sender: "alice", kind: "choice", number: 1})).status, 409);

    // XMPP guest creation, named account creation, and XMPP transport provisioning.
    const guestRes = await hatch.fetch(new Request("https://truco.example/conversation/xmpp/guest", {
      method: "POST",
      headers: {"content-type": "application/json", origin: "https://truco.example"},
      body: "{}",
    }));
    assertEquals(guestRes.status, 200);
    const guest = await guestRes.json() as {jid: string; password: string; botJid: string; websocketUrl: string};
    assert(guest.jid.endsWith("@truco.local"));
    assertEquals(guest.botJid, "nezinho@truco.local");
    assertEquals(guest.websocketUrl, "wss://truco.example/conversation/xmpp-ws");

    const xmppHtml = await hatch.fetch(new Request("https://truco.example/conversation/xmpp/"));
    assertEquals(xmppHtml.status, 200);
    assert((await xmppHtml.text()).includes("converse.min.css"));
    const xmppJs = await hatch.fetch(new Request("https://truco.example/conversation/xmpp/xmpp-client.js"));
    assertEquals(xmppJs.status, 200);
    assert((await xmppJs.text()).includes("converse.min.js"));

    const acctRes = await hatch.fetch(new Request("https://truco.example/conversation/channel/xmpp/account", {
      method: "POST",
      headers: {"content-type": "application/json", authorization: "Bearer edge-secret-token"},
      body: JSON.stringify({username: "alice", password: "pw"}),
    }));
    assertEquals(acctRes.status, 200);

    // Duplicate account creation must refuse overwrite (C1).
    const dupAcctRes = await hatch.fetch(new Request("https://truco.example/conversation/channel/xmpp/account", {
      method: "POST",
      headers: {"content-type": "application/json", authorization: "Bearer edge-secret-token"},
      body: JSON.stringify({username: "alice", password: "hijacked"}),
    }));
    assertEquals(dupAcctRes.status, 409);

    // Reserved bot account name must be refused.
    const nezinhoAcctRes = await hatch.fetch(new Request("https://truco.example/conversation/channel/xmpp/account", {
      method: "POST",
      headers: {"content-type": "application/json", authorization: "Bearer edge-secret-token"},
      body: JSON.stringify({username: "Nezinho", password: "pw"}),
    }));
    assertEquals(nezinhoAcctRes.status, 409);

    // Guest cookie with valid secret reuses the same binding + account without allocating another guest slot (H2);
    // forged or wrong-secret cookie for the victim's username MUST NOT hijack or rotate their password.
    const setCookie = guestRes.headers.get("set-cookie") ?? "";
    const guestCookieMatch = /truco-xmpp-guest=([^;]+)/.exec(setCookie);
    assert(guestCookieMatch, "Expected truco-xmpp-guest cookie on guest creation");
    assert(guestCookieMatch[1].includes("."), "Expected <username>.<secret> guest cookie format");
    const [guestUser] = guestCookieMatch[1].split(".");
    const forgedGuestRes = await hatch.fetch(new Request("https://truco.example/conversation/xmpp/guest", {
      method: "POST",
      headers: {"content-type": "application/json", origin: "https://truco.example", cookie: `truco-xmpp-guest=${guestUser}.${"0".repeat(32)}`},
      body: "{}",
    }));
    assertEquals(forgedGuestRes.status, 200);
    const forgedGuest = await forgedGuestRes.json() as {jid: string};
    assert(forgedGuest.jid !== guest.jid, "Forged cookie secret must not take over existing guest account");

    const reusedGuestRes = await hatch.fetch(new Request("https://truco.example/conversation/xmpp/guest", {
      method: "POST",
      headers: {"content-type": "application/json", origin: "https://truco.example", cookie: `truco-xmpp-guest=${guestCookieMatch[1]}`},
      body: "{}",
    }));
    assertEquals(reusedGuestRes.status, 200);
    const reusedGuest = await reusedGuestRes.json() as {jid: string; password: string};
    assertEquals(reusedGuest.jid, guest.jid);
    assert(reusedGuest.password !== guest.password, "Reusing guest session rotates its ephemeral password");
    const guestCount = await db.query<{count: number}>("SELECT count(*)::int AS count FROM conversation.binding WHERE transport = 'xmpp' AND is_guest = true AND revoked_at IS NULL");
    assertEquals(guestCount.rows[0].count, 2);

    // Stale 'sending' XMPP deliveries recover to 'uncertain' on first hatch fetch() (H4),
    // and sweep() preserves current-frame sent deliveries while pruning old idle guests.
    const xmppProv = await hatch.fetch(new Request("https://truco.example/conversation/channel/provision", {
      method: "POST",
      headers: {"content-type": "application/json", authorization: "Bearer edge-secret-token"},
      body: JSON.stringify({transport: "xmpp", conversation: "mesa@conference.truco.local", audience: "shared-hand", senders: ["alice@truco.local"]}),
    }));
    assertEquals(xmppProv.status, 200);
    const {binding: roomBinding} = await xmppProv.json() as {binding: string};
    const oldFrameId = crypto.randomUUID();
    const sentCurrentId = crypto.randomUUID();
    await db.exec(`
      INSERT INTO conversation.frame (id, binding, room, revision, hand, digest, image, description, targets, "primary", created_at)
      VALUES ('${oldFrameId}', '${roomBinding}', '${crypto.randomUUID()}', 1, 1, 'd1', '\\x89504e47', 'desc', '[]'::jsonb, '[]'::jsonb, '2020-01-01T00:00:00Z');
      UPDATE conversation.binding SET frame = '${oldFrameId}' WHERE id = '${roomBinding}';
      INSERT INTO conversation.delivery (id, binding, frame, part, state, provider_id, created_at)
      VALUES ('${sentCurrentId}', '${roomBinding}', '${oldFrameId}', 'image', 'sent', 'xm-${sentCurrentId}', '2020-01-01T00:00:00Z');
    `);
    await hatch.sweep();
    const keptDelivery = await db.query<{id: string}>("SELECT id FROM conversation.delivery WHERE id = $1", [sentCurrentId]);
    assertEquals(keptDelivery.rows.length, 1, "prune() must retain sent delivery for active binding's current frame");

    const crashDeliveryId = crypto.randomUUID();
    await db.query(
      "INSERT INTO conversation.delivery (id, binding, part, notice, state) VALUES ($1, $2, 'notice', 'in-flight', 'sending')",
      [crashDeliveryId, roomBinding],
    );
    const freshHatch = createHatch({
      database: db,
      env: {CONVERSATION_CHANNEL_TOKEN: "edge-secret-token", PUBLIC_ORIGIN: "https://edge.truco.example"},
    });
    const health2 = await freshHatch.fetch(new Request("http://internal/conversation/health"));
    assertEquals(health2.status, 200);
    const untouchedOnHealth = await db.query<{state: string}>("SELECT state FROM conversation.delivery WHERE id = $1", [crashDeliveryId]);
    assertEquals(untouchedOnHealth.rows[0].state, "sending", "liveness /health must not run recover()");

    const status2 = await freshHatch.fetch(new Request("http://internal/conversation/channel/status", {
      method: "POST",
      headers: {"content-type": "application/json", authorization: "Bearer edge-secret-token"},
      body: JSON.stringify({transport: "xmpp"}),
    }));
    assertEquals(status2.status, 200);
    const recoveredCrash = await db.query<{state: string}>("SELECT state FROM conversation.delivery WHERE id = $1", [crashDeliveryId]);
    assertEquals(recoveredCrash.rows[0].state, "uncertain", "edge createHatch fetch() must trigger recover()");

    // Verify `env.AI` enables categorical resolution in dist/edge.js with json_schema constraints,
    // while hatches without `env.AI` refuse prompt inputs cleanly.
    const noAiPromptRes = await freshHatch.fetch(new Request("http://internal/conversation/channel/receive", {
      method: "POST",
      headers: {"content-type": "application/json", authorization: "Bearer edge-secret-token"},
      body: JSON.stringify({transport: "whatsapp", conversation: "edge-chat-1", message: "p0", sender: "alice", kind: "prompt", prompt: "truco agora"}),
    }));
    assertEquals(noAiPromptRes.status, 409);

    let aiCalls = 0;
    let aiModel = "";
    let sawJsonSchema = false;
    let sawNoThinking = false;
    const mockAi = {
      run: async (model: string, input: {response_format?: {type?: string}; chat_template_kwargs?: {enable_thinking?: boolean}}) => {
        aiCalls++;
        aiModel = model;
        sawJsonSchema = input.response_format?.type === "json_schema";
        sawNoThinking = input.chat_template_kwargs?.enable_thinking === false;
        return {response: {choice: "clarify"}};
      },
    };
    const aiHatch = createHatch({
      database: db,
      env: {CONVERSATION_CHANNEL_TOKEN: "edge-secret-token", AI: mockAi},
    });
    const aiProv = await aiHatch.fetch(new Request("https://truco.example/conversation/channel/provision", {
      method: "POST",
      headers: {"content-type": "application/json", authorization: "Bearer edge-secret-token"},
      body: JSON.stringify({transport: "whatsapp", conversation: "wa-ai-1", audience: "private", senders: ["alice"]}),
    }));
    assertEquals(aiProv.status, 200);
    const {binding: aiBinding} = await aiProv.json() as {binding: string};
    const aiFrameId = crypto.randomUUID();
    await db.query(
      `INSERT INTO conversation.frame (id, binding, room, revision, hand, digest, image, description, targets, "primary")
       VALUES ($1, $2, $3, 1, 1, 'd-ai', '\\x89504e47', 'Mesa de Truco', $4::jsonb, $5::jsonb)`,
      [
        aiFrameId,
        aiBinding,
        crypto.randomUUID(),
        JSON.stringify([{id: "play-0", label: "Jogar 4♣ · carta 1", event: "play", payload: {slot: 0, covered: false}}]),
        JSON.stringify(["play-0"]),
      ],
    );
    await db.query("UPDATE conversation.binding SET frame = $1 WHERE id = $2", [aiFrameId, aiBinding]);
    await db.query(
      "INSERT INTO conversation.delivery (id, binding, frame, part, state, provider_id) VALUES ($1, $2, $3, 'image', 'sent', 'wa-img-1')",
      [crypto.randomUUID(), aiBinding, aiFrameId],
    );

    const aiRes = await aiHatch.fetch(new Request("https://truco.example/conversation/channel/receive", {
      method: "POST",
      headers: {"content-type": "application/json", authorization: "Bearer edge-secret-token"},
      body: JSON.stringify({transport: "whatsapp", conversation: "wa-ai-1", message: "p2", sender: "alice", kind: "prompt", prompt: "truco agora por favor"}),
    }));
    assertEquals(aiRes.status, 200);
    const aiBody = await aiRes.json() as {outcome: string; notice: string};
    assertEquals(aiBody.outcome, "clarified");
    assert(aiBody.notice.length > 0);
    assertEquals(aiCalls, 1);
    assertEquals(aiModel, "@cf/google/gemma-4-26b-a4b-it");
    assert(sawJsonSchema, "Expected Cloudflare env.AI.run to receive response_format json_schema");
    assert(sawNoThinking, "Expected Cloudflare env.AI.run to disable thinking");

    const hasWhatsapp = async (envVars: Record<string, unknown>) => {
      const h = createHatch({database: db, env: envVars});
      const res = await h.fetch(new Request("https://truco.example/conversation/channels.json"));
      assertEquals(res.status, 200);
      const data = await res.json() as {channels: Array<{id: string; available?: boolean}>};
      return data.channels.some(c => c.id === "whatsapp" && c.available === true);
    };
    assertEquals(await hasWhatsapp({CONVERSATION_CHANNEL_TOKEN: "edge-secret-token"}), false);
    assertEquals(await hasWhatsapp({CONVERSATION_CHANNEL_TOKEN: "edge-secret-token", HATCH_WHATSAPP: {}}), true);
    assertEquals(await hasWhatsapp({CONVERSATION_CHANNEL_TOKEN: "edge-secret-token", HATCH_WHATSAPP: {}, WHATSAPP_BRIDGE_ENABLED: "0"}), false);
  } finally {
    await db.close();
  }
});
