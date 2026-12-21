// `omega workflow approve` / `omega workflow resume` helpers: claim a waiting run before resuming it
// (so a second decision or reply is refused before any step runs), clear a claim an interrupted
// command left behind (--release-claim), read a wait step's reply from --value/--value-json, and
// name the local approver.

import { userInfo } from "node:os";
import { omegaDocsUrl } from "./docs-urls.js";
import {
  WORKFLOW_RUN_CLAIM_METADATA_KEY,
  WorkflowRunClaimError,
  canonicalJson,
  claimWaitingWorkflowRun,
  releaseWorkflowRunClaim,
  saveClaimedWorkflowRun,
  workflowRunApprovalRequests,
  workflowRunClaimId, type AgentSpec, type AgentWorkflow,
  type JsonObject,
  type WorkflowApprovalRequest,
  type JsonValue,
  type ToolRegistry,
  type WorkflowRunClaim,
  type WorkflowRunCreate,
  type WorkflowRunRecord,
  type WorkflowRunStore
} from "@omega/core";

/** The flag that clears a claim left by an interrupted `omega workflow approve` or `resume`. */
export const RELEASE_CLAIM_FLAG = "--release-claim";

/** The claim marker a stored run carries (claim id, when and by whom), if any. */
export function workflowRunClaimMarker(record: WorkflowRunRecord | undefined): JsonObject | undefined {
  if (workflowRunClaimId(record) === undefined) return undefined;
  return record!.metadata![WORKFLOW_RUN_CLAIM_METADATA_KEY] as JsonObject;
}

function describeClaim(marker: JsonObject): string {
  const by = typeof marker.source === "string" ? ` by ${workflowApprovalDisplayText(marker.source)}` : "";
  const at = typeof marker.claimedAt === "string" ? ` at ${workflowApprovalDisplayText(marker.claimedAt)}` : "";
  return `${workflowApprovalDisplayText(String(marker.claimId))}${by}${at}`;
}

/** What `omega workflow approvals` and a refusal say about a run that carries a claim. */
export function workflowRunClaimHint(marker: JsonObject): string {
  return `Claimed ${describeClaim(marker)}. ${workflowRunClaimRecovery(marker.source)}`;
}

/**
 * `--release-claim` clears a claim left by an interrupted CLI approve or resume, if the store
 * still holds the same claim id. Refuse claims from other callers before attempting the release.
 */
export async function releaseLeftoverWorkflowRunClaim(store: WorkflowRunStore, id: string): Promise<JsonObject | undefined> {
  const marker = workflowRunClaimMarker(await store.get(id));
  if (marker === undefined) return undefined;
  if (!isCliClaimSource(marker.source)) {
    throw new WorkflowRunClaimError(id, "already_claimed",
      `Workflow run ${workflowApprovalDisplayText(id)} has a claim the CLI cannot release. ${workflowRunClaimHint(marker)}`);
  }
  return (await releaseWorkflowRunClaim(store, id, String(marker.claimId))) ? marker : undefined;
}

/**
 * With `--release-claim` in `args`, releases a claim left on run `id` and says so on stderr (stdout
 * stays machine-readable under --json). Without the flag, does nothing.
 */
export async function releaseLeftoverClaimIfAsked(args: readonly string[], store: WorkflowRunStore, id: string): Promise<void> {
  if (!args.includes(RELEASE_CLAIM_FLAG)) return;
  const released = await releaseLeftoverWorkflowRunClaim(store, id);
  if (released !== undefined) {
    writeWorkflowOutput(workflowOutputWriter("stderr"), { text: `Released the claim on workflow run ${workflowApprovalDisplayText(id)}: ${describeClaim(released)}.` });
  }
}

/**
 * Claims `record` when it is waiting; a failed or finished run resumed from a checkpoint is not claimed.
 * `record` is what this command read before claiming, so the claim also requires the stored run to still
 * be at `expectedCheckpointId` (default: the latest checkpoint of `record`). A run another caller moved
 * on in between (wait, side effect, wait again) is refused, instead of being resumed from a stale copy.
 */
export async function claimWaitingWorkflowRunForCli(
  store: WorkflowRunStore,
  record: WorkflowRunRecord,
  source: string,
  expectedCheckpointId = record.run.checkpoints.at(-1)?.id
): Promise<WorkflowRunClaim | undefined> {
  if (record.status !== "waiting") return undefined;
  return requireWaitingWorkflowRunForCli(store, record.id, source, expectedCheckpointId);
}

/** Claims a waiting run at the store, without trusting a caller's read of its status. */
export async function requireWaitingWorkflowRunForCli(
  store: WorkflowRunStore, runId: string, source: string, expectedCheckpointId: string | undefined
): Promise<WorkflowRunClaim> {
  try {
    return await claimWaitingWorkflowRun(store, runId, { source, ...(expectedCheckpointId !== undefined ? { expectedCheckpointId } : {}) });
  } catch (error) {
    // Name the claim and the way out: a claim left by an interrupted command must be cleared explicitly.
    if (error instanceof WorkflowRunClaimError && error.refusal === "already_claimed") {
      const marker = workflowRunClaimMarker(await store.get(runId).catch(() => undefined));
      if (marker !== undefined) {
        throw new WorkflowRunClaimError(error.runId, error.refusal, `${workflowApprovalDisplayText(error.message)} ${workflowRunClaimHint(marker)}`);
      }
    }
    throw error;
  }
}

/**
 * Runs the resume and saves its continuation: under the claim when there is one (and releases the
 * claim when the resume throws), else with a plain save.
 */
export async function resumeUnderClaim(
  store: WorkflowRunStore,
  claim: WorkflowRunClaim | undefined,
  resume: () => Promise<WorkflowRunCreate>
): Promise<WorkflowRunRecord> {
  let continuation: WorkflowRunCreate;
  try {
    continuation = await resume();
  } catch (error) {
    if (claim !== undefined) await releaseWorkflowRunClaim(store, claim.record.id, claim.claimId).catch(() => false);
    throw error;
  }
  return claim !== undefined ? saveClaimedWorkflowRun(store, continuation, claim.claimId) : store.save(continuation);
}

/** Select only stored decisions bound to a review in the run's active checkpoint. */
export function workflowApprovalsForCliResume(record: WorkflowRunRecord, checkpointId: string): JsonObject | undefined {
  const approvals = record.input.metadata?.workflowApprovals;
  if (!isObjectRecord(approvals) || checkpointId !== record.run.checkpoints.at(-1)?.id) return undefined;
  const matching = workflowRunApprovalRequests(record).filter((request) =>
    request.checkpointId === checkpointId && Object.hasOwn(approvals, request.id)
  );
  return matching.length === 0 ? undefined : Object.fromEntries(matching.map(({ id }) => [id, approvals[id] as JsonValue]));
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

/**
 * The resume keys of every wait step a waiting run is parked on, from its output: one step, parallel
 * steps (a list), or a workflow or map step whose children wait in several places (`pending`), such as
 * `each[0]/reply`. Approvals among them are left out.
 */
function waitingResumeKeys(record: WorkflowRunRecord): string[] {
  const keys = workflowWaitStates(record).flatMap((state) => (typeof state.resumeKey === "string" ? [state.resumeKey] : []));
  return [...new Set(keys)];
}

/** The wait states (not approvals) a waiting run is parked on, from its output: one, a list, or a `pending` list. */
export function workflowWaitStates(record: WorkflowRunRecord): Record<string, unknown>[] {
  const output = record.run.output;
  if (typeof output !== "object" || output === null || Array.isArray(output)) return [];
  const waiting = (output as { waiting?: unknown }).waiting;
  return (Array.isArray(waiting) ? waiting : [waiting]).filter(isObjectRecord)
    .flatMap((state) => (Array.isArray(state.pending) ? state.pending.filter(isObjectRecord) : [state]))
    .filter((state) => state.kind === "wait");
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The reply `--value <text>` or `--value-json <json>` gives a wait step, under `--resume-key` or else
 * the resume key of the wait step the run is parked on. A run parked on several waits needs
 * `--resume-key`; without it, the error lists their keys. Undefined when neither flag is given.
 */
export function workflowResumeValueFromArgs(
  args: readonly string[],
  record: WorkflowRunRecord
): { readonly key: string; readonly value: JsonValue } | undefined {
  const text = flagValue(args, "--value");
  const json = flagValue(args, "--value-json");
  if (text === undefined && json === undefined) { if (flagValue(args, "--resume-key") !== undefined) workflowResumeValueFromArgs([...args, "--value", ""], record); return undefined; } // --resume-key alone: the same key check, nothing answered
  if (text !== undefined && json !== undefined) {
    throw new Error("Pass --value or --value-json, not both.");
  }
  let value: JsonValue;
  if (json !== undefined) {
    try {
      value = JSON.parse(json) as JsonValue;
    } catch (error) {
      throw new Error(`--value-json is not valid JSON: ${workflowApprovalDisplayText(error instanceof Error ? error.message : String(error))}`);
    }
  } else {
    value = text!;
  }
  let key = flagValue(args, "--resume-key");
  if (key === undefined) {
    // Several waits (map items, parallel steps): one reply must not silently answer only the first.
    const keys = waitingResumeKeys(record);
    if (keys.length > 1) {
      throw new Error(`Run ${workflowApprovalDisplayText(record.id)} is waiting for ${workflowApprovalDisplayText(String(keys.length))} replies (${workflowApprovalDisplayText(keys.join(", "))}); pass --resume-key <key> with --value to answer one.`);
    }
    key = keys[0];
  }
  // The run's waits are those of its latest checkpoint; an earlier --checkpoint may answer a pause the run has moved past.
  const checkpoint = flagValue(args, "--checkpoint");
  const atLatest = checkpoint === undefined || checkpoint === "latest" || checkpoint === record.run.checkpoints.at(-1)?.id;
  const waitingKeys = atLatest ? waitingResumeKeys(record) : [];
  // A wait step also takes an answer under its node id, as a resume from code does; a tool step's pauses take only their keys.
  const aliases = atLatest
    ? workflowWaitStates(record).flatMap((state) => state.interrupt !== true && typeof state.nodeId === "string" ? [state.nodeId] : [])
    : [];
  if (waitingKeys.length > 0 && !waitingKeys.includes(key ?? "") && !aliases.includes(key ?? "")) {
    throw new Error(`No pause in run ${workflowApprovalDisplayText(record.id)} has key ${workflowApprovalDisplayText(String(key))}. Waiting keys: ${workflowApprovalDisplayText(waitingKeys.join(", "))}.`);
  }
  if (key === undefined) {
    throw new Error(`Run ${workflowApprovalDisplayText(record.id)} is not parked on a wait step; pass --resume-key <key> with --value.`);
  }
  return { key, value };
}

/**
 * The tool steps a stored workflow runs that the CLI's registry does not have: tools a program defines in its own code
 * (`tool({ ... })`) live in that program, and a resume here would end the step with "Unknown tool" and mark the waiting
 * run failed. Checked before the claim, so the refusal leaves the run waiting as it was.
 */
export function refuseUnavailableTools(record: WorkflowRunRecord, tools: ToolRegistry): void {
  const names = unavailableTools(record, tools);
  if (names.length === 0) return;
  const list = names.map((name) => workflowApprovalDisplayText(name));
  throw new Error(
    `Tool ${list.join(", ")} ${list.length === 1 ? "is" : "are"} not available to the CLI, which cannot run tools defined in your own code. ` +
    `Run ${workflowApprovalDisplayText(record.id)} is still waiting. Resume it from your code with AgentWorkflowRunner.resume ` +
    `(see "Pause inside a tool step" in the workflows docs).`
  );
}

/**
 * The tools a stored run's tool steps name that `tools` does not have, in step order: what `refuseUnavailableTools`
 * refuses a resume for, and what makes `omega workflow get` and `list` point at the resume from code instead of a command.
 */
export function unavailableTools(record: WorkflowRunRecord, tools: ToolRegistry): string[] {
  const names = new Set<string>();
  for (const node of record.workflow.nodes) {
    if (node.kind !== "tool") continue;
    const config = node.config;
    const named = config !== undefined && typeof config.tool === "string" ? config.tool : config !== undefined && typeof config.name === "string" ? config.name : undefined;
    if (named !== undefined && tools.get(named) === undefined) names.add(named);
  }
  return [...names];
}

function ownRecordField(obj: object, key: string): unknown {
  return Object.hasOwn(obj, key) ? Object.getOwnPropertyDescriptor(obj, key)?.value : undefined;
}

function isUnconditionalForwardEdge(edge: AgentWorkflow["edges"][number]): boolean {
  if (edge.kind !== undefined && edge.kind !== "next") return false;
  if (edge.condition !== undefined || edge.loop !== undefined) return false;
  if (isObjectRecord(edge.config) && ownRecordField(edge.config, "condition") !== undefined) return false;
  return true;
}

function workflowEntryNodeIds(workflow: AgentWorkflow): string[] {
  const entries = ownRecordField(workflow, "entryNodeIds");
  if (Array.isArray(entries)) {
    const ids = entries.filter((id): id is string => typeof id === "string" && id.trim() !== "");
    if (ids.length > 0) return ids;
  }
  const entry = ownRecordField(workflow, "entryNodeId");
  if (typeof entry === "string" && entry.trim() !== "") return [entry];
  const targets = new Set(workflow.edges.filter((edge) => edge.loop === undefined).map((edge) => edge.target));
  const roots = workflow.nodes.map((node) => node.id).filter((id) => !targets.has(id));
  if (roots.length > 0) return roots;
  return workflow.nodes.length > 0 ? [workflow.nodes[0]!.id] : [];
}

function unconditionalReachableNodeIds(workflow: AgentWorkflow, roots: readonly string[]): Set<string> {
  const nodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  const adj = new Map<string, string[]>();
  for (const edge of workflow.edges) {
    // Stop before branches whose selection depends on runtime decision/condition evaluation.
    if (nodeById.get(edge.source)?.kind === "decision") continue;
    if (!isUnconditionalForwardEdge(edge)) continue;
    let list = adj.get(edge.source);
    if (list === undefined) {
      list = [];
      adj.set(edge.source, list);
    }
    list.push(edge.target);
  }
  const visited = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of adj.get(current) ?? []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return visited;
}

function checkpointFrontierRoots(checkpoint: Record<string, unknown> | undefined): string[] | undefined {
  if (checkpoint === undefined) return undefined;
  const nextNodeIds = ownRecordField(checkpoint, "nextNodeIds");
  if (Array.isArray(nextNodeIds) && nextNodeIds.length > 0) {
    return nextNodeIds.filter((id): id is string => typeof id === "string");
  }
  const scheduledNodeIds = ownRecordField(checkpoint, "scheduledNodeIds");
  if (Array.isArray(scheduledNodeIds) && scheduledNodeIds.length > 0) {
    return scheduledNodeIds.filter((id): id is string => typeof id === "string");
  }
  return undefined;
}

function childRunsForNode(
  nodeId: string,
  checkpoint: Record<string, unknown> | undefined,
  steps: readonly Record<string, unknown>[] | undefined
): Record<string, unknown>[] | undefined {
  if (checkpoint !== undefined) {
    const state = ownRecordField(checkpoint, "state");
    if (isObjectRecord(state)) {
      const inFlight = ownRecordField(state, "inFlightChildRuns");
      if (isObjectRecord(inFlight)) {
        const entry = ownRecordField(inFlight, nodeId);
        if (isObjectRecord(entry)) {
          const runs = ownRecordField(entry, "childRuns");
          if (Array.isArray(runs) && runs.length > 0) return runs.filter(isObjectRecord);
        }
      }
      const rawSteps = ownRecordField(state, "steps");
      const superstep = ownRecordField(checkpoint, "superstep");
      if (Array.isArray(rawSteps)) {
        for (let i = rawSteps.length - 1; i >= 0; i -= 1) {
          const rawStep = rawSteps[i];
          if (!isObjectRecord(rawStep)) continue;
          if (ownRecordField(rawStep, "nodeId") !== nodeId || ownRecordField(rawStep, "superstep") !== superstep) continue;
          const runs = ownRecordField(rawStep, "childRuns");
          if (Array.isArray(runs) && runs.length > 0) return runs.filter(isObjectRecord);
        }
      }
    }
  }
  if (Array.isArray(steps)) {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i];
      if (!isObjectRecord(step) || ownRecordField(step, "nodeId") !== nodeId) continue;
      const runs = ownRecordField(step, "childRuns");
      if (Array.isArray(runs) && runs.length > 0) return runs.filter(isObjectRecord);
    }
  }
  return undefined;
}

function collectRequiredAgentIds(
  workflow: AgentWorkflow,
  checkpoint: Record<string, unknown> | undefined,
  steps: readonly Record<string, unknown>[] | undefined,
  out: Set<string>
): void {
  if (checkpoint !== undefined && ownRecordField(checkpoint, "phase") === "finished") return;
  const roots = checkpointFrontierRoots(checkpoint);
  let candidateIds: Set<string>;
  if (roots !== undefined) {
    candidateIds = unconditionalReachableNodeIds(workflow, roots);
  } else if (checkpoint === undefined) {
    candidateIds = unconditionalReachableNodeIds(workflow, workflowEntryNodeIds(workflow));
  } else {
    const rawMaxStep = ownRecordField(checkpoint, "superstep");
    const maxStep = typeof rawMaxStep === "number" ? rawMaxStep : Number.POSITIVE_INFINITY;
    const succeeded = new Set<string>();
    const rawCompleted = ownRecordField(checkpoint, "completedNodeIds");
    if (Array.isArray(rawCompleted)) {
      for (const id of rawCompleted) {
        if (typeof id === "string") succeeded.add(id);
      }
    }
    for (const step of steps ?? []) {
      const nodeId = ownRecordField(step, "nodeId");
      const status = ownRecordField(step, "status");
      const superstep = ownRecordField(step, "superstep");
      if (typeof nodeId === "string" && status === "succeeded" && (typeof superstep !== "number" || superstep <= maxStep)) {
        succeeded.add(nodeId);
      }
    }
    const reachable = unconditionalReachableNodeIds(workflow, workflowEntryNodeIds(workflow));
    candidateIds = new Set([...reachable].filter((id) => !succeeded.has(id)));
  }

  for (const node of workflow.nodes) {
    if (!candidateIds.has(node.id)) continue;
    const config = node.config !== undefined && typeof node.config === "object" && node.config !== null ? node.config : undefined;
    if (node.kind === "agent") {
      const inline = config !== undefined ? ownRecordField(config, "agent") : undefined;
      if (inline !== undefined) continue;
      const agentId = config !== undefined ? ownRecordField(config, "agentId") : undefined;
      if (typeof agentId === "string" && agentId.trim() !== "") {
        out.add(agentId.trim());
      } else {
        out.add(`(node ${node.id})`);
      }
      continue;
    }
    if ((node.kind === "workflow" || node.kind === "map") && config !== undefined) {
      const child = ownRecordField(config, "workflow");
      if (child !== undefined && typeof child === "object" && child !== null && Array.isArray(ownRecordField(child, "nodes"))) {
        const childRuns = childRunsForNode(node.id, checkpoint, steps);
        if (childRuns !== undefined && childRuns.length > 0) {
          for (const childRun of childRuns) {
            if (ownRecordField(childRun, "status") === "succeeded") continue;
            const rawChildCheckpoint = ownRecordField(childRun, "checkpoint");
            const childCheckpoint = isObjectRecord(rawChildCheckpoint) ? rawChildCheckpoint : undefined;
            const rawChildSteps = ownRecordField(childRun, "steps");
            const childSteps = Array.isArray(rawChildSteps) ? rawChildSteps.filter(isObjectRecord) : undefined;
            collectRequiredAgentIds(child as AgentWorkflow, childCheckpoint, childSteps, out);
          }
        } else {
          collectRequiredAgentIds(child as AgentWorkflow, undefined, undefined, out);
        }
      }
    }
  }
}

/**
 * The agent ids a stored run's unconditionally reachable remaining agent steps require that `agents` does not include.
 * Checked before claiming a resume so a missing `--spec` refuses cleanly and leaves the run waiting, while never
 * rejecting valid conditional branch resumes before the branch decision executes.
 */
export function unavailableAgents(
  record: WorkflowRunRecord,
  agents: readonly AgentSpec[],
  checkpoint: WorkflowRunRecord["run"]["checkpoints"][number] | undefined = record.run.checkpoints.at(-1)
): string[] {
  const required = new Set<string>();
  const rawSteps = Array.isArray(record.run.steps) ? record.run.steps.filter(isObjectRecord) : undefined;
  collectRequiredAgentIds(
    record.workflow,
    checkpoint as Record<string, unknown> | undefined,
    rawSteps,
    required
  );
  if (required.size === 0) return [];
  const available = new Set(agents.map((agent) => agent.id));
  const missing: string[] = [];
  for (const id of required) {
    if (id.startsWith("(node ")) {
      if (available.size !== 1) missing.push(id);
    } else if (!available.has(id)) {
      missing.push(id);
    }
  }
  return missing;
}

/**
 * Refuse a CLI resume whose remaining workflow steps reference agents that were not supplied via `--spec`.
 * Runs before claiming the waiting run so the run stays `waiting` instead of failing irreversibly.
 */
export function refuseUnavailableAgents(
  record: WorkflowRunRecord,
  agents: readonly AgentSpec[],
  checkpoint: WorkflowRunRecord["run"]["checkpoints"][number] | undefined = record.run.checkpoints.at(-1)
): void {
  const names = unavailableAgents(record, agents, checkpoint);
  if (names.length === 0) return;
  const list = names.map((name) => workflowApprovalDisplayText(name));
  throw new Error(
    `Agent ${list.join(", ")} ${list.length === 1 ? "is" : "are"} not loaded for the CLI resume. ` +
    `Pass --spec <agent.json> for each required agent, or resume from your code with AgentWorkflowRunner.resume. ` +
    `Run ${workflowApprovalDisplayText(record.id)} is still waiting.`
  );
}

/**
 * The OS user running the CLI: the account name, else USER, else USERNAME (Windows); undefined when none is set.
 * `omega workflow approve` records it as the approver (workflow-approver-identity.ts, KI #50).
 */
export function localUserName(env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const name = userInfo().username.trim();
    if (name.length > 0) return name;
  } catch {
    // No passwd entry for this uid (a container, for example): fall back to the login variables.
  }
  for (const value of [env.USER, env.USERNAME]) {
    const name = value?.trim();
    if (name !== undefined && name.length > 0) return name;
  }
  return undefined;
}

/** The flag that lets a resume accept a checkpoint written before graph fingerprints (each such resume warns). */
export const ALLOW_UNFINGERPRINTED_CHECKPOINT_FLAG = "--allow-unfingerprinted-checkpoint";

/** The flag that lets a resume run a checkpoint whose graph fingerprint differs from the stored workflow's. */
export const ALLOW_GRAPH_CHANGE_FLAG = "--allow-graph-change";

/**
 * The graph switches `omega workflow approve` and `resume` pass to core: only the ones asked for, each `true`, and `{}`
 * when neither flag is given. A flag takes no value, so `--allow-graph-change=x` is refused without echoing it.
 */
export function workflowGraphResumeSwitches(args: readonly string[]): { allowGraphChange?: true; allowUnfingerprintedCheckpoint?: true } {
  for (const flag of [ALLOW_UNFINGERPRINTED_CHECKPOINT_FLAG, ALLOW_GRAPH_CHANGE_FLAG]) {
    if (args.some((arg) => arg.startsWith(`${flag}=`))) throw new Error(`omega workflow: ${flag} takes no value.`);
  }
  return {
    ...(args.includes(ALLOW_GRAPH_CHANGE_FLAG) ? { allowGraphChange: true as const } : {}),
    ...(args.includes(ALLOW_UNFINGERPRINTED_CHECKPOINT_FLAG) ? { allowUnfingerprintedCheckpoint: true as const } : {})
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { workflowApprovalDisplayText } from "./workflow-approval-display.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { writeWorkflowOutput, workflowOutputWriter } from "./workflow-output.js";
import { ownField } from "./own-fields.js";

/** Reject a decision outside the selected approval step's policy, without resuming the run. */
export function refuseDisallowedWorkflowApproval(record: WorkflowRunRecord, request: WorkflowApprovalRequest, approved: boolean): void {
  const checkpoint = record.run.checkpoints.find(({ id }) => id === request.checkpointId);
  const state = checkpoint?.state;
  const node = checkpointNode(record.workflow, state, request.nodeId);
  const steps = fieldArray(state, "steps");
  const targets = jsonField(node, "kind") === "approval" ? [node] : steps.flatMap((step) => {
    if (jsonField(step, "status") !== "waiting" || jsonField(step, "superstep") !== checkpoint?.superstep
      || jsonField(step, "nodeId") !== request.nodeId) return [];
    const waiting = jsonField(step, "waiting");
    const pending = jsonField(waiting, "pending");
    return (Array.isArray(pending) ? pending : [waiting]).flatMap((gate) => {
      const alias = jsonField(gate, "approvalId");
      const path = jsonField(gate, "path");
      if (jsonField(gate, "kind") !== "approval" || typeof alias !== "string" || alias.trim() !== request.approvalId
        || !Array.isArray(path) || path.length < 2 || !path.every((part): part is string => typeof part === "string")
        || canonicalJson(jsonField(gate, "input") ?? null) !== canonicalJson(request.input)) return [];
      return [childApprovalStep(node, step, path)];
    });
  });
  const decision = approved ? "approve" : "reject";
  for (const target of targets) {
    if (jsonField(target, "kind") !== "approval") continue;
    const listed = jsonField(jsonField(target, "config"), "allowedDecisions");
    if (listed === undefined) continue;
    // Match core's treatment of malformed lists and unknown kinds.
    const allowed = Array.isArray(listed)
      ? [...new Set(listed)].filter((kind) => kind === "approve" || kind === "edit" || kind === "reject") : [];
    if (!allowed.includes(decision)) {
      throw new Error(`Workflow approval ${workflowApprovalDisplayText(request.approvalId)} refused: ${decision} is not allowed; allowed decisions: ${allowed.join(", ") || "none"}.`);
    }
  }
}

function jsonField(value: unknown, key: string): unknown {
  return isObjectRecord(value) ? ownField(value, key) : undefined;
}

function fieldArray(value: unknown, key: string): readonly unknown[] {
  const listed = jsonField(value, key);
  return Array.isArray(listed) ? listed : [];
}

/** Use a Send instance's declaration for policy without losing the instance ID in the decision. */
function checkpointNode(graph: unknown, state: unknown, id: string): unknown {
  const nodeId = jsonField(jsonField(jsonField(state, "sendInstances"), id), "node") ?? id;
  return fieldArray(graph, "nodes").find((node) => jsonField(node, "id") === nodeId);
}

/** Lifted gates record the actual path, including map item scopes, in the waiting checkpoint. */
function childApprovalStep(parent: unknown, parentStep: unknown, path: readonly string[]): unknown {
  const kind = jsonField(parent, "kind");
  if (kind !== "map" && kind !== "workflow") return undefined;
  const instanceId = jsonField(parentStep, "nodeId");
  const run = fieldArray(parentStep, "childRuns").find((child) => {
    const index = jsonField(child, "index");
    return jsonField(child, "status") === "waiting" && (typeof index === "number" ? `${instanceId}[${index}]` : instanceId) === path[0];
  });
  const childCheckpoint = jsonField(run, "checkpoint");
  const state = jsonField(childCheckpoint, "state");
  const graph = jsonField(jsonField(parent, "config"), "workflow");
  const scope = path[1]!;
  const exact = checkpointNode(graph, state, scope);
  if (path.length === 2) return exact;
  const childId = jsonField(exact, "kind") === "workflow" ? scope : /^(.*)\[\d+\]$/s.exec(scope)?.[1];
  if (childId === undefined) return undefined;
  const step = fieldArray(state, "steps").find((candidate) => jsonField(candidate, "nodeId") === childId
    && jsonField(candidate, "status") === "waiting" && jsonField(candidate, "superstep") === jsonField(childCheckpoint, "superstep"));
  return childApprovalStep(checkpointNode(graph, state, childId), step, path.slice(1));
}

export const CLI_APPROVAL_CLAIM_SOURCE = "omega-cli-approval";
export const CLI_RESUME_CLAIM_SOURCE = "omega-cli-resume";
export const WORKFLOW_CHECKPOINTER_CLAIM_SOURCE = "workflow-checkpointer";

function isCliClaimSource(source: JsonValue | undefined): boolean {
  return source === CLI_APPROVAL_CLAIM_SOURCE
    || source === CLI_RESUME_CLAIM_SOURCE
    || source === WORKFLOW_CHECKPOINTER_CLAIM_SOURCE;
}

function workflowRunClaimRecovery(source: JsonValue | undefined): string {
  if (isCliClaimSource(source)) {
    return `If no omega workflow approve or resume of this run is still running ` +
      `(one was interrupted: Ctrl-C, killed, out of memory), re-run the command with ${RELEASE_CLAIM_FLAG}.`;
  }
  if (source === "omega-studio") {
    return "Confirm the Studio worker exited and Events shows no later workflow.started for the approval attempt. " +
      "If confirmed, stop all run-store writers, then " +
      'run the inspection and release commands in "Recover a stuck Studio approval after a worker exit": ' +
      `${omegaDocsUrl("help/known-issues#a-worker-exit-can-strand-a-workflow-approval-claim")} (use the same run store). ` +
      "If release reports true, restart Studio and submit the approval again. " +
      "If recovery fails or you cannot confirm the exit and event history, give the run, checkpoint and claim IDs to the Studio operator. " +
      "If the claim ID is unavailable, send the run and checkpoint IDs without clearing the claim.";
  }
  if (source === "omega-studio-continue") {
    return "Studio Continue holds this claim. Open the run in Studio using the same store and original workflow. " +
      "If you confirm the claim owner has stopped and the run is paused or interrupted with a saved checkpoint, select Continue. " +
      "A successful Continue starts a new attempt under the same run ID. " +
      "If Continue is refused or ownership is uncertain, give the run and claim IDs to the Studio operator without clearing the claim. " +
      `See: ${omegaDocsUrl("help/known-issues#studio")}`;
  }
  if (source === "omega-studio-cancel") {
    return "Studio Cancel holds this claim. Reload the run in Studio using the same store. " +
      "An interrupt shows status cancelled; a completed rollback makes GET /studio/v1/runs/<runId> return 404. " +
      "If you can verify the original action and confirm the caller exited before the cancel completed, retry POST /studio/v1/runs/<runId>/cancel?action=<original-action> (interrupt or rollback). " +
      "If the retry fails or you cannot verify the owner or original action, give the run and claim IDs to the Studio operator without clearing the claim. " +
      `See: ${omegaDocsUrl("deploy/run-api#cancel-a-run")}`;
  }
  if (typeof source === "string" && source.startsWith("omega-studio-")) {
    return "Give the run and claim IDs to the Studio operator to verify ownership. Do not clear the claim.";
  }
  return `${RELEASE_CLAIM_FLAG} only releases claims from CLI approve or resume. Recover this run from the caller that owns the claim.`;
}
