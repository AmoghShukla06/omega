// an approval row's `decisions` (approvalDecisions) list exactly what the resolve route's check accepts, and
// an allowedDecisions list reads as Core reads it. Pure: synthetic rows and graphs.
import { describe, expect, it } from "vitest";
import type { AgentWorkflow, JsonObject, JsonValue } from "@omega/core";
import type { StudioInterruptResolveRequest } from "@omega/studio-protocol";
import { allowedDecisionKinds, approvalDecisions, approvalEditSchema, approvalRules } from "./approval-rules.js";
import { checkDecision } from "./decision.js";

type Graph = Pick<AgentWorkflow, "metadata" | "nodes" | "edges">;
const SCHEMA: JsonObject = { type: "object", required: ["version"], properties: { version: { type: "string" } }, additionalProperties: false };
const INPUT: JsonObject = { version: "2.0.0" };
const next = { id: "after", kind: "agent" };

interface Case { readonly name: string; readonly nodeId: string; readonly key: string; readonly input: JsonValue; readonly workflow: Graph }

const graph = (nodes: readonly JsonObject[], edges: readonly JsonObject[] = []): Graph => ({ metadata: {}, nodes, edges }) as unknown as Graph;
const gate = (config: JsonObject, edges: readonly JsonObject[] = []): Case => ({
  name: JSON.stringify({ config, edges }), nodeId: "gate", key: "release", input: INPUT,
  workflow: graph([{ id: "gate", kind: "approval", config }, next], edges)
});
const routed = [{ id: "gate-after", source: "gate", target: "after", condition: { path: "output.approved", equals: true } }];

const CASES: readonly Case[] = [
  gate({}),
  gate({ inputSchema: SCHEMA }),
  gate({ inputSchema: SCHEMA, required: false }),
  gate({ inputSchema: SCHEMA }, routed),
  gate({}, [{ id: "gate-after", source: "gate", target: "after", config: { condition: { path: "output.approved", equals: false } } }]),
  { ...gate({ inputSchema: SCHEMA }, routed), name: "harness calls", input: { requests: [{ callId: "c1" }, { callId: "c2" }] } },
  { name: "handoff", nodeId: "editor", key: "handoff:writer-editor", input: {},
    workflow: graph([{ id: "writer", kind: "agent" }, { id: "editor", kind: "agent" }, next],
      [{ id: "writer-editor", source: "writer", target: "editor" }, { id: "editor-after", source: "editor", target: "after", condition: { path: "x", equals: 1 } }]) },
  { name: "subworkflow", nodeId: "child", key: "child/release", input: INPUT,
    workflow: graph([{ id: "child", kind: "workflow" }, next], [{ id: "child-after", source: "child", target: "after", condition: { path: "x", equals: 1 } }]) },
  { name: "map", nodeId: "each", key: "each[0]/approve", input: INPUT,
    workflow: graph([{ id: "each", kind: "map" }, next], [{ id: "each-after", source: "each", target: "after", condition: { path: "x", equals: 1 } }]) },
  gate({ inputSchema: SCHEMA, allowedDecisions: ["approve"] }, routed),
  gate({ inputSchema: SCHEMA, allowedDecisions: ["edit", "reject"] }, routed),
  gate({ allowedDecisions: ["edit", "reject"] }, routed),
  gate({ inputSchema: SCHEMA, allowedDecisions: ["approve", 1] }, routed),
  gate({ inputSchema: SCHEMA, allowedDecisions: "approve" }, routed),
  gate({ inputSchema: SCHEMA, allowedDecisions: [] }, routed)
];

/** Whether checkDecision accepts `request` on the case's row. */
function accepts(item: Case, request: StudioInterruptResolveRequest): boolean {
  const row = { kind: "approval" as const, nodeId: item.nodeId, key: item.key, label: null, input: item.input, answerSchema: null };
  try { checkDecision(row, request, item.workflow); return true; } catch { return false; }
}

/** Submit the payload corresponding to a review action. */
function acceptsAction(item: Case, verb: "approve" | "edit" | "reject" | "respond"): boolean {
  if (verb === "reject") return accepts(item, { decision: "reject", reason: "Not this one" });
  if (verb === "respond") return accepts(item, { decision: "respond", response: "Bump the minor." });
  if (verb === "edit") return accepts(item, { decision: "approve", edits: { version: "2.0.1" } });
  return accepts(item, { decision: "approve" });
}

describe("approval rules", () => {
  it("approvalDecisions lists exactly what checkDecision accepts", () => {
    for (const item of CASES) {
      const rules = approvalRules({ nodeId: item.nodeId, input: item.input }, item.workflow);
      const listed = approvalDecisions(rules);
      for (const action of ["approve", "edit", "reject", "respond"] as const) {
        // Without a policy, editable input is advertised via inputSchema rather than a separate action.
        const advertised = listed.includes(action) || (action === "edit" && rules.allowed === undefined && approvalEditSchema(rules) !== undefined);
        expect({ case: item.name, action, accepted: acceptsAction(item, action) }).toEqual({ case: item.name, action, accepted: advertised });
      }
    }
  });

  it("names the expected lists for the shapes the docs describe", () => {
    const listOf = (item: Case) => approvalDecisions(approvalRules({ nodeId: item.nodeId, input: item.input }, item.workflow));
    expect(listOf(CASES[0]!)).toEqual(["approve", "reject"]);
    expect(listOf(CASES[2]!)).toEqual(["approve", "reject", "respond"]);
    expect(listOf(CASES[3]!)).toEqual(["approve", "reject", "respond"]);
    for (const index of [5, 6, 7, 8]) expect(listOf(CASES[index]!)).toEqual(["approve", "reject"]);
    expect(listOf(CASES[9]!)).toEqual(["approve"]);
    expect(listOf(CASES[10]!)).toEqual(["edit", "reject"]);
    expect(listOf(CASES[11]!)).toEqual(["reject"]);
    expect(listOf(CASES[12]!)).toEqual(["approve"]);
    expect(listOf(CASES[13]!)).toEqual([]);
    expect(listOf(CASES[14]!)).toEqual([]);
  });

  it("allowedDecisionKinds matches Core's reading", () => {
    expect(allowedDecisionKinds(undefined)).toBeUndefined();
    expect(allowedDecisionKinds("approve")).toEqual([]);
    expect(allowedDecisionKinds(null)).toEqual([]);
    expect(allowedDecisionKinds(["reject", "reject", "approve"])).toEqual(["reject", "approve"]);
    expect(allowedDecisionKinds(["approve", 1, "respond", "edit"])).toEqual(["approve", "edit"]);
    expect(allowedDecisionKinds([])).toEqual([]);
  });
});

it.each([
  { first: ["approve", "reject"], second: ["reject"], decisions: ["reject"] },
  { first: ["approve"], second: ["reject"], decisions: [] },
  { first: undefined, second: ["approve"], decisions: ["approve"] }
])("intersects the policies of ambiguous lifted path declarations ($first, $second)", ({ first, second, decisions }) => {
  const gateGraph = (id: string, allowedDecisions: string[] | undefined): JsonObject => ({ id, edges: [], nodes: [
    { id: "gate", kind: "approval", config: allowedDecisions === undefined ? {} : { allowedDecisions } }
  ] });
  const workflow = graph([{ id: "child", kind: "workflow", config: { workflow: {
    id: "child-workflow", edges: [], nodes: [
      { id: "review", kind: "map", config: { workflow: gateGraph("map-review", first) } },
      { id: "review[0]", kind: "workflow", config: { workflow: gateGraph("step-review", second) } }
    ]
  } } }]);
  const row = { kind: "approval" as const, nodeId: "child", key: "child/review[0]/gate", label: null, input: {}, answerSchema: null, checkpointId: "c" };
  const record = { workflow, run: { checkpoints: [{ id: "c", phase: "waiting", nextNodeIds: ["child"], superstep: 1, state: { steps: [
    { nodeId: "child", status: "waiting", superstep: 1, waiting: {
      kind: "approval", nodeId: "child", approvalId: row.key, path: ["child", "review[0]", "gate"]
    } }
  ] } }] } } as unknown as WorkflowRunRecord;
  expect.soft(approvalDecisions(approvalRules(row, workflow, record))).toEqual(decisions);
  for (const decision of ["approve", "reject"] as const) {
    const check = () => checkDecision(row, { decision, reason: "Reviewed" }, workflow, record);
    if (decisions.includes(decision)) expect.soft(check).not.toThrow();
    else expect.soft(check).toThrow(expect.objectContaining({ status: 422, code: "invalid_decision" }));
  }
});

import type { WorkflowRunRecord } from "@omega/core";
