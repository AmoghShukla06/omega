// Whether a decision fits the pause it answers, and what it writes into the run: one concern, pure. Approve and
// reject answer an approval (a reject needs a reason), an answer answers a wait and must fit the wait node's
// `answerSchema` (each problem is named by its path; a LangGraph interrupt takes any answer but null), and continue
// answers a breakpoint. This is the only code that builds the run's control bags (`workflowApprovals`,
// `workflowResumes`) from a decision.

import {
  WORKFLOW_REJECT_REASON_REQUIRED, workflowRunApprovalRequests, type AgentWorkflow, type JsonObject, type JsonValue,
  type ToolApprovalDecisionKind, type WorkflowApprovalRequest, type WorkflowRunRecord
} from "@omega/core";
import {
  hasDecisionReason, STUDIO_GRAPH_NAMESPACE_SEPARATOR, STUDIO_INTERRUPT_DECISIONS_BY_KIND, StudioProtocolError, StudioSchemaError, validateStudioJsonSchema,
  type StudioAnswerProblem, type StudioInterruptDecision, type StudioInterruptResolveRequest, type StudioResumeRequest
} from "@omega/studio-protocol";
import { checkResponse, checkReviewAllowance, checkToolDecision, editProblems } from "../tool-approvals/decide.js";
import { editedArguments } from "../tool-approvals/registry.js";
import { approvalDecisions, approvalRules, matchesApprovalFallback, type StudioApprovalRules } from "./approval-rules.js";
import { toolReviewAllowance, type StudioInterruptRow } from "./interrupt-store.js";
import { isLangGraphPauseOf } from "./langgraph-pause.js";

/** What a decision makes the run do: resume with a control bag at its waiting checkpoint, or Continue a pause. */
export type StudioDecisionEffect =
  | { readonly kind: "resume"; readonly request: StudioResumeRequest }
  | { readonly kind: "continue"; readonly checkpointId: string };

/**
 * Refuses (422 `invalid_decision` on `reason`) a reject whose reason is missing or blank. Every decision surface shares it:
 * the interrupts route and the run's own resume route (resume-input.ts).
 */
export function refuseRejectWithoutReason(reason: unknown): void {
  if (typeof reason !== "string" || !hasDecisionReason(reason)) {
    throw new StudioProtocolError("invalid_decision", WORKFLOW_REJECT_REASON_REQUIRED, 422,
      { field: "reason" });
  }
}

/**
 * Refuses (422) a decision that does not fit the row. `workflow` is the run's graph: only a bridged LangGraph run's own
 * pauses refuse a null answer.
 */
export function checkDecision(
  row: Pick<StudioInterruptRow, "kind" | "key" | "nodeId" | "answerSchema" | "tool" | "label" | "input" | "allowedDecisions" | "remoteMcp"> & Partial<Pick<StudioInterruptRow, "checkpointId" | "approvalBinding">>, request: StudioInterruptResolveRequest,
  workflow: Pick<AgentWorkflow, "metadata" | "nodes" | "edges"> | undefined, record?: WorkflowRunRecord
): void {
  const edits = Object.hasOwn(request, "edits") ? request.edits : undefined;
  const rules = row.kind === "approval" ? approvalRules(row, workflow, record) : undefined;
  if (row.kind === "tool") {
    checkReviewAllowance(row, request.decision, edits, toolReviewAllowance(row), `tool ${row.tool?.toolName ?? row.label ?? row.nodeId}`, "edits");
  }
  if (rules !== undefined) checkApprovalAllowance(row, request.decision, rules.allowed, edits);
  const allowed = STUDIO_INTERRUPT_DECISIONS_BY_KIND[row.kind];
  if (!allowed.includes(request.decision)) {
    throw new StudioProtocolError("invalid_decision", `This ${row.kind} takes ${allowed.join(" or ")}, not ${request.decision}`, 422,
      { field: "decision", allowed: [...allowed] });
  }
  if (rules !== undefined && record !== undefined) {
    checkApprovalKey(record, workflowRunApprovalRequests(record), row.approvalBinding ?? row.key,
      request.decision === "respond" ? "respond" : request.decision === "approve", edits);
  }
  if (request.decision === "reject") refuseRejectWithoutReason(request.reason);
  if (row.kind !== "wait" && request.answer !== undefined) {
    throw new StudioProtocolError("invalid_decision", `Only a wait takes an answer; this is ${article(row.kind)}`, 422, { field: "answer" });
  }
  if (row.kind !== "tool" && row.kind !== "approval" && request.edits !== undefined) {
    throw new StudioProtocolError("invalid_decision", `Only a tool call or an approval takes edits; this is ${article(row.kind)}`, 422, { field: "edits" });
  }
  if (request.update !== undefined && row.kind !== "wait" && row.kind !== "approval") {
    throw new StudioProtocolError("invalid_decision", `Only a wait or an approval takes a state update; this is ${article(row.kind)}`, 422, { field: "update" });
  }
  if (Object.hasOwn(request, "calls") && request.calls !== undefined) checkCalls(row, request, request.calls);
  checkResponse(request, row.kind);
  if (row.kind === "tool") checkToolDecision(row, request);
  if (rules !== undefined) checkApprovalDecision(row, request, rules);
  if (row.kind === "wait") {
    // LangGraph takes a null resume value for no resume at all: an interrupt cannot be answered with null.
    // The host never refuses an answer native LangGraph would accept: a LangGraph interrupt's response_schema is validated
    // in the graph (retryably), not here, so only the null rule applies to its wait.
    const langGraph = isLangGraphPauseOf(workflow, row.key);
    const problems = langGraph && request.answer === null
      ? [{ path: "$", message: "is null: LangGraph cannot resume an interrupt with null" }]
      : answerProblems(langGraph ? null : row.answerSchema, request.answer);
    if (problems.length > 0) {
      const first = problems[0]!;
      throw new StudioProtocolError("invalid_answer", `The answer does not fit ${row.nodeId}'s schema: ${first.path} ${first.message}`, 422,
        { field: "answer", problems: problems as unknown as JsonValue[] });
    }
  }
}

/** The call ids an approval lists in its own `input.requests`, or undefined when it lists none. */
export function listedCallIds(input: JsonValue): string[] | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input) || !Object.hasOwn(input, "requests")) return undefined;
  const requests = input.requests;
  if (!Array.isArray(requests)) return undefined;
  const ids: string[] = [];
  for (const item of requests) {
    if (item === null || typeof item !== "object" || Array.isArray(item) || !Object.hasOwn(item, "callId") || typeof item.callId !== "string") return undefined;
    ids.push(item.callId);
  }
  return ids;
}

/** Receipt verdict for a review that selected each call individually. */
export function callDecisionVerdict(calls: Readonly<Record<string, boolean>>): "approve" | "reject" | "mixed" {
  const results = Object.values(calls);
  return results.every(Boolean) ? "approve" : results.some(Boolean) ? "mixed" : "reject";
}

/** A per-call decision fits only an approval that lists those calls, approves, and names every call once. */
function checkCalls(row: Pick<StudioInterruptRow, "kind" | "input">, request: StudioInterruptResolveRequest, calls: Readonly<Record<string, boolean>>): void {
  const refuse = (message: string) => new StudioProtocolError("invalid_decision", message, 422, { field: "calls" });
  if (row.kind !== "approval") throw refuse(`Only an approval that lists separate calls takes per-call decisions; this is ${article(row.kind)}`);
  if (request.decision !== "approve") throw refuse("Reject denies every call; to deny only some, approve with those calls unchecked");
  const listed = listedCallIds(row.input);
  if (listed === undefined) throw refuse("This approval does not list separate calls");
  const sent = Object.keys(calls);
  const missing = listed.filter((id) => !sent.includes(id));
  const extra = sent.filter((id) => !listed.includes(id));
  if (missing.length > 0 || extra.length > 0) {
    throw refuse(`Send one decision for each listed call: ${[...missing.map((id) => `missing ${id}`), ...extra.map((id) => `unknown ${id}`)].join(", ")}`);
  }
  if (sent.every((id) => calls[id] === false)) throw refuse("Every call is denied: reject instead, with a reason");
}

/** Where an answer breaks its schema (`$` is the answer itself); empty when it fits or no schema is declared. */
export function answerProblems(schema: JsonObject | null, answer: JsonValue | undefined): StudioAnswerProblem[] {
  if (answer === undefined) return [{ path: "$", message: "is missing: send an answer" }];
  if (schema === null) return [];
  try {
    return validateStudioJsonSchema(schema, answer);
  } catch (error) {
    if (!(error instanceof StudioSchemaError)) throw error;
    return [{ path: "$", message: `cannot be checked: the wait node's answerSchema uses something Studio does not check (${error.message})` }];
  }
}

/** The control bag (or Continue) a decision on `row` becomes, at the checkpoint the run (whose graph is `workflow`) waits at now. */
export function decisionEffect(
  row: Pick<StudioInterruptRow, "kind" | "key" | "input" | "approvalBinding">, request: StudioInterruptResolveRequest, checkpointId: string,
  workflow: Pick<AgentWorkflow, "metadata"> | undefined
): StudioDecisionEffect {
  // A LangGraph breakpoint is a pause the run waits at: it resumes there with no answer (langgraph-pause.ts).
  if (row.kind === "breakpoint") return isLangGraphPauseOf(workflow, row.key) ? { kind: "resume", request: { checkpointId } } : { kind: "continue", checkpointId };
  if (row.kind === "wait") return { kind: "resume", request: { checkpointId, metadata: { workflowResumes: { [row.key]: request.answer! } } } };
  const approved = request.decision === "approve";
  const reason = hasDecisionReason(request.reason) ? request.reason.trim() : undefined;
  const reviewed = reviewerValue(row, request, reason);
  const value: JsonValue = reviewed !== undefined ? reviewed : Object.hasOwn(request, "calls") && request.calls !== undefined && row.kind === "approval"
    ? { approved: true, calls: { ...request.calls }, ...(reason === undefined ? {} : { reason }) }
    : reason === undefined ? approved : { approved, reason };
  return { kind: "resume", request: { checkpointId, metadata: { workflowApprovals: { [row.approvalBinding ?? row.key]: value } } } };
}

/** The decision in words, for the receipt: `Approved refund`, `Rejected discount`, `Answered question`. */
export function decisionSummary(
  row: Pick<StudioInterruptRow, "label" | "nodeId" | "kind" | "childNodeId" | "childLabel" | "input">, request: StudioInterruptResolveRequest
): string {
  // A wait lifted from an embedded child: `Answered Review batch › Quantity`, an unlabelled child by its last segment.
  // A breakpoint in a subgraph keeps every segment after the parent's: `Continued past the breakpoint at Outer › inner › check`.
  const childNodeId = Object.hasOwn(row, "childNodeId") ? row.childNodeId : undefined;
  const childLabel = Object.hasOwn(row, "childLabel") ? row.childLabel : undefined;
  const segments = typeof childNodeId === "string" ? childNodeId.split(STUDIO_GRAPH_NAMESPACE_SEPARATOR) : [];
  const child = typeof childNodeId !== "string" || childNodeId === "" ? undefined
    : typeof childLabel === "string" && childLabel !== "" ? childLabel
    : row.kind === "breakpoint" && segments.length > 1 ? segments.slice(1).join(" › ") : segments.at(-1);
  const name = child === undefined ? row.label ?? row.nodeId : `${row.label ?? row.nodeId} › ${child}`;
  switch (request.decision) {
    case "approve": {
      if (row.kind === "approval" && editedArguments(row, request.edits) !== undefined) return `Approved ${name} with edited input`;
      if (!Object.hasOwn(request, "calls") || request.calls === undefined) return `Approved ${name}`;
      const decided = Object.values(request.calls);
      return `Approved ${decided.filter(Boolean).length} of ${decided.length} calls in ${name}`;
    }
    case "reject": return `Rejected ${name}`;
    case "answer": return `Answered ${name}`;
    case "continue": return `Continued past the breakpoint at ${name}`;
    case "respond": return `Declined ${name} with an instruction`;
  }
}

function article(kind: string): string {
  return /^[aeiou]/.test(kind) ? `an ${kind}` : `a ${kind}`;
}

/**
 * An approval's edits and respond, which only the run's own top-level approval step takes: a handoff gate and an
 * approval inside a subworkflow or map take approve or reject, as does an approval that lists exact harness calls (its
 * resume carries one true or false per call). Edits go with approve, only on a step that declares `inputSchema`, and
 * must fit it (`invalid_tool_arguments`, each problem by path). Respond needs a step that reads the decline.
 */
function checkApprovalDecision(
  row: Pick<StudioInterruptRow, "nodeId" | "label">, request: StudioInterruptResolveRequest, rules: StudioApprovalRules
): void {
  const edits = Object.hasOwn(request, "edits") ? request.edits : undefined;
  const name = row.label ?? row.nodeId;
  if (rules.listsCalls && (request.decision === "respond" || edits !== undefined)) {
    throw new StudioProtocolError("invalid_decision", "This approval decides exact harness calls: approve or reject", 422,
      { field: edits === undefined ? "decision" : "edits", allowed: ["approve", "reject"] });
  }
  if (edits !== undefined && request.decision !== "approve") {
    throw new StudioProtocolError("invalid_decision", "Edited input goes with Approve: a declined step does not take it", 422, { field: "edits" });
  }
  if (!rules.step && (request.decision === "respond" || edits !== undefined)) {
    throw new StudioProtocolError("invalid_decision",
      `${name} is not a top-level approval step of this run's workflow (it gates a handoff, or waits inside a subworkflow or map), so it does not take edits or a response`, 422,
      { field: edits === undefined ? "decision" : "edits", allowed: [...approvalDecisions(rules)] });
  }
  if (edits !== undefined) {
    if (rules.inputSchema === undefined) {
      throw new StudioProtocolError("invalid_decision", `Approval step ${name} declares no inputSchema, so its input cannot be edited`, 422,
        { field: "edits" });
    }
    const problems = editProblems(rules.inputSchema, edits);
    if (problems.length > 0) {
      const first = problems[0]!;
      throw new StudioProtocolError("invalid_tool_arguments", `The edited input does not fit ${name}'s inputSchema: ${first.path} ${first.message}`, 422,
        { field: "edits", problems: problems as unknown as JsonValue[] });
    }
  }
  if (request.decision === "respond" && !rules.readsResponse) {
    throw new StudioProtocolError("invalid_decision",
      `Approval step ${name} is required and nothing routes on its decision, so a declined run stops there and no step reads the instruction: reject instead, or route on the decision`, 422,
      { field: "decision" });
  }
}

/**
 * The control bag value of an approval approved with edited input (`arguments`) or declined with an instruction
 * (`response`); undefined for every other decision, whose value is built as before. Who decided is on the receipt.
 */
function reviewerValue(
  row: Pick<StudioInterruptRow, "kind" | "input">, request: StudioInterruptResolveRequest, reason: string | undefined
): JsonObject | undefined {
  if (row.kind !== "approval") return undefined;
  const why = reason === undefined ? {} : { reason };
  if (request.decision === "respond") {
    const response = Object.hasOwn(request, "response") && typeof request.response === "string" ? request.response.trim() : "";
    return { approved: false, response, ...why };
  }
  const edits = request.decision === "approve" ? editedArguments(row, Object.hasOwn(request, "edits") ? request.edits : undefined) : undefined;
  return edits === undefined ? undefined : { approved: true, arguments: edits, ...why };
}

/** Share the approval policy check with the run resume route. */
function checkApprovalAllowance(
  row: Pick<StudioInterruptRow, "nodeId" | "label" | "input">, decision: StudioInterruptDecision,
  allowed: readonly ToolApprovalDecisionKind[] | undefined, edits: JsonObject | undefined
): void {
  checkReviewAllowance(row, decision, edits, allowed, `approval step ${row.label ?? row.nodeId}`);
}

/** The pending approvals an alias names: by approval ID or by any node ID fallback Core would read. */
function approvalsForAlias(
  record: WorkflowRunRecord, approvals: readonly WorkflowApprovalRequest[], key: string
): WorkflowApprovalRequest[] {
  return approvals.filter(waiting => waiting.approvalId === key || matchesApprovalFallback(record, waiting, key));
}

/**
 * True when the gate's approval ID also names other pending approvals, each by that same approval ID (parallel copies of
 * one step, as in a child workflow). No alias can decide one of them, so a decision by bound ID is saved under that ID.
 */
export function approvalIdSharedByCopies(
  record: WorkflowRunRecord, approvals: readonly WorkflowApprovalRequest[], gate: WorkflowApprovalRequest
): boolean {
  const named = approvalsForAlias(record, approvals, gate.approvalId);
  return named.length > 1 && named.every(waiting => waiting.approvalId === gate.approvalId);
}

/** A decision key must identify one pending approval, including any node ID fallbacks Core would read. */
export function uniqueApprovalForKey(
  record: WorkflowRunRecord, approvals: readonly WorkflowApprovalRequest[], key: string
): WorkflowApprovalRequest | undefined {
  const bound = approvals.find(waiting => waiting.id === key);
  if (bound !== undefined || key.startsWith("approval:v1:")) return bound;
  const matches = approvalsForAlias(record, approvals, key);
  if (matches.length > 1) {
    throw new StudioProtocolError("invalid_decision", `Approval key ${key} matches more than one pending approval; use one of: ${matches.map(waiting => waiting.id).join(", ")}`,
      422, { field: "decision", allowed: [] });
  }
  return matches[0];
}

export function checkApprovalKey(
  record: WorkflowRunRecord, approvals: readonly WorkflowApprovalRequest[], key: string, decision: boolean | "respond", edits: JsonObject | undefined
): void {
  const workflow = Object.hasOwn(record, "workflow") ? record.workflow : undefined;
  if (workflow === undefined) return;
  const nodes = Object.hasOwn(workflow, "nodes") ? workflow.nodes : [];
  const action = decision === "respond" ? decision : decision ? "approve" : "reject";
  const checkOne = (waiting: WorkflowApprovalRequest) => {
    const row = { ...waiting, key: waiting.approvalId, approvalBinding: waiting.id };
    const node = nodes.find((item) => Object.hasOwn(item, "id") && item.id === waiting.nodeId);
    const label = waiting.label ?? (node !== undefined && Object.hasOwn(node, "label") ? node.label : null) ?? null;
    checkApprovalAllowance({ ...row, label }, action, approvalRules(row, workflow, record).allowed, edits);
  };
  const bound = approvals.find(waiting => waiting.id === key);
  if (bound !== undefined || key.startsWith("approval:v1:")) {
    if (bound === undefined) return;
    checkOne(bound);
    // Resume saves a bound decision under gate.approvalId unless copies share it (resume-input.ts): refuse any other ambiguity.
    if (!approvalIdSharedByCopies(record, approvals, bound)) uniqueApprovalForKey(record, approvals, bound.approvalId);
    return;
  }
  const matches = approvalsForAlias(record, approvals, key);
  for (const waiting of matches) checkOne(waiting);
  if (matches.length > 1) {
    throw new StudioProtocolError("invalid_decision", `Approval key ${key} matches more than one pending approval; use one of: ${matches.map(waiting => waiting.id).join(", ")}`,
      422, { field: "decision", allowed: [] });
  }
}
