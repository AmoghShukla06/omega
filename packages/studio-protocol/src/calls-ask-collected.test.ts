// step 4 and step 5 words in the protocol. An ask outcome may carry `collectedBy` ({ callId, afterMs }): a later
// ask_agent_result call collected the open ask (then `open` is false). The `studio.tool.finished` event of that
// collecting call carries `collects` ({ callId, afterMs }): the earlier call whose ask it collected, which the Calls list
// and the trace tree fold onto that call's `ask.collectedBy`. A limit stop is `not_sent`, a refusal `refused`.
import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { isStudioAskOutcome, parseStudioToolCallEvent, STUDIO_ASK_OUTCOME_STATUSES } from "./calls.js";

const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const outcomeRef = { $ref: "#/components/schemas/StudioAskOutcome" };
const eventRef = { $ref: "#/components/schemas/StudioToolCallEvent" };
const nodeCallRef = { $ref: "#/components/schemas/StudioNodeToolCall" };
const timedOut = { status: "timed_out", code: "ask_timeout", agentId: "archivist", agentName: "Archivist", sent: 1, limit: 2, runId: null, open: true };
const collected = { ...timedOut, open: false, collectedBy: { callId: "call-2", afterMs: 1_250 } };
const finished = (toolCall: Record<string, unknown>) => ({
  kind: "studio.tool.finished", timestamp: "2026-11-27T10:00:00.000Z", workflowId: "concierge", workflowRunId: "run_1", traceId: "trace_1",
  nodeId: "agent", nodeKind: "agent", metadata: { toolCall: { callId: "call-1", toolName: "ask_agent", source: "model", tag: null, ok: true, ...toolCall } }
});
const parseError = (value: unknown): string => { try { parseStudioToolCallEvent(value); return "parsed"; } catch (error) { return error instanceof Error ? error.message : String(error); } };

describe("an ask outcome's collectedBy", () => {
  it("an outcome a later call collected carries collectedBy { callId, afterMs } with open false: the guard, the event parser and the schema accept it", () => {
    expect(isStudioAskOutcome(collected)).toBe(true);
    expect(parseStudioToolCallEvent(finished({ ask: collected })).metadata.toolCall.ask).toEqual(collected);
    expect(validateStudioJsonSchema(outcomeRef, collected, document)).toEqual([]);
    expect(validateStudioJsonSchema(eventRef, finished({ ask: collected }), document)).toEqual([]);
    const row = { callId: "call-1", toolName: "ask_agent", source: "model", tag: null, status: "succeeded", startedAt: "2026-11-27T10:00:00.000Z", durationMs: 100,
      progress: [], error: null, arguments: null, ask: collected };
    expect(validateStudioJsonSchema(nodeCallRef, row, document)).toEqual([]);
  });

  it("REGRESSION GUARD: an outcome without collectedBy is valid as before", () => {
    expect(isStudioAskOutcome(timedOut)).toBe(true);
    expect(validateStudioJsonSchema(outcomeRef, timedOut, document)).toEqual([]);
  });

  it("an outcome with collectedBy and open true is refused by the guard and the event parser: a collected ask is not open", () => {
    const openCollected = { ...collected, open: true };
    expect(isStudioAskOutcome(openCollected)).toBe(false);
    expect(parseError(finished({ ask: openCollected }))).toContain("toolCall.ask must be an ask outcome");
  });

  it("a collectedBy that is null, misses a field, has another, or has a negative or non-number afterMs is refused", () => {
    for (const collectedBy of [null, { callId: "call-2" }, { afterMs: 5 }, { callId: "", afterMs: 5 }, { callId: "call-2", afterMs: -1 },
      { callId: "call-2", afterMs: "5" }, { callId: "call-2", afterMs: 5, extra: true }]) {
      const bad = { ...timedOut, open: false, collectedBy };
      expect(isStudioAskOutcome(bad), JSON.stringify(collectedBy)).toBe(false);
      expect(parseError(finished({ ask: bad }))).toContain("toolCall.ask must be an ask outcome");
      expect(validateStudioJsonSchema(outcomeRef, bad, document), JSON.stringify(collectedBy)).not.toEqual([]);
    }
  });
});

describe("a collecting call's collects", () => {
  it("studio.tool.finished of an ask_agent_result call carries collects { callId, afterMs }: the parser and the schema accept it", () => {
    const event = finished({ callId: "call-2", toolName: "ask_agent_result", collects: { callId: "call-1", afterMs: 1_250 } });
    expect(parseStudioToolCallEvent(event).metadata.toolCall.collects).toEqual({ callId: "call-1", afterMs: 1_250 });
    expect(validateStudioJsonSchema(eventRef, event, document)).toEqual([]);
  });

  it("a collects that misses a field or has a negative afterMs is refused", () => {
    for (const collects of [{ callId: "call-1" }, { callId: "call-1", afterMs: -3 }, { callId: 4, afterMs: 3 }, "call-1"]) {
      const event = finished({ callId: "call-2", toolName: "ask_agent_result", collects });
      expect(parseError(event), JSON.stringify(collects)).toContain("toolCall.collects");
      expect(validateStudioJsonSchema(eventRef, event, document), JSON.stringify(collects)).not.toEqual([]);
    }
  });
});

describe("ask outcome statuses: one word per state", () => {
  it("not_sent (a limit stop) and refused (a refusal) are both statuses, and a limit stop outcome is valid", () => {
    expect(STUDIO_ASK_OUTCOME_STATUSES).toEqual(expect.arrayContaining(["not_sent", "refused"]));
    const limit = { ...timedOut, status: "not_sent", code: "ask_run_limit", sent: 2, open: false };
    expect(isStudioAskOutcome(limit)).toBe(true);
    expect(validateStudioJsonSchema(outcomeRef, limit, document)).toEqual([]);
  });
});
