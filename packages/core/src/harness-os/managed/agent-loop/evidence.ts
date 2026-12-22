/**
 * Tool result → governed managed evidence.
 *
 * Every runtime tool call that produced a result becomes a durable {@link TaskStepResult}: the command
 * (tool name + args), its pass/fail status, a content-addressed artifact when the tool wrote a
 * workspace file, an INDEPENDENT reality receipt for that write (verifier ≠ producer — a read-only
 * existence check, never a re-run of the side effect), a scoped memory observation, a bounded redacted
 * capture of what the tool RETURNED (`tool-output.ts`), and the turn's REAL assistant narration on the
 * first step. This is the exact evidence contract the command-plan executor
 * produces (`executor.ts`), now driven by real model tool calls instead of frozen plan steps. Each
 * `commitStep` is the durable per-step commit the host records under its writer lock.
 */

import {
  DELEGATE_SOCIETY_TOOL_NAME,
  DELEGATE_SOCIETY_TRACE_RESULT_KIND,
  OMEGA_DELEGATE_SOCIETY_FAN_OUT_ADMISSION_PROTOCOL,
  OMEGA_DELEGATE_SOCIETY_PROTOCOL
} from "../../../delegate-society-tool.js";
import type { ArtifactFS } from "../../../harness-os-artifact-fs.js";
import { createArtifactRef, type ArtifactRef } from "../../../harness-os-contracts.js";
import { OMEGA_SOCIETY_TREE_EVENT_PROTOCOL } from "../../../society-tree.js";
import type { JsonObject, JsonValue, ToolCall, ToolResult } from "../../../types.js";
import { approvalActionHash } from "../approval-action.js";
import { appendExecutionMemory } from "../execution-memory.js";
import type {
  ManagedTaskExecutionContext,
  TaskSpend,
  TaskStepResult
} from "../types.js";
import { managedToolCommand } from "./activity.js";
import { collectedRelativePath, verifyAndPromoteWorkspaceArtifact } from "./artifact-receipt.js";
import { captureToolOutput, type ToolOutputCaptureBudget } from "./tool-output.js";
import { sniffMediaType } from "./workspace-artifacts/media-type.js";

const ZERO_SPEND: TaskSpend = { costUsd: 0, tokens: 0 };

/**
 * A society may emit many member-progress events, but managed evidence must remain bounded before it
 * reaches the general ArtifactFS limit. Eight MiB retains substantial real runs while refusing an
 * accidental/untrusted unbounded tool envelope; oversized traces are failed, never truncated.
 */
export const SOCIETY_TRACE_MAX_BYTES = 8 * 1024 * 1024;

/** The fixed artifact metadata is independently bounded even when an injected run id is hostile. */
const SOCIETY_TRACE_METADATA_MAX_BYTES = 1024;
const SOCIETY_RUN_ID_MAX_BYTES = 256;
const SOCIETY_NODE_ID_MAX_BYTES = 512;

const SOCIETY_TREE_EVENT_KINDS = new Set([
  "agent.commitment.updated",
  "agent.context_lease.created",
  "agent.message.sent",
  "agent.negotiation.updated",
  "agent.society.contracted",
  "agent.society.decision",
  "agent.society.deliberation",
  "agent.society.expanded",
  "agent.society.formed",
  "agent.task.completed",
  "agent.task.delegated",
  "agent.task.progress"
]);

const SOCIETY_EVENT_KEYS = new Set([
  "protocol",
  "runId",
  "sequence",
  "timestamp",
  "kind",
  "nodeId",
  "metadata"
]);

const SOCIETY_RESULT_META_KEYS = new Set([
  "protocol",
  "kind",
  "runId",
  "eventCount",
  "totalNodes",
  "maxDepthReached",
  "subSocietyCount"
]);

/** Narration to stamp on the FIRST committed step of a turn (the assistant text that issued the calls). */
export interface TurnNarration {
  readonly assistantText?: string;
  readonly reasoning?: string;
}

export interface CommitTurnEvidenceParams {
  readonly ctx: ManagedTaskExecutionContext;
  /** This turn's tool calls, in input order (from the turn's assistant message). */
  readonly turnCalls: readonly ToolCall[];
  /** The authoritative ToolResults for this turn, keyed by call id (from the runtime `onToolResult`). */
  readonly resultsByCallId: ReadonlyMap<string, ToolResult>;
  /** The turn's real assistant narration, stamped on the first committed step. */
  readonly narration: TurnNarration;
  /** Measured spend for this turn, attributed to the turn's FIRST committed step. */
  readonly turnSpend: TaskSpend;
  /** The index the next committed step takes (continues across drives/resume). */
  readonly nextIndex: number;
  /** Whether a tool WRITES workspace files (non-readOnly) → the file it names is recorded as an artifact. */
  readonly isWriter: (toolName: string) => boolean;
  /** Stable evidence ids already committed by this or a prior drive. Mutated only after durable commit. */
  readonly committedEvidenceIds?: Set<string>;
  /**
   * The drive's remaining allowance for capturing what tools RETURNED (see `tool-output.ts`). Shared across
   * every call in the drive so the total stays bounded; omitted ⇒ only the per-step cap applies.
   */
  readonly outputBudget?: ToolOutputCaptureBudget;
}

export interface CommitTurnEvidenceResult {
  readonly committed: TaskStepResult[];
  readonly nextIndex: number;
}

/**
 * Build + durably commit one {@link TaskStepResult} per (call, result) pair for a model turn. Returns
 * the committed steps and the advanced step index. Calls without a paired result (e.g. a call that
 * suspended for approval before executing) are skipped — they re-run on resume.
 */
export async function commitTurnEvidence(params: CommitTurnEvidenceParams): Promise<CommitTurnEvidenceResult> {
  const { ctx, turnCalls, resultsByCallId, narration, turnSpend, isWriter } = params;
  const committed: TaskStepResult[] = [];
  let index = params.nextIndex;
  let firstOfTurn = true;

  for (const call of turnCalls) {
    const result = resultsByCallId.get(call.id);
    if (result === undefined) {
      continue; // no result recorded (suspended/never-executed) — nothing durable to commit.
    }
    const didNotRun = toolDidNotRun(result);
    const evidenceId = durableToolEvidenceId(result);
    const suppliedDedupeKey = evidenceId === undefined ? durableSuppliedDedupeKey(result) : undefined;
    const dedupeKey = evidenceId ?? suppliedDedupeKey;
    if (dedupeKey !== undefined && params.committedEvidenceIds?.has(dedupeKey) === true) {
      continue;
    }
    const stepIndex = index;
    index += 1;

    const memoryEventIds: string[] = [];
    let artifactRefs: readonly ArtifactRef[] = [];
    let receiptId: string | undefined;
    let receiptStatus: TaskStepResult["receiptStatus"];
    const executionOutcome = managedStepExecutionOutcome(result);
    let failureReason: string | undefined = executionOutcome.failureReason;

    // Harvest + independently verify a workspace artifact when a WRITER tool named the file it wrote
    // (`path`, or the destination `to` of a move/copy) and succeeded. The shared receipt path is the one the
    // end-of-turn workspace harvest uses too (`artifact-receipt.ts`).
    const writtenPath = !didNotRun && result.ok && isWriter(call.name) ? writtenPathArg(call.name, call.arguments) : undefined;
    if (writtenPath !== undefined && ctx.artifacts !== undefined) {
      artifactRefs = await withSniffedMediaTypes(
        ctx.artifacts,
        await ctx.sandbox.collectArtifacts(ctx.workspace, [writtenPath], ctx.artifacts)
      );
      const collected = artifactRefs[0];
      if (collected !== undefined) {
        const receipt = await verifyAndPromoteWorkspaceArtifact({
          ctx,
          stepIndex,
          producer: call.name,
          relativePath: collectedRelativePath(collected, writtenPath),
          ref: collected
        });
        receiptId = receipt.receiptId;
        receiptStatus = receipt.receiptStatus;
        if (receipt.failureReason !== undefined) failureReason = receipt.failureReason;
      }
    }

    // A successful delegate payload carries the authoritative, replayable society event stream. Persist the
    // original result object (not a reconstructed projection), then trust its ref only after ArtifactFS
    // integrity verification. A fail-soft `{ ok:false }`, malformed claim, oversize trace, write failure, or
    // failed integrity check makes the governed step fail closed.
    if (!didNotRun && call.name === DELEGATE_SOCIETY_TOOL_NAME && result.ok) {
      if (!isSafeSocietyNoOp(result)) {
        const trace = societyTraceFrom(result);
        if (!trace.ok) {
          failureReason = trace.failureReason;
        } else if (ctx.artifacts === undefined) {
          failureReason = "society trace artifact store is unavailable";
        } else {
          const stored = await storeSocietyTrace(ctx.artifacts, trace);
          if (!stored.ok) {
            failureReason = stored.failureReason;
          } else {
            artifactRefs = [...artifactRefs, stored.ref];
          }
        }
      }
    }

    const status: TaskStepResult["status"] = failureReason === undefined ? "passed" : "failed";
    memoryEventIds.push(...appendExecutionMemory(ctx, {
      kind: status === "passed" ? "observe" : "claim",
      text: `tool ${call.name} (step ${stepIndex}): ${status}${failureReason !== undefined ? ` (${failureReason})` : ""}`,
      data: { taskId: ctx.task.id, stepIndex, tool: call.name, status },
      tags: ["managed-agent", "agent-loop", "tool-step", status]
    }));

    const capture = captureToolOutput(call.name, result, params.outputBudget);
    const outputTail = capture.tail;
    const baseResultMeta = resultMetaFrom(result);
    const resultMeta: JsonObject | undefined =
      suppliedDedupeKey !== undefined
        ? { ...(baseResultMeta ?? {}), suppliedDedupeKey }
        : baseResultMeta;
    const spend = firstOfTurn ? turnSpend : ZERO_SPEND;
    const command = managedToolCommand(call.name, call.arguments);
    const stepResult: TaskStepResult = {
      index: stepIndex,
      ...(evidenceId !== undefined ? { evidenceId } : {}),
      actionHash: approvalActionHash(
        { command: call.name, args: [command[1]] },
        { kind: "tool_call", toolName: call.name, arguments: call.arguments }
      ),
      command,
      status,
      exitCode: executionOutcome.exitCode,
      // Only results that physically executed in a sandbox charge sandbox duration or output bytes.
      durationMs: didNotRun ? 0 : durationFromResult(result),
      // Only REAL sandbox output charges the host's storage budget — a synthesized tool-result capture
      // reports 0, because no exec ran and the sandbox meter charged nothing for it.
      outputBytes: didNotRun ? 0 : capture.execOutputBytes,
      ...(receiptId !== undefined ? { receiptId } : {}),
      ...(receiptStatus !== undefined ? { receiptStatus } : {}),
      artifactRefs,
      memoryEventIds,
      spend,
      ...(outputTail !== undefined ? { outputTail } : {}),
      ...(resultMeta !== undefined ? { resultMeta } : {}),
      ...(failureReason !== undefined ? { failureReason } : {}),
      ...(firstOfTurn && narration.assistantText !== undefined && narration.assistantText.length > 0
        ? { assistantText: narration.assistantText }
        : {}),
      ...(firstOfTurn && narration.reasoning !== undefined && narration.reasoning.length > 0
        ? { reasoning: narration.reasoning }
        : {})
    };
    await ctx.commitStep(stepResult);
    if (dedupeKey !== undefined) params.committedEvidenceIds?.add(dedupeKey);
    committed.push(stepResult);
    firstOfTurn = false;
  }

  return { committed, nextIndex: index };
}

/** True when a tool result came from middleware, a wrapper, a reviewer response, or repeat suppression without executing the tool. */
export function toolDidNotRun(result: ToolResult): boolean {
  const meta = result.metadata as JsonObject | undefined;
  if (meta === undefined) return false;
  return (
    meta["toolExecuted"] === false ||
    meta["suppliedByMiddleware"] === true ||
    meta["wrapAnswered"] === true ||
    meta["reviewerResponded"] === true ||
    meta["repeatSuppressed"] === true
  );
}

/** Separate de-duplication key for journaled steps whose tool did not run, kept out of `evidenceId`. */
export function durableSuppliedDedupeKey(result: ToolResult): string | undefined {
  if (!toolDidNotRun(result) || result.metadata === undefined) return undefined;
  const key = result.metadata["idempotencyKey"];
  if (typeof key !== "string" || !/^dtsk-[a-f0-9]{24}$/.test(key)) return undefined;
  return `supplied:${key}`;
}

/** Accept only the complete metadata tuple stamped by OmegaRuntime after a journaled success/replay. */
export function durableToolEvidenceId(result: ToolResult): string | undefined {
  if (!result.ok || result.metadata === undefined || toolDidNotRun(result)) return undefined;
  const key = result.metadata["idempotencyKey"];
  const stepId = result.metadata["journalStepId"];
  const fingerprint = result.metadata["toolFingerprint"];
  const occurrence = result.metadata["journalOccurrence"];
  if (
    typeof key !== "string" || !/^dtsk-[a-f0-9]{24}$/.test(key) ||
    typeof stepId !== "string" || !/^tool-[a-f0-9]{64}-[1-9][0-9]*$/.test(stepId) ||
    typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint) ||
    typeof occurrence !== "number" || !Number.isSafeInteger(occurrence) || occurrence < 1
  ) {
    return undefined;
  }
  return key;
}

interface ValidatedSocietyTrace {
  readonly ok: true;
  readonly serialized: string;
  readonly byteLength: number;
  readonly runId: string;
  readonly eventCount: number;
  readonly totalNodes: number;
  readonly maxDepthReached: number;
  readonly subSocietyCount: number;
}

type SocietyTraceValidation =
  | ValidatedSocietyTrace
  | { readonly ok: false; readonly failureReason: string };

type StoredSocietyTrace =
  | { readonly ok: true; readonly ref: ArtifactRef }
  | { readonly ok: false; readonly failureReason: string };

function isSafeSocietyNoOp(result: ToolResult): boolean {
  const content = plainObject(result.content);
  const admission = plainObject(content?.["admission"]);
  return content?.["ok"] === true &&
    content["executionSucceeded"] === false &&
    content["control"] === "return_to_root" &&
    admission?.["protocol"] === OMEGA_DELEGATE_SOCIETY_FAN_OUT_ADMISSION_PROTOCOL &&
    admission["decision"] === "single" &&
    admission["admittedChildCount"] === 0 &&
    admission["concurrency"] === 0;
}

/** Validate the exact delegate payload before any trace bytes or identity claims become durable evidence. */
function societyTraceFrom(result: ToolResult): SocietyTraceValidation {
  const content = plainObject(result.content);
  if (content === undefined || content["ok"] !== true || content["executionSucceeded"] !== true) {
    return { ok: false, failureReason: "delegate_to_society did not report a successful execution" };
  }

  const runId = content["runId"];
  if (!boundedIdentifier(runId, SOCIETY_RUN_ID_MAX_BYTES)) {
    return malformedSocietyTrace("runId is missing or unbounded");
  }

  const totalNodes = content["totalNodes"];
  const maxDepthReached = content["maxDepthReached"];
  const subSocietyCount = content["subSocietyCount"];
  if (!positiveSafeInteger(totalNodes)) {
    return malformedSocietyTrace("totalNodes must be a positive safe integer");
  }
  if (!nonNegativeSafeInteger(maxDepthReached) || maxDepthReached >= totalNodes) {
    return malformedSocietyTrace("maxDepthReached is inconsistent with totalNodes");
  }
  if (!nonNegativeSafeInteger(subSocietyCount)) {
    return malformedSocietyTrace("subSocietyCount must be a non-negative safe integer");
  }
  const mergedArtifact = content["mergedArtifact"];
  if (typeof mergedArtifact !== "string" || mergedArtifact.trim().length === 0) {
    return malformedSocietyTrace("successful result has no mergedArtifact");
  }

  const events = content["events"];
  if (!Array.isArray(events) || events.length === 0) {
    return malformedSocietyTrace("events must be a non-empty array");
  }
  for (let index = 0; index < events.length; index += 1) {
    const event = plainObject(events[index]);
    if (event === undefined || !hasOnlyKeys(event, SOCIETY_EVENT_KEYS)) {
      return malformedSocietyTrace(`event ${index} is not a canonical event object`);
    }
    if (event["protocol"] !== OMEGA_SOCIETY_TREE_EVENT_PROTOCOL) {
      return malformedSocietyTrace(`event ${index} has the wrong protocol`);
    }
    if (event["runId"] !== runId || event["sequence"] !== index) {
      return malformedSocietyTrace(`event ${index} has inconsistent run identity or sequence`);
    }
    if (!canonicalIsoTimestamp(event["timestamp"])) {
      return malformedSocietyTrace(`event ${index} has an invalid timestamp`);
    }
    if (typeof event["kind"] !== "string" || !SOCIETY_TREE_EVENT_KINDS.has(event["kind"])) {
      return malformedSocietyTrace(`event ${index} has an invalid kind`);
    }
    if (!boundedIdentifier(event["nodeId"], SOCIETY_NODE_ID_MAX_BYTES)) {
      return malformedSocietyTrace(`event ${index} has a missing or unbounded nodeId`);
    }
    if (event["metadata"] !== undefined && plainObject(event["metadata"]) === undefined) {
      return malformedSocietyTrace(`event ${index} metadata is not an object`);
    }
  }

  const meta = plainObject(content["resultMeta"]);
  if (meta === undefined || !hasOnlyKeys(meta, SOCIETY_RESULT_META_KEYS)) {
    return malformedSocietyTrace("resultMeta is missing or malformed");
  }
  if (
    meta["protocol"] !== OMEGA_DELEGATE_SOCIETY_PROTOCOL ||
    meta["kind"] !== DELEGATE_SOCIETY_TRACE_RESULT_KIND ||
    meta["runId"] !== runId ||
    meta["eventCount"] !== events.length ||
    meta["totalNodes"] !== totalNodes ||
    meta["maxDepthReached"] !== maxDepthReached ||
    meta["subSocietyCount"] !== subSocietyCount
  ) {
    return malformedSocietyTrace("resultMeta does not match the authoritative trace");
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(result.content);
  } catch {
    return malformedSocietyTrace("result is not JSON serializable");
  }
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength > SOCIETY_TRACE_MAX_BYTES) {
    return {
      ok: false,
      failureReason: `society trace exceeds the ${SOCIETY_TRACE_MAX_BYTES}-byte evidence cap`
    };
  }

  return {
    ok: true,
    serialized,
    byteLength,
    runId,
    eventCount: events.length,
    totalNodes,
    maxDepthReached,
    subSocietyCount
  };
}

/** Store the already-validated authoritative JSON and attach its ref only after an integrity pass. */
async function storeSocietyTrace(artifacts: ArtifactFS, trace: ValidatedSocietyTrace): Promise<StoredSocietyTrace> {
  const metadata: JsonObject = {
    protocol: OMEGA_DELEGATE_SOCIETY_PROTOCOL,
    kind: DELEGATE_SOCIETY_TRACE_RESULT_KIND,
    runId: trace.runId,
    eventCount: trace.eventCount,
    totalNodes: trace.totalNodes,
    maxDepthReached: trace.maxDepthReached,
    subSocietyCount: trace.subSocietyCount
  };
  const label = `society-trace:${trace.runId}`;
  if (Buffer.byteLength(JSON.stringify({ ...metadata, label }), "utf8") > SOCIETY_TRACE_METADATA_MAX_BYTES) {
    return { ok: false, failureReason: "society trace artifact metadata exceeds its evidence cap" };
  }

  let ref: ArtifactRef;
  try {
    ref = await artifacts.put(trace.serialized, {
      kind: "trace",
      mediaType: "application/json",
      label,
      metadata
    });
  } catch {
    return { ok: false, failureReason: "society trace artifact write failed" };
  }

  try {
    const integrity = await artifacts.verify(ref);
    if (integrity.status !== "verified") {
      return {
        ok: false,
        failureReason: `society trace artifact integrity check failed (${integrity.status})`
      };
    }
    if (integrity.sizeBytes !== undefined && integrity.sizeBytes !== trace.byteLength) {
      return { ok: false, failureReason: "society trace artifact integrity check failed (size mismatch)" };
    }
  } catch {
    return { ok: false, failureReason: "society trace artifact integrity verification failed" };
  }
  return { ok: true, ref };
}

function malformedSocietyTrace(detail: string): SocietyTraceValidation {
  return { ok: false, failureReason: `malformed delegate_to_society trace: ${detail}` };
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? value as Record<string, unknown>
    : undefined;
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function boundedIdentifier(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    Buffer.byteLength(value, "utf8") <= maxBytes;
}

function positiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function canonicalIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) && new Date(epoch).toISOString() === value;
}

/** Tools whose written file is their DESTINATION (`to`), not a `path`: the byte-preserving move and copy. */
const DESTINATION_WRITER_TOOLS: ReadonlySet<string> = new Set(["file_move", "file_copy", "move_file", "copy_file"]);

/**
 * The workspace-relative file a writer tool call wrote: `to` for a move/copy, else `path`, when it is a
 * non-empty string. A move used to record nothing (it has no `path`), so a chart an agent renamed into
 * place never became an artifact.
 */
export function writtenPathArg(toolName: string, args: JsonObject): string | undefined {
  const value = DESTINATION_WRITER_TOOLS.has(toolName) ? args["to"] : args["path"];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * Stamp each collected ref with the media type its BYTES prove (`workspace-artifacts/media-type.ts`), so a
 * PNG a writer tool produced is `image/png` whatever it is called. A ref the store cannot read back keeps
 * its original shape: the type is a description, never a reason to drop the artifact.
 */
async function withSniffedMediaTypes(artifacts: ArtifactFS, refs: readonly ArtifactRef[]): Promise<readonly ArtifactRef[]> {
  const typed: ArtifactRef[] = [];
  for (const ref of refs) {
    if (ref.contentType !== undefined) {
      typed.push(ref);
      continue;
    }
    try {
      const bytes = await artifacts.get(ref);
      const label = collectedRelativePath(ref, ref.id);
      typed.push(createArtifactRef({ ...ref, contentType: sniffMediaType(bytes, label).mediaType }));
    } catch {
      typed.push(ref);
    }
  }
  return typed;
}

/**
 * Cap on a step's machine-readable result descriptor (serialized bytes). A tool that emits a larger envelope
 * has its `resultMeta` DROPPED, not truncated (a half-JSON blob is worse than none) — keeps the durable log
 * bounded (Article XI) while the tool result itself is unaffected.
 */
const RESULT_META_CAP_BYTES = 4096;

/**
 * The reserved, machine-readable `resultMeta` descriptor a successful tool result may carry in its content —
 * a small plain object the tool wants surfaced on its durable step (e.g. `create_deliverable`'s
 * `{ id, kind, title }`). Copied VERBATIM (Article VIII — never fabricated); returns `undefined` when the
 * result failed, carried no object content, had no `resultMeta` object, or the envelope is over the size cap
 * (dropped, not truncated). The server projection stamps it onto the completed step's `detail` so a client
 * correlates the produced artifact by EXACT id instead of by recency.
 */
function resultMetaFrom(result: ToolResult): JsonObject | undefined {
  if (!result.ok) {
    return undefined;
  }
  const content = result.content;
  if (content === null || typeof content !== "object" || Array.isArray(content)) {
    return undefined;
  }
  const meta = (content as Record<string, JsonValue>)["resultMeta"];
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(meta);
  } catch {
    return undefined;
  }
  if (Buffer.byteLength(serialized, "utf8") > RESULT_META_CAP_BYTES) {
    return undefined;
  }
  return meta as JsonObject;
}

/** Best-effort per-call wall time from a tool result's metadata; 0 when the tool did not report it. */
function durationFromResult(result: ToolResult): number {
  const value = (result.metadata as JsonObject | undefined)?.["durationMs"];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * Preserve the semantic outcome of exec-shaped tool content. `ToolResult.ok` means the tool body returned
 * without throwing; it does not mean the command it launched exited successfully. Treating a returned
 * `{ exitCode: 127 }` as a passed managed step both corrupts evidence and teaches the next model turn that
 * a failed prerequisite succeeded.
 */
function managedStepExecutionOutcome(result: ToolResult): { exitCode: number; failureReason?: string } {
  if (!result.ok) {
    return { exitCode: 1, failureReason: result.error ?? "tool returned an error result" };
  }
  const content = plainObject(result.content);
  const value = content?.["exitCode"];
  const execShaped = Number.isSafeInteger(value) && (value as number) >= 0 && (
    typeof content?.["stdout"] === "string" ||
    typeof content?.["stderr"] === "string" ||
    typeof content?.["timedOut"] === "boolean"
  );
  if (!execShaped) {
    return { exitCode: 0 };
  }
  const exitCode = value as number;
  if (content?.["timedOut"] === true) {
    return { exitCode, failureReason: `tool command timed out (exit ${exitCode})` };
  }
  if (exitCode !== 0) {
    return { exitCode, failureReason: `tool command exited with code ${exitCode}` };
  }
  return { exitCode };
}
