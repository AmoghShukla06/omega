import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";

/**
 * S6 fit, the viewer page's layout around a failed Hand back. Item 1: at 1440x900 a failed Hand back's error box sat between the
 * bar and the 800 px desktop and pushed the desktop's bottom edge below the window. Item 2: the licence line covered the desktop's
 * bottom-right corner. The page runs in headless Chromium against a loopback fake VNC server (security None, one Raw rectangle of a
 * 1280x800 screen) and the boxes are measured; the suite is skipped when Playwright's Chromium is not installed. Nothing leaves 127.0.0.1.
 */

const FB_W = 1280;
const FB_H = 800;

const open: BrowserViewer[] = [];
afterEach(async () => {
  for (const viewer of open.splice(0)) await viewer.close();
});

/** One Raw rectangle of the whole screen in the client's 32-bit pixel format. */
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

describe.skipIf(!HAS_CHROMIUM)("S6 fit in headless Chromium against a loopback fake desktop", () => {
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

  async function connected(width: number, height: number): Promise<Page> {
    const tunnel = () => spawn(process.execPath, ["-e", `const s=require("net").connect(${port},"127.0.0.1");process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));s.on("error",()=>process.exit(0));process.stdin.on("end",()=>s.end())`], { stdio: ["pipe", "pipe", "ignore"] });
    const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: tunnel, onControl: () => Promise.resolve() });
    open.push(viewer);
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    await page.goto(viewer.url);
    await page.waitForSelector('body[data-state="connected"]');
    await page.waitForFunction(`(() => { const c = document.querySelector("#screen canvas"); return c !== null && c.width === ${FB_W}; })()`);
    await page.waitForTimeout(300);
    return page;
  }

  /**
   * Take over (the bridge takes it), then a Hand back the bridge refuses on every try, so its error box shows; then the person selects
   * Hand back again, as the box says, and it fails again, so the box shows its second line (the new-link fallback) as well.
   */
  async function failedHandBack(page: Page): Promise<void> {
    await page.click("#take-over");
    await page.waitForSelector('body[data-control="you"]');
    await page.route("**/control", (route) => route.fulfill({ status: 503, body: "" }));
    await page.click("#hand-back");
    await page.waitForSelector("#hint.hint-error:not([hidden])", { timeout: 10_000 });
    await page.click("#hand-back");
    await page.waitForSelector("#hint-fallback:not([hidden])", { timeout: 10_000 });
    await page.waitForSelector("#hint.hint-error:not([hidden])", { timeout: 10_000 });
    await page.waitForTimeout(300);
  }

  const boxes = (page: Page): Promise<{ canvas: Box; screen: Box; notice: Box; hints: Box; innerWidth: number; innerHeight: number; scrollWidth: number }> => page.evaluate(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
    return { canvas: box(document.querySelector("#screen canvas")), screen: box(document.getElementById("screen")), notice: box(document.getElementById("notice")), hints: box(document.getElementById("hints")),
      innerWidth: window.innerWidth, innerHeight: window.innerHeight, scrollWidth: document.documentElement.scrollWidth };
  })()`);

  it("item 1: at 1440x900 a failed Hand back's error box leaves the whole desktop inside the window, its bottom edge included", async () => {
    const page = await connected(1440, 900);
    await failedHandBack(page);
    const seen = await boxes(page);
    expect(seen.canvas.y).toBeGreaterThanOrEqual(seen.screen.y);
    // The bottom edge is shown: inside the window and inside the desktop's own area (noVNC's area scrolls, so a taller canvas is cut off there).
    expect(seen.canvas.y + seen.canvas.h).toBeLessThanOrEqual(seen.innerHeight);
    expect(seen.canvas.y + seen.canvas.h).toBeLessThanOrEqual(seen.screen.y + seen.screen.h + 0.5);
    expect(seen.canvas.x + seen.canvas.w).toBeLessThanOrEqual(seen.innerWidth);
    expect(overlap(seen.hints, seen.canvas)).toBe(0);
    await page.context().close();
  }, 30_000);

  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    it(`item 2: at ${width}x${height} the licence line covers no part of the desktop, at rest and after a failed Hand back`, async () => {
      const page = await connected(width, height);
      let seen = await boxes(page);
      expect(overlap(seen.notice, seen.canvas)).toBe(0);
      await failedHandBack(page);
      seen = await boxes(page);
      expect(overlap(seen.notice, seen.canvas)).toBe(0);
      expect(seen.scrollWidth).toBeLessThanOrEqual(width);
      await page.context().close();
    }, 30_000);
  }
});
