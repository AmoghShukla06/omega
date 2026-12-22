// round 7 (blind grade r3, s7 Timing): the Timing header said "1 tool call" beside the one tool row, which read
// "Not run" (the reviewer answered it with an instruction, so it did not run). The header still counts the call the server
// counted, and says when it, or some of them, did not run: "1 tool call (not run)", "3 tool calls (1 not run)".
// Deterministic fixtures only: no server and no model.
import { describe, expect, it } from "vitest";
import type { StudioTraceStep, StudioTraceToolCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { traceTreeRows } from "./trace-rows.js";

const T0 = Date.parse("2026-11-28T07:09:00.000Z");
const at = (ms: number | null) => (ms === null ? null : new Date(T0 + ms).toISOString());
const none = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
const step: StudioTraceStep = {
  id: "step:refund-desk:1", parentId: null, nodeId: "refund-desk", occurrence: 1, status: "succeeded", startedAt: at(0), endedAt: at(900), offsetMs: 0,
  durationMs: 900, kind: "step", nodeKind: "agent", input: null, output: null, error: null, agentMs: 900, humanWaitMs: 0, modelCalls: 0, toolCalls: 1,
  tokens: none, cost: { usd: null, pricedCalls: 0, unpriced: [] }
} as unknown as StudioTraceStep;
const tool = (callId: string, status: "succeeded" | "not-run"): StudioTraceToolCall => ({
  id: `tool:${callId}`, parentId: step.id, nodeId: "refund-desk", occurrence: 1, status, kind: "tool",
  startedAt: status === "not-run" ? null : at(100), endedAt: status === "not-run" ? null : at(110), offsetMs: status === "not-run" ? null : 100,
  durationMs: status === "not-run" ? null : 10,
  call: { callId, toolName: "issue_refund", source: "model", tag: null, status, startedAt: status === "not-run" ? null : at(100),
    durationMs: status === "not-run" ? null : 10, progress: [], error: null, arguments: null, result: null }
}) as unknown as StudioTraceToolCall;
const tree = (calls: readonly StudioTraceToolCall[]): StudioTraceTree => ({
  runId: "run_1", status: "succeeded", live: false, contentLane: "local", throughSeq: 9, startedAt: at(0), endedAt: at(900), wallMs: 900,
  agentMs: 900, humanWaitMs: 0, idleMs: 0, modelCalls: 0, toolCalls: calls.length, tokens: none, cost: { usd: null, pricedCalls: 0, unpriced: [] },
  nodes: [step, ...calls]
}) as unknown as StudioTraceTree;
const title = (nodeId: string) => nodeId;

describe("s7 Timing: the header does not count a call that did not run as a plain tool call", () => {
  it("says 1 tool call (not run) beside the one tool row that reads Not run", () => {
    const timing = traceTreeRows(tree([tool("refund-2", "not-run")]), title);
    expect(timing.rows.find((row) => row.kind === "tool")!.meta).toMatch(/^Not run/);
    expect(timing.summary).toContain("1 tool call (not run)");
    expect(timing.summary).not.toMatch(/1 tool call(?! \(not run\))/);
  });

  it("says how many of several did not run, and nothing more when every call ran", () => {
    const some = traceTreeRows(tree([tool("a", "succeeded"), tool("b", "not-run"), tool("c", "succeeded")]), title);
    expect(some.summary).toContain("3 tool calls (1 not run)");
    const both = traceTreeRows(tree([tool("a", "not-run"), tool("b", "not-run")]), title);
    expect(both.summary).toContain("2 tool calls (not run)");
    const ran = traceTreeRows(tree([tool("a", "succeeded")]), title);
    expect(ran.summary).toContain("1 tool call");
    expect(ran.summary).not.toContain("not run");
  });
});
