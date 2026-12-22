// U2 (STUDIO-10X S1): the conversation story, end to end, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one
// per run) against the BUILT `omega dev` as an OS process with a temp HOME/XDG (harness.ts). Scripted: the fixture's
// keyless function models (deterministic). Every non-loopback request is aborted and recorded (there must be none), and
// so is every CSP violation and page error.
//
//   K1   a one-text agent: the composer has focus, type, Enter; the answer is on screen with no click (rules 1 and 12)
//   K2   a write_file decision inline: "What led here" quotes the input; Tab to a field, edit, Esc, `a`; the card folds
//        to "Approved by you · write_file · … · content edited", the wait is its own step row, and the file holds the edit
//   K5   a failed step: the failure card, Retry this step previewed from the dry run, Enter; the retry is version 2 of the
//        turn ("Replay after step N"), reusing every earlier step with no new calls for them
//        decided in another window; reading levels (d) kept per agent across a reload; Raw is the only level with ids
//   P10  at 390: no horizontal scroll in any state; Send and Approve work; the map opens full-screen and comes back,
//        the same map each time (edges drawn in every frame a card shows), with focus on the way back, the
//        composer still holding what was typed and a scrolled-up reader where they were
//
// Evidence: screenshots at 1440 and 390, light and dark, in `.omega/studio-10x/s1-u2/`, and `u2-<engine>.json` with the
// calm counts of every state.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S, showOptional, toggleStepRaw } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { axeSerious, evidenceDir, filledButtons, idsInStory, shoot, smallTargets } from "./u2-support.js";

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const NOTE = "Customer asked for a refund.\nPlease include order A-1001.\nKeep the original wording.";
const EDITED = "Customer asked for a refund of order A-1001.\nPlease include the carrier note.\nKeep the original wording.";

describe.each(e2eEngines())("U2 the conversation story in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let outbox: string;
  const calm: Record<string, unknown> = {};

  beforeAll(async () => {
    ws = await workspace(`u2-${engine}`);
    outbox = path.join(ws.dir, "outbox");
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: outbox });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    writeFileSync(path.join(evidenceDir(), `u2-${engine}.json`), `${JSON.stringify(calm, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(hash: string, width = 1440): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width, height: width === 390 ? 844 : 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, hash);
    await page.waitForSelector('[data-testid="story"]');
    return { watched, page };
  }

  /** The calm checks every state is held to; the counts go to the evidence file. */
  async function calmState(page: Page, watched: WatchedContext, name: string): Promise<void> {
    const filled = await filledButtons(page);
    expect(filled.length, `${name}: one filled button at most`).toBeLessThanOrEqual(1);
    expect(await idsInStory(page), `${name}: ids in the story`).toEqual([]);
    expect((await smallTargets(page)).map((target) => target.split(" ")[0]), `${name}: targets under 24×24`).toEqual([]);
    expect(await axeSerious(page), `${name}: axe (serious or critical)`).toEqual([]);
    const narrow = await shoot(page, engine, name, watched);
    expect(narrow, `${name}: scrollWidth at 390`).toBeLessThanOrEqual(390);
    calm[name] = { filled, narrowScrollWidth: narrow };
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  it("K1: a one-text agent answers on screen with no click; the composer keeps its place; d cycles the reading levels", async () => {
    const { watched, page } = await openPage("#/e/router");
    await page.waitForSelector('[data-testid="story-empty"]');
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("composer-message");
    await calmState(page, watched, "new-conversation");
    await page.keyboard.type("Where is my order A-1001?");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: 30_000 });
    // Rules 1 and 12: the answer is on screen with no click, and it is the answer, never a runtime record.
    const answer = await page.locator('[data-testid="answer"]').innerText();
    expect(answer.includes("fast"), "the answer is on screen").toBe(true);
    for (const word of ["agentId", "learningItems", "memoriesWritten", "workflow_run_"]) expect(answer.includes(word), `no ${word} in the answer`).toBe(false);
    expect(await page.locator('[data-testid="turn-input"]').innerText() === "Where is my order A-1001?", "the turn shows the message sent").toBe(true);
    // The conversation is named by its first message, never "Thread N".
    const threadId = decodeURIComponent(new URL(page.url()).hash.match(/^#\/t\/([^?]+)/)![1]!);
    expect((await dev.api(`/studio/v1/threads/${encodeURIComponent(threadId)}`)).name).toBe("Where is my order A-1001?");
    // After the turn the composer has focus again, for the next message; Esc leaves it for the story's single keys.
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("composer-message");
    await page.keyboard.press("Escape");
    await calmState(page, watched, "answer");
    // ⋯ lists only what the loop does not need (the turn's own items, then, after a divider, what the workspace keeps off the
    // page at rest: calm rule 14); Esc closes it.
    await page.locator('[data-testid="turn-menu"]').click();
    const items = (await page.locator('.turn-menu-list [role="menuitem"]').allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
    const own = ["Copy answer", "Copy local access link", "Run record", "Timing", "Share…", "Run this turn again", "Export turn", "Show every step", "Show raw events"];
    const at = own.map((label) => items.findIndex((text) => text.split(" d")[0] === label));
    expect(at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1]!)), `the turn's own items, in order: ${items.join(" | ")}`).toBe(true);
    expect(/^Show chats/.test(items.at(-1) ?? ""), "the last item shows chats").toBe(true);
    // Run settings sit in the composer's footer (§6.4), never in ⋯.
    expect(items.some((text) => text.startsWith("Run settings"))).toBe(false);
    expect(await page.locator('[data-testid="run-settings-open"]').isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    expect(await page.locator('.turn-menu-list').count()).toBe(0);
    // Why? opens the step view in the story's column, the map beside it: what the step did, why, what it used, in words;
    // no ids and no runtime fields until Show raw events. At 1280 nothing scrolls sideways; Esc goes back to the story.
    await page.locator('[data-testid="turn-why"]').click();
    await page.waitForSelector('[data-testid="step-view"]');
    expect(await page.locator('[data-testid="story-scroll"], .story-scroll').first().isVisible()).toBe(false);
    expect(await page.locator('[data-testid="node-panel"]').count(), "no third column").toBe(0);
    const stepText = await page.locator('[data-testid="step-view"]').innerText();
    for (const word of ["agentId", "sessionId", "traceId", "learningItems", "memoriesWritten", "workflow_run_", "thread_", "trace_"]) {
      expect(stepText.includes(word), `no ${word} in the step view`).toBe(false);
    }
    expect(stepText.includes("What it did"), "the step view says what it did").toBe(true);
    expect(/^Turn 1( of \d+ \((older|latest)\))? · step \d+ of \d+$/.test(await page.locator('[data-testid="step-view-where"]').innerText()), "the step view names where it is").toBe(true);
    await toggleStepRaw(page);
    expect((await page.locator('[data-testid="step-view-raw"]').innerText()).includes('"nodeId"'), "raw shows the runtime fields").toBe(true);
    expect(await page.locator('[data-testid="composer-message"]').isVisible(), "the composer stays under the step view").toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "scrollWidth at 1280 with the step view open").toBeLessThanOrEqual(1280);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-testid="step-view-title"]').focus();
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="step-view"]', { state: "detached" });
    await page.waitForSelector('[data-testid="answer"]');
    await page.keyboard.press("d");
    await page.waitForSelector('[data-testid="story"][data-level="steps"] [data-testid="step-detail"]');
    await calmState(page, watched, "level-steps");
    await page.keyboard.press("d");
    await page.waitForSelector('[data-testid="raw-events"]');
    await expect.poll(async () => (await page.locator('[data-testid="raw-list"]').innerText()).includes("workflow.step.finished"), { message: "raw events list a finished step" }).toBe(true);
    expect((await page.locator('[data-testid="raw-events"]').innerText()).includes(runIdOf(page)), "raw events show the run id").toBe(true);
    await shoot(page, engine, "level-raw", watched);
    // Kept per agent in this browser: a reload opens on Raw.
    await page.reload();
    await page.waitForSelector('[data-testid="story"][data-level="raw"]');
    // The composer takes focus once it is ready; Esc leaves it, so the story's single keys work.
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("composer-message");
    await page.keyboard.press("Escape");
    await page.keyboard.press("d");
    await page.waitForSelector('[data-testid="story"][data-level="answers"]');
    await finish(watched);
  }, 120_000);

  it("K2: a write_file decision sits inline with what led here; an edit and `a` approve it; the card folds and the file holds the edit", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await page.locator(S.field("/note")).fill(NOTE);
    await page.locator(S.field("/file")).fill("ticket-42.txt");
    // Every element that takes focus from the Run press on, in order.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { focusSeen: string[] }).focusSeen = seen;
      document.addEventListener("focusin", (event) => {
        const target = event.target as HTMLElement;
        seen.push(target.getAttribute("data-field") !== null ? `field ${target.getAttribute("data-field")}` : target.getAttribute("data-testid") ?? target.tagName.toLowerCase());
      }, true);
    });
    await page.locator(S.runSubmit).click();
    const card = page.locator('[data-testid="decision"][data-kind="tool"]');
    await card.waitFor({ timeout: 30_000 });
    // The card takes focus; it says who asks and why, quotes what led here, and is the only filled button.
    // It takes focus once the story is still (story/reader-input.ts, read per animation frame): room for a busy machine.
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")), { timeout: 10_000 }).toBe("decision");
    // The form just sent never takes focus back while it folds: a field holding it then kept it from the card, which
    // never takes focus from a field, so a card that came before the fold never took focus (Firefox full suites).
    const focusSeen = await page.evaluate(() => (window as unknown as { focusSeen: string[] }).focusSeen);
    expect(focusSeen.filter((item) => item.startsWith("field ")), `focus after Run: ${focusSeen.join(", ")}`).toEqual([]);
    // Fields are quoted once: `file “ticket-42.txt”`, never `file “ticket-42.txt””`.
    const led = await card.locator('[data-testid="decision-led"]').innerText();
    expect(led.replace(/\s+/g, " ").includes(`note “${NOTE.replace(/\n/g, " ")}”`), "the card quotes the note").toBe(true);
    expect(led.includes("file “ticket-42.txt”"), "the card quotes the file").toBe(true);
    expect(/[”"]{2}/.test(led), "no field is quoted twice").toBe(false);
    expect(/^Waiting for you · /.test(await card.locator(".decision-wait").innerText()), "the card says it waits for you").toBe(true);
    expect((await filledButtons(page)).join("\n") === "Approve", "Approve is the one filled button").toBe(true);
    expect((await page.locator('[data-testid="composer-bar"][data-phase="waiting"]').innerText()).includes("waiting for your decision above"), "the composer says it waits for the decision").toBe(true);
    // The step that waits says so itself; a wait row is the person's time, once decided.
    expect(await page.locator('[data-testid="step-row"][data-kind="step"][data-step-node="assist"][data-status="waiting"]').count()).toBe(1);
    expect(await page.locator('[data-testid="step-row"][data-kind="wait"]').count()).toBe(0);
    expect(existsSync(path.join(outbox, "writes.log"))).toBe(false);
    await calmState(page, watched, "decision-write-file");
    // K2: Tab to the field, type, Esc back to the card, then Approve by keyboard (write_file is destructive, so `a`
    // does nothing on its card, item 438: the focused Approve button takes Enter).
    // Editing is its own choice: Edit arguments, by keyboard, opens the form.
    await card.locator('[data-testid="tool-edit"]').focus();
    await page.keyboard.press("Enter");
    await card.locator(S.field("/content")).focus();
    await card.locator(S.field("/content")).selectText();
    await page.keyboard.type(EDITED);
    await expect.poll(async () => (await card.locator('[data-testid="tool-edited"]').innerText()).includes("content"), { message: "the card says the content was edited" }).toBe(true);
    await page.keyboard.press("Escape");
    await card.locator('[data-testid="decision-approve"]').focus();
    await page.keyboard.press("Enter");
    const decided = page.locator('[data-testid="decided"]');
    await decided.waitFor({ timeout: 20_000 });
    await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: 30_000 });
    const line = await decided.locator("span").first().innerText();
    expect(/^Approved by you · write_file · .+ · content edited$/.test(line), "the folded card says who approved what, edited").toBe(true);
    expect(await decided.locator('[data-testid="decided-receipt"]').innerText() === "run details", "the receipt links the run details").toBe(true);
    expect(await decided.getAttribute("data-elsewhere")).toBe("false");
    expect(readFileSync(path.join(outbox, "ticket-42.txt"), "utf8")).toBe(EDITED);
    expect(readFileSync(path.join(outbox, "writes.log"), "utf8").split("\n").filter(Boolean)).toEqual(["ticket-42.txt"]);
    // Once done the steps fold to one line; open, the wait is its own row before the step that asked. The answer is what
    // the last tool returned.
    expect(await page.locator('[data-testid="steps-group"]').getAttribute("data-open")).toBe("false");
    await page.locator('[data-testid="steps-toggle"]').click();
    const rows = await page.locator('[data-testid="step-row"]').evaluateAll((items) => items.map((item) => `${item.getAttribute("data-kind")}:${item.getAttribute("data-step-node")}`));
    expect(rows).toEqual(["wait:assist", "step:assist", "step:export", "step:sync"]);
    const wait = page.locator('[data-testid="step-row"][data-kind="wait"]');
    expect((await wait.innerText()).includes("Approved by you"), "the wait row says it was approved").toBe(true);
    // Decided, the row is a quiet record, no longer amber: the mark is the decision's colour.
    expect(await wait.getAttribute("data-decision")).toBe("approve");
    const tint = await wait.evaluate((row) => {
      const probe = document.createElement("span");
      probe.style.background = "var(--warning-soft)";
      row.appendChild(probe);
      const warning = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return { row: getComputedStyle(row.querySelector(".step-main")!).backgroundColor, warning };
    });
    expect(tint.row).not.toBe(tint.warning);
    expect((await page.locator('[data-testid="answer"]').innerText()).includes("synced"), "the answer is what the last tool returned").toBe(true);
    await calmState(page, watched, "decided-and-answered");
    await finish(watched);
  }, 120_000);

  it("K5: a failed step shows its card; Retry this step is previewed, then Enter runs version 2, reusing every earlier step", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await page.locator(S.field("/note")).fill(NOTE);
    await page.locator(S.field("/file")).fill("ticket-43.txt");
    await showOptional(page); // Fail sync is optional: behind "+ 1 optional" (§6.4).
    await page.locator(S.field("/failSync")).check();
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
    // A destructive tool card: `a` does nothing there (item 438), so Approve is focused and takes Enter.
    await page.locator('[data-testid="decision"] [data-testid="decision-approve"]').focus();
    await page.keyboard.press("Enter");
    const failure = page.locator('[data-testid="failure-card"]');
    await failure.waitFor({ timeout: 30_000 });
    expect(await failure.locator('[data-testid="failure-error"]').innerText() === "The CRM is unreachable (scripted failure).", "the failure card shows the error").toBe(true);
    expect((await page.locator('[data-testid="run-status"]').innerText()).includes("Failed at Sync"), "the status names the failed step").toBe(true);
    // Rule 13: the plan is the server's dry run, shown before anything runs; Retry is the one filled button.
    const plan = await failure.locator('[data-testid="retry-plan"]').innerText();
    expect(plan.includes("Reuses Assist and Export"), "the plan names the reused steps").toBe(true);
    expect(plan.includes("Runs Sync again"), "the plan names the step run again").toBe(true);
    expect((await filledButtons(page)).join("\n") === "Retry this step", "Retry is the one filled button").toBe(true);
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("retry-step");
    await calmState(page, watched, "failure-card");
    const first = runIdOf(page);
    await page.keyboard.press("Enter");
    await expect.poll(() => runIdOf(page), { timeout: 20_000 }).not.toBe(first);
    await page.waitForSelector('[data-testid="turn-versions"]');
    expect(/Branch 2 of 2\s*Replay/.test(await page.locator('[data-testid="turn-versions"]').innerText()), "the turn names the replay branch").toBe(true);
    await page.waitForSelector('[data-testid="run-status"][data-status="failed"]', { timeout: 30_000 });
    await expect.poll(() => page.locator('[data-testid="step-row"][data-status="reused"]').count(), { timeout: 10_000 }).toBe(2);
    // No calls before the retried step: the replay's Assist made none (its calls are on version 1).
    const replay = runIdOf(page);
    const assist = await dev.api(`/studio/v1/runs/${encodeURIComponent(replay)}/calls?nodeId=assist`);
    expect(assist.calls).toEqual([]);
    expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(replay)}`)).lineage).toMatchObject({ relation: "replay", parentRunId: first });
    await calmState(page, watched, "retried-version-2");
    // The switcher steps back to version 1, which still shows its own card and decision.
    await page.locator('[data-testid="turn-versions"] [data-testid="version-previous"]').click();
    await expect.poll(() => runIdOf(page)).toBe(first);
    await page.locator('[data-testid="decided"]').waitFor();
    await finish(watched);
  }, 120_000);

  it("Why opens the exact step position in a single-turn conversation", async () => {
    const { watched, page } = await openPage("#/e/router");
    try {
      await page.getByTestId("composer-message").fill("Where is my order A-1001?");
      await page.locator(S.runSubmit).click();
      await page.locator('[data-testid="turn"][data-status="succeeded"]').waitFor({ timeout: 30_000 });
      const run = await dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
      const checkpoints = run.checkpoints.filter((checkpoint) => checkpoint.phase !== "finished");
      const index = checkpoints.findIndex((checkpoint) => checkpoint.completedNodeIds.includes("route"));
      expect(index).toBeGreaterThanOrEqual(0);
      await page.getByTestId("turn-why").click();
      await page.locator('[data-testid="step-view"][data-node-id="route"]').waitFor();
      expect(await page.getByTestId("step-view-where").allTextContents()).toEqual([`Turn 1 · step ${index + 1} of ${checkpoints.length}`]);
    } finally {
      await finish(watched);
    }
  }, 90_000);

  it("the retried Sync branch names its exact replay step", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    try {
      await page.locator(S.field("/note")).fill(NOTE);
      await page.locator(S.field("/file")).fill("retry-origin.txt");
      await showOptional(page);
      await page.locator(S.field("/failSync")).check();
      await page.locator(S.runSubmit).click();
      await page.getByTestId("decision-approve").click({ timeout: 30_000 });
      const retry = page.getByTestId("retry-step");
      await retry.waitFor({ timeout: 30_000 });
      const originalId = runIdOf(page);
      const original = await dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(originalId)}`);
      const origin = [...original.checkpoints].reverse().find((point) => point.phase === "after_superstep" && point.nextNodeIds.includes("sync"));
      expect(origin).toBeDefined();
      await retry.click();
      await expect.poll(() => runIdOf(page), { timeout: 20_000 }).not.toBe(originalId);
      await expect.poll(async () => (await page.getByTestId("turn-versions").innerText()).replace(/\s+/g, " ").trim())
        .toBe(`Branch 2 of 2 Replay after step ${origin!.superstep + 1}`);
    } finally {
      await finish(watched);
    }
  }, 120_000);

  it("a decision made in another window folds the card and says so", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await page.locator(S.field("/note")).fill(NOTE);
    await page.locator(S.field("/file")).fill("ticket-44.txt");
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
    const pending = (await dev.api(`/studio/v1/interrupts?runId=${encodeURIComponent(runIdOf(page))}`)).interrupts[0];
    await dev.api(`/studio/v1/interrupts/${encodeURIComponent(pending.id)}/resolve`, { decision: "reject", reason: "wrong file" });
    const decided = page.locator('[data-testid="decided"]');
    await decided.waitFor({ timeout: 20_000 });
    expect(await decided.getAttribute("data-elsewhere")).toBe("true");
    expect((await decided.innerText()).includes("Decided by you in another window: Rejected"), "the card says it was rejected in another window").toBe(true);
    expect((await decided.innerText()).includes("“wrong file”"), "the card quotes the reason").toBe(true);
    await page.waitForSelector('[data-testid="run-status"]:not([data-status="waiting"])', { timeout: 30_000 });
    expect(await page.locator('[data-testid="decision-approve"]').count()).toBe(0);
    await finish(watched);
  }, 120_000);

  it("P10: at 390 the story works with no horizontal scroll: Send, Approve, the map and back", async () => {
    const { watched, page } = await openPage("#/e/support-tools", 390);
    await page.locator(S.field("/note")).fill(NOTE);
    await page.locator(S.field("/file")).fill("ticket-45.txt");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.locator('[data-testid="decision-approve"]').click();
    await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: 30_000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    // The decided card's run record link works at 390 too (STUDIO-S2-POLISH item 5, §6.3: below 1024 px the record opens
    // in the map's place): it opens there, nothing scrolls sideways, and its own close gives the story back.
    await page.locator('[data-testid="decided"]').waitFor();
    await page.locator('[data-testid="decided-receipt"]').click();
    await page.waitForSelector('[data-testid="audit-drawer"] [data-testid="chain-status"]');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.locator('[data-testid="audit-drawer"] [data-testid="drawer-close"]').click();
    await page.waitForSelector('[data-testid="entry-view"] .story-pane:not([hidden])');
    expect(await page.locator('[data-testid="audit-drawer"]').count()).toBe(0);
    // Something typed for the next turn, then the map and back: the map is the one drawn all along (never drawn again
    // from nothing, so no frame shows a card without its edges), focus goes to the way back and returns to Map, and the
    // composer still holds what was typed.
    const draft = "Second ticket, not sent yet.";
    await page.locator('[data-testid="composer-edit"]').click();
    await page.locator(S.field("/note")).fill(draft);
    await page.evaluate(() => {
      const state = window as unknown as { __u2Flow: Element | null; __u2Bare: number; __u2Stop: boolean };
      state.__u2Flow = document.querySelector('[data-testid="map-pane"] .react-flow');
      state.__u2Bare = 0;
      state.__u2Stop = false;
      const sample = () => {
        const shown = [...document.querySelectorAll<HTMLElement>('[data-testid="map-pane"] .react-flow__node')]
          .some((node) => node.getBoundingClientRect().width > 0 && getComputedStyle(node).visibility === "visible");
        const edges = [...document.querySelectorAll('[data-testid="map-pane"] [data-testid="studio-edge"]')];
        if (shown && (edges.length === 0 || edges.some((edge) => (edge.getAttribute("d") ?? "") === ""))) state.__u2Bare += 1;
        if (!state.__u2Stop) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.locator('[data-testid="map-open"]').click();
    await page.waitForSelector('[data-testid="map-pane"] .react-flow__node');
    expect(await page.locator('[data-testid="story"]').isVisible(), "the map takes the story's place").toBe(false);
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("map-open");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.locator('[data-testid="view-story"]').click();
    await page.waitForSelector('[data-testid="answer"]');
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("view-story");
    await page.locator('[data-testid="map-open"]').click();
    await page.waitForSelector('[data-testid="map-pane"] .react-flow__node');
    await page.locator('[data-testid="view-story"]').click();
    await page.waitForSelector('[data-testid="answer"]');
    const map = await page.evaluate(() => {
      const state = window as unknown as { __u2Flow: Element | null; __u2Bare: number; __u2Stop: boolean };
      state.__u2Stop = true;
      return { same: state.__u2Flow !== null && state.__u2Flow === document.querySelector('[data-testid="map-pane"] .react-flow'), bare: state.__u2Bare };
    });
    expect(map, "one map, drawn once; no frame with a card but not its edges").toEqual({ same: true, bare: 0 });
    expect(await page.locator(S.field("/note")).inputValue() === draft, `${S.field("/note")}: what was typed is still there`).toBe(true);
    // A reader scrolled up in the story is where they were after a look at the map (a hidden box keeps no scroll).
    await page.setViewportSize({ width: 390, height: 560 });
    await page.waitForTimeout(200);
    const reading = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>(".story-scroll")!;
      box.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true })); // the reader's own scroll
      box.scrollTop = Math.round((box.scrollHeight - box.clientHeight) / 2);
      return { top: box.scrollTop, room: box.scrollHeight - box.clientHeight };
    });
    expect(reading.room, "the story scrolls at 390 x 560").toBeGreaterThan(120);
    await page.waitForTimeout(200);
    await page.locator('[data-testid="map-open"]').click();
    await page.waitForSelector('[data-testid="map-pane"] .react-flow__node');
    await page.locator('[data-testid="view-story"]').click();
    await page.waitForSelector('[data-testid="answer"]');
    await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>(".story-scroll")!.scrollTop), { timeout: 5_000 })
      .toBe(reading.top);
    await finish(watched);
  }, 120_000);
});
