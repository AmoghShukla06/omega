// JOURNEY-STUDIO step 7: try to fork where a finished run ended and get the refusal, end to end in Chromium
// against the BUILT omega dev (the `omega init --model echo` agent, keyless and loopback only), at 1440 and at 390.
// A chat turn runs Input, the agent and Output; Graph, the map's Output card, Edit output and fork:
// the page refuses on open (Can't fork here, why, and links Edit <agent> at step 2, with no editor or Fork button); the
// link opens that edit. The run's last saved point is its finished checkpoint, and the refusal makes no run. Each
// width's refusal is screenshotted (STUDIO_E2E_JOURNEY_SHOTS, default the artifacts directory).

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { artifactsDir, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer } from "./harness.js";
import { initWorkspace, type L5Workspace } from "./l5-support.js";

const SIZES = [{ name: "1440", width: 1440, height: 900 }, { name: "390", width: 390, height: 844 }] as const;
const shotsDir = () => {
  const dir = process.env.STUDIO_E2E_JOURNEY_SHOTS ?? path.join(artifactsDir(), "journey-studio");
  mkdirSync(dir, { recursive: true });
  return dir;
};

describe("JOURNEY-STUDIO step 7: a fork where a finished run ended is refused, with the step before it (Chromium, built omega dev, echo model)", () => {
  let browser: Browser;
  let made: L5Workspace;
  let dev: DevServer;

  beforeAll(async () => {
    made = await initWorkspace("journey-s7");
    dev = await startDev(made.project, made.env);
    browser = await launchEngine("chromium", made.env);
  }, 180_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (made !== undefined) await rm(made.dir, { recursive: true, force: true });
  }, 60_000);

  for (const size of SIZES) {
    it(`at ${size.name}: Edit output and fork at the last step refuses on open with Edit the step before it`, async () => {
      const phone = size.width < 600;
      const watched = await watchedContext(browser, {
        viewport: { width: size.width, height: size.height },
        ...(phone ? { hasTouch: true, isMobile: true } : {})
      });
      const page = await watched.context.newPage();
      const shot = (step: string) => page.screenshot({ path: path.join(shotsDir(), `${size.name}-${step}.png`) });
      const asked = `Where is order S7-${size.name}?`;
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

        // The run ended at its finished checkpoint (History's Finished point gives the reason it can't be edited).
        const made = runs.find((item) => !idsBefore.has(item.id))!;
        const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(made.id)}`);
        const finished = run.checkpoints.at(-1);
        expect(finished.phase).toBe("finished");

        // Graph, the map's Output card (its id is final), then its Edit output and fork: step 3, the step the run ended in.
        expect(run.checkpoints.filter((item: { phase: string }) => item.phase !== "finished").length).toBe(3);
        await page.getByRole("button", { name: "Graph", exact: true }).first().click();
        if (phone) await page.getByText("Map", { exact: true }).first().click();
        const card = page.locator('[data-testid="studio-node"][data-node-id="final"]').first();
        await card.waitFor();
        await card.click();
        await page.getByTestId("node-fork-edit").first().click();
        const panel = page.getByTestId("fork-panel");
        await expect.poll(async () => (await panel.locator(".panel-title").first().textContent())?.replace(/\s+/g, " ").trim()).toBe("Fork Edit Output at step 3");

        const refusal = panel.getByTestId("fork-refusal");
        await refusal.waitFor();
        expect(await refusal.getAttribute("role")).toBe("status");
        expect(await panel.locator(".cm-content").count(), "no editor on up-front refusal").toBe(0);
        expect(await panel.getByTestId("fork-preview").count(), "no Preview button").toBe(0);
        expect(await panel.getByTestId("fork-copy-edit").count(), "no Copy your edit on up-front refusal").toBe(0);
        const said = (await refusal.innerText()).replace(/\s+/g, " ").trim();
        expect(said).toContain("Can't fork here: the run ended at this step, so nothing runs after it.");
        expect(said).toContain("Edit the step before it:");
        expect(await panel.getByTestId("fork-confirm").count(), "no Fork button").toBe(0);
        const before = panel.getByTestId("fork-step-before");
        expect((await before.innerText()).replace(/\s+/g, " ").trim()).toMatch(/^Edit .+ at step 2$/);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "no sideways scroll").toBe(true);
        await shot("s7-refusal");

        // The link opens the step before it, editing the node that finished there.
        await before.click();
        await expect.poll(async () => (await page.getByTestId("fork-panel").locator(".panel-title").first().textContent())?.replace(/\s+/g, " ").trim())
          .toMatch(/^Fork Edit .+ at step 2$/);
        await shot("s7-step-before");
        expect((await dev.api("/studio/v1/runs")).runs.length, "the refusal made no run").toBe(runsBefore + 1);
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.violations, "CSP violations").toEqual([]);
        expect(watched.errors, "page errors").toEqual([]);
      } catch (error) {
        await shot("s7-zz-failed").catch(() => undefined);
        throw error;
      } finally {
        await watched.context.close();
      }
    }, 240_000);
  }
});
