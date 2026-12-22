import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";

/**
 * the viewer page during a Hand back that does not reach the bridge, and the keys typed after one that did. (a) While the page tries
 * the hand-back again the person is still in control: the bar keeps saying so with the paused note, the retry sentence and the disabled
 * Handing back… button do not overlap at 390 px, and the desktop stays at the same height on the page as each status or error line shows.
 * (b) After Hand back the desktop takes no key from the person: a key typed on the page says Not sent, as a click on the desktop says where
 * the control is. The page runs in headless Chromium against a loopback fake VNC server (security None, one Raw rectangle of a 1280x800
 * screen); the file is skipped when Playwright's Chromium is not installed. Nothing leaves 127.0.0.1.
 */

const FB_W = 1280;
const FB_H = 800;
const YOU_LINE = "You are in control";
const PAUSED_TEXT = "The agent is paused. Select Hand back to let it continue.";
const RETRYING_TEXT = "Hand back did not reach the desktop; trying again. Closing this tab also hands the desktop back to the agent.";
const FAILED_TEXT = "Hand back did not reach the desktop. Select Hand back to try again.";

const open: BrowserViewer[] = [];
afterEach(async () => {
  for (const viewer of open.splice(0)) await viewer.close();
});

function rawScreen(bigEndian: boolean, rs: number, gs: number, bs: number): Buffer {
  const out = Buffer.alloc(16 + FB_W * FB_H * 4);
  out.writeUInt16BE(1, 2);
  out.writeUInt16BE(FB_W, 8);
  out.writeUInt16BE(FB_H, 10);
  for (let y = 0, at = 16; y < FB_H; y += 1) for (let x = 0; x < FB_W; x += 1, at += 4) {
    const value = ((60 << rs) | (((x + y) & 0xff) << gs) | (140 << bs)) >>> 0;
    if (bigEndian) out.writeUInt32BE(value, at); else out.writeUInt32LE(value, at);
  }
  return out;
}

/** A loopback RFB 3.8 server with security None that answers each full update request with the whole screen. */
function fakeVnc(socket: Socket): void {
  let buffer = Buffer.alloc(0);
  let step: "version" | "security" | "init" | "messages" = "version";
  let format = { bigEndian: false, rs: 16, gs: 8, bs: 0 };
  socket.on("error", () => socket.destroy());
  socket.write("RFB 003.008\n");
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (step === "version") { if (buffer.length < 12) return; buffer = buffer.subarray(12); socket.write(Buffer.from([1, 1])); step = "security"; continue; }
      if (step === "security") { if (buffer.length < 1) return; buffer = buffer.subarray(1); socket.write(Buffer.alloc(4)); step = "init"; continue; }
      if (step === "init") {
        if (buffer.length < 1) return;
        buffer = buffer.subarray(1);
        const name = Buffer.from("fake");
        const init = Buffer.alloc(24 + name.length);
        init.writeUInt16BE(FB_W, 0); init.writeUInt16BE(FB_H, 2);
        init.set([32, 24, 0, 1], 4);
        init.writeUInt16BE(255, 8); init.writeUInt16BE(255, 10); init.writeUInt16BE(255, 12);
        init.set([16, 8, 0], 14);
        init.writeUInt32BE(name.length, 20);
        name.copy(init, 24);
        socket.write(init);
        step = "messages";
        continue;
      }
      if (buffer.length < 1) return;
      const type = buffer[0]!;
      const need = type === 0 ? 20 : type === 2 ? 4 + 4 * (buffer.length >= 4 ? buffer.readUInt16BE(2) : 0) : type === 3 ? 10 : type === 4 ? 8 : type === 5 ? 6
        : type === 6 ? 8 + (buffer.length >= 8 ? buffer.readUInt32BE(4) : 0) : -1;
      if (need < 0) { buffer = Buffer.alloc(0); return; }
      if (buffer.length < need || (type === 2 && buffer.length < 4) || (type === 6 && buffer.length < 8)) return;
      if (type === 0) format = { bigEndian: buffer[6] !== 0, rs: buffer[14]!, gs: buffer[15]!, bs: buffer[16]! };
      if (type === 3 && buffer[1] === 0) socket.write(rawScreen(format.bigEndian, format.rs, format.gs, format.bs));
      buffer = buffer.subarray(need);
    }
  });
}

interface Box { x: number; y: number; w: number; h: number }
const overlap = (a: Box, b: Box): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

const HAS_CHROMIUM = (() => { try { return existsSync(chromium.executablePath()); } catch { return false; } })();

interface Seen {
  readonly bar: string;
  readonly status: string;
  readonly canvasTop: number;
  readonly button: Box | null;
  readonly lines: Box[];
  readonly hint: string | null;
}

describe.skipIf(!HAS_CHROMIUM)("viewer: the bar during Hand back retries, and keys typed after Hand back", () => {
  let server: Server;
  let port = 0;
  let browser: Browser;
  beforeAll(async () => {
    server = createServer(fakeVnc);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** A connected page with the person in control after a Take over the bridge took. */
  async function inControl(width: number, height: number): Promise<Page> {
    const tunnel = () => spawn(process.execPath, ["-e", `const s=require("net").connect(${port},"127.0.0.1");process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));s.on("error",()=>process.exit(0));process.stdin.on("end",()=>s.end())`], { stdio: ["pipe", "pipe", "ignore"] });
    const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: tunnel, onControl: () => Promise.resolve() });
    open.push(viewer);
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    await page.goto(viewer.url);
    await page.waitForSelector('body[data-state="connected"]');
    await page.waitForFunction(`(() => { const c = document.querySelector("#screen canvas"); return c !== null && c.width === ${FB_W}; })()`);
    await page.click("#take-over");
    await page.waitForSelector('body[data-control="you"]');
    await page.waitForTimeout(300);
    return page;
  }

  const seen = (page: Page): Promise<Seen> => page.evaluate(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
    const bar = document.getElementById("status");
    const button = document.getElementById("hand-back");
    // Every line box of the bar's text, so a sentence that wraps under the button counts where it is drawn.
    const lines = [];
    const walker = document.createTreeWalker(bar, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.textContent.trim() === "") continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) if (r.width > 0 && r.height > 0) lines.push({ x: r.x, y: r.y, w: r.width, h: r.height });
    }
    const hint = document.getElementById("hint");
    return { bar: bar.innerText, status: document.getElementById("status-text").textContent, canvasTop: document.querySelector("#screen canvas").getBoundingClientRect().top,
      button: button.hidden ? null : box(button), lines, hint: hint.hidden ? null : hint.textContent };
  })()`);

  for (const [width, height] of [[390, 844], [1440, 900]] as const) {
    it(`at ${width} px a Hand back that is tried again keeps the person shown in control and the desktop in place`, async () => {
      const page = await inControl(width, height);
      const start = await seen(page);
      expect(start.bar).toContain(YOU_LINE);
      expect(start.bar).toContain(PAUSED_TEXT);
      // Each hand-back try is refused; the page tries three times, then gives the person the desktop back with the error line.
      await page.route("**/control", (route) => route.fulfill({ status: 503, body: "" }));
      await page.click("#hand-back");
      await page.waitForSelector(`#status-text:text-is(${JSON.stringify(RETRYING_TEXT)})`);
      const retry = await seen(page);
      expect(retry.status).toBe(RETRYING_TEXT);
      expect(retry.bar).toContain(YOU_LINE);
      expect(retry.bar).toContain(PAUSED_TEXT);
      expect(retry.button).not.toBeNull();
      for (const line of retry.lines) expect(overlap(line, retry.button!)).toBe(0);
      expect(retry.canvasTop).toBe(start.canvasTop);
      await page.waitForSelector("#hint.hint-error:not([hidden])");
      const failed = await seen(page);
      expect(failed.hint).toBe(FAILED_TEXT);
      expect(failed.bar).toContain(YOU_LINE);
      expect(failed.canvasTop).toBe(start.canvasTop);
      await page.context().close();
    }, 30_000);
  }

  it("a window that narrows below 960 px while the person is in control keeps the desktop in place through a Hand back that is tried again", async () => {
    const page = await inControl(1440, 900);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector('body[data-fit="scaled"]');
    await page.waitForTimeout(300);
    const start = await seen(page);
    await page.route("**/control", (route) => route.fulfill({ status: 503, body: "" }));
    await page.click("#hand-back");
    await page.waitForSelector(`#status-text:text-is(${JSON.stringify(RETRYING_TEXT)})`);
    expect((await seen(page)).canvasTop).toBe(start.canvasTop);
    await page.waitForSelector("#hint.hint-error:not([hidden])");
    expect((await seen(page)).canvasTop).toBe(start.canvasTop);
    await page.context().close();
  }, 30_000);

  it("Enter on Hand back and the Ctrl+Alt+Shift+H chord hand back without a Not sent line", async () => {
    const page = await inControl(1440, 900);
    // The bridge takes each hand-back after a moment, so the key is let go while the hand-back is on its way.
    await page.route("**/control", async (route) => {
      if (route.request().postData() === "agent") await new Promise((resolve) => setTimeout(resolve, 800));
      await route.fulfill({ status: 204, body: "" });
    });
    await page.focus("#hand-back");
    await page.keyboard.press("Enter");
    await page.waitForSelector('body[data-pending="hand-back"]');
    await page.waitForTimeout(200);
    expect((await seen(page)).hint).toBeNull();
    await page.waitForSelector('body[data-control="agent"]');
    await page.waitForTimeout(300);
    expect((await seen(page)).hint).toBeNull();
    await page.click("#take-over");
    await page.waitForSelector('body[data-control="you"]');
    // The modifiers are let go before the H, so the H's keyup carries none of them.
    for (const key of ["Control", "Alt", "Shift", "KeyH"]) await page.keyboard.down(key);
    for (const key of ["Control", "Alt", "Shift", "KeyH"]) await page.keyboard.up(key);
    await page.waitForSelector('body[data-pending="hand-back"]');
    await page.waitForTimeout(200);
    expect((await seen(page)).hint).toBeNull();
    await page.waitForSelector('body[data-control="agent"]');
    await page.waitForTimeout(300);
    expect((await seen(page)).hint).toBeNull();
    await page.context().close();
  }, 30_000);

  it("a key typed after Hand back says Not sent, as nothing reaches the desktop", async () => {
    const page = await inControl(1440, 900);
    await page.click("#hand-back");
    await page.waitForSelector('body[data-control="agent"]');
    await page.keyboard.type("a");
    await page.waitForSelector("#hint:not([hidden])", { timeout: 2_000 });
    const after = await seen(page);
    expect(after.hint).toMatch(/^Not sent/u);
    await page.context().close();
  }, 30_000);
});
