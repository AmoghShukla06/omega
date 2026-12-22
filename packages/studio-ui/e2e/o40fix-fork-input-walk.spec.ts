// walk: a fork that edits the entry input step asks about the edited order (built omega dev, Chromium).
// The workflow is the docs refund workflow (examples/docs/orchestration/workflows/tool-interrupt-studio.ts), added to
// this spec's copy of the Studio fixture project as the entry `refund`: input -> refund (a tool step reading
// {{input.order}} whose tool asks "Refund 40 USD for <order>?") -> final. No model, keyless, loopback only.
// At 1440x900 and at 390x844 (touch), on the page: Turn 1 is sent with {"order": "A-1042"} and asks about A-1042;
// History's saved point after Input opens Edit state, order becomes A-2001, Fork from here, Continue; the fork's run
// asks "Refund 40 USD for A-2001?" and does not ask about A-1042. The walk pauses about 750 ms between actions.
// O40FIX_REC=<dir>: also records each width as video, saved as <dir>/walk-1440.webm and <dir>/walk-390.webm.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContextOptions, Locator, Page } from "playwright";
import type { StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const REC = process.env.O40FIX_REC?.trim() || undefined;
const ENTRY = "refund";
const PARENT_ASKS = "Refund 40 USD for A-1042?";
const FORK_ASKS = "Refund 40 USD for A-2001?";
const BEAT = 750;
const REFUND_FLOW = `// The docs refund workflow: a tool step reads {{input.order}}, and its tool asks before it refunds.
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, workflowInterrupt } from "@omega/core";

const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order once a person says yes.",
  inputSchema: { order: "string", amount: "number" },
  execute: ({ order, amount }) => {
    const answer = workflowInterrupt({ question: \`Refund \${amount} USD for \${order}?\`, order });
    return answer === "yes" ? { refunded: true, order, amount } : { refunded: false };
  }
});

export const workflow = defineWorkflow({
  id: "${ENTRY}",
  name: "Refund with a check",
  steps: [
    inputStep(),
    toolStep("refund", refundOrder, { arguments: { order: "{{input.order}}", amount: 40 } }),
    outputStep("final", { inputFrom: "nodes.refund.content" })
  ]
});

export const app = createOmega({ tools: [refundOrder], trace: new InMemoryTraceSink() });
`;

const SIZES: ReadonlyArray<{ readonly width: number; readonly height: number; readonly options: BrowserContextOptions }> = [
  { width: 1440, height: 900, options: { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" } },
  { width: 390, height: 844, options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" } }
];

describe("walk: Edit state on the input step, Fork from here, the fork asks about the edited order (Chromium, built omega dev)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("o40fix-fork-input-walk");
    writeFileSync(path.join(ws.project, "entries", "refund.ts"), REFUND_FLOW);
    const manifestPath = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: unknown[] };
    manifest.entries.push({ id: ENTRY, kind: "workflow", module: "./entries/refund.ts", export: "workflow", label: "Refund with a check" });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  const questions = async (runId: string): Promise<string[]> => {
    const listed = await dev.api<{ interrupts: Array<{ input?: { question?: string } }> }>(`/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`);
    return listed.interrupts.map((item) => item.input?.question ?? "");
  };

  async function walk(width: number, options: BrowserContextOptions): Promise<void> {
    const touch = options.hasTouch === true;
    const raw = REC === undefined ? undefined : path.join(REC, `.raw-${width}`);
    if (raw !== undefined) mkdirSync(raw, { recursive: true });
    const watched = await watchedContext(browser, { ...options, ...(raw === undefined ? {} : { recordVideo: { dir: raw, size: options.viewport! } }) });
    const page = await watched.context.newPage();
    const beat = () => page.waitForTimeout(BEAT);
    const press = async (target: Locator) => { if (touch) await target.tap(); else await target.click(); };
    try {
      const thread = await dev.api<StudioThread>("/studio/v1/threads", { entryId: ENTRY });
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await beat();
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}`);
      await beat();

      // Turn 1, sent from the page with order A-1042: the refund step asks about A-1042 and the run waits.
      const box = page.getByTestId("run-input");
      await box.waitFor({ timeout: 30_000 });
      await box.fill(JSON.stringify({ order: "A-1042" }));
      await beat();
      await press(page.getByTestId("run-submit"));
      const parentTurn = page.locator('[data-testid="turn"][data-turn="1"][data-status="waiting"]');
      await parentTurn.waitFor({ timeout: 30_000 });
      const parentId = (await parentTurn.getAttribute("data-run-id")) ?? "";
      expect(parentId).not.toBe("");
      await expect.poll(() => page.getByText(PARENT_ASKS).first().isVisible(), { timeout: 15_000 }).toBe(true);
      expect(await questions(parentId)).toEqual([PARENT_ASKS]);
      await beat();
      await beat();

      // History: the saved point after Input, its Edit state, order A-1042 -> A-2001.
      await press(page.getByTestId(touch ? "history-open" : "map-history-tab"));
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor({ timeout: 15_000 });
      await beat();
      const point = drawer.locator("section", { hasText: /^Turn 1/ }).getByRole("group")
        .filter({ has: page.locator("summary", { hasText: "After Input" }) }).first();
      await press(point.locator("summary"));
      await beat();
      await press(point.getByTestId("thread-history-edit-state"));
      const order = page.getByTestId("state-field-order").first();
      await order.waitFor({ timeout: 15_000 });
      expect(await order.inputValue()).toBe("A-1042");
      await beat();
      await order.fill("A-2001");
      expect(await order.inputValue()).toBe("A-2001");
      await beat();

      // Fork from here, then Continue: the fork runs the refund step with the edited order.
      const saved = page.waitForResponse((response) => response.request().method() === "POST" && /\/studio\/v1\/threads\/[^/]+\/state$/.test(new URL(response.url()).pathname));
      await press(page.getByRole("button", { name: "Fork from here", exact: true }));
      const answer = await saved;
      expect(answer.status(), `the fork was refused: ${await answer.text()}`).toBeLessThan(300);
      const forkId = ((await answer.json()) as { run: StudioRunView }).run.id;
      expect(forkId).not.toBe(parentId);
      const carryOn = page.getByTestId("edit-state-continue");
      await carryOn.waitFor({ timeout: 15_000 });
      await beat();
      await press(carryOn);

      // The fork's run asks about A-2001, on the page and through the API, and not about A-1042.
      const forkTurn = page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="waiting"]`);
      await forkTurn.waitFor({ timeout: 30_000 });
      await expect.poll(async () => (await questions(forkId)), { timeout: 15_000 }).toEqual([FORK_ASKS]);
      const asked = forkTurn.getByText(FORK_ASKS).first();
      await asked.waitFor({ timeout: 15_000 });
      await asked.scrollIntoViewIfNeeded();
      expect(await asked.isVisible()).toBe(true);
      expect(await forkTurn.innerText()).not.toContain(PARENT_ASKS);
      await beat();
      await beat();
      await beat();

      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      const video = page.video();
      await watched.context.close();
      if (raw !== undefined && video !== null) {
        renameSync(await video.path(), path.join(REC!, `walk-${width}.webm`));
        if (readdirSync(raw).length === 0) rmSync(raw, { recursive: true, force: true });
      }
    }
  }

  for (const { width, height, options } of SIZES) {
    it(`at ${width}x${height}: the fork from an edited input step asks "${FORK_ASKS}"`, async () => {
      await walk(width, options);
    }, 240_000);
  }
});
