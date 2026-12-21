import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { get } from "./viewer.test-support.js";

/**
 * items 4 and 5, the viewer page's layout. Item 4: a shown hint (the click hint, or a failed change of control in its error box)
 * covered the top-right corner of the desktop at 960 px and wider, as the hints column was fixed over it; it sits between the bar and
 * the desktop at every width, and the licence line sits under the desktop, so neither covers the canvas. Item 5: below 960 px the scaled
 * desktop was centred between two empty bands; it sits right under the bar at the full width its aspect allows, with no sideways
 * overflow, on a phone too: the page carries a device-width viewport tag. The static half reads the served /viewer.css and /app.js. The browser half runs the served page in headless Chromium against a loopback
 * fake VNC server (security None, one Raw rectangle of a 1280x800 screen) and measures the boxes; it is skipped when Playwright's Chromium
 * is not installed. Nothing leaves 127.0.0.1.
 */

const FB_W = 1280;
const FB_H = 800;

const open: BrowserViewer[] = [];
afterEach(async () => {
  for (const viewer of open.splice(0)) await viewer.close();
});

async function servedCss(): Promise<string> {
  const viewer = await openBrowserViewer({
    password: "Abcd2345",
    spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }),
  });
  open.push(viewer);
  await get(viewer.url);
  return (await get(`http://127.0.0.1:${viewer.port}/viewer.css`)).body;
}

describe("item 4: a hint sits between the bar and the desktop at every width (stylesheet)", () => {
  it("while connected the body is a column of the bar, the hints, the desktop and the licence line", async () => {
    const css = await servedCss();
    expect(css).toContain('body[data-state="connected"]{display:flex;flex-direction:column}\n');
    expect(css).toContain('body[data-state="connected"] #status{position:relative;flex:none}\n');
    expect(css).toContain(
      'body[data-state="connected"] #screen{flex:1 1 0;min-height:0;height:auto;padding-top:0}\n',
    );
    expect(css).toContain(
      'body[data-state="connected"] #notice{position:static;flex:none;align-self:flex-end}\n',
    );
  });

  it("the hints column is in the flow on the right under the buttons, with a gap only while something in it shows", async () => {
    const css = await servedCss();
    expect(css).toContain(
      'body[data-state="connected"] #hints{position:static;flex:none;align-self:flex-end;max-width:calc(100% - 16px);margin:0 8px}\n',
    );
    expect(css).toContain(
      'body[data-state="connected"] #hints:has(>:not([hidden])){margin-top:6px}\n',
    );
    // The column rules come after the narrow block and the base #hints rule, so they win at every width.
    expect(
      css.lastIndexOf(
        'body[data-state="connected"] #hints{position:static;flex:none;align-self:flex-end',
      ),
    ).toBeGreaterThan(css.indexOf("#hints{position:fixed;top:44px;right:8px;"));
  });
});

describe("item 5: below 960 px the desktop sits under the bar at full width (page script)", () => {
  it("the narrow fit sets the canvas margin to the top as the query changes, over noVNC's own margin:auto, and the stylesheet adds no width query or canvas rule", async () => {
    const css = await servedCss();
    const script = (await get(`http://127.0.0.1:${open.at(-1)!.port}/app.js`)).body;
    const fitAt = script.indexOf("const fit = () => {");
    expect(fitAt).toBeGreaterThan(0);
    const fit = script.slice(fitAt, script.indexOf("};", fitAt));
    expect(fit).toContain("rfb.scaleViewport = narrow.matches;");
    expect(fit).toContain('const canvas = document.querySelector("#screen canvas");');
    expect(fit).toContain('if (canvas) canvas.style.margin = narrow.matches ? "0 auto" : "auto";');
    expect(css.match(/@media \([a-z-]*width/gu)).toEqual(["@media (max-width"]);
  });
});

/** One Raw rectangle of the whole screen in the client's 32-bit pixel format. */
function rawScreen(bigEndian: boolean, rs: number, gs: number, bs: number): Buffer {
  const out = Buffer.alloc(16 + FB_W * FB_H * 4);
  out.writeUInt16BE(1, 2);
  out.writeUInt16BE(FB_W, 8);
  out.writeUInt16BE(FB_H, 10);
  for (let y = 0, at = 16; y < FB_H; y += 1)
    for (let x = 0; x < FB_W; x += 1, at += 4) {
      const value = ((60 << rs) | (((x + y) & 0xff) << gs) | (140 << bs)) >>> 0;
      if (bigEndian) out.writeUInt32BE(value, at);
      else out.writeUInt32LE(value, at);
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
      if (step === "version") {
        if (buffer.length < 12) return;
        buffer = buffer.subarray(12);
        socket.write(Buffer.from([1, 1]));
        step = "security";
        continue;
      }
      if (step === "security") {
        if (buffer.length < 1) return;
        buffer = buffer.subarray(1);
        socket.write(Buffer.alloc(4));
        step = "init";
        continue;
      }
      if (step === "init") {
        if (buffer.length < 1) return;
        buffer = buffer.subarray(1);
        const name = Buffer.from("fake");
        const init = Buffer.alloc(24 + name.length);
        init.writeUInt16BE(FB_W, 0);
        init.writeUInt16BE(FB_H, 2);
        init.set([32, 24, 0, 1], 4);
        init.writeUInt16BE(255, 8);
        init.writeUInt16BE(255, 10);
        init.writeUInt16BE(255, 12);
        init.set([16, 8, 0], 14);
        init.writeUInt32BE(name.length, 20);
        name.copy(init, 24);
        socket.write(init);
        step = "messages";
        continue;
      }
      if (buffer.length < 1) return;
      const type = buffer[0]!;
      const need =
        type === 0
          ? 20
          : type === 2
            ? 4 + 4 * (buffer.length >= 4 ? buffer.readUInt16BE(2) : 0)
            : type === 3
              ? 10
              : type === 4
                ? 8
                : type === 5
                  ? 6
                  : type === 6
                    ? 8 + (buffer.length >= 8 ? buffer.readUInt32BE(4) : 0)
                    : -1;
      if (need < 0) {
        buffer = Buffer.alloc(0);
        return;
      }
      if (
        buffer.length < need ||
        (type === 2 && buffer.length < 4) ||
        (type === 6 && buffer.length < 8)
      )
        return;
      if (type === 0)
        format = { bigEndian: buffer[6] !== 0, rs: buffer[14]!, gs: buffer[15]!, bs: buffer[16]! };
      if (type === 3 && buffer[1] === 0)
        socket.write(rawScreen(format.bigEndian, format.rs, format.gs, format.bs));
      buffer = buffer.subarray(need);
    }
  });
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
const overlap = (a: Box, b: Box): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

const HAS_CHROMIUM = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

describe.skipIf(!HAS_CHROMIUM)(
  "items 4 and 5 in headless Chromium against a loopback fake desktop",
  () => {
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

    async function connected(width: number, height: number, mobile = false): Promise<Page> {
      const tunnel = () =>
        spawn(
          process.execPath,
          [
            "-e",
            `const s=require("net").connect(${port},"127.0.0.1");process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));s.on("error",()=>process.exit(0));process.stdin.on("end",()=>s.end())`,
          ],
          { stdio: ["pipe", "pipe", "ignore"] },
        );
      const viewer = await openBrowserViewer({
        password: "Abcd2345",
        spawnTunnel: tunnel,
        onControl: () => Promise.resolve(),
      });
      open.push(viewer);
      const context = await browser.newContext({
        viewport: { width, height },
        ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 3 } : {}),
      });
      const page = await context.newPage();
      await page.goto(viewer.url);
      await page.waitForSelector('body[data-state="connected"]');
      await page.waitForFunction(
        `(() => { const c = document.querySelector("#screen canvas"); return c !== null && c.width === ${FB_W}; })()`,
      );
      await page.waitForTimeout(300);
      return page;
    }

    const boxes = (page: Page): Promise<Record<string, Box | null> & { scrollWidth: number }> =>
      page.evaluate(`(() => {
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
    const hints = document.getElementById("hints");
    const shown = [...hints.children].some((child) => !child.hidden);
    return { canvas: box(document.querySelector("#screen canvas")), screen: box(document.getElementById("screen")), hints: shown ? box(hints) : null,
      bar: box(document.getElementById("status")), notice: box(document.getElementById("notice")), scrollWidth: document.documentElement.scrollWidth };
  })()`);

    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ] as const) {
      it(`at ${width} px the click hint and a failed Take over's error box cover no part of the desktop`, async () => {
        const page = await connected(width, height);
        await page.mouse.click(width / 2, height / 2);
        await page.waitForSelector("#hint:not([hidden])");
        let seen = await boxes(page);
        expect(seen.hints).not.toBeNull();
        expect(overlap(seen.hints!, seen.canvas!)).toBe(0);
        expect(seen.hints!.y).toBeGreaterThanOrEqual(seen.bar!.y + seen.bar!.h);
        await page.route("**/control", (route) => route.fulfill({ status: 503, body: "" }));
        await page.waitForTimeout(4_200);
        await page.click("#take-over");
        await page.waitForSelector("#hint.hint-error:not([hidden])");
        seen = await boxes(page);
        expect(overlap(seen.hints!, seen.canvas!)).toBe(0);
        expect(overlap(seen.notice!, seen.canvas!)).toBe(0);
        expect(seen.scrollWidth).toBeLessThanOrEqual(width);
        await page.context().close();
      }, 20_000);
    }

    it("on a phone (a mobile 390 px screen) the page lays out at the device width, so the narrow layout and the scaling apply", async () => {
      const page = await connected(390, 844, true);
      expect(await page.evaluate("window.innerWidth")).toBe(390);
      const seen = await boxes(page);
      expect(Math.round(seen.canvas!.w)).toBe(390);
      expect(Math.round(seen.canvas!.y)).toBe(Math.round(seen.screen!.y));
      expect(seen.scrollWidth).toBeLessThanOrEqual(390);
      await page.context().close();
    }, 20_000);

    it("at 390 px the desktop sits right under the bar at the full width, its aspect kept, with no sideways overflow", async () => {
      const page = await connected(390, 844);
      const seen = await boxes(page);
      expect(Math.round(seen.canvas!.y)).toBe(Math.round(seen.screen!.y));
      expect(Math.round(seen.canvas!.x)).toBe(0);
      expect(Math.round(seen.canvas!.w)).toBe(390);
      expect(Math.abs(seen.canvas!.h - (390 * FB_H) / FB_W)).toBeLessThanOrEqual(1);
      expect(seen.scrollWidth).toBeLessThanOrEqual(390);
      await page.context().close();
    }, 20_000);
  },
);
