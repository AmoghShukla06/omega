// what the interrupts route refuses before it records anything, on rows whose decision Core would refuse:
// a handoff gate and an approval inside a subworkflow take approve or reject only; a step's allowedDecisions reads as
// Core reads it; a tool's own approval allowedDecisions bounds respond and changed edits. Pure: synthetic rows and graphs.
import { describe, expect, it } from "vitest";
import type { AgentWorkflow, JsonObject } from "@omega/core";
import type { StudioInterruptResolveRequest } from "@omega/studio-protocol";
import { checkDecision } from "./decision.js";
import { interruptDecisionsOf } from "./interrupt-store.js";

type Row = Parameters<typeof checkDecision>[0];
type Graph = Pick<AgentWorkflow, "metadata" | "nodes" | "edges">;

const graph = (nodes: readonly JsonObject[], edges: readonly JsonObject[]): Graph =>
  ({ metadata: {}, nodes, edges }) as unknown as Graph;
const approvalRow = (nodeId: string, key: string, input: JsonObject = {}): Row =>
  ({ kind: "approval", nodeId, key, label: null, input, answerSchema: null }) as Row;
const decide = (row: Row, request: StudioInterruptResolveRequest, workflow?: Graph) => () => checkDecision(row, request, workflow);
const refusal = (details: JsonObject) => expect.objectContaining({ status: 422, code: "invalid_decision", details: expect.objectContaining(details) });

describe("approval decisions Core would refuse are refused before anything is recorded", () => {
  it("refuses respond and edits on a handoff approval row", () => {
    const workflow = graph(
      [{ id: "writer", kind: "agent" }, { id: "editor", kind: "agent" }, { id: "publish", kind: "agent" }],
      [{ id: "writer-editor", source: "writer", target: "editor" },
        { id: "editor-publish", source: "editor", target: "publish", condition: { path: "output.ok", equals: true } }]
    );
    const row = approvalRow("editor", "handoff:writer-editor");
    expect(decide(row, { decision: "respond", response: "Tighten the intro." }, workflow)).toThrow(refusal({ field: "decision", allowed: ["approve", "reject"] }));
    expect(decide(row, { decision: "approve", edits: { draft: "x" } }, workflow)).toThrow(refusal({ field: "edits" }));
    expect(decide(row, { decision: "approve" }, workflow)).not.toThrow();
    expect(decide(row, { decision: "reject", reason: "Not ready" }, workflow)).not.toThrow();
  });

  it("refuses respond and edits on a subworkflow child approval with a message that names the step kind", () => {
    const workflow = graph(
      [{ id: "child", kind: "workflow" }, { id: "after", kind: "agent" }],
      [{ id: "child-after", source: "child", target: "after", condition: { path: "output.approved", equals: false } }]
    );
    const row = approvalRow("child", "child/release", { version: "2.0.0" });
    expect(decide(row, { decision: "respond", response: "Bump the minor." }, workflow)).toThrow(refusal({ field: "decision" }));
    let message = "";
    try { checkDecision(row, { decision: "approve", edits: { version: "2.0.1" } }, workflow); } catch (error) { message = (error as Error).message; }
    expect(message).not.toBe("");
    expect(message).not.toContain("declares no inputSchema");
    expect(decide(row, { decision: "approve", edits: { version: "2.0.1" } }, workflow)).toThrow(refusal({ field: "edits" }));
    expect(decide(row, { decision: "approve" }, workflow)).not.toThrow();
  });

  it("reads a step's allowedDecisions as Core does", () => {
    const gate = (allowedDecisions: unknown) => graph([{ id: "gate", kind: "approval", config: { allowedDecisions } as JsonObject }], []);
    const row = approvalRow("gate", "release");
    expect(decide(row, { decision: "approve" }, gate(["approve", 1]))).not.toThrow();
    expect(decide(row, { decision: "reject", reason: "No" }, gate(["reject", "reject"]))).not.toThrow();
    expect(decide(row, { decision: "approve" }, gate("approve"))).toThrow(/allowed decisions: none$/);
  });

  it("refuses a respond and changed edits outside a tool's allowedDecisions", () => {
    const toolRow = (allowedDecisions: readonly string[]) => ({
      kind: "tool", nodeId: "agent", key: "call-1", label: "write_file", input: { path: "a.txt" }, answerSchema: null,
      tool: { toolName: "write_file", callId: "call-1", inputSchema: null, tag: null, risk: null }, allowedDecisions
    }) as unknown as Row;
    const approveOnly = toolRow(["approve"]);
    expect(decide(approveOnly, { decision: "respond", response: "Write b.txt instead." })).toThrow(refusal({ field: "decision", allowed: ["approve"] }));
    expect(decide(approveOnly, { decision: "approve" })).not.toThrow();
    expect(decide(approveOnly, { decision: "reject", reason: "No" })).toThrow(refusal({ field: "decision", allowed: ["approve"] }));
    const noEdit = toolRow(["approve", "reject"]);
    expect(decide(noEdit, { decision: "approve", edits: { path: "b.txt" } })).toThrow(refusal({ field: "edits" }));
    expect(decide(noEdit, { decision: "approve", edits: { path: "a.txt" } })).not.toThrow();
  });

  it("a tool row whose policy lacks reject lists neither reject nor respond", () => {
    const row = { kind: "tool", input: { path: "a.txt" }, allowedDecisions: ["approve"] } as unknown as Parameters<typeof interruptDecisionsOf>[0];
    expect(interruptDecisionsOf(row)).toEqual(["approve"]);
  });
});
