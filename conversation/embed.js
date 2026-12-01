const $ = selector => document.querySelector(selector);
const tabsEl = $("#channel-tabs");
const tabWhatsApp = $("#tab-whatsapp");
const tabXmpp = $("#tab-xmpp");
const panelWhatsApp = $("#panel-whatsapp");
const panelXmpp = $("#panel-xmpp");
const xmppAvatarImgEl = $("#xmpp-avatar-img");
const xmppDotEl = $("#xmpp-dot");
const xmppStatusEl = $("#xmpp-status");
const xmppFeedEl = $("#xmpp-feed");
const xmppActionsEl = $("#xmpp-actions");
const xmppFormEl = $("#xmpp-form");
const xmppInputEl = $("#xmpp-input");
const xmppSendEl = $("#xmpp-send");
const xmppNewEl = $("#xmpp-new");
const lightboxEl = $("#xmpp-lightbox");
const lightboxImgEl = $("#xmpp-lightbox-img");
const lightboxCloseEl = $("#xmpp-lightbox-close");

let activeTab = "xmpp";
let whatsappAvailable = false;
let whatsappStatusUrl = null;
let pollTimer = null;
let cachedGroups = null;
let lastError = "";
let busyAction = false;

let xmppStarted = false;
let xmppClient = null;
let coveredMode = false;
let typingRow = null;
let baseStatusLabel = "Conectando…";
let baseStatusState = "busy";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

xmppAvatarImgEl?.addEventListener("error", () => {
  xmppAvatarImgEl.hidden = true;
});

function openLightbox(url) {
  if (!lightboxEl || !lightboxImgEl) return;
  lightboxImgEl.src = url;
  lightboxEl.hidden = false;
  lightboxCloseEl?.focus();
}

function closeLightbox() {
  if (!lightboxEl || lightboxEl.hidden) return;
  lightboxEl.hidden = true;
  if (lightboxImgEl) lightboxImgEl.removeAttribute("src");
}

lightboxCloseEl?.addEventListener("click", closeLightbox);
lightboxEl?.addEventListener("click", event => {
  if (event.target === lightboxEl) closeLightbox();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") closeLightbox();
});

function selectTab(next) {
  if (next === "whatsapp" && !whatsappAvailable) next = "xmpp";
  activeTab = next;
  const isWa = next === "whatsapp";
  tabWhatsApp.setAttribute("aria-selected", String(isWa));
  tabXmpp.setAttribute("aria-selected", String(!isWa));
  panelWhatsApp.hidden = !isWa;
  panelXmpp.hidden = isWa;
  if (!isWa && !xmppStarted) {
    xmppStarted = true;
    void startXmppChat();
  }
}

tabWhatsApp.addEventListener("click", () => {
  selectTab("whatsapp");
  if (whatsappAvailable) void refreshWhatsApp();
});
tabXmpp.addEventListener("click", () => selectTab("xmpp"));

function appendFeed(node) {
  xmppFeedEl.append(node);
  node.scrollIntoView({ block: "end" });
}

function formatTime() {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function setPresenceVisual(label, state) {
  xmppStatusEl.textContent = label;
  xmppDotEl.className = `presence-dot ${state}`;
}

function setXmppReady(ready, label, state = ready ? "ok" : "busy") {
  baseStatusLabel = label;
  baseStatusState = state;
  setPresenceVisual(label, state);
  xmppInputEl.disabled = !ready;
  xmppSendEl.disabled = !ready;
  xmppNewEl.disabled = !ready;
}

function hideTyping() {
  if (typingRow) {
    typingRow.remove();
    typingRow = null;
  }
  setPresenceVisual(baseStatusLabel, baseStatusState);
}

function showTyping() {
  hideTyping();
  const row = el("div", "msg-row in msg-typing");
  const bubble = el("div", "msg-bubble");
  const dots = el("div", "typing-dots");
  dots.setAttribute("aria-label", "Nezinho digitando");
  dots.append(el("span"), el("span"), el("span"));
  bubble.append(dots);
  row.append(bubble);
  typingRow = row;
  appendFeed(row);
  if (baseStatusState === "ok") {
    setPresenceVisual("digitando…", "ok");
  }
}

function appendDayPill(text) {
  appendFeed(el("div", "chat-day-pill", text));
}

function appendMeta(time, outgoing) {
  const meta = el("div", "msg-meta");
  meta.append(el("span", "", time));
  if (outgoing) {
    const ticks = el("span", "msg-ticks", "✓✓");
    ticks.setAttribute("aria-hidden", "true");
    meta.append(ticks);
  }
  return meta;
}

function appendTextBubble(dir, text, { sender = "" } = {}) {
  const row = el("div", `msg-row ${dir}`);
  const bubble = el("div", "msg-bubble");
  if (dir === "in" && sender) {
    bubble.append(el("p", "msg-sender", sender));
  }
  bubble.append(el("p", "msg-text", text));
  bubble.append(appendMeta(formatTime(), dir === "out"));
  row.append(bubble);
  appendFeed(row);
  return row;
}

function appendMediaBubble(url) {
  const row = el("div", "msg-row in media");
  const bubble = el("div", "msg-bubble media");
  bubble.append(el("p", "msg-sender", "Nezinho"));

  const photoBtn = el("button", "msg-photo-btn");
  photoBtn.type = "button";
  photoBtn.setAttribute("aria-label", "Ampliar imagem da mesa");
  const img = el("img");
  img.src = url;
  img.alt = "Mesa de Truco";
  img.addEventListener("load", () => row.scrollIntoView({ block: "end" }));
  photoBtn.append(img);
  photoBtn.append(el("span", "msg-photo-hint", "Ampliar"));
  photoBtn.addEventListener("click", () => openLightbox(url));
  bubble.append(photoBtn);

  const captionEl = el("p", "msg-caption");
  captionEl.hidden = true;
  bubble.append(captionEl);
  bubble.append(appendMeta(formatTime(), false));
  row.append(bubble);
  appendFeed(row);

  return {
    row,
    setCaption(text) {
      if (!text) return;
      captionEl.textContent = text;
      captionEl.hidden = false;
      row.scrollIntoView({ block: "end" });
    },
  };
}

function parseXmppControls(body) {
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const actions = [];
  const headerLines = [];
  let hasCovered = false;
  for (const line of lines) {
    if (line.startsWith("(0 + nº encobre")) {
      hasCovered = true;
      continue;
    }
    const match = /^(\d+)\.\s+(.+)$/.exec(line);
    if (match) {
      actions.push({ number: match[1], label: match[2] });
      continue;
    }
    if (line === "Truco · sua mesa contra Nezinho" || line === "Mande o número da jogada:") {
      continue;
    }
    headerLines.push(line);
  }
  return { actions, headerLines, hasCovered };
}

function renderActionChips(actions, hasCovered) {
  if (actions.length === 0) return false;
  coveredMode = false;
  xmppActionsEl.replaceChildren();
  let coverToggle = null;
  if (hasCovered) {
    coverToggle = el("button", "action-btn cover", "Encobrir");
    coverToggle.type = "button";
    coverToggle.setAttribute("aria-pressed", "false");
    coverToggle.addEventListener("click", () => {
      coveredMode = !coveredMode;
      coverToggle.setAttribute("aria-pressed", String(coveredMode));
    });
  }
  for (const action of actions) {
    const rawLabel = action.label.trim();
    const isCard = /^Jogar\s+/i.test(rawLabel);
    const shortLabel = rawLabel.replace(/\s*·\s*carta\s+\d+$/i, "");
    const isRaise = /^(Pedir|Aumentar)/i.test(rawLabel);
    const btn = el("button", isRaise ? "action-btn raise" : "action-btn");
    btn.type = "button";
    btn.append(el("span", "action-num", action.number));
    btn.append(document.createTextNode(shortLabel));
    btn.addEventListener("click", () => {
      const covered = isCard && coveredMode;
      const payload = covered ? `0${action.number}` : action.number;
      const bubbleLabel = covered
        ? `${payload} · ${shortLabel.replace(/^Jogar\s+/i, "Encobrir ")}`
        : `${payload} · ${shortLabel}`;
      coveredMode = false;
      if (coverToggle) coverToggle.setAttribute("aria-pressed", "false");
      xmppClient?.sendText(payload, bubbleLabel);
    });
    xmppActionsEl.append(btn);
  }
  if (coverToggle) xmppActionsEl.append(coverToggle);
  return true;
}

async function startXmppChat() {
  setXmppReady(false, "Conectando…", "busy");
  xmppFeedEl.replaceChildren();
  xmppActionsEl.replaceChildren();

  let creds;
  try {
    const res = await fetch("../xmpp/guest", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Falha no acesso XMPP (${res.status})`);
    creds = body;
  } catch (err) {
    setXmppReady(false, "Erro ao conectar", "off");
    appendFeed(el("p", "err", err instanceof Error ? err.message : String(err)));
    return;
  }

  const user = creds.jid.split("@")[0];
  const domain = creds.jid.split("@")[1] || "truco.local";
  const wsUrl = creds.websocketUrl || `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/conversation/xmpp-ws`;
  const ws = new WebSocket(wsUrl, "xmpp");
  const parser = new DOMParser();
  let step = "open1";
  let lastFrameUrl = "";
  let pendingMedia = null;

  const openStream = () =>
    ws.send(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="${domain}" version="1.0"/>`);

  const sendMessage = (text, displayText = "") => {
    const trimmed = text.trim();
    if (!trimmed || ws.readyState !== WebSocket.OPEN) return;
    pendingMedia = null;
    if (displayText || trimmed !== "/truco play") {
      appendTextBubble("out", displayText || trimmed);
    }
    const escaped = trimmed.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    ws.send(
      `<message xmlns="jabber:client" type="chat" to="${creds.botJid}" id="${crypto.randomUUID()}"><body>${escaped}</body></message>`,
    );
    showTyping();
  };

  xmppClient = { sendText: sendMessage };

  ws.addEventListener("open", openStream);
  ws.addEventListener("close", () => {
    hideTyping();
    setXmppReady(false, "Desconectado", "off");
  });
  ws.addEventListener("message", event => {
    if (typeof event.data !== "string") return;
    const doc = parser.parseFromString(event.data, "application/xml");
    const root = doc.documentElement;
    if (!root || root.localName === "parsererror") return;

    if (root.localName === "features") {
      if (step === "open1" && root.querySelector("mechanism")) {
        step = "auth";
        const authBytes = new TextEncoder().encode(`\0${user}\0${creds.password}`);
        const b64 = btoa(String.fromCharCode(...authBytes));
        ws.send(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${b64}</auth>`);
      } else if (step === "open2" && root.querySelector("bind")) {
        step = "bind";
        ws.send(`<iq xmlns="jabber:client" type="set" id="bind-1"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"><resource>boteco</resource></bind></iq>`);
      }
      return;
    }

    if (root.localName === "success") {
      step = "open2";
      openStream();
      return;
    }

    if (root.localName === "failure") {
      hideTyping();
      setXmppReady(false, "Falha de autenticação", "off");
      appendFeed(el("p", "err", "Falha ao autenticar no chat XMPP."));
      return;
    }

    if (root.localName === "error") {
      hideTyping();
      appendFeed(el("p", "err", "Erro ao processar a mensagem no chat."));
      return;
    }

    if (root.localName === "iq" && root.getAttribute("type") === "result" && root.getAttribute("id") === "bind-1") {
      step = "ready";
      ws.send(`<presence xmlns="jabber:client"/>`);
      setXmppReady(true, "online · XMPP", "ok");
      appendDayPill("Hoje · Mesa XMPP");
      sendMessage("/truco play");
      return;
    }

    if (root.localName === "message") {
      const from = root.getAttribute("from") || "";
      if (from.startsWith(`${user}@`)) return;
      const bodyText = (root.querySelector("body")?.textContent ?? "").trim();
      const oobUrl = (root.querySelector("x url")?.textContent ?? "").trim();
      if (oobUrl) {
        const resolved = new URL(oobUrl, location.origin);
        if (resolved.origin === location.origin && resolved.pathname.includes("/conversation/frames/")) {
          hideTyping();
          lastFrameUrl = resolved.pathname + resolved.search;
          pendingMedia = appendMediaBubble(lastFrameUrl);
        }
      }
      if (!bodyText || bodyText === oobUrl || bodyText === lastFrameUrl) return;

      hideTyping();
      const { actions, headerLines, hasCovered } = parseXmppControls(bodyText);
      const hasActions = renderActionChips(actions, hasCovered);
      if (pendingMedia) {
        const caption = headerLines.join("\n") || (hasActions ? "Sua vez · escolha uma ação abaixo" : "");
        pendingMedia.setCaption(caption);
        pendingMedia = null;
        return;
      }
      const messageText = headerLines.join("\n") || (!hasActions ? bodyText : "");
      if (messageText) {
        appendTextBubble("in", messageText, { sender: "Nezinho" });
      }
    }
  });
}

xmppNewEl.addEventListener("click", () => {
  xmppClient?.sendText("/truco play", "Nova mesa");
});

xmppFormEl.addEventListener("submit", event => {
  event.preventDefault();
  const text = xmppInputEl.value.trim();
  if (!text) return;
  xmppInputEl.value = "";
  xmppClient?.sendText(text);
});

async function postJson(url, body = {}) {
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Erro HTTP ${response.status}`);
  return payload;
}

async function fetchJson(url) {
  const response = await fetch(url, {
    method: "GET",
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Erro HTTP ${response.status}`);
  return payload;
}

function schedulePoll(ms) {
  if (pollTimer !== null) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => void refreshWhatsApp(), ms);
}

function stateBadge(state) {
  if (state === "connected") return { text: "Conectado", cls: "badge ok" };
  if (state === "pairing") return { text: "Aguardando QR", cls: "badge busy" };
  if (state === "connecting") return { text: "Conectando…", cls: "badge busy" };
  return { text: "Desconectado", cls: "badge" };
}

async function runAction(fn) {
  if (busyAction) return;
  busyAction = true;
  lastError = "";
  try {
    await fn();
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
  } finally {
    busyAction = false;
    await refreshWhatsApp();
  }
}

function updateWhatsAppTabLabel(capacity) {
  if (capacity && typeof capacity.active === "number" && typeof capacity.max === "number") {
    tabWhatsApp.textContent = `WhatsApp · ${capacity.active}/${capacity.max} mesas`;
    tabWhatsApp.setAttribute("aria-label", `WhatsApp (${capacity.active} de ${capacity.max} mesas ativas)`);
  } else {
    tabWhatsApp.textContent = "WhatsApp";
    tabWhatsApp.removeAttribute("aria-label");
  }
}

function renderWhatsApp(snap) {
  const box = el("div", "box");
  const head = el("div", "head-row");
  head.append(el("h2", "", "WhatsApp · Nezinho"));
  const badge = stateBadge(snap.state);
  head.append(el("span", badge.cls, badge.text));
  box.append(head);

  if (snap.capacity && typeof snap.capacity.active === "number" && typeof snap.capacity.max === "number") {
    box.append(el("p", "hint", `Mesas de WhatsApp ativas: ${snap.capacity.active}/${snap.capacity.max} · limite de 1h por sessão`));
  }

  if (lastError) {
    const errEl = el("p", "err", lastError);
    errEl.setAttribute("role", "alert");
    box.append(errEl);
  }

  if (snap.state === "unpaired") {
    box.append(el("p", "hint", "Pareie seu WhatsApp via QR e mande /truco play em qualquer conversa (com você mesmo, um amigo ou um grupo) para jogar contra o Nezinho."));
    const actions = el("div", "actions");
    const connectBtn = el("button", "btn primary", "Conectar WhatsApp");
    connectBtn.type = "button";
    connectBtn.id = "wa-connect";
    connectBtn.disabled = busyAction || Boolean(snap.capacity?.full);
    connectBtn.addEventListener("click", () => runAction(() => postJson("/whatsapp/pair")));
    actions.append(connectBtn);
    box.append(actions);
  } else if (snap.state === "pairing") {
    if (snap.qr) {
      const qrWrap = el("div", "qr-wrap");
      const img = el("img");
      img.src = snap.qr;
      img.alt = "QR Code para parear o WhatsApp";
      qrWrap.append(img);
      box.append(qrWrap);
    } else {
      box.append(el("p", "hint", snap.connection || "Gerando QR Code…"));
    }
    const steps = el("ol", "steps");
    for (const stepText of [
      "Abra o WhatsApp no celular.",
      "Toque em Dispositivos conectados → Conectar dispositivo.",
      "Aponte a câmera para o QR Code acima.",
    ]) {
      steps.append(el("li", "", stepText));
    }
    box.append(steps);
    const actions = el("div", "actions");
    const cancelBtn = el("button", "btn ghost", "Cancelar");
    cancelBtn.type = "button";
    cancelBtn.disabled = busyAction;
    cancelBtn.addEventListener("click", () => runAction(async () => {
      cachedGroups = null;
      await postJson("/whatsapp/unlink");
    }));
    actions.append(cancelBtn);
    box.append(actions);
  } else if (snap.state === "connecting") {
    box.append(el("p", "hint", snap.connection || "Reconectando sessão do WhatsApp…"));
    const actions = el("div", "actions");
    const unlinkBtn = el("button", "btn ghost", "Desconectar WhatsApp");
    unlinkBtn.type = "button";
    unlinkBtn.disabled = busyAction;
    unlinkBtn.addEventListener("click", () => runAction(async () => {
      cachedGroups = null;
      await postJson("/whatsapp/unlink");
    }));
    actions.append(unlinkBtn);
    box.append(actions);
  } else if (snap.state === "connected") {
    box.append(el("p", "hint", "Conectado! Mande /truco play em qualquer conversa do WhatsApp (com você mesmo, com um amigo ou em um grupo) para jogar contra o Nezinho. Mande /truco parar para encerrar."));
    if (snap.expiresAt) {
      const mins = Math.max(1, Math.ceil((snap.expiresAt * 1000 - Date.now()) / 60000));
      box.append(el("p", "hint", `Sessão expira em ~${mins} min (Nezinho se despede automaticamente).`));
    }
    if (Array.isArray(snap.activeChats) && snap.activeChats.length > 0) {
      const names = snap.activeChats.map((c) => (c.kind === "dm" ? `DM ${c.name}` : c.name)).join(", ");
      box.append(el("p", "hint", `Conversas ativas: ${names}`));
    } else if (snap.activeGroup) {
      box.append(el("p", "hint", `Grupo ativo: ${snap.activeGroup.name}`));
    }

    const actions = el("div", "actions");
    const unlinkBtn = el("button", "btn ghost", "Desconectar WhatsApp");
    unlinkBtn.type = "button";
    unlinkBtn.id = "wa-unlink";
    unlinkBtn.disabled = busyAction;
    unlinkBtn.addEventListener("click", () => runAction(async () => {
      cachedGroups = null;
      await postJson("/whatsapp/unlink");
    }));
    actions.append(unlinkBtn);
    box.append(actions);

    const details = el("details", "events");
    details.append(el("summary", "", "Ou iniciar manualmente em um grupo"));
    const field = el("div", "field");
    const label = el("label", "", "Grupo do WhatsApp");
    label.setAttribute("for", "wa-group-select");
    const select = el("select");
    select.id = "wa-group-select";
    if (!cachedGroups) {
      const opt = el("option", "", "Carregando grupos…");
      opt.value = "";
      select.append(opt);
      select.disabled = true;
    } else if (cachedGroups.length === 0) {
      const opt = el("option", "", "Nenhum grupo encontrado");
      opt.value = "";
      select.append(opt);
      select.disabled = true;
    } else {
      for (const g of cachedGroups) {
        const opt = el("option", "", `${g.name} (${g.participants})`);
        opt.value = g.jid;
        if (snap.activeGroup && snap.activeGroup.jid === g.jid) opt.selected = true;
        select.append(opt);
      }
    }
    field.append(label, select);
    details.append(field);

    const groupActions = el("div", "actions");
    const startBtn = el("button", "btn primary", snap.activeGroup ? "Nova mão no grupo" : "Iniciar mesa no grupo");
    startBtn.type = "button";
    startBtn.id = "wa-start";
    startBtn.disabled = busyAction || !cachedGroups || cachedGroups.length === 0;
    startBtn.addEventListener("click", () => runAction(async () => {
      const groupJid = select.value;
      if (!groupJid) throw new Error("Selecione um grupo do WhatsApp.");
      await postJson("/whatsapp/start", { groupJid });
    }));
    groupActions.append(startBtn);

    const refreshBtn = el("button", "btn ghost", "Atualizar grupos");
    refreshBtn.type = "button";
    refreshBtn.disabled = busyAction;
    refreshBtn.addEventListener("click", () => runAction(async () => {
      const data = await fetchJson("/whatsapp/groups");
      cachedGroups = data.groups ?? [];
    }));
    groupActions.append(refreshBtn);
    details.append(groupActions);
    box.append(details);
  }

  if (Array.isArray(snap.events) && snap.events.length > 0) {
    const details = el("details", "events");
    details.append(el("summary", "", "Atividade recente"));
    details.append(el("pre", "", snap.events.join("\n")));
    box.append(details);
  }

  panelWhatsApp.replaceChildren(box);
}

async function discoverWhatsAppStatusUrl() {
  const channelsUrl = new URL("../channels.json", location.href);
  const response = await fetch(channelsUrl, {
    method: "GET",
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Erro HTTP ${response.status} ao consultar canais`);
  }
  const payload = await response.json();
  const channel = Array.isArray(payload?.channels)
    ? payload.channels.find(c => c && c.id === "whatsapp" && c.available && typeof c.statusUrl === "string")
    : undefined;
  if (!channel) return null;
  return new URL(channel.statusUrl, channelsUrl).pathname;
}

async function probeWhatsAppStatus() {
  if (!whatsappStatusUrl) {
    return { available: false, snap: null };
  }
  const response = await fetch(whatsappStatusUrl, {
    method: "GET",
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (response.status === 404 || response.status === 502 || response.status === 503) {
    return { available: false, snap: null };
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Erro HTTP ${response.status}`);
  return { available: true, snap: payload };
}

function hideWhatsAppOption() {
  whatsappAvailable = false;
  cachedGroups = null;
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  updateWhatsAppTabLabel(null);
  tabsEl.hidden = true;
  selectTab("xmpp");
}

async function applyWhatsAppSnapshot(snap) {
  if (snap.capacity?.full && snap.state === "unpaired") {
    hideWhatsAppOption();
    return false;
  }
  whatsappAvailable = true;
  tabsEl.hidden = false;
  updateWhatsAppTabLabel(snap.capacity);
  if (snap.state === "connected" && cachedGroups === null) {
    try {
      const data = await fetchJson("/whatsapp/groups");
      cachedGroups = data.groups ?? [];
    } catch (err) {
      cachedGroups = [];
      lastError = err instanceof Error ? err.message : String(err);
    }
  } else if (snap.state !== "connected") {
    cachedGroups = null;
  }
  renderWhatsApp(snap);
  if (snap.state === "pairing" || snap.state === "connecting") {
    schedulePoll(1500);
  } else if (snap.state === "connected") {
    schedulePoll(5000);
  } else if (activeTab === "whatsapp") {
    schedulePoll(15000);
  } else if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  return true;
}

async function refreshWhatsApp() {
  const probe = await probeWhatsAppStatus();
  if (!probe.available || !probe.snap) {
    hideWhatsAppOption();
    return;
  }
  await applyWhatsAppSnapshot(probe.snap);
}

async function boot() {
  whatsappStatusUrl = await discoverWhatsAppStatusUrl();
  if (!whatsappStatusUrl) {
    hideWhatsAppOption();
    return;
  }
  const probe = await probeWhatsAppStatus();
  if (!probe.available || !probe.snap) {
    hideWhatsAppOption();
    return;
  }
  const shown = await applyWhatsAppSnapshot(probe.snap);
  if (!shown) return;
  selectTab(probe.snap.state === "unpaired" ? "xmpp" : "whatsapp");
}

await boot();
