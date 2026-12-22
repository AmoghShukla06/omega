/**
 * contracts.ts — the shared contract slice the memory system is governed by (re-exported from
 * the `@omega/memory` root barrel via `export * from "./contracts.js"`; there is no
 * `@omega/memory/contracts` subpath in the exports map):
 * protocol-stamped memory-scope refs, the ground-truth success contract + evidence receipt, and
 * the fail-closed promotion decision.
 *
 * Extracted verbatim from `@omega/core`'s `harness-os/contracts/` (`refs.ts`, `ground-truth.ts`,
 * `promotion.ts`) in phase A of the memory-package extraction: the memory event log enforces
 * promotion decisions on every `promote` event, so the vocabulary and its constructors live with
 * the memory system now. Core's `harness-os/contracts/*` modules re-export everything here, so
 * the `@omega/core` surface is unchanged. The private normalization helpers are local copies of
 * `contracts/internal.ts` (that module stays in core for the ref factories that remain there).
 */

import { createId, nowIso } from "./internal/id.js";
import type { JsonObject, MemoryScope } from "./types.js";


/** Versioned wire identifiers stamped onto every serialized contract, receipt, decision, and ref. */
export const OMEGA_GROUND_TRUTH_CONTRACT_PROTOCOL = "omega-ground-truth-contract/v0";
/** Wire protocol identifier for ground-truth receipts. */
export const OMEGA_GROUND_TRUTH_RECEIPT_PROTOCOL = "omega-ground-truth-receipt/v0";
/** Wire protocol identifier for promotion decisions. */
export const OMEGA_PROMOTION_DECISION_PROTOCOL = "omega-promotion-decision/v0";
/** Wire protocol identifier for portable memory-scope references. */
export const OMEGA_MEMORY_SCOPE_REF_PROTOCOL = "omega-memory-scope-ref/v0";


// --- private normalization/validation primitives (local copies of core's contracts/internal.ts) ---

function finitePositiveNumber(value: number | undefined, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a non-negative finite number.`);
  }
  return value;
}

function requiredText(value: string | undefined, field: string): string {
  const text = value?.trim() ?? "";
  if (text.length === 0) {
    throw new Error(`${field} is required.`);
  }
  return text;
}

function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text && text.length > 0 ? text : undefined;
}

function uniqueStrings(values: readonly string[] | undefined): readonly string[] | undefined {
  if (values === undefined) {
    return undefined;
  }
  const output = Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
  return output.length > 0 ? output : undefined;
}

function uniqueRequiredStrings(values: readonly string[]): readonly string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push({ path, message: "Expected a non-empty string." });
  }
}

function requireExactString(value: unknown, expected: string, path: string, issues: { path: string; message: string }[]): void {
  requireString(value, path, issues);
  if (typeof value === "string" && value !== expected) {
    issues.push({ path, message: `Expected ${expected}.` });
  }
}

function requireOneOf(value: unknown, allowed: readonly string[], path: string, issues: { path: string; message: string }[]): void {
  if (typeof value !== "string" || !allowed.includes(value)) {
    issues.push({ path, message: `Expected one of: ${allowed.join(", ")}.` });
  }
}


// --- refs (from core's contracts/refs.ts) ---

/** Lifecycle status labels carried by an agent-process reference. */
export type AgentProcessStatus =
  | "starting"
  | "running"
  | "paused"
  | "hibernating"
  | "stopping"
  | "stopped"
  | "failed"
  | "killed";
/** Kinds of runtime process represented by an agent-process reference. */
export type AgentProcessKind = "agent" | "society" | "worker" | "realtime" | "workflow" | "rsi" | "custom";

/** Content and resource categories carried by artifact references. */
export type ArtifactRefKind =
  | "text"
  | "json"
  | "file"
  | "image"
  | "audio"
  | "video"
  | "patch"
  | "snapshot"
  | "trace"
  | "proof"
  | "dataset"
  | "workspace"
  | "custom";

/** Memory scopes plus process, society, lineage, realtime, and artifact reference scopes. */
export type OmegaMemoryScopeKind = MemoryScope | "process" | "society" | "lineage" | "realtime" | "artifact";
/** Lifecycle status labels carried by realtime session references. */
export type RealtimeSessionStatusRef = "starting" | "active" | "idle" | "responding" | "interrupted" | "closing" | "closed" | "failed";

/** Process reference fields with a required id and optional protocol, lifecycle, and ownership details. */
export interface AgentProcessRefInput {
  readonly protocol?: "omega-agent-process-ref/v0";
  readonly id: string;
  readonly kind?: AgentProcessKind;
  readonly status?: AgentProcessStatus;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly societyId?: string;
  readonly sessionId?: string;
  readonly traceId?: string;
  readonly parentProcessId?: string;
  readonly host?: string;
  readonly startedAt?: string;
  readonly metadata?: JsonObject;
}

/** Protocol-tagged process identity with optional lifecycle, ownership, and host metadata. */
export interface AgentProcessRef extends Required<Pick<AgentProcessRefInput, "protocol" | "id">> {
  readonly kind?: AgentProcessKind;
  readonly status?: AgentProcessStatus;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly societyId?: string;
  readonly sessionId?: string;
  readonly traceId?: string;
  readonly parentProcessId?: string;
  readonly host?: string;
  readonly startedAt?: string;
  readonly metadata?: JsonObject;
}

/** Artifact reference fields with required id and kind; sizeBytes describes the artifact size in bytes. */
export interface ArtifactRefInput {
  readonly protocol?: "omega-artifact-ref/v0";
  readonly id: string;
  readonly kind: ArtifactRefKind;
  readonly uri?: string;
  readonly sha256?: string;
  readonly contentType?: string;
  readonly sizeBytes?: number;
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

/** Protocol-tagged artifact identity and kind, with optional location, digest, and byte size. */
export interface ArtifactRef extends Required<Pick<ArtifactRefInput, "protocol" | "id" | "kind">> {
  readonly uri?: string;
  readonly sha256?: string;
  readonly contentType?: string;
  readonly sizeBytes?: number;
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

/**
 * Input to `createMemoryScopeRef`: a portable reference to one memory scope and the identities that
 * bind it. Blank optional ids are dropped; the result carries only the ids that are set.
 */
export interface OmegaMemoryScopeRefInput {
  /** Protocol tag. Always `omega-memory-scope-ref/v0`; set when omitted. */
  readonly protocol?: typeof OMEGA_MEMORY_SCOPE_REF_PROTOCOL;
  /** Id of the scope instance. Must be non-blank. */
  readonly id: string;
  /** What kind of scope this is: a memory scope, or `process`, `society`, `lineage`, `realtime` or `artifact`. */
  readonly scope: OmegaMemoryScopeKind;
  /** Tenant that owns the scope. */
  readonly tenantId?: string;
  /** Organization the scope belongs to. */
  readonly orgId?: string;
  /** Workspace the scope belongs to. */
  readonly workspaceId?: string;
  /** User the scope belongs to. */
  readonly userId?: string;
  /** Agent the scope belongs to. */
  readonly agentId?: string;
  /** Agent process the scope belongs to. */
  readonly processId?: string;
  /** Society the scope belongs to. */
  readonly societyId?: string;
  /** Session the scope belongs to. */
  readonly sessionId?: string;
  /** Lineage (a branch of self-improvement history) the scope belongs to. */
  readonly lineageId?: string;
  /** Free-form JSON carried on the reference. */
  readonly metadata?: JsonObject;
}

/** Protocol-tagged scope identity with optional tenant, organization, workspace, and runtime bindings. */
export interface OmegaMemoryScopeRef extends Required<Pick<OmegaMemoryScopeRefInput, "protocol" | "id" | "scope">> {
  readonly tenantId?: string;
  readonly orgId?: string;
  readonly workspaceId?: string;
  readonly userId?: string;
  readonly agentId?: string;
  readonly processId?: string;
  readonly societyId?: string;
  readonly sessionId?: string;
  readonly lineageId?: string;
  readonly metadata?: JsonObject;
}

/** Realtime session reference fields with a required id and optional protocol and session details. */
export interface RealtimeSessionRefInput {
  readonly protocol?: "omega-realtime-session-ref/v0";
  readonly id: string;
  readonly provider?: string;
  readonly roomId?: string;
  readonly roomName?: string;
  readonly jobId?: string;
  readonly dispatchId?: string;
  readonly status?: RealtimeSessionStatusRef;
  readonly participantIds?: readonly string[];
  readonly processId?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly metadata?: JsonObject;
}

/** Protocol-tagged realtime session identity with optional provider, participants, lifecycle, and room details. */
export interface RealtimeSessionRef extends Required<Pick<RealtimeSessionRefInput, "protocol" | "id">> {
  readonly provider?: string;
  readonly roomId?: string;
  readonly roomName?: string;
  readonly jobId?: string;
  readonly dispatchId?: string;
  readonly status?: RealtimeSessionStatusRef;
  readonly participantIds?: readonly string[];
  readonly processId?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly metadata?: JsonObject;
}

/**
 * Builds a reference from own fields, trimming ids and dropping blank optional ids.
 * Rejects a blank id and defaults the protocol; scope and supplied protocol are copied without validation.
 */
export function createMemoryScopeRef(input: OmegaMemoryScopeRefInput): OmegaMemoryScopeRef {
  return cleanObject({
    protocol: ownField(input, "protocol") ?? OMEGA_MEMORY_SCOPE_REF_PROTOCOL, // the input's own protocol, id and scope (B2 close-out verify H3)
    id: requiredText(ownField(input, "id"), "id"),
    scope: ownField(input, "scope"),
    tenantId: optionalText(ownField(input, "tenantId")), // own ids only: an inherited one names no tenant
    orgId: optionalText(ownField(input, "orgId")),
    workspaceId: optionalText(ownField(input, "workspaceId")),
    userId: optionalText(ownField(input, "userId")),
    agentId: optionalText(ownField(input, "agentId")),
    processId: optionalText(ownField(input, "processId")),
    societyId: optionalText(ownField(input, "societyId")),
    sessionId: optionalText(ownField(input, "sessionId")),
    lineageId: optionalText(ownField(input, "lineageId")),
    metadata: ownField(input, "metadata")
  }) as OmegaMemoryScopeRef;
}


// --- ground truth (from core's contracts/ground-truth.ts) ---

/** Verifier strength labels, ordered weak below medium below strong by contract enforcement. */
export type GroundTruthTrustTier = "strong" | "medium" | "weak";
/** Categories identifying the mechanism that produced verification evidence. */
export type GroundTruthOracleKind =
  | "execution"
  | "benchmark"
  | "human_review"
  | "static_analysis"
  | "simulation"
  | "model_judge"
  | "external"
  | "custom";
/** Overall verification verdict, including an explicit insufficient-evidence outcome. */
export type GroundTruthReceiptStatus = "passed" | "failed" | "warning" | "oracle_insufficient";
/** Receipt verdict vocabulary extended with skipped for an individual check. */
export type GroundTruthCheckStatus = GroundTruthReceiptStatus | "skipped";
/** Requested follow-up when verification cannot decide: close, escalate, or retry. */
export type GroundTruthInsufficientDisposition = "fail_closed" | "needs_human" | "keep_trying";

/**
 * How many independent, diverse oracles must agree before a success claim is believed. A single verifier
 * that shares the producer's blind spots cannot confirm a claim; agreement needs independent, diverse
 * oracles that concur, plus an adversary that fails to refute. A contract that carries a quorum tells the
 * reality harness (`createRealityHarness`) to run its full satisfying oracle set and decide by agreement,
 * not by the first decisive oracle.
 *
 * The veto is unconditional: ANY decisive `failed` verdict fails the receipt (a refutation is never
 * out-voted or escalated-past). To PASS, the pass-ish (passed|warning) oracles must meet every minimum
 * below; when they cannot, the receipt is `oracle_insufficient` (fail-closed), never a pass.
 */
export interface GroundTruthQuorumPolicy {
  /**
   * Minimum number of oracles that return a decisive `passed` or `warning` verdict.
   *
   * @default 1
   */
  readonly minDecisiveOracles?: number;
  /**
   * Minimum number of distinct oracle kinds among the passing oracles, so one kind of check cannot pass
   * the claim alone.
   *
   * @default 1
   */
  readonly minDistinctKinds?: number;
  /**
   * Minimum number of passing oracles marked `independent: true`, that is, independent of the producer.
   *
   * @default 0
   */
  readonly minIndependentOracles?: number;
  /**
   * Require at least one refuter oracle to run decisively and fail to refute the claim.
   *
   * @default false
   */
  readonly requireRefutation?: boolean;
  /**
   * Stop `warning` verdicts from counting toward the pass minimums, for high-stakes claims.
   *
   * @default false
   */
  readonly rejectWarnings?: boolean;
  /**
   * Cap on how many satisfying oracles run, strongest first, to bound cost. Omitted, every satisfying
   * oracle runs; a cap below 1 still runs one.
   */
  readonly maxOracles?: number;
}

/** Identity of the verified subject, with optional process, artifact, scope, and session references. */
export interface GroundTruthSubject {
  readonly kind: PromotionSubjectKind | string;
  readonly id: string;
  readonly ref?: string;
  readonly processRef?: AgentProcessRef;
  readonly artifactRefs?: readonly ArtifactRef[];
  readonly memoryScopeRef?: OmegaMemoryScopeRef;
  readonly realtimeSessionRef?: RealtimeSessionRef;
  readonly metadata?: JsonObject;
}

/** The command a ground-truth check executed, with its exit code and references to its output. */
export interface GroundTruthCommandEvidence {
  /** The program and its arguments. At least one non-blank entry is required; blanks and repeated entries are removed. */
  readonly command: readonly string[];
  /** Working directory the command ran in. Blank is dropped. */
  readonly cwd?: string;
  /** The command's exit code. */
  readonly exitCode?: number;
  /** Reference to the captured standard output, such as a file path or artifact id. Blank is dropped. */
  readonly stdoutRef?: string;
  /** Reference to the captured standard error. Blank is dropped. */
  readonly stderrRef?: string;
  /** How long the command ran, in milliseconds. Must be finite and not negative; 0 is accepted. */
  readonly durationMs?: number;
  /** Your own JSON data, stored with the evidence. */
  readonly metadata?: JsonObject;
}

/** Verifier identity, oracle kind, declared trust tier, and independence flag with optional version metadata. */
export interface GroundTruthVerifier {
  readonly id: string;
  readonly kind: GroundTruthOracleKind;
  readonly trustTier: GroundTruthTrustTier;
  readonly independent: boolean;
  readonly version?: string;
  readonly metadata?: JsonObject;
}

/** One check inside a ground-truth receipt: what an oracle asserted and what it found. */
export interface GroundTruthCheckInput {
  /** Check id, unique within the receipt. Must be non-blank. */
  readonly id: string;
  /**
   * The check's verdict. When the receipt has no explicit `status`, any `failed` check fails it, then
   * any `oracle_insufficient` or `skipped` check makes it `oracle_insufficient`, then any `warning`
   * makes it `warning`.
   */
  readonly status: GroundTruthCheckStatus;
  /** What the check asserted, in words. At least one non-blank assertion is required. */
  readonly assertions: readonly string[];
  /** Kind of oracle that ran the check. */
  readonly oracleKind?: GroundTruthOracleKind;
  /** Trust tier of the oracle that ran the check. */
  readonly trustTier?: GroundTruthTrustTier;
  /**
   * Evidence references the check produced. The receipt's contract may require specific refs to
   * appear across its checks. Duplicates are removed.
   */
  readonly evidenceRefs?: readonly string[];
  /** The command the check executed, with its exit code and output refs. */
  readonly command?: GroundTruthCommandEvidence;
  /** One-line human summary of the result. */
  readonly summary?: string;
  /** Free-form JSON carried on the check. */
  readonly metadata?: JsonObject;
}

/** One verification check with an id, verdict, assertions, and optional command or evidence references. */
export interface GroundTruthCheck extends Required<Pick<GroundTruthCheckInput, "id" | "status" | "assertions">> {
  readonly oracleKind?: GroundTruthOracleKind;
  readonly trustTier?: GroundTruthTrustTier;
  readonly evidenceRefs?: readonly string[];
  readonly command?: GroundTruthCommandEvidence;
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

/**
 * Input to `createGroundTruthContract`: what kind of verification a subject needs before a success
 * claim about it is believed. A receipt created against the contract is refused (throws) when its
 * verifier's kind is not allowed, its trust tier is too low, or a required evidence ref is missing.
 */
export interface GroundTruthContractInput {
  /** Protocol tag. Always `omega-ground-truth-contract/v0`; set when omitted. */
  readonly protocol?: typeof OMEGA_GROUND_TRUTH_CONTRACT_PROTOCOL;
  /** Contract id. When omitted or blank, a fresh `gtc_…` id is generated. */
  readonly id?: string;
  /** Kind of subject the contract governs (a promotion subject kind, or your own). Must be non-blank. */
  readonly subjectKind: PromotionSubjectKind | string;
  /** Lowest verifier trust tier accepted: `weak` < `medium` < `strong`. */
  readonly requiredTrustTier: GroundTruthTrustTier;
  /** Oracle kinds allowed to verify the subject. At least one is required. */
  readonly allowedOracleKinds: readonly GroundTruthOracleKind[];
  /**
   * What the caller should do when no oracle can decide: `fail_closed`, `needs_human` or
   * `keep_trying`. The reality harness (`createRealityHarness`) copies it onto a receipt that no oracle
   * decided; the verdict is `oracle_insufficient` in every case.
   *
   * @default "fail_closed"
   */
  readonly insufficientDisposition?: GroundTruthInsufficientDisposition;
  /**
   * Evidence refs that must appear in the receipt's checks. Duplicates are removed.
   *
   * @default []
   */
  readonly requiredEvidenceRefs?: readonly string[];
  /**
   * How recent the evidence should be, in milliseconds. Must be finite and not negative; 0 is accepted.
   * Recorded on the contract; receipt creation does not enforce it.
   */
  readonly freshnessMs?: number;
  /** Free-form description of what the verification must cover. Recorded on the contract. */
  readonly coverage?: JsonObject;
  /** Agreement policy. When present, the reality harness runs the full satisfying oracle set and decides by quorum. */
  readonly quorum?: GroundTruthQuorumPolicy;
  /** Free-form JSON carried on the contract. */
  readonly metadata?: JsonObject;
}

/** Verification requirements with a protocol and id; optional freshness is recorded in milliseconds. */
export interface GroundTruthContract extends Required<Pick<GroundTruthContractInput, "protocol" | "id" | "subjectKind" | "requiredTrustTier" | "allowedOracleKinds" | "insufficientDisposition">> {
  readonly requiredEvidenceRefs?: readonly string[];
  readonly freshnessMs?: number;
  readonly coverage?: JsonObject;
  readonly quorum?: GroundTruthQuorumPolicy;
  readonly metadata?: JsonObject;
}

/**
 * Input to `createGroundTruthReceipt`: the verdict of a verification run on one subject, with its
 * checks and evidence. When a `contract` is given, the receipt is refused (throws) unless the
 * verifier and the checks satisfy it.
 */
export interface GroundTruthReceiptInput {
  /** Protocol tag. Always `omega-ground-truth-receipt/v0`; set when omitted. */
  readonly protocol?: typeof OMEGA_GROUND_TRUTH_RECEIPT_PROTOCOL;
  /** Receipt id. When omitted or blank, a fresh `gtr_…` id is generated. */
  readonly id?: string;
  /**
   * The overall verdict. When omitted, it is derived from the checks: any `failed` fails it, then any
   * `oracle_insufficient` or `skipped` makes it `oracle_insufficient`, then any `warning`, else `passed`.
   */
  readonly status?: GroundTruthReceiptStatus;
  /** When the receipt was produced, as an ISO-8601 timestamp. Defaults to now. */
  readonly generatedAt?: string;
  /** What was verified: its kind, id and optional refs. */
  readonly subject: GroundTruthSubject;
  /** The contract the verification ran under. When given, it is enforced before the receipt is built. */
  readonly contract?: GroundTruthContract;
  /** Who verified: id, oracle kind, trust tier and whether it is independent of the producer. */
  readonly verifier: GroundTruthVerifier;
  /** The checks that were run. At least one is required. */
  readonly checks: readonly GroundTruthCheckInput[];
  /** Evidence references grouped by category. */
  readonly evidenceRefs?: Readonly<Record<string, readonly string[]>>;
  /** Artifacts the verification produced or examined. */
  readonly artifactRefs?: readonly ArtifactRef[];
  /** Reference to the state to roll back to if the subject is later found wrong. */
  readonly rollbackRef?: string;
  /** Free-form JSON carried on the receipt. */
  readonly metadata?: JsonObject;
}

/** Protocol-tagged verification result containing a subject, verifier, checks, and generation timestamp. */
export interface GroundTruthReceipt extends Required<Pick<GroundTruthReceiptInput, "protocol" | "id" | "status" | "generatedAt" | "subject" | "verifier" | "checks">> {
  readonly contract?: GroundTruthContract;
  readonly evidenceRefs?: Readonly<Record<string, readonly string[]>>;
  readonly artifactRefs?: readonly ArtifactRef[];
  readonly rollbackRef?: string;
  readonly metadata?: JsonObject;
}

/**
 * Normalizes contract text and lists, generates a missing id, and defaults disposition to fail_closed.
 * Rejects empty oracle lists and negative or non-finite freshness/counts; freshness is in milliseconds.
 */
export function createGroundTruthContract(input: GroundTruthContractInput): GroundTruthContract {
  const allowedOracleKinds = uniqueRequiredStrings(input.allowedOracleKinds);
  if (allowedOracleKinds.length === 0) {
    throw new Error("GroundTruthContract requires at least one allowed oracle kind.");
  }
  return cleanObject({
    protocol: input.protocol ?? OMEGA_GROUND_TRUTH_CONTRACT_PROTOCOL,
    id: optionalText(input.id) ?? createId("gtc"),
    subjectKind: requiredText(input.subjectKind, "subjectKind"),
    requiredTrustTier: input.requiredTrustTier,
    allowedOracleKinds,
    insufficientDisposition: input.insufficientDisposition ?? "fail_closed",
    requiredEvidenceRefs: uniqueStrings(input.requiredEvidenceRefs),
    freshnessMs: finitePositiveNumber(input.freshnessMs, "freshnessMs"),
    coverage: input.coverage,
    quorum: normalizeQuorumPolicy(input.quorum),
    metadata: input.metadata
  }) as GroundTruthContract;
}

/** Normalize a quorum policy: counts coerced to non-negative integers; an all-default/absent policy drops to undefined. */
function normalizeQuorumPolicy(policy: GroundTruthQuorumPolicy | undefined): GroundTruthQuorumPolicy | undefined {
  if (policy === undefined) {
    return undefined;
  }
  const nonNegInt = (value: number | undefined, field: string): number | undefined => {
    if (value === undefined) {
      return undefined;
    }
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`quorum.${field} must be a non-negative finite number.`);
    }
    return Math.floor(value);
  };
  const normalized = cleanObject({
    minDecisiveOracles: nonNegInt(policy.minDecisiveOracles, "minDecisiveOracles"),
    minDistinctKinds: nonNegInt(policy.minDistinctKinds, "minDistinctKinds"),
    minIndependentOracles: nonNegInt(policy.minIndependentOracles, "minIndependentOracles"),
    requireRefutation: policy.requireRefutation === true ? true : undefined,
    rejectWarnings: policy.rejectWarnings === true ? true : undefined,
    maxOracles: nonNegInt(policy.maxOracles, "maxOracles")
  });
  // Presence is meaningful even when every field defaults: it opts the contract into the agreement path.
  return normalized as GroundTruthQuorumPolicy;
}

/**
 * Normalizes nonempty checks and enforces contract oracle kind, trust tier, and required check evidence.
 * Uses an own explicit status or aggregates checks; does not enforce freshness or quorum.
 */
export function createGroundTruthReceipt(input: GroundTruthReceiptInput): GroundTruthReceipt {
  const checks = input.checks.map((check, index) => normalizeGroundTruthCheck(check, `checks[${index}]`));
  if (checks.length === 0) {
    throw new Error("GroundTruthReceipt requires at least one check.");
  }
  const verifier = normalizeGroundTruthVerifier(input.verifier);
  enforceGroundTruthContract(input.contract, verifier, checks);
  const status = ownField(input, "status") ?? aggregateGroundTruthStatus(checks.map((check) => check.status)); // an inherited status never overrides the checks
  return cleanObject({
    protocol: input.protocol ?? OMEGA_GROUND_TRUTH_RECEIPT_PROTOCOL,
    id: optionalText(input.id) ?? createId("gtr"),
    status,
    generatedAt: optionalText(input.generatedAt) ?? nowIso(),
    subject: normalizeGroundTruthSubject(input.subject),
    contract: input.contract,
    verifier,
    checks,
    evidenceRefs: normalizeStringListRecord(input.evidenceRefs),
    artifactRefs: input.artifactRefs,
    rollbackRef: optionalText(input.rollbackRef),
    metadata: input.metadata
  }) as GroundTruthReceipt;
}

/** Returns the original value after core receipt validation, or throws with issue paths; does not normalize or parse JSON text. */
export function parseGroundTruthReceipt(value: unknown): GroundTruthReceipt {
  const validation = validateGroundTruthReceipt(value);
  if (!validation.ok) {
    throw new Error(`Invalid GroundTruthReceipt:\n${validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n")}`);
  }
  return value as GroundTruthReceipt;
}

/** Tests the core receipt fields checked by validateGroundTruthReceipt; optional evidence and contracts are not validated. */
export function isGroundTruthReceipt(value: unknown): value is GroundTruthReceipt {
  return validateGroundTruthReceipt(value).ok;
}

/**
 * Reports core protocol, identity, verdict, verifier, and assertion-shape issues.
 * Does not validate optional evidence/contracts, timestamp syntax, or consistency between receipt and check verdicts.
 */
export function validateGroundTruthReceipt(value: unknown): {
  readonly ok: boolean;
  readonly issues: readonly { readonly path: string; readonly message: string }[];
} {
  const issues: { path: string; message: string }[] = [];
  if (!isJsonObject(value)) {
    issues.push({ path: "$", message: "GroundTruthReceipt must be an object." });
    return { ok: false, issues };
  }
  requireExactString(value.protocol, OMEGA_GROUND_TRUTH_RECEIPT_PROTOCOL, "$.protocol", issues);
  requireOneOf(ownField(value, "status"), ["passed", "failed", "warning", "oracle_insufficient"], "$.status", issues);
  requireString(value.id, "$.id", issues);
  requireString(value.generatedAt, "$.generatedAt", issues);
  validateGroundTruthSubject(value.subject, "$.subject", issues);
  validateGroundTruthVerifier(value.verifier, "$.verifier", issues);
  if (!Array.isArray(value.checks) || value.checks.length === 0) {
    issues.push({ path: "$.checks", message: "GroundTruthReceipt requires at least one check." });
  } else {
    value.checks.forEach((check, index) => validateGroundTruthCheck(check, `$.checks[${index}]`, issues));
  }
  return { ok: issues.length === 0, issues };
}

/** Formats receipt identity, status, verifier, and check counts; skipped checks count as insufficient. */
export function summarizeGroundTruthReceipt(receipt: GroundTruthReceipt): string {
  const failed = receipt.checks.filter((check) => check.status === "failed").length;
  const insufficient = receipt.checks.filter((check) => check.status === "oracle_insufficient" || check.status === "skipped").length;
  const warning = receipt.checks.filter((check) => check.status === "warning").length;
  return [
    receipt.protocol,
    `status=${receipt.status}`,
    `subject=${receipt.subject.kind}:${receipt.subject.id}`,
    `verifier=${receipt.verifier.id}`,
    `tier=${ownField(receipt.verifier, "trustTier")}`,
    `checks=${receipt.checks.length}`,
    ...(failed > 0 ? [`failed=${failed}`] : []),
    ...(insufficient > 0 ? [`insufficient=${insufficient}`] : []),
    ...(warning > 0 ? [`warnings=${warning}`] : [])
  ].join(" ");
}

function normalizeGroundTruthSubject(subject: GroundTruthSubject): GroundTruthSubject {
  return cleanObject({
    kind: requiredText(subject.kind, "subject.kind"),
    id: requiredText(subject.id, "subject.id"),
    ref: optionalText(subject.ref),
    processRef: subject.processRef,
    artifactRefs: subject.artifactRefs,
    memoryScopeRef: subject.memoryScopeRef,
    realtimeSessionRef: subject.realtimeSessionRef,
    metadata: subject.metadata
  }) as GroundTruthSubject;
}

function normalizeGroundTruthVerifier(verifier: GroundTruthVerifier): GroundTruthVerifier {
  return cleanObject({
    id: requiredText(verifier.id, "verifier.id"),
    kind: verifier.kind,
    trustTier: ownField(verifier, "trustTier"), // the verifier's own tier and independence: none is inherited
    independent: ownField(verifier, "independent"),
    version: optionalText(verifier.version),
    metadata: verifier.metadata
  }) as GroundTruthVerifier;
}

function normalizeGroundTruthCheck(check: GroundTruthCheckInput, path: string): GroundTruthCheck {
  const assertions = uniqueRequiredStrings(check.assertions);
  if (assertions.length === 0) {
    throw new Error(`GroundTruthCheck requires ${path}.assertions.`);
  }
  return cleanObject({
    id: requiredText(check.id, `${path}.id`),
    status: check.status,
    assertions,
    oracleKind: check.oracleKind,
    trustTier: ownField(check, "trustTier"),
    evidenceRefs: uniqueStrings(check.evidenceRefs),
    command: normalizeGroundTruthCommand(check.command),
    summary: optionalText(check.summary),
    metadata: check.metadata
  }) as GroundTruthCheck;
}

function normalizeGroundTruthCommand(command: GroundTruthCommandEvidence | undefined): GroundTruthCommandEvidence | undefined {
  if (command === undefined) {
    return undefined;
  }
  const args = Array.isArray(command.command) ? [...command.command] : []; // Verbatim: `cp a a` is not `cp a`.
  if (args.length === 0 || args.some((arg) => typeof arg !== "string") || args[0]!.trim().length === 0) {
    throw new Error("GroundTruthCommandEvidence requires command.");
  }
  return cleanObject({
    command: args,
    cwd: optionalText(command.cwd),
    exitCode: command.exitCode,
    stdoutRef: optionalText(command.stdoutRef),
    stderrRef: optionalText(command.stderrRef),
    durationMs: finitePositiveNumber(command.durationMs, "command.durationMs"),
    metadata: command.metadata
  }) as GroundTruthCommandEvidence;
}

function enforceGroundTruthContract(contract: GroundTruthContract | undefined, verifier: GroundTruthVerifier, checks: readonly GroundTruthCheck[]): void {
  if (contract === undefined) {
    return;
  }
  if (!contract.allowedOracleKinds.includes(verifier.kind)) {
    throw new Error(`GroundTruth verifier kind ${verifier.kind} is not allowed by contract ${contract.id}.`);
  }
  if (!trustTierSatisfies(ownField(verifier, "trustTier")!, contract.requiredTrustTier)) {
    throw new Error(`GroundTruth verifier trust tier ${ownField(verifier, "trustTier")} does not satisfy required tier ${contract.requiredTrustTier}.`);
  }
  const requiredRefs = contract.requiredEvidenceRefs ?? [];
  if (requiredRefs.length === 0) {
    return;
  }
  const refs = new Set(checks.flatMap((check) => check.evidenceRefs ?? []));
  const missing = requiredRefs.filter((ref) => !refs.has(ref));
  if (missing.length > 0) {
    throw new Error(`GroundTruthReceipt is missing required evidence refs: ${missing.join(", ")}`);
  }
}

function trustTierSatisfies(actual: GroundTruthTrustTier, required: GroundTruthTrustTier): boolean {
  const order: Record<GroundTruthTrustTier, number> = { weak: 0, medium: 1, strong: 2 };
  return order[actual] >= order[required];
}

function aggregateGroundTruthStatus(statuses: readonly GroundTruthCheckStatus[]): GroundTruthReceiptStatus {
  if (statuses.some((status) => status === "failed")) {
    return "failed";
  }
  if (statuses.some((status) => status === "oracle_insufficient" || status === "skipped")) {
    return "oracle_insufficient";
  }
  if (statuses.some((status) => status === "warning")) {
    return "warning";
  }
  return "passed";
}

function validateGroundTruthSubject(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isJsonObject(value)) {
    issues.push({ path, message: "GroundTruth subject must be an object." });
    return;
  }
  requireString(value.kind, `${path}.kind`, issues);
  requireString(value.id, `${path}.id`, issues);
}

function validateGroundTruthVerifier(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isJsonObject(value)) {
    issues.push({ path, message: "GroundTruth verifier must be an object." });
    return;
  }
  requireString(value.id, `${path}.id`, issues);
  requireOneOf(value.kind, ["execution", "benchmark", "human_review", "static_analysis", "simulation", "model_judge", "external", "custom"], `${path}.kind`, issues);
  requireOneOf(ownField(value, "trustTier"), ["strong", "medium", "weak"], `${path}.trustTier`, issues);
  if (typeof ownField(value, "independent") !== "boolean") {
    issues.push({ path: `${path}.independent`, message: "Expected a boolean." });
  }
}

function validateGroundTruthCheck(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isJsonObject(value)) {
    issues.push({ path, message: "GroundTruth check must be an object." });
    return;
  }
  requireString(value.id, `${path}.id`, issues);
  requireOneOf(ownField(value, "status"), ["passed", "failed", "warning", "oracle_insufficient", "skipped"], `${path}.status`, issues);
  if (!Array.isArray(value.assertions) || value.assertions.length === 0 || !value.assertions.every((item) => typeof item === "string" && item.trim().length > 0)) {
    issues.push({ path: `${path}.assertions`, message: "Expected at least one non-empty assertion." });
  }
}

function normalizeStringListRecord(value: Readonly<Record<string, readonly string[]>> | undefined): Readonly<Record<string, readonly string[]>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const output: Record<string, string[]> = {};
  for (const [rawKey, rawItems] of Object.entries(value)) {
    const key = rawKey.trim();
    const items = uniqueStrings(rawItems);
    if (key.length > 0 && items !== undefined && items.length > 0) {
      output[key] = [...items];
    }
  }
  return cleanObject(output) as Readonly<Record<string, readonly string[]>>;
}


// --- promotion (from core's contracts/promotion.ts) ---

/** Built-in categories of targets for promotion; subject interfaces also accept custom strings. */
export type PromotionSubjectKind =
  | "memory"
  | "tool"
  | "skill"
  | "organ"
  | "agent"
  | "code"
  | "release"
  | "model_route"
  | "benchmark_evidence"
  | "realtime_session"
  | "artifact"
  | "sandbox_run"
  | "society"
  | "custom";
/**
 * The closed vocabulary of promotion decisions:
 *
 *  - `promote`             - the evidence gate passed; the subject may be promoted.
 *  - `reject`              - the evidence proves the subject is bad; do not promote.
 *  - `keep_trying`         - the evidence is insufficient but benign; another attempt is invited.
 *  - `needs_human`         - the system cannot decide safely; escalate to an operator.
 *  - `oracle_insufficient` - no oracle strong enough to verify the subject exists.
 *  - `quarantine`          - the evidence shows ACTIVE HARM or SUSPICION (not mere insufficiency):
 *                            the subject must be isolated and MUST NOT be retried automatically.
 *                            This is stronger than `keep_trying` (which invites a retry) and
 *                            different from `reject` (which merely blocks this promotion): a
 *                            quarantined subject is presumed dangerous until a human or a
 *                            dedicated release process clears it. Like every non-`promote`
 *                            kind, it NEVER allows promotion. No built-in rule auto-emits
 *                            `quarantine`; it is vocabulary consumers mint deliberately.
 */
export type PromotionDecisionKind = "promote" | "reject" | "keep_trying" | "needs_human" | "oracle_insufficient" | "quarantine";

/**
 * The runtime enumeration of every {@link PromotionDecisionKind}. This is the single list
 * validators must check against - `createPromotionDecision` fail-closes on any kind outside it,
 * and {@link isPromotionDecisionKind} is the reusable guard for untrusted inputs.
 */
export const PROMOTION_DECISION_KINDS: readonly PromotionDecisionKind[] = [
  "promote",
  "reject",
  "keep_trying",
  "needs_human",
  "oracle_insufficient",
  "quarantine"
];

/** Type guard: is `value` one of the known {@link PromotionDecisionKind} values? */
export function isPromotionDecisionKind(value: unknown): value is PromotionDecisionKind {
  return typeof value === "string" && (PROMOTION_DECISION_KINDS as readonly string[]).includes(value);
}

/**
 * How far the effect of promoting a subject reaches. The promotion policy's risk-tier floor rule
 * treats a wider scope as higher risk (see {@link PromotionSubjectInput.blastRadius}). `process` is
 * the narrowest (one runtime), `global` the widest (every deployment).
 */
export type PromotionBlastRadiusScope = "process" | "tenant" | "org" | "global";

/** The runtime enumeration of every {@link PromotionBlastRadiusScope}, widest last. */
export const PROMOTION_BLAST_RADIUS_SCOPES: readonly PromotionBlastRadiusScope[] = ["process", "tenant", "org", "global"];

/** Type guard for {@link PromotionBlastRadiusScope}. */
export function isPromotionBlastRadiusScope(value: unknown): value is PromotionBlastRadiusScope {
  return typeof value === "string" && (PROMOTION_BLAST_RADIUS_SCOPES as readonly string[]).includes(value);
}

/** The blast radius of a promotion: which population a bad promotion could harm. */
export interface PromotionBlastRadius {
  /** Which population a bad promotion could harm, from `process` (narrowest) to `global` (widest). */
  readonly scope: PromotionBlastRadiusScope;
  /** A short description of who is affected. */
  readonly description?: string;
}

/** The runtime trust-tier vocabulary reused for a subject's declared {@link PromotionSubjectInput.riskTier}. */
export const PROMOTION_RISK_TIERS: readonly GroundTruthTrustTier[] = ["strong", "medium", "weak"];

/** Type guard: is `value` a valid risk tier (the reused ground-truth trust-tier vocabulary)? */
export function isPromotionRiskTier(value: unknown): value is GroundTruthTrustTier {
  return typeof value === "string" && (PROMOTION_RISK_TIERS as readonly string[]).includes(value);
}

/**
 * A monitoring obligation recorded on a promotion decision: after a promote, the named `signal`
 * should be watched for `windowMs`. The decision records the obligation; nothing in Omega watches
 * the signal for you.
 */
export interface PromotionMonitorObligation {
  /** How long the post-promotion watch window lasts, in milliseconds (> 0). */
  readonly windowMs: number;
  /** The signal to watch (e.g. an error-rate metric id). */
  readonly signal: string;
}

/**
 * Obligations recorded on a promotion decision: a rollback pointer, a monitoring window, or both.
 * They are validated and stored with the decision; nothing in Omega enforces them.
 */
export interface PromotionObligations {
  /** How to reverse this promotion, if a rollback path is known at decide time. */
  readonly rollbackRef?: string;
  /** A post-promotion monitoring window to watch. */
  readonly monitor?: PromotionMonitorObligation;
}

/** What a promotion decision is about: the subject's kind and id, plus optional references and risk. */
export interface PromotionSubjectInput {
  /** What kind of thing is being promoted, such as `memory`, `tool` or `release`, or your own kind. Must be non-blank. */
  readonly kind: PromotionSubjectKind | string;
  /** The subject's id. Must be non-blank. */
  readonly id: string;
  /** A reference to the subject's content, such as a commit, a path or a URL. Blank is dropped. */
  readonly ref?: string;
  /** The agent process that produced the subject. Stored as given. */
  readonly processRef?: AgentProcessRef;
  /** Artifacts the subject consists of or points at. Stored as given. */
  readonly artifactRefs?: readonly ArtifactRef[];
  /** Memory scopes the subject belongs to or affects. Stored as given. */
  readonly memoryScopeRefs?: readonly OmegaMemoryScopeRef[];
  /** The realtime session the subject came from. Stored as given. */
  readonly realtimeSessionRef?: RealtimeSessionRef;
  /**
   * Declared risk tier for this subject: `strong`, `medium` or `weak`, the ground-truth trust-tier
   * vocabulary. The promotion policy's risk-tier floor rule reads it: it can only raise the required
   * verifier tier, never lower a policy or contract floor. Any other value throws.
   */
  readonly riskTier?: GroundTruthTrustTier;
  /** Declared blast radius for this subject. A wider scope raises the risk-tier floor; an unknown scope throws. */
  readonly blastRadius?: PromotionBlastRadius;
  /** Your own JSON data, stored with the subject. */
  readonly metadata?: JsonObject;
}

/** Promotion target identity with optional content references, declared risk tier, and blast radius. */
export interface PromotionSubject extends Required<Pick<PromotionSubjectInput, "kind" | "id">> {
  readonly ref?: string;
  readonly processRef?: AgentProcessRef;
  readonly artifactRefs?: readonly ArtifactRef[];
  readonly memoryScopeRefs?: readonly OmegaMemoryScopeRef[];
  readonly realtimeSessionRef?: RealtimeSessionRef;
  readonly riskTier?: GroundTruthTrustTier;
  readonly blastRadius?: PromotionBlastRadius;
  readonly metadata?: JsonObject;
}

/** Input to `createPromotionDecision`: the verdict on one subject and the evidence behind it. */
export interface PromotionDecisionInput {
  /** Protocol id stamped on the decision. Leave it unset.
   *
   * @default "omega-promotion-decision/v0" */
  readonly protocol?: typeof OMEGA_PROMOTION_DECISION_PROTOCOL;
  /** The decision's id. When omitted or blank, a fresh `promo_…` id is generated. */
  readonly id?: string;
  /** The verdict: `promote`, `reject`, `keep_trying`, `needs_human`, `oracle_insufficient` or `quarantine`. Any other value throws. */
  readonly decision: PromotionDecisionKind;
  /** What the decision is about. Its `kind` and `id` must be non-blank. */
  readonly subject: PromotionSubjectInput;
  /** When the decision was made, as an ISO-8601 timestamp. Defaults to the current time. */
  readonly decidedAt?: string;
  /** Who or what made the decision. Blank is dropped. */
  readonly decidedBy?: string;
  /** Why the decision was made. Must be non-blank. */
  readonly reason: string;
  /**
   * Verifier receipts behind the decision. A `promote` throws unless there is at least one receipt and
   * every receipt is `passed` or `warning`.
   *
   * @default []
   */
  readonly groundTruthReceipts?: readonly GroundTruthReceipt[];
  /** References to release-evidence receipts. Blanks and duplicates are removed. */
  readonly proofReceiptRefs?: readonly string[];
  /** How to reverse this promotion, when a rollback path is known. Blank is dropped. */
  readonly rollbackRef?: string;
  /** Rollback and monitoring obligations recorded with the decision. A malformed monitor window or blank signal throws. */
  readonly obligations?: PromotionObligations;
  /** Why a candidate won (or missed the bar) against its baseline and bar, for verdict views. */
  readonly candidateVerdict?: PromotionCandidateVerdictInput;
  /** Your own JSON data, stored with the decision. */
  readonly metadata?: JsonObject;
}

/** Recorded promotion verdict with subject, reason, timestamp, receipt bundle, and optional obligations. */
export interface PromotionDecision extends Required<Pick<PromotionDecisionInput, "protocol" | "id" | "decision" | "subject" | "decidedAt" | "reason">> {
  readonly decidedBy?: string;
  readonly groundTruthReceipts: readonly GroundTruthReceipt[];
  readonly proofReceiptRefs?: readonly string[];
  readonly rollbackRef?: string;
  readonly obligations?: PromotionObligations;
  /** Why a candidate won (or missed the bar) against its baseline and bar, when recorded. */
  readonly candidateVerdict?: PromotionCandidateVerdict;
  /** Your own JSON data, stored with the decision. */
  readonly metadata?: JsonObject;
}

/**
 * Normalizes a decision and rejects unknown verdicts or malformed subject risk and obligations.
 * Promotion requires a nonempty receipt bundle with only passed/warning statuses, not full receipt validation.
 */
export function createPromotionDecision(input: PromotionDecisionInput): PromotionDecision {
  const groundTruthReceipts = input.groundTruthReceipts ?? [];
  if (!isPromotionDecisionKind(input.decision)) {
    throw new Error(`PromotionDecision kind must be one of: ${PROMOTION_DECISION_KINDS.join(", ")}.`);
  }
  if (input.decision === "promote" && !groundTruthReceiptsAllowPromotion(groundTruthReceipts)) {
    throw new Error("PromotionDecision cannot promote without at least one passed or warning GroundTruthReceipt and no failed or oracle_insufficient receipt.");
  }
  return cleanObject({
    protocol: input.protocol ?? OMEGA_PROMOTION_DECISION_PROTOCOL,
    id: optionalText(input.id) ?? createId("promo"),
    decision: input.decision,
    subject: normalizePromotionSubject(input.subject),
    decidedAt: optionalText(input.decidedAt) ?? nowIso(),
    decidedBy: optionalText(input.decidedBy),
    reason: requiredText(input.reason, "reason"),
    groundTruthReceipts,
    proofReceiptRefs: uniqueStrings(input.proofReceiptRefs),
    rollbackRef: optionalText(input.rollbackRef),
    obligations: normalizePromotionObligations(input.obligations),
    candidateVerdict: normalizePromotionCandidateVerdict(input.candidateVerdict), metadata: input.metadata
  }) as PromotionDecision;
}

/**
 * Read-side gate over an already-built decision. Only a `promote` kind whose receipt bundle
 * still passes can allow promotion; every other kind - including `quarantine` - never does.
 */
export function promotionDecisionAllowsPromotion(decision: PromotionDecision): boolean {
  return decision.decision === "promote" && groundTruthReceiptsAllowPromotion(decision.groundTruthReceipts);
}

function groundTruthReceiptsAllowPromotion(receipts: readonly GroundTruthReceipt[]): boolean {
  return receipts.length > 0 && receipts.every((receipt) => receipt.status === "passed" || receipt.status === "warning");
}

function normalizePromotionSubject(subject: PromotionSubjectInput): PromotionSubject {
  return cleanObject({
    kind: requiredText(subject.kind, "subject.kind"),
    id: requiredText(subject.id, "subject.id"),
    ref: optionalText(subject.ref),
    processRef: subject.processRef,
    artifactRefs: subject.artifactRefs,
    memoryScopeRefs: subject.memoryScopeRefs,
    realtimeSessionRef: subject.realtimeSessionRef,
    riskTier: normalizeRiskTier(subject.riskTier),
    blastRadius: normalizeBlastRadius(subject.blastRadius),
    metadata: subject.metadata
  }) as PromotionSubject;
}

/** Validate a subject's declared risk tier when present. Throws on any unrecognized value. */
function normalizeRiskTier(value: GroundTruthTrustTier | undefined): GroundTruthTrustTier | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPromotionRiskTier(value)) {
    throw new Error(`subject.riskTier must be one of: ${PROMOTION_RISK_TIERS.join(", ")}.`);
  }
  return value;
}

/** Validate a subject's declared blast radius when present. Throws on a missing/unrecognized scope. */
function normalizeBlastRadius(value: PromotionBlastRadius | undefined): PromotionBlastRadius | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("subject.blastRadius must be an object when present.");
  }
  if (!isPromotionBlastRadiusScope(value.scope)) {
    throw new Error(`subject.blastRadius.scope must be one of: ${PROMOTION_BLAST_RADIUS_SCOPES.join(", ")}.`);
  }
  return cleanObject({ scope: value.scope, description: optionalText(value.description) }) as PromotionBlastRadius;
}

/**
 * Validate rollback / monitoring obligations when present. Throws on a malformed monitor window or
 * signal. Returns undefined when no obligation field is set.
 */
function normalizePromotionObligations(value: PromotionObligations | undefined): PromotionObligations | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("obligations must be an object when present.");
  }
  let monitor: PromotionMonitorObligation | undefined;
  if (value.monitor !== undefined) {
    const candidate = value.monitor;
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
      throw new Error("obligations.monitor must be an object when present.");
    }
    if (typeof candidate.windowMs !== "number" || !Number.isFinite(candidate.windowMs) || candidate.windowMs <= 0) {
      throw new Error("obligations.monitor.windowMs must be a positive finite number.");
    }
    monitor = { windowMs: candidate.windowMs, signal: requiredText(candidate.signal, "obligations.monitor.signal") };
  }
  const normalized = cleanObject({ rollbackRef: optionalText(value.rollbackRef), monitor }) as PromotionObligations;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Baseline candidate identity and score a promotion candidate was compared against. */
export interface PromotionCandidateVerdictBaseline {
  /** Baseline candidate identifier (for example `v0` or a release/candidate id). */
  readonly id: string;
  /** Baseline score on the same evaluation scale as the candidate. */
  readonly score: number;
}

/** Input describing why a candidate won (or did not clear the bar) against its bar and baseline. */
export interface PromotionCandidateVerdictInput {
  /** Candidate identifier (for example `v1`). Must be non-blank. */
  readonly candidateId: string;
  /** Candidate score on the evaluation scale. Must be a finite number. */
  readonly score: number;
  /** Threshold the candidate had to clear (for example `minScore` or `baseline + minImprovement`). Must be a finite number. */
  readonly bar: number;
  /** Optional label for the bar (for example `"minScore"` or `"baseline + minImprovement"`). */
  readonly barLabel?: string;
  /** Baseline candidate and score the candidate was judged against. */
  readonly baseline: PromotionCandidateVerdictBaseline;
  /** Signed improvement over the baseline (`score - baseline.score`). Computed when omitted. */
  readonly delta?: number;
  /** Whether the candidate won against the bar and baseline. */
  readonly won: boolean;
  /** Plain-language explanation of the outcome. When omitted, it is written from the values above. */
  readonly summary?: string;
}

/** Recorded explanation of why a candidate won (or did not clear the bar) against its bar and baseline. */
export interface PromotionCandidateVerdict {
  /** Candidate identifier (for example `v1`). */
  readonly candidateId: string;
  /** Candidate score on the evaluation scale. */
  readonly score: number;
  /** Threshold the candidate had to clear. */
  readonly bar: number;
  /** Optional label for the bar (for example `"minScore"` or `"baseline + minImprovement"`). */
  readonly barLabel?: string;
  /** Baseline candidate and score the candidate was judged against. */
  readonly baseline: PromotionCandidateVerdictBaseline;
  /** Signed improvement over the baseline (`score - baseline.score`). */
  readonly delta: number;
  /** Whether the candidate won against the bar and baseline. */
  readonly won: boolean;
  /** Plain-language explanation of the outcome. */
  readonly summary: string;
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field} must be a finite number.`);
  }
  return value;
}

function roundVerdictDelta(value: number): number {
  const rounded = Number(value.toFixed(6));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** A number for the summary, without binary floating-point noise: 0.1 + 0.2 reads 0.3. */
function verdictNumber(value: number): string {
  return String(Number(value.toPrecision(12)));
}

function formatCandidateVerdictSummary(verdict: {
  readonly candidateId: string;
  readonly score: number;
  readonly bar: number;
  readonly barLabel?: string;
  readonly baseline: PromotionCandidateVerdictBaseline;
  readonly delta: number;
  readonly won: boolean;
}): string {
  const { candidateId, baseline } = verdict;
  // A score that differs from the bar only past the 12th digit is written in full, so the text never shows two equal numbers.
  const exact = verdict.score !== verdict.bar && verdictNumber(verdict.score) === verdictNumber(verdict.bar);
  const score = exact ? String(verdict.score) : verdictNumber(verdict.score);
  const barNumber = exact ? String(verdict.bar) : verdictNumber(verdict.bar);
  const bar = verdict.barLabel !== undefined ? `${barNumber} (${verdict.barLabel})` : barNumber;
  const compared = `(baseline ${baseline.id}: ${verdictNumber(baseline.score)}, delta ${verdict.delta >= 0 ? "+" : ""}${verdictNumber(verdict.delta)})`;
  if (verdict.won) {
    return `Candidate ${candidateId} won with score ${score} against bar ${bar} ${compared}.`;
  }
  if (candidateId === baseline.id) {
    return `Baseline ${baseline.id} was kept with score ${score}; no other candidate was accepted in its place. The bar was ${bar}.`;
  }
  if (verdict.score >= verdict.bar) {
    return `Candidate ${candidateId} was not accepted, although its score ${score} reached bar ${bar} ${compared}.`;
  }
  return `Candidate ${candidateId} did not clear bar ${bar} with score ${score} ${compared}.`;
}

/**
 * Validate and normalize a candidate verdict when present. Throws on missing/blank ids,
 * non-finite numbers, or non-boolean `won`. Synthesizes `delta` and `summary` when omitted.
 */
function normalizePromotionCandidateVerdict(value: PromotionCandidateVerdictInput | undefined): PromotionCandidateVerdict | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("candidateVerdict must be an object when present.");
  }
  const candidateId = requiredText(ownField(value, "candidateId") as string | undefined, "candidateVerdict.candidateId");
  const score = finiteNumber(ownField(value, "score"), "candidateVerdict.score");
  const bar = finiteNumber(ownField(value, "bar"), "candidateVerdict.bar");
  const rawBaseline = ownField(value, "baseline");
  if (typeof rawBaseline !== "object" || rawBaseline === null || Array.isArray(rawBaseline)) {
    throw new Error("candidateVerdict.baseline must be an object.");
  }
  const baseline: PromotionCandidateVerdictBaseline = {
    id: requiredText(ownField(rawBaseline, "id") as string | undefined, "candidateVerdict.baseline.id"),
    score: finiteNumber(ownField(rawBaseline, "score"), "candidateVerdict.baseline.score")
  };
  const rawDelta = ownField(value, "delta");
  const delta = rawDelta === undefined ? roundVerdictDelta(score - baseline.score) : finiteNumber(rawDelta, "candidateVerdict.delta");
  const won = ownField(value, "won");
  if (typeof won !== "boolean") {
    throw new Error("candidateVerdict.won must be a boolean.");
  }
  const rawBarLabel = ownField(value, "barLabel");
  if (rawBarLabel !== undefined && typeof rawBarLabel !== "string") {
    throw new Error("candidateVerdict.barLabel must be a string when present.");
  }
  const barLabel = optionalText(rawBarLabel);
  const rawSummary = ownField(value, "summary");
  if (rawSummary !== undefined && typeof rawSummary !== "string") {
    throw new Error("candidateVerdict.summary must be a string when present.");
  }
  const summary = optionalText(rawSummary) ?? formatCandidateVerdictSummary({
    candidateId,
    score,
    bar,
    ...(barLabel !== undefined ? { barLabel } : {}),
    baseline,
    delta,
    won
  });
  return cleanObject({
    candidateId,
    score,
    bar,
    barLabel,
    baseline,
    delta,
    won,
    summary
  }) as PromotionCandidateVerdict;
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./internal/own-fields.js";
