import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Locator } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const registry = "/studio/v1/evaluators";
const rows = 16;
const judge = { kind: "workflow.status", params: { status: "succeeded" } };
const viewports = [
  { width: 1440, height: 900 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
];

function geometry(sheet: Locator) {
  return sheet.evaluate((card) => {
    const box = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    };
    return {
      title: box(card.querySelector("h2.sheet-title")!),
      frame: box(card),
      actions: box(card.querySelector(".evaluators-action-row")!),
    };
  });
}

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("r2-evaluators-frame");
  dev = await startDev(ws.project, ws.env);
  for (let i = 1; i <= rows; i++) {
    await dev.api(registry, { name: `release-check-${String(i).padStart(2, "0")}`, judge });
  }
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each(viewports)(
  "keeps a populated Evaluators sheet steady at $width × $height",
  async (viewport) => {
    const watched = await watchedContext(browser, { viewport });
    watched.context.setDefaultTimeout(15_000);
    const page = await watched.context.newPage();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested = false;
    try {
      await page.route(
        (url) =>
          url.origin === dev.url &&
          (url.pathname === registry || url.pathname.startsWith(`${registry}/`)),
        async (route) => {
          if (route.request().method() === "GET") {
            requested = true;
            await held;
          }
          await route.fallback();
        },
      );
      await page.goto(dev.link, { waitUntil: "domcontentloaded" });
      await page.locator(S.entryRow("tree")).click();
      await page
        .getByTestId("input-panel")
        .getByRole("button", { name: "Close panel", exact: true })
        .click();
      await page.locator(S.runMenu).click();
      await page.getByRole("menuitem", { name: "Evaluators…", exact: true }).click();
      const sheet = page.getByRole("dialog", { name: "Evaluators", exact: true });
      await expect.poll(() => requested, { timeout: 10_000 }).toBe(true);
      await sheet.getByRole("status").filter({ hasText: "Loading evaluators…" }).waitFor();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const before = await geometry(sheet);

      release();
      await expect.poll(() => sheet.getByTestId("evaluator-choice").count()).toBe(rows);
      const spec = sheet.getByTestId("evaluator-spec");
      expect(JSON.parse(await spec.innerText())).toEqual(judge);
      const after = await geometry(sheet);
      expect.soft(after.title, "title box after evaluator data arrives").toEqual(before.title);
      expect.soft(after.frame, "frame after evaluator data arrives").toEqual(before.frame);
      expect.soft(after.actions, "action row after evaluator data arrives").toEqual(before.actions);

      if (process.env.UI925R2_SHOTS) {
        await page.screenshot({
          path: path.join(process.env.UI925R2_SHOTS, `3-${viewport.width}.png`),
        });
      }
      if (viewport.width < 900) {
        const scrollers = await sheet.evaluate((card) =>
          [...card.querySelectorAll<HTMLElement>("*")]
            .filter(
              (element) =>
                /^(auto|scroll)$/.test(getComputedStyle(element).overflowY) &&
                element.scrollHeight > element.clientHeight,
            )
            .map((element) => element.className),
        );
        expect
          .soft(scrollers, "the sheet body is the only vertical scroller")
          .toEqual(["evaluators-content"]);
        await spec.scrollIntoViewIfNeeded();
        expect(
          await sheet.locator(".evaluators-content").evaluate((body) => body.scrollTop),
        ).toBeGreaterThan(0);
        expect
          .soft((await geometry(sheet)).title, "title box when scrolling to the detail")
          .toEqual(before.title);
        expect(
          await page.evaluate(() => {
            const root = document.scrollingElement!;
            return { offset: root.scrollTop, overflow: root.scrollHeight - root.clientHeight };
          }),
          "the document fits the viewport and does not scroll",
        ).toEqual({ offset: 0, overflow: 0 });
      }
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
      await watched.context.close();
    }
  },
  60_000,
);
