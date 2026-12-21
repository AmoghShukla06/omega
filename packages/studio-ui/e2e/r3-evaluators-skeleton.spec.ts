import { rm } from "node:fs/promises";
import type { Browser, Locator } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

// While the Evaluators list is read, skeleton rows of the final row height hold the list's place: the first real row
// lands where the first skeleton row stood, and a polite live region, present and empty while loading, says the count.
const registry = "/studio/v1/evaluators";
const names = ["latency-check", "release-check", "tone-check"];
const judge = { kind: "workflow.status", params: { status: "succeeded" } };
const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];
const ROW = ".preset-list > li.evaluator-row";

function firstRow(sheet: Locator) {
  return sheet.evaluate((card, selector) => {
    const row = card.querySelector(selector);
    if (row === null) return null;
    const { top, height } = row.getBoundingClientRect();
    return {
      top,
      height,
      hidden: row.getAttribute("aria-hidden"),
      skeleton: row.querySelector('[data-testid="evaluator-choice"]') === null,
    };
  }, ROW);
}

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("r3-evaluators-skeleton");
  dev = await startDev(ws.project, ws.env);
  for (const name of names) await dev.api(registry, { name, judge });
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each(viewports)(
  "holds the first Evaluators row in place and says the count at $width × $height",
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
        (url) => url.origin === dev.url && url.pathname === registry,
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

      const during = await firstRow(sheet);
      expect(
        during,
        "a skeleton row holds the first row's place while the list is read",
      ).not.toBeNull();
      expect(during!.skeleton, "the row shown while loading is a skeleton").toBe(true);
      expect(during!.hidden, "skeleton rows are hidden from assistive technology").toBe("true");
      // Mark every polite live region that is present and empty while the list is read.
      const empty = await sheet.evaluate((card) => {
        const regions = [
          ...card.querySelectorAll<HTMLElement>('[role="status"], [aria-live="polite"]'),
        ].filter(
          (region) =>
            region.getAttribute("aria-live") !== "off" && (region.textContent ?? "") === "",
        );
        for (const region of regions) region.dataset.e2eEmptyLive = "true";
        return regions.length;
      });
      expect(
        empty,
        "an empty polite live region is present while the list is read",
      ).toBeGreaterThan(0);

      release();
      await expect.poll(() => sheet.getByTestId("evaluator-choice").count()).toBe(names.length);
      const after = await firstRow(sheet);
      expect(after!.skeleton, "the first row is a real evaluator after the read").toBe(false);
      expect(after!.top, `first row top in CSS pixels (${during!.top} → ${after!.top})`).toBe(
        during!.top,
      );
      expect(
        Math.abs(after!.height - during!.height),
        `row height in CSS pixels (${during!.height} → ${after!.height})`,
      ).toBeLessThanOrEqual(0.5);
      await expect
        .poll(() =>
          sheet.evaluate((card) =>
            [...card.querySelectorAll<HTMLElement>('[data-e2e-empty-live="true"]')].map(
              (region) => region.textContent,
            ),
          ),
        )
        .toContain(`${names.length} evaluators loaded`);
      expect(
        await sheet.locator(".preset-list > li[aria-hidden='true']").count(),
        "no skeleton rows after the read",
      ).toBe(0);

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
