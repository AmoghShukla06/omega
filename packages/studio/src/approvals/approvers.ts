// Step approvers: one concern. An approval step's config may name `approvers` (identities or emails). Under omega serve
// a decision on that step is taken only from a listed caller: the serve auth user's identity or email, or the id of a
// `user:<id>` receipt actor. Every decision path calls checkStepApprovers before it claims the row
// (interrupts/decisions.ts: one interrupt, a batch, and so the approvals route and channels too), and the run's resume
// route on the gate its body selected before the run goes on (routes/run-actions.ts), so a refusal decides nothing. A value that is not a non-empty list of non-blank strings refuses everyone (fail closed), as does a gate
// whose step cannot be found (one in a subworkflow or map is found by its lifted path) or whose run's workflow cannot be
// read. A step that names no approvers keeps the roles check alone. Under `omega dev` the one local caller is OMEGA_APPROVER
// when set, else the OS user name (as `omega workflow approve` names the CLI user), and a step's approvers are checked against it.

import { userInfo } from "node:os";
import { workflowRunApprovalPath, workflowRunApprovalRequests, type AgentWorkflow, type WorkflowRunRecord } from "@omega/core";
import { approvalRefusalError, StudioProtocolError } from "@omega/studio-protocol";
import type { ServeAuthUser } from "../receipts/auth-user.js";
import type { StudioServerState } from "../routes/route.js";
import type { StudioInterruptRow } from "../interrupts/interrupt-store.js";

/** A step's approvers: the list, `invalid` (refuses everyone), or undefined when the step names none. */
export type StudioStepApprovers = readonly string[] | "invalid" | undefined;

type WorkflowShape = Pick<AgentWorkflow, "nodes" | "edges">;

const own = (value: object, key: string): unknown => Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
const plain = (value: unknown): value is object => typeof value === "object" && value !== null && !Array.isArray(value);

/** The config of the approval step `nodeId` of `workflow`, or undefined when there is no such approval step. */
function approvalConfigOf(workflow: WorkflowShape | undefined, nodeId: string): object | undefined {
  const node = workflow?.nodes.find((item) => item.id === nodeId);
  if (node === undefined || node.kind !== "approval") return undefined;
  const config = own(node, "config");
  return plain(config) ? config : {};
}

/** The child graph a `workflow` or `map` step runs (its `config.workflow`), or undefined. */
function childGraphOf(node: object): WorkflowShape | undefined {
  const config = own(node, "config");
  const graph = plain(config) ? own(config, "workflow") : undefined;
  return plain(graph) && Array.isArray(own(graph, "nodes")) && Array.isArray(own(graph, "edges")) ? graph as WorkflowShape : undefined;
}

/**
 * The config of the approval step a decision on `nodeId` answers, `unresolved` when that step cannot be found, or
 * undefined when the gate is not an approval step (a handoff review). A gate lifted from a subworkflow or map sits on the
 * parent step: its `path` names the scope of each embedded step down to the gate (`items[2]`, `review`, `approve`).
 */
function decidedApprovalConfigOf(workflow: WorkflowShape | undefined, nodeId: string, path: readonly string[] | undefined): object | "unresolved" | undefined {
  const node = workflow?.nodes.find((item) => item.id === nodeId);
  if (node === undefined) return "unresolved";
  if (node.kind === "approval") return approvalConfigOf(workflow, nodeId);
  if (node.kind !== "workflow" && node.kind !== "map") return undefined;
  const scope = (segment: string | undefined) => segment?.replace(/\[\d+\]$/, "");
  if (path === undefined || path.length < 2 || scope(path[0]) !== nodeId) return "unresolved";
  let graph = childGraphOf(node);
  for (const segment of path.slice(1, -1)) {
    const step = graph?.nodes.find((item) => item.id === scope(segment));
    graph = step !== undefined && (step.kind === "workflow" || step.kind === "map") ? childGraphOf(step) : undefined;
  }
  const gate = graph?.nodes.find((item) => item.id === path.at(-1));
  return graph === undefined || gate === undefined ? "unresolved" : approvalConfigOf(graph, gate.id);
}

/** Whether any approval step of `graph`, or of a graph embedded in it at any depth, names approvers. */
function namesApprovers(graph: WorkflowShape, depth = 0): boolean {
  if (depth > 64) return true;
  return graph.nodes.some((node) => {
    if (node.kind === "approval") return plain(own(node, "config")) && Object.hasOwn(own(node, "config") as object, "approvers");
    const child = node.kind === "workflow" || node.kind === "map" ? childGraphOf(node) : undefined;
    return child !== undefined && namesApprovers(child, depth + 1);
  });
}

/** The lifted path of the gate a pending approval row decides, read from the run's record; undefined for a top-level gate. */
export function approvalPathOf(
  record: WorkflowRunRecord | undefined, row: { readonly nodeId: string; readonly key: string; readonly approvalBinding?: string }
): readonly string[] | undefined {
  if (record === undefined) return undefined;
  const binding = Object.hasOwn(row, "approvalBinding") ? row.approvalBinding : undefined;
  const requests = workflowRunApprovalRequests(record).filter((request) =>
    binding !== undefined ? request.id === binding : request.nodeId === row.nodeId && request.approvalId === row.key);
  return requests.length === 1 ? workflowRunApprovalPath(record, requests[0]!.id) : undefined;
}

/**
 * The approvers the approval step a decision on `nodeId` answers names in its config (see StudioStepApprovers): the
 * top-level step, or the embedded one `path` leads to. A step that cannot be found refuses everyone (`invalid`), unless
 * no step of the run's graph names approvers.
 */
export function stepApproversOf(workflow: WorkflowShape | undefined, nodeId: string, path?: readonly string[]): StudioStepApprovers {
  const config = decidedApprovalConfigOf(workflow, nodeId, path);
  // A gate whose step is not in the declared graph (a dynamic instance) has nothing to check only when no step names approvers.
  if (config === "unresolved") return workflow !== undefined && !namesApprovers(workflow) ? undefined : "invalid";
  if (config === undefined || !Object.hasOwn(config, "approvers")) return undefined;
  const value = own(config, "approvers");
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string" && item.trim() !== "")) return "invalid";
  return value.map((item: string) => item.trim());
}

/** What a deny does on the approval step `nodeId`: it takes the reject branch when an edge out of it has a condition, it lets the run go on when the step is not required. */
export function stepOnDenyOf(workflow: WorkflowShape | undefined, nodeId: string): "branch" | "continue" | undefined {
  const config = approvalConfigOf(workflow, nodeId);
  if (config === undefined) return undefined;
  // The same rule as core's approvalBranches (workflow.ts): any conditional edge out of the step routes on the decision.
  const branches = workflow!.edges.some((edge) => edge.source === nodeId
    && (own(edge, "condition") !== undefined || (plain(own(edge, "config")) && own(own(edge, "config") as object, "condition") !== undefined)));
  if (branches) return "branch";
  return own(config, "required") === false ? "continue" : undefined;
}

/** Who the caller is, as an approvers list names people: the serve user's identity and email, and a `user:<id>` actor's id. */
export function approverIdentitiesOf(actor: string, user: ServeAuthUser | undefined): string[] {
  const ids: string[] = [];
  if (user !== undefined) {
    ids.push(user.identity);
    const display = own(user, "display");
    const email = plain(display) ? own(display, "email") : undefined;
    if (typeof email === "string" && email !== "") ids.push(email);
  }
  if (actor.startsWith("user:") && actor.length > "user:".length) ids.push(actor.slice("user:".length));
  return ids;
}

/** The local caller's approver name under omega dev: OMEGA_APPROVER when set, else the OS user name (USER, USERNAME), else none. */
export function localApproverIdentity(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = env.OMEGA_APPROVER?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  try {
    const name = userInfo().username.trim();
    if (name.length > 0) return name;
  } catch { /* No passwd entry for this uid: the login variables below. */ }
  for (const value of [env.USER, env.USERNAME]) {
    const name = value?.trim();
    if (name !== undefined && name.length > 0) return name;
  }
  return undefined;
}

/**
 * Refuses (403 APPROVAL_NOT_ALLOWED) a decision on an approval step that names approvers when the caller is not one of
 * them: under omega serve the authenticated caller (the operator key included), under omega dev the local approver
 * name (localApproverIdentity). A gate inside a subworkflow or map is the embedded step `path` (approvalPathOf) leads
 * to. A gate whose step or run's workflow cannot be read refuses everyone. Any other row, or a step with no approvers, passes.
 */
export function checkStepApprovers(
  state: Pick<StudioServerState, "identity">, row: Pick<StudioInterruptRow, "id" | "kind" | "nodeId">, workflow: WorkflowShape | undefined,
  actor: string, user: ServeAuthUser | undefined, path?: readonly string[]
): void {
  if (row.kind !== "approval") return;
  if (workflow === undefined) throw unreadableWorkflowRefusal(row.id);
  const approvers = stepApproversOf(workflow, row.nodeId, path);
  if (approvers === undefined) return;
  const local = localApproverIdentity();
  const ids = state.identity?.mode === "serve" ? approverIdentitiesOf(actor, user) : local === undefined ? [] : [local];
  if (approvers !== "invalid" && ids.some((id) => approvers.includes(id))) return;
  throw approvalRefusalError("APPROVAL_NOT_ALLOWED", { interruptId: row.id });
}

/** The 403 for an approval on a run whose workflow cannot be read: no step to read approvers from, so no one may decide it. */
function unreadableWorkflowRefusal(interruptId: string): StudioProtocolError {
  const cause = "The run's workflow cannot be read, so who may decide this approval cannot be checked.";
  const next = "Check that the run's record is in the run store, then decide again.";
  return new StudioProtocolError("approval_not_allowed", cause, 403, { refusal: { code: "APPROVAL_NOT_ALLOWED", kind: "policy", cause, next }, interruptId });
}
