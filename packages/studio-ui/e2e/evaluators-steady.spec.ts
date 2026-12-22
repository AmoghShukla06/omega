import { rm } from "node:fs/promises";
import type { Browser, Locator } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const entryId = "tree";
const reads = ["/studio/v1/evaluators", `/studio/v1/entries/${entryId}`, "/studio/v1/experiments"];
const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

function geometry(sheet: Locator) {
  return sheet.evaluate((card) => {
    const box = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    };
    const row = card.querySelector(".evaluators-action-row");
    return {
      frame: box(card),
      title: box(card.querySelector("h2.sheet-title")!),
      row: row === null ? null : box(row),
    };
  });
}

type Box = NonNullable<Awaited<ReturnType<typeof geometry>>["row"]>;
function expectSteady(label: string, before: Box, after: Box) {
  for (const key of ["x", "y", "width", "height"] as const) {
    expect
      .soft(
        Math.abs(before[key] - after[key]),
        `${label}.${key} in CSS pixels (${before[key]} → ${after[key]})`,
      )
      .toBeLessThanOrEqual(0.5);
  }
}

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("evaluators-steady");
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each(viewports)(
  "keeps the Evaluators frame steady at $width × $height as data arrives",
  async (viewport) => {
    const watched = await watchedContext(browser, { viewport });
    watched.context.setDefaultTimeout(15_000);
    const page = await watched.context.newPage();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen = new Set<string>();
    try {
      await page.goto(dev.link, { waitUntil: "domcontentloaded" });
      await page.locator(S.entriesHome).waitFor();
      await page.locator(S.entryRow(entryId)).click();
      await page
        .getByTestId("input-panel")
        .getByRole("button", { name: "Close panel", exact: true })
        .click();
      await page.locator(S.runMenu).click();
      await page.route(
        (url) => url.origin === dev.url && reads.includes(url.pathname),
        async (route) => {
          if (route.request().method() === "GET") {
            seen.add(new URL(route.request().url()).pathname);
            await held;
          }
          await route.fallback();
        },
      );
      await page.getByRole("menuitem", { name: "Evaluators…", exact: true }).click();
      const sheet = page.locator(".sheet.evaluators-sheet");
      const loading = sheet.getByRole("status").filter({ hasText: "Loading evaluators…" });
      const create = sheet.getByRole("button", { name: "New evaluator", exact: true });
      await expect.poll(() => seen.size, { timeout: 10_000 }).toBe(reads.length);
      await loading.waitFor({ state: "visible" });
      expect(await sheet.getAttribute("aria-busy")).toBe("true");
      expect(await create.count()).toBe(0);
      const before = await geometry(sheet);

      release();
      await loading.waitFor({ state: "hidden" });
      await create.waitFor({ state: "visible" });
      expect(await sheet.getAttribute("aria-busy")).toBe("false");
      const after = await geometry(sheet);

      expectSteady("frame", before.frame, after.frame);
      expectSteady("title", before.title, after.title);
      expect.soft(before.row?.height ?? 0, "action row reserved during loading").toBeGreaterThan(0);
      expect.soft(after.row?.height ?? 0, "action row present after loading").toBeGreaterThan(0);
      if (before.row !== null && after.row !== null)
        expectSteady("action row", before.row, after.row);
      expect(
        await create.evaluate((button) => button.closest(".evaluators-action-row") !== null),
      ).toBe(true);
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
