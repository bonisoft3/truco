import { chromium } from "playwright";
import { openRaster } from "./dev-infra.ts";
import { cardName, type View } from "./game.ts";
import { Renderer } from "./render.ts";
import { resolve, verifyResolver } from "./resolve.ts";
import { start } from "./server.ts";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function fixture(view: View) {
  return `<html><body><section id="screen"><p>Hand ${view.hand_no}. Your turn: ${view.turn === "a"}.</p>${view.available.map(slot =>
    `<button id="play-${slot}" data-primary="true" data-event="play" data-payload='{"slot":${slot},"covered":false}'>${slot + 1}: ${cardName(view.hand[slot])}</button>`).join("")}
    <button id="raise" data-event="raise">Pedir truco</button>
    <button id="accept" data-event="accept">Aceitar</button>
    <button id="fold" data-event="fold">Correr</button>
    <button id="disabled" disabled data-event="resign">Abandonar</button></section></body></html>`;
}

async function main() {
  const raster = await openRaster();
  try {
    const renderer = new Renderer(raster.url);
    const view = {phase: "playing", hand: [0, 17, 38], available: [0, 1, 2], actions: ["play", "raise"], turn: "a", hand_no: 1} as View;
    const capture = await renderer.capture(fixture(view), view);
    assert(capture.png[0] === 0x89 && String.fromCharCode(...capture.png.slice(1, 4)) === "PNG", "Renderer did not return a PNG screenshot");
    assert(capture.targets.some(t => t.id === "play-0"), "Missing concrete HTML-bound card");
    assert(!capture.targets.some(t => ["accept", "fold", "disabled"].includes(t.id)), "DOM and machine intersection admitted an unavailable control");

    const live = Deno.args.includes("--live");
    if (live) {
      await verifyResolver();
      const frame = {id: "live", revision: 0, hand: 1, image: "", ...capture};
      const decision = await resolve("Jogue a primeira carta", frame);
      assert(decision.targets.length === 1 && decision.targets[0] === "play-0", "Live model failed the explicit ordinal command");
      const ambiguous = await resolve("Jogue uma carta", frame);
      assert(ambiguous.targets.length === 0 && ambiguous.clarification.length > 0, "Live model guessed an unspecified card");
      const sequence = await resolve("Peça truco e depois jogue a primeira carta", frame);
      assert(JSON.stringify(sequence.targets) === JSON.stringify(["raise", "play-0"]), "Live model failed explicit compound intent");
      console.log("Live language: ordinal, ambiguity, and two-step plan passed");
    }

    const host = await start({
      port: 8770,
      hostname: "127.0.0.1",
      language: live,
      rasterUrl: raster.url,
      basePath: "/conversation",
      enforceHost: "http://127.0.0.1:8770",
    });

    // HTTP channel smoke check through /conversation/channel/*.
    const chPost = (path: string, body: unknown, token = host.channelToken) =>
      fetch(`http://127.0.0.1:8770/conversation/channel/${path}`, {
        method: "POST",
        headers: {"content-type": "application/json", authorization: `Bearer ${token}`},
        body: JSON.stringify({transport: "whatsapp", ...(body as Record<string, unknown>)}),
      });
    assert((await chPost("status", {}, "wrong-token")).status === 401, "Invalid Bearer token must return 401");
    assert((await chPost("provision", {conversation: "smoke-1", audience: "private", senders: ["alice"]})).status === 200, "Provision must succeed");
    assert((await chPost("receive", {conversation: "smoke-1", message: "m1", sender: "eve", kind: "start", scenario: "play"})).status === 409, "Unadmitted sender must be refused");
    assert((await chPost("admit", {conversation: "smoke-1", sender: "eve"})).status === 200, "Admit must succeed");
    assert((await chPost("revoke", {conversation: "smoke-1", sender: "eve"})).status === 200, "Revoke sender must succeed");
    assert((await chPost("revoke", {conversation: "smoke-1"})).status === 200, "Revoke binding must succeed");

    const browser = await chromium.launch({headless: true});
    try {
      await Deno.mkdir(new URL("evidence/", import.meta.url), {recursive: true});
      const page = await browser.newPage({viewport: {width: 1280, height: 1000}, deviceScaleFactor: 1});
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto("http://127.0.0.1:8770/conversation/");
      await page.locator("#busy").waitFor({state: "hidden"});
      assert(await page.locator("#actions button").count() === 3, "Initial hand lacks three native card controls");
      await page.screenshot({path: new URL("evidence/actions.png", import.meta.url).pathname});
      const original = await page.locator("#screen").getAttribute("src");
      await page.locator('#actions [data-target="play-0"]').click();
      await page.waitForFunction(before => document.querySelector<HTMLImageElement>("#screen")!.src !== before, original);
      await page.locator("#busy").waitFor({state: "hidden"});
      assert(await page.locator('#actions [data-target="play-0"]').count() === 0, "Clicked card remains in native controls");
      await page.locator("#keyboard-mode").check();
      const imageBox = await page.locator("#screen").boundingBox();
      const composerBox = await page.locator("#composer").boundingBox();
      const phoneBox = await page.locator(".phone").boundingBox();
      const keyboardBox = await page.locator(".keyboard").boundingBox();
      assert(imageBox && composerBox && imageBox.y + imageBox.height <= composerBox.y, "Keyboard layout occludes the screenshot");
      assert(keyboardBox && phoneBox && keyboardBox.y + keyboardBox.height <= phoneBox.y + phoneBox.height, "Simulated keyboard is clipped");
      assert(!await page.locator(".lower").isVisible(), "Keyboard mode did not displace secondary content");
      await page.screenshot({path: new URL("evidence/keyboard.png", import.meta.url).pathname});
      await page.locator("#keyboard-mode").uncheck();
      await page.locator("#wager-game").click();
      await page.locator('#actions [data-target="accept"]').waitFor();
      assert(await page.locator('#actions [data-target="fold"]').count() === 1, "Pending wager lacks decline control");
      await page.screenshot({path: new URL("evidence/wager.png", import.meta.url).pathname});
      await page.locator('#actions [data-target="accept"]').click();
      await page.locator('#actions [data-target="play-0"]').waitFor();
      assert(errors.length === 0, `Browser errors: ${errors.join("; ")}`);
      console.log(`Browser journeys passed${live ? " with live language" : " (buttons-only)"}; evidence/ contains screenshots`);
    } finally {
      await browser.close();
      await host.close();
    }
  } finally {
    await raster.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  Deno.exit(1);
}
