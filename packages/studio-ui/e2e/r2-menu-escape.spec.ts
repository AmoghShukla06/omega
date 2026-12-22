import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("r2-menu-escape");
  dev = await startDev(ws.project, ws.env);
  for (const name of ["Release check", "Routine check"]) {
    await dev.api("/studio/v1/threads", { entryId: "tree", name });
  }
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each([
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
])(
  "Escape returns focus to the conversation menu trigger at $width × $height",
  async (viewport) => {
    const watched = await watchedContext(browser, { viewport });
    watched.context.setDefaultTimeout(15_000);
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link, { waitUntil: "domcontentloaded" });
      await page.locator(S.entryRow("tree")).click();
      await page
        .getByTestId("input-panel")
        .getByRole("button", { name: "Close panel", exact: true })
        .click();
      const rail = page.locator(S.rail);
      if ((await rail.getAttribute("data-open")) === "false")
        await rail.getByTestId("rail-toggle").click();
      const rows = rail.locator(S.threadRow);
      await expect.poll(() => rows.count()).toBe(2);
      const row = rows.last();
      const id = await row.getAttribute("data-thread-id");
      expect(id).toBeTruthy();
      const trigger = row.getByTestId("thread-menu");
      await row.getByTestId("thread-open").focus();
      await page.keyboard.press("Tab");
      expect(await trigger.evaluate((element) => element === document.activeElement)).toBe(true);
      await page.keyboard.press("Enter");
      const menu = row.getByRole("menu");
      await menu.waitFor({ state: "visible" });
      await expect
        .poll(() => menu.evaluate((element) => element.contains(document.activeElement)))
        .toBe(true);
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });
      const focused = await page.evaluate(
        (selector) => ({
          testId: document.activeElement?.getAttribute("data-testid"),
          threadId: document.activeElement?.closest(selector)?.getAttribute("data-thread-id"),
        }),
        S.threadRow,
      );
      expect(focused, "focus returns to the same conversation's menu trigger").toEqual({
        testId: "thread-menu",
        threadId: id,
      });
      if (process.env.UI925R2_SHOTS)
        await page.screenshot({
          path: join(process.env.UI925R2_SHOTS, `menu-escape-${viewport.width}.png`),
        });
      await page.keyboard.press("Enter");
      const rename = menu.getByTestId("thread-rename");
      await expect
        .poll(() => rename.evaluate((element) => element === document.activeElement))
        .toBe(true);
      await page.keyboard.press("Enter");
      await menu.waitFor({ state: "detached" });
      const nameField = row.getByTestId("thread-rename-field");
      await expect
        .poll(() => nameField.evaluate((element) => element === document.activeElement))
        .toBe(true);
      expect(watched.errors).toEqual([]);
      expect(watched.violations).toEqual([]);
      expect(watched.elsewhere).toEqual([]);
    } finally {
      await watched.context.close();
    }
  },
  60_000,
);
