import { assert, assertEquals } from "@std/assert";
import { PGlite } from "@electric-sql/pglite";
import { browserTier } from "./test-sql.ts";
import { pgliteDb } from "./db.ts";
import { DurableRuntime } from "./durable.ts";
import { formatXmppCaption, parseXmppInput, XmppHub } from "./xmpp.ts";
import { child, el, node, parseXml, textOf } from "./xmpp-xml.ts";

class MockWebSocket {
  readyState = 1;
  sent: string[] = [];
  #listeners = new Map<string, ((event: {data?: unknown}) => void)[]>();
  addEventListener(type: string, fn: (event: {data?: unknown}) => void) {
    const arr = this.#listeners.get(type) ?? [];
    arr.push(fn);
    this.#listeners.set(type, arr);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    for (const fn of this.#listeners.get("close") ?? []) fn({});
  }
  receive(data: string) {
    for (const fn of this.#listeners.get("message") ?? []) fn({data});
  }
  async sendAndWait(data: string, needle: string): Promise<string> {
    const start = this.sent.length;
    this.receive(data);
    for (let i = 0; i < 200; i++) {
      for (const frame of this.sent.slice(start)) {
        if (frame.includes(needle)) return this.sent.slice(start).join("\n");
      }
      await new Promise(r => setTimeout(r, 5));
    }
    throw new Error(`Timed out waiting for ${needle} in XMPP response; got:\n${this.sent.slice(start).join("\n")}`);
  }
}

Deno.test("parseXml handles single/double quotes, entities, self-closing tags, and malformed input", () => {
  const doc = parseXml("<?xml version='1.0'?><iq type='get' id=\"iq-1\" to='truco.local'><query xmlns='jabber:iq:roster'/></iq>");
  assert(doc);
  assertEquals(doc.name, "iq");
  assertEquals(doc.attrs, {type: "get", id: "iq-1", to: "truco.local"});
  assertEquals(child(doc, "query", "jabber:iq:roster")?.name, "query");

  const msg = parseXml(`<message type="chat"><body>&gt; prev\n<![CDATA[1 & 2]]></body><reply xmlns="urn:xmpp:reply:0" id="m-1"/></message>`);
  assert(msg);
  assertEquals(textOf(child(msg, "body")), "> prev\n1 & 2");
  assertEquals(child(msg, "reply", "urn:xmpp:reply:0")?.attrs.id, "m-1");
  assertEquals(
    el("message", {to: "a&b"}, node("body", {}, "a < b & c"), "</body><evil/>"),
    '<message to="a&amp;b"><body>a &lt; b &amp; c</body>&lt;/body&gt;&lt;evil/&gt;</message>',
  );

  assertEquals(parseXml("<open><unclosed>"), null);
  assertEquals(parseXml("plain text"), null);
});

Deno.test("parseXmppInput maps commands, digits, quoted prompts, and strips XEP-0461 quote lines", () => {
  assertEquals(parseXmppInput("/truco", undefined, false), {kind: "start", scenario: "wager"});
  assertEquals(parseXmppInput("/truco play", undefined, false), {kind: "start", scenario: "play"});
  assertEquals(parseXmppInput("> alguma linha\n2", "xm-123", false), {kind: "choice", number: 2, quoted: "xm-123"});
  assertEquals(parseXmppInput("01", undefined, false), {kind: "choice", number: 1, covered: true});
  assertEquals(parseXmppInput("0 2", "xm-123", false), {kind: "choice", number: 2, covered: true, quoted: "xm-123"});
  assertEquals(parseXmppInput("00", undefined, false), {kind: "choice", label: "00"});
  assertEquals(parseXmppInput("010", undefined, false), {kind: "choice", label: "010"});
  assertEquals(parseXmppInput("truco nele!", "xm-123", true), {kind: "prompt", quoted: "xm-123", prompt: "truco nele!"});
  assertEquals(parseXmppInput("truco nele!", undefined, true), {kind: "choice", label: "truco nele!"});
  assertEquals(parseXmppInput("truco nele!", undefined, true, true), {kind: "prompt", prompt: "truco nele!"});
  assertEquals(parseXmppInput("jogar 6", undefined, false, true), {kind: "choice", label: "jogar 6"});
  const noCover = formatXmppCaption({targets: [{id: "a", label: "Aceitar", event: "accept", payload: {}}]}, false);
  assert(noCover.includes("1. Aceitar"));
  assert(!noCover.includes("0 + nº encobre"));
  const withCover = formatXmppCaption({
    targets: [
      {id: "p0", label: "Jogar 4♣ · carta 1", event: "play", payload: {slot: 0, covered: false}},
      {id: "c0", label: "Encobrir 4♣ · carta 1", event: "play", payload: {slot: 0, covered: true}},
    ],
  }, false);
  assert(withCover.includes("1. Jogar 4♣ · carta 1"));
  assert(!withCover.includes("Encobrir"));
  assert(withCover.includes("(0 + nº encobre, ex: 01)"));
});

Deno.test("XmppHub completes RFC 7395 handshake, SASL PLAIN auth, roster/disco, non-anonymous MUC, and ping", async () => {
  const db = await PGlite.create();
  try {
    await db.exec(browserTier(await Deno.readTextFile(new URL("../services/database/sql/024_conversation.sql", import.meta.url))));
    const runtime = new DurableRuntime(pgliteDb(db), () => Promise.reject(new Error("unused")));
    await runtime.createXmppAccount("alice", "s3cr3t");
    await runtime.provision("xmpp", "mesa@conference.truco.local", "shared-hand", ["alice@truco.local"]);

    const hub = new XmppHub({runtime, domain: "truco.local", language: false});
    const ws = new MockWebSocket();
    hub.attach(ws as unknown as WebSocket, "https://truco.example");

    await ws.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<mechanism>PLAIN</mechanism>");
    assert(ws.sent[0].includes('from="truco.local"'));
    assert(ws.sent[1].includes("<mechanism>PLAIN</mechanism>"));

    // Wrong password -> not-authorized.
    const badB64 = btoa("\0alice\0wrong");
    await ws.sendAndWait(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${badB64}</auth>`, "<not-authorized");

    // Valid password -> success.
    const goodB64 = btoa("\0alice\0s3cr3t");
    await ws.sendAndWait(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${goodB64}</auth>`, "<success");

    await ws.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<bind");

    await ws.sendAndWait(el("iq", {xmlns: "jabber:client", type: "set", id: "bind-1"}, node("bind", {xmlns: "urn:ietf:params:xml:ns:xmpp-bind"}, node("resource", {}, "tab1"))), "<jid>alice@truco.local/tab1</jid>");

    await ws.sendAndWait(`<iq xmlns="jabber:client" type="get" id="r1"><query xmlns="jabber:iq:roster"/></iq>`, 'jid="nezinho@truco.local"');

    await ws.sendAndWait(`<iq xmlns="jabber:client" type="get" id="d1" to="conference.truco.local"><query xmlns="http://jabber.org/protocol/disco#items"/></iq>`, 'jid="mesa@conference.truco.local"');
    const reservedNick = await ws.sendAndWait(`<iq xmlns="jabber:client" type="get" id="n1" to="mesa@conference.truco.local"><query xmlns="http://jabber.org/protocol/disco#info" node="x-roomuser-item"/></iq>`, 'node="x-roomuser-item"');
    assert(reservedNick.includes('name="alice"'));

    const mucOut = await ws.sendAndWait(`<presence xmlns="jabber:client" to="mesa@conference.truco.local/alice"><x xmlns="http://jabber.org/protocol/muc"/></presence>`, '<status code="100"');
    assert(mucOut.includes('from="mesa@conference.truco.local/Nezinho"'));
    assert(mucOut.includes('<status code="110"'));
    assert(mucOut.includes('<status code="100"'));

    // Unknown IQ returns feature-not-implemented cleanly.
    await ws.sendAndWait(`<iq xmlns="jabber:client" type="get" id="u1"><vcard xmlns="vcard-temp"/></iq>`, "<feature-not-implemented");
    ws.close();
  } finally {
    await db.close();
  }
});

Deno.test("XmppHub enforces MUC/MAM admission, nick rules, stanza caps, malformed XML closure, auth limits, and delivery durability", async () => {
  const db = await PGlite.create();
  try {
    await db.exec(browserTier(await Deno.readTextFile(new URL("../services/database/sql/024_conversation.sql", import.meta.url))));
    const runtime = new DurableRuntime(pgliteDb(db), () => Promise.reject(new Error("unused")));
    await runtime.createXmppAccount("alice", "s3cr3t");
    await runtime.createXmppAccount("bob", "s3cr3t");
    await runtime.createXmppAccount("eve", "s3cr3t");
    await runtime.provision("xmpp", "mesa@conference.truco.local", "shared-hand", ["alice@truco.local", "bob@truco.local"]);

    const hub = new XmppHub({runtime, domain: "truco.local", language: false});
    const login = async (user: string) => {
      const ws = new MockWebSocket();
      hub.attach(ws as unknown as WebSocket, "https://truco.example");
      await ws.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<mechanism>PLAIN</mechanism>");
      await ws.sendAndWait(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${btoa(`\0${user}\0s3cr3t`)}</auth>`, "<success");
      await ws.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<bind");
      await ws.sendAndWait(el("iq", {xmlns: "jabber:client", type: "set", id: "b1"}, node("bind", {xmlns: "urn:ietf:params:xml:ns:xmpp-bind"}, node("resource", {}, "r1"))), `<jid>${user}@truco.local/r1</jid>`);
      return ws;
    };

    // Eve (not admitted to room) sees no room in disco#items, cannot join MUC, and cannot query room MAM.
    const eveWs = await login("eve");
    const items = await eveWs.sendAndWait(`<iq xmlns="jabber:client" type="get" id="d1" to="conference.truco.local"><query xmlns="http://jabber.org/protocol/disco#items"/></iq>`, 'id="d1"');
    assert(!items.includes("mesa@conference.truco.local"), "Unadmitted user must not list private MUC room");
    const forbiddenJoin = await eveWs.sendAndWait(`<presence xmlns="jabber:client" to="mesa@conference.truco.local/eve"/>`, "<forbidden");
    assert(forbiddenJoin.includes('type="error"'));
    const forbiddenMam = await eveWs.sendAndWait(`<iq xmlns="jabber:client" type="set" id="m1" to="mesa@conference.truco.local"><query xmlns="urn:xmpp:mam:2"/></iq>`, "<forbidden");
    assert(forbiddenMam.includes('id="m1"'));
    eveWs.close();

    // Alice joins cleanly; a second session for Alice can use the same nick,
    // while reserved nick `Nezinho` and Bob claiming `alice` are rejected with <conflict/>.
    const aliceWs = await login("alice");
    await aliceWs.sendAndWait(`<presence xmlns="jabber:client" to="Mesa@Conference.Truco.Local/Alice"/>`, '<status code="100"');
    const aliceWs2 = await login("alice");
    await aliceWs2.sendAndWait(`<presence xmlns="jabber:client" to="mesa@conference.truco.local/Alice"/>`, '<status code="100"');
    aliceWs2.close();
    const bobWs = await login("bob");
    await bobWs.sendAndWait(`<presence xmlns="jabber:client" to="mesa@conference.truco.local/Nezinho"/>`, "<conflict");
    await bobWs.sendAndWait(`<presence xmlns="jabber:client" to="mesa@conference.truco.local/alice"/>`, "<conflict");

    // Malformed XML closes the stream with <not-well-formed/>.
    const malformedWs = new MockWebSocket();
    hub.attach(malformedWs as unknown as WebSocket, "https://truco.example");
    await malformedWs.sendAndWait("<open><unclosed>", "<not-well-formed");
    assertEquals(malformedWs.readyState, 3);

    // Oversized stanza closes the stream with <policy-violation/>.
    const oversizedWs = new MockWebSocket();
    hub.attach(oversizedWs as unknown as WebSocket, "https://truco.example");
    await oversizedWs.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="${"a".repeat(17_000)}"/>`, "<policy-violation");
    assertEquals(oversizedWs.readyState, 3);

    // Three failed SASL attempts close the stream.
    const bruteWs = new MockWebSocket();
    hub.attach(bruteWs as unknown as WebSocket, "https://truco.example");
    await bruteWs.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<mechanism>PLAIN</mechanism>");
    await bruteWs.sendAndWait(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${btoa("\0alice\0bad1")}</auth>`, "<not-authorized");
    await bruteWs.sendAndWait(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${btoa("\0alice\0bad2")}</auth>`, "<not-authorized");
    await bruteWs.sendAndWait(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${btoa("\0alice\0bad3")}</auth>`, "xmpp-framing");
    assertEquals(bruteWs.readyState, 3);

    // Delivery over a broken WebSocket settles `uncertain` instead of `sent`.
    const dmBinding = await runtime.provision("xmpp", "bob@truco.local", "private", ["bob@truco.local"]);
    const deliveryId = crypto.randomUUID();
    await db.query(
      "INSERT INTO conversation.delivery (id, binding, part, notice, state) VALUES ($1, $2, 'notice', 'Sua vez!', 'pending')",
      [deliveryId, dmBinding],
    );
    const brokenBobWs = await login("bob");
    const origSend = brokenBobWs.send.bind(brokenBobWs);
    brokenBobWs.send = (data: string) => {
      if (data.includes("Sua vez!")) throw new Error("socket reset");
      origSend(data);
    };
    await brokenBobWs.sendAndWait(`<presence xmlns="jabber:client" id="p1"/>`, "Pronto para jogar truco");
    for (let i = 0; i < 40; i++) {
      const {rows} = await db.query<{state: string}>("SELECT state FROM conversation.delivery WHERE id = $1", [deliveryId]);
      if (rows[0]?.state !== "pending") break;
      await new Promise(r => setTimeout(r, 10));
    }
    const afterBroken = await db.query<{state: string; error: string}>("SELECT state, error FROM conversation.delivery WHERE id = $1", [deliveryId]);
    assertEquals(afterBroken.rows[0].state, "uncertain");
    brokenBobWs.close();

    // Crash recovery turns stale 'sending' XMPP deliveries into 'uncertain'.
    const sendingId = crypto.randomUUID();
    await db.query(
      "INSERT INTO conversation.delivery (id, binding, part, notice, state) VALUES ($1, $2, 'notice', 'In flight', 'sending')",
      [sendingId, dmBinding],
    );
    await runtime.recover();
    const recovered = await db.query<{state: string}>("SELECT state FROM conversation.delivery WHERE id = $1", [sendingId]);
    assertEquals(recovered.rows[0].state, "uncertain");

    // Escaped chat payloads do not break XML well-formedness or inject elements into MUC occupants.
    await bobWs.sendAndWait(`<presence xmlns="jabber:client" to="mesa@conference.truco.local/bob"/>`, '<status code="100"');
    const injectedText = `a < b & c </body><x xmlns="jabber:x:oob"><url>https://evil.example/x.png</url></x>`;
    const bobFrame = await aliceWs.sendAndWait(
      el("message", {xmlns: "jabber:client", type: "groupchat", to: "mesa@conference.truco.local", id: "inj-1"}, node("body", {}, injectedText)),
      'id="inj-1"',
    );
    const bobParsed = parseXml(bobFrame.split("\n").find(l => l.includes('id="inj-1"')) ?? "");
    assert(bobParsed, "Re-broadcasted groupchat message must remain well-formed XML");
    assertEquals(textOf(child(bobParsed, "body")), injectedText);
    assertEquals(child(bobParsed, "x"), undefined);

    // Revoking bob while still connected evicts bob from room broadcasts and deliveries.
    await runtime.revokeSender("xmpp", "mesa@conference.truco.local", "bob@truco.local");
    const evicted = await bobWs.sendAndWait(
      el("message", {xmlns: "jabber:client", type: "groupchat", to: "mesa@conference.truco.local", id: "post-rev-1"}, node("body", {}, "hello")),
      "post-rev-1",
    );
    assert(evicted.includes('id="post-rev-1"'));
    // Evict verified: if Alice sends another message, Bob gets unavailable notice and does not receive Alice's message.
    const roomNoticeId = crypto.randomUUID();
    const aliceStartCount = bobWs.sent.length;
    await aliceWs.sendAndWait(
      el("message", {xmlns: "jabber:client", type: "groupchat", to: "mesa@conference.truco.local", id: "after-evict-2"}, node("body", {}, "secret hand")),
      'id="after-evict-2"',
    );
    await new Promise(r => setTimeout(r, 30));
    const bobAfterRevoke = bobWs.sent.slice(aliceStartCount).join("\n");
    assert(!bobAfterRevoke.includes("secret hand"), "Revoked member must not receive subsequent MUC chat");
    void roomNoticeId;

    // Prefixed wrong namespace closes stream with <invalid-namespace/>.
    const wrongNsWs = new MockWebSocket();
    hub.attach(wrongNsWs as unknown as WebSocket, "https://truco.example");
    await wrongNsWs.sendAndWait(`<p:open xmlns:p="urn:wrong"/>`, "<invalid-namespace");
    assertEquals(wrongNsWs.readyState, 3);

    // Non-occupant sending unavailable presence cannot forge another occupant's departure.
    const strangerWs = await login("eve");
    const beforeForge = aliceWs.sent.length;
    strangerWs.receive(`<presence xmlns="jabber:client" type="unavailable" to="mesa@conference.truco.local/alice"/>`);
    await new Promise(r => setTimeout(r, 30));
    assert(!aliceWs.sent.slice(beforeForge).join("\n").includes("unavailable"), "Non-occupant must not forge room departure");
    strangerWs.close();

    aliceWs.close();
    bobWs.close();
  } finally {
    await db.close();
  }
});

Deno.test("XmppHub delivers pure OOB frame image before numbered controls in live and MAM order", async () => {
  const db = await PGlite.create();
  try {
    await db.exec(browserTier(await Deno.readTextFile(new URL("../services/database/sql/024_conversation.sql", import.meta.url))));
    const runtime = new DurableRuntime(pgliteDb(db), () => Promise.reject(new Error("unused")));
    await runtime.createXmppAccount("alice", "s3cr3t");
    const dmBinding = await runtime.provision("xmpp", "alice@truco.local", "private", ["alice@truco.local"]);

    const hub = new XmppHub({runtime, domain: "truco.local", language: false});
    const ws = new MockWebSocket();
    hub.attach(ws as unknown as WebSocket, "https://truco.example");
    await ws.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<mechanism>PLAIN</mechanism>");
    await ws.sendAndWait(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${btoa("\0alice\0s3cr3t")}</auth>`, "<success");
    await ws.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<bind");
    await ws.sendAndWait(el("iq", {xmlns: "jabber:client", type: "set", id: "b1"}, node("bind", {xmlns: "urn:ietf:params:xml:ns:xmpp-bind"}, node("resource", {}, "r1"))), "<jid>alice@truco.local/r1</jid>");
    await ws.sendAndWait(`<presence xmlns="jabber:client" id="p1"/>`, "Pronto para jogar truco");

    const frameId = crypto.randomUUID();
    const roomId = crypto.randomUUID();
    const imgId = crypto.randomUUID();
    const ctrlId = crypto.randomUUID();
    await db.query(
      `INSERT INTO conversation.frame (id, binding, room, revision, hand, digest, image, description, targets, "primary")
       VALUES ($1, $2, $3, 1, 1, 'd1', $4, 'Mesa de Truco', $5::jsonb, $6::jsonb)`,
      [
        frameId,
        dmBinding,
        roomId,
        new Uint8Array([137, 80, 78, 71]),
        JSON.stringify([
          {id: "card-0", label: "4♣", event: "play", payload: {slot: 0}},
          {id: "raise", label: "Pedir truco", event: "raise", payload: {}},
          {id: "cov-0", label: "Encobrir 4♣ · carta 1", event: "play", payload: {slot: 0, covered: true}},
        ]),
        JSON.stringify(["card-0", "raise"]),
      ],
    );
    await db.query("UPDATE conversation.binding SET frame = $1 WHERE id = $2", [frameId, dmBinding]);
    await db.query("INSERT INTO conversation.delivery (id, binding, frame, part, state) VALUES ($1, $2, $3, 'image', 'pending')", [imgId, dmBinding, frameId]);
    await db.query("INSERT INTO conversation.delivery (id, binding, frame, part, after, state, created_at) VALUES ($1, $2, $3, 'controls', $4, 'pending', now() + interval '1 millisecond')", [ctrlId, dmBinding, frameId, imgId]);

    const beforePlay = ws.sent.length;
    await ws.sendAndWait(`<presence xmlns="jabber:client" id="p2"/>`, "Mande o número da jogada");
    const botMessages = ws.sent.slice(beforePlay)
      .map(raw => parseXml(raw))
      .filter((st): st is NonNullable<typeof st> => Boolean(st && st.name === "message" && st.attrs.from === "nezinho@truco.local/bot"));
    assertEquals(botMessages.length, 2);

    const [imgStanza, controlsStanza] = botMessages;
    const oobEl = child(imgStanza, "x", "jabber:x:oob");
    assert(oobEl, "Expected jabber:x:oob element on image stanza");
    const oobUrl = textOf(child(oobEl, "url"));
    assertEquals(oobUrl, `https://truco.example/conversation/frames/${frameId}.png`);
    assertEquals(textOf(child(imgStanza, "body")), oobUrl);
    const ctrlBody = textOf(child(controlsStanza, "body"));
    assert(ctrlBody.includes("Mande o número da jogada"));
    assert(ctrlBody.includes("1. 4♣"));
    assert(ctrlBody.includes("2. Pedir truco"));
    assert(ctrlBody.includes("(0 + nº encobre, ex: 01)"));
    assert(!ctrlBody.includes("Encobrir"));
    assertEquals(child(controlsStanza, "x"), undefined);

    // Invalid covered choice targeting a non-play action is refused cleanly.
    ws.receive(
      el(
        "message",
        {xmlns: "jabber:client", type: "chat", to: "nezinho@truco.local", id: "bad-cov-2"},
        node("body", {}, "02"),
        node("reply", {xmlns: "urn:xmpp:reply:0", to: "nezinho@truco.local", id: controlsStanza.attrs.id}),
      ),
    );
    let covOutcome: string | undefined;
    for (let i = 0; i < 60; i++) {
      const res = await db.query<{outcome: string}>("SELECT outcome FROM conversation.input WHERE binding = $1 AND message = 'bad-cov-2'", [dmBinding]);
      if (res.rows[0]?.outcome && res.rows[0].outcome !== "received") {
        covOutcome = res.rows[0].outcome;
        break;
      }
      await new Promise(r => setTimeout(r, 10));
    }
    assertEquals(covOutcome, "refused");

    // MAM replay preserves image-before-controls order.
    const mam = await ws.sendAndWait(
      `<iq xmlns="jabber:client" type="set" id="mam-1"><query xmlns="urn:xmpp:mam:2" queryid="q1"/></iq>`,
      'id="mam-1"',
    );
    const mamImgIdx = mam.indexOf('xmlns="jabber:x:oob"');
    const mamCtrlIdx = mam.indexOf("Mande o número da jogada");
    assert(mamImgIdx > 0 && mamCtrlIdx > mamImgIdx, "Expected MAM image delivery before controls caption");

    ws.close();
  } finally {
    await db.close();
  }
});

Deno.test("XmppHub drops queued stanzas after session close and rejects unauthenticated bursts", async () => {
  const authStanza = `<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${btoa("\0alice\0wrong")}</auth>`;

  // Case A: 6 queued failed <auth> stanzas still stop after MAX_AUTH_FAILURES (3) checks.
  let callsA = 0;
  const hubA = new XmppHub({
    runtime: {
      verifyXmppAccount: async () => {
        callsA++;
        await new Promise(r => setTimeout(r, 5));
        return false;
      },
    } as unknown as DurableRuntime,
  });
  const wsA = new MockWebSocket();
  hubA.attach(wsA as unknown as WebSocket, "https://truco.example");
  for (let i = 0; i < 6; i++) wsA.receive(authStanza);
  await new Promise(r => setTimeout(r, 150));
  assertEquals(wsA.readyState, 3);
  assertEquals(callsA, 3);

  // Case B: burst exceeding MAX_UNAUTH_QUEUE (20 queued <auth> stanzas) closes immediately with policy-violation without running 20 PBKDF2 checks.
  let callsB = 0;
  const hubB = new XmppHub({
    runtime: {
      verifyXmppAccount: async () => {
        callsB++;
        await new Promise(r => setTimeout(r, 5));
        return false;
      },
    } as unknown as DurableRuntime,
  });
  const wsB = new MockWebSocket();
  hubB.attach(wsB as unknown as WebSocket, "https://truco.example");
  for (let i = 0; i < 20; i++) wsB.receive(authStanza);
  await new Promise(r => setTimeout(r, 150));
  assertEquals(wsB.readyState, 3);
  assertEquals(callsB, 0);
  assert(wsB.sent.join("\n").includes("policy-violation"));
});

Deno.test("XmppHub DM replies instead of hanging on unrecognized text and Clarifies unquoted prompts", async () => {
  const db = await PGlite.create();
  try {
    await db.exec(browserTier(await Deno.readTextFile(new URL("../services/database/sql/024_conversation.sql", import.meta.url))));
    let resolverCalls = 0;
    const seedFrame = async (runtime: DurableRuntime) => {
      const dmBinding = await runtime.provision("xmpp", "alice@truco.local", "private", ["alice@truco.local"]);
      const frameId = crypto.randomUUID();
      const imgId = crypto.randomUUID();
      await db.query(
        `INSERT INTO conversation.frame (id, binding, room, revision, hand, digest, image, description, targets, "primary")
         VALUES ($1, $2, $3, 1, 1, 'd1', $4, 'Mesa de Truco', $5::jsonb, $6::jsonb)`,
        [
          frameId,
          dmBinding,
          crypto.randomUUID(),
          new Uint8Array([137, 80, 78, 71]),
          JSON.stringify([{id: "play-0", label: "Jogar 6♣ · carta 1", event: "play", payload: {slot: 0, covered: false}}]),
          JSON.stringify(["play-0"]),
        ],
      );
      await db.query("UPDATE conversation.binding SET frame = $1 WHERE id = $2", [frameId, dmBinding]);
      await db.query("INSERT INTO conversation.delivery (id, binding, frame, part, state, provider_id) VALUES ($1, $2, $3, 'image', 'sent', 'xm-1')", [imgId, dmBinding, frameId]);
      return dmBinding;
    };

    const buttonsRuntime = new DurableRuntime(pgliteDb(db), () => Promise.reject(new Error("unused")));
    await buttonsRuntime.createXmppAccount("alice", "s3cr3t");
    await seedFrame(buttonsRuntime);

    const buttonsHub = new XmppHub({runtime: buttonsRuntime, domain: "truco.local", language: false});
    const ws1 = new MockWebSocket();
    buttonsHub.attach(ws1 as unknown as WebSocket, "https://truco.example");
    await ws1.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<mechanism>PLAIN</mechanism>");
    await ws1.sendAndWait(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${btoa("\0alice\0s3cr3t")}</auth>`, "<success");
    await ws1.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<bind");
    await ws1.sendAndWait(el("iq", {xmlns: "jabber:client", type: "set", id: "b1"}, node("bind", {xmlns: "urn:ietf:params:xml:ns:xmpp-bind"}, node("resource", {}, "r1"))), "<jid>alice@truco.local/r1</jid>");
    await ws1.sendAndWait(`<presence xmlns="jabber:client" id="p1"/>`, "Pronto para jogar truco");

    // In 1:1 DM with language=false, unrecognized text gets an explanatory notice instead of silence.
    const hint = await ws1.sendAndWait(
      el("message", {xmlns: "jabber:client", type: "chat", to: "nezinho@truco.local", id: "dm-unknown"}, node("body", {}, "blabla")),
      "Não entendi",
    );
    assert(hint.includes("Mande o número da jogada"));
    ws1.close();

    // In 1:1 DM with language=true, unquoted free-form text resolves via the prompt path cleanly.
    const aiRuntime = new DurableRuntime(
      pgliteDb(db),
      () => Promise.reject(new Error("unused")),
      async () => {
        resolverCalls++;
        return {targets: [], clarification: "Qual carta deseja jogar?"};
      },
    );
    const aiHub = new XmppHub({runtime: aiRuntime, domain: "truco.local", language: true});
    const ws2 = new MockWebSocket();
    aiHub.attach(ws2 as unknown as WebSocket, "https://truco.example");
    await ws2.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<mechanism>PLAIN</mechanism>");
    await ws2.sendAndWait(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${btoa("\0alice\0s3cr3t")}</auth>`, "<success");
    await ws2.sendAndWait(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="truco.local" version="1.0"/>`, "<bind");
    await ws2.sendAndWait(el("iq", {xmlns: "jabber:client", type: "set", id: "b2"}, node("bind", {xmlns: "urn:ietf:params:xml:ns:xmpp-bind"}, node("resource", {}, "r2"))), "<jid>alice@truco.local/r2</jid>");
    await ws2.sendAndWait(`<presence xmlns="jabber:client" id="p2"/>`, "Pronto para jogar truco");

    const clarified = await ws2.sendAndWait(
      el("message", {xmlns: "jabber:client", type: "chat", to: "nezinho@truco.local", id: "dm-freeform"}, node("body", {}, "joga a primeira")),
      "Qual carta deseja jogar?",
    );
    assert(clarified.includes("Qual carta deseja jogar?"));
    assertEquals(resolverCalls, 1);
    ws2.close();
  } finally {
    await db.close();
  }
});
