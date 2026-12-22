import { suite } from "./battery.ts";
const testCase = suite({ id: "online-sql", host: "pglite", origin: "authored" });

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { edgeDatabase } from "@bonisoft3/mecha/packages/machine-test/workerd.ts";
import { pljsTier } from "@bonisoft3/mecha/packages/mecha-browser/fence.ts";
import { uuid } from "./mecha-database.ts";
import { engine, matchFixture, sha256, type View } from "./online-fixture.ts";

// Truco's machines through their surface rows in PGlite, under the generated
// policies, with the ticker played by inserting its ticks. Full game-loop
// playthroughs run in online-machine.test.ts and multi-session PostgreSQL
// contention/upgrade checks run in online.integration.test.ts; this suite covers
// single-session SQL admission, RLS, child delivery rollback, and timer ticks.
testCase({ name: "Truco rooms, presence and challenges enforce surface policies and timers in PGlite", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const { spec } = await matchFixture();
  const db = await edgeDatabase();
  const fmt = (v: unknown) => v == null ? "" : v === true ? "t" : v === false ? "f" : String(v);
  const runSql = async (source: string, setup?: string) => {
    try {
      const out = await db.transaction(async (tx) => {
        if (setup) await tx.exec(setup);
        const results = await tx.exec(source);
        const lines: string[] = [];
        for (const item of results) {
          for (const row of item.rows as Record<string, unknown>[]) {
            lines.push(Object.values(row).map(fmt).join("|"));
          }
        }
        return lines.join("\n").trim();
      });
      return { ok: true, out, err: "" };
    } catch (error) {
      return { ok: false, out: "", err: error instanceof Error ? error.message : String(error) };
    }
  };
  const psql = (source: string) => runSql(source);
  const psqlAs = (actor: number, source: string) =>
    runSql(source, `SET LOCAL ROLE app_user; SET LOCAL request.jwt.claims = '${JSON.stringify({ sub: uuid(actor) })}'; SET LOCAL app.scopes = 'public:,user:${uuid(actor)}';`);
  const sql = async (source: string) => {
    const result = await psql(source);
    if (result.ok) return result.out;
    throw new Error(result.err);
  };
  const sqlAs = async (actor: number, source: string) => {
    const result = await psqlAs(actor, source);
    if (result.ok) return result.out;
    throw new Error(result.err);
  };
  const lit = (value: unknown) => `'${(typeof value === "string" ? value : JSON.stringify(value)).replaceAll("'", "''")}'`;
  type Receipt = { kind: string; reason: string };
  const receipt = (table: string, id: string) => `SELECT jsonb_build_object('kind', outcome, 'reason', coalesce(reason, ''))::text FROM ${table} WHERE id = ${lit(id)};`;
  const insert = async (actor: number, table: string, row: Record<string, unknown>): Promise<Receipt> =>
    JSON.parse(await sqlAs(actor, `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(lit).join(", ")}) ON CONFLICT DO NOTHING; ${receipt(table, String(row.id))}`));
  const talkOf = (room: number) => room.toString(16).padStart(16, "0");
  const create = (actor: number, room: number, variant = "mineiro", seating = "1v1") =>
    insert(actor, "truco_match_open", { id: uuid(room), instance_id: uuid(room), kind: "create", input: { variant, seating, talk: talkOf(room) } });
  const join = (actor: number, room: number, seat = "", key = `join/${room}/${actor}`) =>
    insert(actor, "truco_match_open", { id: key, instance_id: uuid(room), kind: "join", input: seat ? { requested_seat: seat } : {} });
  const view = async (room: number | string, actor: number): Promise<{ revision: string; value: View } | null> => {
    const out = await sqlAs(actor, `SELECT jsonb_build_object('revision', revision::text, 'value', view::jsonb)::text FROM truco_match_seat WHERE instance_id = ${lit(typeof room === "number" ? uuid(room) : room)};`);
    return out ? JSON.parse(out) : null;
  };
  let commandId = 1000;
  const command = (room: number | string, actor: number, revision: string, kind: string, payload = {}, id = `cmd/${++commandId}`) =>
    insert(actor, "truco_match_command", { id, instance_id: typeof room === "number" ? uuid(room) : room, request: { version: spec.version, expected_revision: revision, event: { kind, payload } } });
  const presenceRevision = async (actor: number) => await sqlAs(actor, `SELECT revision FROM truco_presence_seat;`);
  const lease = (actor: number, tab = actor + 100, beat = 0) => sqlAs(actor,
    `INSERT INTO truco_presence_lease (id, beat) VALUES ('${uuid(tab)}', ${beat}) ON CONFLICT (id) DO UPDATE SET beat = EXCLUDED.beat;`);
  const leave = (actor: number, tab = actor + 100) => sqlAs(actor, `DELETE FROM truco_presence_lease WHERE id = '${uuid(tab)}';`);
  const presence = async (actor: number, kind: string, payload = {}) => insert(actor, "truco_presence_command",
    { id: `presence/${++commandId}`, instance_id: uuid(actor), request: { version: 2, expected_revision: await presenceRevision(actor), event: { kind, payload } } });
  const show = async (actor: number) => { await lease(actor); return await presence(actor, "show", { name: `Player ${actor}` }); };
  const listed = async (actor: number, player: number) => (await sqlAs(actor, `SELECT count(*) FROM truco_presence_public WHERE id = '${uuid(player)}';`)) === "1";
  const offer = (actor: number, target: number, id: number, variant = "mineiro", seating = "1v1") =>
    insert(actor, "truco_challenge_open", { id: uuid(id), instance_id: uuid(id), kind: "create", input: { target: uuid(target), variant, seating, talk: talkOf(0x100000 + id) } });
  const challenge = async (actor: number, id: number) => {
    const out = await sqlAs(actor, `SELECT jsonb_build_object('revision', revision::text, 'phase', phase, 'room', room)::text FROM truco_challenge_seat WHERE instance_id = '${uuid(id)}';`);
    return out ? JSON.parse(out) as { revision: string; phase: string; room: string } : null;
  };
  const answer = async (actor: number, id: number, kind: string, key = `challenge/${++commandId}`) => insert(actor, "truco_challenge_command",
    { id: key, instance_id: uuid(id), request: { version: 2, expected_revision: (await challenge(actor, id))?.revision ?? "0", event: { kind, payload: {} } } });
  const rooms = async (actor: number) => (await sqlAs(actor, `SELECT instance_id FROM truco_match_seat WHERE phase <> 'finished' ORDER BY 1;`)).split("\n").filter(Boolean);
  const tick = (machine: string, instance: string) => sql(`INSERT INTO machine_timer_tick (id, schedule, tick_at, late, machine, "row", state, delay)
    SELECT gen_random_uuid(), s.name, s.due_at, false, s.emits_values->>'machine', s.emits_values->'row', s.emits_values->>'state', s.emits_values->>'delay'
    FROM schedule s WHERE s.emits_values @> jsonb_build_object('machine', '${machine}', 'row', jsonb_build_object('id', '${instance}'));`);
  const retick = (machine: string, instance: string) => sql(`INSERT INTO machine_timer_tick (id, schedule, tick_at, late, machine, "row", state, delay)
    SELECT gen_random_uuid(), t.schedule, t.tick_at, t.late, t.machine, t."row", t.state, t.delay FROM machine_timer_tick t
    WHERE t.machine = '${machine}' AND t."row" = jsonb_build_object('id', '${instance}') ORDER BY t.tick_at DESC LIMIT 1;`);

  try {
    const upgradeDir = new URL("../services/database/sql/", import.meta.url);
    const names: string[] = [];
    for await (const entry of Deno.readDir(upgradeDir)) if (entry.name.endsWith(".sql")) names.push(entry.name);
    const upgrades: string[] = [];
    for (const name of names.sort()) upgrades.push(await Deno.readTextFile(new URL(name, upgradeDir)));
    const engines = await Deno.readTextFile(new URL("../.pronto/database/pgroll/engines.sql", import.meta.url));
    upgrades.push(engines);
    const installed = await engine("match");
    assertStringIncludes(engines, installed.sql);
    assertEquals(await sha256(installed.sql), installed.sha256);
    const { migrations } = JSON.parse(await Deno.readTextFile(new URL("../.pronto/shell/index.json", import.meta.url))) as { migrations: string[] };
    const root = new URL("../", import.meta.url);
    const scripts = migrations
      .map((rel) => ({ name: rel.split("/").pop()!, url: new URL(rel, root) }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const s of scripts) await db.exec(pljsTier(await Deno.readTextFile(s.url)));
    for (const upgrade of upgrades) await db.exec(pljsTier(upgrade));

    await t.step("presence is a lease per tab, listed while live and dropped by the ticker when it lapses", async () => {
      assertEquals((await show(40)).kind, "accepted");
      await show(41);
      await lease(40, 240);
      assert(await listed(41, 40));
      await leave(40);
      assert(await listed(41, 40), "closing one tab leaves the other visible");
      assertEquals((await presence(40, "hide")).kind, "accepted");
      assertEquals(await listed(41, 40), false);
      await presence(40, "show", { name: "Player 40" });
      await sql(`UPDATE hybrid_truco_presence.instance SET state = jsonb_set(state, '{leases}', '[{"id":"${uuid(240)}","until":1}]') WHERE id = '${uuid(40)}';`);
      await tick("truco_presence", uuid(40));
      assertEquals(await listed(41, 40), false, "a lapsed lease is unlisted without its owner's cooperation");
      await lease(40);
      assert(await listed(41, 40), "reconnecting restores opted-in presence");
      const forged = await psqlAs(42, `INSERT INTO truco_presence_command (id, instance_id, request) VALUES ('forged', '${uuid(40)}', ${lit({ version: 2, expected_revision: "1", event: { kind: "hide", payload: {} } })});`);
      assertEquals(forged.ok, false, "a reader commands only an instance they belong to");
      await sqlAs(40, `DELETE FROM truco_presence_public;`);
      assert(await listed(41, 40), "the public listing is the machine's");
      assertEquals((await psql(`SET LOCAL ROLE anon; INSERT INTO truco_presence_lease (id, actor, beat) VALUES ('${uuid(999)}', '${uuid(40)}', 0);`)).ok, false);
      assertEquals((await create(40, 305)).kind, "accepted");
      assert((await rooms(40)).includes(uuid(305)), "an invitation room is your own to resume");
      assertEquals((await command(305, 40, (await view(305, 40))!.revision, "resign")).kind, "accepted");
    });

    await t.step("challenges bind visibility and command authority to their two players", async () => {
      await show(42);
      await show(43);
      const created = await offer(42, 43, 300);
      assertEquals(created.kind, "accepted");
      assertEquals(await offer(42, 43, 300), created, "the same offer twice is one row");
      assertEquals(await challenge(40, 300), null, "a challenge is its players' alone");
      assertEquals((await psqlAs(40, `INSERT INTO truco_challenge_command (id, instance_id, request) VALUES ('x', '${uuid(300)}', ${lit({ version: 2, expected_revision: "1", event: { kind: "accept", payload: {} } })});`)).ok, false);
      assertEquals((await answer(42, 300, "cancel")).kind, "accepted");
      assertEquals((await challenge(42, 300))!.phase, "cancelled");
    });

    await t.step("an accepted challenge cannot open another room; busy and expired offers refuse", async () => {
      await show(44);
      await show(45);
      await show(46);
      assertEquals((await offer(44, 45, 301)).kind, "accepted");
      assertEquals(await offer(46, 45, 302), { kind: "accepted", reason: "" });
      assertEquals((await answer(45, 301, "accept")).kind, "accepted");
      const room = (await challenge(45, 301))!.room;
      assert((await rooms(45)).includes(room), "a busy player resumes their room from the bar");
      assertEquals((await answer(45, 302, "accept")).reason, "player_unavailable");
      await tick("truco_challenge", uuid(302));
      assertEquals((await challenge(46, 302))!.phase, "expired", "the ticker expires an unanswered offer");
      const unavailable = await offer(40, 45, 303);
      assertEquals(unavailable.reason, "player_unavailable");
      const declinable = await offer(40, 41, 304);
      assertEquals(declinable.kind, "accepted", JSON.stringify(declinable));
      assertEquals((await answer(41, 304, "decline")).kind, "accepted");
      assertEquals((await challenge(40, 304))!.phase, "declined");
    });

    await t.step("a reserved table takes the day clock while a listed table refuses it", async () => {
      const listedRes = await insert(50, "truco_match_open", { id: uuid(500), instance_id: uuid(500), kind: "create", input: { variant: "mineiro", seating: "1v1", talk: talkOf(500), reserved: "false", clock: "day" } });
      assertEquals(listedRes, { kind: "rejected", reason: "day_clock_unreserved" });
      const reserved = await insert(50, "truco_match_open", { id: uuid(501), instance_id: uuid(501), kind: "create", input: { variant: "mineiro", seating: "1v1", talk: talkOf(501), reserved: "true", clock: "day" } });
      assertEquals(reserved.kind, "accepted");
      assertEquals((await join(51, 501)).kind, "accepted");
      const v = await view(501, 50);
      assertEquals(v?.value.turn_ms, 86400000);
      const dueInMs = Number(await sql(`SELECT round(extract(epoch FROM (due_at - clock_timestamp())) * 1000)::bigint FROM schedule WHERE emits_entity = 'machine_timer_tick' AND emits_values @> jsonb_build_object('machine', 'truco_match', 'row', jsonb_build_object('id', '${uuid(501)}'));`));
      assert(dueInMs >= 86395000 && dueInMs <= 86405000, `expected ~86400000ms delay, got ${dueInMs}`);
      assertEquals((await command(501, 50, v!.revision, "resign")).kind, "accepted");
    });

    await t.step("a failed child delivery rolls back the acceptance, and the same command retries", async () => {
      await show(60);
      await show(61);
      await offer(60, 61, 360);
      const room = (await challenge(61, 360))!.room;
      await sql(`ALTER FUNCTION hybrid_truco_match.deliver(uuid, jsonb, bigint) RENAME TO saved_deliver;
        CREATE FUNCTION hybrid_truco_match.deliver(uuid, jsonb, bigint DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
        BEGIN PERFORM hybrid_truco_match.saved_deliver($1, $2, $3); RAISE EXCEPTION 'injected after child delivery'; END $$;`);
      const failed = await psqlAs(61, `INSERT INTO truco_challenge_command (id, instance_id, request) VALUES ('accept/360', '${uuid(360)}', ${lit({ version: 2, expected_revision: (await challenge(61, 360))!.revision, event: { kind: "accept", payload: {} } })});`);
      assertEquals(failed.ok, false);
      assertStringIncludes(failed.err, "injected after child delivery");
      assertEquals((await challenge(61, 360))!.phase, "offered");
      assertEquals(await sql(`SELECT (SELECT count(*) FROM hybrid_truco_match.instance WHERE id = '${room}') + (SELECT count(*) FROM truco_match_seat WHERE instance_id = '${room}') + (SELECT count(*) FROM truco_challenge_command WHERE id = 'accept/360');`), "0");
      await sql(`DROP FUNCTION hybrid_truco_match.deliver(uuid, jsonb, bigint);
        ALTER FUNCTION hybrid_truco_match.saved_deliver(uuid, jsonb, bigint) RENAME TO deliver;`);
      assertEquals((await answer(61, 360, "accept", "accept/360")).kind, "accepted");
      assertEquals((await view(room, 61))!.value.phase, "playing");
    });

    await t.step("an admission binds its receipt to its owner and inputs and guards internal state", async () => {
      const created = await create(70, 370);
      assertEquals(created.kind, "accepted");
      assertEquals(await create(70, 370), created);
      assertEquals(await sql(`SELECT count(*) FROM hybrid_truco_match.member WHERE instance_id = '${uuid(370)}';`), "1");
      assertEquals((await psqlAs(71, `INSERT INTO truco_match_open (id, instance_id, kind, input) VALUES ('other/370', '${uuid(370)}', 'create', '{"variant":"mineiro"}');`)).ok, false, "another reader cannot take the room's id");
      assertEquals((await psqlAs(70, `INSERT INTO truco_match_open (id, instance_id, kind, input) VALUES ('again/370', '${uuid(370)}', 'create', '{"variant":"paulista"}');`)).ok, false, "nor its owner with other rules");
      for (const query of [
        `SELECT hybrid_truco_match.spawn('${uuid(371)}', '{"variant":"mineiro"}', '{"a":"${uuid(70)}"}');`,
        `SELECT hybrid_truco_match.arm('${uuid(370)}', 0, '[]', 0);`,
        `SELECT * FROM hybrid_truco_match.admission_receipt;`,
        `UPDATE truco_match_open SET outcome = 'accepted';`,
        `INSERT INTO truco_match_seat (id, instance_id, actor, seat, revision, phase, view) VALUES ('x', '${uuid(370)}', '${uuid(70)}', 'b', 0, 'waiting', '{}');`,
      ]) assertEquals((await psqlAs(70, query)).ok, false, query);
    });

    await t.step("offers replay refusals and reject a second outgoing offer while pending", async () => {
      await show(72);
      await show(73);
      await lease(74);
      const refused = await offer(72, 74, 372);
      assertEquals(refused.reason, "player_unavailable");
      await presence(74, "show", { name: "Player 74" });
      assertEquals(await offer(72, 74, 372), refused, "the refusal is the row's, and the row is already there");
      assertEquals((await offer(72, 73, 373)).kind, "accepted");
      assertEquals((await offer(72, 74, 374)).reason, "outgoing_challenge_pending");
      assertEquals((await answer(72, 373, "cancel")).kind, "accepted");
    });

    await t.step("creation retries, full-room refusal, private views and outsiders", async () => {
      const first = await create(1, 10);
      assertEquals(await create(1, 10), first);
      assertEquals((await join(2, 10)).kind, "accepted");
      assertEquals((await join(3, 10)).reason, "room_unavailable");
      const admitted = (await view(10, 2))!;
      assertEquals((await join(2, 10, "", `rejoin/10/2`)).kind, "accepted", "joining a table you sit at is a no-op");
      assertEquals([admitted.value.seat, admitted.value.hand.length, Object.hasOwn(admitted.value, "a")], ["b", 3, false]);
      assertEquals(await view(10, 4), null, "an outsider reads no seat");
      assertEquals((await psqlAs(1, "SELECT * FROM hybrid_truco_match.instance;")).ok, false);
      assertEquals(await sqlAs(1, "SELECT has_table_privilege(current_user, 'room_action', 'INSERT');"), "f");
      assertEquals((await psqlAs(1, `INSERT INTO truco_match_open (id, instance_id, kind, input) VALUES ('bad', '${uuid(19)}', 'create', '{"variant":"invalid"}');`)).ok, false);
    });

    for (const [room, variant, seating, capacity] of [[380, "paulista", "2v2", 4], [381, "douradao", "2v2v2", 6]] as const) {
      await t.step(`${seating} seats deal once all requested chairs fill and expose private seat views`, async () => {
        await create(80, room, variant, seating);
        const actors: Record<string, number> = { a: 80 };
        const seats = "abcdef".slice(0, capacity).split("");
        for (const [index, seat] of seats.entries()) {
          if (actors[seat]) continue;
          actors[seat] = 81 + index;
          assertEquals((await join(actors[seat], room, seat)).kind, "accepted");
          if (index < capacity - 1) assertEquals((await view(room, 80))!.value.phase, "waiting");
        }
        const current = (await view(room, 80))!;
        assertEquals([current.value.phase, current.value.hand_no, current.value.joined.length], ["playing", 1, capacity]);
        for (const seat of seats) {
          const player = (await view(room, actors[seat]))!;
          assertEquals([player.value.seat, player.value.hand.length], [seat, 3]);
          for (const privateSeat of seats) assertEquals(Object.hasOwn(player.value, privateSeat), false);
        }
        const firstPlayer = (await view(room, actors[current.value.turn]))!;
        assertEquals((await command(room, actors[current.value.turn], firstPlayer.revision, "play", { slot: firstPlayer.value.available[0], covered: false })).kind, "accepted");
      });
    }

    await t.step("a three-pair challenge reserves two seats and waits for the other four", async () => {
      await show(92);
      await show(93);
      assertEquals((await offer(92, 93, 390, "douradinha", "2v2v2")).kind, "accepted");
      assertEquals((await answer(93, 390, "accept")).kind, "accepted");
      const room = (await challenge(93, 390))!.room;
      const before = (await view(room, 92))!;
      assertEquals([before.value.phase, before.value.joined, before.value.hand_no], ["waiting", ["a", "b"], 0]);
      assert(await sql(`SELECT count(*) FROM truco_match_public WHERE id = '${room}';`) === "1", "a waiting table is listed for the bar");
      for (const actor of [94, 95, 96, 97]) await insert(actor, "truco_match_open", { id: `seat/${room}/${actor}`, instance_id: room, kind: "join", input: {} });
      const after = (await view(room, 92))!;
      assertEquals([after.value.phase, after.value.hand_no, after.value.joined.length], ["playing", 1, 6]);
      assertEquals(await sql(`SELECT count(*) FROM truco_match_public WHERE id = '${room}';`), "0", "a full table leaves the listing");
    });

    await t.step("a reserved table is never listed, and a call fills the chair it names", async () => {
      await show(160);
      await show(161);
      await show(162);
      assertEquals((await insert(160, "truco_match_open", { id: uuid(170), instance_id: uuid(170), kind: "create", input: { variant: "mineiro", seating: "2v2", reserved: "true", talk: talkOf(170) } })).kind, "accepted");
      assertEquals(await sql(`SELECT count(*) FROM truco_match_public WHERE id = '${uuid(170)}';`), "0", "a reserved table stays off the bar's list");
      const call = (actor: number, id: number, target: number, chair: string) =>
        insert(actor, "truco_call_open", { id: uuid(id), instance_id: uuid(id), kind: "create", input: { target: uuid(target), room: uuid(170), chair } });
      assertEquals((await call(161, 171, 162, "c")).reason, "not_seated");
      assertEquals((await call(160, 175, 161, "c")).reason, "not_seated");
      assertEquals((await insert(160, "truco_voice_open", { id: `voice/${uuid(160)}`, instance_id: uuid(160), kind: "create", input: {} })).kind, "accepted");
      const sat = await insert(160, "truco_voice_command", {
        id: `voice/${++commandId}`,
        instance_id: uuid(160),
        request: { version: 2, expected_revision: "0", event: { kind: "sit", payload: { room: uuid(170), talk: await sql(`SELECT state->>'talk' FROM hybrid_truco_match.instance WHERE id = '${uuid(170)}';`), seat: "a", name: "Ana" } } },
      });
      assertEquals(sat.kind, "accepted");
      assertEquals(await sqlAs(162, `SELECT count(*) FROM truco_voice_public WHERE talk = '${talkOf(170)}';`), "1");
      assertEquals((await call(160, 172, 161, "a")).reason, "chair_taken");
      assertEquals((await call(160, 173, 161, "c")).kind, "accepted");
      assertEquals(await sqlAs(161, `SELECT caller_name FROM truco_call_seat WHERE instance_id = '${uuid(173)}';`), "Ana");
      assertEquals((await call(160, 174, 162, "c")).reason, "chair_called");
      const revision = await sqlAs(161, `SELECT revision FROM truco_call_seat WHERE instance_id = '${uuid(173)}';`);
      const answered = await insert(161, "truco_call_command", { id: `call/${++commandId}`, instance_id: uuid(173), request: { version: 1, expected_revision: revision, event: { kind: "accept", payload: {} } } });
      assertEquals(answered.kind, "accepted");
      assertEquals((await join(161, 170, "c", `call/${uuid(173)}`)).kind, "accepted");
      const seated = (await view(170, 161))!;
      assertEquals([seated.value.seat, seated.value.joined], ["c", ["a", "c"]]);
    });

    await t.step("a chair at a waiting table is held at one table at a time", async () => {
      assertEquals((await create(165, 176, "mineiro", "2v2")).kind, "accepted");
      assertEquals((await create(166, 177, "mineiro", "2v2")).kind, "accepted");
      const twice = await psqlAs(165, `INSERT INTO truco_match_open (id, instance_id, kind, input) VALUES ('twice', '${uuid(177)}', 'join', '{}');`);
      assertEquals(twice.ok, false);
      assertStringIncludes(twice.err, "seated_elsewhere");
      assertEquals((await view(177, 165)), null);
      assertEquals((await create(165, 178)).reason, "seated_elsewhere");
      assertEquals((await join(167, 177)).kind, "accepted");
      const standing = (await view(177, 167))!;
      assertEquals((await command(177, 167, standing.revision, "stand")).kind, "accepted");
      assertEquals(await view(177, 167), null);
      assertEquals((await view(177, 166))!.value.joined, ["a"]);
      assertEquals((await join(167, 176)).kind, "accepted");
      const opener = (await view(177, 166))!;
      assertEquals((await command(177, 166, opener.revision, "stand")).reason, "not_a_guest");
      const reused = await psqlAs(168, `INSERT INTO truco_match_open (id, instance_id, kind, input) VALUES ('${uuid(179)}', '${uuid(179)}', 'create', '${JSON.stringify({ variant: "mineiro", seating: "1v1", talk: talkOf(176) })}');`);
      assertEquals(reused.ok, false);
      assertStringIncludes(reused.err, "talk_taken");
    });

    await t.step("a command resent under its key replays and a stale revision is rejected", async () => {
      await create(1, 11);
      await join(2, 11);
      const first = (await view(11, 1))!;
      const move = () => command(11, 1, first.revision, "play", { slot: 0, covered: false }, `11/${first.revision}/a/play0`);
      const played = await move();
      assertEquals(played.kind, "accepted");
      assertEquals(await move(), played);
      assertEquals((await command(11, 1, first.revision, "play", { slot: 1, covered: false }, `11/${first.revision}/a/play1`)).kind, "rejected");
      const current = (await view(11, 1))!;
      assertEquals([current.value.plays.length, current.revision], [1, "2"]);
    });

    const dueOf = async (machine: string, instance: string) => Number(await sql(`SELECT round(extract(epoch FROM due_at) * 1000)::bigint FROM schedule
      WHERE emits_values @> jsonb_build_object('machine', '${machine}', 'row', jsonb_build_object('id', '${instance}'));`));

    await t.step("the ticker times a turn out once", async () => {
      await create(1, 12);
      await join(2, 12);
      assert(await sql(`SELECT count(*) FROM schedule WHERE emits_values @> '{"machine": "truco_match", "row": {"id": "${uuid(12)}"}}';`) === "1", "entering a timed state arms the ticker");
      await tick("truco_match", uuid(12));
      const snapshots = await Promise.all([view(12, 1), view(12, 2)]);
      assertEquals(snapshots.map((v) => v!.revision), ["2", "2"]);
      assertEquals(snapshots[0]!.value.plays.length, 1);
      await retick("truco_match", uuid(12));
      assertEquals((await view(12, 1))!.revision, "2", "a tick for a timer already spent does nothing");
    });

    await t.step("a timer is met at the tick's time, whatever the database's clock reads", async () => {
      await create(1, 13);
      await join(2, 13);
      const due = await dueOf("truco_match", uuid(13));
      assert(due > Date.now(), "the turn is still running by every clock but the tick's");
      await tick("truco_match", uuid(13));
      assertEquals((await view(13, 1))!.revision, "2");
      assertEquals(Number(await sql(`SELECT now FROM hybrid_truco_match.receipt WHERE instance_id = '${uuid(13)}' AND command_id = 'mecha/1';`)), due,
        "the timeout's step ran at the tick's time, and its receipt says so");
    });

    await t.step("a late tick runs its step when it was decided, and the next turn is whole", async () => {
      await create(1, 14);
      await join(2, 14);
      const late = Date.now() - 60_000;
      await sql(`UPDATE schedule SET due_at = to_timestamp(${late} / 1000.0) WHERE emits_values @> '{"machine": "truco_match", "row": {"id": "${uuid(14)}"}}';`);
      await tick("truco_match", uuid(14));
      assertEquals((await view(14, 1))!.revision, "2");
      const ran = Number(await sql(`SELECT now FROM hybrid_truco_match.receipt WHERE instance_id = '${uuid(14)}' AND command_id = 'mecha/1';`));
      assert(ran >= late + 50_000, `the step ran at ${ran}, near the tick's transaction, not at the instant ${late} it was due`);
      assertEquals(await dueOf("truco_match", uuid(14)), ran + 20_000, "the next turn's timer runs from the step that entered it");
    });

    await t.step("a tick for a cancelled timer moves nothing, the standing one times out, and none aborts", async () => {
      await create(1, 15);
      await join(2, 15);
      await show(45);
      await show(46);
      await show(47);
      assertEquals((await offer(46, 47, 370)).kind, "accepted");
      const timed = [
        { machine: "truco_match", schema: "hybrid_truco_match", instance: uuid(15) },
        { machine: "truco_presence", schema: "hybrid_truco_presence", instance: uuid(45) },
        { machine: "truco_challenge", schema: "hybrid_truco_challenge", instance: uuid(370) },
      ];
      for (const { machine, schema, instance } of timed) {
        const revision = async () => await sql(`SELECT revision::text FROM ${schema}.instance WHERE id = '${instance}';`);
        const tickOf = (schedule: string) => psql(`INSERT INTO machine_timer_tick (id, schedule, tick_at, late, machine, "row", state, delay)
          SELECT gen_random_uuid(), coalesce(${schedule}, 'cancelled'), s.due_at, false, '${machine}', jsonb_build_object('id', '${instance}'), s.emits_values->>'state', s.emits_values->>'delay'
          FROM schedule s WHERE s.emits_values @> jsonb_build_object('machine', '${machine}', 'row', jsonb_build_object('id', '${instance}'));`);
        const before = await revision();
        const cancelled = await tickOf("NULL");
        assertEquals(cancelled.ok, true, `${machine}, cancelled: ${cancelled.err}`);
        assertEquals(await revision(), before, `${machine}: a tick for a cancelled timer moves nothing`);
        const due = await tickOf("s.name");
        assertEquals(due.ok, true, `${machine}, due: ${due.err}`);
        assertEquals(Number(await revision()), Number(before) + 1, `${machine}: the standing timer's tick times it out`);
      }
    });
  } finally {
    await db.close();
  }
} });
