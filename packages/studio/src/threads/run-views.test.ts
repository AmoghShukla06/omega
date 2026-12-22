// Deterministic store/read barriers, not live Python or LangGraph execution.
import { InMemoryWorkflowRunStore, type AgentWorkflow, type AgentWorkflowCheckpoint, type JsonObject, type WorkflowRunRecord } from "@omega/core";
import { STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioRunRegistry } from "../active-runs.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { runsRoutes } from "../routes/runs.js";
import { LegacyStudioRuns } from "../runs/legacy-runs.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioRunRecord } from "../summary/run-record.js";
import { listRunItems, readPlanningRunView, readRunView, runSummaries } from "./run-views.js";

const AT = "2026-01-01T00:00:00.000Z";
const workflow: AgentWorkflow = {
  id: "graph", name: "Graph", nodes: [{ id: "agent", kind: "agent" }], edges: [],
  metadata: { studioAdapter: "bridge", bridgeFramework: "langgraph", bridgeState: "native" }
};
function record(status: "waiting" | "succeeded" = "waiting"): WorkflowRunRecord {
  const checkpoint: AgentWorkflowCheckpoint = {
    id: status === "waiting" ? "interrupt" : "final", phase: status === "waiting" ? "waiting" : "finished",
    createdAt: AT, superstep: 0, completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [],
    state: { bridge: { entryId: workflow.id, state: "native" }, steps: [status === "waiting"
      ? { nodeId: "agent", status: "waiting", waiting: { kind: "interrupt" } }
      : { nodeId: "agent", status: "succeeded" }] }
  };
  return {
    id: "run", workflowId: workflow.id, traceId: "trace", status, createdAt: AT, updatedAt: AT,
    startedAt: AT, endedAt: AT, workflow, input: { input: null }, streamEvents: [],
    run: { id: "run", workflowId: workflow.id, traceId: "trace", status, startedAt: AT,
      endedAt: AT, supersteps: 1, output: null, steps: [], checkpoints: [checkpoint] }
  };
}
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
const stores: StudioDevStore[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const store of stores.splice(0)) store.close(); });
async function fixture() {
  const runs = new InMemoryWorkflowRunStore();
  const devStore = await StudioDevStore.open({ location: ":memory:", runs });
  stores.push(devStore);
  const registry = new StudioRunRegistry();
  // Every read is mocked: this legacy store never accesses the filesystem.
  const legacy = new LegacyStudioRuns("unused-legacy-fixture.json");
  vi.spyOn(legacy, "list").mockResolvedValue([]);
  const state = { devStore, reads: { runs, index: devStore.index, events: devStore.events, registry, legacy } } as StudioServerState;
  return { runs, devStore, registry, legacy, state };
}

describe("thread run summary evidence", () => {
  it("R36-RESUME-DURING-READ retries the listing snapshot when a resume finishes during its read", async () => {
    const { runs, registry, state } = await fixture();
    const entered = barrier(), release = barrier();
    let current = record();
    const list = vi.spyOn(runs, "list").mockImplementation(async () => [current]);
    list.mockImplementationOnce(async () => {
      const captured = current;
      entered.release();
      await release.promise;
      return [captured];
    });
    vi.spyOn(runs, "get").mockImplementation(async () => current);
    const pending = runSummaries(state);
    await entered.promise;
    current = record("succeeded");
    registry.touch(current.id);
    release.release();
    const summaries = await pending;
    expect(summaries.get(current.id)).toMatchObject({ status: "succeeded", lastCheckpointId: "final", nativeInterrupt: false });
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("R36-LIFECYCLE-CHURN returns the last coherent snapshot after at most three listing passes", async () => {
    const { runs, registry, state } = await fixture();
    let passes = 0;
    const list = vi.spyOn(runs, "list").mockImplementation(async () => {
      passes += 1;
      if (passes > 3) throw new Error("listing retry bound exceeded");
      registry.touch("unrelated-run");
      return [record(passes === 3 ? "succeeded" : "waiting")];
    });
    const get = vi.spyOn(runs, "get");
    expect((await runSummaries(state)).get("run")).toMatchObject({
      status: "succeeded", lastCheckpointId: "final", nativeInterrupt: false, bridgeCheckpointAt: AT
    });
    expect(list).toHaveBeenCalledTimes(3);
    expect(get).not.toHaveBeenCalled();
  });

  it.each(["before", "during"] as const)("R36-ABORTED-READ stops retries when aborted %s the listing", async when => {
    const { runs, registry, state } = await fixture();
    const controller = new AbortController();
    const list = vi.spyOn(runs, "list").mockImplementation(async () => {
      registry.touch("unrelated-run");
      controller.abort();
      return [record()];
    });
    if (when === "before") controller.abort();
    await expect(runSummaries(state, () => controller.signal.aborted)).rejects.toMatchObject({ name: "AbortError" });
    expect(list).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
  });

  it("R36-LEGACY-SINGLE-PASS derives evidence from the listed legacy record without get calls", async () => {
    const { runs, legacy, state } = await fixture();
    vi.spyOn(runs, "list").mockResolvedValue([]);
    vi.mocked(legacy.list).mockResolvedValue([record()]);
    const coreGet = vi.spyOn(runs, "get");
    const legacyGet = vi.spyOn(legacy, "get").mockResolvedValue(record());
    expect((await runSummaries(state)).get("run")).toMatchObject({ status: "waiting", origin: "legacy", nativeInterrupt: true });
    expect(coreGet).not.toHaveBeenCalled();
    expect(legacyGet).not.toHaveBeenCalled();
    expect(legacy.list).toHaveBeenCalledTimes(1);
  });

  it("R36-BAD-CURRENT-EVIDENCE leaves a malformed current bridge checkpoint local to its own run", async () => {
    const { runs, state } = await fixture();
    const waiting = record();
    const broken = { ...waiting, run: { ...waiting.run, checkpoints: [{ ...waiting.run.checkpoints[0]!, state: null }] } } as unknown as WorkflowRunRecord;
    vi.spyOn(runs, "list").mockResolvedValue([broken]);
    vi.spyOn(runs, "get").mockResolvedValue(broken);
    const summaries = await runSummaries(state);
    expect(summaries.get("run")).toMatchObject({ status: "waiting" });
    expect(summaries.get("run")?.nativeInterrupt).toBeUndefined();
  });
});

describe("run list item trace ids", () => {
  it("gives a run executing here its live attempt's trace, as its view does, and keeps the stored trace otherwise", async () => {
    const { runs, registry, state } = await fixture();
    const stored = record("succeeded");
    vi.spyOn(runs, "list").mockResolvedValue([stored]);
    expect((await listRunItems(state)).map(item => item.traceId)).toEqual(["trace"]);
    // A resume can mint a new trace: the attempt's snapshot names it while the stored source still has the first one.
    const snapshot = { ...stored.run, traceId: "live-trace", status: "running", endedAt: null, createdAt: AT, updatedAt: AT, executionId: "attempt", eventOffset: 0, approvals: [] };
    registry.active.set(stored.id, { snapshot } as unknown as Parameters<typeof registry.active.set>[1]);
    expect((await readRunView(state, stored.id)).traceId).toBe("live-trace");
    expect((await listRunItems(state)).map(item => item.traceId)).toEqual(["live-trace"]);
    expect((await listRunItems(state, undefined, undefined, "live-trace")).map(item => item.traceId)).toEqual(["live-trace"]);
    expect((await listRunItems(state, undefined, undefined, "trace")).map(item => item.traceId)).toEqual(["live-trace"]);
  });
});

const refusalSummary = "Not sent · Payroll's settings don't allow Trip Planner to ask. Contact Dana Okafor (Finance) to request access.";
const openResult = { status: "timed_out", code: "ask_timeout", askId: "handle-1", open: true, message: "The ask stayed open for Trip Planner to collect." };
const by = { callId: "collect-1", afterMs: 325 };

function askFinish(callId: string, toolName: string, result: JsonObject, options: { nodeId?: string; runId?: string; kind?: string } = {}): JsonObject {
  const status = result.status as string;
  return {
    kind: options.kind ?? "studio.tool.finished", workflowId: workflow.id, workflowRunId: options.runId ?? "run", timestamp: AT,
    nodeId: options.nodeId ?? "agent", nodeKind: "agent", metadata: { toolCall: {
      callId, toolName, ok: true, source: "model", tag: null, result,
      ask: { status, code: result.code ?? null, open: result.open === true, sent: 1, limit: 2, agentId: "payroll", agentName: "Payroll", runId: null },
      ...(toolName === "ask_agent_result" ? { collects: { callId: "ask-1", afterMs: by.afterMs } } : {})
    } }
  };
}

async function runGet(state: StudioServerState, operation = "getRun"): Promise<unknown> {
  const json = vi.fn();
  await runsRoutes.find(({ operationId }) => operationId === operation)!.handle({
    req: { headers: {} }, res: { once: vi.fn() }, url: new URL("http://localhost/studio/v1/runs/run"), params: { runId: "run" }, state, reply: { json }
  } as unknown as StudioRouteContext);
  expect(json).toHaveBeenCalledWith(200, expect.any(Object));
  return json.mock.calls[0]![1];
}

function askRecord(events: JsonObject[]): WorkflowRunRecord {
  const stored = record("succeeded");
  const output = { toolResults: [
    { id: "ask-1", name: "ask_agent", ok: true, content: openResult },
    { id: "ask-1", name: "ask_agent", ok: true, content: { ...openResult, askId: "another-handle" } },
    { id: "ask-1", name: "lookup", ok: true, content: openResult }
  ] };
  const step = { nodeId: "agent", kind: "agent" as const, status: "succeeded" as const, superstep: 0, startedAt: AT, endedAt: AT, input: null, output };
  const other = { ...step, nodeId: "other" };
  const checkpoints = stored.run.checkpoints.map((checkpoint) => ({ ...checkpoint, state: { nodes: { agent: output, other: output }, steps: [step, other] } }));
  return { ...stored, streamEvents: events, run: { ...stored.run, steps: [step, other], checkpoints } };
}

const start = (workflowRunId: string): JsonObject => ({ kind: "workflow.started", workflowRunId, workflowId: workflow.id, timestamp: AT });
const ask = askFinish("ask-1", "ask_agent", openResult, { runId: "first-execution" });
const collector = askFinish("collect-1", "ask_agent_result", { status: "done", askId: openResult.askId, answer: "Finally." }, { runId: "second-execution" });

it("run GET settles matching step and checkpoint results across executions without rewriting stored or planning views", async () => {
  const { state, runs } = await fixture();
  const stored = askRecord([start("first-execution"), ask, start("second-execution"), collector]);
  const before = structuredClone(stored);
  vi.spyOn(runs, "get").mockResolvedValue(stored);
  const base = { ...state, calls: { contentLane: "local" as const } } as StudioServerState;
  // The shown message reads collected: who collected the answer, in which call and when (collectedResult).
  const message = "The ask stayed open after the timeout. Trip Planner collected the answer in collect-1, 0.3 s after the ask.";
  const result = { ...openResult, message, open: false, collectedBy: by };
  const output = { toolResults: [
    { id: "ask-1", name: "ask_agent", ok: true, content: result },
    { id: "ask-1", name: "ask_agent", ok: true, content: { ...openResult, askId: "another-handle" } },
    { id: "ask-1", name: "lookup", ok: true, content: openResult }
  ] };
  const other = before.run.steps[1];
  const view = await runGet(base);
  expect(view).toMatchObject({
    steps: [{ output }, other],
    checkpoints: [{ state: { nodes: { agent: output, other: other?.output }, steps: [{ output }, other] } }],
    askCalls: [
      { callId: "ask-1", toolName: "ask_agent", ask: { open: false, collectedBy: by }, result },
      { callId: "collect-1", toolName: "ask_agent_result", ask: { open: false }, result: { status: "done", answer: "Finally." } }
    ]
  });
  expect(await runGet(base, "joinRun")).toEqual(view);
  expect(stored).toEqual(before);
  const planning = await readPlanningRunView(base, stored.id);
  expect(planning.steps).toEqual(before.run.steps);
  expect(planning.checkpoints).toEqual(before.run.checkpoints);
  expect(planning).not.toHaveProperty("askCalls");
});

it("run GET leaves a handle open if two sending finishes claim it", async () => {
  const { state, runs } = await fixture();
  const duplicate = askFinish("ask-1", "ask_agent", openResult, { nodeId: "other", runId: "first-execution" });
  const stored = askRecord([start("first-execution"), ask, duplicate, start("second-execution"), collector]);
  vi.spyOn(runs, "get").mockResolvedValue(stored);
  const view = await runGet({ ...state, calls: { contentLane: "local" } } as StudioServerState);
  expect(view).toMatchObject({ steps: stored.run.steps, checkpoints: stored.run.checkpoints, askCalls: [
    { ask: { open: true }, result: openResult }, { ask: { open: true }, result: openResult }, { ask: { open: false } }
  ] });
});

it("run GET keys tool result matches by strings even if an array has an inherited serializer", async () => {
  const { state, runs } = await fixture();
  const stored = askRecord([start("first-execution"), ask, start("second-execution"), collector]);
  vi.spyOn(runs, "get").mockResolvedValue(stored);
  const base = { ...state, calls: { contentLane: "local" } } as StudioServerState;
  const original = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
  Object.defineProperty(Array.prototype, "toJSON", { configurable: true, value(this: unknown[]) {
    return this.length === 4 && this[2] === "ask_agent" ? "collision" : this;
  } });
  let view: unknown;
  try { view = await runGet(base); }
  finally {
    if (original === undefined) Reflect.deleteProperty(Array.prototype, "toJSON");
    else Object.defineProperty(Array.prototype, "toJSON", original);
  }
  expect(view).toMatchObject({ steps: [
    { output: { toolResults: [{ content: { open: false, collectedBy: by } }, expect.anything(), expect.anything()] } },
    { output: stored.run.steps[1]?.output }
  ] });
});

it.each(["local", "off"] as const)("run GET uses only its own validated live ask finishes on the %s content lane", async (contentLane) => {
  const { state, registry } = await fixture();
  const result = { status: "refused", code: "ask_refused_by_target", message: "Payroll refused the ask. Dana Okafor (Finance) manages access.", refusalSummary };
  const events = [
    askFinish("foreign", "ask_agent", result, { runId: "another-run" }),
    askFinish("unrelated", "lookup", result),
    askFinish("malformed", "ask_agent", { ...result, status: "unknown" }),
    askFinish("in-progress", "ask_agent", result, { kind: "studio.tool.started" }),
    askFinish("ask-2", "ask_agent", result, { runId: "live-execution" })
  ];
  const snapshot = { ...record().run, status: "running", endedAt: null, createdAt: AT, updatedAt: AT, executionId: "live-execution", eventOffset: 0, approvals: [], checkpoints: [] };
  registry.active.set(snapshot.id, { snapshot, events } as unknown as Parameters<typeof registry.active.set>[1]);
  const view = await runGet({ ...state, calls: { contentLane } } as StudioServerState);
  const row = { callId: "ask-2", toolName: "ask_agent", ask: {
    status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", open: false, sent: 1, limit: 2, runId: null
  } };
  expect(view).toMatchObject({ status: "running", checkpoints: [] });
  expect(view).toHaveProperty("askCalls", [contentLane === "local" ? { ...row, result } : row]);
  expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunView" }, view, { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
});

it("run GET matches repeated call IDs to the retained child by ask handle", async () => {
  const { state, devStore, runs } = await fixture();
  const repeated = askFinish("ask-1", "ask_agent", { ...openResult, askId: "second-handle" });
  vi.spyOn(runs, "get").mockResolvedValue(askRecord([askFinish("ask-1", "ask_agent", openResult), repeated]));
  vi.spyOn(devStore.askedRuns!, "children").mockResolvedValue([
    { id: "child-one", traceId: "trace-one", agentId: "payroll", askId: "handle-1", startedAt: AT,
      parentId: "run", askedBy: { runId: "run", callId: "ask-1", agentId: "agent" } },
    { id: "child-two", traceId: "trace-two", agentId: "payroll", askId: "second-handle", startedAt: AT,
      parentId: "run", askedBy: { runId: "run", callId: "ask-1", agentId: "agent" } }
  ]);
  const view = await runGet({ ...state, calls: { contentLane: "off" } } as StudioServerState);
  expect(view).toMatchObject({ askCalls: [
    { callId: "ask-1", ask: { runId: "child-one" } }, { callId: "ask-1", ask: { runId: "child-two" } }
  ] });
});

it.each(["local", "off"] as const)("run GET projects a handle-only finish for inspection on the %s lane", async (contentLane) => {
  const { state, runs } = await fixture();
  const ask = { status: "timed_out", code: "ask_timeout", open: true, sent: 1, limit: 2, agentId: "travel-desk", agentName: "Travel Desk", runId: null };
  const finish: JsonObject = {
    kind: "studio.tool.finished", workflowId: workflow.id, workflowRunId: "run", timestamp: AT, nodeId: "agent", nodeKind: "agent",
    metadata: { toolCall: { callId: "send-1", toolName: "ask_agent", ok: true, source: "model", tag: null, ask, askId: "ask_exact" } }
  };
  vi.spyOn(runs, "get").mockResolvedValue(askRecord([finish]));
  const view = await runGet({ ...state, calls: { contentLane } } as StudioServerState);
  const row = { callId: "send-1", toolName: "ask_agent", ask };
  expect(view).toHaveProperty("askCalls", [contentLane === "local" ? { ...row, askId: "ask_exact" } : row]);
  expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunView" }, view, { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
});

it.each(["local", "external"] as const)("run GET and studioRunRecord project waiting / waiting_approval while a %s tool interrupt row is pending or resolving", async (backend) => {
  const { state, registry } = await fixture();
  const snapshot = { ...record().run, status: "running", endedAt: null, createdAt: AT, updatedAt: AT, executionId: "live-execution", eventOffset: 0, approvals: [], checkpoints: [] };
  registry.active.set(snapshot.id, { snapshot, events: [] } as unknown as Parameters<typeof registry.active.set>[1]);
  const baseRow = { id: "int_1", runId: snapshot.id, createdAt: AT, updatedAt: AT, resolution: null, tool: { callId: "call_1", toolName: "write_file", tag: null } };
  const pendingToolRow = { ...baseRow, kind: "tool", status: "pending" };
  const resolvingToolRow = { ...baseRow, kind: "tool", status: "resolving" };
  const resolvedToolRow = { ...baseRow, kind: "tool", status: "resolved" };
  const resolvingApprovalRow = { ...baseRow, kind: "approval", status: "resolving" };
  const makeState = (rows: readonly Record<string, unknown>[]) => ({
    ...state,
    calls: { contentLane: "off" },
    controls: {
      interrupts: backend === "local"
        ? { store: { forRun: () => [...rows] }, toolReviewNotes: async () => [] }
        : { store: { forRun: () => [] }, external: { forRun: async () => [...rows] }, toolReviewNotes: async () => [] }
    }
  }) as unknown as StudioServerState;

  for (const activeRow of [pendingToolRow, resolvingToolRow]) {
    const testState = makeState([activeRow]);
    const view = await runGet(testState);
    expect(view).toMatchObject({ status: "waiting", recordStatus: "waiting_approval" });
    const rec = await studioRunRecord(testState, { ...view, status: "running" });
    expect(rec).toMatchObject({ status: "waiting_approval", approvals: { waiting: 1 } });
  }
  expect(await runGet(makeState([resolvedToolRow]))).toMatchObject({ status: "running", recordStatus: "running" });
  expect(await runGet(makeState([resolvingApprovalRow]))).toMatchObject({ status: "running", recordStatus: "running" });
});
