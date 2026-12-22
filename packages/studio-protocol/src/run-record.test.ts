import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import {
  RUN_RECORD_ACTOR_KINDS, RUN_RECORD_SCHEMA, RUN_RECORD_STATUS_REASONS, RUN_RECORD_TERMINAL_STATUSES, THREAD_TOTALS_SCHEMA, deriveRunRecord, deriveThreadTotals,
  isRunRecordStatusReason, runRecordActorDisplay,
  type RunRecordFacts, type RunRecordRun, type RunRecordV1
} from "./run-record.js";
import type { JsonObject } from "./json.js";

// Conformance fixtures for the one run record (omega.run-record/v1). The same JSON file is what the EE daemon's vendored
// Core reads: every surface (CLI, Studio, omega serve, Console) renders the record these functions give, so one run
// shows one number for steps, tokens, cost and status everywhere.

interface RunCase { name: string; run: RunRecordRun; events: JsonObject[]; facts?: RunRecordFacts; expect: Record<string, unknown> }
interface ThreadCase { name: string; threadId: string; records: RunRecordV1[]; expect: Record<string, unknown> }
const fixtures = JSON.parse(readFileSync(new URL("../fixtures/run-record-conformance.json", import.meta.url), "utf8")) as {
  runs: RunCase[]; threads: ThreadCase[];
};
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const schemaOf = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/** `null` in an expectation says the field is absent. */
function expectExact(actual: object, expected: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(expected)) {
    if (value === null) expect(Object.hasOwn(actual, key), `${key} is absent`).toBe(false);
    else if (typeof value === "object") expectExact((actual as Record<string, object>)[key]!, value as Record<string, unknown>);
    else expect((actual as Record<string, unknown>)[key], key).toBe(value);
  }
}

describe("deriveRunRecord conformance fixtures", () => {
  it.each(fixtures.runs.map((item) => [item.name, item] as const))("%s", (_name, item) => {
    const record = deriveRunRecord(item.run, item.events, item.facts);
    expect(record.schema).toBe(RUN_RECORD_SCHEMA);
    expect(record.runId).toBe(item.run.id);
    for (const [key, value] of Object.entries(item.expect)) {
      if (value === null) expect(Object.hasOwn(record, key), `${key} is absent`).toBe(false);
      // A refusal's cause and next step are words; the fixture pins its kind and code. Every other field is exact.
      else if (key === "refusal") expect(record.refusal, key).toMatchObject(value as object);
      else expect((record as unknown as Record<string, unknown>)[key], key).toEqual(value);
    }
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), JSON.parse(JSON.stringify(record)), document)).toEqual([]);
  });

  it("every fixture keeps the record's rules: steps add up, approvals.waiting is steps.waitingApproval, a terminal record shows nothing pending, a refusal names the reason", () => {
    for (const item of fixtures.runs) {
      const record = deriveRunRecord(item.run, item.events, item.facts);
      const { steps } = record;
      expect(steps.total, item.name).toBe(steps.finished + steps.failed + steps.running + steps.waitingApproval);
      expect(steps.timedOut, item.name).toBeLessThanOrEqual(steps.failed);
      if (record.approvals !== undefined) expect(record.approvals.waiting, item.name).toBe(steps.waitingApproval);
      if ((RUN_RECORD_TERMINAL_STATUSES as readonly string[]).includes(record.status)) {
        expect(steps.running + steps.waitingApproval, item.name).toBe(0);
        expect(record.times.endedAt, item.name).toBeDefined();
      }
      if (record.refusal !== undefined) expect(record.statusReason, item.name).toBe(record.refusal.code);
      if (record.cost !== undefined) expect(record.cost.scope, item.name).toBe("run");
    }
  });

  it("one run gives one record: the list path ({seq, event} rows) and the detail path (bare events) agree on steps, tokens, cost and status", () => {
    const item = fixtures.runs[0]!;
    const detail = deriveRunRecord(item.run, item.events, item.facts);
    const list = deriveRunRecord(item.run, item.events.map((event, index) => ({ seq: index + 1, event })), item.facts);
    expect(list).toEqual(detail);
    expect(detail.steps.total).toBe(3);
    expect(detail.cost?.amount).toBe("0.0048");
    expect(deriveRunRecord(JSON.parse(JSON.stringify(item.run)) as RunRecordRun, [...item.events].reverse(), item.facts)).toEqual(detail);
  });

  it("a cost figure is exact decimal USD: many small priced calls sum without float drift", () => {
    const events = Array.from({ length: 10 }, (_, index) => ({
      kind: "studio.model.called", timestamp: "2026-11-28T10:00:01.000Z", workflowId: "w", workflowRunId: "r", traceId: "t", nodeId: "agent",
      metadata: { modelCall: { callId: `m${index}`, model: "m", turn: index, startedAt: null, durationMs: null,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, costUsd: 0.1, toolCalls: [], content: null } }
    }));
    const record = deriveRunRecord({ ...fixtures.runs[0]!.run, id: "r" }, events);
    expect(record.cost?.amount).toBe("1");
  });

  it("the RunRecordV1 schema refuses a cost of the wrong scope and an unknown status", () => {
    const record = JSON.parse(JSON.stringify(deriveRunRecord(fixtures.runs[0]!.run, fixtures.runs[0]!.events))) as Record<string, unknown>;
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), { ...record, cost: { ...(record.cost as object), scope: "thread" } }, document)).not.toEqual([]);
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), { ...record, status: "pending" }, document)).not.toEqual([]);
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), { ...record, schema: "omega.run-record/v2" }, document)).not.toEqual([]);
  });
});

describe("closed words on the record", () => {
  it("statusReason is a closed list (an exported const) or a refusal code, and an unknown word is rejected", () => {
    for (const word of ["timed_out", "model_unavailable", "stopped_by_operator", "cancelled_by_user", "deployment_emergency_stop", "computer_stopped"]) {
      expect(RUN_RECORD_STATUS_REASONS, word).toContain(word);
      expect(isRunRecordStatusReason(word), word).toBe(true);
    }
    expect(isRunRecordStatusReason("APPROVAL_DENIED")).toBe(true);
    for (const word of ["made_up_reason", "Timed_Out", "timed out", "", 3]) expect(isRunRecordStatusReason(word), String(word)).toBe(false);
    const record = JSON.parse(JSON.stringify(deriveRunRecord(fixtures.runs[0]!.run, fixtures.runs[0]!.events))) as Record<string, unknown>;
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), { ...record, statusReason: "timed_out" }, document)).toEqual([]);
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), { ...record, statusReason: "made_up_reason" }, document)).not.toEqual([]);
    for (const item of fixtures.runs) {
      const reason = deriveRunRecord(item.run, item.events, item.facts).statusReason;
      if (reason !== undefined) expect(isRunRecordStatusReason(reason), item.name).toBe(true);
    }
  });

  it("control.actor.kind is user, operator, system or schedule; display is a short name, not an email, a token or a path", () => {
    expect(RUN_RECORD_ACTOR_KINDS).toEqual(["user", "operator", "system", "schedule"]);
    expect(runRecordActorDisplay("user", "Dana")).toBe("Dana");
    for (const value of ["dana@example.com", "/home/alice", "~/work", "C:\\Users\\alice", "sk-live-0123456789abcdef", "Zm9vYmFyYmF6cXV4cXV1eHF1dXhxdXV4", "", undefined])
      expect(runRecordActorDisplay("user", value), String(value)).toBe("user");
    expect([...runRecordActorDisplay("operator", "Ops team ".repeat(20))]).toHaveLength(64);
    const run = { ...fixtures.runs[0]!.run, status: "cancelled" };
    const at = "2026-11-28T10:00:08.000Z";
    const leaked = deriveRunRecord(run, [], { control: { action: "stop", actor: { kind: "operator", display: "/home/operator/.omega/token" }, at } });
    expect(leaked.control).toEqual({ action: "stop", actor: { kind: "operator", display: "operator" }, at });
    const unknownKind = deriveRunRecord(run, [], { control: JSON.parse(JSON.stringify({ action: "stop", actor: { kind: "agent", display: "bot" }, at })) as RunRecordFacts["control"] });
    expect(unknownKind.control?.actor.kind).toBe("system");
    const record = JSON.parse(JSON.stringify(leaked)) as Record<string, unknown>;
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), record, document)).toEqual([]);
    const control = record.control as Record<string, unknown>;
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), { ...record, control: { ...control, actor: { kind: "agent", display: "bot" } } }, document)).not.toEqual([]);
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), { ...record, control: { ...control, actor: { kind: "user", display: "dana@example.com" } } }, document)).not.toEqual([]);
    const decided = deriveRunRecord({ ...fixtures.runs[0]!.run, status: "succeeded" }, [], {
      interrupts: [{ kind: "tool", status: "resolved", callId: "c1", resolution: { decision: "approve", actor: "dana@example.com", resolvedAt: at } }]
    });
    expect(decided.approvals?.lastDecision).toEqual({ decision: "approved", actor: { kind: "user", display: "user" }, at });
  });
});

describe("deriveThreadTotals conformance fixtures", () => {
  it.each(fixtures.threads.map((item) => [item.name, item] as const))("%s", (_name, item) => {
    const totals = deriveThreadTotals(item.threadId, item.records);
    expect(totals.schema).toBe(THREAD_TOTALS_SCHEMA);
    expect(totals.threadId).toBe(item.threadId);
    expectExact(totals, item.expect);
    expect(validateStudioJsonSchema(schemaOf("ThreadTotalsV1"), JSON.parse(JSON.stringify(totals)), document)).toEqual([]);
  });

  it("a Runs list counts run records, not threads: three runs in two threads are three runs", () => {
    const records = fixtures.runs.slice(0, 3).map((item, index) => deriveRunRecord({ ...item.run, id: `run_${index}`, threadId: index < 2 ? "thread_1" : "thread_2" }, item.events));
    expect(new Set(records.map((record) => record.runId)).size).toBe(3);
    expect(deriveThreadTotals("thread_1", records).runs).toBe(2);
    expect(deriveThreadTotals("thread_2", records).runs).toBe(1);
  });
});

describe("the run record in the OpenAPI document", () => {
  it("RunRecordV1, ThreadTotalsV1 and RefusalEnvelope are components of the checked-in document", () => {
    const openapi = JSON.parse(readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as { components: { schemas: Record<string, unknown> } };
    for (const name of ["RunRecordV1", "ThreadTotalsV1", "RefusalEnvelope"]) expect(openapi.components.schemas[name], name).toBeDefined();
  });
});

describe("promotionDecisionId pointer on RunRecordV1", () => {
  it("records promotionDecisionId from facts, run metadata, or promotion events with facts taking precedence", () => {
    const baseRun = fixtures.runs[0]!.run;

    const fromFacts = deriveRunRecord(
      { ...baseRun, metadata: { promotionDecisionId: "promo_from_meta" } },
      [{ kind: "studio.promotion.decided", timestamp: "2026-11-28T10:00:05.000Z", promotionDecisionId: "promo_from_event" }],
      { promotionDecisionId: "promo_from_facts" }
    );
    expect(fromFacts.promotionDecisionId).toBe("promo_from_facts");
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), JSON.parse(JSON.stringify(fromFacts)), document)).toEqual([]);

    const fromMeta = deriveRunRecord({ ...baseRun, metadata: { promotionDecisionId: "promo_meta_123" } }, []);
    expect(fromMeta.promotionDecisionId).toBe("promo_meta_123");
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), JSON.parse(JSON.stringify(fromMeta)), document)).toEqual([]);

    const fromEvent = deriveRunRecord(baseRun, [
      { kind: "promotion.decided", timestamp: "2026-11-28T10:00:04.000Z", metadata: { promotionDecisionId: "promo_evt_1" } },
      { kind: "studio.promotion.decided", timestamp: "2026-11-28T10:00:05.000Z", promotionDecisionId: "promo_evt_2" }
    ]);
    expect(fromEvent.promotionDecisionId).toBe("promo_evt_2");
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), JSON.parse(JSON.stringify(fromEvent)), document)).toEqual([]);
  });

  it("omits blank or prototype-inherited promotionDecisionId and rejects empty string in schema", () => {
    const baseRun = fixtures.runs[0]!.run;
    const protoMeta = Object.create({ promotionDecisionId: "promo_inherited" }) as JsonObject;
    const record = deriveRunRecord({ ...baseRun, metadata: protoMeta }, [], { promotionDecisionId: "   " });
    expect(Object.hasOwn(record, "promotionDecisionId")).toBe(false);
    expect(validateStudioJsonSchema(schemaOf("RunRecordV1"), { ...JSON.parse(JSON.stringify(record)), promotionDecisionId: "" }, document)).not.toEqual([]);
  });
});
