// JOURNEY-STUDIO: the whole path a new user takes in Studio, end to end in Chromium against the BUILT omega dev,
// keyless and loopback only, at 1440 and at 390 (a phone, touch):
//   1. Home: an empty folder offers Start from a sample; a new agent made with `omega init --model echo` (the offline
//      echo model) shows on Home as an agent card
//   2. Chat: the card's Open shows the agent's chat; a message sent gets the echo model's reply
//   3. Inspect: in Graph, the agent's node opens its step view: what it did, why, and its model call
//   4. Thread history: the chat's ⋯ > History lists the saved points, newest first
//   5. Fork: a saved point's Edit state changes the message, Fork from here makes a branch and Continue runs it: the
//      chat shows the branch, its message as edited and the reply to it (2 / 2), and a next message there is answered
//   6. Compare: two saved points, one per run, picked in History, compare in words
// Each step is screenshotted (STUDIO_E2E_JOURNEY_SHOTS, default the artifacts directory); with STUDIO_E2E_JOURNEY_VIDEO
// set to a directory, each width's walk is recorded there as walk-<width>.webm.

import { mkdirSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { artifactsDir, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type WatchedContext } from "./harness.js";
import { emptyWorkspace, initWorkspace, type L5Workspace } from "./l5-support.js";

const SIZES = [{ name: "1440", width: 1440, height: 900 }, { name: "390", width: 390, height: 844 }] as const;
const shotsDir = () => {
  const dir = process.env.STUDIO_E2E_JOURNEY_SHOTS ?? path.join(artifactsDir(), "journey-studio");
  mkdirSync(dir, { recursive: true });
  return dir;
};
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

function clean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

describe("JOURNEY-STUDIO: build an agent, chat, inspect, history, fork, compare (Chromium, built omega dev, echo model)", () => {
  let browser: Browser;
  let empty: L5Workspace;
  let made: L5Workspace;
  let emptyDev: DevServer;
  let dev: DevServer;

  beforeAll(async () => {
    empty = await emptyWorkspace("journey-empty");
    made = await initWorkspace("journey-init");
    emptyDev = await startDev(empty.project, empty.env);
    dev = await startDev(made.project, made.env);
    browser = await launchEngine("chromium", made.env);
  }, 180_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    for (const ws of [empty, made]) if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  for (const size of SIZES) {
    it(`at ${size.name}: Home, a new agent, chat, inspect a step, history, fork from a saved point, compare`, async () => {
      const video = process.env.STUDIO_E2E_JOURNEY_VIDEO;
      const phone = size.width < 600;
      const watched = await watchedContext(browser, {
        viewport: { width: size.width, height: size.height },
        ...(phone ? { hasTouch: true, isMobile: true } : {}),
        ...(video === undefined ? {} : { recordVideo: { dir: video, size: { width: size.width, height: size.height } } })
      });
      const page = await watched.context.newPage();
      const shot = (step: string) => page.screenshot({ path: path.join(shotsDir(), `${size.name}-${step}.png`) });
      const asked = `Where is my refund for order A-${size.name}1?`;
      const edited = `Where is my refund for order A-${size.name}2?`;
      try {
        // 1. Home in an empty folder: the template path (Start from a sample) comes first.
        await page.goto(emptyDev.link);
        await page.locator('[data-testid="entries-home"][data-state="empty"]').waitFor();
        await page.locator('[data-testid="start-sample"]').waitFor();
        expect(await noSideways(page), "no sideways scroll on the empty Home").toBe(true);
        await shot("01-home-empty");

        // 1b. Home in the folder `omega init` made: the new agent is a card.
        await page.goto(dev.link);
        await page.locator('[data-testid="entries-home"][data-state="ready"]').waitFor();
        const card = page.locator('[data-testid="agent-card"][data-entry-id="agent"]');
        await card.waitFor();
        expect(await card.innerText()).toContain("Desk helper");
        expect(await noSideways(page), "no sideways scroll on Home").toBe(true);
        await shot("02-home-agent");

        // 2. Chat: Open shows the agent's chat; the echo model answers.
        await card.getByTestId("card-open").click();
        const input = page.getByTestId("chat-input");
        await input.waitFor();
        await shot("03-chat-open");
        await input.fill(asked);
        await page.getByTestId("chat-send").click();
        await page.locator('[data-testid="chat-message"]', { hasText: `Echo: ${asked}` }).waitFor({ timeout: 60_000 });
        await expect.poll(() => page.locator('[data-testid="chat-message"]', { hasText: `Echo: ${asked}` }).innerText(), { timeout: 30_000 }).toContain("Done");
        expect(await noSideways(page), "no sideways scroll in the chat").toBe(true);
        await shot("04-chat-reply");

        // 3. Inspect a step: Graph, the turn's steps, then the agent's step opens its step view.
        await page.getByRole("button", { name: "Graph", exact: true }).first().click();
        const group = page.getByTestId("steps-group").first();
        await group.waitFor();
        const row = page.locator('[data-testid="step-row"][data-kind="step"][data-step-node="desk-helper"] .step-main').last();
        // The group may open by itself as the run finishes loading: click its toggle only while it is still closed.
        for (let attempt = 0; attempt < 5 && !(await row.isVisible()); attempt += 1) {
          if (await group.getAttribute("data-open") !== "true") await group.getByTestId("steps-toggle").click();
          await row.waitFor({ timeout: 3_000 }).catch(() => undefined);
        }
        await row.waitFor();
        await shot("05-graph-steps");
        await row.click();
        const view = page.getByTestId("step-view");
        await view.waitFor();
        await expect.poll(() => view.innerText()).toContain("What it did");
        expect(await view.innerText()).toContain(`Echo: ${asked}`);
        expect(await noSideways(page), "no sideways scroll in the step view").toBe(true);
        await shot("06-inspect-step");
        await page.getByRole("button", { name: "Chat", exact: true }).first().click();
        await input.waitFor();

        // 4. Thread history: the chat's ⋯ > History, saved points newest first.
        await page.getByTestId("chat-menu").click();
        await page.getByTestId("chat-history").click();
        const history = page.getByRole("dialog", { name: "Thread state history", exact: true });
        await history.waitFor();
        await expect.poll(() => history.innerText()).toContain("Saved points, newest first");
        await expect.poll(() => history.getByTestId("thread-history-checkpoint").count()).toBe(4);
        expect(await noSideways(page), "no sideways scroll in History").toBe(true);
        await shot("07-thread-history");

        // 5. Fork from a saved point: the point after Input, its message edited, Fork from here, Continue.
        await history.getByText("Step 1 of 3", { exact: false }).click();
        await history.getByLabel("Edit state of Turn 1, step 1", { exact: true }).click();
        await page.getByTestId("state-form").waitFor();
        await page.getByTestId("state-field-message").fill(edited);
        await shot("08-edit-state");
        await page.getByTestId("edit-state-save").click();
        await page.getByTestId("edit-state-result").waitFor();
        await shot("09-forked");
        await page.getByTestId("edit-state-continue").click();
        const reply = page.locator('[data-testid="chat-message"]', { hasText: `Echo: ${edited}` });
        await reply.waitFor({ timeout: 60_000 });
        await expect.poll(() => reply.innerText(), { timeout: 30_000 }).toContain("Done");
        expect(await noSideways(page), "no sideways scroll after the fork").toBe(true);
        await shot("10-fork-ran");
        // The branch reads as what ran: the message as edited, then the reply to it, the second of two.
        const said = (await page.getByTestId("chat-message").allInnerTexts()).map((text) => text.split("\n")[0]!.trim());
        expect(said, "the branch shows its edited message and its reply").toEqual([edited, `Echo: ${edited}`]);
        expect(await reply.innerText()).toMatch(/2\s*\/\s*2/);
        // The branch goes on: a next message there is answered after the edited one.
        await input.fill("And when does it arrive?");
        await page.getByTestId("chat-send").click();
        const next = page.locator('[data-testid="chat-message"]', { hasText: "Echo: And when does it arrive?" });
        await next.waitFor({ timeout: 60_000 });
        await expect.poll(() => next.innerText(), { timeout: 30_000 }).toContain("Done");
        const goesOn = (await page.getByTestId("chat-message").allInnerTexts()).map((text) => text.split("\n")[0]!.trim());
        expect(goesOn).toEqual([edited, `Echo: ${edited}`, "And when does it arrive?", "Echo: And when does it arrive?"]);
        await shot("10b-branch-goes-on");

        // 6. Compare: in History, the finished point of each run, then Compare.
        await page.getByTestId("chat-menu").click();
        await page.getByTestId("chat-history").click();
        await history.waitFor();
        await expect.poll(() => history.getByTestId("thread-history-checkpoint").count()).toBe(12);
        await shot("11-history-two-runs");
        const points = history.getByTestId("thread-history-checkpoint");
        const compareOf = history.getByTestId("thread-history-compare");
        await points.nth(4).click();
        await compareOf.nth(4).click();
        await expect.poll(() => history.getByTestId("history-compare-status").innerText()).toContain("1 of 2 picked");
        // Newest first: the follow-up turn (4 points), the branch's turn 1 (4), then the original's turn 1 (its finished point is 8).
        await points.nth(8).click();
        await compareOf.nth(8).click();
        const compare = page.getByRole("dialog", { name: "Compare saved points", exact: true });
        await compare.waitFor();
        await compare.getByTestId("checkpoint-compare-words").waitFor();
        // The step names come with the entry's graph: wait for them rather than read the words once.
        await expect.poll(() => compare.getByTestId("checkpoint-compare-words").innerText()).toContain("Step 'Output'");
        const words = await compare.getByTestId("checkpoint-compare-words").innerText();
        expect(words).toMatch(/^\d+ fields? changed$/m);
        expect(words).toContain(asked);
        expect(words).toContain(edited);
        expect(words).not.toMatch(/run_[0-9a-f]{6}|trace_[0-9a-f]{6}|thread_[0-9a-f]{6}/);
        // Each step is named as the map and History name it: the output step is Output (its id is final).
        expect(words).toContain("Step 'Output'");
        expect(words).not.toContain("Step 'Final'");
        expect(await noSideways(page), "no sideways scroll in Compare").toBe(true);
        await shot("12-compare");
        clean(watched);
      } catch (error) {
        await shot("zz-failed").catch(() => undefined);
        throw error;
      } finally {
        await watched.context.close();
        const recorded = video === undefined ? undefined : await page.video()?.path();
        if (video !== undefined && recorded !== undefined) renameSync(recorded, path.join(video, `walk-${size.name}.webm`));
      }
    }, 240_000);
  }
});
