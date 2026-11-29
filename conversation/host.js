const $ = selector => document.querySelector(selector);
let frame;
let busy = false;
let language = true;

function setBusy(value) {
  busy = value;
  $("#busy").hidden = !value;
  document.querySelectorAll(".scenarios button, .phone button").forEach(button => button.disabled = value);
  $("#prompt").disabled = !language;
  $("#prompt").readOnly = value;
  $("#send").disabled = value || !language;
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function linkButton(href, text, secondary = false) {
  const anchor = el("a", secondary ? "channel-cta secondary" : "channel-cta", text);
  anchor.href = href;
  anchor.target = "_blank";
  anchor.rel = "noopener";
  return anchor;
}
const CHANNEL_COPY = {
  xmpp: {
    modes: "PvP e vs bot",
    desc: "Chat do bar no navegador (Converse.js) ou cliente XMPP nativo com sala da mesa e mão no privado.",
  },
  telegram: {
    modes: "PvP (grupo + privado) e vs bot",
    desc: "Jogue direto em grupos ou 1:1 com botões abaixo da imagem da mesa.",
  },
  discord: {
    modes: "PvP (cartas privadas no canal) e vs bot",
    desc: "Cada jogador vê sua própria mão no canal sem sair da conversa.",
  },
  whatsapp: {
    modes: "Grupo contra o bot (apenas)",
    desc: "Vinculado via ponte whatsmeow para grupo compartilhado contra o bot, sem PvP por enquanto.",
  },
};
async function loadChannels() {
  const container = $("#channels");
  try {
    const response = await fetch("./channels.json", {headers: {accept: "application/json"}});
    if (!response.ok) throw new Error(`Falha ao carregar canais (${response.status})`);
    const {channels} = await response.json();
    container.replaceChildren();
    for (const ch of channels) {
      const copy = CHANNEL_COPY[ch.id] ?? {modes: (ch.modes ?? []).join(", "), desc: ""};
      const card = el("article", "channel-card");
      card.dataset.channel = ch.id;
      const head = el("div", "channel-head");
      head.append(el("strong", "", ch.name));
      const badgeText = ch.available ? (ch.id === "whatsapp" ? "Ponte pareada" : "Disponível") : "Em breve";
      head.append(el("span", ch.available ? "channel-badge live" : "channel-badge", badgeText));
      card.append(head);
      card.append(el("p", "channel-modes", copy.modes));
      card.append(el("p", "channel-desc", copy.desc));
      const actions = el("div", "channel-actions");
      if (ch.id === "xmpp" && ch.webUrl) {
        actions.append(linkButton(ch.webUrl, "Abrir chat (Converse.js) ↗"));
      }
      if (ch.id === "telegram" && ch.available) {
        if (ch.groupUrl) actions.append(linkButton(ch.groupUrl, "Adicionar ao grupo ↗"));
        if (ch.botUrl) actions.append(linkButton(ch.botUrl, "Abrir bot ↗", true));
      }
      if (ch.id === "discord" && ch.available && ch.inviteUrl) {
        actions.append(linkButton(ch.inviteUrl, "Adicionar ao servidor ↗"));
      }
      if (actions.childElementCount > 0) card.append(actions);
      if (ch.id === "xmpp" && (ch.domain || ch.wsUrl)) {
        const details = el("details", "channel-details");
        details.append(el("summary", "", "Conexão para cliente XMPP"));
        details.append(el("pre", "", `Domínio: ${ch.domain ?? ""}\nWebSocket: ${ch.wsUrl ?? ""}`));
        card.append(details);
      }
      container.append(card);
    }
  } catch (error) {
    const alert = el("p", "channel-desc", error.message);
    alert.setAttribute("role", "alert");
    container.replaceChildren(alert);
    throw error;
  }
}
function message(text, reply = false) {
  const item = document.createElement("li");
  item.textContent = text;
  if (reply) item.className = "reply";
  $("#messages").append(item);
  item.scrollIntoView({block: "nearest"});
}
function render(next, trace) {
  frame = next;
  $("#screen").src = frame.image;
  $("#screen").alt = frame.description;
  $("#targets").textContent = JSON.stringify(frame.targets, null, 2);
  $("#trace").textContent = JSON.stringify(trace, null, 2);
  $("#actions").replaceChildren();
  $("#other-actions").replaceChildren();
  for (const target of frame.targets) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = target.label;
    button.dataset.target = target.id;
    button.addEventListener("click", () => act({target: target.id}, target.label));
    (frame.primary.includes(target.id) ? $("#actions") : $("#other-actions")).append(button);
  }
  $("#more").hidden = frame.targets.length === frame.primary.length;
}
async function request(path, data) {
  const response = await fetch(path, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({...data, input: crypto.randomUUID()})});
  const result = await response.json();
  if (!response.ok) {
    if (result.frame) render(result.frame, []);
    throw new Error(result.error ?? `HTTP ${response.status}`);
  }
  return result;
}
async function act(input, label) {
  if (busy) return;
  setBusy(true);
  message(label);
  const started = performance.now();
  try {
    const previous = frame;
    const result = await request("./api/act", {frameId: frame.id, ...input});
    render(result.frame, result.trace);
    for (const imageFrame of result.frames.length ? [previous, ...result.frames.slice(0, -1)] : []) {
      const image = new Image();
      image.src = imageFrame.image;
      image.alt = imageFrame.description;
      $("#frames").append(image);
    }
    const notice = result.notice || (result.frames.length > 1 ? `${result.frames.length} ações executadas. A mesa está atualizada.` : "Mesa atualizada.");
    $("#notice").textContent = notice;
    message(notice, true);
    $("#metrics").textContent = `${Math.round(performance.now() - started)} ms · revisão ${frame.revision}`;
  } catch (error) {
    $("#notice").textContent = error.message;
    message(error.message, true);
  } finally {
    setBusy(false);
    if (input.prompt && [document.body, $("#send"), $("#prompt")].includes(document.activeElement)) $("#prompt").focus({preventScroll: true});
  }
}
async function newGame(scenario) {
  if (busy) return;
  setBusy(true);
  try {
    const result = await request("./api/new", {scenario});
    language = Boolean(result.model);
    render(result.frame, result.trace);
    $("#messages").replaceChildren();
    $("#frames").replaceChildren();
    $("#notice").textContent = scenario === "wager" ? "Você pediu truco; Nezinho aumentou. Aceita, corre ou aumenta?" : "Escolha uma carta ou escreva uma jogada.";
    $("#model").textContent = result.model ? `Language provider: ${result.model}.` : "Buttons-only mode. Language is disabled.";
  } catch (error) {
    $("#notice").textContent = error.message;
    throw error;
  } finally { setBusy(false); }
}
$("#new-game").addEventListener("click", () => newGame("play"));
$("#wager-game").addEventListener("click", () => newGame("wager"));
$("#keyboard-mode").addEventListener("change", event => {
  $(".phone").classList.toggle("keyboard-open", event.target.checked);
  if (event.target.checked) $("#prompt").focus();
});
$("#composer").addEventListener("submit", event => {
  event.preventDefault();
  const prompt = $("#prompt").value.trim();
  if (!prompt || busy) return;
  $("#prompt").value = "";
  act({prompt}, prompt);
});
await Promise.all([loadChannels(), newGame("play")]);
