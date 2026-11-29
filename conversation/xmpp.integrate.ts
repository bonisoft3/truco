import { chromium, type Page } from "playwright";
import { openRaster } from "./dev-infra.ts";
import { start } from "./server.ts";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function sendConverseMessage(page: Page, text: string, logs: string[] = []) {
  const input = page.locator("textarea.chat-textarea").first();
  try {
    await input.waitFor({state: "visible", timeout: 20_000});
  } catch (err) {
    const diag = await page.evaluate(() => ({
      url: location.href,
      hasConverse: Boolean((globalThis as { converse?: unknown }).converse),
      root: document.querySelector("converse-root")?.innerHTML?.slice(0, 800) ?? null,
      text: document.body?.innerText?.slice(0, 500) ?? "",
      html: document.body?.innerHTML?.slice(0, 1200) ?? "",
    })).catch(() => null);
    throw new Error(`${err instanceof Error ? err.message : String(err)}\nlogs:\n${logs.join("\n")}\ndom: ${JSON.stringify(diag)}`);
  }
  await input.fill(text);
  await input.press("Enter");
}

async function imageCount(page: Page): Promise<number> {
  return await page.evaluate(() =>
    Array.from(document.querySelectorAll("img"))
      .filter(img => img.src.includes("/conversation/frames/") && img.complete && img.naturalWidth > 0)
      .length
  );
}

function attachTrace(page: Page) {
  const errors: string[] = [];
  const logs: string[] = [];
  page.on("pageerror", e => errors.push(e.stack ?? e.message ?? String(e)));
  page.on("console", m => logs.push(`[${m.type()}] ${m.text()}`));
  page.on("requestfailed", r => logs.push(`[reqfailed] ${r.url()} ${r.failure()?.errorText}`));
  page.on("response", r => {
    if (r.status() >= 400) logs.push(`[http ${r.status()}] ${r.url()}`);
  });
  page.on("websocket", ws => {
    logs.push(`[ws open] ${ws.url()}`);
    ws.on("framesent", f => logs.push(`[ws >>] ${String(f.payload)}`));
    ws.on("framereceived", f => logs.push(`[ws <<] ${String(f.payload)}`));
    ws.on("close", () => logs.push(`[ws close]`));
  });
  return {errors, logs};
}

async function waitForImageCount(page: Page, minCount: number, logs: string[] = []) {
  try {
    await page.waitForFunction(
      min => Array.from(document.querySelectorAll("img"))
        .filter(img => img.src.includes("/conversation/frames/") && img.complete && img.naturalWidth > 0)
        .length >= min,
      minCount,
      {timeout: 30_000},
    );
  } catch (err) {
    const diag = await page.evaluate(() => ({
      url: location.href,
      text: document.body?.innerText?.slice(0, 800) ?? "",
      imgs: Array.from(document.querySelectorAll("img")).map(i => ({src: i.src, complete: i.complete, w: i.naturalWidth})),
    })).catch(() => null);
    throw new Error(`${err instanceof Error ? err.message : String(err)}\nlogs:\n${logs.join("\n")}\ndom: ${JSON.stringify(diag)}`);
  }
}

async function loginManualConverse(page: Page, url: string, jid: string, password: string) {
  await page.goto(url);
  await page.locator('input[name="jid"]').waitFor({state: "visible", timeout: 20_000});
  await page.locator('input[name="jid"]').fill(jid);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('button[type="submit"]').first().click();
}

async function main() {
  const raster = await openRaster();
  const host = await start({
    port: 8771,
    hostname: "127.0.0.1",
    language: false,
    rasterUrl: raster.url,
    basePath: "/conversation",
    enforceHost: "http://127.0.0.1:8771",
  });
  const browser = await chromium.launch({headless: true});
  try {
    // 1. Private 1:1 DM via guest auto-login, image rendering, play, and MAM reload.
    {
      const context = await browser.newContext({viewport: {width: 1280, height: 900}});
      const page = await context.newPage();
      const {errors, logs} = attachTrace(page);
      let guestCreds: { jid: string; password: string; botJid: string } | undefined;
      page.on("response", async r => {
        if (r.url().endsWith("/conversation/xmpp/guest") && r.ok()) {
          guestCreds = await r.json().catch(() => undefined);
        }
      });

      await page.goto("http://127.0.0.1:8771/conversation/xmpp/");
      await sendConverseMessage(page, "/truco", logs);
      await waitForImageCount(page, 1, logs);
      const caption = page.locator("text=Mande o número da jogada").first();
      await caption.waitFor({timeout: 15_000});
      assert(await imageCount(page) === 1, "Expected single Converse media image per frame");
      const imgBox = await page.locator('img[src*="/conversation/frames/"]').first().boundingBox();
      const captionBox = await caption.boundingBox();
      assert(
        imgBox && captionBox && imgBox.y + imgBox.height <= captionBox.y + 4,
        `Expected screenshot above controls caption (img=${JSON.stringify(imgBox)}, caption=${JSON.stringify(captionBox)})`,
      );

      const firstCount = await imageCount(page);
      await sendConverseMessage(page, "1", logs);
      await waitForImageCount(page, firstCount + 1, logs);
      await page.locator("text=0 + nº encobre").first().waitFor({timeout: 15_000});
      const bodyText = await page.locator("converse-chat-message-body").last().innerText();
      assert(!/\d+\.\s+Encobrir/.test(bodyText), `Covered play should not be a numbered XMPP option: ${bodyText}`);
      await sendConverseMessage(page, "01", logs);
      await waitForImageCount(page, firstCount + 2, logs);
      assert(errors.length === 0, `Converse DM page errors: ${errors.join("; ")}\nlogs:\n${logs.join("\n")}`);
      assert(guestCreds?.jid && guestCreds?.password, "Expected guest XMPP credentials from /conversation/xmpp/guest");
      await context.close();

      // Fresh browser session logging back in as the guest opens MAM archive and renders prior frames.
      const dmReplayCtx = await browser.newContext({viewport: {width: 1280, height: 900}});
      const dmReplayPage = await dmReplayCtx.newPage();
      const dmReplayTrace = attachTrace(dmReplayPage);
      const dmUrl = `http://127.0.0.1:8771/conversation/xmpp/?manual=1&chat=${encodeURIComponent(guestCreds.botJid)}`;
      await loginManualConverse(dmReplayPage, dmUrl, guestCreds.jid, guestCreds.password);
      await waitForImageCount(dmReplayPage, 3, dmReplayTrace.logs);
      assert(dmReplayTrace.errors.length === 0, `Converse DM MAM replay errors: ${dmReplayTrace.errors.join("; ")}`);
      await dmReplayCtx.close();
    }

    // 2. Named MUC shared-hand + Slice 3 sender admission/revocation in real Converse.js.
    const ch = async (path: string, body: unknown) => {
      const res = await fetch(`http://127.0.0.1:8771/conversation/channel/${path}`, {
        method: "POST",
        headers: {"content-type": "application/json", authorization: `Bearer ${host.channelToken}`},
        body: JSON.stringify({transport: "xmpp", ...(body as Record<string, unknown>)}),
      });
      if (!res.ok) throw new Error(`channel/${path} failed (${res.status}): ${await res.text()}`);
      return await res.json();
    };
    await ch("xmpp/account", {username: "alice", password: "pw-alice"});
    await ch("xmpp/account", {username: "eve", password: "pw-eve"});
    await ch("provision", {
      conversation: "mesa@conference.truco.local",
      audience: "shared-hand",
      senders: ["alice@truco.local"],
    });

    const ctxAlice = await browser.newContext({viewport: {width: 1280, height: 900}});
    const ctxEve = await browser.newContext({viewport: {width: 1280, height: 900}});
    const pageAlice = await ctxAlice.newPage();
    const pageEve = await ctxEve.newPage();
    const traceAlice = attachTrace(pageAlice);
    const traceEve = attachTrace(pageEve);

    const roomUrl = "http://127.0.0.1:8771/conversation/xmpp/?manual=1&room=" + encodeURIComponent("mesa@conference.truco.local");
    await loginManualConverse(pageAlice, roomUrl, "alice@truco.local", "pw-alice");
    await loginManualConverse(pageEve, roomUrl, "eve@truco.local", "pw-eve");

    await sendConverseMessage(pageAlice, "/truco wager", traceAlice.logs);
    await waitForImageCount(pageAlice, 1, traceAlice.logs);

    // Unadmitted user (`eve`) is denied MUC entry (<forbidden/>) and must see neither the room hand nor move the match.
    await new Promise(r => setTimeout(r, 800));
    assert(await imageCount(pageEve) === 0, "Unadmitted XMPP user eve must not see shared-hand room images");

    // Once admitted (`eve`) and rejoined, eve receives the room's frame and sees Alice's updates live.
    await ch("admit", {conversation: "mesa@conference.truco.local", sender: "eve@truco.local"});
    const ctxEveAdmitted = await browser.newContext({viewport: {width: 1280, height: 900}});
    const pageEveAdmitted = await ctxEveAdmitted.newPage();
    const traceEveAdmitted = attachTrace(pageEveAdmitted);
    await loginManualConverse(pageEveAdmitted, roomUrl, "eve@truco.local", "pw-eve");
    await waitForImageCount(pageEveAdmitted, 1, traceEveAdmitted.logs);

    const beforeSecond = await imageCount(pageAlice);
    await sendConverseMessage(pageAlice, "1", traceAlice.logs);
    await waitForImageCount(pageAlice, beforeSecond + 1, traceAlice.logs);
    await waitForImageCount(pageEveAdmitted, beforeSecond + 1, traceEveAdmitted.logs);

    // MAM replay in a fresh browser page for alice.
    const ctxReplay = await browser.newContext({viewport: {width: 1280, height: 900}});
    const pageReplay = await ctxReplay.newPage();
    const traceReplay = attachTrace(pageReplay);
    await loginManualConverse(pageReplay, roomUrl, "alice@truco.local", "pw-alice");
    await waitForImageCount(pageReplay, 2, traceReplay.logs);

    // Revoking alice prevents further moves.
    const beforeRevoke = await imageCount(pageAlice);
    await ch("revoke", {conversation: "mesa@conference.truco.local", sender: "alice@truco.local"});
    await sendConverseMessage(pageAlice, "1", traceAlice.logs);
    await new Promise(r => setTimeout(r, 800));
    assert(await imageCount(pageAlice) === beforeRevoke, "Revoked MUC sender alice must not advance the match");

    const mucErrors = [
      ...traceAlice.errors.map(e => `alice: ${e}`),
      ...traceEve.errors.map(e => `eve: ${e}`),
      ...traceEveAdmitted.errors.map(e => `eve-admitted: ${e}`),
      ...traceReplay.errors.map(e => `replay: ${e}`),
    ];
    assert(mucErrors.length === 0, `Converse MUC page errors: ${mucErrors.join("; ")}`);
    console.log("XMPP Converse.js Playwright integration passed (1:1 DM, MUC, MAM, Slice 3 admission/revocation)");
    await ctxReplay.close();
    await ctxEveAdmitted.close();
    await ctxEve.close();
    await ctxAlice.close();
  } finally {
    await browser.close();
    await host.close();
    await raster.close();
  }
}

try {
  await main();
} catch (err) {
  console.error(err);
  Deno.exit(1);
}
