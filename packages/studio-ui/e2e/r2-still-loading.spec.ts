import { rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("r2-still-loading");
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await dev?.exited;
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each([
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
])(
  "updates the live status while the entry script loads at $width × $height",
  async (viewport) => {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entryRequested = false;
    try {
      await page.route(
        (url) => url.origin === dev.url && /^\/assets\/main-[\w-]+\.js$/.test(url.pathname),
        async (route) => {
          entryRequested = true;
          await Promise.all([delay(6000), held]);
          await route.continue();
        },
      );
      await page.goto(dev.link, { waitUntil: "commit" });
      const shell = page.locator("#root > .studio-boot");
      const status = shell.getByRole("status");
      await status.waitFor({ state: "visible", timeout: 5_000 });
      expect(await status.textContent()).toBe("Loading Studio…");
      await status.evaluate((element) => element.setAttribute("data-test-status", "original"));
      await expect.poll(() => entryRequested, { timeout: 5_000 }).toBe(true);
      await expect
        .poll(() => status.textContent(), { timeout: 6_000 })
        .toBe("Still loading Studio…");
      expect(await status.getAttribute("data-test-status")).toBe("original");
      if (process.env.UI925R2_SHOTS) {
        await page.screenshot({
          path: path.join(process.env.UI925R2_SHOTS, `item4-${viewport.width}.png`),
        });
      }

      release();
      await shell.waitFor({ state: "detached" });
      await page.locator(S.entriesHome).waitFor();
      await page.locator(S.entryRow("tree")).waitFor();
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
      await watched.context.close();
    }
  },
  30_000,
);
