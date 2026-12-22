// JOURNEY-STUDIO step 7, both refusal paths, end to end in Chromium against the BUILT omega dev (the
// `omega init --model echo` agent, keyless and loopback only), at 1440 and at 390. A chat turn runs Input, the agent and
// Output, and ends at step 3.
// Path B: Graph, the map's Output card, Edit output and fork: Can't fork here on open, in a notice box
// (role=status), with Edit <agent> at step 2 (the step before it).
// Path A: back in the chat, ⋯ > History, the turn's Finished point: why it can't be edited, in the same notice box
// (role=status), with Edit <agent> at step 2, which opens that edit. Neither refusal makes a run. Each screen is screenshotted
// (STUDIO_E2E_JOURNEY_SHOTS, default the artifacts directory).

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { artifactsDir, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer } from "./harness.js";
import { initWorkspace, type L5Workspace } from "./l5-support.js";

const SIZES = [{ name: "1440", width: 1440, height: 900 }, { name: "390", width: 390, height: 844 }] as const;
const shotsDir = () => {
  const dir = process.env.STUDIO_E2E_JOURNEY_SHOTS ?? path.join(artifactsDir(), "journey-studio");
  mkdirSync(dir, { recursive: true });
  return dir;
};
const words = async (locator: Locator) => (await locator.innerText()).replace(/\s+/g, " ").trim();
/** The notice box as drawn: a visible border, a tint behind it and room inside. */
const boxed = (locator: Locator) => locator.evaluate((element) => {
  const style = getComputedStyle(element);
  return {
    border: Number.parseFloat(style.borderTopWidth) > 0 && style.borderTopStyle !== "none",
    tint: style.backgroundColor !== "rgba(0, 0, 0, 0)" && style.backgroundColor !== "transparent",
    room: Number.parseFloat(style.paddingLeft) >= 8 && Number.parseFloat(style.paddingTop) >= 6
  };
});
const panelTitle = async (page: Page) => (await page.getByTestId("fork-panel").locator(".panel-title").first().textContent())?.replace(/\s+/g, " ").trim();

describe("JOURNEY-STUDIO step 7: both refusal paths say why in a notice and link the step before (Chromium, built omega dev, echo model)", () => {
  let browser: Browser;
  let made: L5Workspace;
  let dev: DevServer;

  beforeAll(async () => {
    made = await initWorkspace("journey-s7b");
    dev = await startDev(made.project, made.env);
    browser = await launchEngine("chromium", made.env);
  }, 180_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (made !== undefined) await rm(made.dir, { recursive: true, force: true });
  }, 60_000);

  for (const size of SIZES) {
    it(`at ${size.name}: History's Finished point and Edit output and fork both refuse in a notice with Edit the step before it`, async () => {
      const phone = size.width < 600;
      const watched = await watchedContext(browser, {
        viewport: { width: size.width, height: size.height },
        ...(phone ? { hasTouch: true, isMobile: true } : {})
      });
      const page = await watched.context.newPage();
      const shot = (step: string) => page.screenshot({ path: path.join(shotsDir(), `${size.name}-${step}.png`) });
      const asked = `Where is order S7B-${size.name}?`;
      try {
        const idsBefore = new Set(((await dev.api("/studio/v1/runs")).runs as Array<{ id: string }>).map((item) => item.id));
        const runsBefore = idsBefore.size;
        await page.goto(dev.link);
        await page.locator('[data-testid="entries-home"][data-state="ready"]').waitFor();
        await page.locator('[data-testid="agent-card"][data-entry-id="agent"]').getByTestId("card-open").click();
        const input = page.getByTestId("chat-input");
        await input.waitFor();
        await input.fill(asked);
        await page.getByTestId("chat-send").click();
        const answer = page.locator('[data-testid="chat-message"]', { hasText: `Echo: ${asked}` });
        await answer.waitFor({ timeout: 60_000 });
        await expect.poll(() => answer.innerText(), { timeout: 30_000 }).toContain("Done");
        const runs = (await dev.api("/studio/v1/runs")).runs as Array<{ id: string }>;
        expect(runs.length).toBe(runsBefore + 1);
        const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runs.find((item) => !idsBefore.has(item.id))!.id)}`);
        expect(run.checkpoints.at(-1).phase).toBe("finished");
        expect(run.checkpoints.filter((item: { phase: string }) => item.phase !== "finished").length).toBe(3);

        // Path B: Graph, the map's Output card, Edit output and fork at step 3 (refused on open).
        await page.getByRole("button", { name: "Graph", exact: true }).first().click();
        if (phone) await page.getByText("Map", { exact: true }).first().click();
        const card = page.locator('[data-testid="studio-node"][data-node-id="final"]').first();
        await card.waitFor();
        await card.click();
        await page.getByTestId("node-fork-edit").first().click();
        await expect.poll(() => panelTitle(page)).toBe("Fork Edit Output at step 3");
        const panel = page.getByTestId("fork-panel");
        const refusal = panel.getByTestId("fork-refusal");
        await refusal.waitFor();
        expect(await refusal.getAttribute("role")).toBe("status");
        expect(await panel.locator(".cm-content").count(), "no editor on up-front refusal").toBe(0);
        expect(await panel.getByTestId("fork-preview").count(), "no Preview button").toBe(0);
        expect(await panel.getByTestId("fork-copy-edit").count(), "no Copy your edit on up-front refusal").toBe(0);
        expect(await words(refusal)).toContain("Can't fork here: the run ended at this step, so nothing runs after it.");
        expect(await boxed(refusal), "the takeover's refusal is a notice box").toEqual({ border: true, tint: true, room: true });
        expect(await words(panel.getByTestId("fork-step-before"))).toMatch(/^Edit .+ at step 2$/);
        expect(await panel.getByTestId("fork-confirm").count(), "no Fork button").toBe(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "no sideways scroll").toBe(true);
        await shot("s7b-output-refusal");

        // Path A: back in the chat, its ⋯ > History, the turn's Finished point.
        await page.getByTestId("fork-panel").getByTestId("panel-close").first().click();
        await page.getByRole("button", { name: "Chat", exact: true }).first().click();
        await page.getByTestId("chat-input").waitFor();
        await page.getByTestId("chat-menu").click();
        await page.getByTestId("chat-history").click();
        const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
        const finished = drawer.getByTestId("thread-history-checkpoint").filter({ has: page.locator("summary", { hasText: /^Finished/ }) }).first();
        await finished.waitFor();
        await finished.locator("summary").click();
        const reason = finished.getByTestId("thread-history-edit-reason");
        await reason.waitFor();
        expect(await reason.getAttribute("role")).toBe("status");
        expect(await words(reason)).toContain("Edit state is unavailable: the run ended here, so edit the step before it.");
        expect(await boxed(reason), "History's refusal is a notice box").toEqual({ border: true, tint: true, room: true });
        const historyLink = reason.getByTestId("history-step-before");
        await historyLink.waitFor();
        expect(await words(historyLink)).toMatch(/^Edit .+ at step 2$/);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "no sideways scroll").toBe(true);
        await reason.scrollIntoViewIfNeeded();
        await shot("s7b-history-refusal");
        await historyLink.click();
        await expect.poll(() => panelTitle(page), { timeout: 15_000 }).toMatch(/^Fork Edit .+ at step 2$/);
        expect(await drawer.count(), "History closed on the edit it opened").toBe(0);
        await shot("s7b-history-step-before");

        expect((await dev.api("/studio/v1/runs")).runs.length, "neither refusal made a run").toBe(runsBefore + 1);
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.violations, "CSP violations").toEqual([]);
        expect(watched.errors, "page errors").toEqual([]);
      } catch (error) {
        await shot("s7b-zz-failed").catch(() => undefined);
        throw error;
      } finally {
        await watched.context.close();
      }
    }, 300_000);
  }
});
