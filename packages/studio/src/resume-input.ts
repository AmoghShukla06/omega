import {
  workflowApprovalRequest, workflowRunApprovalRequests,
  type AgentWorkflowCheckpoint, type AgentWorkflowRunInput, type JsonObject, type JsonValue, type WorkflowApprovalRequest, type WorkflowRunRecord
} from "@omega/core";
import { hasDecisionReason, isStudioBridgeRecursionLimit, StudioProtocolError, STUDIO_RECURSION_LIMIT_METADATA_KEY, studioStepLimitOf, type StudioLangGraphCommand, type StudioResumeRequest } from "@omega/studio-protocol";
import { bridgeBreakpointNodes } from "@omega/studio-adapter-bridge";
import {
  isLangGraphCommandKey, langGraphCommandKey, langGraphInterruptKeys, langGraphPauseMarker, langGraphPauses, langGraphPausesAt,
  STUDIO_LANGGRAPH_ANSWERS
} from "./interrupts/langgraph-pause.js";
import { listedCallIds, refuseRejectWithoutReason } from "./interrupts/decision.js";
import { approvalListsCalls } from "./interrupts/interrupt-store.js";
import { assertStudioResumeKeepsPreset } from "./presets/resume.js";

const START = "__start__";
/** The most answers a resumeRun command's resume map holds (400 beyond): as many as the nodes a goto may name. */
const COMMAND_RESUME_MAP_MAX = 256;

function invalid(message: string): never {
  throw new StudioProtocolError("invalid_run", message, 409);
}

function object(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Add unrelated metadata without allowing a resume to replace budgets or original context. */
function mergeMetadata(base: JsonObject, extra: JsonObject): JsonObject {
  const result: JsonObject = Object.assign(Object.create(null), base);
  for (const [key, value] of Object.entries(extra)) {
    if (!Object.hasOwn(base, key)) result[key] = value;
    else if (object(base[key]) && object(value)) result[key] = mergeMetadata(base[key], value);
    else if (JSON.stringify(base[key]) !== JSON.stringify(value)) invalid(`Resume cannot replace original metadata ${key}`);
  }
  return result;
}

/**
 * The run's original metadata without any resumeRun command's update/goto: a command applies to the resume that
 * carried it only, so whether the adapter applied it or refused it, it never reaches a later resume.
 */
function withoutCommands(metadata: JsonObject | undefined): JsonObject {
  const original = metadata ?? {};
  const bag = original.workflowResumes;
  if (!object(bag) || !Object.keys(bag).some(isLangGraphCommandKey)) return original;
  const kept: JsonObject = Object.assign(Object.create(null), original);
  kept.workflowResumes = Object.assign(Object.create(null), Object.fromEntries(Object.entries(bag).filter(([key]) => !isLangGraphCommandKey(key))));
  return kept;
}

function withoutCommandsOf(record: WorkflowRunRecord): WorkflowRunRecord {
  const metadata = withoutCommands(record.input.metadata);
  return metadata === (record.input.metadata ?? {}) ? record : { ...record, input: { ...record.input, metadata } };
}

export interface StudioSelectedApproval {
  readonly gate: WorkflowApprovalRequest;
  readonly value: JsonValue;
}

/** Only approvals selected at the current claim are executable. The saved decisions are audit history. */
export function resumeApprovalInput(
  input: AgentWorkflowRunInput, approvals: readonly StudioSelectedApproval[] = []
): AgentWorkflowRunInput {
  if (approvals.length === 0 && !["workflowApprovals", STUDIO_BOUND_APPROVALS].some((key) => Object.hasOwn(input.metadata ?? {}, key))) return input;
  const { workflowApprovals: _prior, [STUDIO_BOUND_APPROVALS]: _bound, ...metadata } = input.metadata ?? {};
  if (approvals.length > 0) {
    metadata.workflowApprovals = Object.fromEntries(approvals.map(({ gate, value }) => [gate.id, value]));
  }
  return { ...input, metadata };
}

/** Server-selected decisions: validate each against the SAME claimed checkpoint, then execute once. */
export function studioResumeInputs(record: WorkflowRunRecord, requests: readonly StudioResumeRequest[], selected: StudioSelectedApproval[] = []): AgentWorkflowRunInput {
  if (requests.length === 0) invalid("A batch resume requires decisions");
  return requests.reduce<AgentWorkflowRunInput>((input, request) => studioResumeInput({ ...record, input }, request, selected), record.input);
}

/** Validate against the claimed record, never against client-supplied graph/configuration. */
export function studioResumeInput(stored: WorkflowRunRecord, request: StudioResumeRequest, selected: StudioSelectedApproval[] = []): AgentWorkflowRunInput {
  let record = withoutCommandsOf(stored);
  const checkpoint = record.run.checkpoints.at(-1);
  if (checkpoint?.id !== request.checkpointId || checkpoint.phase !== "waiting") invalid("Resume requires the current waiting checkpoint");
  for (const key of ["sessionId", "userId", "workspaceId", "input"] as const) {
    if (request[key] !== undefined && JSON.stringify(request[key]) !== JSON.stringify(record.input[key])) {
      invalid(`Resume cannot replace original ${key}`);
    }
  }
  const { workflowApprovals, workflowResumes, ...sent } = ownCopy(Object.hasOwn(request, "metadata") ? request.metadata : undefined);
  // LangGraph's recursion_limit is per invocation: a resume's own valid limit replaces the run's for this resume; without
  // one the run's is inherited through the merged metadata. An invalid one stays in `extra` for the usual merge rules.
  const { [STUDIO_RECURSION_LIMIT_METADATA_KEY]: ownLimit, ...rest } = sent;
  const extra: JsonObject = isStudioBridgeRecursionLimit(ownLimit) ? rest : sent;
  if (isStudioBridgeRecursionLimit(ownLimit)) {
    record = { ...record, input: { ...record.input, metadata: { ...(record.input.metadata ?? {}), [STUDIO_RECURSION_LIMIT_METADATA_KEY]: ownLimit } } };
  }
  if (Object.hasOwn(extra, "workflowBudget")) invalid("Resume cannot override workflowBudget");
  for (const owned of [STUDIO_LANGGRAPH_ANSWERS, STUDIO_BOUND_APPROVALS]) if (Object.hasOwn(extra, owned)) invalid(`Resume cannot set ${owned}`);
  assertStudioResumeKeepsPreset(record.input.metadata, extra);
  // A step limit a resume adds must be a valid one; one the run already has cannot be replaced (mergeMetadata).
  studioStepLimitOf(extra);
  const approvals = workflowRunApprovalRequests(record).filter((item) => item.checkpointId === checkpoint.id);
  const approval = Object.hasOwn(request, "approval") ? request.approval : undefined;
  if (request.command !== undefined) {
    if (approval !== undefined || workflowApprovals !== undefined || workflowResumes !== undefined) {
      invalid("Supply a command or one waiting-node decision, not both");
    }
    return withResumes(record, extra, langGraphCommandResumes(record, checkpoint, request.command));
  }
  let bag: "workflowApprovals" | "workflowResumes";
  let key: string;
  let value: JsonValue;
  let gate: WorkflowApprovalRequest | undefined;
  if (approval === undefined && workflowApprovals === undefined && workflowResumes === undefined && approvals.length === 0) {
    return { ...record.input, metadata: mergeMetadata(record.input.metadata ?? {}, extra) };
  }
  if (approval !== undefined) {
    if (workflowApprovals !== undefined || workflowResumes !== undefined) invalid("Supply one approval decision, not multiple control bags");
    const { approved, nodeId, reason } = ownCopy(approval);
    if (typeof approved !== "boolean") invalid("Approval decision must contain an explicit boolean");
    const matches = approvals.filter((item) => item.nodeId === nodeId);
    if (matches.length > 1) {
      throw new StudioProtocolError("invalid_decision", "That node has multiple current approval requests; select the listed approval to decide", 422,
        { field: "approval.nodeId" });
    }
    const waiting = matches[0];
    if (waiting === undefined) invalid("That node has no current approval request");
    // As the interrupts route decides (decision.ts): a reject needs a reason; a reason, trimmed, goes with the decision.
    if (!approved) refuseRejectWithoutReason(reason);
    gate = waiting;
    bag = "workflowApprovals"; key = waiting.approvalId;
    value = typeof reason === "string" && hasDecisionReason(reason) ? { approved, reason: reason.trim() } : approved;
  } else {
    // Legacy synchronous clients may use a control bag, but only for one current wait.
    if ((workflowApprovals === undefined) === (workflowResumes === undefined)) invalid("Resume requires exactly one waiting-node decision");
    bag = workflowApprovals === undefined ? "workflowResumes" : "workflowApprovals";
    const control = bag === "workflowApprovals" ? workflowApprovals : workflowResumes;
    if (!object(control) || Object.keys(control).length !== 1) invalid("Resume requires exactly one waiting-node decision");
    [key, value] = Object.entries(control)[0]!;
    if (bag === "workflowApprovals") {
      const requestedKey = key;
      gate = approvals.find(item => item.id === key) ?? workflowApprovalRequest([record], record.id, key);
      if (object(value)) value = ownCopy(value);
      if (typeof value !== "boolean" && !(object(value) && typeof value.approved === "boolean" && Object.keys(value).every((k) => ["approved", "reason", "calls", "arguments", "response"].includes(k)) && (value.reason === undefined || typeof value.reason === "string")
        && (!Object.hasOwn(value, "calls") || (object(value.calls) && Object.values(value.calls).every((call) => typeof call === "boolean"))))) {
        invalid("Approval decision must contain an explicit boolean");
      }
      if (!requestedKey.startsWith("approval:v1:")) {
        const approved = value === true || (object(value) && value.approved === true);
        checkApprovalKey(record, approvals, requestedKey, approved, object(value) && Object.hasOwn(value, "arguments") && object(value.arguments) ? value.arguments : undefined);
      }
      if (gate === undefined) invalid("Approval id does not identify one current review; select the listed approval");
      // When copies of the step share its approval ID, a decision sent by bound ID is kept by that ID.
      key = requestedKey === gate.id && approvalIdSharedByCopies(record, approvals, gate) ? gate.id : gate.approvalId;
      const listsCalls = approvalListsCalls(gate.input);
      if (object(value) && Object.hasOwn(value, "calls")) {
        const callIds = listedCallIds(gate.input);
        const calls = value.calls;
        if (checkpoint.state.omegaAgentApprovalId !== gate.approvalId || callIds === undefined || value.approved !== true
          || !object(calls) || Object.keys(calls).length !== callIds.length || !callIds.every(id => Object.hasOwn(calls, id))) {
          invalid("Send one decision for every call this approval lists");
        }
      }
      if (listsCalls && object(value) && (Object.hasOwn(value, "arguments") || Object.hasOwn(value, "response"))) {
        invalid("This approval decides exact harness calls: approve or reject");
      }
      const waiting = gate;
      if (waiting !== undefined && record.workflow !== undefined && object(value) && (Object.hasOwn(value, "arguments") || Object.hasOwn(value, "response"))
        && !approvalRules({ ...waiting, key: waiting.approvalId }, record.workflow, record).step) {
        invalid("This approval gates a handoff or waits inside a subworkflow or map step: approve or reject");
      }
      const reviewed = reviewedApprovalProblem(value);
      if (reviewed !== undefined) invalid(reviewed);
      if (value === false || (object(value) && value.approved === false && !Object.hasOwn(value, "response"))) refuseRejectWithoutReason(object(value) ? value.reason : undefined);
    } else {
      const waiting = record.run.steps.filter((step) => step.status === "waiting" && step.superstep === checkpoint.superstep && checkpoint.nextNodeIds.includes(step.nodeId));
      const allowed = waiting.flatMap((step) => {
        const state = step.waiting;
        const items = Array.isArray(state?.pending) ? state.pending.filter(object) : state ? [state] : [];
        const graph = langGraphPauses(record.workflow, state, checkpoint.id, langGraphPauseMarker(checkpoint)).flatMap((pause) => (pause.kind === "interrupt" ? [pause.key] : []));
        return [...items.filter((item) => item.kind === "wait").map((item) => item.resumeKey ?? item.nodeId), ...graph];
      });
      if (!allowed.includes(key)) invalid("Resume key is not currently waiting");
      // Only the bridged LangGraph run's own interrupts refuse null; a native wait keyed alike takes it.
      if (value === null && langGraphInterruptKeys(record.workflow, record.run.steps, checkpoint).includes(key)) {
        invalid("LangGraph cannot resume an interrupt with null");
      }
    }
  }
  const original = record.input.metadata ?? {};
  const metadata = mergeMetadata(original, extra);
  const previous = Object.hasOwn(original, bag) ? original[bag] : undefined;
  if (bag === "workflowApprovals") {
    const approved = value === true || (object(value) && Object.hasOwn(value, "approved") && value.approved === true);
    const edits = object(value) && Object.hasOwn(value, "arguments") && object(value.arguments) ? value.arguments : undefined;
    if (gate === undefined) invalid("Approval id is not currently waiting");
    if (selected.some(item => item.gate.id === gate.id)) invalid("Send one decision for this approval");
    if (gate.expiresAt !== undefined && Date.parse(gate.expiresAt) <= Date.now()) invalid("Approval decision has expired");
    checkApprovalKey(record, approvals, gate.id, approved, edits);
    // A decision saved under an alias needs that alias to name this approval alone.
    if (key !== gate.id) uniqueApprovalForKey(record, approvals, key);
    selected.push({ gate, value });
    if (key === gate.id) return { ...record.input, metadata: withBoundApproval(metadata, gate, value) };
  }
  // Only the server's selected key is added; all unrelated original metadata is retained.
  metadata[bag] = Object.assign(Object.create(null), object(previous) ? previous : {}, { [key]: value });
  return { ...record.input, metadata };
}

/** The run's input with `entries` added to its `workflowResumes` bag; unrelated original metadata is kept. */
function withResumes(record: WorkflowRunRecord, extra: JsonObject, entries: JsonObject): AgentWorkflowRunInput {
  const original = record.input.metadata ?? {};
  const metadata = mergeMetadata(original, extra);
  const previous = original.workflowResumes;
  metadata.workflowResumes = Object.assign(Object.create(null), object(previous) ? previous : {}, entries);
  return { ...record.input, metadata };
}

/**
 * A LangGraph Command for a bridged LangGraph run waiting at interrupt()s, as `workflowResumes` entries: its `resume`
 * becomes the answers of the pauses it answers, under the same pause keys and for the same pending set an answer uses
 * (langGraphPausesAt: one per interrupt id, `langgraph:id:<id>`, when the frame or its marker lists ids), so the rows
 * read as answered; its `update`/`goto` go under the checkpoint's command key, which langGraphResumeValue joins into
 * one native Command. With one interrupt pending, `resume` is its answer (sent as a resume map of its id when it has
 * one), or, as in native LangGraph, a map of exactly that id to its answer; with several, a map of their interrupt ids
 * to answers (a subset is allowed).
 */
function langGraphCommandResumes(
  record: WorkflowRunRecord, checkpoint: AgentWorkflowCheckpoint, command: StudioLangGraphCommand
): JsonObject {
  const pauses = (langGraphPausesAt(record.workflow, record.run.steps, checkpoint)?.pauses ?? []).filter((pause) => pause.kind === "interrupt");
  if (pauses.length === 0) invalid("A command resumes a LangGraph run waiting at an interrupt(); a breakpoint takes Continue");
  const entries: JsonObject = Object.create(null);
  if (Object.hasOwn(command, "resume")) {
    if (pauses.length === 1) {
      // As native LangGraph reads Command(resume=...): a map whose only key is the pending interrupt's id is a resume
      // map, so it answers with that id's value; any other value (a map with other keys too) is the answer itself.
      const only = pauses[0]!;
      const answer: JsonValue = command.resume!;
      let value: JsonValue = answer;
      if (only.id !== null && object(answer) && Object.keys(answer).length === 1 && Object.hasOwn(answer, only.id)) {
        value = answer[only.id]!;
        if (value === null) invalid("LangGraph cannot resume an interrupt with null");
      }
      entries[only.key] = value;
    }
    else {
      const answers = command.resume;
      if (!object(answers) || Object.keys(answers).length === 0) invalid("With several interrupts pending, command.resume maps their interrupt ids to answers");
      if (Object.keys(answers).length > COMMAND_RESUME_MAP_MAX) {
        throw new StudioProtocolError("invalid_run", `command.resume can answer at most ${COMMAND_RESUME_MAP_MAX} interrupts`, 400, { field: "command.resume" });
      }
      for (const [id, answer] of Object.entries(answers)) {
        const pause = pauses.find((item) => item.id === id);
        if (pause === undefined) invalid(`Interrupt ${id} is not pending at this checkpoint`);
        if (answer === null) invalid("LangGraph cannot resume an interrupt with null");
        entries[pause.key] = answer;
      }
    }
  }
  const { resume: _resume, ...rest } = command;
  // The adapter refuses a target that is not a compiled node by failing the run; when the entry describes its graph
  // (every compiled node, reachable from the start), refuse one here so the run keeps waiting. A graph with no
  // description (one with goto-only nodes, say) leaves the check to the adapter. Its compiled nodes are `__start__`
  // and the graph's own nodes, never `__end__` (adapters/langgraph.py _resume_command checks `agent.nodes`, which
  // _topology describes as `__start__` then the builder's nodes): exactly what it accepts, and no more.
  // A goto target may also be a native Send {node, input}: _wire_command_fields takes only a declared node there, never
  // `__start__` (nor `__end__`).
  const described = rest.goto === undefined ? undefined : bridgeBreakpointNodes(record.workflow);
  const nodes = described === undefined ? undefined : new Set([START, ...described]);
  if (nodes !== undefined) {
    for (const target of Array.isArray(rest.goto) ? rest.goto : [rest.goto!]) {
      const node = typeof target === "string" ? target : target.node;
      if (!nodes.has(node) || typeof target !== "string" && node === START) {
        const why = nodes.has(node) ? "which a Send cannot target" : "which is not a node of this graph";
        throw new StudioProtocolError("invalid_run", `command.goto names ${node}, ${why}`, 409, { field: "command.goto", nodeId: node });
      }
    }
  }
  if (Object.keys(rest).length > 0) entries[langGraphCommandKey(checkpoint.id)] = rest as unknown as JsonObject;
  // Note (row 14 lens P2-2): these answers go straight into workflowResumes, not through decision.ts/decisions.ts; a later
  // "every bridged answer carries expect" rule must cover this path too.
  return entries;
}

/**
 * The LangGraph interrupt keys these resumes answer at the run's waiting checkpoint (empty when they answer none), plus
 * the checkpoint's command key when a resumeRun command carried an update/goto, and the input with them recorded
 * (STUDIO_LANGGRAPH_ANSWERS) so a Continue that recovers this resume sends them again.
 */
export function studioLangGraphAnswers(
  record: WorkflowRunRecord, requests: readonly StudioResumeRequest[], input: AgentWorkflowRunInput
): { readonly answers: readonly string[]; readonly input: AgentWorkflowRunInput } {
  const checkpoint = record.run.checkpoints.at(-1);
  const pending = langGraphInterruptKeys(record.workflow, record.run.steps, checkpoint);
  const answered = new Set(requests.flatMap((request) => {
    // A command's answers and update/goto are the entries it adds (validated by studioResumeInput before this runs).
    if (request.command !== undefined) return checkpoint === undefined ? [] : Object.keys(langGraphCommandResumes(record, checkpoint, request.command));
    const bag = request.metadata === undefined || !Object.hasOwn(request.metadata, "workflowResumes") ? undefined : request.metadata.workflowResumes;
    return object(bag) ? Object.keys(bag) : [];
  }));
  const commandKey = checkpoint === undefined ? undefined : langGraphCommandKey(checkpoint.id);
  const answers = [...pending.filter((key) => answered.has(key)), ...(commandKey !== undefined && answered.has(commandKey) ? [commandKey] : [])];
  const { [STUDIO_LANGGRAPH_ANSWERS]: _previous, ...metadata } = input.metadata ?? {};
  if (answers.length === 0 || checkpoint === undefined) {
    return { answers: [], input: input.metadata === undefined || _previous === undefined ? input : { ...input, metadata } };
  }
  return { answers, input: { ...input, metadata: { ...metadata, [STUDIO_LANGGRAPH_ANSWERS]: { checkpointId: checkpoint.id, keys: answers } } } };
}

/**
 * An approval value's edit and respond fields (decision.ts builds them): `arguments`, an object, only with
 * `approved: true` and without `calls`; `response`, a non-blank string, only with `approved: false` (it stands in for a
 * reason). Undefined when the value fits, or has neither.
 */
function reviewedApprovalProblem(value: JsonValue): string | undefined {
  if (!object(value)) return undefined;
  if (Object.hasOwn(value, "arguments") && (!object(value.arguments) || value.approved !== true || Object.hasOwn(value, "calls"))) {
    return "Approval arguments must be an object, sent with approved true and without calls";
  }
  if (Object.hasOwn(value, "response") && (typeof value.response !== "string" || value.response.trim() === "" || value.approved !== false)) {
    return "Approval response must be a non-blank string, sent with approved false";
  }
  return undefined;
}

import { approvalRules } from "./interrupts/approval-rules.js";
import { approvalIdSharedByCopies, checkApprovalKey, uniqueApprovalForKey } from "./interrupts/decision.js";
import { STUDIO_BOUND_APPROVALS, withBoundApproval } from "./interrupts/bound-approvals.js";
import { ownCopy } from "./own-fields.js";
