// (JOURNEY-STUDIO steps 5-6): built omega dev, Studio fixture `support` (input -> support -> final; keyless,
// deterministic, loopback only), at 1440 and at 390. One turn asks "Where is my order 42?"; fork A edits its Input to 77
// and runs on; fork B edits fork A's Support step and runs on. Opened on fork B, the header's conversation crumb and the
// rail's row read 77, the input fork B ran with. Opened on fork A, the turn's Compare with the run it came from lists the fields a person changed:
// no idempotency key, hash or fingerprint among them (those fold under one "internal ids changed (N)" line), and the
// count over the list is the number of bullets. Screens go to STUDIO_E2E_OME40_SHOTS (default the artifacts directory).

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioRunView, StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import {
  artifactsDir,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
} from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const ASKED = "Where is my order 42?";
const EDITED = "Where is my order 77?";
const SIZES = [
  { name: "1440", width: 1440, height: 900 },
  { name: "390", width: 390, height: 844 },
] as const;
const shotsDir = () => {
  const dir = process.env.STUDIO_E2E_OME40_SHOTS ?? path.join(artifactsDir(), "fork-compare-words");
  mkdirSync(dir, { recursive: true });
  return dir;
};

describe("a fork of a fork is named by its input; Compare lists what a person changed (Chromium, built omega dev)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let threadId: string;
  let forkA: StudioRunView;
  let forkB: StudioRunView;

  async function settled(runId: string): Promise<StudioRunView> {
    let view = await dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(runId)}`);
    for (
      let tries = 0;
      tries < 60 && view.status !== "succeeded" && view.status !== "failed";
      tries += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      view = await dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(runId)}`);
    }
    return view;
  }
  const pointAfter = (run: StudioRunView, nodeId: string): string =>
    run.checkpoints.find(
      (item) => item.phase === "after_superstep" && item.completedNodeIds.includes(nodeId),
    )!.id;

  beforeAll(async () => {
    ws = await workspace("fork-compare-words");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "support" });
    threadId = thread.id;
    const asked = await dev.api<StudioRunView>(`/studio/v1/threads/${thread.id}/runs`, {
      input: ASKED,
    });
    expect(asked.status).toBe("succeeded");
    const forked = await dev.api<{ run: StudioRunView }>(
      `/studio/v1/runs/${encodeURIComponent(asked.id)}/fork`,
      {
        checkpointId: pointAfter(asked, "input"),
        patch: [{ nodeId: "input", op: "replace", path: "", value: EDITED }],
      },
    );
    forkA = await settled(forked.run.id);
    expect(forkA.status).toBe("succeeded");
    const reply = forkA.steps.find((step) => step.nodeId === "support")?.output;
    const values =
      typeof reply === "object" && reply !== null && !Array.isArray(reply)
        ? { ...reply, content: "Order 77 is on its way." }
        : { content: "Order 77 is on its way." };
    const written = await dev.api<StudioThreadStateUpdateResult>(
      `/studio/v1/threads/${thread.id}/state`,
      { checkpointId: pointAfter(forkA, "support"), asNode: "support", values },
    );
    forkB = await settled(
      (
        await dev.api<StudioRunView>(
          `/studio/v1/runs/${encodeURIComponent(written.run.id)}/continue`,
          {},
        )
      ).id,
    );
    expect(forkB.status).toBe("succeeded");
    expect(forkB.lineage?.parentRunId).toBe(forkA.id);
  }, 180_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function open(page: Page, runId: string): Promise<void> {
    await page.goto(dev.link);
    await page.locator(HOME_READY).waitFor();
    await page.evaluate(
      (target) => {
        window.location.hash = target;
      },
      `#/t/${encodeURIComponent(threadId)}?run=${encodeURIComponent(runId)}`,
    );
    const graph = page
      .getByRole("radio", { name: "Graph", exact: true })
      .or(page.getByRole("tab", { name: "Graph", exact: true }))
      .or(page.getByRole("button", { name: "Graph", exact: true }))
      .first();
    await graph.waitFor({ timeout: 30_000 });
    await graph.click();
    await page
      .locator(`[data-testid="turn"][data-run-id="${runId}"][data-status="succeeded"]`)
      .waitFor({ timeout: 30_000 });
  }

  for (const size of SIZES) {
    it(`at ${size.name}: fork B's crumb and rail read 77; fork A's comparison lists what a person changed`, async () => {
      const phone = size.width < 600;
      const watched = await watchedContext(browser, {
        viewport: { width: size.width, height: size.height },
        reducedMotion: "reduce",
        ...(phone ? { hasTouch: true, isMobile: true } : {}),
      });
      try {
        const page = await watched.context.newPage();
        await open(page, forkB.id);
        const crumb = page.locator(".crumb-thread");
        await expect
          .poll(async () => ((await crumb.count()) > 0 ? crumb.innerText() : ""), {
            timeout: 15_000,
          })
          .toContain(EDITED);
        expect(await crumb.innerText()).not.toContain(ASKED);
        expect(await page.title()).toContain(EDITED);
        if (!phone) {
          const row = page
            .locator(
              `[data-testid="thread-row"][data-thread-id="${threadId}"] [data-testid="thread-open"]`,
            )
            .first();
          await expect.poll(() => row.innerText(), { timeout: 15_000 }).toContain(EDITED);
          expect(await row.innerText()).not.toContain(ASKED);
        }
        await page.screenshot({
          path: path.join(shotsDir(), `ome40-fork-of-fork-${size.name}.png`),
        });

        const second = await watched.context.newPage();
        await page.close();
        await open(second, forkA.id);
        const shownA = second.locator(`[data-testid="turn"][data-run-id="${forkA.id}"]`).first();
        await shownA.getByTestId("lineage-note").first().waitFor({ timeout: 30_000 });
        // The turn's ⋯ menu, then Compare with the run it came from (as the walk reaches it).
        await shownA.getByTestId("turn-menu").first().click();
        const menu = second.getByRole("menu", { name: "More for this turn" }).first();
        await menu.waitFor();
        await menu
          .getByRole("menuitem", { name: /^Compare with/ })
          .first()
          .click();
        const words = second.getByTestId("run-compare-words");
        await words.waitFor({ timeout: 30_000 });
        const bullets = await words.getByTestId("run-compare-change").allInnerTexts();
        expect(bullets.length).toBeGreaterThan(0);
        for (const line of bullets)
          expect(line).not.toMatch(/idempotency|fingerprint|hash|digest|journalStepId/i);
        const count = (await words.locator(".field-diff-summary").innerText()).match(
          /^(\d+) (?:fields? changed|changes?(?: across \d+ steps?)?)$/,
        );
        expect(count, "the count over the list").not.toBeNull();
        expect(Number(count![1])).toBe(bullets.length);
        expect(bullets.join("\n")).not.toContain('\\"');
        const ids = words.getByTestId("run-compare-ids");
        if ((await ids.count()) > 0) {
          const summary = await ids.locator("summary").innerText();
          expect(summary).toMatch(/^internal ids changed \(\d+\)$/);
          await ids.locator("summary").click();
          expect(await ids.getByTestId("run-compare-id-change").count()).toBe(
            Number(summary.match(/\((\d+)\)/)![1]),
          );
        }
        await words.scrollIntoViewIfNeeded();
        await second.screenshot({ path: path.join(shotsDir(), `ome40-compare-${size.name}.png`) });
        expect(watched.errors, "page errors").toEqual([]);
        expect(watched.violations, "CSP violations").toEqual([]);
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      } finally {
        await watched.context.close();
      }
    }, 240_000);
  }
});
