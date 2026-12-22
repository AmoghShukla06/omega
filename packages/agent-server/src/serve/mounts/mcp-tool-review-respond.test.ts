// Studio lists `respond` among a tool interrupt's decisions. MCP tool review keeps presenting such a call
// (approve, edit and reject, as before) instead of dropping it; respond is not offered in the MCP form.
import { describe, expect, it } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol";
import { toolDecision, toolQuestion } from "./mcp-tool-review.js";

const SCHEMA = { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] };

function toolInterrupt(decisions: readonly string[]): StudioInterrupt {
  return {
    id: "interrupt-1", runId: "run-1", threadId: null, entryId: "support", workflowId: "support", kind: "tool", nodeId: "assist",
    label: "write_file", key: "approval-1", checkpointId: "checkpoint-1", reason: "write_file is destructive.",
    input: { path: "a.txt", content: "hello" }, answerSchema: null, breakpoint: null,
    tool: { toolName: "write_file", callId: "call-1", risk: "high", tag: "destructive", inputSchema: SCHEMA },
    decisions, status: "pending", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: null, resolution: null
  } as unknown as StudioInterrupt;
}

describe("MCP tool review with respond listed", () => {
  it("presents a tool interrupt whose decisions are approve, reject and respond, with the same form as approve and reject", () => {
    const withRespond = toolQuestion(toolInterrupt(["approve", "reject", "respond"]));
    const plain = toolQuestion(toolInterrupt(["approve", "reject"]));
    expect(withRespond).toBeDefined();
    expect(withRespond).toEqual(plain);
    expect((withRespond!.requestedSchema.properties as { decision: { enum: string[] } }).decision.enum).toEqual(["approve", "edit", "reject"]);
  });

  it("maps approve, edit and reject as before, and refuses respond (not in the form)", () => {
    const form = toolQuestion(toolInterrupt(["approve", "reject", "respond"]))!;
    expect(toolDecision(form, "accept", { decision: "approve" })).toEqual({ decision: "approve" });
    expect(toolDecision(form, "accept", { decision: "edit", args: JSON.stringify({ path: "b.txt", content: "x" }) }))
      .toEqual({ decision: "approve", edits: { path: "b.txt", content: "x" } });
    expect(toolDecision(form, "accept", { decision: "reject", message: " No. " })).toEqual({ decision: "reject", reason: "No." });
    expect(toolDecision(form, "decline")).toEqual({ decision: "reject", reason: "Declined by the MCP client." });
    expect(() => toolDecision(form, "accept", { decision: "respond", message: "Use b.txt" })).toThrow();
  });

  it("still drops a tool interrupt that lists a decision it does not know", () => {
    expect(toolQuestion(toolInterrupt(["approve", "reject", "answer"]))).toBeUndefined();
    expect(toolQuestion(toolInterrupt(["approve", "respond"]))).toBeUndefined();
  });
});

// round 5: Studio lists `edit` as its own action when the tool's approval policy is explicit. The MCP form
// offers exactly the listed actions: edit only when the policy lists it, approve only when the policy lists it.
describe("MCP tool review with an explicit approval policy", () => {
  const withPolicy = (decisions: readonly string[]) =>
    ({ ...toolInterrupt(decisions), allowedDecisions: decisions.filter((choice) => choice !== "respond") }) as StudioInterrupt;
  const choices = (interrupt: StudioInterrupt) =>
    (toolQuestion(interrupt)?.requestedSchema.properties as { decision: { enum: string[] } } | undefined)?.decision.enum;

  it("presents approve, edit and reject when the policy lists all three", () => {
    expect(choices(withPolicy(["approve", "edit", "reject"]))).toEqual(["approve", "edit", "reject"]);
  });

  it("offers edit and reject, without plain approve, when the policy lists only edit and reject", () => {
    const form = toolQuestion(withPolicy(["reject", "edit"]))!;
    expect(choices(withPolicy(["reject", "edit"]))).toEqual(["edit", "reject"]);
    expect(() => toolDecision(form, "accept", { decision: "approve" })).toThrow();
    expect(toolDecision(form, "accept", { decision: "edit", args: JSON.stringify({ path: "b.txt", content: "x" }) }))
      .toEqual({ decision: "approve", edits: { path: "b.txt", content: "x" } });
  });

  it("does not offer edit when the policy lists approve and reject only", () => {
    const form = toolQuestion(withPolicy(["approve", "reject"]))!;
    expect(choices(withPolicy(["approve", "reject"]))).toEqual(["approve", "reject"]);
    expect(() => toolDecision(form, "accept", { decision: "edit", args: JSON.stringify({ path: "b.txt", content: "x" }) })).toThrow();
  });

  it("offers reject alone on a reject-only policy", () => {
    expect(choices(withPolicy(["reject"]))).toEqual(["reject"]);
  });
});
