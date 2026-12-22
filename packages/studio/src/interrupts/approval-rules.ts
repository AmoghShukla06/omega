// which decisions an approval row takes, read from the run's graph: one concern, pure. The resolve route
// checks a decision against these rules (decision.ts) and an interrupt's `decisions` lists exactly what they accept
// (projection.ts), so the two cannot drift. Edits and respond apply only to the run's own top-level approval step: a
// handoff gate (its row sits on the target agent) and an approval inside a subworkflow or map (its row sits on the
// parent step) take approve or reject, as Core's gates read them.

import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowNode, JsonObject, ToolApprovalDecisionKind, WorkflowRunRecord } from "@omega/core";
import type { StudioInterruptAction } from "@omega/studio-protocol";
import { approvalListsCalls, type StudioInterruptRow } from "./interrupt-store.js";

/**
 * An `allowedDecisions` list read as Core reads it (runtime.ts disallowedApprovalDecision, approval-arguments.ts
 * settleWorkflowApproval): duplicates dropped, unknown items ignored, a value that is not a list allows none.
 * Undefined when nothing is listed.
 */
export function allowedDecisionKinds(listed: unknown): readonly ToolApprovalDecisionKind[] | undefined {
  if (listed === undefined) return undefined;
  if (!Array.isArray(listed)) return [];
  return ([...new Set(listed)] as unknown[]).filter((kind): kind is ToolApprovalDecisionKind =>
    kind === "approve" || kind === "edit" || kind === "reject");
}

/**
 * The run's own approval step `nodeId` names, by own fields. Undefined for a handoff row (its node is the target
 * agent), an approval inside a subworkflow or map (its node is the parent step), and a run with no graph.
 */
export function approvalStepOf(workflow: Pick<AgentWorkflow, "nodes"> | undefined, nodeId: string): AgentWorkflowNode | undefined {
  const nodes = workflow === undefined || !Object.hasOwn(workflow, "nodes") ? undefined : workflow.nodes;
  if (!Array.isArray(nodes)) return undefined;
  return nodes.find((item) => item !== null && typeof item === "object" && Object.hasOwn(item, "id") && item.id === nodeId
    && Object.hasOwn(item, "kind") && item.kind === "approval");
}

/** Whether an edge out of `nodeId` carries a condition (Core's approvalBranches), so the workflow routes on the decision. */
export function routesOnDecision(workflow: Pick<AgentWorkflow, "edges"> | undefined, nodeId: string): boolean {
  const edges = workflow === undefined || !Object.hasOwn(workflow, "edges") ? undefined : workflow.edges;
  if (!Array.isArray(edges)) return false;
  return edges.some((edge) => Object.hasOwn(edge, "source") && edge.source === nodeId
    && ((Object.hasOwn(edge, "condition") && edge.condition !== undefined)
      || (Object.hasOwn(edge, "config") && edge.config !== null && typeof edge.config === "object" && !Array.isArray(edge.config)
        && Object.hasOwn(edge.config, "condition") && edge.config.condition !== undefined)));
}

/** The approval node `nodeId` names in the run's graph, by own fields; undefined when none matches (a namespaced child's). */
export function approvalNodeConfig(workflow: Pick<AgentWorkflow, "nodes"> | undefined, nodeId: string): JsonObject | undefined {
  const node = approvalStepOf(workflow, nodeId);
  const config = node === undefined || !Object.hasOwn(node, "config") ? undefined : node.config;
  return config !== null && typeof config === "object" && !Array.isArray(config) ? config : undefined;
}

/** What an approval row's step allows, read from the run's graph. */
export interface StudioApprovalRules {
  /** The row's node is the run's own top-level approval step. */
  readonly step: boolean;
  /** The approval lists exact harness calls (`input.requests[].callId`). */
  readonly listsCalls: boolean;
  /** The step's own `config.inputSchema`, when it declares one. */
  readonly inputSchema: JsonObject | undefined;
  /** A declined run goes on to read the decision: the step is `required: false`, or a conditional edge routes on it. */
  readonly readsResponse: boolean;
  /** The explicit `config.allowedDecisions`, restricted to the actions this pause supports. */
  readonly allowed: readonly ToolApprovalDecisionKind[] | undefined;
}

type ApprovalRuleRow = Pick<StudioInterruptRow, "nodeId" | "input"> & Partial<Pick<StudioInterruptRow, "key" | "checkpointId" | "approvalBinding">>;

/** The rules of an approval row, using its waiting checkpoint for Send instances and lifted child paths. */
export function approvalRules(
  row: ApprovalRuleRow, workflow: Pick<AgentWorkflow, "nodes" | "edges"> | undefined, record?: WorkflowRunRecord
): StudioApprovalRules {
  const nodeId = declaredNodeId(row.nodeId, approvalCheckpointOf(row, record));
  const node = approvalStepOf(workflow, nodeId);
  const step = node !== undefined;
  const config = nodeConfigOf(node);
  const listsCalls = approvalListsCalls(row.input);
  const schema = ownJsonField(config, "inputSchema");
  const inputSchema = isObject(schema) ? schema : undefined;
  const configured = step ? allowedDecisionKinds(ownJsonField(config, "allowedDecisions"))
    : record === undefined || workflow === undefined ? undefined : childApprovalAllowance(row, record);
  return {
    step, listsCalls, inputSchema,
    readsResponse: ownJsonField(config, "required") === false || routesOnDecision(workflow, nodeId),
    allowed: step && !listsCalls && inputSchema !== undefined ? configured : configured?.filter((kind) => kind !== "edit")
  };
}

function approvalCheckpointOf(row: ApprovalRuleRow, record: WorkflowRunRecord | undefined): AgentWorkflowCheckpoint | undefined {
  const checkpointId = ownJsonField(row, "checkpointId");
  const checkpoints = record?.run.checkpoints;
  if (checkpoints === undefined) return undefined;
  for (let index = checkpoints.length - 1; index >= 0; index--) {
    const checkpoint = checkpoints[index]!;
    if (checkpoint.phase === "waiting" && (checkpointId === undefined || checkpoint.id === checkpointId)
      && checkpoint.nextNodeIds.includes(row.nodeId)) return checkpoint;
  }
  return undefined;
}

// A Send row keeps its instance ID for decisions; only the policy lookup uses the declaring node ID.
function declaredNodeId(nodeId: string, checkpoint: AgentWorkflowCheckpoint | undefined): string {
  const instance = ownJsonField(ownJsonField(checkpoint?.state, "sendInstances"), nodeId);
  const target = ownJsonField(instance, "node");
  return typeof target === "string" ? target : nodeId;
}

/** An explicit policy lists its actions exactly; a step without one may offer a response if it reads the instruction. */
export function approvalDecisions(rules: StudioApprovalRules): readonly StudioInterruptAction[] {
  if (rules.allowed !== undefined) return rules.allowed;
  return rules.step && !rules.listsCalls && rules.readsResponse ? ["approve", "reject", "respond"] : ["approve", "reject"];
}

function childApprovalAllowance(row: ApprovalRuleRow, record: WorkflowRunRecord): readonly ToolApprovalDecisionKind[] | undefined {
  let allowed: readonly ToolApprovalDecisionKind[] | undefined;
  for (const { declarations } of childApprovalDeclarations(row, record)) {
    for (const { node } of declarations) {
      const kinds = allowedDecisionKinds(ownJsonField(nodeConfigOf(node), "allowedDecisions"));
      if (kinds === undefined) continue;
      allowed = allowed === undefined ? kinds.filter((kind) => kind !== "edit") : allowed.filter((kind) => kinds.includes(kind));
    }
  }
  return allowed;
}

function* childApprovalDeclarations(row: ApprovalRuleRow, record: WorkflowRunRecord): Iterable<{
  readonly path: readonly string[]; readonly declarations: readonly { node: AgentWorkflowNode; graph: AgentWorkflow }[];
}> {
  const key = ownJsonField(row, "key");
  if (key === undefined) return;
  const binding = ownJsonField(row, "approvalBinding");
  const boundPath = typeof binding === "string" ? workflowRunApprovalPath(record, binding) : undefined;
  if (typeof binding === "string" && boundPath === undefined) return;
  const checkpoint = approvalCheckpointOf(row, record);
  const steps = ownJsonField(checkpoint?.state, "steps");
  if (!Array.isArray(steps)) return;
  const declarationId = declaredNodeId(row.nodeId, checkpoint);
  const parent = record.workflow.nodes.find((node) => ownJsonField(node, "id") === declarationId);
  if (parent === undefined) return;
  for (const step of steps) {
    const status = ownJsonField(step, "status");
    const superstep = ownJsonField(step, "superstep");
    if ((typeof status === "string" && status !== "waiting") || (typeof superstep === "number" && superstep !== checkpoint?.superstep)) continue;
    const waiting = ownJsonField(step, "waiting");
    const pending = ownJsonField(waiting, "pending");
    for (const state of Array.isArray(pending) ? pending : [waiting]) {
      if (ownJsonField(state, "kind") !== "approval" || !isObject(state)) continue;
      const nodeId = ownJsonField(state, "nodeId");
      if ((typeof nodeId === "string" ? nodeId : ownJsonField(step, "nodeId")) !== row.nodeId) continue;
      const approvalId = ownJsonField(state, "approvalId");
      if ((typeof approvalId === "string" && approvalId.trim() ? approvalId.trim() : row.nodeId) !== key) continue;
      const path = liftedPath(state);
      if (path === undefined || (boundPath !== undefined &&
        (path.length !== boundPath.length || path.some((scope, i) => scope !== boundPath[i])))) continue;
      let parents = [parent];
      for (let i = 1; i < path.length - 1; i++) parents = parents.flatMap((node) => childNodesForScope(node, path[i]!, false));
      const declarations = parents.flatMap((node) => {
        const graph = childGraphForPath(node);
        return graph?.nodes.flatMap((leaf) => ownJsonField(leaf, "id") === path.at(-1) && ownJsonField(leaf, "kind") === "approval"
          ? [{ node: leaf, graph }] : []) ?? [];
      });
      yield { path, declarations };
    }
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownJsonField(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function nodeConfigOf(node: AgentWorkflowNode | undefined): JsonObject | undefined {
  const config = ownJsonField(node, "config");
  return isObject(config) ? config : undefined;
}

/**
 * The child step a lifted pause belongs to. Core lifts a child's pause onto the parent step with a `path`: the parent's
 * invocation scope, the scopes below it (a map invocation `map[i]`, a subworkflow by its id), then the waiting
 * step's id. Its id is namespaced as the graph's nested nodes are (`parent:child`, a map invocation by its map node);
 * its declaration is found by walking the declared child graphs, and is undefined where they do not resolve it.
 */
export function liftedChild(
  stepNodeId: string, node: AgentWorkflowNode | undefined, waiting: JsonObject
): { readonly nodeId: string; readonly node: AgentWorkflowNode | undefined } | undefined {
  const path = liftedPath(waiting);
  if (path === undefined) return undefined;
  const ids = [stepNodeId];
  for (let i = 1; i < path.length; i++) {
    const scope = path[i]!;
    const last = i === path.length - 1;
    ids.push((last ? undefined : mapIdOf(scope)) ?? scope);
    const candidates = childNodesForScope(node, scope, last);
    node = candidates.length === 1 ? candidates[0] : undefined;
  }
  return { nodeId: ids.join(STUDIO_GRAPH_NAMESPACE_SEPARATOR), node };
}

function childGraphForPath(node: AgentWorkflowNode | undefined): AgentWorkflow | undefined {
  if (node === undefined || !Object.hasOwn(node, "kind")) return undefined;
  const child = ownJsonField(nodeConfigOf(node), "workflow");
  if (!isObject(child) || !Object.hasOwn(child, "id") || !Object.hasOwn(child, "nodes") || !Object.hasOwn(child, "edges")) return undefined;
  return childGraphOf(node);
}

import { STUDIO_GRAPH_NAMESPACE_SEPARATOR } from "@omega/studio-protocol";
import { childGraphOf } from "../graph/xray.js";

function liftedPath(waiting: JsonObject): readonly string[] | undefined {
  const path = ownJsonField(waiting, "path");
  return Array.isArray(path) && path.length >= 2 && path.every((scope): scope is string => typeof scope === "string" && scope !== "") ? path : undefined;
}

function mapIdOf(scope: string): string | undefined {
  return /^(.*)\[\d+\]$/s.exec(scope)?.[1];
}

function childNodesForScope(node: AgentWorkflowNode | undefined, scope: string, last: boolean): AgentWorkflowNode[] {
  const graph = childGraphForPath(node);
  const mapId = last ? undefined : mapIdOf(scope);
  return graph?.nodes.filter((child) => {
    const id = ownJsonField(child, "id");
    if (last) return id === scope;
    const kind = ownJsonField(child, "kind");
    return (kind === "map" && mapId !== undefined && id === mapId) || (kind === "workflow" && id === scope);
  }) ?? [];
}

/** A pending approval's node ID fallback, qualified with the same child scopes and ancestor passes as its primary key. */
export function matchesApprovalFallback(record: WorkflowRunRecord, waiting: WorkflowApprovalRequest, key: string): boolean {
  const config = approvalNodeConfig(record.workflow, waiting.nodeId);
  const configured = ownJsonField(config, "approvalId");
  if (typeof configured === "string" && waiting.nodeId === key && configured.trim() === waiting.approvalId) return true;
  for (const { path, declarations } of childApprovalDeclarations({ ...waiting, key: waiting.approvalId, approvalBinding: waiting.id }, record)) {
    const prefix = `${path.slice(0, -1).join("/")}/`;
    const fallback = `${prefix}${path.at(-1)!}`;
    if (!key.startsWith(fallback)) continue;
    for (const { node, graph } of declarations) {
      const id = ownJsonField(nodeConfigOf(node), "approvalId");
      const primary = `${prefix}${typeof id === "string" && id.trim() !== "" ? id.trim() : path.at(-1)!}`;
      if (!waiting.approvalId.startsWith(primary)) continue;
      const suffix = waiting.approvalId.slice(primary.length);
      if (key !== `${fallback}${suffix}`) continue;
      // A pass on the approval itself disables its fallback. Passes on enclosing child scopes keep it.
      if (suffix === "" || (/^(?:#pass\d+(?:\.\d+)*)+$/u.test(suffix) && workflowLoopGraph(graph)?.nodeLoops.has(path.at(-1)!) !== true)) return true;
    }
  }
  return false;
}

import { workflowLoopGraph, workflowRunApprovalPath, type WorkflowApprovalRequest } from "@omega/core";

/** The schema a reviewer can use to edit this approval's input. */
export function approvalEditSchema(rules: StudioApprovalRules): JsonObject | undefined {
  return rules.step && !rules.listsCalls && (rules.allowed === undefined || rules.allowed.includes("edit")) ? rules.inputSchema : undefined;
}
