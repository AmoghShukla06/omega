// @vitest-environment jsdom
// round 7 (grade r3, s7): a decision reads the same in Chat, in the story's wait row and in Timing, with the
// actor its record names: "Declined with an instruction by the access token", not "Declined by you with an instruction"
// in Timing beside the chat's "by the access token". Timing reads the actor from the run's decided interrupts (the
// trace tree's wait carries no actor), and says no actor when it cannot read them. Deterministic fixtures only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt, StudioInterruptDecision, StudioTraceStep, StudioTraceTree, StudioTraceWait } from "@omega/studio-protocol/client";
import { decidedWords } from "../interrupts/DecisionCard.js";
import { gedge, gnode, graphDoc, runView, step } from "../graph/map-test-runs.js";
import { decisionWords, stepRows } from "../story/step-rows.js";
import { TraceDetails } from "./TraceDetails.js";
import { traceTreeRows } from "./trace-rows.js";
import { TimingBody } from "./TimingView.js";
import { useRunTrace } from "./useRunTrace.js";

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

const ask = (decision: StudioInterruptDecision, actor: string): StudioInterrupt => ({
  id: "run_1:tool:refund-2", runId: "run_1", threadId: "thread_1", entryId: "refund-desk", workflowId: "refund-desk", kind: "tool",
  nodeId: "desk", label: "issue_refund", key: "refund-2", checkpointId: "cp", reason: "Refunds move money.", input: { order: "A-1042", amount: 80 },
  answerSchema: null, breakpoint: null, tool: { toolName: "issue_refund", callId: "refund-2", tag: null, risk: null, inputSchema: null },
  decisions: ["approve", "reject", "respond"], status: "resolved", createdAt: at(1_000), updatedAt: at(3_000), expiresAt: null,
  resolution: { decision, reason: null, answer: null, ...(decision === "respond" ? { response: "Call them first." } : {}), actor, resolvedAt: at(3_000), receiptId: "rc" }
}) as unknown as StudioInterrupt;

const STEP: StudioTraceStep = {
  kind: "step", id: "step:desk:1", parentId: null, nodeId: "desk", occurrence: 1, status: "succeeded", startedAt: at(0), endedAt: at(4_000), offsetMs: 0,
  durationMs: 4_000, nodeKind: "agent", input: null, output: null, error: null, agentMs: 2_000, humanWaitMs: 2_000, modelCalls: 0, toolCalls: 0,
  tokens: NO_TOKENS, cost: NO_COST
};
const wait = (decision: StudioInterruptDecision): StudioTraceWait => ({
  kind: "wait", id: "wait:run_1:tool:refund-2", parentId: null, nodeId: "desk", occurrence: 1, status: "waited", startedAt: at(1_000), endedAt: at(3_000),
  offsetMs: 1_000, durationMs: 2_000, waitKind: "tool", label: "issue_refund", decision, withdrawn: false
});
const treeOf = (decision: StudioInterruptDecision): StudioTraceTree => ({
  runId: "run_1", status: "succeeded", live: false, contentLane: "local", throughSeq: 9, startedAt: at(0), endedAt: at(4_000), wallMs: 4_000,
  agentMs: 2_000, humanWaitMs: 2_000, idleMs: 0, modelCalls: 0, toolCalls: 0, tokens: NO_TOKENS, cost: NO_COST, nodes: [STEP, wait(decision)]
});
const actors = new Map([["run_1:tool:refund-2", "token"]]);

/** What the chat's decided line says before its tool name ("Declined with an instruction by the access token"). */
const chatWords = (decision: StudioInterruptDecision, actor: string) => decidedWords(ask(decision, actor), ask(decision, actor).resolution!).split(" · ")[0];

describe("r7: one actor wording for a decision", () => {
  it("R7-ACTOR-ONE-WORDING: Chat, the story's wait row, the Timing row and its details say the same words for each decision", () => {
    const graph = graphDoc([gnode("desk", "agent", { label: "Refund desk" })], [gedge("desk", "desk")]);
    for (const decision of ["approve", "reject", "respond"] as const) {
      const chat = chatWords(decision, "token");
      expect(decisionWords(decision, "token")).toBe(chat);
      const story = stepRows({ view: runView("succeeded", [step("desk", "agent", 1, null)], []), graph, totals: undefined, decisions: [ask(decision, "token")] })
        .find((row) => row.kind === "wait");
      expect(story?.title).toBe(chat);
      const tree = treeOf(decision);
      expect(traceTreeRows(tree, (id) => id, actors).rows.find((row) => row.kind === "wait")?.label).toBe(chat);
      const details = renderToStaticMarkup(<TraceDetails node={tree.nodes[1]} tree={tree} actions={{}} actors={actors} />);
      expect(/data-testid="trace-decision"><dt>Decision<\/dt><dd>([^<]*)<\/dd>/.exec(details)?.[1]).toBe(chat);
    }
    expect(chatWords("respond", "token")).toBe("Declined with an instruction by the access token");
    expect(decisionWords("respond", "local")).toBe("Declined with an instruction by you");
  });

  it("R7-ACTOR-UNKNOWN: Timing names no actor when it does not know who decided (it does not assume you)", () => {
    expect(traceTreeRows(treeOf("respond"), (id) => id).rows.find((row) => row.kind === "wait")?.label).toBe("Declined with an instruction");
    expect(decisionWords("approve")).toBe("Approved");
  });
});

describe("r7: Timing reads the actor from the run's decided interrupts", () => {
  let root: Root, host: HTMLDivElement;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

  function Probe() {
    const loaded = useRunTrace("run_1", undefined);
    return <TimingBody loaded={loaded} run={undefined} runId="run_1" title={(id) => id} />;
  }
  const waitLabel = () => [...host.querySelectorAll<HTMLElement>('[data-testid="trace-span"]')]
    .find((node) => node.dataset.kind === "wait")?.querySelector(".trace-name")?.textContent;

  it("R7-ACTOR-TIMING-READ: the wait row says the access token, as the chat does", async () => {
    f.tree.mockReset().mockResolvedValue(treeOf("respond"));
    f.interrupts.mockReset().mockResolvedValue({ interrupts: [ask("respond", "token")] });
    await act(async () => root.render(<Probe />));
    await act(async () => { await Promise.resolve(); });
    expect(f.interrupts).toHaveBeenCalledWith({ runId: "run_1", status: "all" });
    expect(waitLabel()).toBe("Declined with an instruction by the access token");
    expect(host.textContent).not.toContain("by you");
  });

  it("R7-ACTOR-TIMING-FAILED: a failed read of the interrupts leaves the row with no actor", async () => {
    f.tree.mockReset().mockResolvedValue(treeOf("respond"));
    f.interrupts.mockReset().mockRejectedValue(new Error("offline"));
    await act(async () => root.render(<Probe />));
    await act(async () => { await Promise.resolve(); });
    expect(waitLabel()).toBe("Declined with an instruction");
    expect(host.textContent).not.toContain("by you");
  });
});
