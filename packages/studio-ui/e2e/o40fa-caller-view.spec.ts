// caller view, end to end: a deterministic fixture (the Studio fixture project's `support` and `approval-pair`
// entries, function models, keyless, no model call ever leaves the machine), the BUILT `omega dev`, Chromium.
// Not a live-provider run. One omega dev is seeded through its API:
//   (a) an API client's run on a thread, sent with a userId and metadata of its own;
//   (b) a paused schedule "0 9 * * *" and its Run now;
//   (c) a schedule "0 6 * * *", its Run now, then the schedule deleted;
//   (d) an approval-pair run on a thread, replayed (a fork of it), then cancelled with rollback;
//   (e) a support chat reply asked for again (a Chat retry).
// At 1440x900 and 390x844 the run's page says who started it (the API client, its userId and metadata, never "You"),
// a schedule's run names the schedule (with Run now, or deleted), its Schedule link opens the Schedules dialog with the
// Run now hint and the schedule's Recent runs, the Run record keeps focus inside it (a Tab trap at 390) and gives it
// back to the turn's ⋯ on Esc with the run-started line first, the rolled-back run says when and links its fork, and a
// retry is labelled with the turn it repeats. At 390 no screen scrolls sideways.
// O40FA_SHOTS=<dir>: also saves each screen as PNG, light and dark. O40FA_REC=<dir>: records the walk as video
// (walk-1440.webm, walk-390.webm). Neither is needed for the assertions.

import { mkdirSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { turnAction } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const SHOTS = process.env.O40FA_SHOTS?.trim() || undefined;
const REC = process.env.O40FA_REC?.trim() || undefined;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ENDED = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

describe("caller view (built omega dev; Studio fixture, function models; Chromium)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const seed = { apiThread: "", apiRun: "", nineRun: "", nineCron: "", sixRun: "", rbThread: "", rbRun: "", forkRun: "", retryThread: "", retryRun: "" };
  const notes: string[] = [];

  async function call(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<any> {
    const response = await fetch(dev.url + route, {
      method, headers: { authorization: `Bearer ${dev.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 300)}`);
    return text === "" ? undefined : JSON.parse(text);
  }
  const runIdOf = (body: any): string => String(body?.run?.id ?? body?.runId ?? body?.id ?? "");
  async function until(runId: string, done: (run: any) => boolean, what: string): Promise<any> {
    for (let i = 0; i < 120; i += 1) {
      const run = await call("GET", `/studio/v1/runs/${encodeURIComponent(runId)}`).catch(() => undefined);
      if (run !== undefined && done(run)) return run;
      await sleep(500);
    }
    throw new Error(`run ${runId} never ${what}`);
  }
  const ended = (runId: string) => until(runId, (run) => ENDED.has(run.status), "ended");
  async function cronRuns(cronId: string): Promise<any[]> {
    for (let i = 0; i < 60; i += 1) {
      const listed = await call("GET", `/studio/v1/runs?cron=${encodeURIComponent(cronId)}`);
      const runs = listed?.runs ?? listed?.items ?? (Array.isArray(listed) ? listed : []);
      if (runs.length > 0) return runs;
      await sleep(500);
    }
    return [];
  }
  async function runNow(schedule: string): Promise<{ cron: string; run: string }> {
    const made = await call("POST", "/studio/v1/crons", { entry: "support", input: { message: `Daily refund check at ${schedule}` }, schedule, paused: true });
    const cron = String(made?.cron?.id ?? made?.id ?? "");
    const started = await call("POST", `/studio/v1/crons/${encodeURIComponent(cron)}/run`, {}, { "idempotency-key": crypto.randomUUID() });
    const run = runIdOf(started) || String((await cronRuns(cron))[0]?.id ?? "");
    await ended(run);
    return { cron, run };
  }

  beforeAll(async () => {
    ws = await workspace("o40fa-caller-view");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    // (a) An API client's run on a thread, with a userId and metadata of its own.
    seed.apiThread = (await call("POST", "/studio/v1/threads", { entryId: "support" })).id;
    seed.apiRun = runIdOf(await call("POST", `/studio/v1/threads/${encodeURIComponent(seed.apiThread)}/runs`,
      { input: { message: "Refund order B-0077" }, userId: "api-client-7", metadata: { source: "billing-sync" } }));
    await ended(seed.apiRun);
    // (b) A paused schedule's Run now; (c) another's, then that schedule deleted.
    const nine = await runNow("0 9 * * *");
    seed.nineCron = nine.cron;
    seed.nineRun = nine.run;
    const six = await runNow("0 6 * * *");
    seed.sixRun = six.run;
    await call("DELETE", `/studio/v1/crons/${encodeURIComponent(six.cron)}`);
    // (d) A run on a thread that waits, a replay of it (a fork on the same thread), then the run rolled back.
    try {
      seed.rbThread = (await call("POST", "/studio/v1/threads", { entryId: "approval-pair" })).id;
      seed.rbRun = runIdOf(await call("POST", `/studio/v1/threads/${encodeURIComponent(seed.rbThread)}/runs`, { input: { order: "RB-1" } }));
      const waiting = await until(seed.rbRun, (run) => run.status === "waiting" || ENDED.has(run.status), "waited");
      const checkpoints: any[] = waiting.checkpoints ?? (await call("GET", `/studio/v1/runs/${encodeURIComponent(seed.rbRun)}/checkpoints`))?.checkpoints ?? [];
      const from = checkpoints.find((item) => item.phase === "after_superstep" && (item.completedNodeIds ?? []).includes("input"));
      // A fork (an edited output), not a replay: the rolled-back page links "the fork that came from it".
      const forked = await call("POST", `/studio/v1/runs/${encodeURIComponent(seed.rbRun)}/fork`, {
        checkpointId: from?.checkpointId ?? from?.id, patch: [{ nodeId: "input", op: "replace", path: "", value: { order: "RB-2" } }], reason: "a smaller order"
      });
      seed.forkRun = runIdOf(forked);
      await call("POST", `/studio/v1/runs/${encodeURIComponent(seed.rbRun)}/cancel?action=rollback`);
    } catch (error) {
      notes.push(`rollback seed: ${String(error)}`);
      seed.rbRun = "";
    }
    // (e) A Chat retry: the support thread's reply asked for again.
    try {
      seed.retryThread = (await call("POST", "/studio/v1/threads", { entryId: "support" })).id;
      const first = runIdOf(await call("POST", `/studio/v1/threads/${encodeURIComponent(seed.retryThread)}/chat/messages`, { message: "Hello there" }));
      await ended(first);
      seed.retryRun = runIdOf(await call("POST", `/studio/v1/threads/${encodeURIComponent(seed.retryThread)}/chat/replies/${encodeURIComponent(first)}/retry`, {}));
      await ended(seed.retryRun);
    } catch (error) {
      notes.push(`retry seed: ${String(error)}`);
      seed.retryRun = "";
    }
    console.log(`o40fa seed ${JSON.stringify(seed)} notes ${JSON.stringify(notes)}`);
  }, 240_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;

  async function go(page: Page, hash: string): Promise<void> {
    await page.evaluate((target) => { window.location.hash = target; }, hash);
  }
  const fits = (page: Page) => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  const focusedIn = (locator: Locator) => locator.evaluate((element) => element.contains(document.activeElement));

  async function walk(width: number, height: number, scheme: "light" | "dark", record: string | undefined): Promise<void> {
    const watched = await watchedContext(browser, {
      viewport: { width, height }, colorScheme: scheme, reducedMotion: "reduce",
      ...(record === undefined ? {} : { recordVideo: { dir: record, size: { width, height } } })
    });
    const page = await watched.context.newPage();
    const pause = (ms: number) => record === undefined ? Promise.resolve() : page.waitForTimeout(ms);
    const shot = async (name: string) => {
      if (SHOTS === undefined) return;
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(SHOTS, `${name}-${width}-${scheme}.png`) });
    };
    const narrow = width < 600;
    const checkFit = async (where: string) => {
      if (!narrow) return;
      const fit = await fits(page);
      expect(fit.scroll, `${where}: scrollWidth ${fit.scroll} of ${fit.inner}`).toBeLessThanOrEqual(fit.inner);
    };
    try {
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="entries-home"]');

      // 1. The API client's run, in Graph: the Started by line names the API client, its userId and metadata.
      await go(page, `#/t/${encodeURIComponent(seed.apiThread)}?run=${encodeURIComponent(seed.apiRun)}&view=graph`);
      const line = page.locator('[data-testid="turn-started-by"]').first();
      await line.waitFor();
      await expect.poll(() => line.innerText(), { timeout: 15_000 }).toContain("billing-sync");
      const words = await line.innerText();
      expect(words).toContain("Started by API client");
      expect(words).toContain("User ID (sent by the caller): api-client-7");
      expect(words).toContain("Metadata (sent by the caller): source = billing-sync");
      expect(words).not.toMatch(/\bYou\b|Started in Graph|\blocal\b/);
      await checkFit("API run in Graph");
      await shot("item1-run");
      await pause(1200);

      // 1. The same run in Chat: the chip says the same.
      await go(page, `#/t/${encodeURIComponent(seed.apiThread)}?run=${encodeURIComponent(seed.apiRun)}`);
      const chip = page.locator('[data-testid="chat-started-by"]').first();
      await chip.waitFor();
      await expect.poll(() => chip.innerText(), { timeout: 15_000 }).toContain("billing-sync");
      expect(await chip.innerText()).toContain("Started by API client");
      expect(await chip.innerText()).toContain("api-client-7");
      expect(await chip.innerText()).not.toMatch(/\bYou\b|Started in Graph|\blocal\b/);
      expect(await page.locator('[data-testid="chat-from-graph"]').count()).toBe(0);
      await checkFit("API run in Chat");
      await shot("item1-chat");
      await pause(1200);

      // 2. The deleted schedule's run: its cron expression, marked deleted, and nothing to open.
      await go(page, `#/e/support?run=${encodeURIComponent(seed.sixRun)}&view=graph`);
      const six = page.locator('[data-testid="turn-started-by"]').first();
      await six.waitFor();
      await expect.poll(() => six.innerText(), { timeout: 15_000 }).toContain("Started by schedule 0 6 * * * (deleted)");
      expect(await six.innerText()).not.toMatch(/\bYou\b|Caller unknown/);
      expect(await six.locator('[data-testid="started-by-schedule"]').count()).toBe(0);
      expect(await six.innerText()).toContain("Schedule: support");
      await checkFit("deleted schedule run");
      await shot("item2-deleted-schedule");
      await pause(1200);

      // 3. The live schedule's Run now: named with Run now and a Schedule link that opens the Schedules dialog at its row.
      await go(page, `#/e/support?run=${encodeURIComponent(seed.nineRun)}&view=graph`);
      const nine = page.locator('[data-testid="turn-started-by"]').first();
      await nine.waitFor();
      await expect.poll(() => nine.innerText(), { timeout: 15_000 }).toContain("Started by schedule 0 9 * * * · Run now");
      const link = nine.locator('[data-testid="started-by-schedule"]');
      expect(await link.innerText()).toBe("Schedule: support");
      await checkFit("schedule run");
      await shot("item3-schedule-link");
      await pause(800);
      await link.click();
      const dialog = page.locator('[role="dialog"][aria-labelledby="schedules-title"]');
      await dialog.waitFor();
      const row = dialog.locator(`li[data-cron-id="${seed.nineCron}"]`);
      await row.waitFor();
      expect(await row.innerText()).toContain("Run now does not count as a scheduled firing.");
      await expect.poll(() => row.getAttribute("data-focused"), { timeout: 5_000 }).toBe("true");
      await row.locator('[data-testid="schedule-recent-runs"]').click();
      const recent = row.locator('[data-testid="schedule-run"]');
      await recent.first().waitFor({ timeout: 15_000 });
      expect(await recent.count()).toBeGreaterThanOrEqual(1);
      expect(await recent.first().innerText()).toContain("Run now");
      await recent.first().scrollIntoViewIfNeeded();
      await checkFit("Schedules dialog");
      await shot("item3-schedules-dialog");
      await pause(1500);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached", timeout: 5_000 }).catch(async () => {
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await dialog.waitFor({ state: "detached" });
      });

      // 4. The Run record from the API run's turn ⋯ menu: focus inside, a Tab trap at 390, Esc gives focus back to the ⋯.
      await go(page, `#/t/${encodeURIComponent(seed.apiThread)}?run=${encodeURIComponent(seed.apiRun)}&view=graph`);
      await page.locator('[data-testid="turn-started-by"]').first().waitFor();
      const opener = page.locator('[data-testid="turn-menu"]').last();
      await turnAction(page, "record");
      const drawer = page.getByRole("dialog", { name: "Run record", exact: true });
      await drawer.waitFor();
      const active = () => page.evaluate(() => { const el = document.activeElement; return el === null ? "none" : `${el.tagName} ${el.getAttribute("data-testid") ?? ""} ${el.getAttribute("aria-label") ?? ""} ${(el.textContent ?? "").slice(0, 40)}`; });
      // At every width the record takes focus when it opens (below 1024 px it is a modal sheet over the map pane).
      await expect.poll(async () => await focusedIn(drawer) ? "inside" : `outside: ${await active()}`, { timeout: 5_000 }).toBe("inside");
      const started = drawer.locator('[data-testid="run-started"]');
      await started.waitFor({ timeout: 15_000 });
      const first = await drawer.locator(".drawer-body > *").first().getAttribute("data-testid");
      expect(first).toBe("run-started");
      await expect.poll(() => started.innerText(), { timeout: 15_000 }).toMatch(/^Started by API client · /);
      // The run's own entries name the API client too, not "You".
      await expect.poll(() => drawer.locator(".receipt-who").allInnerTexts(), { timeout: 15_000 }).toEqual(expect.arrayContaining([expect.stringMatching(/^API client · /)]));
      expect((await drawer.locator(".receipt-who").allInnerTexts()).join("|")).not.toMatch(/\bYou\b|\blocal\b/);
      await shot("item4-run-record");
      if (narrow) {
        expect(await drawer.getAttribute("aria-modal")).toBe("true");
        for (let i = 0; i < 15; i += 1) {
          await page.keyboard.press("Tab");
          expect(await focusedIn(drawer) ? "inside" : `Tab ${i + 1} left the run record: ${await active()}`).toBe("inside");
        }
        await checkFit("Run record");
      }
      await pause(1500);
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "detached" });
      await expect.poll(() => opener.evaluate((element) => element === document.activeElement), { timeout: 5_000 }).toBe(true);

      // 5. The rolled-back run: when, and a link to the fork that came from it.
      if (seed.rbRun !== "") {
        await go(page, `#/t/${encodeURIComponent(seed.rbThread)}?run=${encodeURIComponent(seed.rbRun)}`);
        const gone = page.locator('[data-testid="run-gone"]');
        await gone.waitFor({ timeout: 15_000 });
        expect(await gone.getAttribute("data-gone")).toBe("rolled-back");
        expect(await gone.innerText()).toContain("This run was rolled back at");
        expect(await gone.locator('[data-testid="run-gone-fork"]').innerText()).toBe("Open the fork that came from it");
        await checkFit("rolled-back run");
        await shot("item5-rolled-back");
        await pause(1200);
        await gone.locator('[data-testid="run-gone-fork"]').click();
        await expect.poll(() => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run"), { timeout: 10_000 }).toBe(seed.forkRun);
        await pause(1200);
      }
      // 5. A Chat retry in Graph: labelled with the turn it repeats.
      if (seed.retryRun !== "") {
        await go(page, `#/t/${encodeURIComponent(seed.retryThread)}?run=${encodeURIComponent(seed.retryRun)}&view=graph`);
        const repeat = page.locator('[data-testid="turn-repeat"]');
        await repeat.first().waitFor({ timeout: 15_000 });
        expect(await repeat.first().innerText()).toBe("· Repeated from Turn 1");
        await checkFit("retry");
        await shot("item5-retry");
        await pause(1200);
      }
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    } finally {
      const video = page.video();
      await watched.context.close();
      if (record !== undefined && video !== null) renameSync(await video.path(), path.join(record, `walk-${width}.webm`));
    }
  }

  for (const { width, height } of SIZES) {
    it(`at ${width}x${height}: who started each run, the schedule's dialog, the Run record's focus, the rolled-back page`, async () => {
      if (SHOTS !== undefined) mkdirSync(SHOTS, { recursive: true });
      if (REC !== undefined) mkdirSync(REC, { recursive: true });
      expect(seed.rbRun, `rolled-back run not seeded: ${notes.join("; ")}`).not.toBe("");
      expect(seed.retryRun, `retry not seeded: ${notes.join("; ")}`).not.toBe("");
      await walk(width, height, "light", REC);
      if (SHOTS !== undefined) await walk(width, height, "dark", undefined);
    }, 240_000);
  }
});
