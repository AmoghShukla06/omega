import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  launchEngine,
  REPO,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
} from "./harness.js";

// Review findings on round 3: the narrow rail's backdrop where the rail is not over the page, the boot shell when the
// agent's chunk fails, and the Evaluators placeholder rows at 390.
const registry = "/studio/v1/evaluators";
let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("r3-review-fixes");
  dev = await startDev(ws.project, ws.env);
  await dev.api("/studio/v1/threads", { entryId: "router", name: "Release check" });
  for (const name of ["says-hello", "order-status", "mentions-order"]) {
    await dev.api(registry, {
      name,
      judge: { kind: "workflow.status", params: { status: "succeeded" } },
    });
  }
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await dev?.exited;
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

async function closeInputPanel(page: Page) {
  const close = page
    .getByTestId("input-panel")
    .getByRole("button", { name: "Close panel", exact: true });
  await close.waitFor({ state: "visible", timeout: 5_000 }).then(
    () => close.click(),
    () => undefined,
  );
}

it.each([
  { width: 390, height: 844 },
  { width: 1024, height: 768 },
])(
  "a chat row in a workflow's open rail takes the click at $width × $height (no backdrop over it)",
  async (viewport) => {
    const watched = await watchedContext(browser, { viewport });
    watched.context.setDefaultTimeout(15_000);
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link, { waitUntil: "domcontentloaded" });
      await page.locator(S.entryRow("router")).click();
      await closeInputPanel(page);
      await page.locator('[data-testid="entry-view"][data-entry-id="router"]').waitFor();
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press("Backslash");
      const rail = page.locator(S.rail);
      await expect.poll(() => rail.getAttribute("data-open")).toBe("true");
      expect(
        await page.getByTestId("rail-backdrop").isVisible(),
        "no backdrop beside a rail that is not over the page",
      ).toBe(false);
      const row = rail.locator(S.threadRow).first();
      const id = await row.getAttribute("data-thread-id");
      await row.getByTestId("thread-open").click({ timeout: 5_000 });
      await expect
        .poll(() => page.locator('[data-testid="entry-view"]').getAttribute("data-thread-id"))
        .toBe(id);
      expect(watched.errors, "page errors").toEqual([]);
    } finally {
      await watched.context.close();
    }
  },
  60_000,
);

it("takes the boot shell away when the agent's chunk does not load on a link to an agent", async () => {
  const manifest = JSON.parse(
    readFileSync(path.join(REPO, "packages/studio-ui/dist/app/asset-manifest.json"), "utf8"),
  ) as {
    files: { name: string; initial: boolean }[];
  };
  const lazy = new Set(
    manifest.files
      .filter((file) => !file.initial && file.name.endsWith(".js"))
      .map((file) => `/assets/${file.name}`),
  );
  const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
  watched.context.setDefaultTimeout(15_000);
  try {
    const page = await watched.context.newPage();
    await page.goto(dev.link, { waitUntil: "domcontentloaded" });
    await page.locator(S.entryRow("tree")).waitFor();
    await page.route(
      (url) => url.origin === dev.url && lazy.has(url.pathname),
      (route) => route.fulfill({ status: 500, body: "" }),
    );
    await page.evaluate(() => {
      window.location.hash = "#/e/tree";
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page
      .getByRole("alert")
      .filter({ hasText: "The agent's view did not load." })
      .waitFor({ state: "visible" });
    await page.locator("#root > .studio-boot").waitFor({ state: "detached", timeout: 5_000 });
  } finally {
    await page_unroute(watched.context);
    await watched.context.close();
  }
}, 60_000);

async function page_unroute(context: { pages(): Page[] }) {
  for (const page of context.pages()) await page.unrouteAll({ behavior: "ignoreErrors" });
}

it("keeps the Evaluators list the same height when its rows arrive at 390 × 844", async () => {
  const watched = await watchedContext(browser, { viewport: { width: 390, height: 844 } });
  watched.context.setDefaultTimeout(15_000);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const page = await watched.context.newPage();
    await page.route(
      (url) => url.origin === dev.url && url.pathname === registry,
      async (route) => {
        if (route.request().method() === "GET") await held;
        await route.fallback();
      },
    );
    await page.goto(dev.link, { waitUntil: "domcontentloaded" });
    await page.locator(S.entryRow("tree")).click();
    await closeInputPanel(page);
    await page.locator(S.runMenu).click();
    await page.getByRole("menuitem", { name: "Evaluators…", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Evaluators", exact: true });
    await sheet.locator(".evaluator-skeleton").first().waitFor();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const list = sheet.locator(".preset-list");
    const before = await list.evaluate((element) => element.getBoundingClientRect().height);
    release();
    await expect.poll(() => sheet.getByTestId("evaluator-choice").count()).toBe(3);
    const after = await list.evaluate((element) => element.getBoundingClientRect().height);
    expect(after, "list height after the rows arrive").toBe(before);
  } finally {
    release();
    await watched.context.close();
  }
}, 60_000);
