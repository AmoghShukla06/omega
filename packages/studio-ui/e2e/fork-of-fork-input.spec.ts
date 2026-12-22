// a fork of a fork shows the input it ran with (built omega dev, Studio fixture `support`: input -> support ->
// final; keyless, deterministic, loopback only). Turn 1 says hello; Turn 2 asks "Where is order 42?". Fork A edits Turn
// 2's Input step to order 43 (Edit state > Fork from here, through the routes) and runs on; fork B edits fork A's
// Support step (a later step, so fork B takes fork A's edited Input over as it was) and runs on. Opened on fork B, the
// turn's question and the header's turn crumb read order 43, the input fork B ran with, never the turn's first question.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import type { StudioRunView, StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import {
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
} from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const ASKED = "Where is order 42?";
const EDITED = "Where is order 43?";

describe("a fork of a fork shows the input it ran with (Chromium, built omega dev)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("fork-of-fork-input");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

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

  function pointAfter(run: StudioRunView, nodeId: string): string {
    const point = run.checkpoints.find(
      (item) => item.phase === "after_superstep" && item.completedNodeIds.includes(nodeId),
    );
    expect(point, `${run.id}'s saved point after ${nodeId}`).toBeDefined();
    return point!.id;
  }

  // Edit state on a step whose output is plain text (the Input here): the page forks with the whole new value.
  async function forkWhole(
    run: StudioRunView,
    nodeId: string,
    value: unknown,
  ): Promise<StudioRunView> {
    const forked = await dev.api<{ run: StudioRunView }>(
      `/studio/v1/runs/${encodeURIComponent(run.id)}/fork`,
      {
        checkpointId: pointAfter(run, nodeId),
        patch: [{ nodeId, op: "replace", path: "", value }],
      },
    );
    return settled(forked.run.id);
  }

  // Edit state on a step whose output is an object (Support here): the page writes it as that step, then continues.
  async function forkValues(
    threadId: string,
    run: StudioRunView,
    nodeId: string,
    values: object,
  ): Promise<StudioRunView> {
    const written = await dev.api<StudioThreadStateUpdateResult>(
      `/studio/v1/threads/${threadId}/state`,
      { checkpointId: pointAfter(run, nodeId), asNode: nodeId, values },
    );
    const continued = await dev.api<StudioRunView>(
      `/studio/v1/runs/${encodeURIComponent(written.run.id)}/continue`,
      {},
    );
    return settled(continued.id);
  }

  it("shows fork B's own input (order 43) in the turn's question and the header crumb", async () => {
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "support" });
    expect(
      (
        await dev.api<StudioRunView>(`/studio/v1/threads/${thread.id}/runs`, {
          input: "Hello there.",
        })
      ).status,
    ).toBe("succeeded");
    const asked = await dev.api<StudioRunView>(`/studio/v1/threads/${thread.id}/runs`, {
      input: ASKED,
    });
    expect(asked.status).toBe("succeeded");

    const forkA = await forkWhole(asked, "input", EDITED);
    expect(forkA.status).toBe("succeeded");
    const reply = forkA.steps.find((step) => step.nodeId === "support")?.output;
    const forkB =
      typeof reply === "object" && reply !== null && !Array.isArray(reply)
        ? await forkValues(thread.id, forkA, "support", {
            ...reply,
            ...(typeof (reply as { content?: unknown }).content === "string"
              ? { content: "Order 43 is on its way." }
              : {}),
          })
        : await forkWhole(forkA, "support", "Order 43 is on its way.");
    expect(forkB.status).toBe("succeeded");
    expect(forkB.lineage?.parentRunId).toBe(forkA.id);
    expect(forkB.lineage?.editedNodeIds).not.toContain("input");
    expect(JSON.stringify(forkB.steps.find((step) => step.kind === "input")?.output)).toContain(
      "43",
    );

    const watched = await watchedContext(browser, {
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.locator(HOME_READY).waitFor();
      await page.evaluate(
        (target) => {
          window.location.hash = target;
        },
        `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(forkB.id)}`,
      );
      // An agent opens in Chat; its turns, with their questions, are in Graph.
      const graph = page
        .getByRole("radio", { name: "Graph", exact: true })
        .or(page.getByRole("tab", { name: "Graph", exact: true }))
        .or(page.getByRole("button", { name: "Graph", exact: true }))
        .first();
      await graph.waitFor({ timeout: 30_000 });
      await graph.click();
      const turn = page.locator(
        `[data-testid="turn"][data-run-id="${forkB.id}"][data-status="succeeded"]`,
      );
      await turn.waitFor({ timeout: 30_000 });

      const question = turn.getByTestId("turn-input");
      await expect.poll(() => question.innerText(), { timeout: 15_000 }).toContain(EDITED);
      expect(await question.innerText()).not.toContain(ASKED);
      const crumb = page.getByTestId("header-turn");
      await expect
        .poll(async () => ((await crumb.count()) > 0 ? crumb.innerText() : ""), { timeout: 15_000 })
        .toContain(EDITED);
      expect(await crumb.innerText()).not.toContain(ASKED);

      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 240_000);
});
