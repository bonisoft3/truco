import { normalizeBytes, type ConversationDb, type ConversationTx } from "./db.ts";
import { isCoveredPlay, targetAllowed, type Target, type View } from "./game.ts";
import type { Capture, Frame } from "./render.ts";
import { matchDeterministicTarget, type Decision } from "./resolve.ts";

export type Transport = "browser" | "whatsapp" | "xmpp";
export type Audience = "private" | "shared-hand";
export type Fault = "inbox" | "commit" | "render" | "resolved";
export type Input = {transport: Transport; conversation: string; message: string; sender: string} & (
  | {kind: "start"; scenario: "play" | "wager"}
  | {kind: "target"; frame: string; target: string}
  | {kind: "choice"; quoted?: string; number?: number; covered?: boolean; label?: string; option?: string}
  | {kind: "prompt"; frame?: string; quoted?: string; prompt: string});
export type Outcome = "applied" | "stale" | "refused" | "clarified";
type Binding = {
  id: string; transport: Transport; audience: Audience;
  player: string; house: string; room: string | null; frame: string | null; revoked_at: string | null;
};
type InputRow = {
  id: string; binding: string; kind: Input["kind"]; source: string | null;
  body: Record<string, unknown>; decision: Decision | null; outcome: string; notice: string;
};
type FrameRow = {
  id: string; binding: string; room: string; revision: string; hand: number;
  image: unknown; description: string; targets: Target[]; primary: string[];
};

const MATCH_VERSION = 8;
const notices = {
  stale: "A imagem mudou. Use a mesa mais recente.",
  quote: "Responda com um dos números indicados na imagem da mesa.",
  unknown: "Essa jogada não está nesta imagem.",
  unrecognized: "Não entendi. Mande o número da jogada ou toque num botão.",
  hand: "A mão mudou; a sequência parou antes da próxima ação.",
  gone: "A sequência parou: a próxima ação não está mais disponível.",
};

const sha256 = async (text: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), byte => byte.toString(16).padStart(2, "0")).join("");

const constantTimeEqualHex = (a: string, b: string) => {
  const bytesA = new TextEncoder().encode(a);
  const bytesB = new TextEncoder().encode(b);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < Math.max(bytesA.length, bytesB.length); i++) diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  return diff === 0;
};

const PBKDF2_ITERATIONS = 100_000;
const pbkdf2Sha256 = async (password: string, saltHex: string, iterations = PBKDF2_ITERATIONS) => {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    {name: "PBKDF2", salt: enc.encode(saltHex), iterations, hash: "SHA-256"},
    key,
    256,
  );
  const hex = Array.from(new Uint8Array(bits), byte => byte.toString(16).padStart(2, "0")).join("");
  return `pbkdf2_sha256$${iterations}$${hex}`;
};

const canonicalConversation = (transport: Transport, conversation: string) =>
  transport === "xmpp" ? conversation.toLowerCase() : conversation;

const canonicalSender = (transport: Transport, sender: string) =>
  transport === "xmpp" ? sender.toLowerCase() : sender;

const XMPP_USERNAME = /^[a-z0-9._-]{1,64}$/;

const bytesToBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
};

/** A command or admission refused by the match or binding access policy. */
export class Refusal extends Error {}

/** Conversation inputs over Truco's online match surface. Every effect is a
 * committed row, so a restarted runtime resumes from the database alone. */
export class DurableRuntime {
  #queues = new Map<string, Promise<unknown>>();
  constructor(
    private db: ConversationDb,
    private present: (view: View) => Promise<Capture>,
    private resolver?: (prompt: string, frame: Frame) => Promise<Decision>,
    private fault: (point: Fault) => void = () => {},
  ) {}

  async #view(tx: ConversationTx, actor: string, room: string) {
    const [row] = await tx.asActor(actor, () =>
      tx.query<{revision: string; view: View}>("SELECT revision::text AS revision, view FROM truco_match_seat WHERE instance_id = $1", [room]));
    if (!row) throw new Error("Seat projection missing for a bound account");
    return {revision: row.revision, value: row.view};
  }

  async #command(tx: ConversationTx, actor: string, room: string, id: string, revision: string, kind: string, payload: Record<string, unknown> = {}) {
    const request = this.db.json({version: MATCH_VERSION, expected_revision: revision, event: {kind, payload}});
    const [row] = await tx.asActor(actor, async () => {
      await tx.query(
        "INSERT INTO truco_match_command (id, instance_id, request) VALUES ($1, $2, $3::jsonb) ON CONFLICT DO NOTHING",
        [id, room, request],
      );
      return await tx.query<{outcome: string; reason: string}>("SELECT outcome, coalesce(reason, '') AS reason FROM truco_match_command WHERE id = $1", [id]);
    });
    if (!row) throw new Error(`Command ${id} is held by another account`);
    return row;
  }

  async #open(tx: ConversationTx, actor: string, id: string, room: string, kind: "create" | "join", input: Record<string, unknown>) {
    const [row] = await tx.asActor(actor, async () => {
      await tx.query(
        "INSERT INTO truco_match_open (id, instance_id, kind, input) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING",
        [id, room, kind, this.db.json(input)],
      );
      return await tx.query<{outcome: string; reason: string}>("SELECT outcome, coalesce(reason, '') AS reason FROM truco_match_open WHERE id = $1", [id]);
    });
    if (!row) throw new Error(`Admission ${id} is held by another account`);
    if (row.outcome !== "accepted") throw new Refusal(`Table ${kind} refused: ${row.reason}`);
  }

  async #settle(tx: ConversationTx, binding: Binding) {
    for (let i = 0; i < 8; i++) {
      const {revision, value: view} = await this.#view(tx, binding.house, binding.room!);
      if (["finished", "hand_over"].includes(view.phase)) return;
      const move = view.actions.includes("accept") ? {kind: "accept", payload: {}}
        : view.actions.includes("play") ? {kind: "play", payload: {slot: view.available[0], covered: false}} : undefined;
      if (!move) return;
      const answer = await this.#command(tx, binding.house, binding.room!, `house/${binding.id}/${binding.room}/${revision}`, revision, move.kind, move.payload);
      if (answer.outcome !== "accepted") throw new Error(`House move refused: ${answer.reason}`);
    }
    throw new Error("House failed to reach a player decision within eight moves");
  }

  async #binding(runner: ConversationDb | ConversationTx, id: string, lock = false): Promise<Binding> {
    const [row] = await runner.query<Binding>(
      lock ? "SELECT * FROM conversation.binding WHERE id = $1 FOR UPDATE" : "SELECT * FROM conversation.binding WHERE id = $1",
      [id],
    );
    if (!row) throw new Error(`Missing binding ${id}`);
    return row;
  }

  async #frame(runner: ConversationDb | ConversationTx, id: string, bindingId: string): Promise<FrameRow | undefined> {
    const [row] = await runner.query<FrameRow>(
      'SELECT id, binding, room, revision::text AS revision, hand, image, description, targets, "primary" FROM conversation.frame WHERE id = $1 AND binding = $2',
      [id, bindingId],
    );
    return row;
  }

  async #frameMeta(runner: ConversationDb | ConversationTx, id: string, bindingId: string): Promise<Omit<FrameRow, "image"> | undefined> {
    const [row] = await runner.query<Omit<FrameRow, "image">>(
      'SELECT id, binding, room, revision::text AS revision, hand, description, targets, "primary" FROM conversation.frame WHERE id = $1 AND binding = $2',
      [id, bindingId],
    );
    return row;
  }

  async #finish(tx: ConversationTx, binding: Binding, input: InputRow, outcome: Outcome, notice = "") {
    const [row] = await tx.query<{id: string}>(
      "UPDATE conversation.input SET outcome = $1, notice = $2 WHERE id = $3 AND outcome IN ('received', 'resolved') RETURNING id",
      [outcome, notice, input.id],
    );
    if (!row) throw new Error("Input outcome is already recorded");
    if (notice && binding.transport !== "browser") {
      await tx.query(
        "INSERT INTO conversation.delivery (id, binding, part, notice) VALUES ($1, $2, 'notice', $3)",
        [crypto.randomUUID(), binding.id, notice],
      );
    }
  }

  async #pending(tx: ConversationTx, input: InputRow, outcome: "received" | "resolved") {
    const [row] = await tx.query<{outcome: string}>("SELECT outcome FROM conversation.input WHERE id = $1 FOR UPDATE", [input.id]);
    return row?.outcome === outcome;
  }

  async #dispatch(tx: ConversationTx, binding: Binding, frame: FrameRow, target: Target, command: string, cause: string): Promise<Outcome | string> {
    const view = await this.#view(tx, binding.player, binding.room!);
    if (view.revision !== frame.revision) return "stale";
    if (!targetAllowed(target, view.value)) return notices.gone;
    const answer = await this.#command(tx, binding.player, binding.room!, command, view.revision, target.event, target.payload);
    if (answer.outcome !== "accepted") return `A mesa recusou a jogada (${answer.reason}).`;
    await tx.query("UPDATE conversation.binding SET frame = NULL WHERE id = $1", [binding.id]);
    await tx.query("INSERT INTO conversation.publication (binding, cause) VALUES ($1, $2) ON CONFLICT DO NOTHING", [binding.id, cause]);
    return "applied";
  }

  /** Operator provisioning: creates/returns an unrevoked binding and admits initial senders. */
  async provision(
    transport: Transport,
    conversation: string,
    audience: Audience,
    senders: string[] = [],
    opts: { isGuest?: boolean } = {},
  ): Promise<string> {
    const conv = canonicalConversation(transport, conversation);
    return await this.db.transact(async tx => {
      await tx.query(
        `INSERT INTO conversation.binding (id, transport, conversation, audience, player, house, is_guest)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (transport, conversation) DO NOTHING`,
        [crypto.randomUUID(), transport, conv, audience, crypto.randomUUID(), crypto.randomUUID(), Boolean(opts.isGuest)],
      );
      const [row] = await tx.query<{id: string; audience: Audience; revoked_at: string | null}>(
        "SELECT id, audience, revoked_at FROM conversation.binding WHERE transport = $1 AND conversation = $2 FOR UPDATE",
        [transport, conv],
      );
      if (!row) throw new Error("Provision failed to load binding");
      if (row.revoked_at !== null) throw new Refusal("Conversation binding has been revoked");
      if (row.audience !== audience) throw new Refusal("Conversation is provisioned with another audience");
      for (const rawSender of senders) {
        const sender = canonicalSender(transport, rawSender);
        if (!sender || sender.length > 128) throw new Refusal("Invalid sender identity");
        await tx.query(
          `INSERT INTO conversation.member (binding, sender) VALUES ($1, $2)
           ON CONFLICT (binding, sender) DO UPDATE SET revoked_at = NULL, admitted_at = clock_timestamp()`,
          [row.id, sender],
        );
      }
      return row.id;
    });
  }

  async admitSender(transport: Transport, conversation: string, rawSender: string) {
    const conv = canonicalConversation(transport, conversation);
    const sender = canonicalSender(transport, rawSender);
    if (!sender || sender.length > 128) throw new Refusal("Invalid sender identity");
    await this.db.transact(async tx => {
      const [binding] = await tx.query<{id: string; revoked_at: string | null}>(
        "SELECT id, revoked_at FROM conversation.binding WHERE transport = $1 AND conversation = $2 FOR UPDATE",
        [transport, conv],
      );
      if (!binding) throw new Refusal("Conversation is not provisioned");
      if (binding.revoked_at !== null) throw new Refusal("Conversation binding is revoked");
      await tx.query(
        `INSERT INTO conversation.member (binding, sender) VALUES ($1, $2)
         ON CONFLICT (binding, sender) DO UPDATE SET revoked_at = NULL, admitted_at = clock_timestamp()`,
        [binding.id, sender],
      );
    });
  }

  async revokeSender(transport: Transport, conversation: string, rawSender: string) {
    const conv = canonicalConversation(transport, conversation);
    const sender = canonicalSender(transport, rawSender);
    await this.db.transact(async tx => {
      const [binding] = await tx.query<{id: string}>(
        "SELECT id FROM conversation.binding WHERE transport = $1 AND conversation = $2 FOR UPDATE",
        [transport, conv],
      );
      if (!binding) throw new Refusal("Conversation is not provisioned");
      await tx.query(
        "UPDATE conversation.member SET revoked_at = clock_timestamp() WHERE binding = $1 AND sender = $2 AND revoked_at IS NULL",
        [binding.id, sender],
      );
    });
  }

  async revokeBinding(transport: Transport, conversation: string) {
    const conv = canonicalConversation(transport, conversation);
    await this.db.transact(async tx => {
      const [row] = await tx.query<{id: string}>(
        "UPDATE conversation.binding SET revoked_at = COALESCE(revoked_at, clock_timestamp()), frame = NULL WHERE transport = $1 AND conversation = $2 RETURNING id",
        [transport, conv],
      );
      if (!row) throw new Refusal("Conversation is not provisioned");
    });
  }

  async lookup(transport: Transport, conversation: string) {
    const conv = canonicalConversation(transport, conversation);
    const [row] = await this.db.query<{id: string; revoked_at: string | null}>(
      "SELECT id, revoked_at FROM conversation.binding WHERE transport = $1 AND conversation = $2",
      [transport, conv],
    );
    return row && row.revoked_at === null ? row.id : undefined;
  }

  async countActive(transport: Transport): Promise<number> {
    const [row] = await this.db.query<{count: number | string}>(
      "SELECT count(*)::int AS count FROM conversation.binding WHERE transport = $1 AND revoked_at IS NULL",
      [transport],
    );
    return Number(row?.count ?? 0);
  }

  async countActiveGuests(transport: Transport): Promise<number> {
    const [row] = await this.db.query<{count: number | string}>(
      "SELECT count(*)::int AS count FROM conversation.binding WHERE transport = $1 AND is_guest = true AND revoked_at IS NULL",
      [transport],
    );
    return Number(row?.count ?? 0);
  }

  /** Records the input before acting on it; enforces active binding and sender admission. */
  async receive(rawInput: Input) {
    const input = {
      ...rawInput,
      conversation: canonicalConversation(rawInput.transport, rawInput.conversation),
      sender: canonicalSender(rawInput.transport, rawInput.sender),
    };
    const bindingRow = await this.db.transact(async tx => {
      const [binding] = await tx.query<{id: string; revoked_at: string | null}>(
        "SELECT id, revoked_at FROM conversation.binding WHERE transport = $1 AND conversation = $2",
        [input.transport, input.conversation],
      );
      if (!binding) throw new Refusal("Conversation is not provisioned");
      if (binding.revoked_at !== null) throw new Refusal("Conversation binding is revoked");
      if (input.transport !== "browser") {
        const [member] = await tx.query<{sender: string}>(
          "SELECT sender FROM conversation.member WHERE binding = $1 AND sender = $2 AND revoked_at IS NULL",
          [binding.id, input.sender],
        );
        if (!member) throw new Refusal("Sender is not admitted to this conversation");
      }
      const source = "frame" in input ? input.frame ?? null : null;
      const body = input.kind === "start" ? {scenario: input.scenario}
        : input.kind === "target" ? {target: input.target}
        : input.kind === "choice" ? {quoted: input.quoted ?? null, number: input.number ?? null, covered: input.covered === true, label: input.label ?? null, option: input.option ?? null}
        : {prompt: input.prompt, quoted: input.quoted ?? null};
      await tx.query(
        `INSERT INTO conversation.input (id, binding, message, sender, kind, source, body)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         ON CONFLICT (binding, message) DO NOTHING`,
        [crypto.randomUUID(), binding.id, input.message, input.sender, input.kind, source, this.db.json(body)],
      );
      return binding;
    });
    this.fault("inbox");
    await this.drive(bindingRow.id);
    const [row] = await this.db.query<{id: string; outcome: Outcome; notice: string}>(
      "SELECT id, outcome, notice FROM conversation.input WHERE binding = $1 AND message = $2",
      [bindingRow.id, input.message],
    );
    return {
      ...await this.current(bindingRow.id),
      input: row.id,
      outcome: row.outcome,
      notice: row.notice,
      frames: await this.#published(bindingRow.id, row.id),
    };
  }

  drive(binding: string) {
    const next = (this.#queues.get(binding) ?? Promise.resolve()).then(() => this.#drive(binding));
    const tail = next.catch(() => {}).finally(() => {
      if (this.#queues.get(binding) === tail) this.#queues.delete(binding);
    });
    this.#queues.set(binding, tail);
    return next;
  }

  async #drive(id: string) {
    await this.#render(id);
    for (;;) {
      const [input] = await this.db.query<InputRow>(
        "SELECT * FROM conversation.input WHERE binding = $1 AND outcome IN ('received', 'resolved') ORDER BY received_at, id LIMIT 1",
        [id],
      );
      if (!input) return;
      await this.#handle(input);
    }
  }

  /** Resumes every unrevoked binding with unfinished inputs or owed renders. */
  async recover() {
    await this.interrupted("xmpp");
    const rows = await this.db.query<{binding: string}>(
      `SELECT i.binding FROM conversation.input i JOIN conversation.binding b ON b.id = i.binding
         WHERE b.revoked_at IS NULL AND i.outcome IN ('received', 'resolved')
       UNION
       SELECT p.binding FROM conversation.publication p JOIN conversation.binding b ON b.id = p.binding
         WHERE b.revoked_at IS NULL AND p.frame IS NULL`,
    );
    for (const row of rows) await this.drive(row.binding);
  }

  async #handle(input: InputRow) {
    if (input.kind === "start") return await this.#start(input);
    if (input.kind === "prompt") return await this.#prompt(input);
    await this.db.transact(async tx => {
      if (!await this.#pending(tx, input, "received")) return;
      const binding = await this.#binding(tx, input.binding, true);
      if (binding.revoked_at !== null) return await this.#finish(tx, binding, input, "refused");
      let source = input.source;
      let targetId = input.body.target as string | undefined;
      if (input.kind === "choice") {
        const quoted = input.body.quoted !== null;
        const [shown] = quoted
          ? await tx.query<{frame: string; part: string}>(
            "SELECT frame, part FROM conversation.delivery WHERE binding = $1 AND part IN ('image', 'controls') AND provider_id = $2",
            [binding.id, input.body.quoted as string],
          )
          : await tx.query<{frame: string; part: string}>(
            "SELECT frame, part FROM conversation.delivery WHERE binding = $1 AND part = 'image' AND state = 'sent' AND frame = $2",
            [binding.id, binding.frame],
          );
        if (!shown) {
          return quoted
            ? await this.#finish(tx, binding, input, "refused", notices.quote)
            : await this.#finish(tx, binding, input, binding.room ? "stale" : "refused", binding.room ? notices.stale : "");
        }
        source = shown.frame;
        const frame = await this.#frame(tx, shown.frame, binding.id);
        if (!frame) return await this.#finish(tx, binding, input, "refused", notices.quote);
        const targets = shown.part === "controls" && binding.transport === "whatsapp"
          ? frame.primary.map(id => frame.targets.find(t => t.id === id)!)
          : frame.targets;
        const label = (input.body.label as string | null)?.trim() ?? "";
        const option = input.body.option as string | null | undefined;
        let numericTarget: Target | undefined;
        if (!option && !label && (shown.part === "image" || binding.transport === "xmpp")) {
          const num = Number(input.body.number);
          if (binding.transport === "xmpp") {
            const visible = frame.targets.filter(t => !isCoveredPlay(t));
            const picked = visible[num - 1];
            numericTarget = input.body.covered === true
              ? (picked && picked.event === "play"
                ? frame.targets.find(t => isCoveredPlay(t) && t.payload.slot === picked.payload.slot)
                : undefined)
              : picked;
          } else {
            numericTarget = targets[num - 1];
          }
        }
        targetId = (option
          ? (await Promise.all(targets.map(async t => [t, await sha256(t.label)] as const))).find(([, digest]) => digest === option)?.[0]
          : label
          ? matchDeterministicTarget(label, targets)
          : numericTarget)?.id;
        if (!targetId) {
          const notice = quoted ? notices.quote : (binding.audience === "private" ? notices.unrecognized : "");
          return await this.#finish(tx, binding, input, "refused", notice);
        }
      }
      if (!source || source !== binding.frame) return await this.#finish(tx, binding, input, "stale", notices.stale);
      const frame = await this.#frame(tx, source, binding.id);
      if (!frame) return await this.#finish(tx, binding, input, "stale", notices.stale);
      const target = frame.targets.find(t => t.id === targetId);
      if (!target) return await this.#finish(tx, binding, input, "refused", notices.unknown);
      const outcome = await this.#dispatch(tx, binding, frame, target, `conversation/${input.id}`, input.id);
      await this.#finish(
        tx,
        binding,
        input,
        outcome === "applied" || outcome === "stale" ? outcome : "refused",
        outcome === "applied" ? "" : outcome === "stale" ? notices.stale : outcome,
      );
    });
    this.fault("commit");
    await this.#render(input.binding);
  }

  async #start(input: InputRow) {
    await this.db.transact(async tx => {
      if (!await this.#pending(tx, input, "received")) return;
      const binding = await this.#binding(tx, input.binding, true);
      if (binding.revoked_at !== null) return await this.#finish(tx, binding, input, "refused");
      if (binding.room) {
        const {revision, value} = await this.#view(tx, binding.player, binding.room);
        if (value.actions.includes("resign")) {
          const answer = await this.#command(tx, binding.player, binding.room, `conversation/${input.id}/resign`, revision, "resign");
          if (answer.outcome !== "accepted") throw new Error(`Resigning the previous table was refused: ${answer.reason}`);
        }
      }
      const room = input.id;
      await this.#open(tx, binding.player, room, room, "create", {
        variant: "mineiro",
        seating: "1v1",
        reserved: true,
        clock: "day",
        talk: room.replaceAll("-", "").slice(0, 16),
      });
      await this.#open(tx, binding.house, `join/${binding.id}/${room}`, room, "join", {});
      const seated = {...binding, room};
      await this.#settle(tx, seated);
      if (input.body.scenario === "wager") {
        const opened = await this.#view(tx, binding.player, room);
        for (const [actor, view, id] of [[binding.player, opened, "raise"], [binding.house, undefined, "counter"]] as const) {
          const current = view ?? await this.#view(tx, actor, room);
          const answer = await this.#command(tx, actor, room, `conversation/${input.id}/${id}`, current.revision, "raise");
          if (answer.outcome !== "accepted") throw new Error(`Wager scenario refused: ${answer.reason}`);
        }
      }
      await tx.query("UPDATE conversation.binding SET room = $1, frame = NULL WHERE id = $2", [room, binding.id]);
      await tx.query("INSERT INTO conversation.publication (binding, cause) VALUES ($1, $2) ON CONFLICT DO NOTHING", [binding.id, input.id]);
      await this.#finish(tx, binding, input, "applied");
    });
    this.fault("commit");
    await this.#render(input.binding);
  }

  async #prompt(input: InputRow) {
    if (input.outcome === "received") {
      const binding = await this.#binding(this.db, input.binding);
      if (binding.revoked_at !== null) {
        await this.db.transact(async tx => {
          if (await this.#pending(tx, input, "received")) await this.#finish(tx, binding, input, "refused");
        });
        return;
      }
      if (!input.source) {
        if (input.body.quoted) {
          const [shown] = await this.db.query<{frame: string}>(
            "SELECT frame FROM conversation.delivery WHERE binding = $1 AND part = 'image' AND provider_id = $2",
            [input.binding, input.body.quoted as string],
          );
          if (!shown) {
            await this.db.transact(async tx => {
              if (await this.#pending(tx, input, "received")) {
                await this.#finish(tx, binding, input, "refused", binding.audience === "private" ? notices.unrecognized : "");
              }
            });
            return;
          }
          input.source = shown.frame;
        } else if (binding.audience === "private" && binding.frame) {
          input.source = binding.frame;
        } else {
          await this.db.transact(async tx => {
            if (await this.#pending(tx, input, "received")) {
              await this.#finish(tx, binding, input, "refused", binding.audience === "private" ? notices.unrecognized : "");
            }
          });
          return;
        }
      }
      const sourceRow = await this.#frame(this.db, input.source, binding.id);
      if (!sourceRow || input.source !== binding.frame) {
        await this.db.transact(async tx => {
          if (await this.#pending(tx, input, "received")) await this.#finish(tx, binding, input, "stale", notices.stale);
        });
        return;
      }
      const deterministic = matchDeterministicTarget(input.body.prompt as string, sourceRow.targets);
      if (!deterministic && !this.resolver) throw new Error("Prompt received without a language resolver");
      const decision = deterministic
        ? { targets: [deterministic.id], clarification: "" }
        : await this.resolver!(input.body.prompt as string, this.#public(sourceRow));
      const moved = await this.db.transact(async tx => {
        if (!await this.#pending(tx, input, "received")) return true;
        const current = await this.#binding(tx, input.binding, true);
        if (current.revoked_at !== null) {
          await this.#finish(tx, current, input, "refused");
          return true;
        }
        if (current.frame !== input.source) {
          await this.#finish(tx, current, input, "stale", notices.stale);
          return true;
        }
        if (!decision.targets.length) {
          await this.#finish(tx, current, input, "clarified", decision.clarification);
          return true;
        }
        await tx.query(
          "UPDATE conversation.input SET outcome = 'resolved', decision = $1::jsonb, source = $2 WHERE id = $3",
          [this.db.json(decision), input.source, input.id],
        );
        return false;
      });
      if (moved) return;
      input.decision = decision;
      this.fault("resolved");
    }
    const original = (await this.#frame(this.db, input.source!, input.binding))!;
    for (const [step, id] of input.decision!.targets.entries()) {
      const cause = `${input.id}/${step}`;
      const stop = await this.db.transact(async tx => {
        if (!await this.#pending(tx, input, "resolved")) return true;
        const [done] = await tx.query(
          "SELECT 1 AS ok FROM conversation.publication WHERE binding = $1 AND cause = $2",
          [input.binding, cause],
        );
        if (done) return false;
        const binding = await this.#binding(tx, input.binding, true);
        if (binding.revoked_at !== null) {
          await this.#finish(tx, binding, input, "refused");
          return true;
        }
        if (!binding.frame) throw new Error("Plan step found its previous render still owed");
        if (step === 0 && binding.frame !== original.id) {
          await this.#finish(tx, binding, input, "stale", notices.stale);
          return true;
        }
        const frame = (await this.#frame(tx, binding.frame, binding.id))!;
        if (frame.hand !== original.hand) {
          await this.#finish(tx, binding, input, "applied", notices.hand);
          return true;
        }
        const target = frame.targets.find(t => t.id === id);
        if (!target) {
          await this.#finish(tx, binding, input, "applied", notices.gone);
          return true;
        }
        const outcome = await this.#dispatch(tx, binding, frame, target, `conversation/${cause}`, cause);
        if (outcome !== "applied") {
          await this.#finish(tx, binding, input, step ? "applied" : "refused", outcome === "stale" ? notices.stale : outcome);
          return true;
        }
        return false;
      });
      if (stop) return;
      await this.#render(input.binding);
    }
    await this.db.transact(async tx => {
      if (await this.#pending(tx, input, "resolved")) await this.#finish(tx, await this.#binding(tx, input.binding), input, "applied");
    });
  }

  async #render(id: string) {
    for (;;) {
      const ready = await this.db.transact(async tx => {
        const binding = await this.#binding(tx, id, true);
        if (binding.revoked_at !== null || !binding.room) return undefined;
        await this.#settle(tx, binding);
        const [owed] = await tx.query<{cause: string}>(
          "SELECT cause FROM conversation.publication WHERE binding = $1 AND frame IS NULL ORDER BY cause",
          [id],
        );
        const view = await this.#view(tx, binding.player, binding.room);
        if (binding.frame) {
          const existing = await this.#frame(tx, binding.frame, binding.id);
          if (existing?.revision === view.revision && !owed) return undefined;
        }
        return {room: binding.room, revision: view.revision, view: view.value, owed: owed?.cause ?? view.revision, transport: binding.transport, audience: binding.audience};
      });
      if (!ready) return;
      const capture = await this.present(ready.view);
      this.fault("render");
      const digest = await sha256(JSON.stringify({description: capture.description, targets: capture.targets, primary: capture.primary}));
      await this.db.transact(async tx => {
        const binding = await this.#binding(tx, id, true);
        if (binding.revoked_at !== null || binding.room !== ready.room) return;
        const view = await this.#view(tx, binding.player, ready.room);
        if (view.revision !== ready.revision) return;
        const frame = crypto.randomUUID();
        await tx.query(
          `INSERT INTO conversation.frame (id, binding, room, revision, hand, digest, image, description, targets, "primary")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb)`,
          [
            frame, id, ready.room, ready.revision, ready.view.hand_no, digest, capture.png, capture.description,
            this.db.json(capture.targets), this.db.json(capture.primary),
          ],
        );
        await tx.query("UPDATE conversation.binding SET frame = $1 WHERE id = $2", [frame, id]);
        await tx.query(
          `INSERT INTO conversation.publication (binding, cause, frame) VALUES ($1, $2, $3)
           ON CONFLICT (binding, cause) DO UPDATE SET frame = EXCLUDED.frame WHERE conversation.publication.frame IS NULL`,
          [id, ready.owed, frame],
        );
        await tx.query("UPDATE conversation.publication SET frame = $1 WHERE binding = $2 AND frame IS NULL", [frame, id]);
        if (ready.transport !== "browser") {
          const image = crypto.randomUUID();
          await tx.query("INSERT INTO conversation.delivery (id, binding, frame, part) VALUES ($1, $2, $3, 'image')", [image, id, frame]);
          const needsControls =
            (ready.transport === "whatsapp" && ready.audience === "shared-hand" && capture.primary.length > 0) ||
            (ready.transport === "xmpp" && capture.targets.length > 0);
          if (needsControls) {
            await tx.query(
              "INSERT INTO conversation.delivery (id, binding, frame, part, after, created_at) VALUES ($1, $2, $3, 'controls', $4, now() + interval '1 millisecond')",
              [crypto.randomUUID(), id, frame, image],
            );
          }
        }
      });
    }
  }

  #public(row: FrameRow): Frame {
    return {
      id: row.id,
      revision: Number(row.revision),
      hand: row.hand,
      description: row.description,
      targets: row.targets,
      primary: row.primary,
      image: `data:image/png;base64,${bytesToBase64(normalizeBytes(row.image))}`,
    };
  }

  async #published(bindingId: string, input: string) {
    const rows = await this.db.query<{frame: string}>(
      `SELECT DISTINCT p.frame, f.created_at FROM conversation.publication p JOIN conversation.frame f ON f.id = p.frame
       WHERE p.binding = $1 AND (p.cause = $2 OR p.cause LIKE $3) ORDER BY f.created_at`,
      [bindingId, input, `${input}/%`],
    );
    const loaded = await Promise.all(rows.map(row => this.#frame(this.db, row.frame, bindingId)));
    return loaded.filter((row): row is FrameRow => Boolean(row)).map(row => this.#public(row));
  }

  async current(id: string) {
    const binding = await this.#binding(this.db, id);
    if (!binding.frame || !binding.room) return {frame: null, trace: []};
    const trace = await this.db.query<{actor: string; event: string; payload: Record<string, unknown>; revision: number}>(
      `SELECT CASE actor WHEN $1 THEN 'a' ELSE 'b' END AS actor, request->'event'->>'kind' AS event,
         request->'event'->'payload' AS payload, revision::int AS revision FROM truco_match_command
       WHERE instance_id = $2 AND outcome = 'accepted' ORDER BY revision`,
      [binding.player, binding.room],
    );
    const frame = await this.#frame(this.db, binding.frame, binding.id);
    return {frame: frame ? this.#public(frame) : null, trace};
  }

  async deliveries(transport: Transport, conversations: string[], opts?: { includeImage?: boolean }) {
    const includeImage = opts?.includeImage ?? (transport !== "xmpp");
    const targetConversations = conversations.map(c => canonicalConversation(transport, c));
    const rows = await this.db.query<{id: string; part: string; notice: string; frame: string | null; binding: string; conversation: string; audience: Audience}>(
      `SELECT d.id, d.part, d.notice, d.frame, d.binding, b.conversation, b.audience FROM conversation.delivery d
       JOIN conversation.binding b ON b.id = d.binding
       LEFT JOIN conversation.delivery a ON a.id = d.after
       WHERE b.transport = $1 AND b.revoked_at IS NULL
         AND b.conversation IN (SELECT value FROM jsonb_array_elements_text($2::jsonb))
         AND d.state = 'pending' AND (d.after IS NULL OR a.state = 'sent')
       ORDER BY d.created_at, d.id`,
      [transport, this.db.json(targetConversations)],
    );
    return await Promise.all(rows.map(async row => {
      let frame: Frame | null = null;
      if (row.frame) {
        if (includeImage) {
          frame = this.#public((await this.#frame(this.db, row.frame, row.binding))!);
        } else {
          const meta = (await this.#frameMeta(this.db, row.frame, row.binding))!;
          frame = {id: meta.id, revision: Number(meta.revision), hand: meta.hand, description: meta.description, targets: meta.targets, primary: meta.primary, image: ""};
        }
      }
      return {
        id: row.id,
        part: row.part,
        notice: row.notice,
        conversation: row.conversation,
        audience: row.audience,
        frame,
      };
    }));
  }

  async claim(id: string) {
    const [row] = await this.db.query<{id: string}>(
      "UPDATE conversation.delivery SET state = 'sending', attempts = attempts + 1 WHERE id = $1 AND state = 'pending' RETURNING id",
      [id],
    );
    if (!row) throw new Refusal("Delivery is not pending");
  }

  async settleDelivery(id: string, result: {sent: string} | {uncertain: string}) {
    const [row] = "sent" in result
      ? await this.db.query<{id: string}>(
        "UPDATE conversation.delivery SET state = 'sent', provider_id = $1 WHERE id = $2 AND state = 'sending' RETURNING id",
        [result.sent, id],
      )
      : await this.db.query<{id: string}>(
        "UPDATE conversation.delivery SET state = 'uncertain', error = $1 WHERE id = $2 AND state = 'sending' RETURNING id",
        [result.uncertain.slice(0, 200), id],
      );
    if (!row) throw new Refusal("Delivery is not being sent");
  }

  async interrupted(transport: Transport) {
    const rows = await this.db.query<{id: string}>(
      `UPDATE conversation.delivery d SET state = 'uncertain', error = 'worker restarted during send'
       FROM conversation.binding b WHERE b.id = d.binding AND b.transport = $1 AND d.state = 'sending' RETURNING d.id`,
      [transport],
    );
    return rows.length;
  }

  async resend(id: string) {
    const [row] = await this.db.query<{id: string}>(
      `UPDATE conversation.delivery d SET state = 'pending' FROM conversation.binding b
       WHERE d.id = $1 AND b.id = d.binding AND b.revoked_at IS NULL AND d.state = 'uncertain' AND (d.frame IS NULL OR d.frame = b.frame)
       RETURNING d.id`,
      [id],
    );
    if (!row) throw new Refusal("Only an uncertain delivery of an active binding's current frame or a notice can be resent");
  }

  /** Prunes idle guest sessions and historical settled frames, sent deliveries, finished inputs, and old publications. */
  async prune(retentionMs = 24 * 60 * 60 * 1000) {
    const cutoff = new Date(Date.now() - retentionMs).toISOString();
    await this.db.transact(async tx => {
      await tx.query(
        `UPDATE conversation.binding b SET revoked_at = clock_timestamp(), frame = NULL
         WHERE b.is_guest = true AND b.revoked_at IS NULL AND b.created_at < $1::timestamptz
           AND NOT EXISTS (
             SELECT 1 FROM conversation.input i
             WHERE i.binding = b.id AND (i.received_at >= $1::timestamptz OR i.outcome IN ('received', 'resolved'))
           )
           AND NOT EXISTS (SELECT 1 FROM conversation.frame f WHERE f.id = b.frame AND f.created_at >= $1::timestamptz)`,
        [cutoff],
      );
      await tx.query(
        `UPDATE conversation.delivery d SET after = NULL
         WHERE d.state = 'sent' AND d.after IS NOT NULL AND d.created_at < $1::timestamptz`,
        [cutoff],
      );
      await tx.query(
        `DELETE FROM conversation.delivery d
         WHERE d.state = 'sent' AND d.created_at < $1::timestamptz
           AND NOT EXISTS (SELECT 1 FROM conversation.delivery child WHERE child.after = d.id)
           AND NOT EXISTS (SELECT 1 FROM conversation.binding b WHERE b.id = d.binding AND b.frame = d.frame AND b.revoked_at IS NULL)`,
        [cutoff],
      );
      await tx.query(
        `DELETE FROM conversation.input WHERE outcome NOT IN ('received', 'resolved') AND received_at < $1::timestamptz`,
        [cutoff],
      );
      await tx.query(
        `DELETE FROM conversation.publication p
         WHERE p.frame IS NOT NULL
           AND EXISTS (SELECT 1 FROM conversation.frame f WHERE f.id = p.frame AND f.created_at < $1::timestamptz)
           AND NOT EXISTS (SELECT 1 FROM conversation.binding b WHERE b.id = p.binding AND b.frame = p.frame)
           AND NOT EXISTS (
             SELECT 1 FROM conversation.input i
             WHERE i.binding = p.binding AND i.outcome IN ('received', 'resolved')
               AND (p.cause = i.id::text OR p.cause LIKE i.id::text || '/%')
           )`,
        [cutoff],
      );
      await tx.query(
        `DELETE FROM conversation.frame f
         WHERE f.created_at < $1::timestamptz
           AND NOT EXISTS (SELECT 1 FROM conversation.binding b WHERE b.frame = f.id)
           AND NOT EXISTS (SELECT 1 FROM conversation.delivery d WHERE d.frame = f.id)
           AND NOT EXISTS (SELECT 1 FROM conversation.publication p WHERE p.frame = f.id)
           AND NOT EXISTS (SELECT 1 FROM conversation.input i WHERE i.source = f.id AND i.outcome IN ('received', 'resolved'))`,
        [cutoff],
      );
      await tx.query(
        `DELETE FROM conversation.xmpp_account a
         WHERE a.is_guest = true AND a.created_at < $1::timestamptz
           AND NOT EXISTS (
             SELECT 1 FROM conversation.binding b
             WHERE b.transport = 'xmpp' AND b.revoked_at IS NULL
               AND split_part(b.conversation, '@', 1) = a.username
           )`,
        [cutoff],
      );
    });
    await this.db.vacuum?.(["conversation.frame", "conversation.delivery", "conversation.input"]);
  }

  /** Operator view: identities, member states, revisions and states, never hands, prompts or images. */
  async status() {
    return {
      bindings: await this.db.query(
        `SELECT b.id, b.transport, b.audience, b.room, b.frame, b.revoked_at, f.revision::int AS revision
         FROM conversation.binding b LEFT JOIN conversation.frame f ON f.id = b.frame ORDER BY b.id`,
      ),
      members: await this.db.query("SELECT binding, sender, admitted_at, revoked_at FROM conversation.member ORDER BY binding, sender"),
      inputs: await this.db.query("SELECT binding, kind, outcome, count(*)::int AS count FROM conversation.input GROUP BY 1, 2, 3 ORDER BY 1, 2, 3"),
      deliveries: await this.db.query("SELECT id, binding, frame, part, state, attempts, error FROM conversation.delivery WHERE state <> 'sent' ORDER BY created_at"),
    };
  }

  async createXmppAccount(rawUsername: string, password: string, opts: { isGuest?: boolean; guestSecretHash?: string } = {}) {
    const username = rawUsername.toLowerCase();
    if (!XMPP_USERNAME.test(username) || username === "nezinho") throw new Refusal("Invalid XMPP username");
    if (!password || password.length > 256) throw new Refusal("Invalid XMPP password");
    if (opts.guestSecretHash && !/^[0-9a-f]{64}$/.test(opts.guestSecretHash)) {
      throw new Refusal("Invalid guest session secret hash");
    }
    const saltBytes = crypto.getRandomValues(new Uint8Array(16));
    const salt = Array.from(saltBytes, b => b.toString(16).padStart(2, "0")).join("");
    const secretHash = await pbkdf2Sha256(password, salt);
    const [row] = await this.db.query<{username: string}>(
      `INSERT INTO conversation.xmpp_account (username, salt, secret_hash, is_guest, guest_secret_hash) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (username) DO NOTHING RETURNING username`,
      [username, salt, secretHash, Boolean(opts.isGuest), opts.guestSecretHash ?? null],
    );
    if (!row) throw new Refusal("XMPP account already exists");
  }

  async rotateXmppGuestPassword(rawUsername: string, guestSecretHash: string, password: string): Promise<boolean> {
    const username = rawUsername.toLowerCase();
    if (!XMPP_USERNAME.test(username) || !/^[0-9a-f]{64}$/.test(guestSecretHash) || !password || password.length > 256) return false;
    const saltBytes = crypto.getRandomValues(new Uint8Array(16));
    const salt = Array.from(saltBytes, b => b.toString(16).padStart(2, "0")).join("");
    const secretHash = await pbkdf2Sha256(password, salt);
    const [row] = await this.db.query<{username: string}>(
      `UPDATE conversation.xmpp_account SET salt = $3, secret_hash = $4
       WHERE username = $1 AND is_guest = true AND guest_secret_hash = $2 RETURNING username`,
      [username, guestSecretHash, salt, secretHash],
    );
    return Boolean(row);
  }

  async verifyXmppAccount(rawUsername: string, password: string): Promise<boolean> {
    const username = rawUsername.toLowerCase();
    if (!XMPP_USERNAME.test(username) || !password || password.length > 256) return false;
    const [row] = await this.db.query<{salt: string; secret_hash: string}>(
      "SELECT salt, secret_hash FROM conversation.xmpp_account WHERE username = $1",
      [username],
    );
    if (!row) {
      await pbkdf2Sha256(password, "00000000000000000000000000000000");
      return false;
    }
    const match = /^pbkdf2_sha256\$(\d+)\$([0-9a-f]{64})$/.exec(row.secret_hash);
    if (!match) return false;
    const iterations = Number(match[1]);
    if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 1_000_000) return false;
    const candidate = await pbkdf2Sha256(password, row.salt, iterations);
    return constantTimeEqualHex(candidate, row.secret_hash);
  }

  async frameImageForXmpp(frameId: string): Promise<Uint8Array<ArrayBuffer> | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(frameId)) return null;
    const [row] = await this.db.query<{image: unknown}>(
      `SELECT f.image FROM conversation.frame f
       JOIN conversation.binding b ON b.id = f.binding
       WHERE f.id = $1 AND b.transport = 'xmpp' AND b.revoked_at IS NULL`,
      [frameId],
    );
    return row ? normalizeBytes(row.image) : null;
  }

  async listAdmittedXmppRooms(bareJid: string): Promise<string[]> {
    const sender = bareJid.toLowerCase();
    const rows = await this.db.query<{conversation: string}>(
      `SELECT b.conversation FROM conversation.binding b
       JOIN conversation.member m ON m.binding = b.id
       WHERE b.transport = 'xmpp' AND b.audience = 'shared-hand' AND b.revoked_at IS NULL
         AND m.sender = $1 AND m.revoked_at IS NULL
       ORDER BY b.conversation`,
      [sender],
    );
    return rows.map(r => r.conversation);
  }

  async isAdmittedXmppMember(conversation: string, bareJid: string): Promise<boolean> {
    const conv = conversation.toLowerCase();
    const sender = bareJid.toLowerCase();
    const [row] = await this.db.query<{ok: number}>(
      `SELECT 1 AS ok FROM conversation.binding b
       JOIN conversation.member m ON m.binding = b.id
       WHERE b.transport = 'xmpp' AND b.conversation = $1 AND b.revoked_at IS NULL
         AND m.sender = $2 AND m.revoked_at IS NULL
       LIMIT 1`,
      [conv, sender],
    );
    return Boolean(row);
  }

  async recentXmppDeliveries(rawConversation: string, limit = 25) {
    const conversation = rawConversation.toLowerCase();
    const rows = await this.db.query<{id: string; part: string; notice: string; frame: string | null; binding: string; provider_id: string | null; created_at: string | Date}>(
      `SELECT d.id, d.part, d.notice, d.frame, d.binding, d.provider_id, d.created_at FROM conversation.delivery d
       JOIN conversation.binding b ON b.id = d.binding
       WHERE b.transport = 'xmpp' AND b.conversation = $1 AND b.revoked_at IS NULL AND d.state = 'sent'
       ORDER BY d.created_at DESC, (CASE d.part WHEN 'controls' THEN 2 WHEN 'image' THEN 1 ELSE 0 END) DESC, d.id DESC LIMIT $2`,
      [conversation, Math.max(1, Math.min(100, limit))],
    );
    const ordered = [...rows].reverse();
    return await Promise.all(ordered.map(async row => {
      const frame = row.frame ? await this.#frameMeta(this.db, row.frame, row.binding) : undefined;
      return {
        id: row.id,
        part: row.part,
        notice: row.notice,
        provider_id: row.provider_id ?? `xm-${row.id}`,
        created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        frame: frame ? {id: frame.id, revision: Number(frame.revision), hand: frame.hand, description: frame.description, targets: frame.targets, primary: frame.primary, image: ""} : null,
      };
    }));
  }
}
