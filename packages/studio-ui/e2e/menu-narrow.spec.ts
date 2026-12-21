import { rm } from "node:fs/promises";
import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("menu-narrow");
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each([
  { entry: "tree", width: 390, height: 844 },
  { entry: "tree", width: 1440, height: 900 },
  { entry: "society", width: 1440, height: 900 },
])(
  "fits the $entry run menu at $width × $height",
  async ({ entry, width, height }) => {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    watched.context.setDefaultTimeout(15_000);
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link, { waitUntil: "domcontentloaded" });
      await page.locator(S.entryRow(entry)).click();
      await page
        .getByTestId("input-panel")
        .getByRole("button", { name: "Close panel", exact: true })
        .click();
      const trigger = page.locator(S.runMenu);
      await trigger.click();
      const menu = page.getByRole("menu");
      await menu.waitFor({ state: "visible" });
      const items = await menu.getByRole("menuitem").all();
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        // Scroll the list on the vertical axis only, so a horizontal overflow cannot be scrolled out of the check.
        const { label, x, y, right, bottom } = await item.evaluate((button) => {
          const list = button.closest<HTMLElement>('[role="menu"]');
          if (list !== null && list.scrollHeight > list.clientHeight) {
            list.scrollTop +=
              button.getBoundingClientRect().top -
              list.getBoundingClientRect().top -
              list.clientTop;
          }
          const rect = button.getBoundingClientRect();
          return {
            label: button.textContent?.trim(),
            x: rect.x,
            y: rect.y,
            right: rect.right,
            bottom: rect.bottom,
          };
        });
        expect(x, `${label}: left edge`).toBeGreaterThanOrEqual(0);
        expect(right, `${label}: right edge`).toBeLessThanOrEqual(width);
        expect(y, `${label}: top edge`).toBeGreaterThanOrEqual(0);
        expect(bottom, `${label}: bottom edge`).toBeLessThanOrEqual(height);
      }
      const menuRight = await menu.evaluate((element) => element.getBoundingClientRect().right);
      const triggerRight = await trigger.evaluate(
        (element) => element.getBoundingClientRect().right,
      );
      if (width === 390)
        expect(triggerRight, "trigger near the right side").toBeGreaterThanOrEqual(width - 32);
      expect(
        Math.abs(menuRight - triggerRight),
        "menu aligned to the trigger's right edge",
      ).toBeLessThanOrEqual(1);
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  },
  60_000,
);
