/**
 * The orchestration-script journal: key derivation, record shapes and replay loading over core's
 * OmegaDurableTaskJournalStore. The journal is the run's source of truth.
 *
 * - An agent call's step id is `agent/<callHash[0:32]>/<occ>`: callHash covers the agent, prompt, explicit key and
 *   the agent definition's fingerprint; occ counts identical calls issued earlier in the same execution. The label
 *   is not part of it.
 * - Each attempt has its own idempotency keys, so a failed (terminal) record does not block a rerun.
 * - A terminal record carries `metadata.seq`, the order outcomes were journaled in; replay delivers in that order.
 * - Cancelled and stale lanes are journaled as failed with `laneStatus` and are not replayed.
 * - A deferred launch (the launcher started nothing) is journaled as failed with `laneStatus: "deferred"`; it is not
 *   replayed and does not count toward the lane cap.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  FileOmegaDurableTaskJournalStore, InMemoryOmegaDurableTaskJournalStore, isOmegaDurableTaskJournalRecord,
  type JsonObject, type JsonValue, type OmegaDurableTaskJournalRecord, type OmegaDurableTaskJournalRecordInput, type OmegaDurableTaskJournalStore
} from "@omega/core";
import { canonicalJson } from "./forged-tools.js";
import { ownField, regExpExec, regExpTest, setOwn } from "../own-fields.js";
import type { OrchestrationEngineOutcome } from "./orchestration-script-engine.js";
import { ORCHESTRATION_SCRIPT_BOUNDS, type OrchestrationScriptLimits } from "./orchestration-script-limits.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";

export const ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID = "omega-orchestration-script";
export const ORCHESTRATION_SCRIPT_RUN_ID_PATTERN = /^osr-[a-z2-7]{16}$/u;
/** Refusal code and recovery step shared by the approval gate and the run driver. */
export const ORCHESTRATION_RUN_NOT_FOUND = "run_not_found";
export const ORCHESTRATION_RUN_NOT_FOUND_NEXT_STEP =
  "Call run_orchestration_script without runId to start a new run, or use /scripts to list the runs of this workspace.";
const KEY_VERSION = "omega-orchestration-script/v0";
const CALL_VERSION = "omega-orchestration-agent-call/v0";
const ATTEMPT_HEADER_STEP_ID = /^run\/attempt\/(\d+)$/u;

export class OrchestrationJournalError extends Error {
  constructor(readonly code: "journal_identity_conflict" | "journal_binding_mismatch", message: string) {
    super(message);
    this.name = "OrchestrationJournalError";
  }
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** A fingerprint of the parts of an agent definition that shape its answers. */
export function orchestrationAgentFingerprint(descriptor: ChatSubAgentDescriptor, purpose?: "roster"): string {
  return sha256(canonicalJson({
    id: descriptor.id,
    instructions: descriptor.instructions,
    scope: descriptor.scope,
    toolNames: descriptor.toolNames ?? null,
    promptCaching: descriptor.promptCaching ?? null,
    // Newer fields join only when set, so journals written before them still replay.
    ...(descriptor.model !== undefined ? { model: descriptor.model } : {}),
    ...(descriptor.remoteA2a !== undefined ? { remoteA2a: descriptor.remoteA2a } : {}),
    // The roster covers the entire descriptor; keep the existing call keys for journal replay.
    ...(purpose === "roster" ? { name: descriptor.name, source: descriptor.source ?? null, path: descriptor.path ?? null } : {})
  }));
}

export interface OrchestrationRosterBinding {
  readonly fingerprint: string;
  /** Id and definition fingerprint for each dispatchable agent, sorted by id. */
  readonly agents: readonly (readonly [string, string])[];
}

const compareIds = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const rosterDigest = (agents: OrchestrationRosterBinding["agents"]): string => sha256(canonicalJson(agents));

/** Capture the read-only roster offered to a script, without retaining live agent objects. */
export function captureOrchestrationRoster(roster: readonly ChatSubAgentDescriptor[]): OrchestrationRosterBinding {
  const ids = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { id } of roster) {
    if (ids.has(id)) ambiguous.add(id);
    ids.add(id);
  }
  const agents = roster.filter(({ scope }) => scope === "read-only").map((descriptor) => {
    if (ambiguous.has(descriptor.id)) throw new OrchestrationRosterChangedError(`The roster lists agent ${JSON.stringify(descriptor.id)} more than once.`);
    return [descriptor.id, orchestrationAgentFingerprint(descriptor, "roster")] as const;
  }).sort(([a], [b]) => compareIds(a, b));
  return { fingerprint: rosterDigest(agents), agents };
}

export { AGENT_DEFINITION_CHANGED } from "./background-script-lane.js";

export class OrchestrationRosterChangedError extends Error {
  readonly retryable = false;
}

/** Read and check the same roster snapshot that the caller will use for admission. */
export function readApprovedOrchestrationRoster(
  getRoster: () => readonly ChatSubAgentDescriptor[], approved: OrchestrationRosterBinding
): readonly ChatSubAgentDescriptor[] {
  let roster: readonly ChatSubAgentDescriptor[];
  let current: OrchestrationRosterBinding;
  try {
    roster = getRoster();
    current = captureOrchestrationRoster(roster);
  } catch (error) {
    if (error instanceof OrchestrationRosterChangedError) throw error;
    throw new OrchestrationRosterChangedError("The approved agent roster could not be read.");
  }
  if (current.fingerprint === approved.fingerprint) return roster;
  const currentById = new Map(current.agents);
  for (const [id, fingerprint] of approved.agents) {
    const currentFingerprint = currentById.get(id);
    if (currentFingerprint === undefined) throw new OrchestrationRosterChangedError(`Agent ${JSON.stringify(id)} is absent from the dispatchable roster approved for this script.`);
    if (currentFingerprint !== fingerprint) throw new OrchestrationRosterChangedError(`The definition of agent ${JSON.stringify(id)} differs from the one approved for this script.`);
    currentById.delete(id);
  }
  const [added] = currentById.keys();
  if (added !== undefined) throw new OrchestrationRosterChangedError(`Agent ${JSON.stringify(added)} was added to the dispatchable roster after approval.`);
  throw new OrchestrationRosterChangedError("The dispatchable agent roster differs from the one approved for this script.");
}

const SHA256_HEX = /^[a-f0-9]{64}$/u;

function parseOrchestrationRosterBinding(value: unknown): OrchestrationRosterBinding | undefined {
  const fingerprint = ownField(value, "fingerprint");
  const entries = ownField(value, "agents");
  if (typeof fingerprint !== "string" || !Array.isArray(entries)) return undefined;
  const agents: [string, string][] = [];
  for (const pair of entries) {
    if (!Array.isArray(pair) || pair.length !== 2) return undefined;
    const [id, hash] = pair;
    const prev = agents.at(-1);
    if (typeof id !== "string" || typeof hash !== "string" || !regExpTest(SHA256_HEX, hash) || (prev !== undefined && compareIds(prev[0], id) >= 0)) return undefined;
    agents.push([id, hash]);
  }
  return rosterDigest(agents) === fingerprint ? { fingerprint, agents } : undefined;
}

export function orchestrationCallStepId(call: { readonly agent: string; readonly prompt: string; readonly key?: string; readonly occ: number }, agentFingerprint: string): string {
  const callHash = sha256(canonicalJson({ v: CALL_VERSION, agent: call.agent, prompt: call.prompt, key: call.key ?? null, agentFingerprint }));
  return `agent/${callHash.slice(0, 32)}/${call.occ}`;
}

export function orchestrationScriptHash(script: string): string {
  return sha256(script);
}

export function orchestrationArgsHash(args: JsonValue): string {
  return sha256(canonicalJson(args ?? null));
}

/** `<workspaceRoot>/.omega/orchestration-scripts/<runId>/journal.json`. */
export function orchestrationJournalPath(workspaceRoot: string, runId: string): string {
  return path.join(workspaceRoot, ".omega", "orchestration-scripts", runId, "journal.json");
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** `osr-` and 16 base32 characters. */
export function newOrchestrationRunId(): string {
  const bytes = randomBytes(16);
  let id = "osr-";
  for (const byte of bytes) id += BASE32[byte & 31];
  return id;
}

export function orchestrationIdempotencyKey(runId: string, stepId: string, attempt: number): string {
  // Each element is a primitive, so no toJSON can rewrite the key; the text is JSON.stringify of the array.
  return `[${JSON.stringify(KEY_VERSION)},${JSON.stringify(runId)},${JSON.stringify(stepId)},${JSON.stringify(attempt)}]`;
}

/** UTF-8 text cut to at most `maxBytes` bytes, and not inside a character. */
export function truncateUtf8(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  let cut = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  if (cut.endsWith("�")) cut = cut.slice(0, -1);
  while (Buffer.byteLength(cut, "utf8") > maxBytes) cut = cut.slice(0, -1);
  return { text: cut, truncated: true };
}

export interface OrchestrationAgentCallInput {
  readonly agent: string;
  readonly prompt: string;
  readonly key: string | null;
  readonly occ: number;
  readonly agentFingerprint: string;
}

/**
 * A random id for this process, made once when the module loads. Each run header records it, so a resume can tell
 * whether the process that wrote the earlier header has restarted since.
 */
export const ORCHESTRATION_PROCESS_INSTANCE: string = randomBytes(16).toString("hex");

/** Who supplied the attempt's script hash binding: the operator approved the card, or full access supplied it. */
export type OrchestrationRunApprover = "operator" | "auto";

/** The sandbox evidence recorded with an attempt header. Older journals may omit it. */
export interface OrchestrationSandboxReceipt {
  readonly backend: "docker" | "bwrap" | "darwin" | "inline" | null;
  readonly image: string | null;
  /** Null when isolation was not verified. */
  readonly network: "none" | null;
  /** Fixed outcomes only, not a launcher diagnostic. */
  readonly probe: "ok" | "failed" | "unavailable" | "not_run" | "inline";
}

/**
 * The fields that tie a run header to its approval. They are optional so earlier journals still load.
 * A run started without a hash binding writes none of them.
 */
export interface OrchestrationRunHeaderBinding {
  /** Digest and per-agent fingerprints of the dispatchable roster bound at approval. */
  readonly approvedRoster?: OrchestrationRosterBinding;
  /** The sha256 hex digest the attempt was authorized to run; equal to the script hash after the binding check. */
  readonly approvedScriptSha256?: string;
  /** The sha256 hex digest of the approved args text. */
  readonly approvedArgsSha256?: string;
  /** Who supplied the hash binding for this attempt. Absent in earlier journals and attempts without a binding. */
  readonly approver?: OrchestrationRunApprover;
  /** The approver's display when the approval was given on the Console (with `approvedSurface`). */
  readonly approvedBy?: string;
  readonly approvedSurface?: "console";
  /** The chat session that started this attempt. */
  readonly sessionId?: string;
  /** The user or account that started this attempt. */
  readonly principalId?: string;
  /** The ORCHESTRATION_PROCESS_INSTANCE of the process that wrote the header. */
  readonly processInstance?: string;
  /** True when this attempt runs under an approval given for this attempt rather than the original one. */
  readonly freshApproval?: boolean;
}

/**
 * The record that opens an attempt. Its input carries the script hash, args hash, limits, roster ids, the run id and
 * whichever approval binding fields are given. The driver writes it before probing, then attaches the receipt in
 * the result without changing the approval-bound input.
 */
export function orchestrationRunHeaderRecord(input: {
  readonly runId: string;
  readonly attempt: number;
  readonly scriptHash: string;
  readonly argsHash: string;
  readonly limits: OrchestrationScriptLimits;
  readonly rosterIds: readonly string[];
  readonly opening?: boolean;
} & OrchestrationRunHeaderBinding): OmegaDurableTaskJournalRecordInput {
  const stepId = `run/attempt/${input.attempt}`;
  const binding: JsonObject = {};
  if (input.approvedScriptSha256 !== undefined) binding.approvedScriptSha256 = input.approvedScriptSha256;
  if (input.approvedArgsSha256 !== undefined) binding.approvedArgsSha256 = input.approvedArgsSha256;
  if (input.approvedRoster !== undefined) binding.approvedRoster = {
    fingerprint: input.approvedRoster.fingerprint,
    agents: input.approvedRoster.agents.map(([id, hash]) => [id, hash])
  };
  if (input.approver !== undefined) binding.approver = input.approver;
  if (input.approvedBy !== undefined) binding.approvedBy = input.approvedBy;
  if (input.approvedSurface !== undefined) binding.approvedSurface = input.approvedSurface;
  const sessionId = ownField(input, "sessionId");
  if (sessionId !== undefined) setOwn(binding, "sessionId", sessionId);
  if (input.principalId !== undefined) binding.principalId = input.principalId;
  if (input.processInstance !== undefined) binding.processInstance = input.processInstance;
  if (input.freshApproval !== undefined) binding.freshApproval = input.freshApproval;
  return {
    taskId: ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID,
    epochId: input.runId,
    stepId,
    idempotencyKey: orchestrationIdempotencyKey(input.runId, stepId, input.attempt),
    stepKind: "compute",
    status: input.opening === true ? "started" : "succeeded",
    input: {
      engine: "v0",
      scriptHash: input.scriptHash,
      argsHash: input.argsHash,
      limits: {
        maxConcurrency: input.limits.maxConcurrency,
        maxAgents: input.limits.maxAgents,
        maxItems: input.limits.maxItems,
        stepTimeoutMs: input.limits.stepTimeoutMs
      },
      rosterIds: [...input.rosterIds],
      runId: input.runId,
      ...binding
    },
    metadata: { attempt: input.attempt }
  };
}

export function orchestrationAgentStartedRecord(input: {
  readonly runId: string;
  readonly attempt: number;
  readonly stepId: string;
  readonly call: OrchestrationAgentCallInput;
  readonly owner?: OrchestrationProcessIdentity;
}): OmegaDurableTaskJournalRecordInput {
  return {
    taskId: ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID,
    epochId: input.runId,
    stepId: input.stepId,
    idempotencyKey: orchestrationIdempotencyKey(input.runId, input.stepId, input.attempt),
    stepKind: "activity",
    status: "started",
    input: { ...input.call } as unknown as JsonObject,
    metadata: {
      attempt: input.attempt,
      ...(input.owner !== undefined ? { ownerPid: input.owner.pid, ownerStartTime: input.owner.startTime } : {})
    }
  };
}

export type OrchestrationLaneSettlement =
  | { readonly status: "succeeded"; readonly text: string; readonly laneTaskId?: string }
  | { readonly status: "failed" | "cancelled" | "stale"; readonly error: string; readonly laneTaskId?: string };

export function orchestrationAgentTerminalRecord(input: {
  readonly runId: string;
  readonly attempt: number;
  readonly stepId: string;
  readonly call: OrchestrationAgentCallInput;
  readonly seq: number;
  readonly settlement: OrchestrationLaneSettlement;
}): OmegaDurableTaskJournalRecordInput {
  const base = orchestrationAgentStartedRecord(input);
  const laneTaskId = input.settlement.laneTaskId;
  const metadata: JsonObject = { attempt: input.attempt, seq: input.seq, laneStatus: input.settlement.status, ...(laneTaskId !== undefined ? { laneTaskId } : {}) };
  if (input.settlement.status === "succeeded") {
    const capped = truncateUtf8(input.settlement.text, ORCHESTRATION_SCRIPT_BOUNDS.resultTextBytes);
    return { ...base, status: "succeeded", result: { text: capped.text, truncated: capped.truncated, ...(laneTaskId !== undefined ? { laneTaskId } : {}) }, metadata };
  }
  return { ...base, status: "failed", error: input.settlement.error.slice(0, 4000), metadata };
}

export function orchestrationRunFinalRecord(input: {
  readonly runId: string;
  readonly attempt: number;
  readonly status: string;
  readonly value?: JsonValue;
  readonly error?: string;
  readonly reason?: string;
}): OmegaDurableTaskJournalRecordInput {
  const stepId = `run/final/${input.attempt}`;
  return {
    taskId: ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID,
    epochId: input.runId,
    stepId,
    idempotencyKey: orchestrationIdempotencyKey(input.runId, stepId, input.attempt),
    stepKind: "compute",
    status: "succeeded",
    input: { attempt: input.attempt },
    result: {
      status: input.status,
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {})
    },
    metadata: { attempt: input.attempt }
  };
}

/** The outcome the engine gets for a terminal record: the journaled text, not the lane's own. */
export function orchestrationRecordOutcome(record: OmegaDurableTaskJournalRecord): OrchestrationEngineOutcome {
  if (record.status === "succeeded") {
    const result = record.result as { readonly text?: unknown } | undefined;
    return { ok: true, text: typeof result?.text === "string" ? result.text : "" };
  }
  return { ok: false, error: record.error ?? "the agent failed" };
}

export interface OrchestrationDeliverable {
  readonly stepId: string;
  readonly seq: number;
  readonly outcome: OrchestrationEngineOutcome;
}

export interface OrchestrationReplay {
  /** The attempt number this launch uses: one more than the highest journaled. */
  readonly attempt: number;
  /** One more than the highest journaled seq. */
  readonly nextSeq: number;
  /** Journaled outcomes this launch may deliver, by seq. */
  readonly deliverable: readonly OrchestrationDeliverable[];
  readonly previousScriptHash?: string;
  /** Every attempt header of the run, by attempt number. */
  readonly headers: readonly OrchestrationRunHeaderSummary[];
  /** Why a record could not be bound to an attempt header, if any. */
  readonly recordBindingMismatch?: string;
  /**
   * Agent records of every attempt, whatever their status, except a deferred launch (its launcher started nothing):
   * each one is a lane that was started.
   */
  readonly journaledLanes: number;
  /** Steps with lanes in more than one attempt, for which a task without an attempt cannot identify its reservation. */
  readonly repeatedLaneSteps: ReadonlySet<string>;
  /** Steps whose latest lane attempt has no terminal record. */
  readonly unfinishedLanes: ReadonlyMap<string, OrchestrationUnfinishedLane>;
}

interface OrchestrationUnfinishedLane {
  readonly attempt: number;
  readonly call: OrchestrationAgentCallInput;
  /** The driver that started the lane, if it recorded a file-lock holder. */
  readonly owner?: OrchestrationProcessIdentity;
}

/** What one attempt header recorded about the script and the approval it ran under. */
export interface OrchestrationRunHeaderSummary {
  readonly attempt: number;
  readonly scriptHash?: string;
  /** The run id in the header's input; absent in headers written before the field existed. */
  readonly runId?: string;
  readonly approvedScriptSha256?: string;
  readonly approvedArgsSha256?: string;
  readonly approvedRoster?: OrchestrationRosterBinding;
  readonly approver?: OrchestrationRunApprover;
  readonly approvedBy?: string;
  readonly approvedSurface?: "console";
  readonly sessionId?: string;
  readonly principalId?: string;
  readonly processInstance?: string;
  readonly freshApproval?: boolean;
  /** The `limits.maxAgents` the attempt ran under: the lane cap the approval of a bound attempt covers. */
  readonly maxAgents?: number;
  /** True when a field of the header has the wrong type; such a header binds to nothing. */
  readonly malformed: boolean;
}

function headerSummary(attempt: number, input: unknown): OrchestrationRunHeaderSummary {
  const fields = input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  let malformed = fields !== input;
  const text = (name: string): string | undefined => {
    if (!Object.hasOwn(fields, name)) return undefined;
    const value = fields[name];
    if (typeof value === "string") return value;
    malformed = true;
    return undefined;
  };
  const summary: { -readonly [K in keyof OrchestrationRunHeaderSummary]: OrchestrationRunHeaderSummary[K] } = { attempt, malformed: false };
  for (const name of ["scriptHash", "runId", "approvedScriptSha256", "sessionId", "principalId", "processInstance"] as const) {
    const value = text(name);
    if (value !== undefined) summary[name] = value;
  }
  const approvedArgsSha256 = text("approvedArgsSha256");
  if (approvedArgsSha256 !== undefined) {
    if (summary.approvedScriptSha256 !== undefined && regExpTest(SHA256_HEX, approvedArgsSha256)) summary.approvedArgsSha256 = approvedArgsSha256;
    else malformed = true;
  }
  if (Object.hasOwn(fields, "approvedRoster")) {
    const approvedRoster = parseOrchestrationRosterBinding(fields.approvedRoster);
    if (approvedRoster !== undefined && summary.approvedScriptSha256 !== undefined) summary.approvedRoster = approvedRoster;
    else malformed = true;
  }
  const approver = text("approver");
  if (approver === "operator" || approver === "auto") summary.approver = approver;
  else if (approver !== undefined) malformed = true;
  if (Object.hasOwn(fields, "approvedBy")) {
    if (typeof fields.approvedBy === "string" && fields.approvedBy.length <= 200) summary.approvedBy = fields.approvedBy;
    else malformed = true;
  }
  if (Object.hasOwn(fields, "approvedSurface")) {
    if (fields.approvedSurface === "console") summary.approvedSurface = "console";
    else malformed = true;
  }
  if (Object.hasOwn(fields, "freshApproval")) {
    if (typeof fields.freshApproval === "boolean") summary.freshApproval = fields.freshApproval;
    else malformed = true;
  }
  const limits = fields.limits;
  if (limits !== null && typeof limits === "object" && !Array.isArray(limits) && Object.hasOwn(limits, "maxAgents")) {
    const maxAgents = (limits as Record<string, unknown>).maxAgents;
    if (typeof maxAgents === "number" && Number.isSafeInteger(maxAgents) && maxAgents >= 0) summary.maxAgents = maxAgents;
    else malformed = true;
  }
  summary.malformed = malformed;
  return summary;
}

function isCallInput(value: unknown): value is OrchestrationAgentCallInput {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const call = value as Record<string, unknown>;
  return typeof call.agent === "string" && typeof call.prompt === "string" && (call.key === null || typeof call.key === "string")
    && typeof call.occ === "number" && typeof call.agentFingerprint === "string";
}

/**
 * The replay plan of a run. Succeeded records from any attempt are deliverable; failed ones only with
 * `retryFailed: false`, and not for a cancelled, stale or deferred lane. A record whose step id does not match its
 * input, or a header or agent record without an attempt number of 1 or more, fails the load
 * (`journal_identity_conflict`).
 */
export async function loadOrchestrationReplay(
  journal: OmegaDurableTaskJournalStore,
  runId: string,
  options: { readonly retryFailed: boolean }
): Promise<OrchestrationReplay> {
  // A file journal belongs to one run. Inspect its epochs so a journal copied under the wrong run ID cannot read
  // as an empty journal. Other store implementations may hold multiple runs and are queried by epoch.
  const records = await journal.list({
    taskId: ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID,
    ...(journal instanceof FileOmegaDurableTaskJournalStore ? {} : { epochId: runId })
  });
  return replayOrchestrationRecords(records, runId, options);
}

function replayOrchestrationRecords(
  records: readonly OmegaDurableTaskJournalRecord[], runId: string, options: { readonly retryFailed: boolean }
): OrchestrationReplay {
  const foreign = records.find((record) => record.epochId !== runId);
  if (foreign !== undefined) {
    throw new OrchestrationJournalError("journal_binding_mismatch", `the journal has records for run ${JSON.stringify(foreign.epochId)}, not ${runId}`);
  }
  let lastAttempt = 0;
  let maxSeq = -1;
  let previousScriptHash: string | undefined;
  let journaledLanes = 0;
  const headers: OrchestrationRunHeaderSummary[] = [];
  const latestLaneAttempts = new Map<string, number>();
  const repeatedLaneSteps = new Set<string>();
  const unfinishedLanes = new Map<string, OrchestrationUnfinishedLane>();
  const byStep = new Map<string, { succeeded?: OrchestrationDeliverable; failed?: OrchestrationDeliverable }>();
  for (const record of records) {
    const header = regExpExec(ATTEMPT_HEADER_STEP_ID, record.stepId);
    if (header !== null) {
      const attempt = Number(header[1]);
      if (!Number.isSafeInteger(attempt) || attempt < 1) throw new OrchestrationJournalError("journal_identity_conflict", `journal header ${record.stepId} has no valid attempt number`);
      headers.push(headerSummary(attempt, record.input));
      if (attempt > lastAttempt) {
        lastAttempt = attempt;
        const input = record.input as { readonly scriptHash?: unknown } | undefined;
        previousScriptHash = typeof input?.scriptHash === "string" ? input.scriptHash : undefined;
      }
      continue;
    }
    if (record.stepKind !== "activity" || !record.stepId.startsWith("agent/")) continue;
    const attempt = record.metadata?.attempt;
    if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) {
      throw new OrchestrationJournalError("journal_identity_conflict", `journal record ${record.stepId} has no valid attempt number`);
    }
    if (attempt > lastAttempt) lastAttempt = attempt;
    if (!isCallInput(record.input)) throw new OrchestrationJournalError("journal_identity_conflict", `journal record ${record.stepId} has no call input`);
    const call = record.input;
    const expected = orchestrationCallStepId({ agent: call.agent, prompt: call.prompt, ...(call.key !== null ? { key: call.key } : {}), occ: call.occ }, call.agentFingerprint);
    if (expected !== record.stepId) throw new OrchestrationJournalError("journal_identity_conflict", `journal record ${record.stepId} does not match its input`);
    // One record per step and attempt: started, then terminal under the same key. Each is one lane, except a deferred
    // launch, whose launcher started nothing.
    const laneStatus = record.metadata?.laneStatus;
    if (laneStatus !== "deferred") {
      journaledLanes += 1;
      const previousLaneAttempt = latestLaneAttempts.get(record.stepId);
      if (previousLaneAttempt !== undefined && previousLaneAttempt !== attempt) repeatedLaneSteps.add(record.stepId);
      if (attempt > (previousLaneAttempt ?? 0)) {
        latestLaneAttempts.set(record.stepId, attempt);
        if (record.status === "started") {
          const pid = record.metadata?.ownerPid;
          const startTime = record.metadata?.ownerStartTime;
          const owner = typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && typeof startTime === "string" && startTime.length > 0
            ? { pid, startTime }
            : undefined;
          unfinishedLanes.set(record.stepId, { attempt, call, ...(owner !== undefined ? { owner } : {}) });
        } else {
          unfinishedLanes.delete(record.stepId);
        }
      }
    }
    if (record.status !== "succeeded" && record.status !== "failed") continue;
    const seq = record.metadata?.seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) continue;
    if (seq > maxSeq) maxSeq = seq;
    const entry = byStep.get(record.stepId) ?? {};
    const deliverable: OrchestrationDeliverable = { stepId: record.stepId, seq, outcome: orchestrationRecordOutcome(record) };
    if (record.status === "succeeded") {
      if (entry.succeeded === undefined || seq < entry.succeeded.seq) entry.succeeded = deliverable;
    } else {
      if (laneStatus !== "cancelled" && laneStatus !== "stale" && laneStatus !== "deferred" && (entry.failed === undefined || seq > entry.failed.seq)) entry.failed = deliverable;
    }
    byStep.set(record.stepId, entry);
  }
  const deliverable: OrchestrationDeliverable[] = [];
  for (const entry of byStep.values()) {
    if (entry.succeeded !== undefined) deliverable.push(entry.succeeded);
    else if (!options.retryFailed && entry.failed !== undefined) deliverable.push(entry.failed);
  }
  deliverable.sort((a, b) => a.seq - b.seq);
  headers.sort((a, b) => a.attempt - b.attempt);
  const headerAttempts = new Set(headers.map((header) => header.attempt));
  let recordBindingMismatch: string | undefined;
  for (const record of records) {
    const attempt = record.metadata?.attempt;
    const header = regExpExec(ATTEMPT_HEADER_STEP_ID, record.stepId);
    const final = record.stepId.startsWith("run/final/");
    const inputAttempt = record.input !== null && typeof record.input === "object" ? ownField(record.input, "attempt") : undefined;
    if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1
      || record.idempotencyKey !== orchestrationIdempotencyKey(runId, record.stepId, attempt)
      || (header !== null && Number(header[1]) !== attempt)
      || (final && record.stepId !== `run/final/${attempt}`)
      || ((final || inputAttempt !== undefined) && inputAttempt !== attempt)) {
      recordBindingMismatch = `journal record ${record.stepId} has inconsistent attempt identifiers`;
      break;
    }
    if (!headerAttempts.has(attempt)) {
      recordBindingMismatch = `journal record ${record.stepId} has no matching attempt header`;
      break;
    }
  }
  return {
    attempt: lastAttempt + 1, nextSeq: maxSeq + 1, deliverable, headers, journaledLanes, repeatedLaneSteps, unfinishedLanes,
    ...(previousScriptHash !== undefined ? { previousScriptHash } : {}),
    ...(recordBindingMismatch !== undefined ? { recordBindingMismatch } : {})
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The run lock: one driver per run across processes.
// ---------------------------------------------------------------------------------------------------------------

/** The name of the lock file kept next to a run's journal. */
export const ORCHESTRATION_RUN_LOCK_FILE = "run.lock";

/** A lock file whose content cannot be read as a holder is treated as held while it is younger than this. */
const CORRUPT_LOCK_GRACE_MS = 60_000;
/** How many times acquire goes round create / inspect / recover before it reports the run as locked. */
const LOCK_ACQUIRE_ROUNDS = 8;
/** The start time a probe reports when it cannot read one; a holder with it counts as running. */
const UNKNOWN_START_TIME = "unknown";

/** The path of the run lock for a journal file: `run.lock` in the journal's directory. */
export function orchestrationRunLockPath(journalPath: string): string {
  return path.join(path.dirname(journalPath), ORCHESTRATION_RUN_LOCK_FILE);
}

interface OrchestrationProcessIdentity {
  readonly pid: number;
  /** Process start time from the probe, to distinguish a reused PID. */
  readonly startTime: string;
}

/** What a run lock file holds: the process that took the lock and a random token that is unique to that take. */
export interface OrchestrationRunLockHolder extends OrchestrationProcessIdentity {
  readonly runId: string;
  /** Random per acquire; release and stale recovery compare it so they only remove the lock they inspected. */
  readonly token: string;
  /** ISO time the lock was taken. */
  readonly acquiredAt: string;
}

/** Reads process identity: this process, and the start time of any pid. */
export interface OrchestrationProcessProbe {
  /** This process's pid and start time. */
  self(): { pid: number; startTime: string };
  /**
   * The start time of `pid`, or undefined when the process is missing or has exited. A process whose start time
   * cannot be read reports "unknown", which counts as a running holder.
   */
  startTimeOf(pid: number): string | undefined;
}

const errnoCode = (error: unknown): string | undefined => {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
};

/** Whether `pid` exists, by signal 0: ESRCH means gone; success or any other error (EPERM) counts as present. */
function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) !== "ESRCH";
  }
}

let linuxBootId: string | undefined;
function readLinuxBootId(): string {
  if (linuxBootId === undefined) {
    try {
      linuxBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    } catch {
      linuxBootId = "";
    }
  }
  return linuxBootId;
}

/**
 * Field 22 (starttime, in clock ticks since boot) of `/proc/<pid>/stat`. The command name in field 2 is wrapped in
 * parentheses and may itself hold spaces and parentheses, so the fields are read after the last `)`.
 */
function linuxStartTime(pid: number): string | undefined {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ESRCH") return undefined;
    return pidExists(pid) ? UNKNOWN_START_TIME : undefined;
  }
  const close = text.lastIndexOf(")");
  if (close < 0) return UNKNOWN_START_TIME;
  // After ") " come fields 3 (state), 4, ...; field 22 is index 19 of that list.
  const fields = text.slice(close + 1).trim().split(/\s+/u);
  const ticks = fields[19];
  if (ticks === undefined || !/^\d+$/u.test(ticks)) return UNKNOWN_START_TIME;
  // Linux can retain a stat entry for an exited process; it cannot reconcile a lane or retain a lock.
  const state = fields[0];
  if (state === "Z" || state === "X" || state === "x") return undefined;
  const boot = readLinuxBootId();
  return boot.length > 0 ? `linux:${boot}:${ticks}` : `linux:${ticks}`;
}

/** `ps -o lstart= -p <pid>` run directly (no shell), in the C locale and UTC so every caller reads the same text. */
function darwinStartTime(pid: number): string | undefined {
  let output: string;
  try {
    output = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
      env: { LC_ALL: "C", TZ: "UTC", PATH: "/usr/bin:/bin" }
    });
  } catch {
    // ps exits non-zero for a pid with no process; confirm with signal 0 before calling the holder gone.
    return pidExists(pid) ? UNKNOWN_START_TIME : undefined;
  }
  const text = output.trim().replace(/\s+/gu, " ");
  if (text.length === 0) return pidExists(pid) ? UNKNOWN_START_TIME : undefined;
  return `darwin:${text}`;
}

function defaultStartTimeOf(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === "linux") return linuxStartTime(pid);
    if (process.platform === "darwin") return darwinStartTime(pid);
    return pidExists(pid) ? UNKNOWN_START_TIME : undefined;
  } catch {
    return UNKNOWN_START_TIME;
  }
}

let selfStartTime: string | undefined;

/**
 * The process probe used when none is given. Linux reads the start time from `/proc/<pid>/stat` (with the boot id);
 * macOS asks `/bin/ps` for it; on other platforms it checks the pid with signal 0 and reports the start time as
 * "unknown". A start time that cannot be read counts as a running holder, so an unclear case keeps the lock held.
 */
export const defaultOrchestrationProcessProbe: OrchestrationProcessProbe = {
  self() {
    selfStartTime ??= defaultStartTimeOf(process.pid) ?? UNKNOWN_START_TIME;
    return { pid: process.pid, startTime: selfStartTime };
  },
  startTimeOf: defaultStartTimeOf
};

/** Thrown by acquireOrchestrationRunLock when another driver holds the run lock. */
export class OrchestrationRunLockedError extends Error {
  readonly code = "run_locked";
  /** The holder read from the lock file; undefined when the file could not be read as a holder. */
  readonly holder: OrchestrationRunLockHolder | undefined;

  constructor(runId: string, holder: OrchestrationRunLockHolder | undefined, detail?: string) {
    super(holder !== undefined
      ? `another driver (pid ${holder.pid}) is running orchestration run ${runId}${detail !== undefined ? `; ${detail}` : ""}`
      : `another driver is running orchestration run ${runId}; ${detail ?? "its lock file is being written or cannot be read"}`);
    this.name = "OrchestrationRunLockedError";
    this.holder = holder;
  }
}

/** A run lock this process holds. */
export interface OrchestrationRunLock {
  readonly path: string;
  readonly holder: OrchestrationRunLockHolder;
  /** Removes the lock file if it still holds this lock's token. Calling it again does nothing. */
  release(): Promise<void>;
}

function parseHolder(text: string): OrchestrationRunLockHolder | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const fields = value as Record<string, unknown>;
  if (typeof fields.pid !== "number" || !Number.isSafeInteger(fields.pid) || fields.pid <= 0) return undefined;
  if (typeof fields.startTime !== "string" || fields.startTime.length === 0) return undefined;
  const token = ownField(fields, "token");
  if (typeof fields.runId !== "string" || typeof token !== "string" || token.length === 0) return undefined;
  if (typeof fields.acquiredAt !== "string") return undefined;
  return { pid: fields.pid, startTime: fields.startTime, runId: fields.runId, token, acquiredAt: fields.acquiredAt };
}

type LockFileState =
  | { readonly kind: "missing" }
  | { readonly kind: "held"; readonly holder: OrchestrationRunLockHolder; readonly text: string }
  | { readonly kind: "corrupt"; readonly text: string; readonly mtimeMs: number; readonly ino: number };

async function readLockFile(file: string): Promise<LockFileState> {
  let handle: FileHandle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { kind: "missing" };
    throw error;
  }
  try {
    // Content and mtime come from one open file, so they describe the same file even if the path is replaced.
    const text = await handle.readFile("utf8");
    const holder = parseHolder(text);
    if (holder !== undefined) return { kind: "held", holder, text };
    const info = await handle.stat();
    return { kind: "corrupt", text, mtimeMs: info.mtimeMs, ino: info.ino };
  } finally {
    await handle.close();
  }
}

/** Whether the recorded owner has exited, including when its PID belongs to a different process. */
export function orchestrationProcessIsGone(owner: OrchestrationProcessIdentity, probe = defaultOrchestrationProcessProbe): boolean {
  let current: string | undefined;
  try {
    current = probe.startTimeOf(owner.pid);
  } catch {
    return false;
  }
  if (current === undefined) return true;
  if (current === UNKNOWN_START_TIME || owner.startTime === UNKNOWN_START_TIME) return false;
  return current !== owner.startTime;
}

/** Whether a lock file state may be removed: a gone or pid-reused holder, or unreadable content older than 60 s. */
function isStale(state: LockFileState, probe: OrchestrationProcessProbe): boolean {
  if (state.kind === "missing") return false;
  if (state.kind === "corrupt") return Date.now() - state.mtimeMs > CORRUPT_LOCK_GRACE_MS;
  return orchestrationProcessIsGone(state.holder, probe);
}

/** Whether two reads saw the same lock file content (and, for unreadable content, the same inode and mtime). */
function sameLockFile(a: LockFileState, b: LockFileState): boolean {
  if (a.kind === "held" && b.kind === "held") return a.holder.token === b.holder.token && a.text === b.text;
  if (a.kind === "corrupt" && b.kind === "corrupt") return a.text === b.text && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
  return false;
}

/** fsync a directory so a created or removed entry is on disk; some platforms refuse it, which is ignored. */
async function syncDirectory(dir: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(dir, "r");
    await handle.sync();
  } catch {
    // Best effort.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Creates `file` exclusively (0600) with `holder` as JSON and fsyncs it. Returns false when the file exists. */
async function createLockFile(file: string, holder: OrchestrationRunLockHolder): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") return false;
    throw error;
  }
  try {
    await handle.chmod(0o600);
    await handle.writeFile(JSON.stringify(holder), "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(file).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await syncDirectory(path.dirname(file));
  return true;
}

/** Removes `file` if it still holds `token`. */
async function removeIfToken(file: string, token: string): Promise<void> {
  const state = await readLockFile(file).catch(() => ({ kind: "missing" }) as const);
  if (state.kind !== "held" || state.holder.token !== token) return;
  await unlink(file).catch((error: unknown) => {
    if (errnoCode(error) !== "ENOENT") throw error;
  });
  await syncDirectory(path.dirname(file));
}

const newHolder = (probe: OrchestrationProcessProbe, runId: string): OrchestrationRunLockHolder => {
  const self = probe.self();
  return { pid: self.pid, startTime: self.startTime, runId, token: randomBytes(16).toString("hex"), acquiredAt: new Date().toISOString() };
};

/** How deep claims on claims may nest (each level is one crashed recoverer) before acquire gives up. */
const MAX_CLAIM_DEPTH = 4;

/** Error codes that another process creating or removing the same files can cause; they mean the run is contended. */
const CONTENTION_CODES: ReadonlySet<string> = new Set(["EEXIST", "ENOENT", "EBUSY", "EAGAIN", "EPERM", "ENOTEMPTY"]);

/** A file-name-safe id of one exact lock file state: a hash of its token, or of its inode, mtime and content. */
function lockStateId(state: LockFileState): string {
  const basis = state.kind === "held" ? `held:${state.holder.token}` : state.kind === "corrupt" ? `corrupt:${state.ino}:${state.mtimeMs}:${state.text}` : "missing";
  return createHash("sha256").update(basis).digest("hex").slice(0, 32);
}

/**
 * Removes `file` while it still is the stale state `stale`. Only the holder of the claim file named after that exact
 * state may remove it. A token is written once, so the re-read under the claim followed by unlink cannot remove a
 * file someone else wrote, and a late claimer of the same state finds it gone and removes nothing. A claim left by a
 * crashed claimer is stale by pid and start time and is removed the same way, one level down.
 */
async function removeStaleLockFile(file: string, stale: LockFileState, runId: string, probe: OrchestrationProcessProbe, depth = 0): Promise<void> {
  if (depth >= MAX_CLAIM_DEPTH) throw new OrchestrationRunLockedError(runId, undefined, `the recovery of ${path.basename(file)} is held up by crashed recoverers`);
  const claimPath = `${file}.${lockStateId(stale)}.claim`;
  const claim = newHolder(probe, runId);
  for (let round = 0; round < LOCK_ACQUIRE_ROUNDS; round += 1) {
    if (await createLockFile(claimPath, claim)) {
      try {
        const current = await readLockFile(file);
        if (sameLockFile(stale, current)) {
          await unlink(file).catch((error: unknown) => {
            if (errnoCode(error) !== "ENOENT") throw error;
          });
          await syncDirectory(path.dirname(file));
        }
        return;
      } finally {
        await removeIfToken(claimPath, claim.token);
      }
    }
    const claimState = await readLockFile(claimPath);
    if (claimState.kind === "missing") continue;
    if (!isStale(claimState, probe)) throw new OrchestrationRunLockedError(runId, claimState.kind === "held" ? claimState.holder : undefined, "another driver is recovering its lock");
    await removeStaleLockFile(claimPath, claimState, runId, probe, depth + 1);
  }
  throw new OrchestrationRunLockedError(runId, stale.kind === "held" ? stale.holder : undefined, "its lock could not be recovered");
}

/**
 * Takes the run lock at `lockPath` for `runId`, or throws OrchestrationRunLockedError when another driver holds it.
 *
 * The lock file is created exclusively (0600, in a 0700 directory) with the holder as JSON and fsynced. An existing
 * lock is stale when its holder process is gone or its pid belongs to a process with another start time; a lock
 * file that cannot be read as a holder is stale only once it is older than 60 seconds (a writer may be part way
 * through it). A stale lock is removed only by the holder of a claim file named after that exact stale lock, and the
 * lock is then taken by exclusive create, so of several recoverers at most one wins. A file system error caused by
 * another driver working on the same files reports the run as locked.
 */
export async function acquireOrchestrationRunLock(
  lockPath: string,
  runId: string,
  options?: { readonly probe?: OrchestrationProcessProbe }
): Promise<OrchestrationRunLock> {
  const probe = options?.probe ?? defaultOrchestrationProcessProbe;
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const holder = newHolder(probe, runId);
  let last: LockFileState = { kind: "missing" };
  let taken = false;
  try {
    for (let round = 0; round < LOCK_ACQUIRE_ROUNDS && !taken; round += 1) {
      taken = await createLockFile(lockPath, holder);
      if (taken) break;
      last = await readLockFile(lockPath);
      if (last.kind === "missing") continue;
      if (!isStale(last, probe)) throw new OrchestrationRunLockedError(runId, last.kind === "held" ? last.holder : undefined);
      await removeStaleLockFile(lockPath, last, runId, probe);
    }
  } catch (error) {
    if (error instanceof OrchestrationRunLockedError) throw error;
    const code = errnoCode(error);
    if (code === undefined || !CONTENTION_CODES.has(code)) throw error;
    throw new OrchestrationRunLockedError(runId, last.kind === "held" ? last.holder : undefined, `another driver is working on its lock files (${code})`);
  }
  if (!taken) throw new OrchestrationRunLockedError(runId, last.kind === "held" ? last.holder : undefined);
  let released = false;
  return {
    path: lockPath,
    holder,
    async release() {
      if (released) return;
      released = true;
      await removeIfToken(lockPath, holder.token);
    }
  };
}

/** Largest file journal the approval card will compare (1 MiB). Does not limit run replay or inspection. */
export const ORCHESTRATION_APPROVAL_JOURNAL_MAX_BYTES = 1024 * 1024;

type OrchestrationRelaunchScriptComparison =
  | { readonly kind: "comparable"; readonly scriptHash: string; readonly approved: boolean }
  | { readonly kind: "too_large" | "unreadable" };

async function readApprovalJournal(file: string): Promise<Buffer | "too_large" | undefined> {
  // The store writes one JSON document by atomic rename; there is no separately readable header. Use one open
  // descriptor for the size check and read, and cap the read even if that file grows after the size check.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    if (info.size > ORCHESTRATION_APPROVAL_JOURNAL_MAX_BYTES) return "too_large";
    const buffer = Buffer.allocUnsafe(ORCHESTRATION_APPROVAL_JOURNAL_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) return buffer.subarray(0, length);
      length += bytesRead;
    }
    return "too_large";
  } finally {
    await handle.close();
  }
}

/** The latest attempt's comparable script hash, if the workspace file journal can supply one. Does not start a run. */
export async function readOrchestrationRelaunchScriptHash(
  workspaceRoot: string, runId: string
): Promise<OrchestrationRelaunchScriptComparison> {
  if (!regExpTest(ORCHESTRATION_SCRIPT_RUN_ID_PATTERN, runId)) return { kind: "unreadable" };
  try {
    const bytes = await readApprovalJournal(orchestrationJournalPath(workspaceRoot, runId));
    if (bytes === "too_large") return { kind: "too_large" };
    if (bytes === undefined) return { kind: "unreadable" };
    const text = bytes.toString("utf8");
    let records: unknown;
    try {
      const payload: unknown = JSON.parse(text);
      records = Array.isArray(payload) ? payload : ownField(payload, "records");
    } catch {
      const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
      if (lines.length === 0) return { kind: "unreadable" };
      records = lines.map((line) => JSON.parse(line) as unknown);
    }
    if (!Array.isArray(records)) return { kind: "unreadable" };
    const snapshot = new InMemoryOmegaDurableTaskJournalStore();
    for (const record of records) {
      if (!isOmegaDurableTaskJournalRecord(record)) return { kind: "unreadable" };
      await snapshot.save(record);
    }
    const replay = replayOrchestrationRecords(await snapshot.list({ taskId: ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID }), runId, { retryFailed: true });
    const header = replay.headers.at(-1);
    if (replay.recordBindingMismatch !== undefined || header === undefined || header.malformed
      || (header.runId !== undefined && header.runId !== runId)
      || header.scriptHash === undefined || !regExpTest(SHA256_HEX, header.scriptHash)
      || (header.approvedScriptSha256 !== undefined && header.approvedScriptSha256 !== header.scriptHash)) return { kind: "unreadable" };
    return { kind: "comparable", scriptHash: header.scriptHash, approved: header.approvedScriptSha256 !== undefined };
  } catch {
    return { kind: "unreadable" };
  }
}
