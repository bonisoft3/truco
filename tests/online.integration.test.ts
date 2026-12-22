import { suite } from "./battery.ts";
const testCase = suite({ id: "online-integration", host: "postgres-docker", origin: "authored", isolation: "shared" });

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import pg from "npm:pg@8.16.3";
import { DATABASE, run, uuid } from "./mecha-database.ts";
import { engine, matchFixture, sha256, type View } from "./online-fixture.ts";

// Truco through PostgreSQL concurrency races, retained upgrade migration
// compatibility, and PostgREST over HTTP as the browser's store writes it.
// Single-session SQL/RLS/policy/timer checks run in tests/online-sql.test.ts.
testCase({ name: "Truco preserves retained matches across upgrades, serializes concurrent sessions, and completes a match through PostgREST", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const { spec } = await matchFixture();
  const container = `truco-online-${crypto.randomUUID().slice(0, 8)}`;
  const started = await run("docker", ["run", "-d", "--rm", "--name", container, "-p", "127.0.0.1::3000", "-p", "127.0.0.1::5432", "-e", "POSTGRES_PASSWORD=proof", DATABASE]);
  if (!started.ok) throw new Error(started.err);
  let pool: pg.Pool | undefined;
  const runSql = async (source: string) => {
    const client = await pool!.connect();
    let broken = false;
    try {
      const result = await client.query({ text: source, rowMode: "array" });
      const results = Array.isArray(result) ? result : [result];
      const out = results
        .flatMap((item) => item.rows as unknown[][])
        .map((row: unknown[]) => row.map((v) => v == null ? "" : String(v)).join("|"))
        .join("\n")
        .trim();
      return { ok: true, out, err: "" };
    } catch (error) {
      broken = true;
      return { ok: false, out: "", err: error instanceof Error ? error.message : String(error) };
    } finally {
      if (!broken) {
        try { await client.query("DISCARD ALL;"); }
        catch (resetError) {
          client.release(true);
          throw resetError;
        }
      }
      client.release(broken);
    }
  };
  const psql = (source: string) => runSql(source);
  const sql = async (source: string) => {
    const result = await psql(source);
    if (result.ok) return result.out;
    throw new Error(result.err);
  };
  let restStarted = false;
  const stop = async (name: string) => {
    const result = await run("docker", ["stop", name]);
    if (!result.ok) throw new Error(result.err);
  };
  const lit = (value: unknown) => `'${(typeof value === "string" ? value : JSON.stringify(value)).replaceAll("'", "''")}'`;
  const as = (actor: number, body: string) =>
    `BEGIN ISOLATION LEVEL READ COMMITTED; SET LOCAL ROLE app_user; SET LOCAL request.jwt.claims = '${JSON.stringify({ sub: uuid(actor) })}'; SET LOCAL app.scopes = 'public:,user:${uuid(actor)}'; ${body} COMMIT;`;
  type Receipt = { kind: string; reason: string };
  const receipt = (table: string, id: string) => `SELECT jsonb_build_object('kind', outcome, 'reason', coalesce(reason, ''))::text FROM ${table} WHERE id = ${lit(id)};`;
  const insert = async (actor: number, table: string, row: Record<string, unknown>): Promise<Receipt> =>
    JSON.parse(await sql(as(actor, `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(lit).join(", ")}) ON CONFLICT DO NOTHING; ${receipt(table, String(row.id))}`)));
  const talkOf = (room: number) => room.toString(16).padStart(16, "0");
  const create = (actor: number, room: number, variant = "mineiro", seating = "1v1") =>
    insert(actor, "truco_match_open", { id: uuid(room), instance_id: uuid(room), kind: "create", input: { variant, seating, talk: talkOf(room) } });
  const join = (actor: number, room: number, seat = "", key = `join/${room}/${actor}`) =>
    insert(actor, "truco_match_open", { id: key, instance_id: uuid(room), kind: "join", input: seat ? { requested_seat: seat } : {} });
  const view = async (room: number | string, actor: number): Promise<{ revision: string; value: View } | null> => {
    const out = await sql(as(actor, `SELECT jsonb_build_object('revision', revision::text, 'value', view::jsonb)::text FROM truco_match_seat WHERE instance_id = ${lit(typeof room === "number" ? uuid(room) : room)};`));
    return out ? JSON.parse(out) : null;
  };
  let commandId = 1000;
  const command = (room: number | string, actor: number, revision: string, kind: string, payload = {}, id = `cmd/${++commandId}`) =>
    insert(actor, "truco_match_command", { id, instance_id: typeof room === "number" ? uuid(room) : room, request: { version: spec.version, expected_revision: revision, event: { kind, payload } } });
  const presenceRevision = async (actor: number) => await sql(as(actor, `SELECT revision FROM truco_presence_seat;`));
  const lease = (actor: number, tab = actor + 100, beat = 0) => sql(as(actor,
    `INSERT INTO truco_presence_lease (id, beat) VALUES ('${uuid(tab)}', ${beat}) ON CONFLICT (id) DO UPDATE SET beat = EXCLUDED.beat;`));
  const presence = async (actor: number, kind: string, payload = {}) => insert(actor, "truco_presence_command",
    { id: `presence/${++commandId}`, instance_id: uuid(actor), request: { version: 2, expected_revision: await presenceRevision(actor), event: { kind, payload } } });
  const show = async (actor: number) => { await lease(actor); return await presence(actor, "show", { name: `Player ${actor}` }); };
  const offer = (actor: number, target: number, id: number, variant = "mineiro", seating = "1v1") =>
    insert(actor, "truco_challenge_open", { id: uuid(id), instance_id: uuid(id), kind: "create", input: { target: uuid(target), variant, seating, talk: talkOf(0x100000 + id) } });
  const challenge = async (actor: number, id: number) => {
    const out = await sql(as(actor, `SELECT jsonb_build_object('revision', revision::text, 'phase', phase, 'room', room)::text FROM truco_challenge_seat WHERE instance_id = '${uuid(id)}';`));
    return out ? JSON.parse(out) as { revision: string; phase: string; room: string } : null;
  };
  const answer = async (actor: number, id: number, kind: string, key = `challenge/${++commandId}`) => insert(actor, "truco_challenge_command",
    { id: key, instance_id: uuid(id), request: { version: 2, expected_revision: (await challenge(actor, id))?.revision ?? "0", event: { kind, payload: {} } } });
  let bodyError: unknown;
  let hasBodyError = false;
  try {
    for (let i = 0; ; i++) {
      if ((await run("docker", ["exec", container, "pg_isready", "-h", "127.0.0.1", "-qU", "postgres"])).ok) break;
      if (i >= 60) throw new Error("PostgreSQL did not start");
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    const pgPort = await run("docker", ["port", container, "5432/tcp"]);
    if (!pgPort.ok) throw new Error(pgPort.err);
    const port = Number(pgPort.out.split("\n")[0].split(":").pop());
    if (!Number.isSafeInteger(port) || port <= 0) throw new Error(`unexpected postgres port: ${pgPort.out}`);
    pool = new pg.Pool({
      host: "127.0.0.1",
      port,
      user: "postgres",
      password: "proof",
      database: "postgres",
      max: 8,
      types: { getTypeParser: () => (value: string) => value },
    });
    for (let i = 0; ; i++) {
      try {
        await pool.query("SELECT 1");
        break;
      } catch (error) {
        if (i >= 60) throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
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
    for (const s of scripts) await sql(await Deno.readTextFile(s.url));
    const beforeUpgrade = await create(96, 960);
    assertEquals(beforeUpgrade.kind, "accepted");
    // The upgrades keep a retained instance as it was, but for the deadline
    // field the turn's timer replaced.
    const snapshot = () => sql(`SELECT jsonb_build_object(
      'instance', (SELECT to_jsonb(i) #- '{state,deadline}' FROM hybrid_truco_match.instance i WHERE id = '${uuid(960)}'),
      'members', (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.actor) FROM hybrid_truco_match.member m WHERE instance_id = '${uuid(960)}'),
      'receipts', (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.command_id) FROM hybrid_truco_match.receipt r WHERE instance_id = '${uuid(960)}'),
      'schedules', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.name) FROM schedule s WHERE s.emits_entity = 'machine_timer_tick' AND s.emits_values @> jsonb_build_object('machine', 'truco_match', 'row', jsonb_build_object('id', '${uuid(960)}')))
    )::text`);
    const retained = await snapshot();
    for (const upgrade of upgrades) await sql(upgrade);
    assertEquals(await snapshot(), retained);
    assertEquals((await join(97, 960)).kind, "accepted");
    await sql("ALTER ROLE authenticator PASSWORD 'proof';");

    await t.step("challenge accept/cancel race, a resent answer and one dealt room", async () => {
      await show(42);
      await show(43);
      assertEquals((await offer(42, 43, 300)).kind, "accepted");
      const race = await Promise.all([answer(43, 300, "accept", "accept/300"), answer(42, 300, "cancel")]);
      assertEquals(race.map((r) => r.kind).sort(), ["accepted", "rejected"]);
      assertEquals(await answer(43, 300, "accept", "accept/300"), race[0]);
      const final = (await challenge(43, 300))!;
      const dealt = Number(await sql(`SELECT count(*) FROM hybrid_truco_match.instance WHERE id = '${final.room}';`));
      assertEquals(dealt, final.phase === "accepted" ? 1 : 0);
      if (dealt) assertEquals((await view(final.room, 43))!.value.phase, "playing");
    });

    await t.step("different challenges cannot concurrently admit the same player", async () => {
      await show(62);
      await show(63);
      await show(64);
      await offer(62, 64, 361);
      await offer(63, 64, 362);
      const results = await Promise.all([answer(64, 361, "accept"), answer(64, 362, "accept")]);
      assertEquals(results.map((value) => value.kind).sort(), ["accepted", "rejected"]);
      assertEquals(results.find((value) => value.kind === "rejected")!.reason, "player_unavailable");
      assertEquals(await sql(`SELECT count(*) FROM hybrid_truco_match.member WHERE actor = '${uuid(64)}';`), "1");
    });

    await t.step("concurrent identical admissions serialize the first creation", async () => {
      const raced = await Promise.all([create(70, 370), create(70, 370)]);
      assertEquals(raced[0], raced[1]);
      assertEquals(raced[0].kind, "accepted");
      assertEquals(await sql(`SELECT count(*) FROM hybrid_truco_match.member WHERE instance_id = '${uuid(370)}';`), "1");
    });

    await t.step("offers serialize duplicate and competing ones across sessions", async () => {
      await show(72);
      await show(73);
      await show(74);
      const duplicate = await Promise.all([offer(72, 73, 373), offer(72, 73, 373)]);
      assertEquals(duplicate[0], duplicate[1]);
      assertEquals(duplicate[0].kind, "accepted");
      await answer(72, 373, "cancel");
      const compete = await Promise.all([offer(72, 73, 375), offer(72, 74, 376)]);
      assertEquals(compete.map((r) => r.kind).sort(), ["accepted", "rejected"]);
      assertEquals(compete.find((r) => r.kind === "rejected")!.reason, "outgoing_challenge_pending");
    });

    await t.step("seat races allocate one opponent on 1v1 and requested team seats", async () => {
      await create(1, 10);
      const raced = await Promise.all([join(2, 10), join(3, 10)]);
      assertEquals(raced.map((r) => `${r.kind}:${r.reason}`).sort(), ["accepted:", "rejected:room_unavailable"]);
      for (const [room, variant, seating, capacity] of [[380, "paulista", "2v2", 4], [381, "douradao", "2v2v2", 6]] as const) {
        await create(80, room, variant, seating);
        const actors: Record<string, number> = { a: 80 };
        const reqRace = await Promise.all([join(81, room, "c"), join(82, room, "c")]);
        assertEquals(reqRace.map((r) => r.kind).sort(), ["accepted", "rejected"]);
        actors.c = reqRace[0].kind === "accepted" ? 81 : 82;
        assertEquals((await view(room, 80))!.value.hand_no, 0, "a partial table does not deal");
        const seats = "abcdef".slice(0, capacity).split("");
        for (const [index, seat] of seats.entries()) {
          if (actors[seat] || index === capacity - 1) continue;
          actors[seat] = 83 + index;
          await join(actors[seat], room, seat);
        }
        const last = seats.at(-1)!;
        const finalRace = await Promise.all([join(90, room, last), join(91, room, last)]);
        assertEquals(finalRace.map((r) => r.kind).sort(), ["accepted", "rejected"]);
        const current = (await view(room, 80))!;
        assertEquals([current.value.phase, current.value.hand_no, current.value.joined.length], ["playing", 1, capacity]);
      }
    });

    await t.step("two tabs racing at one revision apply one turn", async () => {
      await create(1, 11);
      await join(2, 11);
      const first = (await view(11, 1))!;
      const move = () => command(11, 1, first.revision, "play", { slot: 0, covered: false }, `11/${first.revision}/a/play0`);
      const raced = await Promise.all([move(), command(11, 1, first.revision, "play", { slot: 1, covered: false }, `11/${first.revision}/a/play1`)]);
      assertEquals(raced.map((v) => v.kind).sort(), ["accepted", "rejected"]);
      assertEquals(await move(), raced[0]);
      const current = (await view(11, 1))!;
      assertEquals([current.value.plays.length, current.revision], [1, "2"]);
    });

    await t.step("two readers complete a Truco match through PostgREST", async () => {
      const secret = "truco-test-only-jwt-secret-32-bytes-long";
      const rest = await run("docker", ["run", "-d", "--rm", "--name", `${container}-rest`, "--network", `container:${container}`,
        "-e", "PGRST_DB_URI=postgres://authenticator:proof@127.0.0.1:5432/postgres", "-e", `PGRST_JWT_SECRET=${secret}`, "-e", "PGRST_DB_ANON_ROLE=anon",
        "-e", "PGRST_DB_PRE_REQUEST=public.app_pre_request",
        "postgrest/postgrest:v16.4@sha256:d155c6718ed9a9f990d159a2ab7c0a3f16944dbb6d0a0344557421042acfe0df"]);
      if (!rest.ok) throw new Error(rest.err);
      restStarted = true;
      const restPort = await run("docker", ["port", container, "3000/tcp"]);
      if (!restPort.ok) throw new Error(restPort.err);
      const origin = `http://${restPort.out}`;
      const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
      const token = async (actor: number) => {
        const header = encode(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
        const payload = encode(new TextEncoder().encode(JSON.stringify({ role: "app_user", sub: uuid(actor), exp: Math.floor(Date.now() / 1000) + 3600 })));
        const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${header}.${payload}`));
        return `${header}.${payload}.${encode(new Uint8Array(signature))}`;
      };
      for (let i = 0; ; i++) {
        try {
          const response = await fetch(origin);
          await response.arrayBuffer();
          if (response.ok) break;
        } catch (error) { if (!(error instanceof TypeError)) throw error; }
        if (i >= 60) throw new Error("PostgREST did not start");
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      const tokens = { 1: await token(1), 2: await token(2) } as Record<number, string>;
      const post = async (actor: number, table: string, row: Record<string, unknown>) => {
        const response = await fetch(`${origin}/${table}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens[actor]}`, Prefer: "return=representation,resolution=ignore-duplicates" },
          body: JSON.stringify(row),
        });
        const body = await response.text();
        if (!response.ok) throw new Error(`${table}: ${response.status} ${body}`);
      };
      const read = async (actor: number, table: string, filter: string) => {
        const response = await fetch(`${origin}/${table}?${filter}`, { headers: { Authorization: `Bearer ${tokens[actor]}` } });
        if (!response.ok) throw new Error(`${table}: ${response.status} ${await response.text()}`);
        return await response.json() as Record<string, unknown>[];
      };
      const room = uuid(30);
      await post(1, "truco_match_open", { id: room, instance_id: room, kind: "create", input: { variant: "mineiro", seating: "1v1", talk: talkOf(990) } });
      await post(2, "truco_match_open", { id: `join/${room}/2`, instance_id: room, kind: "join", input: {} });
      assertEquals((await read(1, "truco_match_seat", `instance_id=eq.${room}`)).map(s => s.seat), ["a"], "each reader reads their own seat");
      let moves = 0;
      for (;;) {
        const [a] = await read(1, "truco_match_seat", `instance_id=eq.${room}`);
        const [b] = await read(2, "truco_match_seat", `instance_id=eq.${room}`);
        const views = { a: a.view as View, b: b.view as View };
        if (views.a.phase === "finished") break;
        assert(++moves < 400, "match did not finish over HTTP");
        const seat = views.a.phase === "brink" ? views.a.brink : views.a.turn as "a" | "b";
        const mine = seat === "a" ? a : b;
        const kind = views.a.phase === "hand_over" ? "next" : views.a.phase === "brink" ? "accept" : "play";
        const payload = kind === "play" ? { slot: views[seat as "a" | "b"].available[0], covered: false } : {};
        const id = `${room}/${mine.revision}/${seat}/${kind}${kind === "play" ? (payload as { slot: number }).slot : ""}`;
        const request = { version: spec.version, expected_revision: String(mine.revision), event: { kind, payload } };
        await post(seat === "a" ? 1 : 2, "truco_match_command", { id, instance_id: room, request });
        await post(seat === "a" ? 1 : 2, "truco_match_command", { id, instance_id: room, request });
        const [stamped] = await read(seat === "a" ? 1 : 2, "truco_match_command", `id=eq.${encodeURIComponent(id)}`);
        assertEquals(stamped.outcome, "accepted");
      }
    });
  } catch (err) {
    bodyError = err;
    hasBodyError = true;
    throw err;
  } finally {
    let cleanupErr: unknown;
    try { await pool?.end(); } catch (err) { cleanupErr = err; }
    try { if (restStarted) await stop(`${container}-rest`); } catch (err) { cleanupErr ??= err; }
    try { await stop(container); } catch (err) { cleanupErr ??= err; }
    if (cleanupErr !== undefined) {
      if (hasBodyError) {
        throw new AggregateError([bodyError, cleanupErr], "online integration failed and cleanup also failed");
      }
      throw cleanupErr;
    }
  }
} });
