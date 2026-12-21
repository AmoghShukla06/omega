import { rm } from "node:fs/promises";
import type { Browser, Locator, Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

// the Evaluators list keeps its place while it loads. The sheet is opened with the registry read held, the
// list's top is measured in the loading state, the read is let go, and the list's top in the loaded state is the same:
// for a project with no evaluators (the cold project a first visit opens) and for one with evaluators, at 1440 and 390.
const registry = "/studio/v1/evaluators";
const judge = { kind: "workflow.status", params: { status: "succeeded" } };
const names = ["latency-check", "release-check"];
const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("evaluators-list-place");
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

/** The list's top edge and the sheet title's, in CSS pixels. */
const place = (sheet: Locator) =>
  sheet.evaluate((card) => ({
    list: card.querySelector(".preset-list")?.getBoundingClientRect().top ?? null,
    title: card.querySelector("#evaluators-title")?.getBoundingClientRect().top ?? null,
  }));

async function measure(page: Page, loaded: (sheet: Locator) => Promise<void>) {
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
    const during = await place(sheet);
    release();
    await loaded(sheet);
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    return { during, after: await place(sheet) };
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
}

it.each(viewports)(
  "keeps the list's place when a project with no evaluators loads at $width × $height",
  async (viewport) => {
    const watched = await watchedContext(browser, { viewport });
    watched.context.setDefaultTimeout(15_000);
    try {
      const page = await watched.context.newPage();
      const { during, after } = await measure(page, (sheet) =>
        sheet.getByText("No evaluators yet.", { exact: true }).waitFor(),
      );
      expect(during.list, "the list is in the sheet while it loads").not.toBeNull();
      expect(after.list, `list top in CSS pixels (${during.list} → ${after.list})`).toBe(
        during.list,
      );
      expect(after.title, "the sheet's title holds still").toBe(during.title);
      expect(watched.errors, "page errors").toEqual([]);
    } finally {
      await watched.context.close();
    }
  },
  60_000,
);

it.each(viewports)(
  "keeps the list's place when a project with evaluators loads at $width × $height",
  async (viewport) => {
    for (const name of names)
      await dev.api(registry, {
        name,
        judge,
        description: `Checks ${name.split("-")[0]} on every run.`,
      });
    const watched = await watchedContext(browser, { viewport });
    watched.context.setDefaultTimeout(15_000);
    try {
      const page = await watched.context.newPage();
      const { during, after } = await measure(page, async (sheet) => {
        await expect.poll(() => sheet.getByTestId("evaluator-choice").count()).toBe(names.length);
      });
      expect(after.list, `list top in CSS pixels (${during.list} → ${after.list})`).toBe(
        during.list,
      );
      expect(after.title, "the sheet's title holds still").toBe(during.title);
      expect(watched.errors, "page errors").toEqual([]);
    } finally {
      await watched.context.close();
    }
  },
  60_000,
);
