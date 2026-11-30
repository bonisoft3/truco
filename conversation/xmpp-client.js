const converseUrl = new URL("shell/vendor/converse/converse.min.js", location.origin).href;
const { default: converse } = await import(converseUrl);

const params = new URLSearchParams(location.search);
const basePath = location.pathname.replace(/\/xmpp(?:\/.*)?$/, "");
const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
const manualWebsocketUrl = `${wsProto}//${location.host}${basePath}/xmpp-ws`;
const manual = params.get("manual") === "1";
const embed = params.get("embed") === "1";
if (embed) document.documentElement.dataset.embed = "1";

const baseConfig = {
  view_mode: embed ? "embedded" : "fullscreen",
  authentication: "login",
  assets_path: "/shell/vendor/converse/",
  blacklisted_plugins: ["converse-omemo", "converse-omemo-views"],
  discover_connection_methods: false,
  omemo_default: false,
  render_media: true,
  play_sounds: false,
  enable_smacks: false,
  allow_registration: false,
  ...(embed ? { allow_logout: false, sticky_controlbox: false } : {}),
  i18n: "en",
};

if (manual) {
  const jid = params.get("jid") || undefined;
  const room = params.get("room") || undefined;
  const chat = params.get("chat") || undefined;
  await converse.initialize({
    ...baseConfig,
    websocket_url: manualWebsocketUrl,
    auto_login: false,
    show_controlbox_by_default: true,
    ...(jid ? { jid } : {}),
    ...(chat ? { auto_join_private_chats: [chat] } : {}),
    ...(room ? { auto_join_rooms: [{ jid: room, ...(jid ? { nick: jid.split("@")[0] } : {}) }] } : {}),
  });
} else {
  const res = await fetch("../xmpp/guest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    document.body.textContent = err.error || `XMPP guest setup failed (${res.status})`;
    throw new Error(`XMPP guest setup failed (${res.status})`);
  }
  const { jid, password, botJid, websocketUrl } = await res.json();
  await converse.initialize({
    ...baseConfig,
    websocket_url: websocketUrl || manualWebsocketUrl,
    auto_login: true,
    jid,
    password,
    show_controlbox_by_default: false,
    auto_join_private_chats: [botJid],
  });
}
