// An ask_agent call's own outcome on Studio's tool call events: `studio.tool.finished` carries `ask`, core's
// askOutcome of the raw result (before the model's copy), next to `ok`. It is run state (ids, names, status, code,
// counts), not content: with the content lane off the arguments and result are dropped and `ask` stays. The Calls
// list and the trace tree copy it onto the call; another tool's call carries none.
import { describe, expect, it } from "vitest";
import { askOutcome, type AgentWorkflowStreamEvent, type JsonObject } from "@omega/core";
import { STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, type StudioAskOutcome, type StudioToolCall, type StudioTraceToolCall } from "@omega/studio-protocol";
import { contentLaneEvent } from "../content-lane/content-lane.js";
import { redactStudioValue, StudioSecretValues } from "../http/redaction.js";
import { studioRunTotals } from "../summary/run-totals.js";
import { foldNodeCalls } from "./node-calls.js";
import { studioCallStepHooks } from "./step-hooks.js";
import { studioTraceTree } from "./trace-tree.js";

const T0 = Date.parse("2026-10-22T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const ctx = { workflow: { id: "w" }, workflowRunId: "wr_1", traceId: "tr_1", node: { id: "planner", kind: "agent" }, agent: {} } as never;

const REFUSED: JsonObject = {
  askId: "ask_0001", status: "refused", agent: { id: "payroll", name: "Payroll" }, code: "ask_refused_by_target",
  message: "Payroll's settings refused this ask: they don't list Trip Planner.\nDetail: ask_refused_by_target; not counted.", asks: { sent: 1, limit: 2 }
};
const OPEN: JsonObject = {
  askId: "ask_0002", status: "timed_out", agent: { id: "travel-desk", name: "Travel Desk" }, code: "ask_timeout", open: true,
  message: "Travel Desk was still working when Trip Planner stopped waiting.", asks: { sent: 1, limit: 2 }
};

/** The events the hooks emit for one model tool call that returned `content`. */
async function called(name: string, content: JsonObject, args: JsonObject = { agent: "payroll", request: "What is the allowance?" }) {
  const events: AgentWorkflowStreamEvent[] = [];
  const hooks = studioCallStepHooks({ emit: (event) => { events.push(event); }, toolOf: () => ({ name, annotations: { readOnly: false, destructive: false } }) as never });
  const options = hooks.agentRunOptions!(ctx) as {
    onToolExecutionStarted: (call: unknown) => Promise<void>; onToolExecutionSettled: (result: unknown) => Promise<void>;
  };
  await options.onToolExecutionStarted({ id: "a1", name, arguments: args });
  await options.onToolExecutionSettled({ id: "a1", name, ok: true, content });
  return events;
}
const toolCallOf = (event: AgentWorkflowStreamEvent | undefined) => (event as unknown as { metadata: { toolCall: StudioToolCall & { ask?: StudioAskOutcome } } }).metadata.toolCall;

describe("studio.tool.finished carries an ask's own outcome", () => {
  it("an ask_agent call: ask is core's askOutcome of the raw result, next to ok", async () => {
    const events = await called("ask_agent", REFUSED);
    const finished = toolCallOf(events.find((event) => (event.kind as string) === "studio.tool.finished"));
    expect(finished.ok).toBe(true);
    expect(finished.ask).toEqual({
      status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", sent: 1, limit: 2, runId: null, open: false
    });
    expect(finished.ask).toEqual(askOutcome("ask_agent", REFUSED));
    // The protocol's mirror takes core's value as it is.
    const mirrored: StudioAskOutcome | undefined = askOutcome("ask_agent", OPEN);
    expect(mirrored).toMatchObject({ status: "timed_out", open: true });
    expect(toolCallOf(events[0]).ask).toBeUndefined(); // started: nothing is known of the outcome
  });

  it("ask_agent_result and a timed-out open ask", async () => {
    const events = await called("ask_agent_result", OPEN, { askId: "ask_0002" });
    expect(toolCallOf(events.at(-1)).ask).toMatchObject({ status: "timed_out", code: "ask_timeout", open: true, agentName: "Travel Desk" });
  });

  it("keeps a bounded structured answer prefix when the streamed result is truncated", async () => {
    const answer = "A long answer with a visible start. " + "A".repeat(16_000);
    const events = await called("ask_agent", { askId: "ask_long", status: "done", answer });
    expect(toolCallOf(events.at(-1)).result).toMatchObject({ studioTruncated: true, answer: answer.slice(0, 200) });
    expect(toolCallOf(contentLaneEvent(events.at(-1)!, "off")).result).toBeUndefined();
  });

  it("does not expose half a secret at the end of a clipped ask answer", async () => {
    const secret = "secret-value-crossing-the-cut";
    const visible = "A".repeat(193);
    const events = await called("ask_agent", { status: "done", answer: visible + secret + "A".repeat(16_000) });
    const result = toolCallOf(events.at(-1)).result;
    const secrets = new StudioSecretValues([secret]);
    expect(redactStudioValue(result, secrets.redact)).toMatchObject({ answer: visible });
  });

  it("another tool's call carries no ask, even with a result shaped like one", async () => {
    const events = await called("lookup_order", REFUSED, { order_id: "A-1001" });
    expect(Object.hasOwn(toolCallOf(events.at(-1)), "ask")).toBe(false);
  });

  it("with the content lane off the arguments and result are dropped and ask stays", async () => {
    const events = await called("ask_agent", REFUSED);
    const off = events.map((event) => contentLaneEvent(event, "off")!);
    const finished = toolCallOf(off.at(-1));
    expect(finished).not.toHaveProperty("result");
    expect(toolCallOf(off[0])).not.toHaveProperty("arguments");
    expect(finished.ask).toMatchObject({ status: "refused", code: "ask_refused_by_target", agentName: "Payroll" });
    expect(JSON.stringify(off)).not.toContain("settings refused this ask");
    expect(JSON.stringify(off)).not.toContain("What is the allowance?");
  });
});

describe("the Calls list and the trace tree copy ask onto the call", () => {
  const logged = async (lane: "local" | "off") => {
    const hooked = [...await called("ask_agent", REFUSED), ...await called("ask_agent", OPEN, { agent: "travel-desk", request: "Which train?" })]
      .map((event, index) => {
        const kept = contentLaneEvent(event, lane)!;
        const toolCall = toolCallOf(kept);
        // Two calls, one id each; times spread out so each call has its own start and end.
        return { ...kept, timestamp: at(100 + index * 10), metadata: { toolCall: { ...toolCall, callId: index < 2 ? "a1" : "a2" } } } as unknown as JsonObject;
      });
    const events: JsonObject[] = [
      { kind: "workflow.started", timestamp: at(0), workflowId: "w", workflowRunId: "wr_1", traceId: "tr_1" },
      { kind: "workflow.step.started", timestamp: at(50), workflowId: "w", workflowRunId: "wr_1", traceId: "tr_1", nodeId: "planner", step: { nodeId: "planner", status: "running" } },
      ...hooked,
      { kind: "workflow.step.finished", timestamp: at(500), workflowId: "w", workflowRunId: "wr_1", traceId: "tr_1", nodeId: "planner", step: { nodeId: "planner", status: "succeeded" } },
      { kind: "workflow.finished", timestamp: at(501), workflowId: "w", workflowRunId: "wr_1", traceId: "tr_1" }
    ];
    return events.map((event, index) => ({ seq: index + 1, event }));
  };

  it.each(["local", "off"] as const)("content lane %s", async (lane) => {
    const events = await logged(lane);
    const listed = foldNodeCalls(events as never, "planner", []).calls.flatMap((row) => (row.kind === "tool" ? [row.call] : []));
    expect(listed.map((call) => call.ask?.status)).toEqual(["refused", "timed_out"]);
    expect(listed.map((call) => call.status)).toEqual(["succeeded", "succeeded"]);

    const now = T0 + 5_000;
    const pricedNow = () => true;
    const totals = studioRunTotals({ runId: "run_1", status: "succeeded", events: events as never, waits: [], now, pricedNow });
    const tree = studioTraceTree({ runId: "run_1", contentLane: lane, events: events as never, steps: [], waits: [], totals, now, pricedNow });
    const tools = tree.nodes.filter((node): node is StudioTraceToolCall => node.kind === "tool");
    expect(tools.map((node) => node.call.ask)).toEqual([askOutcome("ask_agent", REFUSED), askOutcome("ask_agent", OPEN)]);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
  });
});

describe("step 4: the Calls list and the trace tree mark a collected ask whatever order its events came in", () => {
  const outcome = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
    status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: "run_desk_1", open: false, ...extra
  });
  const OPEN_ASK = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true });
  const base = (kind: string, ms: number, extra: JsonObject = {}): JsonObject =>
    ({ kind, timestamp: at(ms), workflowId: "w", workflowRunId: "wr_1", traceId: "tr_1", nodeId: "planner", ...extra });
  const toolEvent = (kind: string, ms: number, callId: string, toolName: string, extra: Record<string, unknown> = {}) =>
    base(kind, ms, { metadata: { toolCall: { callId, toolName, source: "model", tag: "writes", ...extra } as unknown as JsonObject } });
  const finishedAsk = (ms: number) => toolEvent("studio.tool.finished", ms, "ask-1", "ask_agent", { ok: true, error: null, durationMs: 3000, ask: OPEN_ASK });
  const finishedCollect = (ms: number) => toolEvent("studio.tool.finished", ms, "collect-1", "ask_agent_result",
    { ok: true, error: null, durationMs: 6000, ask: outcome({ sent: 2 }), collects: { callId: "ask-1", afterMs: 9300 } });
  const logged = (middle: JsonObject[]) => [
    { kind: "workflow.started", timestamp: at(0), workflowId: "w", workflowRunId: "wr_1", traceId: "tr_1" },
    base("workflow.step.started", 10, { step: { nodeId: "planner", status: "running" } }),
    ...middle,
    base("workflow.step.finished", 20_000, { step: { nodeId: "planner", status: "succeeded" } }),
    { kind: "workflow.finished", timestamp: at(20_001), workflowId: "w", workflowRunId: "wr_1", traceId: "tr_1" }
  ].map((event, index) => ({ seq: index + 1, event: event as JsonObject }));
  const ORDERS: ReadonlyArray<readonly [string, JsonObject[]]> = [
    ["the collect's finish before the ask's own finish", [
      toolEvent("studio.tool.started", 100, "ask-1", "ask_agent", { arguments: { agent: "travel-desk", request: "Hotels?" } }),
      toolEvent("studio.tool.started", 3200, "collect-1", "ask_agent_result", { arguments: { askId: "ask_1" } }),
      finishedCollect(9400), finishedAsk(9500)
    ]],
    ["a later finish of the ask after the collect", [
      toolEvent("studio.tool.started", 100, "ask-1", "ask_agent", { arguments: { agent: "travel-desk", request: "Hotels?" } }),
      finishedAsk(3100),
      toolEvent("studio.tool.started", 3200, "collect-1", "ask_agent_result", { arguments: { askId: "ask_1" } }),
      finishedCollect(9400), finishedAsk(9500)
    ]]
  ];
  const COLLECTED = { status: "timed_out", code: "ask_timeout", open: false, collectedBy: { callId: "collect-1", afterMs: 9300 } };

  it.each(ORDERS)("step 4: the Calls list, %s: ask-1 reads collected by collect-1", (_name, middle) => {
    const listed = foldNodeCalls(logged(middle) as never, "planner", []).calls.flatMap((row) => (row.kind === "tool" ? [row.call] : []));
    expect(listed.find((call) => call.callId === "ask-1")?.ask).toMatchObject(COLLECTED);
  });

  it.each([true, false])("keeps asks on different nodes separate when their model call ids match (handles kept: %s)", (withHandles) => {
    const events = logged([
      toolEvent("studio.tool.started", 100, "ask-1", "ask_agent"),
      { ...toolEvent("studio.tool.started", 200, "ask-1", "ask_agent"), nodeId: "writer" },
      toolEvent("studio.tool.finished", 3100, "ask-1", "ask_agent", { ok: true, ask: OPEN_ASK, ...(withHandles ? { askId: "ask_planner" } : {}) }),
      { ...toolEvent("studio.tool.finished", 3200, "ask-1", "ask_agent", { ok: true, ask: OPEN_ASK, ...(withHandles ? { askId: "ask_writer" } : {}) }), nodeId: "writer" },
      toolEvent("studio.tool.finished", 9400, "collect-1", "ask_agent_result", {
        ok: true, ask: outcome({}), collects: { callId: "ask-1", afterMs: 9300 }, ...(withHandles ? { askId: "ask_planner" } : {})
      })
    ]);
    const expected = { planner: withHandles ? COLLECTED : OPEN_ASK, writer: OPEN_ASK };
    for (const node of ["planner", "writer"] as const) {
      const calls = foldNodeCalls(events, node, []).calls;
      expect(calls.find((row) => row.kind === "tool" && row.call.callId === "ask-1")).toMatchObject({ call: { ask: expected[node] } });
    }

    const now = T0 + 30_000;
    const pricedNow = () => true;
    const totals = studioRunTotals({ runId: "run_1", status: "succeeded", events, waits: [], now, pricedNow });
    const tree = studioTraceTree({ runId: "run_1", contentLane: "off", events, steps: [], waits: [], totals, now, pricedNow });
    const asks = tree.nodes.filter((node): node is StudioTraceToolCall => node.kind === "tool" && node.call.callId === "ask-1");
    expect(Object.fromEntries(asks.map((node) => [node.nodeId, node.call.ask]))).toMatchObject(expected);
    expect(new Set(asks.map(({ id }) => id)).size).toBe(2);
  });

  it.each(ORDERS)("step 4: the trace tree, %s: ask-1 reads collected by collect-1", (_name, middle) => {
    const events = logged(middle);
    const now = T0 + 30_000;
    const pricedNow = () => true;
    const totals = studioRunTotals({ runId: "run_1", status: "succeeded", events: events as never, waits: [], now, pricedNow });
    const tree = studioTraceTree({ runId: "run_1", contentLane: "local", events: events as never, steps: [], waits: [], totals, now, pricedNow });
    const tools = tree.nodes.filter((node): node is StudioTraceToolCall => node.kind === "tool");
    expect(tools.find((node) => node.call.callId === "ask-1")?.call.ask).toMatchObject(COLLECTED);
  });
});
