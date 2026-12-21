import { rm } from "node:fs/promises";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("r3-boot-until-home");
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await dev?.exited;
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

interface Frame {
  readonly at: number;
  readonly shown: "shell" | "home" | "both" | "none";
}

// One sample per animation frame, taken before the frame paints: the boot shell, Home's content, both or neither.
function sampleFrames(page: Page) {
  return page.addInitScript(() => {
    const frames: { at: number; shown: string }[] = [];
    (window as unknown as { __bootFrames: typeof frames }).__bootFrames = frames;
    const sample = (at: number) => {
      const shell = document.querySelector("#root > .studio-boot") !== null;
      const home =
        document.querySelector(
          '[data-testid="entries-home"]:not([data-state="loading"]), [data-testid="home-skeleton"], [data-testid="home-wait"]',
        ) !== null;
      frames.push({ at, shown: shell ? (home ? "both" : "shell") : home ? "home" : "none" });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

function frames(page: Page): Promise<Frame[]> {
  return page.evaluate(() => (window as unknown as { __bootFrames: Frame[] }).__bootFrames.slice());
}

function nextFrames(page: Page, count: number) {
  return page.evaluate(
    (total) =>
      new Promise<void>((resolve) => {
        let seen = 0;
        const step = () => {
          seen += 1;
          if (seen >= total) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    count,
  );
}

describe.each([
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
])("boot shell at $width × $height", (viewport) => {
  it("keeps the boot shell until Home has painted, with no empty frame between them", async () => {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entryRequested = false;
    try {
      await sampleFrames(page);
      await page.route(
        (url) => url.origin === dev.url && /^\/assets\/main-[\w-]+\.js$/.test(url.pathname),
        async (route) => {
          entryRequested = true;
          await held;
          await route.continue();
        },
      );
      await page.goto(dev.link, { waitUntil: "commit" });
      await expect.poll(() => entryRequested, { timeout: 10_000 }).toBe(true);
      await page.locator("#root > .studio-boot").waitFor({ state: "visible", timeout: 10_000 });
      await expect
        .poll(async () => (await frames(page)).some((frame) => frame.shown === "shell"), {
          timeout: 10_000,
        })
        .toBe(true);

      release();
      await page.locator(S.entryRow("tree")).waitFor({ timeout: 15_000 });
      await page.locator("#root > .studio-boot").waitFor({ state: "detached", timeout: 15_000 });
      await nextFrames(page, 10);

      const all = await frames(page);
      const fromShell = all.slice(all.findIndex((frame) => frame.shown === "shell"));
      const firstHome = fromShell.findIndex(
        (frame) => frame.shown === "home" || frame.shown === "both",
      );
      expect(firstHome, "Home painted while sampling").toBeGreaterThan(0);
      const empty = fromShell.filter((frame) => frame.shown === "none");
      const emptyMs =
        empty.length === 0 ? 0 : Math.round(empty[empty.length - 1]!.at - empty[0]!.at);
      console.log(
        `boot frames at ${viewport.width}: ${fromShell.length} sampled, ${empty.length} empty (${emptyMs} ms)`,
      );
      expect(empty.length, "frames with neither the boot shell nor Home painted").toBe(0);
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
      await watched.context.close();
    }
  }, 60_000);

  it("removes the boot shell once an agent opened by link has painted", async () => {
    const watched = await watchedContext(browser, { viewport });
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link, { waitUntil: "domcontentloaded" });
      await page.locator(S.entryRow("tree")).waitFor({ timeout: 15_000 });
      await page.evaluate(() => {
        window.location.hash = "#/e/tree";
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page
        .locator('[data-testid="entry-view"][data-entry-id="tree"]')
        .waitFor({ timeout: 15_000 });
      await page.locator("#root > .studio-boot").waitFor({ state: "detached", timeout: 15_000 });
      expect(await page.locator(S.header).count()).toBe(1);
      expect(watched.errors, "page errors").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 60_000);
});

describe("Chats rail backdrop", () => {
  async function openRail(page: Page) {
    await page.goto(dev.link, { waitUntil: "domcontentloaded" });
    await page.locator(S.entryRow("tree")).click();
    await page
      .getByTestId("input-panel")
      .getByRole("button", { name: "Close panel", exact: true })
      .click();
    const rail = page.locator(S.rail);
    await rail.waitFor();
    if ((await rail.getAttribute("data-open")) === "false")
      await rail.getByTestId("rail-toggle").click();
    await expect.poll(() => rail.getAttribute("data-open")).toBe("true");
    return rail;
  }

  it("puts a backdrop behind the open rail at 390 × 844, and a tap on it closes the rail", async () => {
    const watched = await watchedContext(browser, {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    watched.context.setDefaultTimeout(15_000);
    try {
      const page = await watched.context.newPage();
      const rail = await openRail(page);
      const backdrop = page.getByTestId("rail-backdrop");
      await backdrop.waitFor({ state: "visible" });
      const look = await backdrop.evaluate((element) => {
        const { x, width } = element.getBoundingClientRect();
        return { x, width, background: getComputedStyle(element).backgroundColor };
      });
      expect(look.x).toBe(0);
      expect(look.width).toBe(390);
      expect(look.background, "a tinted scrim").not.toBe("rgba(0, 0, 0, 0)");
      const railRight = await rail.evaluate((element) => element.getBoundingClientRect().right);
      expect(railRight).toBeLessThan(350);

      await backdrop.tap({ position: { x: 350, y: 422 } });
      await expect.poll(() => rail.getAttribute("data-open")).toBe("false");
      await backdrop.waitFor({ state: "detached" });
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
        .toBe("rail-toggle");
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 60_000);

  it("shows no backdrop beside the open rail at 1440 × 900", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    watched.context.setDefaultTimeout(15_000);
    try {
      const page = await watched.context.newPage();
      const rail = await openRail(page);
      expect(await page.getByTestId("rail-backdrop").isVisible()).toBe(false);
      const box = await rail.evaluate((element) => ({
        position: getComputedStyle(element).position,
        width: element.getBoundingClientRect().width,
      }));
      expect(box).toEqual({ position: "static", width: 240 });
      expect(watched.errors, "page errors").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 60_000);
});
