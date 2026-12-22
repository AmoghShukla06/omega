import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const count = 30;
let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("r2-menu-last-row");
  dev = await startDev(ws.project, ws.env);
  for (let i = 0; i < count; i++) {
    await dev.api("/studio/v1/threads", { entryId: "tree", name: `Release check ${i + 1}` });
  }
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each([
  { width: 1440, height: 900, scrolls: false },
  { width: 390, height: 844, scrolls: false },
  { width: 390, height: 260, scrolls: true },
])(
  "fits the last conversation's menu at $width × $height",
  async ({ width, height, scrolls }) => {
    const watched = await watchedContext(browser, { viewport: { width, height } });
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
      await expect.poll(() => rows.count()).toBe(count);
      const row = rows.last();
      const trigger = row.getByTestId("thread-menu");
      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();
      const menu = row.getByRole("menu");
      await menu.waitFor({ state: "visible" });
      const footer = (await rail.locator("footer.rail-foot").boundingBox())!;
      const triggerBox = (await trigger.boundingBox())!;
      const menuBox = (await menu.boundingBox())!;
      const items = await menu.getByRole("menuitem").all();
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        if (scrolls) {
          await item.evaluate((button) => {
            const list = button.closest<HTMLElement>('[role="menu"]')!;
            list.scrollTop +=
              button.getBoundingClientRect().top -
              list.getBoundingClientRect().top -
              list.clientTop;
          });
        }
        const label = await item.textContent();
        const box = (await item.boundingBox())!;
        expect(box.x, `${label}: left edge`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, `${label}: right edge`).toBeLessThanOrEqual(width);
        expect(box.y, `${label}: top edge`).toBeGreaterThanOrEqual(0);
        expect(
          box.y + box.height,
          `${label}: bottom edge clears the rail footer`,
        ).toBeLessThanOrEqual(footer.y);
        expect(box.y + box.height, `${label}: bottom edge`).toBeLessThanOrEqual(height);
        expect(box.y, `${label}: visible inside the menu`).toBeGreaterThanOrEqual(menuBox.y);
        expect(box.y + box.height, `${label}: visible inside the menu`).toBeLessThanOrEqual(
          menuBox.y + menuBox.height,
        );
      }
      expect(
        menuBox.y + menuBox.height,
        "menu opens above the last conversation's trigger",
      ).toBeLessThanOrEqual(triggerBox.y);
      expect(
        Math.abs(menuBox.x + menuBox.width - triggerBox.x - triggerBox.width),
        "menu's right edge aligns to its trigger",
      ).toBeLessThanOrEqual(1);
      if (scrolls) {
        const scroll = await menu.evaluate((element) => ({
          top: element.scrollTop,
          overflow: getComputedStyle(element).overflowY,
        }));
        expect(scroll.overflow).toBe("auto");
        expect(scroll.top, "last action reached by scrolling inside the menu").toBeGreaterThan(0);
        expect(menuBox.height, "menu height is capped by the room above the trigger").toBeCloseTo(
          triggerBox.y - 2,
        );
      } else if (process.env.UI925R2_SHOTS) {
        await page.screenshot({
          path: join(process.env.UI925R2_SHOTS, `menu-last-row-${width}.png`),
        });
      }
      expect(watched.errors).toEqual([]);
      expect(watched.violations).toEqual([]);
      expect(watched.elsewhere).toEqual([]);
    } finally {
      await watched.context.close();
    }
  },
  60_000,
);
