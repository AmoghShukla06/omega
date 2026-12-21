// an approval's control bag value may carry edited input (`arguments`, with approved true), a reviewer's
// instruction (`response`, with approved false, standing in for a reason) and who decided (`approvedBy`). The boolean
// and `{ approved, reason, calls }` values read as before.
import { describe, expect, it } from "vitest";
import type { JsonValue, WorkflowRunRecord } from "@omega/core";
import { studioResumeInput } from "./resume-input.js";

function waiting(): WorkflowRunRecord {
  const step = { nodeId: "gate", status: "waiting", superstep: 1,
    waiting: { kind: "approval", nodeId: "gate", approvalId: "release", reason: "Release?", input: { version: "2.0.0" } } };
  return { id: "run-1", workflowId: "wf", traceId: "t", status: "waiting", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    input: { input: "hello", metadata: {} }, run: { status: "waiting", steps: [step], checkpoints: [
      { id: "waiting", phase: "waiting", superstep: 1, nextNodeIds: ["gate"], createdAt: "2026-01-01T00:00:00.000Z", state: { steps: [step] } }
    ] } } as unknown as WorkflowRunRecord;
}

const decide = (value: JsonValue) => studioResumeInput(waiting(), { checkpointId: "waiting", metadata: { workflowApprovals: { release: value } } });
const bagOf = (value: JsonValue) => (decide(value).metadata as { workflowApprovals: Record<string, JsonValue> }).workflowApprovals.release;

describe("approval bag: edit and respond values", () => {
  it("accepts edited input and a reviewer instruction", () => {
    for (const value of [
      { approved: true, arguments: { version: "2.0.1" } },
      { approved: true, arguments: { version: "2.0.1" }, reason: "Patch bump" },
      { approved: false, response: "Mention the migration." },
      { approved: false, response: "Mention the migration.", reason: "Missing notes" }
    ] as JsonValue[]) {
      expect(bagOf(value)).toEqual(value);
    }
  });

  it("refuses approvedBy from the request body: who decided is the receipt actor", () => {
    expect(() => decide({ approved: true, arguments: { version: "2.0.1" }, approvedBy: "user:ceo" })).toThrow(expect.objectContaining({ code: "invalid_run" }));
    expect(() => decide({ approved: false, response: "Mention the migration.", approvedBy: "user:ceo" })).toThrow(expect.objectContaining({ code: "invalid_run" }));
  });

  it("keeps the boolean and { approved, reason, calls } values as before", () => {
    expect(bagOf(true)).toBe(true);
    expect(bagOf({ approved: false, reason: "r" })).toEqual({ approved: false, reason: "r" });
    expect(bagOf({ approved: true, reason: "ok" })).toEqual({ approved: true, reason: "ok" });
    expect(() => decide(false)).toThrow(expect.objectContaining({ status: 422, code: "invalid_decision" }));
    expect(() => decide({ approved: false })).toThrow(expect.objectContaining({ status: 422, code: "invalid_decision" }));
    expect(() => decide({ approved: "yes" })).toThrow(expect.objectContaining({ code: "invalid_run" }));
  });

  it("refuses approved false with neither a reason nor a non-blank response", () => {
    expect(() => decide({ approved: false, response: "  " })).toThrow();
    expect(() => decide({ approved: false, reason: " " })).toThrow(expect.objectContaining({ code: "invalid_decision" }));
  });

  it("refuses arguments with approved false, arguments that are not an object, and arguments with calls", () => {
    expect(() => decide({ approved: false, reason: "r", arguments: { version: "2.0.1" } })).toThrow(expect.objectContaining({ code: "invalid_run" }));
    expect(() => decide({ approved: true, arguments: "2.0.1" })).toThrow(expect.objectContaining({ code: "invalid_run" }));
    expect(() => decide({ approved: true, arguments: { version: "2.0.1" }, calls: { a: true } })).toThrow(expect.objectContaining({ code: "invalid_run" }));
  });

  it("refuses a response with approved true, a response that is not a string, and an approvedBy that is not a string", () => {
    expect(() => decide({ approved: true, response: "x" })).toThrow(expect.objectContaining({ code: "invalid_run" }));
    expect(() => decide({ approved: false, response: 5 })).toThrow(expect.objectContaining({ code: "invalid_run" }));
    expect(() => decide({ approved: true, approvedBy: 5 })).toThrow(expect.objectContaining({ code: "invalid_run" }));
  });

  it("refuses an unknown key", () => {
    expect(() => decide({ approved: true, edits: { version: "2.0.1" } })).toThrow(expect.objectContaining({ code: "invalid_run" }));
  });
});

/** A run waiting at a handoff gate: the waiting request names the target agent, and the graph has no approval step. */
function handoffWaiting(): WorkflowRunRecord {
  const step = { nodeId: "editor", status: "waiting", superstep: 1,
    waiting: { kind: "approval", nodeId: "editor", approvalId: "handoff:writer-editor", reason: "Handoff?", input: { draft: "v1" } } };
  return { ...waiting(), workflow: { id: "wf", name: "wf", nodes: [{ id: "writer", kind: "agent" }, { id: "editor", kind: "agent" }],
    edges: [{ id: "writer-editor", source: "writer", target: "editor" }] },
  run: { status: "waiting", steps: [step], checkpoints: [
    { id: "waiting", phase: "waiting", superstep: 1, nextNodeIds: ["editor"], createdAt: "2026-01-01T00:00:00.000Z", state: { steps: [step] } }
  ] } } as unknown as WorkflowRunRecord;
}

describe("approval bag: approvals that are not a top-level approval step", () => {
  it("refuses arguments and response on a handoff key when the run's graph has no such approval step", () => {
    const decideHandoff = (value: JsonValue) => () =>
      studioResumeInput(handoffWaiting(), { checkpointId: "waiting", metadata: { workflowApprovals: { "handoff:writer-editor": value } } });
    const refused = expect.objectContaining({
      status: 409, code: "invalid_run", message: "This approval gates a handoff or waits inside a subworkflow or map step: approve or reject"
    });
    expect(decideHandoff({ approved: true, arguments: { draft: "v2" } })).toThrow(refused);
    expect(decideHandoff({ approved: false, response: "Tighten the intro." })).toThrow(refused);
    expect(decideHandoff(true)).not.toThrow();
    expect(decideHandoff({ approved: false, reason: "Not ready" })).not.toThrow();
  });
});
