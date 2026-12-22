// @vitest-environment jsdom
// round 7 (verifier, timing actor): reading who made a decision is an extra read beside the trace. Timing shows
// the trace as soon as the trace read lands, with the decision words alone ("Declined with an instruction"), and adds
// the actor when the run's interrupts are read. A slow interrupts read does not hold the panel on "Reading the timing…"
// nor stop a live run's trace from being read again, and a failed one leaves the panel as it was. Deterministic fixtures only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt, StudioTraceStep, StudioTraceTree, StudioTraceWait } from "@omega/studio-protocol/client";
import { TimingBody } from "./TimingView.js";
import { TRACE_FOLLOW_MS, useRunTrace } from "./useRunTrace.js";
import type { RunModel } from "../run/run-model.js";

const f = vi.hoisted(() => ({
  tree: vi.fn(async (): Promise<unknown> => undefined),
  interrupts: vi.fn(async (_filter: unknown): Promise<unknown> => ({ interrupts: [] })),
  session: { connection: { call: (read: (api: unknown) => unknown) => read({}), subscribeIdentity: () => () => undefined, info: undefined }, epoch: 1, gate: { kind: "ready" } }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => f.session }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  getRunTraceTree: () => f.tree(), listInterrupts: (_api: unknown, filter: unknown) => f.interrupts(filter)
}));

const at = (ms: number) => new Date(Date.parse("2026-11-27T22:13:00.000Z") + ms).toISOString();
const NO_COST = { usd: null, pricedCalls: 0, unpriced: [] };
const NO_TOKENS = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };

const STEP: StudioTraceStep = {
  kind: "step", id: "step:desk:1", parentId: null, nodeId: "desk", occurrence: 1, status: "succeeded", startedAt: at(0), endedAt: at(4_000), offsetMs: 0,
  durationMs: 4_000, nodeKind: "agent", input: null, output: null, error: null, agentMs: 2_000, humanWaitMs: 2_000, modelCalls: 0, toolCalls: 0,
  tokens: NO_TOKENS, cost: NO_COST
};
const WAIT: StudioTraceWait = {
  kind: "wait", id: "wait:run_1:tool:refund-2", parentId: null, nodeId: "desk", occurrence: 1, status: "waited", startedAt: at(1_000), endedAt: at(3_000),
  offsetMs: 1_000, durationMs: 2_000, waitKind: "tool", label: "issue_refund", decision: "respond", withdrawn: false
};
const treeOf = (live: boolean): StudioTraceTree => ({
  runId: "run_1", status: live ? "running" : "succeeded", live, contentLane: "local", throughSeq: 9, startedAt: at(0), endedAt: live ? null : at(4_000),
  wallMs: 4_000, agentMs: 2_000, humanWaitMs: 2_000, idleMs: 0, modelCalls: 0, toolCalls: 0, tokens: NO_TOKENS, cost: NO_COST, nodes: [STEP, WAIT]
});
const ASK = {
  id: "run_1:tool:refund-2", runId: "run_1", kind: "tool", status: "resolved",
  resolution: { decision: "respond", reason: null, answer: null, response: "Call them first.", actor: "token", resolvedAt: at(3_000), receiptId: "rc" }
} as unknown as StudioInterrupt;

/** A read that lands when the test says so. */
function held<T>() {
  let land!: (value: T) => void, fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => { land = resolve; fail = reject; });
  return { promise, land, fail };
}

describe("r7: Timing does not wait on who decided", () => {
  let root: Root, host: HTMLDivElement;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  function Probe({ run }: { readonly run?: RunModel | undefined }) {
    const loaded = useRunTrace("run_1", run);
    return <><span data-testid="state">{loaded.state}</span><TimingBody loaded={loaded} run={undefined} runId="run_1" title={(id) => id} /></>;
  }
  const state = () => host.querySelector('[data-testid="state"]')?.textContent;
  const waitLabel = () => [...host.querySelectorAll<HTMLElement>('[data-testid="trace-span"]')]
    .find((node) => node.dataset.kind === "wait")?.querySelector(".trace-name")?.textContent;

  it("R7-ACTOR-NOT-BLOCKING: the trace shows while the interrupts read is pending, and the actor fills in when it lands", async () => {
    const actors = held<unknown>();
    f.tree.mockReset().mockResolvedValue(treeOf(false));
    f.interrupts.mockReset().mockReturnValue(actors.promise);
    await act(async () => root.render(<Probe />));
    await act(async () => { await Promise.resolve(); });
    expect(f.interrupts).toHaveBeenCalledWith({ runId: "run_1", status: "all" });
    expect(state()).toBe("ready");
    expect(host.textContent).not.toContain("Reading the timing");
    expect(waitLabel()).toBe("Declined with an instruction");
    await act(async () => { actors.land({ interrupts: [ASK] }); await actors.promise; });
    expect(waitLabel()).toBe("Declined with an instruction by the access token");
  });

  it("R7-ACTOR-FAIL-LATE: an interrupts read that fails after the trace shows leaves the panel with the decision alone", async () => {
    const actors = held<unknown>();
    f.tree.mockReset().mockResolvedValue(treeOf(false));
    f.interrupts.mockReset().mockReturnValue(actors.promise);
    await act(async () => root.render(<Probe />));
    await act(async () => { await Promise.resolve(); });
    await act(async () => { actors.fail(new Error("offline")); await actors.promise.catch(() => undefined); });
    expect(state()).toBe("ready");
    expect(waitLabel()).toBe("Declined with an instruction");
  });

  it("R7-ACTOR-POLLS: a live run's trace is read again while the interrupts read is pending", async () => {
    vi.useFakeTimers();
    f.tree.mockReset().mockResolvedValue(treeOf(true));
    f.interrupts.mockReset().mockReturnValue(new Promise(() => {}));
    const run = { runId: "run_1", status: "running", nodes: {} } as unknown as RunModel;
    await act(async () => root.render(<Probe run={run} />));
    await act(async () => { await Promise.resolve(); });
    expect(state()).toBe("ready");
    expect(f.tree).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(TRACE_FOLLOW_MS); });
    expect(f.tree).toHaveBeenCalledTimes(2);
  });
});
