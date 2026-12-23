/**
 * APPROVE WITH EDITS. An `approveTool` handler can approve a call with other arguments
 * (`ToolApprovalDecision.arguments`), the way a reviewer fixes a call before it runs. This module holds
 * the rules the runtime applies to such a decision, so the tool loop only wires them in:
 *
 * - an edit counts only on an approval, and only when it differs from the model's arguments;
 * - an edit is checked against the tool's input schema, always, because it never went through the
 *   model's validation path (a run with `validateToolInput: false` still checks it), and an edit that
 *   fails turns the approval into a refusal;
 * - the trace names an edit by its changed keys, never its values, like every other trace event; the
 *   values go to the content side table (`trace-detail.ts`) for a consumer that asked for content;
 * - the model is told what ran, so its answer describes the edited call, not the one it asked for.
 *
 * Internal: not exported from the package index.
 */

import { Buffer } from "node:buffer";
import { sha256Hex, stableJson } from "./audit-chain-digest.js";
import { formatSchemaErrors, validateAgainstSchema } from "./tool-contract.js";
import { withTraceEventDetail, type TraceEventDetail } from "./trace-detail.js";
import type {
  JsonObject,
  JsonValue,
  ToolApprovalDecision,
  ToolDefinition,
  ToolResult,
  TraceEvent
} from "./types.js";

/** A decision identity covers the exact checkpoint occurrence and the original review input. */
export function approvalBindingKey(binding: {
  runId: string; attempt: string | number; gateId: string; stepIndex?: number; itemIndex?: number; args: unknown;
}): string {
  return `approval:v1:${sha256Hex(stableJson([
    binding.runId, binding.attempt, binding.gateId, binding.stepIndex ?? null, binding.itemIndex ?? null,
    sha256Hex(stableJson(binding.args))
  ]))}`;
}

/** A handler's decision as the runtime keeps it, with what the trace records about an edit. */
export interface SettledApprovalDecision {
  /** The decision's fields, plus a valid edit, reviewer response or reviewer result; a refusal when validation fails. */
  readonly resolved: ToolApprovalDecision;
  /** Event data for `tool.approval.resolved`: the edit's changed keys. Empty when nothing was edited. */
  readonly editTrace: JsonObject;
  /** The model's and the approver's arguments, for the content side table. Absent when nothing was edited. */
  readonly editDetail?: TraceEventDetail;
}

/**
 * Keeps `approved`, `reason`, `reviewerId` and `metadata` of a handler's decision, and an approval's
 * `arguments` when they differ from the model's and match the tool's input schema. An edit that fails
 * the schema becomes a refusal whose reason is the schema error, so the call never runs. Each field counts only when the decision, or its class or base object, holds it, never `Object.prototype`. A Proxy decision is read through its property descriptors (a reactive one as its target), and one whose `approved`, or on an approval its `arguments`, only its `get` trap answers is a refusal whose reason names that field.
 */
export function settleApprovalDecision(
  tool: ToolDefinition | undefined,
  original: JsonObject,
  decision: ToolApprovalDecision
): SettledApprovalDecision {
  const hasResponse = holdsField(decision, "response"), hasResult = holdsField(decision, "result");
  const response = ownField(decision, "response");
  const result = ownField(decision, "result");
  const edited = hasResponse || hasResult ? undefined : approvalEditedArguments(original, decision);
  const problem = getTrapOnlyDecisionProblem(decision, tool)
    ?? (hasResponse ? approvalResponseProblem(decision, response) : undefined)
    ?? (hasResult ? approvalResultProblem(tool, decision, result, hasResponse) : undefined)
    ?? (edited !== undefined ? editedArgumentsProblem(tool, edited) : undefined); // lead ruling 192 (iii) first
  const resolved: ToolApprovalDecision = {
    // A refused decision says approved: false; otherwise a truthy approved resolves to true, as before A1.
    approved: problem === undefined ? (ownField(decision, "approved") as boolean) && true : false, // the decision's fields (its own, its class's or its base's), never Object.prototype's, a Proxy through its descriptors
    ...(problem !== undefined ? { reason: problem } : ownField(decision, "reason") !== undefined ? { reason: ownField(decision, "reason")! } : {}),
    ...(ownField(decision, "reviewerId") !== undefined ? { reviewerId: ownField(decision, "reviewerId")! } : {}),
    ...(ownField(decision, "metadata") !== undefined ? { metadata: ownField(decision, "metadata")! } : {}),
    ...(hasResponse && problem === undefined ? { response: response! } : {}),
    ...(hasResult && problem === undefined ? { result: structuredClone(result) as JsonValue } : {}),
    ...(edited !== undefined && problem === undefined ? { arguments: edited } : {})
  };
  if (edited === undefined) return { resolved, editTrace: {} };
  return {
    resolved,
    editTrace: {
      argumentsEdited: true,
      changedArgumentKeys: changedArgumentKeys(original, edited),
      ...(problem !== undefined ? { editRejected: true } : {})
    },
    editDetail: { originalArguments: original, arguments: edited }
  };
}

/** Reviewer text is content, never edit/trace data. Invalid decisions fail closed without echoing it. */
export function approvalResponseProblem(decision: ToolApprovalDecision, response: unknown): string | undefined {
  if (ownField(decision, "approved") !== false) return "A reviewer response requires approved: false.";
  if (holdsField(decision, "arguments")) return "A reviewer response cannot include arguments.";
  if (typeof response !== "string" || response.trim().length === 0) return "A reviewer response must be a non-empty string.";
  if (Buffer.byteLength(response, "utf8") > 16 * 1024) return "A reviewer response exceeds the 16 KiB UTF-8 limit.";
  return undefined;
}

/** Attaches an edit's argument values to its `tool.approval.resolved` event; any other event is returned as is. */
export function withApprovalEditDetail(event: TraceEvent, detail: TraceEventDetail | undefined): TraceEvent {
  return detail === undefined ? event : withTraceEventDetail(event, () => detail);
}

/**
 * The result of a call that ran with an approver's edit, marked as such by key only: this metadata also
 * goes to the `tool.finished` event, which every trace sink sees.
 */
export function approvalEditedResult(
  result: ToolResult,
  original: JsonObject,
  approval: ToolApprovalDecision
): ToolResult {
  const edited = ownField(approval, "arguments") ?? original;
  return {
    ...result,
    metadata: {
      ...(result.metadata ?? {}),
      approval: {
        required: true,
        approved: true,
        argumentsEdited: true,
        changedArgumentKeys: changedArgumentKeys(original, edited),
        ...(ownField(approval, "reviewerId") !== undefined ? { reviewerId: ownField(approval, "reviewerId")! } : {})
      }
    }
  };
}

/**
 * What the model reads for a call that ran with edited arguments: who changed the call, to what, and
 * what the tool returned. Without it the model would describe the call it asked for, not the one that ran.
 */
export function editedCallMessage(
  arguments_: JsonObject,
  result: JsonValue,
  reason: string | undefined
): JsonObject {
  return {
    approval: "edited",
    ...(reason !== undefined ? { reason } : {}),
    arguments: arguments_,
    result
  };
}

/**
 * The arguments an approval runs the call with, when they differ from the model's. `undefined` for a
 * refusal, for a decision without `arguments` (a value only `Object.prototype` holds is none), and for arguments equal to the model's. The returned
 * object is a copy, so a handler that keeps and later mutates its decision cannot change the call.
 */
export function approvalEditedArguments(
  original: JsonObject,
  decision: ToolApprovalDecision
): JsonObject | undefined {
  if (ownField(decision, "approved") !== true || ownField(decision, "arguments") === undefined) return undefined; // never Object.prototype.arguments
  if (!isJsonObject(ownField(decision, "arguments"))) return ownField(decision, "arguments") as JsonObject;
  if (stableJson(ownField(decision, "arguments")) === stableJson(original)) return undefined;
  return JSON.parse(JSON.stringify(ownField(decision, "arguments"))) as JsonObject;
}

/**
 * Why the edited arguments cannot run, or `undefined` when they match the tool's input schema. The
 * message is what the model reads on the refused call.
 */
export function editedArgumentsProblem(tool: ToolDefinition | undefined, edited: JsonObject): string | undefined {
  if (!isJsonObject(edited)) {
    return "The approver's edited arguments are not a JSON object.";
  }
  if (tool === undefined) return undefined;
  const validation = validateAgainstSchema(edited, checkedInputSchema(tool));
  if (validation.valid) return undefined;
  return `The approver's edited arguments do not match the tool's input schema: ${formatSchemaErrors(validation.errors)}.`;
}

/** The keys the edit added, removed or changed, sorted. Keys only, so the list is safe for any trace sink. */
export function changedArgumentKeys(original: JsonObject, edited: JsonObject): string[] {
  const after = isJsonObject(edited) ? edited : {};
  const keys = new Set([...Object.keys(original), ...Object.keys(after)]);
  return [...keys].filter((key) => stableJson(ownField(original, key)) !== stableJson(ownField(after, key))).sort(); // each side's own value
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The checks a call one tool makes to another goes through (nested-tool-call.ts), for the runtime and the MCP tool server.
export { runNestedRuntimeToolCall, withNestedToolCallRunner } from "./nested-tool-call.js";

// Reads that never take a field from Object.prototype (PPOLL-RUNTIME). At the end so that no line above it moves (the docs cite this file by line number).
import { holdsField, ownField } from "./own-fields.js";
import { declaredField, getTrapOnlyProblem } from "./declared-field.js";
/**
 * Lead ruling 192 (iii): why a decision is refused when only a Proxy's `get` trap answers its `approved`, or, on an
 * approval, its `arguments` (declared-field.ts `getTrapOnlyProblem`). The descriptor rule reads such a field as
 * absent, so the decision would be a refusal without saying why, or an approval that runs the model's arguments instead
 * of the approver's edit; the refusal names the tool the decision is for (its own `name`, lead ruling 318, else the one
 * name it is registered under, lead ruling 365 (4): registered-tool-name.ts) and the field, never a value, and asks for
 * a plain object. `undefined` for any other decision.
 */
function getTrapOnlyDecisionProblem(decision: ToolApprovalDecision, tool: ToolDefinition | undefined): string | undefined {
  const outcome = "it is not honoured and the call does not run";
  const named = tool === undefined ? undefined : refusalToolName(tool);
  return getTrapOnlyProblem(decision, "approved", "The approval decision", outcome, named)
    ?? getTrapOnlyProblem(decision, "response", "The approval decision", outcome, named)
    ?? getTrapOnlyProblem(decision, "result", "The approval decision", outcome, named)
    ?? (ownField(decision, "approved") === true || holdsField(decision, "response") || holdsField(decision, "result") ? getTrapOnlyProblem(decision, "arguments", "The approval decision", outcome, named) : undefined);
}
import { checkedInputSchema, refusalToolName } from "./registered-tool-name.js";

/**
 * The journal metadata for a call an approver edited: the arguments as the model read them (already
 * screened), the decision's reason and the changed keys, kept beside the result so a run started again
 * can say the call was edited. `editedResult` is the result `approvalEditedResult` marked.
 */
export function approvalEditJournalMetadata(screenedArguments: JsonObject, reason: string | undefined, editedResult: ToolResult): JsonObject {
  const approval = ownField(editedResult.metadata, "approval") as JsonObject | undefined;
  const keys = ownField(approval, "changedArgumentKeys");
  const reviewerId = ownField(approval, "reviewerId");
  return {
    approvalEdit: {
      arguments: screenedArguments,
      ...(reason !== undefined ? { reason } : {}),
      changedArgumentKeys: Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [],
      ...(typeof reviewerId === "string" ? { reviewerId } : {})
    }
  };
}

/** The edit a journal step recorded, or `undefined` for a step saved without one or with a malformed one. */
export function journaledApprovalEdit(
  metadata: JsonObject | undefined
): { readonly arguments: JsonObject; readonly reason?: string; readonly changedArgumentKeys: string[]; readonly reviewerId?: string } | undefined {
  const edit = ownField(metadata, "approvalEdit");
  if (typeof edit !== "object" || edit === null || Array.isArray(edit)) return undefined;
  const args = ownField(edit as JsonObject, "arguments");
  const keys = ownField(edit as JsonObject, "changedArgumentKeys");
  const reason = ownField(edit as JsonObject, "reason");
  const reviewerId = ownField(edit as JsonObject, "reviewerId");
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
  if (!Array.isArray(keys) || !keys.every((key) => typeof key === "string")) return undefined;
  if (reason !== undefined && typeof reason !== "string") return undefined;
  if (reviewerId !== undefined && typeof reviewerId !== "string") return undefined;
  return {
    arguments: args as JsonObject,
    changedArgumentKeys: keys as string[],
    ...(reason !== undefined ? { reason: reason as string } : {}),
    ...(reviewerId !== undefined ? { reviewerId: reviewerId as string } : {})
  };
}

/** What a replayed edited call adds to its result's metadata and its `tool.replayed` event: keys only, never values. */
export function replayedApprovalEdit(metadata: JsonObject | undefined): { readonly resultMetadata: JsonObject; readonly trace: JsonObject } | undefined {
  const edit = journaledApprovalEdit(metadata);
  if (edit === undefined) return undefined;
  return {
    resultMetadata: {
      approval: {
        required: true,
        approved: true,
        argumentsEdited: true,
        changedArgumentKeys: edit.changedArgumentKeys,
        ...(edit.reviewerId !== undefined ? { reviewerId: edit.reviewerId } : {})
      }
    },
    trace: { argumentsEdited: true, changedArgumentKeys: edit.changedArgumentKeys }
  };
}

/** The tool message of a replayed call: the same `"approval": "edited"` wrapper as the first run when the step was edited. */
export function replayedToolMessage(metadata: JsonObject | undefined, payload: JsonValue): JsonValue {
  const edit = journaledApprovalEdit(metadata);
  return edit === undefined ? payload : editedCallMessage(edit.arguments, payload, edit.reason);
}

/** A reviewer result is content, never edit/trace data. Invalid decisions fail closed without echoing it. */
function approvalResultProblem(tool: ToolDefinition | undefined, decision: ToolApprovalDecision, result: unknown, hasResponse: boolean): string | undefined {
  if (ownField(decision, "approved") !== false) return "A reviewer result requires approved: false.";
  if (holdsField(decision, "arguments")) return "A reviewer result cannot include arguments.";
  if (hasResponse) return "A decision cannot carry both a reviewer response and a result.";
  if (!isPlainJsonValue(result, new WeakSet())) return "A reviewer result must be a JSON value.";
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > 16 * 1024) return "A reviewer result exceeds the 16 KiB UTF-8 limit.";
  const schema = tool === undefined ? undefined : declaredField(declaredField(tool, "annotations") ?? {}, "outputSchema");
  if (typeof schema === "object" && schema !== null && !Array.isArray(schema)) {
    const validation = validateAgainstSchema(result, schema as JsonObject);
    if (!validation.valid) return `A reviewer result does not match the tool's outputSchema: ${formatSchemaErrors(validation.errors)}.`;
  }
  return undefined;
}

/** Whether `value` is null, a boolean, a string, a finite number, an array or a plain object of those, with no cycle. */
function isPlainJsonValue(value: unknown, seen: WeakSet<object>): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.every((item) => isPlainJsonValue(item, seen));
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.values(value).every((item) => isPlainJsonValue(item, seen));
  } finally {
    seen.delete(value);
  }
}

/**
 * A workflow approval step's decision as the runner reads it (workflow.ts `approvalDecision`): an edit's `arguments` and a
 * reviewer's `response` are present only when the decision holds them as own fields.
 */
export interface ParsedWorkflowApproval {
  readonly approved: boolean;
  readonly reason?: string;
  readonly approvedBy?: string;
  readonly metadata?: JsonObject;
  readonly arguments?: JsonValue;
  readonly response?: JsonValue;
}

/** What an approval step does with a decision that edits its input, answers with a response, or meets `allowedDecisions`. */
export interface SettledWorkflowApproval {
  readonly approved: boolean;
  /** Why the step declined: the decision's reason, or the problem that refused it. */
  readonly reason?: string;
  /** The edited input an approval continues with; absent when the input was not edited or the edit was refused. */
  readonly input?: JsonObject;
  /** The reviewer's instruction for a valid respond decision. */
  readonly response?: string;
  /** `metadata.code` `approval_decision_not_allowed` for a decision outside `allowedDecisions`, else the decision's metadata. */
  readonly metadata?: JsonObject;
  /** The edit's changed keys and flags (`argumentsEdited`, `changedArgumentKeys`, `editRejected`); empty without an edit. */
  readonly editTrace: JsonObject;
}

/**
 * Settles an approval step's decision against the step's `inputSchema` and `allowedDecisions` (its `config`):
 * - a `response` makes the decision a reject; it needs `approved: false`, no `arguments`, and non-blank text of at most 16 KiB;
 * - `approved: true` with `arguments` other than the step's input is an edit; the edit needs a JSON object that matches the
 *   step's `inputSchema`, and a step without one refuses every edit;
 * - `arguments` on a decline without a response are ignored, as on a tool approval;
 * - a kind outside `allowedDecisions` is refused with `metadata.code` `approval_decision_not_allowed` (a malformed list allows none).
 * The list applies only to reviewer decisions, not the optional default approval or the expiry's `onExpire` value.
 * A refusal declines with the problem as its reason, plus `editRejected` for a refused edit. Reads own fields only.
 */
export function settleWorkflowApproval(
  node: { readonly id: string; readonly config?: JsonObject },
  input: JsonValue,
  decision: ParsedWorkflowApproval
): SettledWorkflowApproval {
  const config = ownField(node, "config");
  const hasArguments = Object.hasOwn(decision, "arguments") && ownField(decision, "arguments") !== undefined;
  const hasResponse = Object.hasOwn(decision, "response") && ownField(decision, "response") !== undefined;
  const response = ownField(decision, "response");
  const reason = ownField(decision, "reason");
  const metadata = ownField(decision, "metadata");
  let problem: string | undefined;
  let editProblem = false;
  let edited: JsonObject | undefined;
  let editTrace: JsonObject = {};
  if (hasResponse) {
    problem = approvalResponseProblem(
      { approved: decision.approved, ...(hasArguments ? { arguments: ownField(decision, "arguments") as JsonObject } : {}) },
      response
    );
  } else if (decision.approved && hasArguments) {
    const args = ownField(decision, "arguments");
    const original = isJsonObject(input) ? input : {};
    if (!isJsonObject(args)) {
      problem = "The approver's edited arguments are not a JSON object.";
      editProblem = true;
      editTrace = { argumentsEdited: true, changedArgumentKeys: [], editRejected: true };
    } else if (stableJson(args) !== stableJson(input)) {
      edited = JSON.parse(JSON.stringify(args)) as JsonObject;
      const schema = config === undefined ? undefined : ownField(config, "inputSchema");
      if (!isJsonObject(schema)) {
        problem = `Approval step ${node.id} declares no inputSchema, so its input cannot be edited.`;
      } else {
        const validation = validateAgainstSchema(edited, schema);
        if (!validation.valid) problem = `The approver's edited input does not match the approval step's inputSchema: ${formatSchemaErrors(validation.errors)}.`;
      }
      editProblem = problem !== undefined;
      editTrace = { argumentsEdited: true, changedArgumentKeys: changedArgumentKeys(original, edited), ...(editProblem ? { editRejected: true } : {}) };
    }
  }
  if (problem !== undefined) {
    return { approved: false, reason: problem, editTrace: editProblem ? editTrace : {} };
  }
  const kind: "approve" | "edit" | "reject" = !decision.approved ? "reject" : edited !== undefined ? "edit" : "approve";
  const listed = config === undefined ? undefined : ownField(config, "allowedDecisions");
  if (listed !== undefined) {
    // The filter a tool's allowedDecisions applies (runtime.ts): a value that is not a list of known kinds allows nothing.
    const allowed = Array.isArray(listed)
      ? ([...new Set(listed)] as unknown[]).filter((item): item is "approve" | "edit" | "reject" => item === "approve" || item === "edit" || item === "reject")
      : [];
    if (!allowed.includes(kind)) {
      return {
        approved: false,
        reason: `The ${kind} decision is not allowed for approval step ${node.id}; allowed decisions: ${allowed.length === 0 ? "none" : allowed.join(", ")}.`,
        metadata: { code: "approval_decision_not_allowed", decision: kind, allowedDecisions: [...allowed] },
        editTrace: {}
      };
    }
  }
  return {
    approved: decision.approved,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(isJsonObject(metadata) ? { metadata } : {}),
    ...(edited !== undefined ? { input: edited } : {}),
    ...(hasResponse ? { response: response as string } : {}),
    editTrace
  };
}
