import { openDatabase, openRaster } from "./dev-infra.ts";
import { DurableRuntime, Refusal, type Fault, type Input } from "./durable.ts";
import { postgresDb } from "./postgres-db.ts";
import { Renderer } from "./render.ts";
import type { Decision } from "./resolve.ts";
import { screen } from "./screen.ts";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
class Crash extends Error {}

Deno.test({
  name: "conversation inputs survive restarts, enforce admission/revocation, and prune old state",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async t => {
    const database = await openDatabase();
    const raster = await openRaster();
    const renderer = new Renderer(raster.url);
    const {sql} = database;
    const db = postgresDb(sql);
    let crashAt: Fault | undefined;
    let resolverCalls = 0;
    const resolver = (decision: Decision) => () => { resolverCalls++; return Promise.resolve(decision); };
    const runtime = (decide?: () => Promise<Decision>) =>
      new DurableRuntime(db, view => renderer.capture(screen(view), view), decide, point => {
        if (point === crashAt) { crashAt = undefined; throw new Crash(point); }
      });
    const crashes = async (work: Promise<unknown>) => {
      try { await work; } catch (error) { if (error instanceof Crash) return; throw error; }
      throw new Error("Expected the injected crash");
    };
    const chats = ["group-1", "group-2", "self-1", "self-2"];
    let messages = 0;
    const input = (conversation: string, rest: Record<string, unknown>) =>
      ({transport: "whatsapp", conversation, sender: "member", message: `m${++messages}`, ...rest}) as Input;
    const mine = async (binding: string) => Number((await sql`SELECT count(*) FROM truco_match_command c JOIN conversation.binding b
      ON b.room = c.instance_id AND b.player = c.actor WHERE b.id = ${binding} AND c.outcome = 'accepted'`)[0].count);
    const roomOf = async (binding: string) => (await sql`SELECT room FROM conversation.binding WHERE id = ${binding}`)[0].room as string;
    const deliveries = async (binding: string) => [...await sql`SELECT part, state FROM conversation.delivery WHERE binding = ${binding} ORDER BY created_at, part`];
    const expectsRefusal = async (work: Promise<unknown>, msg: string) => {
      let refused = false;
      try { await work; } catch (error) { if (!(error instanceof Refusal)) throw error; refused = true; }
      assert(refused, msg);
    };

    try {
      await t.step("a bound group starts a day-clock wager table whose image precedes its controls", async () => {
        const r = runtime();
        const binding = await r.provision("whatsapp", "group-1", "shared-hand", ["member"]);
        assert(await r.provision("whatsapp", "group-1", "shared-hand", ["member"]) === binding, "Provisioning must be idempotent");
        assert((await deliveries(binding)).length === 0, "Provisioning must not send");
        const started = await r.receive(input("group-1", {kind: "start", scenario: "wager"}));
        assert(started.outcome === "applied" && started.frame?.targets.some(t => t.id === "accept"), "Wager table lacks an answer");
        const ready = await r.deliveries("whatsapp", chats);
        assert(ready.length === 1 && ready[0].part === "image", "Controls must wait for their image");
        const room = await roomOf(binding);
        const seats = await sql`SELECT count(*) FROM truco_match_seat WHERE instance_id = ${room}`;
        assert(Number(seats[0].count) === 2, "The house must hold its own seat");
        const [{state}] = await sql`SELECT state FROM hybrid_truco_match.instance WHERE id = ${room}`;
        assert(state.turn_ms === 86400000, "A conversation table gives each move a day");
        const [{due_ms}] = await sql`SELECT round(extract(epoch FROM (due_at - clock_timestamp())) * 1000)::bigint AS due_ms
          FROM public.schedule WHERE emits_entity = 'machine_timer_tick' AND emits_values @> jsonb_build_object('machine', 'truco_match', 'row', jsonb_build_object('id', ${room}::text))`;
        assert(Number(due_ms) >= 86390000 && Number(due_ms) <= 86410000, `Expected 24h schedule delay, got ${due_ms}`);
      });

      await t.step("the player's projection is the only seat the bridge renders", async () => {
        const binding = (await runtime().lookup("whatsapp", "group-1"))!;
        const [{player, room}] = await sql`SELECT player, room FROM conversation.binding WHERE id = ${binding}`;
        const visible = await sql.begin(async tx => {
          await tx.unsafe("SET LOCAL ROLE app_user");
          await tx`SELECT set_config('request.jwt.claims', ${JSON.stringify({sub: player})}, true), set_config('app.scopes', ${`public:,user:${player}`}, true)`;
          return await tx`SELECT seat FROM truco_match_seat WHERE instance_id = ${room}`;
        });
        assert(visible.length === 1 && visible[0].seat === "a", "Policies must expose only the player's own seat");
      });

      await t.step("unadmitted senders and revoked members cannot record inputs or act", async () => {
        const r = runtime();
        const binding = (await r.lookup("whatsapp", "group-1"))!;
        const {frame} = await r.current(binding);
        const beforeInputs = Number((await sql`SELECT count(*) FROM conversation.input WHERE binding = ${binding}`)[0].count);
        await expectsRefusal(
          r.receive(input("group-1", {sender: "stranger@s.whatsapp.net", kind: "target", frame: frame!.id, target: "accept"})),
          "Unadmitted sender must be refused",
        );
        const afterInputs = Number((await sql`SELECT count(*) FROM conversation.input WHERE binding = ${binding}`)[0].count);
        assert(afterInputs === beforeInputs, "Unadmitted sender must not write to conversation.input");

        await r.admitSender("whatsapp", "group-1", "friend@s.whatsapp.net");
        await r.revokeSender("whatsapp", "group-1", "friend@s.whatsapp.net");
        await expectsRefusal(
          r.receive(input("group-1", {sender: "friend@s.whatsapp.net", kind: "target", frame: frame!.id, target: "accept"})),
          "Revoked member must be refused",
        );
      });

      await t.step("a duplicate message returns its recorded outcome and commits once", async () => {
        const r = runtime();
        const binding = (await r.lookup("whatsapp", "group-1"))!;
        const {frame} = await r.current(binding);
        const before = await mine(binding);
        const tap = input("group-1", {kind: "target", frame: frame!.id, target: "accept"});
        const first = await r.receive(tap);
        const again = await r.receive(tap);
        assert(first.outcome === "applied" && again.outcome === "applied" && again.input === first.input, "Duplicate must read the same receipt");
        assert(await mine(binding) === before + 1, "Duplicate delivery must not act again");
      });

      await t.step("concurrent taps on one frame commit one action; the other is stale", async () => {
        const r = runtime();
        const binding = (await r.lookup("whatsapp", "group-1"))!;
        const {frame} = await r.current(binding);
        const [first, second] = frame!.targets.filter(t => t.id.startsWith("play-"));
        const before = await mine(binding);
        const answers = await Promise.all([first, second].map((target, i) =>
          (i ? runtime() : r).receive(input("group-1", {kind: "target", frame: frame!.id, target: target.id}))
        ));
        assert(answers.map(a => a.outcome).sort().join() === "applied,stale", `Expected applied,stale; got ${answers.map(a => a.outcome)}`);
        assert(await mine(binding) === before + 1, "Exactly one player command may commit");
      });

      await t.step("a restart before commit resumes from the inbox once", async () => {
        const binding = (await runtime().lookup("whatsapp", "group-1"))!;
        const {frame} = await runtime().current(binding);
        const target = frame!.targets[0];
        const before = await mine(binding);
        crashAt = "inbox";
        await crashes(runtime().receive(input("group-1", {kind: "target", frame: frame!.id, target: target.id})));
        assert(await mine(binding) === before, "Nothing may commit before the input's own transaction");
        await runtime().recover();
        assert(await mine(binding) === before + 1, "Recovery must apply the recorded input once");
        await runtime().recover();
        assert(await mine(binding) === before + 1, "A second recovery must not act again");
      });

      await t.step("restart after commit and a failed render publish without replaying the action", async () => {
        const binding = (await runtime().lookup("whatsapp", "group-1"))!;
        for (const point of ["commit", "render"] as const) {
          const {frame} = await runtime().current(binding);
          const before = await mine(binding);
          crashAt = point;
          await crashes(runtime().receive(input("group-1", {kind: "target", frame: frame!.id, target: frame!.targets[0].id})));
          assert(await mine(binding) === before + 1, `${point}: the action must already be committed`);
          assert((await runtime().current(binding)).frame === null, `${point}: no frame may be current while its render is owed`);
          await runtime().recover();
          const {frame: published} = await runtime().current(binding);
          assert(published && published.id !== frame!.id, `${point}: recovery must publish a new frame`);
          assert(await mine(binding) === before + 1, `${point}: recovery must not replay the action`);
        }
      });

      await t.step("an interrupted image send becomes uncertain, holds its controls, and is resent only while current", async () => {
        const r = runtime();
        const xmppConv = "room@conference.truco.local";
        await r.provision("xmpp", xmppConv, "shared-hand", ["member"]);
        await r.receive({transport: "xmpp", conversation: xmppConv, sender: "member", message: "xmpp-start", kind: "start", scenario: "play"});
        for (let ready; (ready = await r.deliveries("xmpp", [xmppConv])).length;) {
          await r.claim(ready[0].id);
          await r.settleDelivery(ready[0].id, {sent: `xm-${ready[0].id}`});
        }
        const xmBinding = (await r.lookup("xmpp", xmppConv))!;
        const {frame} = await r.current(xmBinding);
        await r.receive({transport: "xmpp", conversation: xmppConv, sender: "member", message: "xmpp-move-1", kind: "target", frame: frame!.id, target: frame!.targets[0].id});
        const [image] = (await r.deliveries("xmpp", [xmppConv])).filter(d => d.part === "image");
        await r.claim(image.id);
        const restarted = runtime();
        assert(await restarted.interrupted("xmpp") === 1, "The in-flight part must become uncertain");
        assert(!(await restarted.deliveries("xmpp", [xmppConv])).some(d => d.frame?.id === image.frame?.id), "Nothing for that frame may send while its image is uncertain");
        await restarted.resend(image.id);
        await restarted.claim(image.id);
        await restarted.settleDelivery(image.id, {uncertain: "timeout"});
        assert(!(await restarted.deliveries("xmpp", [xmppConv])).some(d => d.part === "controls"), "An uncertain image must hold its controls");
        await restarted.resend(image.id);
        await restarted.claim(image.id);
        await restarted.settleDelivery(image.id, {sent: "xm-image-resent"});
        const controls = (await restarted.deliveries("xmpp", [xmppConv])).filter(d => d.part === "controls" && d.frame?.id === image.frame?.id);
        assert(controls.length === 1, "Controls must resume against the same frame after the image is sent");
        for (let ready; (ready = await restarted.deliveries("xmpp", [xmppConv])).length;) {
          await restarted.claim(ready[0].id);
          await restarted.settleDelivery(ready[0].id, {sent: `xm-${ready[0].id}`});
        }
        const {frame: current} = await restarted.current(xmBinding);
        await restarted.receive({transport: "xmpp", conversation: xmppConv, sender: "member", message: "xmpp-move-2", kind: "target", frame: current!.id, target: current!.targets[0].id});
        const [superseded] = (await restarted.deliveries("xmpp", [xmppConv])).filter(d => d.part === "image");
        await restarted.claim(superseded.id);
        await restarted.settleDelivery(superseded.id, {uncertain: "timeout"});
        const {frame: newest} = await restarted.current(xmBinding);
        await restarted.receive({transport: "xmpp", conversation: xmppConv, sender: "member", message: "xmpp-move-3", kind: "target", frame: newest!.id, target: newest!.targets[0].id});
        await expectsRefusal(restarted.resend(superseded.id), "A superseded screen must not be resent after the current one");
      });

      await t.step("a chat chooses by number, quoted or not, or by label; strays and old quotes do not move", async () => {
        const r = runtime();
        const binding = await r.provision("whatsapp", "self-1", "private", ["member"]);
        await r.receive(input("self-1", {kind: "start", scenario: "play"}));
        const parts = (await r.deliveries("whatsapp", chats)).filter(d => d.conversation === "self-1");
        assert(parts.length === 1 && parts[0].part === "image", "Self-chat starts with its screenshot");
        const early = await r.receive(input("self-1", {kind: "choice", number: 1}));
        assert(early.outcome === "stale", "A bare number before its screenshot reached the chat must not act");
        await r.claim(parts[0].id);
        await r.settleDelivery(parts[0].id, {sent: "wa-self-1"});
        const notices = async () => (await r.deliveries("whatsapp", chats)).filter(d => d.conversation === "self-1" && d.part === "notice").length;
        const told = await notices();
        const stray = await r.receive(input("self-1", {kind: "choice", number: 42}));
        assert(stray.outcome === "refused" && await notices() === told, "A number matching no choice is ignored without a reply");
        const before = await mine(binding);
        const bare = await r.receive(input("self-1", {kind: "choice", number: 1}));
        assert(bare.outcome === "applied" && await mine(binding) === before + 1, "A bare number acts on the screenshot in the chat");
        const old = await r.receive(input("self-1", {kind: "choice", quoted: "wa-self-1", number: 1}));
        assert(old.outcome === "stale", "A number quoting an old screenshot must be stale");
        const [next] = (await r.deliveries("whatsapp", chats)).filter(d => d.conversation === "self-1" && d.part === "image");
        await r.claim(next.id);
        await r.settleDelivery(next.id, {sent: "wa-self-2"});
        const label = next.frame!.targets[0].label.toUpperCase();
        const named = await r.receive(input("self-1", {kind: "choice", label}));
        assert(named.outcome === "applied" && await mine(binding) === before + 2, "A choice's label, in any case, acts like its number");
      });

      await t.step("words quoting a screenshot are interpreted against it; other quotes never reach the model", async () => {
        const seen: string[] = [];
        const calls = () => seen.length;
        const decide = (frame: {id: string; targets: {id: string; event: string}[]}) => {
          seen.push(frame.id);
          return Promise.resolve({targets: [frame.targets.find(t => t.event === "raise")!.id], clarification: ""});
        };
        const lang = new DurableRuntime(db, view => renderer.capture(screen(view), view), (_prompt, frame) => decide(frame));
        const binding = await lang.provision("whatsapp", "self-2", "private", ["member"]);
        await lang.receive(input("self-2", {kind: "start", scenario: "play"}));
        const [image] = (await lang.deliveries("whatsapp", chats)).filter(d => d.conversation === "self-2");
        await lang.claim(image.id);
        await lang.settleDelivery(image.id, {sent: "wa-self-2-table"});
        const elsewhere = await lang.receive(input("self-2", {kind: "prompt", quoted: "wa-some-note", prompt: "comprar pão"}));
        assert(elsewhere.outcome === "refused" && calls() === 0, "A quote of a non-table message must not reach the model");
        const before = await mine(binding);
        const called = await lang.receive(input("self-2", {kind: "prompt", quoted: "wa-self-2-table", prompt: "truco nele!"}));
        assert(called.outcome === "applied" && seen[0] === image.frame!.id, "The quoted screenshot's frame is the one interpreted");
        assert(await mine(binding) === before + 1, "The interpreted raise commits once");
        const old = await lang.receive(input("self-2", {kind: "prompt", quoted: "wa-self-2-table", prompt: "truco nele!"}));
        assert(old.outcome === "stale" && calls() === 1, "Words quoting an old screenshot are stale before any model call");
      });

      await t.step("browser and channel inputs produce the same match command", async () => {
        const r = runtime();
        await r.provision("browser", "cookie-1", "private");
        await r.provision("whatsapp", "group-2", "shared-hand", ["member"]);
        const events = [];
        for (const [transport, conversation] of [["browser", "cookie-1"], ["whatsapp", "group-2"]] as const) {
          const started = await r.receive(input(conversation, {transport, kind: "start", scenario: "wager"}));
          const answered = await r.receive(input(conversation, {transport, kind: "target", frame: started.frame!.id, target: "accept"}));
          events.push(answered.trace.filter(e => e.actor === "a").map(e => [e.event, JSON.stringify(e.payload)]));
        }
        assert(JSON.stringify(events[0]) === JSON.stringify(events[1]), "Both transports must issue the same commands");

        // Cross-binding frame isolation: cookie-1 cannot target group-2's frame ID.
        const g2Binding = (await r.lookup("whatsapp", "group-2"))!;
        const g2Frame = (await r.current(g2Binding)).frame!;
        const cross = await r.receive({transport: "browser", conversation: "cookie-1", sender: "browser", message: "cross-1", kind: "target", frame: g2Frame.id, target: "play-0"});
        assert(cross.outcome === "stale", `Cross-binding frame target must be rejected as stale, got ${cross.outcome}`);
      });

      await t.step("whatsapp emits image without poll controls and resolves 0-prefixed covered card choices", async () => {
        const r = runtime();
        const binding = await r.provision("whatsapp", "group-3", "shared-hand", ["member"]);
        await r.receive(input("group-3", {kind: "start", scenario: "play"}));
        const parts = await r.deliveries("whatsapp", ["group-3"]);
        assert(parts.length === 1 && parts[0].part === "image", `WhatsApp shared-hand must emit image only, got ${parts.map(p => p.part)}`);
        await r.claim(parts[0].id);
        await r.settleDelivery(parts[0].id, {sent: `wa-${parts[0].id}`});

        const {frame} = await r.current(binding);
        const visibleCount = frame!.targets.filter(t => !(t.event === "play" && t.payload.covered === true)).length;
        const badCovered = await r.receive(input("group-3", {kind: "choice", number: visibleCount, covered: true}));
        assert(badCovered.outcome === "refused", "Covered flag on a non-card target must be refused");

        const before = await mine(binding);
        const coveredPlay = await r.receive(input("group-3", {kind: "choice", number: 1, covered: true}));
        assert(coveredPlay.outcome === "applied" && await mine(binding) === before + 1, "Zero-prefixed choice must play the covered card");
        const last = coveredPlay.trace.filter(e => e.actor === "a").at(-1);
        assert(last?.event === "play" && last.payload.covered === true, `Expected covered play event, got ${JSON.stringify(last)}`);
      });

      await t.step("a recorded plan resumes after a crash without consulting the model again, even across prune", async () => {
        const decision = {targets: ["play-0", "play-1"], clarification: ""};
        const r = runtime(resolver(decision));
        const binding = await r.provision("browser", "cookie-2", "private", [], {isGuest: true});
        const {frame} = await r.receive(input("cookie-2", {transport: "browser", kind: "start", scenario: "play"}));
        crashAt = "render";
        await crashes(r.receive(input("cookie-2", {transport: "browser", kind: "prompt", frame: frame!.id, prompt: "jogue duas"})));
        assert(resolverCalls === 1, "Resolver runs once");
        await runtime().prune(-60_000);
        await runtime().recover();
        assert(resolverCalls === 1, "Recovery must use the recorded decision without losing plan dependencies in prune");
        const [row] = await sql`SELECT outcome FROM conversation.input WHERE binding = ${binding} AND kind = 'prompt'`;
        assert(row.outcome === "applied", `Plan must complete, got ${row.outcome}`);
      });

      await t.step("revoking a binding stops inputs and deliveries; prune removes stale history without dropping current state; status leaks no hands", async () => {
        const r = runtime();
        const binding = await r.provision("whatsapp", "group-revoke", "shared-hand", ["member"]);
        await r.receive(input("group-revoke", {kind: "start", scenario: "play"}));
        const [img] = await r.deliveries("whatsapp", ["group-revoke"]);
        assert(img?.part === "image", "Active binding has a pending image delivery");
        await r.revokeBinding("whatsapp", "group-revoke");
        assert(!(await r.deliveries("whatsapp", ["group-revoke"])).length, "Revoked binding withholds deliveries");
        await expectsRefusal(
          r.receive(input("group-revoke", {kind: "choice", number: 1})),
          "Revoked binding must refuse further inputs",
        );

        const opStatus = await r.status();
        const serialized = JSON.stringify(opStatus);
        assert(!serialized.includes("data:image/png"), "Status must not include frame images");
        assert(!serialized.includes("jogue duas"), "Status must not include prompt bodies");

        const [beforeFrames] = await sql`SELECT count(*)::int AS c FROM conversation.frame WHERE binding = ${binding}`;
        assert(beforeFrames.c >= 1, "Revoked binding has rendered frame before prune");
        await r.prune(-60_000);
        const [afterInputs] = await sql`SELECT count(*)::int AS c FROM conversation.input WHERE binding = ${binding}`;
        assert(afterInputs.c === 0, "Prune removes finished historical inputs");
        const [g3Binding] = await sql`SELECT frame FROM conversation.binding WHERE transport = 'whatsapp' AND conversation = 'group-3'`;
        const [kept] = await sql`SELECT id FROM conversation.frame WHERE id = ${g3Binding.frame}`;
        assert(Boolean(kept), "Prune keeps every active binding's current frame");
      });
    } finally {
      await raster.close();
      await database.close();
    }
  },
});
