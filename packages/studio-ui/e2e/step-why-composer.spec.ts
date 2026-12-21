// Step panel Why vs the composer (JOURNEY-STUDIO step 4), in Chromium against the BUILT omega dev, keyless and
// loopback only. A chat's Graph opens the agent's step; its step panel holds What it did, Why and What it used, with the
// composer under the panel. At 390 x 844 (a phone, touch) the panel opens with the Why heading and its first line on
// screen above the composer, the whole Why section scrolls into the panel's view clear of the composer (no point of it
// lies under the composer), and the composer stays on screen to send from. At 1440 x 900 the same holds.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, type DevServer } from "./harness.js";
import { initWorkspace, type L5Workspace } from "./l5-support.js";

const SIZES = [{ name: "390", width: 390, height: 844 }, { name: "1440", width: 1440, height: 900 }] as const;

interface Box { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number }
interface Layout {
  readonly why: Box;
  readonly composer: Box;
  readonly panel: Box;
  readonly viewport: { readonly width: number; readonly height: number };
  /** What the page draws on top at points across the Why section: true where that is the Why section itself. */
  readonly whyOnTop: readonly boolean[];
}

/** Scrolls the Why section into its panel's view (as a reader does), then reads where it, the panel and the composer are. */
async function layout(page: Page): Promise<Layout> {
  await page.getByTestId("step-why").evaluate((why) => why.scrollIntoView({ block: "end", inline: "nearest" }));
  await page.waitForTimeout(100);
  return page.evaluate(() => {
    const box = (el: Element): Box => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
    const why = document.querySelector('[data-testid="step-why"]')!;
    const composer = document.querySelector(".story-pane form.composer")!;
    const panel = why.closest(".story-replaced") ?? why.closest('[data-testid="step-view"]')!;
    const w = why.getBoundingClientRect();
    const points: Array<[number, number]> = [];
    for (const fy of [0.1, 0.5, 0.9]) for (const fx of [0.1, 0.5, 0.9]) points.push([w.left + w.width * fx, w.top + w.height * fy]);
    const whyOnTop = points.map(([x, y]) => { const hit = document.elementFromPoint(x, y); return hit !== null && why.contains(hit); });
    return { why: box(why), composer: box(composer), panel: box(panel), viewport: { width: window.innerWidth, height: window.innerHeight }, whyOnTop };
  });
}

const intersects = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

describe("Step panel: the Why section is clear of the composer (Chromium, built omega dev, echo model)", () => {
  let browser: Browser;
  let made: L5Workspace;
  let dev: DevServer;

  beforeAll(async () => {
    made = await initWorkspace("step-why-composer");
    dev = await startDev(made.project, made.env);
    browser = await launchEngine("chromium", made.env);
  }, 180_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (made !== undefined) await rm(made.dir, { recursive: true, force: true });
  }, 60_000);

  for (const size of SIZES) {
    it(`at ${size.name}: the step panel's Why scrolls into view clear of the composer, and the composer stays reachable`, async () => {
      const phone = size.width < 600;
      const watched = await watchedContext(browser, { viewport: { width: size.width, height: size.height }, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
      const page = await watched.context.newPage();
      const asked = `Where is my order B-${size.name}?`;
      try {
        await page.goto(dev.link);
        const card = page.locator('[data-testid="agent-card"][data-entry-id="agent"]');
        await card.waitFor();
        await card.getByTestId("card-open").click();
        const input = page.getByTestId("chat-input");
        await input.waitFor();
        await input.fill(asked);
        await page.getByTestId("chat-send").click();
        await expect.poll(() => page.locator('[data-testid="chat-message"]', { hasText: `Echo: ${asked}` }).innerText(), { timeout: 60_000 }).toContain("Done");

        // Graph, the turn's steps, then the agent's step: its step panel.
        await page.getByRole("button", { name: "Graph", exact: true }).first().click();
        const group = page.getByTestId("steps-group").first();
        await group.waitFor();
        const row = page.locator('[data-testid="step-row"][data-kind="step"][data-step-node="desk-helper"] .step-main').last();
        for (let attempt = 0; attempt < 5 && !(await row.isVisible()); attempt += 1) {
          if (await group.getAttribute("data-open") !== "true") await group.getByTestId("steps-toggle").click();
          await row.waitFor({ timeout: 3_000 }).catch(() => undefined);
        }
        await row.click();
        const view = page.getByTestId("step-view");
        await view.waitFor();
        await expect.poll(() => view.innerText()).toContain("What it did");
        await page.getByTestId("step-why").waitFor();
        await page.locator(".story-pane form.composer").waitFor();

        // As the panel opens (nothing scrolled): the Why heading and the first line of what it says are on screen, drawn on top,
        // and clear of the composer, so the step's explanation is not hidden behind the composer.
        const opened = await page.evaluate(() => {
          const composer = document.querySelector(".story-pane form.composer")!.getBoundingClientRect();
          return ['[data-testid="step-why"] .step-view-part-title', '[data-testid="step-why"] .step-view-said .step-view-text'].map((selector) => {
            const el = document.querySelector(selector);
            if (el === null) return { selector, shown: false, clear: false };
            // Its first line (a paragraph's lower lines may run on below the panel's view, to be scrolled to).
            const range = document.createRange();
            range.selectNodeContents(el);
            const r = range.getClientRects()[0] ?? el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + Math.min(8, r.width / 2), r.top + r.height / 2);
            return { selector, shown: r.bottom <= window.innerHeight && hit !== null && el.contains(hit), clear: r.bottom <= composer.top + 1 };
          });
        });
        for (const line of opened) {
          expect(line.shown, `${line.selector} is on screen as the panel opens: ${JSON.stringify(opened)}`).toBe(true);
          expect(line.clear, `${line.selector} is above the composer as the panel opens: ${JSON.stringify(opened)}`).toBe(true);
        }

        const seen = await layout(page);
        const where = JSON.stringify(seen);
        // The Why section is on screen, inside the panel's view, and no part of it is under the composer.
        expect(seen.why.top, `Why starts on screen: ${where}`).toBeGreaterThanOrEqual(0);
        expect(seen.why.bottom, `Why ends inside the panel's view: ${where}`).toBeLessThanOrEqual(seen.panel.bottom + 1);
        expect(intersects(seen.why, seen.composer), `Why and the composer do not overlap: ${where}`).toBe(false);
        expect(seen.whyOnTop.every(Boolean), `nothing is drawn over the Why section: ${where}`).toBe(true);
        // The composer stays reachable: on screen, below the panel, with its box there to type in.
        expect(seen.composer.bottom, `the composer is on screen: ${where}`).toBeLessThanOrEqual(seen.viewport.height + 1);
        expect(seen.composer.top, `the composer sits under the panel: ${where}`).toBeGreaterThanOrEqual(seen.panel.bottom - 1);
        await page.locator(".story-pane form.composer :is(textarea, input)").first().focus();
        expect(await page.evaluate(() => document.activeElement?.closest(".story-pane form.composer") !== null), "the composer takes focus").toBe(true);
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.errors, "page errors").toEqual([]);
      } finally {
        await watched.context.close();
      }
    }, 240_000);
  }
});
