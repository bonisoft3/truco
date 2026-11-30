import { LADDERS, SCREEN_FONTS } from "./assets.generated.ts";
import type { View } from "./game.ts";

const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const RANKS = ["4", "5", "6", "7", "Q", "J", "K", "A", "2", "3"];
// Text presentation, so no platform draws the suits as emoji.
const SUITS = ["♦︎", "♠︎", "♥︎", "♣︎"];
const CALLS = ["", "truco", "seis", "nove", "doze"];
const VERDICTS: Record<string, [string, string]> = {a: ["NÓS", "us"], b: ["ELES", "them"], tie: ["EMPATE", "tie"]};
const plain = (card: number) => `${RANKS[Math.floor(card / 4)]}${["♦", "♠", "♥", "♣"][card % 4]}`;
const shortCard = (play: {card: number; covered: boolean}) =>
  play.covered || play.card < 0 ? "ENC" : `${RANKS[Math.floor(play.card / 4)]}${SUITS[play.card % 4]}`;

function card(value: number, extra = "") {
  if (value < 0) return `<span class="card back ${extra}" aria-hidden="true"></span>`;
  const rank = RANKS[Math.floor(value / 4)], suit = SUITS[value % 4];
  return `<span class="card ${value % 4 === 0 || value % 4 === 2 ? "red" : ""} ${extra}" aria-hidden="true"><b>${rank}<br>${suit}</b><i>${suit}</i></span>`;
}

/** The compact table the conversation sends as an image, above the controls
 * that are not drawn in it. Every control is a button the renderer reads. */
export function screen(view: View) {
  const answering = view.actions.includes("accept");
  const over = view.phase === "hand_over" || view.phase === "finished";
  const ladder = LADDERS[view.variant];
  if (!ladder) throw new Error(`No stake ladder for variant ${view.variant}`);
  const call = (value: number) => CALLS[ladder.indexOf(value)] ?? "aposta";
  const next = ladder.find(value => value > (view.offer || view.stake));
  const command = (id: string, event: string, label: string, payload = {}, primary = false, body?: string, extra = "") =>
    `<button id="${id}" class="${extra}" data-event="${event}" data-payload='${escape(JSON.stringify(payload))}' data-primary="${primary}" aria-label="${escape(label)}" ${view.actions.includes(event) ? "" : "disabled"}>${body ?? escape(label)}</button>`;

  const trick = view.plays.at(-1)?.trick ?? 0;
  const currentPlays = view.plays.filter(play => play.trick === trick);
  const laid = currentPlays.map(play => `<figure>${card(play.card, `laid ${play.seat === "a" ? "mine" : "theirs"}`)}<figcaption>${
    play.seat === "a" ? "VOCÊ" : "NEZINHO"}${play.covered ? " · ENCOBERTA" : ""}</figcaption></figure>`).join("");
  let recapTitle = "";
  if (view.phase === "playing" && view.turn === "a" && trick > 0 && currentPlays.length === 1 && currentPlays[0].seat !== "a") {
    const prevBot = view.plays.filter(p => p.trick === trick - 1).find(p => p.seat !== "a");
    const prevVerdict = view.tricks[trick - 1];
    if (prevBot) {
      const covered = prevBot.covered || prevBot.card < 0;
      if (prevVerdict === "b") {
        recapTitle = covered ? "Nezinho levou encoberta e puxou" : `Nezinho levou com ${shortCard(prevBot)} e puxou`;
      } else if (prevVerdict === "tie") {
        recapTitle = covered ? "Empatou encoberta · Nezinho puxou" : `Empatou com ${shortCard(prevBot)} · Nezinho puxou`;
      }
    }
  }
  const title = view.phase === "finished" ? (view.winner === "a" ? "A partida é nossa!" : "Nezinho levou a partida")
    : view.phase === "hand_over" ? (view.result === "a" ? `Essa mão é nossa! +${view.stake}` : view.result === "draw" ? "Mão empatada" : `Essa ficou com Nezinho · +${view.stake}`)
    : recapTitle || (view.turn === "a" ? "Sua vez · qual carta vai?" : "Nezinho está pensando…");
  const middle = answering
    ? `<div class="shout"><strong>${escape(`${call(view.offer).toUpperCase()}!`)}</strong><span>Seu Nezinho ajeitou as cartas antes de falar…</span></div>`
    : `<div class="center"><h1>${escape(title)}</h1><div class="laid-row">${laid || '<span class="empty">A mesa espera a primeira carta.</span>'}</div></div>`;
  const closing = view.phase === "finished"
    ? (view.winner === "a" ? "Seu Nezinho seca o copo.\nOutra?" : "Nezinho recolhe os feijões.\nOutra?")
    : view.phase === "hand_over"
      ? `${view.result === "a" ? "Os feijões vêm pro nosso lado." : view.result === "draw" ? "Ninguém leva os feijões." : "Os feijões vão pro lado de Nezinho."}\nPróxima mão quando quiser.`
      : "Suas cartas já estão na mesa.";
  const hand = view.available.map(slot => command(`play-${slot}`, "play", `Jogar ${plain(view.hand[slot])} · carta ${slot + 1}`, {slot, covered: false}, !answering,
    `${card(view.hand[slot])}<small>${slot + 1}</small>`, "hand-card")).join("");
  const beans = (count: number, side: string) => Array.from({length: count}, () => `<span class="bean ${side}"></span>`).join("");
  const stake = view.phase === "finished" ? "FIM" : answering ? `VALE ${view.offer}?` : `VALE ${view.stake}`;
  const where = view.phase === "finished" ? `PARTIDA · ${view.goal} TENTOS` : view.phase === "hand_over" ? `MÃO ${view.hand_no} · FIM` : `MÃO ${view.hand_no} · RODADA ${Math.min(3, view.tricks.filter(Boolean).length + 1)}`;
  const verdicts = [0, 1, 2].map(i => {
    const [verdictText, side] = VERDICTS[view.tricks[i]] ?? ["—", "open"];
    const trickPlays = view.plays.filter(p => p.trick === i);
    const ordered = [
      trickPlays.find(p => p.seat === "a"),
      ...trickPlays.filter(p => p.seat !== "a"),
    ].filter((p): p is NonNullable<typeof p> => Boolean(p));
    const label = view.tricks[i] && ordered.length > 0
      ? `${ordered.map(shortCard).join("×")} · ${verdictText}`
      : verdictText;
    return `<span class="trick ${side}">${escape(label)}</span>`;
  }).join("");

  const names: Record<string, string> = {
    raise: next ? `Pedir ${call(next)}` : "Aumentar aposta",
    accept: "Aceitar", fold: "Correr", next: "Próxima mão", resign: "Abandonar partida",
  };
  const actions = Object.entries(names).map(([event, label]) =>
    command(event, event, label, {}, answering ? ["accept", "fold", "raise"].includes(event) : event === "next")).join("");
  const covered = view.available.map(slot => command(`covered-${slot}`, "play", `Encobrir ${plain(view.hand[slot])} · carta ${slot + 1}`, {slot, covered: true})).join("");

  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><style>
${SCREEN_FONTS}
*{box-sizing:border-box}body{margin:0;color:#221C16;font:15px Suits,Barlow,Arial,sans-serif;background:#EDE1CB}
#screen{position:relative;width:390px;height:330px;overflow:hidden;
  background:repeating-linear-gradient(0deg,transparent 0 16px,rgba(242,231,214,.42) 16px 32px),repeating-linear-gradient(90deg,transparent 0 16px,rgba(242,231,214,.42) 16px 32px) 3px 2px,#9E2A24}
#screen::before{content:"";position:absolute;inset:0;background:radial-gradient(ellipse 70% 62% at 50% 46%,rgba(255,233,184,.34),rgba(255,233,184,0) 70%),radial-gradient(ellipse 120% 100% at 50% 50%,rgba(0,0,0,0) 55%,#5E1A16cc 100%)}
#screen>*{position:absolute}
header{left:10px;right:10px;top:10px;height:52px;padding:6px 12px;border-radius:10px;background:#FBF5E8;box-shadow:0 2px 0 rgba(34,28,22,.25),0 8px 18px rgba(34,28,22,.25);display:flex;align-items:center;justify-content:space-between;gap:8px}
.team{display:flex;flex-direction:column;gap:3px;width:104px}.team.right{align-items:flex-end}
.team .line{display:flex;align-items:baseline;gap:6px}.team .name{font:800 13px/1 "Barlow Condensed",sans-serif;letter-spacing:.12em}.team .score{font:800 22px/1 "Barlow Condensed",sans-serif}
.beans{display:flex;gap:2px;flex-wrap:wrap;width:104px}.right .beans{justify-content:flex-end}
.bean{width:7px;height:5px;border-radius:50%;box-shadow:inset 0 -1px 0 rgba(0,0,0,.35)}.bean.us{background:#7A4A22}.bean.them{background:#3B2A1A}
.stake{display:flex;flex-direction:column;align-items:center;gap:3px}
.stake b{font:800 15px/1 "Barlow Condensed",sans-serif;letter-spacing:.08em;padding:5px 10px;border-radius:999px;color:#FBF5E8;background:#241A12}.stake b.hot{background:#C1651B}
.stake span{font:600 10px/1 "Barlow Condensed",sans-serif;letter-spacing:.14em;color:#6B573D}
.tricks{left:0;right:0;top:70px;display:flex;justify-content:center;gap:5px;padding:0 8px}
.trick{font:700 10px/1 Suits,"Barlow Condensed",sans-serif;letter-spacing:.06em;padding:3px 7px;border-radius:999px;white-space:nowrap}
.trick.us{background:#FBF5E8;color:#241A12}.trick.them{background:#3B2A1A;color:#F2E7D6}.trick.tie,.trick.open{background:rgba(251,245,232,.28);color:#FBF5E8}
.center{left:0;right:0;top:90px;display:flex;flex-direction:column;align-items:center;gap:8px}
h1{margin:0;font:800 18px/1.1 Suits,"Barlow Condensed",sans-serif;letter-spacing:.02em;color:#FBF5E8;text-shadow:0 1px 0 rgba(0,0,0,.5),0 2px 10px rgba(0,0,0,.45)}
.laid-row{display:flex;align-items:flex-end;justify-content:center;gap:18px;height:80px}
figure{margin:0;display:flex;flex-direction:column;align-items:center;gap:4px}
figcaption{font:600 10px/1 "Barlow Condensed",sans-serif;letter-spacing:.1em;color:#FBF5E8;text-shadow:0 1px 2px rgba(0,0,0,.7)}
.empty{align-self:center;font:italic 500 12px/1.3 Barlow,sans-serif;color:#F2E7D6;text-shadow:0 1px 2px rgba(0,0,0,.6)}
.shout{left:0;right:0;top:88px;display:flex;flex-direction:column;align-items:center;gap:2px}
.shout strong{font:400 46px/.95 Bangers,Impact,sans-serif;letter-spacing:.04em;color:#FBF5E8;text-shadow:0 3px 0 #C1651B,0 6px 14px rgba(0,0,0,.45);transform:rotate(-4deg)}
.shout span{font:italic 500 12px/1.3 Barlow,sans-serif;color:#FFE9B8;text-shadow:0 1px 2px rgba(0,0,0,.6)}
.card{position:relative;display:block;width:66px;height:88px;border-radius:8px;background:#FBF3E2;border:1px solid #C7B79A;color:#221C16;
  box-shadow:inset 0 0 0 3px #FBF3E2,inset 0 0 0 4px rgba(199,183,154,.6),0 3px 0 rgba(34,28,22,.22),0 10px 18px rgba(0,0,0,.35)}
.card.red{color:#A3271F}
.card b{position:absolute;left:7px;top:6px;font:800 19px/.95 Suits,"Barlow Condensed",sans-serif;text-align:center}
.card i{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding-top:8px;font-style:normal;font-size:34px;line-height:1}
.card.laid{width:46px;height:62px;border-radius:6px;box-shadow:0 2px 0 rgba(34,28,22,.2),0 6px 12px rgba(0,0,0,.3)}
.card.laid b{left:5px;top:4px;font-size:14px}.card.laid i{padding-top:4px;font-size:24px}
.card.laid.theirs{transform:rotate(-5deg)}.card.laid.mine{transform:rotate(4deg)}
.card.back{background:repeating-linear-gradient(45deg,#5E1A16 0 4px,#9E2A24 4px 8px);box-shadow:inset 0 0 0 3px #FBF3E2,0 2px 0 rgba(34,28,22,.2),0 6px 12px rgba(0,0,0,.3)}
.hand{left:0;right:0;bottom:12px;display:flex;justify-content:center;gap:14px}
.hand-card{padding:0;margin:0;border:0;background:none;display:flex;flex-direction:column;align-items:center;gap:5px;font:inherit;color:inherit}
.hand-card:disabled{opacity:.72}
.hand-card small{min-width:22px;padding:3px 0;border-radius:999px;background:#FBF5E8;font:800 12px/1 "Barlow Condensed",sans-serif;color:#241A12;box-shadow:0 1px 0 rgba(0,0,0,.3)}
.closing{margin:0 0 28px;padding:8px 14px;border-radius:8px;background:#FBF5E8;font:600 14px/1.25 "Barlow Condensed",sans-serif;letter-spacing:.02em;color:#241A12;text-align:center;white-space:pre-line}
footer{display:flex;gap:4px;flex-wrap:wrap;padding:10px}footer button{padding:8px;background:#FBF5E8;border:1px solid #C2A97C;border-radius:5px;font:inherit}
</style><section id="screen">
<header><div class="team"><div class="line"><span class="name">NÓS</span><span class="score">${view.score_a}</span></div><div class="beans" aria-hidden="true">${beans(view.score_a, "us")}</div></div>
<div class="stake"><b class="${answering ? "hot" : ""}">${stake}</b><span>${where}</span></div>
<div class="team right"><div class="line"><span class="score">${view.score_b}</span><span class="name">ELES</span></div><div class="beans" aria-hidden="true">${beans(view.score_b, "them")}</div></div></header>
<div class="tricks" aria-label="Rodadas">${verdicts}</div>
${middle}
<div class="hand">${hand && !over ? hand : `<p class="closing">${escape(closing)}</p>`}</div>
</section><footer>${actions}${covered}</footer></html>`;
}
