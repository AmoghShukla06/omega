// @vitest-environment jsdom
// "Rerun from step 2" makes the branch "Replay after step 1" (item 4): the button counts the first step that
// runs; the branch counts the checkpoint it continues after (its lineage's parentStep, the step as the strip, the fork
// panel and the lineage note number it) and now says "after", instead of "Replay from step 1", one step before the button.
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { StudioForkPlan, StudioForkRequest } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import type { StudioConnection } from "../connection/connection.js";
import { RerunFromStep } from "./RerunFromStep.js";
import { branchName, runVersionName } from "./fork-name.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()!(); });

// After step 1 (Input, superstep 0) the run went on to Route (superstep 1): the strip's step 2.
const checkpoint = { id: "cp_after_input", phase: "after_superstep", superstep: 0, nextNodeIds: ["route"], completedNodeIds: ["__start__"], state: {} };
const plan: StudioForkPlan = {
  kind: "replay", runId: "run_1", checkpointId: checkpoint.id, step: checkpoint.superstep + 1, editedNodeIds: [], inheritedNodeIds: ["__start__"],
  reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["route"], wasFrontier: ["route"], willRun: ["route", "final"], nowUnreachable: [],
  inheritedDecisions: [], droppedDecisions: [], drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: []
};

async function renderRerun(): Promise<{ host: HTMLElement; forked: StudioForkRequest[] }> {
  const forked: StudioForkRequest[] = [];
  const api = {
    previewFork: vi.fn(async () => ({ plan })),
    fork: vi.fn(async (_runId: string, request: StudioForkRequest) => { forked.push(request); return { run: { id: "run_2", threadId: "thread_1" }, plan }; })
  };
  const connection = {
    info: { capabilities: ["fork"], project: { name: "demo", found: [], skipped: [] } }, gate: { kind: "ready" as const }, epoch: 1,
    offer: undefined, offerRefused: undefined, subscribe: () => () => undefined, subscribeOffer: () => () => undefined, probe: async () => undefined,
    networkBack: () => undefined, networkGone: () => undefined, call: <T,>(fn: (client: typeof api) => Promise<T>) => fn(api)
  } as unknown as StudioConnection;
  const run = {
    runId: "run_1", status: "succeeded", checkpoints: [checkpoint],
    view: { steps: [{ nodeId: "__start__", superstep: 0, status: "succeeded" }, { nodeId: "route", superstep: 1, status: "succeeded" }] }
  } as never;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
  await act(async () => {
    root.render(
      <ConnectionProvider connection={connection}>
        <RerunFromStep run={run} nodeId="route" index={0} extra={{ preset: null }} ready version="v1" nameOf={(id) => id} openRun={() => undefined} primary />
      </ConnectionProvider>
    );
  });
  return { host, forked };
}

describe("Rerun from step and the branch it makes", () => {
  it("names the branch after the step before the one the button says", async () => {
    const { host, forked } = await renderRerun();
    const button = host.querySelector<HTMLButtonElement>('[data-testid="rerun-confirm"]')!;
    const label = button.textContent;
    expect(label).toBe("Rerun from step 2");
    await act(async () => { button.click(); });
    expect(forked).toEqual([expect.objectContaining({ checkpointId: checkpoint.id })]);
    // The new run's lineage records the plan's step as its parentStep (the server's fork routes).
    const name = runVersionName({ relation: "replay", fromStep: plan.step });
    expect(name).toBe("Replay after step 1");
    // The step the button starts from is the one right after the step the branch continues after.
    expect(Number(/from step (\d+)$/.exec(label ?? "")?.[1])).toBe(Number(/after step (\d+)$/.exec(name)?.[1]) + 1);
    expect(branchName({ relation: "replay", fromStep: plan.step, number: 2 }, 2)).toBe("Branch 2 · Replay after step 1");
  });

  it("keeps a replay from the input, and one with no known step, as they were", () => {
    expect(runVersionName({ relation: "replay", fromStep: 0 })).toBe("Replay from the start");
    expect(runVersionName({ relation: "replay", fromStep: null })).toBe("Replay from the start");
    expect(runVersionName({ relation: "replay" })).toBe("Replay");
  });

  it("leaves the other actions' names alone (retry's fork, run again, an edit-state fork)", () => {
    expect(runVersionName({ relation: "fork", fromStep: 3 })).toBe("Fork: step 3 run again");
    expect(runVersionName({ relation: "fork", fromStep: 1, editedNodeIds: ["route"] })).toBe("Fork: edited at Route");
  });
});
