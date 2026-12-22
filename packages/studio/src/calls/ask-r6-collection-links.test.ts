import { expect, it, vi } from "vitest";
import type { JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { studioRunTotals } from "../summary/run-totals.js";
import { readAskCollections } from "./read-ask-collections.js";
import { studioTraceTree, type StudioTraceTreeInput } from "./trace-tree.js";

const t0 = Date.parse("2026-10-22T10:00:00.000Z");
const at = (second: number) => new Date(t0 + second * 1_000).toISOString();
const event = (second: number, callId: string, handle: string, status: "open" | "failed" | "done", runId: string | null = null): JsonObject => ({
  kind: "studio.tool.finished", timestamp: at(second), workflowId: "planner", workflowRunId: "asking", nodeId: `node-${second}`, metadata: { toolCall: {
    callId, askId: handle, toolName: status === "open" ? "ask_agent" : "ask_agent_result", source: "model", tag: null, ok: true,
    ask: { status, code: null, agentId: "desk", agentName: null, runId, sent: 1, limit: 2, open: status === "open" }
  } }
});
const log = (...events: JsonObject[]) => events.map((event, i) => ({ seq: i + 1, event }));
const trace = (events: ReturnType<typeof log>, other: Partial<StudioTraceTreeInput>) => {
  const runId = "asking", now = t0 + 5_000, pricedNow = () => false;
  const totals = studioRunTotals({ runId, status: "succeeded", events, waits: [], now, pricedNow });
  return studioTraceTree({ runId, contentLane: "off", events, steps: [], waits: [], totals, now, pricedNow, ...other });
};

it("reusing a failed collector's call ID cannot turn that sender's forward link into a success", () => {
  const events = log(event(1, "send-fail", "handle-fail", "open"), event(2, "collect-shared", "handle-fail", "failed"),
    event(3, "send-done", "handle-done", "open"), event(4, "collect-shared", "handle-done", "done", "run_done"));
  const tree = trace(events, { askedRunIds: new Map([[1, "run_failed"], [3, "run_done"]]) });
  expect(tree.askedRuns).toMatchObject([
    { askCallId: "send-fail", toRunId: "run_failed", status: "failed" },
    { askCallId: "send-done", toRunId: "run_done", status: "done" }
  ]);
});

it("a collection in the next turn closes the original send's forward link without copying the collector row", async () => {
  const rows = ["asking", "later"].map((id, i) => ({ id, startedAt: at(i * 2), workflowId: "planner",
    workflow: { metadata: { studioAdapter: "omega-agent" } }, input: { sessionId: "thread" }
  }));
  const run = { id: "asking", threadId: "thread", startedAt: at(0) } as StudioRunView;
  const state = { devStore: { runStore: { index: { get: vi.fn(async (id: string) => rows.find((row) => row.id === id)) },
    events: { list: vi.fn(async () => log(event(3, "next-collect", "handle", "done", "run_desk"))) }
  }, threads: { runsOf: () => rows.map(({ id }) => id) }, runStoreExternal: false } } as unknown as StudioServerState;
  const events = log(event(1, "send", "handle", "open"));
  const links = { askedRunIds: new Map([[1, "run_desk"]]) };
  expect(trace(events, links).askedRuns).toMatchObject([{ toRunId: "run_desk", status: "open" }]);
  const askHistory = await readAskCollections(state, run, events);
  const tree = trace(events, { ...links, ...(askHistory === undefined ? {} : { askHistory }) });
  expect(tree.askedRuns).toMatchObject([{ askCallId: "send", toRunId: "run_desk", status: "done" }]);
  expect(tree.nodes).toMatchObject([{ kind: "tool", call: { callId: "send", ask: { open: false, status: "open" } } }]);
});

it("refused ask_agent calls are counted in askedRuns with refused status instead of 0 asks sent", () => {
  const refusedEvent: JsonObject = {
    kind: "studio.tool.finished", timestamp: at(1), workflowId: "planner", workflowRunId: "asking", nodeId: "node-1",
    metadata: {
      toolCall: {
        callId: "send-refused", toolName: "ask_agent", source: "model", tag: null, ok: false,
        ask: { status: "refused", code: "policy_denied", agentId: "desk", agentName: "Desk", runId: null, sent: 0, limit: 2, open: false }
      }
    }
  };
  const tree = trace(log(refusedEvent), {});
  expect(tree.askedRuns).toMatchObject([
    { askCallId: "send-refused", callId: "send-refused", toolName: "ask_agent", agentId: "desk", agentName: "Desk", status: "refused" }
  ]);
});
