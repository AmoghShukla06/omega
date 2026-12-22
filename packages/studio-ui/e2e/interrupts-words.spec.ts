// Interrupts and conversations in a person's words (Chromium, the BUILT omega dev, the Studio fixture's approval-pair;
// scripted, no model): the header count keeps its space and says which conversations it counts; Home shows one Waiting
// row per conversation; a draft is a draft; a rejection reads Rejected in the conversations list and says what it
// cancelled; at 390 the last line of the story clears the bar.
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("interrupts and conversations read in words", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => { ws = await workspace("interrupts-words"); dev = await startDev(ws.project, ws.env); browser = await launchEngine("chromium", ws.env); }, 120_000);
  afterAll(async () => { killAllDevServers(); await browser?.close(); if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true }); }, 60_000);

  for (const [name, width, height] of [["1440", 1440, 900], ["390", 390, 844]] as const) {
    it(`at ${name}: the count, one Waiting row, a draft, Rejected in the list, and what the rejection cancelled`, async () => {
      const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "approval-pair" });
      const run = await dev.api<{ id: string }>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { order: `W-${name}` } });
      const watched = await watchedContext(browser, { viewport: { width, height }, ...(width < 600 ? { hasTouch: true, isMobile: true } : {}) });
      try {
        const page = await watched.context.newPage();
        await page.goto(dev.link);
        await page.waitForSelector('[data-testid="entries-home"]');
        // Home: this conversation's two questions are one row, with their number.
        await page.waitForSelector('[data-testid="home-waiting-row"]');
        const rows = await page.locator('[data-testid="home-waiting-row"]').allInnerTexts();
        const mine = rows.filter((row) => row.includes("Approval pair has 2 questions waiting for you"));
        expect(mine.length, "a row for the conversation, counting both questions").toBeGreaterThanOrEqual(1);
        expect(rows.filter((row) => row.includes("Approval pair needs your approval")), "no row per question").toEqual([]);
        const badge = page.locator('[data-testid="waiting-badge"]');
        expect(await badge.getAttribute("aria-label")).toMatch(/waiting for you in all conversations$/);
        if (width >= 600) expect((await badge.innerText()).replace(/\s+/g, " ")).toMatch(/^\d+ waiting for you$/);
        await page.evaluate(([id, t]) => { window.location.hash = `#/t/${encodeURIComponent(t)}?run=${encodeURIComponent(id)}`; }, [run.id, thread.id] as const);
        await page.waitForSelector('[data-testid="decision"]');
        await page.waitForTimeout(1200);
        // A draft is a draft.
        await page.locator('[data-testid="decision"] [data-testid="decision-reason"]').first().fill("Over the limit");
        const other = await page.locator('[data-testid="decision-choice"]:not([aria-current="true"])').first();
        await other.click();
        await page.waitForTimeout(300);
        const line = await page.locator('[data-testid="decisions-waiting"]').innerText();
        expect(line).toContain("Draft, not sent");
        expect(line).not.toContain("Answered");
        // The last line of the story clears the bar under it.
        if (width < 600) {
          await page.locator('[data-testid="story"] .story-scroll').evaluate((box) => { box.scrollTop = box.scrollHeight; });
          const clear = await page.evaluate(() => {
            const box = document.querySelector('[data-testid="story"] .story-scroll')!;
            const bar = document.querySelector('[data-testid="composer-bar"]')!;
            const last = [...box.querySelectorAll("*")].filter((el) => (el as HTMLElement).offsetHeight > 0).map((el) => el.getBoundingClientRect().bottom).reduce((a, b) => Math.max(a, b), 0);
            return last <= bar.getBoundingClientRect().top + 1;
          });
          expect(clear, "the story's last line is above the bar").toBe(true);
        }
        // Reject: the list says Rejected, the other question says what cancelled it.
        await page.locator('[data-testid="decision"] [data-testid="decision-reason"]').first().fill("Not for this order");
        await page.locator('[data-testid="decision"] [data-testid="decision-reject"]').first().click();
        await page.getByRole("button", { name: /Reject and end the run/ }).click();
        // a rejection ends the run refused (counted apart from failed); the turn says so.
        await page.waitForSelector('[data-testid="turn"][data-status="refused"]', { timeout: 30_000 });
        const story = await page.locator('[data-testid="story"]').innerText();
        expect(story).toMatch(/Withdrawn: cancelled when you rejected /);
        await page.locator('[data-testid="turn"]').first().getByTestId("turn-menu").click();
        await page.getByTestId("turn-action-conversations").click();
        await page.locator('[data-testid="threads-rail"][data-open="true"]').waitFor();
        const current = page.locator('[data-testid="thread-row"][data-current="true"]');
        await expect.poll(() => current.getByTestId("thread-status").innerText()).toMatch(/Rejected/);
        expect(await current.getByTestId("thread-status").innerText()).not.toMatch(/Failed/);
      } finally {
        await watched.context.close();
      }
    }, 120_000);
  }
});
