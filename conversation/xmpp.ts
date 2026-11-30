import { Refusal, type Audience, type DurableRuntime } from "./durable.ts";
import { isCoveredPlay } from "./game.ts";
import type { Frame } from "./render.ts";
import { child, childrenNamed, el, localName, node, parseXml, textOf, type XmlElement, type XmlNode } from "./xmpp-xml.ts";

export type XmppInput =
  | {kind: "start"; scenario: "play" | "wager"}
  | {kind: "choice"; quoted?: string; number?: number; covered?: boolean; label?: string}
  | {kind: "prompt"; quoted?: string; prompt: string};

const COVERED_CHOICE = /^0\s*([1-9])$/;
const CHOICE_NUMBER = /^([1-9]|1[0-2])$/;
const START_COMMAND = /^\/truco(?:\s+(play|wager|aposta))?$/i;

/** Maps a text XMPP message (and optional XEP-0461 reply ID) into a runtime input. */
export function parseXmppInput(rawBody: string, quotedId: string | undefined, language: boolean, direct = false): XmppInput | null {
  let trimmed = rawBody.trim();
  if (!trimmed) return null;
  // Strip XEP-0461 quoted fallback lines (`> ...`) if a reply ID was supplied.
  if (quotedId) {
    const lines = trimmed.split("\n");
    while (lines.length && lines[0].startsWith(">")) lines.shift();
    trimmed = lines.join("\n").trim();
    if (!trimmed) return null;
  }
  const startMatch = START_COMMAND.exec(trimmed);
  if (startMatch) {
    const arg = startMatch[1]?.toLowerCase();
    return {kind: "start", scenario: arg === "play" ? "play" : "wager"};
  }
  const coveredMatch = COVERED_CHOICE.exec(trimmed);
  if (coveredMatch) {
    return {kind: "choice", number: Number(coveredMatch[1]), covered: true, ...(quotedId ? {quoted: quotedId} : {})};
  }
  if (CHOICE_NUMBER.test(trimmed)) {
    return {kind: "choice", number: Number(trimmed), ...(quotedId ? {quoted: quotedId} : {})};
  }
  if ((quotedId || direct) && language && trimmed.length <= 2000) {
    return {kind: "prompt", ...(quotedId ? {quoted: quotedId} : {}), prompt: trimmed};
  }
  if (trimmed.length <= 64) {
    return {kind: "choice", label: trimmed, ...(quotedId ? {quoted: quotedId} : {})};
  }
  return null;
}

export function formatXmppCaption(frame: Pick<Frame, "targets">, sharedHand: boolean): string {
  const visible = frame.targets.filter(t => !isCoveredPlay(t));
  const hasCovered = frame.targets.some(isCoveredPlay);
  const lines = visible.map((target, index) => `${index + 1}. ${target.label}`);
  if (hasCovered) lines.push("(0 + nº encobre, ex: 01)");
  const header = sharedHand
    ? "Truco ao vivo · o grupo joga junto contra Nezinho.\nMande o número da jogada:"
    : "Truco · sua mesa contra Nezinho\nMande o número da jogada:";
  return [header, ...lines].join("\n");
}

const MAX_STANZA_BYTES = 16_384;
const MAX_UNAUTH_SOCKETS = 64;
const MAX_UNAUTH_PER_CLIENT = 16;
const MAX_UNAUTH_QUEUE = 8;
const MAX_INBOUND_QUEUE = 32;
const UNAUTH_TIMEOUT_MS = 15_000;
const MAX_AUTH_FAILURES = 3;
const RESERVED_MUC_NICKS = new Set(["nezinho"]);
const textEncoder = new TextEncoder();

async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", textEncoder.encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

type Session = {
  id: string;
  socket: WebSocket;
  clientKey: string;
  authenticated: boolean;
  needsRestart: boolean;
  authFailures: number;
  authTimer?: ReturnType<typeof setTimeout>;
  username?: string;
  bareJid?: string;
  fullJid?: string;
  publicOrigin: string;
  basePath: string;
  online: boolean;
  closed: boolean;
  queued: number;
  rooms: Map<string, string>; // roomBareJid -> nick
  inbound: Promise<unknown>;
};

export type XmppHubOptions = {
  runtime: DurableRuntime;
  domain?: string;
  language?: boolean;
};

/** Scoped RFC 7395 XMPP-over-WebSocket server speaking SASL PLAIN, bind, roster,
 * disco, ping, non-anonymous MUC (XEP-0045), OOB images (XEP-0066), replies
 * (XEP-0461), and MAM replay (XEP-0313) over DurableRuntime. */
export class XmppHub {
  readonly domain: string;
  readonly mucDomain: string;
  readonly botBareJid: string;
  readonly botFullJid: string;
  readonly #runtime: DurableRuntime;
  readonly #language: boolean;
  readonly #sessions = new Set<Session>();
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor({ runtime, domain = "truco.local", language = false }: XmppHubOptions) {
    this.#runtime = runtime;
    this.#language = language;
    this.domain = domain;
    this.mucDomain = `conference.${domain}`;
    this.botBareJid = `nezinho@${domain}`;
    this.botFullJid = `${this.botBareJid}/bot`;
  }

  attach(socket: WebSocket, publicOrigin: string, basePath = "/conversation", clientKey = "local") {
    let unauthenticated = 0;
    let clientUnauthenticated = 0;
    for (const s of this.#sessions) {
      if (!s.authenticated) {
        unauthenticated++;
        if (s.clientKey === clientKey) clientUnauthenticated++;
      }
    }
    const cleanBase = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
    const session: Session = {
      id: crypto.randomUUID(),
      socket,
      clientKey,
      authenticated: false,
      needsRestart: false,
      authFailures: 0,
      publicOrigin: publicOrigin.replace(/\/$/, ""),
      basePath: cleanBase,
      online: false,
      closed: false,
      queued: 0,
      rooms: new Map(),
      inbound: Promise.resolve(),
    };
    if (unauthenticated >= MAX_UNAUTH_SOCKETS || clientUnauthenticated >= MAX_UNAUTH_PER_CLIENT) {
      this.#closeStream(session, "resource-constraint");
      return;
    }
    session.authTimer = setTimeout(() => {
      if (!session.authenticated) this.#closeStream(session, "connection-timeout");
    }, UNAUTH_TIMEOUT_MS);
    this.#sessions.add(session);
    socket.addEventListener("message", event => {
      if (typeof event.data !== "string") return;
      if (session.closed || !this.#sessions.has(session)) return;
      const maxQueue = session.authenticated ? MAX_INBOUND_QUEUE : MAX_UNAUTH_QUEUE;
      if (session.queued >= maxQueue) {
        this.#closeStream(session, "policy-violation");
        return;
      }
      const data = event.data;
      session.queued++;
      session.inbound = session.inbound
        .then(async () => {
          session.queued = Math.max(0, session.queued - 1);
          if (session.closed || !this.#sessions.has(session)) return;
          await this.#onData(session, data);
        })
        .catch(err => {
          console.error("xmpp message error:", err);
          this.#closeStream(session, "internal-server-error");
        });
    });
    socket.addEventListener("close", () => this.#cleanup(session));
    socket.addEventListener("error", () => this.#cleanup(session));
  }

  #send(session: Session, stanza: string): boolean {
    if (session.socket.readyState !== WebSocket.OPEN) return false;
    try {
      session.socket.send(stanza);
      return true;
    } catch {
      this.#cleanup(session);
      return false;
    }
  }

  #closeStream(session: Session, condition?: string) {
    if (session.closed) return;
    if (condition && session.socket.readyState === WebSocket.OPEN) {
      this.#send(session, el("stream:error", {"xmlns:stream": "http://etherx.jabber.org/streams"}, node(condition, {xmlns: "urn:ietf:params:xml:ns:xmpp-streams"})));
    }
    this.#send(session, el("close", {xmlns: "urn:ietf:params:xml:ns:xmpp-framing"}));
    session.closed = true;
    try {
      session.socket.close();
    } catch { /* ignore already-closed socket */ }
    this.#cleanup(session);
  }

  #cleanup(session: Session) {
    session.closed = true;
    if (session.authTimer !== undefined) {
      clearTimeout(session.authTimer);
      session.authTimer = undefined;
    }
    if (!this.#sessions.delete(session)) return;
    for (const [room, nick] of session.rooms) {
      const occupants = this.#roomOccupants(room);
      for (const other of occupants) {
        this.#send(
          other.session,
          el(
            "presence",
            {xmlns: "jabber:client", type: "unavailable", from: `${room}/${nick}`, to: other.session.fullJid},
            node("x", {xmlns: "http://jabber.org/protocol/muc#user"}, node("item", {affiliation: "member", role: "none", jid: session.fullJid})),
          ),
        );
      }
    }
    session.rooms.clear();
  }

  #mucRoomBare(jid?: string): string | null {
    if (!jid) return null;
    const bare = jid.split("/")[0].toLowerCase();
    return bare.endsWith(`@${this.mucDomain}`) && bare.indexOf("@") > 0 ? bare : null;
  }

  #sendStanzaError(session: Session, kind: "iq" | "presence" | "message", from: string | undefined, id: string | undefined, type: "auth" | "cancel" | "modify", condition: string) {
    this.#send(
      session,
      el(
        kind,
        {xmlns: "jabber:client", type: "error", ...(from ? {from} : {}), ...(session.fullJid ? {to: session.fullJid} : {}), ...(id ? {id} : {})},
        node("error", {type}, node(condition, {xmlns: "urn:ietf:params:xml:ns:xmpp-stanzas"})),
      ),
    );
  }

  async #admittedRoomOccupants(room: string): Promise<{session: Session; nick: string}[]> {
    const admitted: {session: Session; nick: string}[] = [];
    for (const occ of this.#roomOccupants(room)) {
      if (occ.session.bareJid && await this.#runtime.isAdmittedXmppMember(room, occ.session.bareJid)) {
        admitted.push(occ);
      } else {
        occ.session.rooms.delete(room);
        this.#send(
          occ.session,
          el(
            "presence",
            {xmlns: "jabber:client", type: "unavailable", from: `${room}/${occ.nick}`, to: occ.session.fullJid},
            node(
              "x",
              {xmlns: "http://jabber.org/protocol/muc#user"},
              node("item", {affiliation: "none", role: "none", jid: occ.session.fullJid}),
              node("status", {code: "110"}),
              node("status", {code: "307"}),
            ),
          ),
        );
      }
    }
    return admitted;
  }

  #roomOccupants(room: string) {
    const list: {session: Session; nick: string}[] = [];
    for (const s of this.#sessions) {
      const nick = s.rooms.get(room);
      if (nick && s.fullJid) list.push({session: s, nick});
    }
    return list;
  }

  #sessionsForBare(bareJid: string): Session[] {
    const out: Session[] = [];
    for (const s of this.#sessions) {
      if (s.bareJid === bareJid && s.online && s.fullJid) out.push(s);
    }
    return out;
  }

  async #onData(session: Session, raw: string) {
    if (textEncoder.encode(raw).byteLength > MAX_STANZA_BYTES) {
      this.#closeStream(session, "policy-violation");
      return;
    }
    const stanza = parseXml(raw);
    if (!stanza) {
      this.#closeStream(session, "not-well-formed");
      return;
    }
    const tag = localName(stanza.name);
    const ns = stanza.uri;
    if (tag === "open") {
      if (ns !== "urn:ietf:params:xml:ns:xmpp-framing") {
        this.#closeStream(session, "invalid-namespace");
        return;
      }
      session.needsRestart = false;
      this.#send(
        session,
        el("open", {
          xmlns: "urn:ietf:params:xml:ns:xmpp-framing",
          from: this.domain,
          id: session.id,
          version: "1.0",
          "xml:lang": "pt-BR",
        }),
      );
      if (!session.authenticated) {
        this.#send(
          session,
          el(
            "stream:features",
            {"xmlns:stream": "http://etherx.jabber.org/streams"},
            node("mechanisms", {xmlns: "urn:ietf:params:xml:ns:xmpp-sasl"}, node("mechanism", {}, "PLAIN")),
          ),
        );
      } else {
        this.#send(
          session,
          el(
            "stream:features",
            {"xmlns:stream": "http://etherx.jabber.org/streams"},
            node("bind", {xmlns: "urn:ietf:params:xml:ns:xmpp-bind"}),
            node("session", {xmlns: "urn:ietf:params:xml:ns:xmpp-session"}, node("optional")),
          ),
        );
      }
      return;
    }
    if (tag === "close") {
      if (ns !== "urn:ietf:params:xml:ns:xmpp-framing") {
        this.#closeStream(session, "invalid-namespace");
        return;
      }
      this.#closeStream(session);
      return;
    }
    if (tag === "auth") {
      if (ns !== "urn:ietf:params:xml:ns:xmpp-sasl") {
        this.#closeStream(session, "invalid-namespace");
        return;
      }
      if (session.authenticated) {
        this.#closeStream(session, "policy-violation");
        return;
      }
      await this.#handleAuth(session, stanza);
      return;
    }
    if (!session.authenticated || session.needsRestart) {
      this.#closeStream(session, "not-authorized");
      return;
    }
    if (ns && ns !== "jabber:client") {
      this.#closeStream(session, "invalid-namespace");
      return;
    }
    if (tag === "iq") {
      await this.#handleIq(session, stanza);
      return;
    }
    if (!session.fullJid) {
      this.#closeStream(session, "not-authorized");
      return;
    }
    if (tag === "presence") {
      await this.#handlePresence(session, stanza);
      return;
    }
    if (tag === "message") {
      await this.#handleMessage(session, stanza);
      return;
    }
    this.#closeStream(session, "unsupported-stanza-type");
  }

  async #handleAuth(session: Session, stanza: XmlElement) {
    const failAuth = (condition: string) => {
      session.authFailures++;
      this.#send(session, el("failure", {xmlns: "urn:ietf:params:xml:ns:xmpp-sasl"}, node(condition)));
      if (session.authFailures >= MAX_AUTH_FAILURES) {
        this.#closeStream(session, "not-authorized");
      }
    };
    if (stanza.attrs.mechanism !== "PLAIN") {
      failAuth("invalid-mechanism");
      return;
    }
    let decoded = "";
    try {
      const bin = atob(textOf(stanza).trim());
      decoded = new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
    } catch {
      failAuth("malformed-request");
      return;
    }
    const parts = decoded.split("\0");
    if (parts.length < 3) {
      failAuth("malformed-request");
      return;
    }
    const authzid = parts[0].trim().toLowerCase();
    const authcid = parts[1].split("@")[0].toLowerCase();
    const password = parts.slice(2).join("\0");
    if (authzid && authzid !== authcid && authzid !== `${authcid}@${this.domain}`) {
      failAuth("invalid-authzid");
      return;
    }
    const ok = await this.#runtime.verifyXmppAccount(authcid, password);
    if (session.closed || !this.#sessions.has(session)) return;
    if (!ok) {
      failAuth("not-authorized");
      return;
    }
    if (session.authTimer !== undefined) {
      clearTimeout(session.authTimer);
      session.authTimer = undefined;
    }
    session.authenticated = true;
    session.needsRestart = true;
    session.username = authcid;
    session.bareJid = `${authcid}@${this.domain}`;
    this.#send(session, el("success", {xmlns: "urn:ietf:params:xml:ns:xmpp-sasl"}));
  }

  async #handleIq(session: Session, stanza: XmlElement) {
    const id = stanza.attrs.id ?? "";
    const type = stanza.attrs.type ?? "";
    const to = stanza.attrs.to;
    if (type !== "get" && type !== "set") return;

    const bind = child(stanza, "bind", "urn:ietf:params:xml:ns:xmpp-bind");
    if (bind && type === "set") {
      const requested = textOf(child(bind, "resource")).trim().replace(/[^a-zA-Z0-9._-]/g, "");
      const resource = requested || `converse-${crypto.randomUUID().slice(0, 8)}`;
      session.fullJid = `${session.bareJid}/${resource}`;
      this.#send(
        session,
        el(
          "iq",
          {xmlns: "jabber:client", type: "result", id},
          node("bind", {xmlns: "urn:ietf:params:xml:ns:xmpp-bind"}, node("jid", {}, session.fullJid)),
        ),
      );
      return;
    }
    if (!session.fullJid) {
      this.#closeStream(session, "not-authorized");
      return;
    }

    const from = to ?? this.domain;
    if (child(stanza, "session", "urn:ietf:params:xml:ns:xmpp-session") || child(stanza, "ping", "urn:xmpp:ping")) {
      this.#send(session, el("iq", {xmlns: "jabber:client", type: "result", from, to: session.fullJid, id}));
      return;
    }

    const roster = child(stanza, "query", "jabber:iq:roster");
    if (roster && type === "get") {
      this.#send(
        session,
        el(
          "iq",
          {xmlns: "jabber:client", type: "result", to: session.fullJid, id},
          node(
            "query",
            {xmlns: "jabber:iq:roster"},
            node("item", {jid: this.botBareJid, name: "Nezinho", subscription: "both"}),
          ),
        ),
      );
      return;
    }

    const discoInfo = child(stanza, "query", "http://jabber.org/protocol/disco#info");
    if (discoInfo && type === "get") {
      if (to === this.mucDomain) {
        this.#send(
          session,
          el(
            "iq",
            {xmlns: "jabber:client", type: "result", from, to: session.fullJid, id},
            node(
              "query",
              {xmlns: "http://jabber.org/protocol/disco#info"},
              node("identity", {category: "conference", type: "text", name: "Mesas de Truco"}),
              node("feature", {var: "http://jabber.org/protocol/muc"}),
              node("feature", {var: "http://jabber.org/protocol/disco#info"}),
              node("feature", {var: "http://jabber.org/protocol/disco#items"}),
            ),
          ),
        );
        return;
      }
      const mucRoom = this.#mucRoomBare(to);
      if (mucRoom) {
        if (!await this.#runtime.isAdmittedXmppMember(mucRoom, session.bareJid!)) {
          this.#sendStanzaError(session, "iq", mucRoom, id, "auth", "forbidden");
          return;
        }
        if (discoInfo.attrs.node === "x-roomuser-item") {
          this.#send(
            session,
            el(
              "iq",
              {xmlns: "jabber:client", type: "result", from: mucRoom, to: session.fullJid, id},
              node(
                "query",
                {xmlns: "http://jabber.org/protocol/disco#info", node: "x-roomuser-item"},
                node("identity", {category: "conference", type: "text", name: session.username}),
              ),
            ),
          );
          return;
        }
        const roomName = mucRoom.split("@")[0];
        this.#send(
          session,
          el(
            "iq",
            {xmlns: "jabber:client", type: "result", from: mucRoom, to: session.fullJid, id},
            node(
              "query",
              {xmlns: "http://jabber.org/protocol/disco#info"},
              node("identity", {category: "conference", type: "text", name: roomName}),
              node("feature", {var: "http://jabber.org/protocol/muc"}),
              node("feature", {var: "muc_nonanonymous"}),
              node("feature", {var: "muc_persistent"}),
              node("feature", {var: "muc_membersonly"}),
              node("feature", {var: "urn:xmpp:mam:2"}),
              node("feature", {var: "jabber:x:oob"}),
              node("feature", {var: "urn:xmpp:reply:0"}),
            ),
          ),
        );
        return;
      }
      if (to === session.bareJid) {
        this.#send(
          session,
          el(
            "iq",
            {xmlns: "jabber:client", type: "result", from, to: session.fullJid, id},
            node(
              "query",
              {xmlns: "http://jabber.org/protocol/disco#info"},
              node("identity", {category: "account", type: "registered", name: session.username}),
              node("feature", {var: "http://jabber.org/protocol/disco#info"}),
              node("feature", {var: "http://jabber.org/protocol/disco#items"}),
              node("feature", {var: "urn:xmpp:mam:2"}),
            ),
          ),
        );
        return;
      }
      this.#send(
        session,
        el(
          "iq",
          {xmlns: "jabber:client", type: "result", from, to: session.fullJid, id},
          node(
            "query",
            {xmlns: "http://jabber.org/protocol/disco#info"},
            node("identity", {category: "server", type: "im", name: "Truco"}),
            node("feature", {var: "http://jabber.org/protocol/disco#info"}),
            node("feature", {var: "http://jabber.org/protocol/disco#items"}),
            node("feature", {var: "urn:xmpp:ping"}),
            node("feature", {var: "urn:xmpp:mam:2"}),
            node("feature", {var: "jabber:x:oob"}),
            node("feature", {var: "urn:xmpp:reply:0"}),
          ),
        ),
      );
      return;
    }

    const discoItems = child(stanza, "query", "http://jabber.org/protocol/disco#items");
    if (discoItems && type === "get") {
      if (!to || to === this.domain) {
        this.#send(
          session,
          el(
            "iq",
            {xmlns: "jabber:client", type: "result", from, to: session.fullJid, id},
            node(
              "query",
              {xmlns: "http://jabber.org/protocol/disco#items"},
              node("item", {jid: this.mucDomain, name: "Mesas de Truco"}),
            ),
          ),
        );
        return;
      }
      if (to === session.bareJid) {
        this.#send(
          session,
          el(
            "iq",
            {xmlns: "jabber:client", type: "result", from, to: session.fullJid, id},
            node("query", {xmlns: "http://jabber.org/protocol/disco#items"}),
          ),
        );
        return;
      }
      if (to === this.mucDomain) {
        const rooms = await this.#runtime.listAdmittedXmppRooms(session.bareJid!);
        this.#send(
          session,
          el(
            "iq",
            {xmlns: "jabber:client", type: "result", from, to: session.fullJid, id},
            node(
              "query",
              {xmlns: "http://jabber.org/protocol/disco#items"},
              ...rooms.map(r => node("item", {jid: r, name: r.split("@")[0]})),
            ),
          ),
        );
        return;
      }
    }

    const mam = child(stanza, "query", "urn:xmpp:mam:2");
    if (mam && type === "set") {
      await this.#handleMam(session, stanza, mam, id, from);
      return;
    }

    this.#send(
      session,
      el(
        "iq",
        {xmlns: "jabber:client", type: "error", from, to: session.fullJid, id},
        node("error", {type: "cancel"}, node("feature-not-implemented", {xmlns: "urn:ietf:params:xml:ns:xmpp-stanzas"})),
      ),
    );
  }

  async #handleMam(session: Session, stanza: XmlElement, mam: XmlElement, id: string, _from: string) {
    const queryid = mam.attrs.queryid;
    const to = stanza.attrs.to;
    const mucRoom = this.#mucRoomBare(to);
    const isMuc = Boolean(mucRoom);
    if (isMuc && !await this.#runtime.isAdmittedXmppMember(mucRoom!, session.bareJid!)) {
      this.#sendStanzaError(session, "iq", mucRoom!, id, "auth", "forbidden");
      return;
    }
    const conversation = isMuc ? mucRoom! : session.bareJid!;
    const archiveJid = isMuc ? conversation : session.bareJid!;
    if (!isMuc) {
      const form = child(mam, "x", "jabber:x:data");
      const withField = form ? childrenNamed(form, "field").find(f => f.attrs.var === "with") : undefined;
      const withJid = withField ? textOf(child(withField, "value")).split("/")[0].toLowerCase() : "";
      if (withJid && withJid !== this.botBareJid) {
        this.#send(
          session,
          el(
            "iq",
            {xmlns: "jabber:client", type: "result", from: archiveJid, to: session.fullJid, id},
            node("fin", {xmlns: "urn:xmpp:mam:2", complete: "true"}, node("set", {xmlns: "http://jabber.org/protocol/rsm"})),
          ),
        );
        return;
      }
    }

    const deliveries = await this.#runtime.recentXmppDeliveries(conversation);
    for (const d of deliveries) {
      const msgFrom = isMuc ? `${conversation}/Nezinho` : this.botFullJid;
      const bodyAndOob = this.#renderDeliveryContent(session.publicOrigin, session.basePath, d.part, d.notice, d.frame, isMuc);
      if (!bodyAndOob) continue;
      this.#send(
        session,
        el(
          "message",
          {xmlns: "jabber:client", from: archiveJid, to: session.fullJid},
          node(
            "result",
            {xmlns: "urn:xmpp:mam:2", queryid, id: d.provider_id},
            node(
              "forwarded",
              {xmlns: "urn:xmpp:forward:0"},
              node("delay", {xmlns: "urn:xmpp:delay", stamp: d.created_at}),
              node(
                "message",
                {xmlns: "jabber:client", type: isMuc ? "groupchat" : "chat", from: msgFrom, to: session.fullJid, id: d.provider_id},
                ...bodyAndOob,
              ),
            ),
          ),
        ),
      );
    }
    this.#send(
      session,
      el(
        "iq",
        {xmlns: "jabber:client", type: "result", from: archiveJid, to: session.fullJid, id},
        node("fin", {xmlns: "urn:xmpp:mam:2", complete: "true"}, node("set", {xmlns: "http://jabber.org/protocol/rsm"})),
      ),
    );
  }

  async #handlePresence(session: Session, stanza: XmlElement) {
    const to = stanza.attrs.to;
    const type = stanza.attrs.type;
    const room = this.#mucRoomBare(to);
    if (room && to) {
      const slash = to.indexOf("/");
      const rawNick = (slash >= 0 ? to.slice(slash + 1) : session.username) ?? "";
      const nick = rawNick.trim();
      if (type === "unavailable") {
        const prevNick = session.rooms.get(room);
        if (!prevNick) return;
        session.rooms.delete(room);
        for (const occ of this.#roomOccupants(room)) {
          this.#send(
            occ.session,
            el(
              "presence",
              {xmlns: "jabber:client", type: "unavailable", from: `${room}/${prevNick}`, to: occ.session.fullJid},
              node("x", {xmlns: "http://jabber.org/protocol/muc#user"}, node("item", {affiliation: "member", role: "none", jid: session.fullJid})),
            ),
          );
        }
        this.#send(
          session,
          el(
            "presence",
            {xmlns: "jabber:client", type: "unavailable", from: `${room}/${prevNick}`, to: session.fullJid},
            node(
              "x",
              {xmlns: "http://jabber.org/protocol/muc#user"},
              node("item", {affiliation: "member", role: "none", jid: session.fullJid}),
              node("status", {code: "110"}),
            ),
          ),
        );
        return;
      }

      if (!await this.#runtime.isAdmittedXmppMember(room, session.bareJid!)) {
        this.#sendStanzaError(session, "presence", to, stanza.attrs.id, "auth", "forbidden");
        return;
      }
      if (!nick || nick !== rawNick || /[\x00-\x1f\x7f]/.test(nick)) {
        this.#sendStanzaError(session, "presence", to, stanza.attrs.id, "modify", "jid-malformed");
        return;
      }
      const lowerNick = nick.toLowerCase();
      if (
        RESERVED_MUC_NICKS.has(lowerNick) ||
        this.#roomOccupants(room).some(
          occ => occ.session !== session && occ.session.bareJid !== session.bareJid && occ.nick.toLowerCase() === lowerNick,
        )
      ) {
        this.#sendStanzaError(session, "presence", `${room}/${nick}`, stanza.attrs.id, "cancel", "conflict");
        return;
      }

      session.rooms.set(room, nick);
      // Announce bot occupant first.
      this.#send(
        session,
        el(
          "presence",
          {xmlns: "jabber:client", from: `${room}/Nezinho`, to: session.fullJid},
          node("x", {xmlns: "http://jabber.org/protocol/muc#user"}, node("item", {affiliation: "owner", role: "moderator", jid: this.botFullJid})),
        ),
      );
      const occupants = this.#roomOccupants(room);
      // Announce other existing occupants to the joiner, and joiner to existing occupants.
      for (const occ of occupants) {
        if (occ.session !== session) {
          this.#send(
            session,
            el(
              "presence",
              {xmlns: "jabber:client", from: `${room}/${occ.nick}`, to: session.fullJid},
              node("x", {xmlns: "http://jabber.org/protocol/muc#user"}, node("item", {affiliation: "member", role: "participant", jid: occ.session.fullJid})),
            ),
          );
          this.#send(
            occ.session,
            el(
              "presence",
              {xmlns: "jabber:client", from: `${room}/${nick}`, to: occ.session.fullJid},
              node("x", {xmlns: "http://jabber.org/protocol/muc#user"}, node("item", {affiliation: "member", role: "participant", jid: session.fullJid})),
            ),
          );
        }
      }
      // Echo self-presence with status 110 + 100 (non-anonymous room).
      this.#send(
        session,
        el(
          "presence",
          {xmlns: "jabber:client", from: `${room}/${nick}`, to: session.fullJid},
          node(
            "x",
            {xmlns: "http://jabber.org/protocol/muc#user"},
            node("item", {affiliation: "member", role: "participant", jid: session.fullJid}),
            node("status", {code: "110"}),
            node("status", {code: "100"}),
          ),
        ),
      );
      this.#send(
        session,
        el("message", {xmlns: "jabber:client", type: "groupchat", from: room, to: session.fullJid}, node("subject", {}, "Truco · mande /truco ou o número da jogada")),
      );
      await this.#enqueueDrain(room);
      return;
    }

    session.online = type !== "unavailable";
    if (session.online) {
      this.#send(
        session,
        el(
          "presence",
          {xmlns: "jabber:client", from: this.botFullJid, to: session.fullJid},
          node("show", {}, "chat"),
          node("status", {}, "Pronto para jogar truco"),
        ),
      );
      if (session.bareJid) await this.#enqueueDrain(session.bareJid);
    }
  }

  async #handleMessage(session: Session, stanza: XmlElement) {
    const bodyText = textOf(child(stanza, "body"));
    if (!bodyText.trim()) return;
    const rawId = stanza.attrs.id;
    const to = (stanza.attrs.to ?? this.botBareJid).split("/")[0].toLowerCase();
    if (rawId && rawId.length > 96) {
      this.#sendStanzaError(session, "message", to, rawId.slice(0, 64), "modify", "not-acceptable");
      return;
    }
    const msgId = rawId || crypto.randomUUID();
    const replyEl = child(stanza, "reply", "urn:xmpp:reply:0");
    const quotedId = replyEl?.attrs.id || undefined;
    const isMuc = stanza.attrs.type === "groupchat" || Boolean(this.#mucRoomBare(to));

    if (isMuc) {
      const nick = session.rooms.get(to);
      if (!nick || !await this.#runtime.isAdmittedXmppMember(to, session.bareJid!)) {
        session.rooms.delete(to);
        this.#sendStanzaError(session, "message", to, msgId, "auth", "forbidden");
        return;
      }
      const admitted = await this.#admittedRoomOccupants(to);
      for (const occ of admitted) {
        this.#send(
          occ.session,
          el(
            "message",
            {xmlns: "jabber:client", type: "groupchat", from: `${to}/${nick}`, to: occ.session.fullJid, id: msgId},
            node("body", {}, bodyText),
            replyEl ? node("reply", {xmlns: "urn:xmpp:reply:0", to: replyEl.attrs.to, id: replyEl.attrs.id}) : undefined,
          ),
        );
      }
      const parsed = parseXmppInput(bodyText, quotedId, this.#language);
      if (!parsed) return;
      const dbMessageId = `${(await sha256Hex(session.bareJid!)).slice(0, 16)}:${msgId}`;
      try {
        await this.#runtime.receive({transport: "xmpp", conversation: to, message: dbMessageId, sender: session.bareJid!, ...parsed});
      } catch (err) {
        if (err instanceof Refusal) return;
        throw err;
      }
      await this.#enqueueDrain(to);
      return;
    }

    if (to !== this.botBareJid) return;
    const parsed = parseXmppInput(bodyText, quotedId, this.#language, true);
    if (!parsed) return;
    try {
      await this.#runtime.receive({transport: "xmpp", conversation: session.bareJid!, message: msgId, sender: session.bareJid!, ...parsed});
    } catch (err) {
      if (err instanceof Refusal) return;
      throw err;
    }
    await this.#enqueueDrain(session.bareJid!);
  }

  #renderDeliveryContent(
    publicOrigin: string,
    basePath: string,
    part: string,
    notice: string,
    frame: Pick<Frame, "id" | "targets"> | null,
    sharedHand: boolean,
  ): XmlNode[] | null {
    if (part === "notice" && notice) {
      return [node("body", {}, notice)];
    }
    if (part === "image" && frame) {
      const imageUrl = `${publicOrigin}${basePath}/frames/${frame.id}.png`;
      return [
        node("body", {}, imageUrl),
        node("x", {xmlns: "jabber:x:oob"}, node("url", {}, imageUrl)),
      ];
    }
    if (part === "controls" && frame) {
      return [node("body", {}, formatXmppCaption(frame, sharedHand))];
    }
    return null;
  }

  #enqueueDrain(conversation: string) {
    const next = (this.#queues.get(conversation) ?? Promise.resolve()).then(() => this.#drain(conversation));
    const tail = next.catch(() => {}).finally(() => {
      if (this.#queues.get(conversation) === tail) this.#queues.delete(conversation);
    });
    this.#queues.set(conversation, tail);
    return next;
  }

  async #drain(conversation: string) {
    const isMuc = Boolean(this.#mucRoomBare(conversation));
    for (;;) {
      const pending = await this.#runtime.deliveries("xmpp", [conversation], {includeImage: false});
      if (!pending.length) return;
      const recipients = (isMuc
        ? (await this.#admittedRoomOccupants(conversation)).map(o => o.session)
        : this.#sessionsForBare(conversation))
        .filter(s => s.socket.readyState === WebSocket.OPEN);
      if (!recipients.length) return;
      for (const delivery of pending) {
        const providerId = `xm-${delivery.id}`;
        await this.#runtime.claim(delivery.id);
        let settled = false;
        let sentCount = 0;
        let hasContent = false;
        try {
          for (const target of recipients) {
            const content = this.#renderDeliveryContent(target.publicOrigin, target.basePath, delivery.part, delivery.notice, delivery.frame, isMuc);
            if (!content) continue;
            hasContent = true;
            const stanza = el(
              "message",
              {
                xmlns: "jabber:client",
                type: isMuc ? "groupchat" : "chat",
                from: isMuc ? `${conversation}/Nezinho` : this.botFullJid,
                to: target.fullJid,
                id: providerId,
              },
              ...content,
            );
            if (this.#send(target, stanza)) sentCount++;
          }
          if (hasContent && sentCount === 0) {
            await this.#runtime.settleDelivery(delivery.id, {uncertain: "no open XMPP socket accepted delivery"});
            settled = true;
            return;
          }
          await this.#runtime.settleDelivery(delivery.id, {sent: providerId});
          settled = true;
        } catch (err) {
          if (!settled) {
            await this.#runtime.settleDelivery(delivery.id, {uncertain: err instanceof Error ? err.message : String(err)});
          }
          throw err;
        }
      }
    }
  }
}
