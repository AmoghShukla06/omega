import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import { SECRET_TEXT_REDACTION_RULES } from "./secret-redaction.js"; import { replaceSecretShape } from "./private-key-blocks.js";
import {
  comparePatchContentDigests,
  indexPatchContentDigests,
  type PatchContentComparison,
  type PatchContentDigestIndex
} from "./patch-content-digest.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-worker-patch-capture/v0` is the product-neutral record for the code
 * changes a delegated terminal/code worker produced during a supervised run.
 *
 * Before this protocol, the delegated-work review -> merge -> rollback fabric
 * operated only on session-record refs, prose findings, and process exit codes:
 * it could not see the actual file mutations a worker made. A patch capture is
 * the defining artifact of a *code* worker. It turns a worker run into a typed,
 * gradeable, reviewable, replayable diff that can be threaded into the existing
 * delegated-work session, code-review receipt, merge reconciliation receipt,
 * and release gates without bloating the delegated-work monolith.
 *
 * The protocol is intentionally transport-neutral. Core stays pure: the git (or
 * file-snapshot) invocation lives in the CLI/sandbox layer, which feeds raw
 * `git status` / `git diff --numstat` / unified-diff text into the pure builders
 * here. That keeps capture logic unit-testable without a real repository and
 * keeps the artifact identical regardless of which worker engine produced it.
 */
export const OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL = "omega-worker-patch-capture/v0" as const;

export const OMEGA_WORKER_PATCH_COMPARISON_PROTOCOL = "omega-worker-patch-comparison/v0" as const;

export const OMEGA_WORKER_PATCH_POLICY_EVAL_PROTOCOL = "omega-worker-patch-policy-eval/v0" as const;

/** Default cap on the stored unified-diff text (bytes). Keeps ledgers bounded. */
export const OMEGA_WORKER_PATCH_CAPTURE_DEFAULT_MAX_DIFF_BYTES = 200_000;

/** Default cap on the number of per-file change records retained. */
export const OMEGA_WORKER_PATCH_CAPTURE_DEFAULT_MAX_FILES = 1_000;

export type OmegaWorkerPatchChangeKind =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "type_changed"
  | "unknown";

export type OmegaWorkerPatchCaptureMethod =
  | "git-working-tree"
  | "git-range"
  | "file-snapshot"
  | "supplied";

export type OmegaWorkerPatchCaptureStatus = "captured" | "empty";

export interface OmegaWorkerPatchFileChange {
  readonly path: string;
  readonly previousPath?: string;
  readonly changeKind: OmegaWorkerPatchChangeKind;
  readonly insertions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly diffOmitted?: boolean;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerPatchCaptureStats {
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly added: number;
  readonly modified: number;
  readonly deleted: number;
  readonly renamed: number;
  readonly binaryFiles: number;
}

export interface OmegaWorkerPatchCapture {
  readonly protocol: typeof OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL;
  readonly captureId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly method: OmegaWorkerPatchCaptureMethod;
  readonly status: OmegaWorkerPatchCaptureStatus;
  readonly workspaceRef?: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly sessionId?: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly worktreeLeaseId?: string;
  readonly files: readonly OmegaWorkerPatchFileChange[];
  readonly stats: OmegaWorkerPatchCaptureStats;
  readonly diff?: string;
  readonly diffTruncated: boolean;
  readonly diffRedacted: boolean;
  readonly diffByteLength: number;
  readonly omittedFiles: number;
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export type OmegaWorkerPatchComparisonStatus = "empty" | "identical" | "compatible" | "diverged";
export type OmegaWorkerPatchFileComparisonStatus = "same" | "base_only" | "candidate_only" | "changed";
/** Verdict of the per-file diff-body comparison. See `patch-content-digest.ts`. */
export type OmegaWorkerPatchFileContentComparison = "same" | "different" | "unverified";
export type OmegaWorkerPatchPolicyEvalStatus = "passed" | "warning" | "blocked";
export type OmegaWorkerPatchRiskLevel = "low" | "medium" | "high" | "critical";
export type OmegaWorkerPatchPolicyFindingSeverity = "info" | "warning" | "blocking";

export interface OmegaWorkerPatchFileComparison {
  readonly path: string;
  readonly status: OmegaWorkerPatchFileComparisonStatus;
  readonly baseChangeKind?: OmegaWorkerPatchChangeKind;
  readonly candidateChangeKind?: OmegaWorkerPatchChangeKind;
  readonly baseInsertions?: number;
  readonly candidateInsertions?: number;
  readonly baseDeletions?: number;
  readonly candidateDeletions?: number;
  readonly baseBinary?: boolean;
  readonly candidateBinary?: boolean;
  /**
   * Whether the two stored diff BODIES for this path were compared, and how it
   * came out. `unverified` means at least one side carried no comparable hunk
   * text (binary, truncated, omitted); it is never evidence of equality.
   * Present for common files only.
   */
  readonly content?: OmegaWorkerPatchFileContentComparison;
  /** sha256 of the base capture's normalized hunk text for this path. */
  readonly baseContentDigest?: string;
  /** sha256 of the candidate capture's normalized hunk text for this path. */
  readonly candidateContentDigest?: string;
}

export interface OmegaWorkerPatchComparisonMetrics {
  readonly baseFiles: number;
  readonly candidateFiles: number;
  readonly commonFiles: number;
  readonly baseOnlyFiles: number;
  readonly candidateOnlyFiles: number;
  readonly identicalFiles: number;
  readonly divergentFiles: number;
  /** Common files whose diff bodies were compared and matched. */
  readonly contentVerifiedFiles: number;
  /** Common files whose diff bodies were compared and differed. */
  readonly contentDivergentFiles: number;
  /**
   * Common files whose diff bodies could NOT be compared. A nonzero count means
   * the comparison cannot claim the two patches are identical, whatever the
   * file-level statistics say.
   */
  readonly contentUnverifiedFiles: number;
  readonly insertionDelta: number;
  readonly deletionDelta: number;
  readonly binaryFileDelta: number;
  readonly overlapRate: number;
}

export interface OmegaWorkerPatchComparison {
  readonly protocol: typeof OMEGA_WORKER_PATCH_COMPARISON_PROTOCOL;
  readonly comparisonId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly status: OmegaWorkerPatchComparisonStatus;
  readonly baseCaptureId: string;
  readonly candidateCaptureId: string;
  readonly baseFingerprint: string;
  readonly candidateFingerprint: string;
  readonly metrics: OmegaWorkerPatchComparisonMetrics;
  readonly files: readonly OmegaWorkerPatchFileComparison[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerPatchPolicyThresholds {
  readonly maxFilesChanged?: number;
  readonly maxInsertions?: number;
  readonly maxDeletions?: number;
  readonly maxBinaryFiles?: number;
  readonly maxOmittedFiles?: number;
  readonly allowDiffTruncated?: boolean;
  readonly allowDiffOmitted?: boolean;
  readonly protectedPathPatterns?: readonly string[];
  readonly warningPathPatterns?: readonly string[];
  readonly maxRiskLevel?: OmegaWorkerPatchRiskLevel;
}

export interface OmegaWorkerPatchPolicyMetrics {
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly binaryFiles: number;
  readonly omittedFiles: number;
  readonly diffByteLength: number;
  readonly diffOmittedFiles: number;
  readonly protectedPathHits: number;
  readonly warningPathHits: number;
}

export interface OmegaWorkerPatchPolicyFinding {
  readonly findingId: string;
  readonly severity: OmegaWorkerPatchPolicyFindingSeverity;
  readonly kind: string;
  readonly summary: string;
  readonly paths?: readonly string[];
  readonly threshold?: number;
  readonly observed?: number;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerPatchPolicyEval {
  readonly protocol: typeof OMEGA_WORKER_PATCH_POLICY_EVAL_PROTOCOL;
  readonly evalId: string;
  readonly fingerprint: string;
  readonly evaluatedAt: string;
  readonly status: OmegaWorkerPatchPolicyEvalStatus;
  readonly riskLevel: OmegaWorkerPatchRiskLevel;
  readonly captureId: string;
  readonly captureFingerprint: string;
  readonly policy: OmegaWorkerPatchPolicyThresholds;
  readonly metrics: OmegaWorkerPatchPolicyMetrics;
  readonly findings: readonly OmegaWorkerPatchPolicyFinding[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaWorkerPatchFileChangeInput {
  readonly path: string;
  readonly previousPath?: string;
  readonly changeKind?: OmegaWorkerPatchChangeKind;
  readonly insertions?: number;
  readonly deletions?: number;
  readonly binary?: boolean;
  readonly diffOmitted?: boolean;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaWorkerPatchCaptureInput {
  readonly captureId?: string;
  readonly createdAt?: string;
  readonly method?: OmegaWorkerPatchCaptureMethod;
  readonly workspaceRef?: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly sessionId?: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly worktreeLeaseId?: string;
  readonly files?: readonly CreateOmegaWorkerPatchFileChangeInput[];
  readonly diff?: string;
  readonly maxDiffBytes?: number;
  readonly maxFiles?: number;
  /** Mask common secret patterns in the stored diff. Defaults to true (safe-by-default). */
  readonly redactSecrets?: boolean;
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaWorkerPatchCaptureFromGitInput {
  readonly captureId?: string;
  readonly createdAt?: string;
  readonly method?: OmegaWorkerPatchCaptureMethod;
  readonly workspaceRef?: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly sessionId?: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly worktreeLeaseId?: string;
  /** Raw `git status --porcelain=v1 -uall` output, if collected. */
  readonly statusPorcelain?: string;
  /** Raw `git diff --numstat` output (tracked, and/or untracked via --no-index). */
  readonly numstat?: string;
  /** Concatenated unified diff text. */
  readonly diffText?: string;
  readonly maxDiffBytes?: number;
  readonly maxFiles?: number;
  readonly redactSecrets?: boolean;
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface CompareOmegaWorkerPatchCapturesOptions {
  readonly comparisonId?: string;
  readonly createdAt?: string;
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface EvaluateOmegaWorkerPatchPolicyOptions {
  readonly evalId?: string;
  readonly evaluatedAt?: string;
  readonly policy?: OmegaWorkerPatchPolicyThresholds;
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export const OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS: Required<OmegaWorkerPatchPolicyThresholds> = {
  maxFilesChanged: 25,
  maxInsertions: 1_000,
  maxDeletions: 500,
  maxBinaryFiles: 0,
  maxOmittedFiles: 0,
  allowDiffTruncated: false,
  allowDiffOmitted: false,
  protectedPathPatterns: [
    ".env",
    ".env.*",
    "**/.env",
    "**/.env.*",
    "**/secrets/**",
    "**/credentials/**",
    "**/*.pem",
    "**/*.key"
  ],
  warningPathPatterns: [
    "package.json",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "Dockerfile",
    "docker-compose.yml",
    "**/*.lock"
  ],
  maxRiskLevel: "high"
};

const PATCH_RISK_ORDER: Record<OmegaWorkerPatchRiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3
};

interface ParsedNumstatEntry {
  readonly path: string;
  readonly previousPath?: string;
  readonly insertions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

interface ParsedStatusEntry {
  readonly path: string;
  readonly previousPath?: string;
  readonly changeKind: OmegaWorkerPatchChangeKind;
}

const ZERO_STATS: OmegaWorkerPatchCaptureStats = {
  filesChanged: 0,
  insertions: 0,
  deletions: 0,
  added: 0,
  modified: 0,
  deleted: 0,
  renamed: 0,
  binaryFiles: 0
};

/**
 * Build a patch capture from already-normalized file changes plus an optional
 * unified diff. Applies file and diff-byte caps and records what was dropped so
 * a truncated capture never silently looks complete.
 */
export function createOmegaWorkerPatchCapture(
  input: CreateOmegaWorkerPatchCaptureInput
): OmegaWorkerPatchCapture {
  const createdAt = input.createdAt ?? nowIso();
  const method = input.method ?? "supplied";
  const maxFiles = normalizePositiveInt(input.maxFiles, OMEGA_WORKER_PATCH_CAPTURE_DEFAULT_MAX_FILES);
  const maxDiffBytes = normalizePositiveInt(input.maxDiffBytes, OMEGA_WORKER_PATCH_CAPTURE_DEFAULT_MAX_DIFF_BYTES);

  const allFiles = (input.files ?? []).map(normalizeFileChange);
  const retainedFiles = allFiles.slice(0, maxFiles);
  const omittedFiles = allFiles.length - retainedFiles.length;
  const stats = computeStats(allFiles);

  // Safe-by-default: mask common secret patterns in the stored diff before any
  // caps or persistence, since the diff flows into the ledger and release evidence.
  const rawDiff = optionalText(input.diff);
  let diffRedacted = false;
  let working = rawDiff;
  if (working !== undefined && input.redactSecrets !== false) {
    const result = redactPatchDiffSecrets(working);
    working = result.text;
    diffRedacted = result.redacted;
  }
  let diff: string | undefined = working;
  let diffTruncated = false;
  if (working !== undefined && Buffer.byteLength(working, "utf8") > maxDiffBytes) {
    diff = truncateToBytes(working, maxDiffBytes);
    diffTruncated = true;
  }
  const diffByteLength = diff !== undefined ? Buffer.byteLength(diff, "utf8") : 0;
  const status: OmegaWorkerPatchCaptureStatus = allFiles.length > 0 ? "captured" : "empty";

  const shape = cleanObject({
    protocol: OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL,
    createdAt,
    method,
    status,
    workspaceRef: optionalText(input.workspaceRef),
    baseRef: optionalText(input.baseRef),
    headRef: optionalText(input.headRef),
    sessionId: optionalText(input.sessionId),
    planId: optionalText(input.planId),
    workItemId: optionalText(input.workItemId),
    worktreeLeaseId: optionalText(input.worktreeLeaseId),
    files: retainedFiles,
    stats,
    diff,
    diffTruncated,
    diffRedacted,
    diffByteLength,
    omittedFiles: omittedFiles > 0 ? omittedFiles : 0,
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    summary: optionalText(input.summary) ?? defaultSummary(method, status, stats, diffTruncated, omittedFiles),
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject({
    ...shape,
    captureId: input.captureId ?? `worker-patch-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaWorkerPatchCapture;
}

/**
 * Build a patch capture from raw git output. `git status --porcelain` is the
 * authoritative change-kind source (it distinguishes added/deleted/renamed and
 * surfaces untracked files); `git diff --numstat` supplies line counts and
 * binary detection. The two are merged by path so a worker's complete working
 * tree change set is captured even when a file is added or deleted.
 */
export function createOmegaWorkerPatchCaptureFromGit(
  input: CreateOmegaWorkerPatchCaptureFromGitInput
): OmegaWorkerPatchCapture {
  const statusEntries = input.statusPorcelain !== undefined ? parseGitStatusPorcelain(input.statusPorcelain) : [];
  const numstatEntries = input.numstat !== undefined ? parseGitNumstat(input.numstat) : [];
  const files = mergeGitFileChanges(statusEntries, numstatEntries);
  // cleanObject strips undefined keys so the call satisfies exactOptionalPropertyTypes.
  return createOmegaWorkerPatchCapture(cleanObject<CreateOmegaWorkerPatchCaptureInput>({
    captureId: input.captureId,
    createdAt: input.createdAt,
    method: input.method ?? "git-working-tree",
    workspaceRef: input.workspaceRef,
    baseRef: input.baseRef,
    headRef: input.headRef,
    sessionId: input.sessionId,
    planId: input.planId,
    workItemId: input.workItemId,
    worktreeLeaseId: input.worktreeLeaseId,
    files,
    diff: input.diffText,
    maxDiffBytes: input.maxDiffBytes,
    maxFiles: input.maxFiles,
    redactSecrets: input.redactSecrets,
    evidenceRefs: input.evidenceRefs,
    summary: input.summary,
    metadata: input.metadata
  }));
}

/**
 * Parse `git diff --numstat` output. Handles binary markers (`-\t-`) and rename
 * forms (`old => new` and the brace form `pre{old => new}post`).
 */
export function parseGitNumstat(text: string): ParsedNumstatEntry[] {
  const entries: ParsedNumstatEntry[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim().length === 0) {
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 3) {
      continue;
    }
    const insRaw = parts[0]!.trim();
    const delRaw = parts[1]!.trim();
    const pathField = parts.slice(2).join("\t").trim();
    const binary = insRaw === "-" || delRaw === "-";
    const insertions = binary ? 0 : parseNonNegativeInt(insRaw);
    const deletions = binary ? 0 : parseNonNegativeInt(delRaw);
    const { path, previousPath } = parseRenamePathField(pathField);
    entries.push(cleanObject({ path, previousPath, insertions, deletions, binary }) as unknown as ParsedNumstatEntry);
  }
  return entries;
}

/**
 * Parse `git status --porcelain=v1` output into change kinds. Untracked entries
 * (`??`) become `added`; rename entries (`R  old -> new`) preserve `previousPath`.
 */
export function parseGitStatusPorcelain(text: string): ParsedStatusEntry[] {
  const entries: ParsedStatusEntry[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.length < 3) {
      continue;
    }
    const xy = line.slice(0, 2);
    const rest = line.slice(3);
    if (xy === "??") {
      entries.push({ path: unquoteGitPath(rest), changeKind: "added" });
      continue;
    }
    const code = (xy[0] !== " " && xy[0] !== undefined ? xy[0] : xy[1]) ?? " ";
    if (code === "R" || code === "C") {
      const { path, previousPath } = parseArrowRename(rest);
      entries.push(cleanObject({
        path,
        previousPath,
        changeKind: code === "R" ? "renamed" : "copied"
      }) as unknown as ParsedStatusEntry);
      continue;
    }
    entries.push({ path: unquoteGitPath(rest), changeKind: changeKindFromStatusCode(code) });
  }
  return entries;
}

export function omegaWorkerPatchCaptureToJson(capture: OmegaWorkerPatchCapture): JsonObject {
  return cleanObject(capture);
}

export function summarizeOmegaWorkerPatchCapture(capture: OmegaWorkerPatchCapture): JsonObject {
  return cleanObject({
    protocol: capture.protocol,
    captureId: capture.captureId,
    method: capture.method,
    status: capture.status,
    sessionId: capture.sessionId,
    baseRef: capture.baseRef,
    headRef: capture.headRef,
    filesChanged: capture.stats.filesChanged,
    insertions: capture.stats.insertions,
    deletions: capture.stats.deletions,
    binaryFiles: capture.stats.binaryFiles,
    diffTruncated: capture.diffTruncated,
    diffRedacted: capture.diffRedacted,
    omittedFiles: capture.omittedFiles,
    hasDiff: capture.diff !== undefined
  });
}

export function compareOmegaWorkerPatchCaptures(
  base: OmegaWorkerPatchCapture,
  candidate: OmegaWorkerPatchCapture,
  options: CompareOmegaWorkerPatchCapturesOptions = {}
): OmegaWorkerPatchComparison {
  const createdAt = options.createdAt ?? nowIso();
  // A truncated diff's last section is a prefix, not a change: it is reported
  // unverified rather than digested, so two patches cut at the same byte cannot
  // pass an equality check on their shared head.
  const baseContent = indexPatchContentDigests(base.diff, { truncated: base.diffTruncated });
  const candidateContent = indexPatchContentDigests(candidate.diff, { truncated: candidate.diffTruncated });
  const files = comparePatchFiles(base.files, candidate.files, baseContent, candidateContent);
  const metrics = patchComparisonMetrics(base, candidate, files);
  const status = patchComparisonStatus(base, candidate, metrics);
  const evidenceRefs = uniqueStrings([
    `omega://worker-patch-captures/${base.captureId}`,
    `omega://worker-patch-captures/${candidate.captureId}`,
    ...base.evidenceRefs,
    ...candidate.evidenceRefs,
    ...(options.evidenceRefs ?? [])
  ]);
  const shape = cleanObject({
    protocol: OMEGA_WORKER_PATCH_COMPARISON_PROTOCOL,
    createdAt,
    status,
    baseCaptureId: base.captureId,
    candidateCaptureId: candidate.captureId,
    baseFingerprint: base.fingerprint,
    candidateFingerprint: candidate.fingerprint,
    metrics,
    files,
    evidenceRefs,
    summary: optionalText(options.summary) ?? defaultComparisonSummary(status, metrics),
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject({
    ...shape,
    comparisonId: options.comparisonId ?? `worker-patch-comparison-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaWorkerPatchComparison;
}

export function summarizeOmegaWorkerPatchComparison(comparison: OmegaWorkerPatchComparison): JsonObject {
  return cleanObject({
    protocol: comparison.protocol,
    comparisonId: comparison.comparisonId,
    status: comparison.status,
    baseCaptureId: comparison.baseCaptureId,
    candidateCaptureId: comparison.candidateCaptureId,
    commonFiles: comparison.metrics.commonFiles,
    baseOnlyFiles: comparison.metrics.baseOnlyFiles,
    candidateOnlyFiles: comparison.metrics.candidateOnlyFiles,
    divergentFiles: comparison.metrics.divergentFiles,
    contentDivergentFiles: comparison.metrics.contentDivergentFiles,
    contentUnverifiedFiles: comparison.metrics.contentUnverifiedFiles,
    insertionDelta: comparison.metrics.insertionDelta,
    deletionDelta: comparison.metrics.deletionDelta,
    overlapRate: comparison.metrics.overlapRate,
    evidenceRefs: comparison.evidenceRefs.length
  });
}

export function evaluateOmegaWorkerPatchPolicy(
  capture: OmegaWorkerPatchCapture,
  options: EvaluateOmegaWorkerPatchPolicyOptions = {}
): OmegaWorkerPatchPolicyEval {
  const evaluatedAt = options.evaluatedAt ?? nowIso();
  const policy = normalizePatchPolicy(options.policy);
  const metrics = patchPolicyMetrics(capture, policy);
  let findings = patchPolicyFindings(capture, policy, metrics);
  const riskBeforeRiskCap = patchPolicyRiskLevel(findings);
  if (PATCH_RISK_ORDER[riskBeforeRiskCap] > PATCH_RISK_ORDER[policy.maxRiskLevel]) {
    findings = [
      ...findings,
      patchPolicyFinding({
        kind: "risk_level_threshold",
        severity: "blocking",
        summary: `Patch risk ${riskBeforeRiskCap} exceeds max allowed risk ${policy.maxRiskLevel}.`,
        metadata: { maxRiskLevel: policy.maxRiskLevel, observedRiskLevel: riskBeforeRiskCap }
      })
    ];
  }
  const status = patchPolicyStatus(findings);
  const riskLevel = patchPolicyRiskLevel(findings);
  const evidenceRefs = uniqueStrings([
    `omega://worker-patch-captures/${capture.captureId}`,
    ...capture.evidenceRefs,
    ...(options.evidenceRefs ?? [])
  ]);
  const shape = cleanObject({
    protocol: OMEGA_WORKER_PATCH_POLICY_EVAL_PROTOCOL,
    evaluatedAt,
    status,
    riskLevel,
    captureId: capture.captureId,
    captureFingerprint: capture.fingerprint,
    policy,
    metrics,
    findings,
    evidenceRefs,
    summary: optionalText(options.summary) ?? defaultPatchPolicyEvalSummary(status, riskLevel, metrics, findings),
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject({
    ...shape,
    evalId: options.evalId ?? `worker-patch-policy-eval-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaWorkerPatchPolicyEval;
}

export function summarizeOmegaWorkerPatchPolicyEval(evalResult: OmegaWorkerPatchPolicyEval): JsonObject {
  return cleanObject({
    protocol: evalResult.protocol,
    evalId: evalResult.evalId,
    status: evalResult.status,
    riskLevel: evalResult.riskLevel,
    captureId: evalResult.captureId,
    filesChanged: evalResult.metrics.filesChanged,
    insertions: evalResult.metrics.insertions,
    deletions: evalResult.metrics.deletions,
    binaryFiles: evalResult.metrics.binaryFiles,
    omittedFiles: evalResult.metrics.omittedFiles,
    diffOmittedFiles: evalResult.metrics.diffOmittedFiles,
    protectedPathHits: evalResult.metrics.protectedPathHits,
    warningPathHits: evalResult.metrics.warningPathHits,
    findings: evalResult.findings.length,
    evidenceRefs: evalResult.evidenceRefs.length
  });
}

export function isOmegaWorkerPatchCapture(value: unknown): value is OmegaWorkerPatchCapture {
  return isJsonObject(value)
    && value.protocol === OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL
    && typeof value.captureId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.method === "string"
    && typeof value.status === "string"
    && Array.isArray(value.files)
    && isJsonObject(value.stats)
    && typeof value.diffTruncated === "boolean";
}

export function isOmegaWorkerPatchComparison(value: unknown): value is OmegaWorkerPatchComparison {
  return isJsonObject(value)
    && value.protocol === OMEGA_WORKER_PATCH_COMPARISON_PROTOCOL
    && typeof value.comparisonId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.status === "string"
    && typeof value.baseCaptureId === "string"
    && typeof value.candidateCaptureId === "string"
    && isJsonObject(value.metrics)
    && Array.isArray(value.files);
}

export function isOmegaWorkerPatchPolicyEval(value: unknown): value is OmegaWorkerPatchPolicyEval {
  return isJsonObject(value)
    && value.protocol === OMEGA_WORKER_PATCH_POLICY_EVAL_PROTOCOL
    && typeof value.evalId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.evaluatedAt === "string"
    && typeof value.status === "string"
    && typeof value.riskLevel === "string"
    && typeof value.captureId === "string"
    && typeof value.captureFingerprint === "string"
    && isJsonObject(value.policy)
    && isJsonObject(value.metrics)
    && Array.isArray(value.findings);
}

export function parseOmegaWorkerPatchCapture(value: unknown): OmegaWorkerPatchCapture {
  if (!isOmegaWorkerPatchCapture(value)) {
    throw new Error("Value is not an omega-worker-patch-capture/v0 artifact.");
  }
  return value;
}

export function parseOmegaWorkerPatchComparison(value: unknown): OmegaWorkerPatchComparison {
  if (!isOmegaWorkerPatchComparison(value)) {
    throw new Error("Value is not an omega-worker-patch-comparison/v0 artifact.");
  }
  return value;
}

export function parseOmegaWorkerPatchPolicyEval(value: unknown): OmegaWorkerPatchPolicyEval {
  if (!isOmegaWorkerPatchPolicyEval(value)) {
    throw new Error("Value is not an omega-worker-patch-policy-eval/v0 artifact.");
  }
  return value;
}

// --- internal helpers (mirrors the per-file convention in delegated-work.ts) ---

function comparePatchFiles(
  baseFiles: readonly OmegaWorkerPatchFileChange[],
  candidateFiles: readonly OmegaWorkerPatchFileChange[],
  baseContent: PatchContentDigestIndex,
  candidateContent: PatchContentDigestIndex
): OmegaWorkerPatchFileComparison[] {
  const baseByPath = new Map(baseFiles.map((file) => [file.path, file]));
  const candidateByPath = new Map(candidateFiles.map((file) => [file.path, file]));
  const paths = Array.from(new Set([...baseByPath.keys(), ...candidateByPath.keys()])).sort();
  return paths.map((path) => {
    const base = baseByPath.get(path);
    const candidate = candidateByPath.get(path);
    // Content is a property of a COMMON file: a base-only or candidate-only path
    // has nothing to compare against and is already divergence by presence.
    const content: PatchContentComparison | undefined = base !== undefined && candidate !== undefined
      ? comparePatchContentDigests(baseContent, candidateContent, path)
      : undefined;
    const status = patchFileComparisonStatus(base, candidate, content);
    return cleanObject({
      path,
      status,
      baseChangeKind: base?.changeKind,
      candidateChangeKind: candidate?.changeKind,
      baseInsertions: base?.insertions,
      candidateInsertions: candidate?.insertions,
      baseDeletions: base?.deletions,
      candidateDeletions: candidate?.deletions,
      baseBinary: base?.binary,
      candidateBinary: candidate?.binary,
      content,
      baseContentDigest: base !== undefined ? baseContent.digests.get(path) : undefined,
      candidateContentDigest: candidate !== undefined ? candidateContent.digests.get(path) : undefined
    }) as unknown as OmegaWorkerPatchFileComparison;
  });
}

function patchFileComparisonStatus(
  base: OmegaWorkerPatchFileChange | undefined,
  candidate: OmegaWorkerPatchFileChange | undefined,
  content: PatchContentComparison | undefined
): OmegaWorkerPatchFileComparisonStatus {
  if (base === undefined) {
    return "candidate_only";
  }
  if (candidate === undefined) {
    return "base_only";
  }
  // The diff bodies outrank the counts: two patches that touch the same path with
  // the same insertion/deletion totals but add DIFFERENT text are changed, not same.
  if (content === "different") {
    return "changed";
  }
  return base.changeKind === candidate.changeKind &&
    base.insertions === candidate.insertions &&
    base.deletions === candidate.deletions &&
    base.binary === candidate.binary &&
    base.previousPath === candidate.previousPath
    ? "same"
    : "changed";
}

function patchComparisonMetrics(
  base: OmegaWorkerPatchCapture,
  candidate: OmegaWorkerPatchCapture,
  files: readonly OmegaWorkerPatchFileComparison[]
): OmegaWorkerPatchComparisonMetrics {
  const commonFiles = files.filter((file) => file.status === "same" || file.status === "changed").length;
  const baseOnlyFiles = files.filter((file) => file.status === "base_only").length;
  const candidateOnlyFiles = files.filter((file) => file.status === "candidate_only").length;
  const identicalFiles = files.filter((file) => file.status === "same").length;
  const divergentFiles = files.filter((file) => file.status === "changed").length;
  const contentVerifiedFiles = files.filter((file) => file.content === "same").length;
  const contentDivergentFiles = files.filter((file) => file.content === "different").length;
  const contentUnverifiedFiles = files.filter((file) => file.content === "unverified").length;
  const unionFiles = Math.max(1, files.length);
  return {
    baseFiles: base.stats.filesChanged,
    candidateFiles: candidate.stats.filesChanged,
    commonFiles,
    baseOnlyFiles,
    candidateOnlyFiles,
    identicalFiles,
    divergentFiles,
    contentVerifiedFiles,
    contentDivergentFiles,
    contentUnverifiedFiles,
    insertionDelta: candidate.stats.insertions - base.stats.insertions,
    deletionDelta: candidate.stats.deletions - base.stats.deletions,
    binaryFileDelta: candidate.stats.binaryFiles - base.stats.binaryFiles,
    overlapRate: roundRatio(commonFiles / unionFiles)
  };
}

function patchComparisonStatus(
  base: OmegaWorkerPatchCapture,
  candidate: OmegaWorkerPatchCapture,
  metrics: OmegaWorkerPatchComparisonMetrics
): OmegaWorkerPatchComparisonStatus {
  if (base.stats.filesChanged === 0 && candidate.stats.filesChanged === 0) {
    return "empty";
  }
  if (metrics.baseOnlyFiles === 0 &&
    metrics.candidateOnlyFiles === 0 &&
    metrics.divergentFiles === 0 &&
    metrics.insertionDelta === 0 &&
    metrics.deletionDelta === 0 &&
    metrics.binaryFileDelta === 0 &&
    // "identical" is a claim about CONTENT. A common file whose diff body could
    // not be read leaves that claim unproven, so the comparison degrades to
    // "compatible" (statistics agree) rather than asserting equality.
    metrics.contentUnverifiedFiles === 0) {
    return "identical";
  }
  return metrics.divergentFiles > 0 ? "diverged" : "compatible";
}

function defaultComparisonSummary(
  status: OmegaWorkerPatchComparisonStatus,
  metrics: OmegaWorkerPatchComparisonMetrics
): string {
  const content = metrics.contentDivergentFiles > 0
    ? ` ${metrics.contentDivergentFiles} file${metrics.contentDivergentFiles === 1 ? "" : "s"} differ in patch content.`
    : metrics.contentUnverifiedFiles > 0
      ? ` ${metrics.contentUnverifiedFiles} common file${metrics.contentUnverifiedFiles === 1 ? "" : "s"} carried no comparable diff body (content unverified).`
      : "";
  return `${status}: ${metrics.commonFiles} common file${metrics.commonFiles === 1 ? "" : "s"}, ${metrics.divergentFiles} divergent file${metrics.divergentFiles === 1 ? "" : "s"}, ${metrics.baseOnlyFiles} base-only, ${metrics.candidateOnlyFiles} candidate-only; delta +${metrics.insertionDelta}/-${metrics.deletionDelta}.${content}`;
}

function normalizePatchPolicy(policy: OmegaWorkerPatchPolicyThresholds | undefined): Required<OmegaWorkerPatchPolicyThresholds> {
  return {
    maxFilesChanged: normalizeNonNegativeThreshold(policy?.maxFilesChanged, OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS.maxFilesChanged),
    maxInsertions: normalizeNonNegativeThreshold(policy?.maxInsertions, OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS.maxInsertions),
    maxDeletions: normalizeNonNegativeThreshold(policy?.maxDeletions, OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS.maxDeletions),
    maxBinaryFiles: normalizeNonNegativeThreshold(policy?.maxBinaryFiles, OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS.maxBinaryFiles),
    maxOmittedFiles: normalizeNonNegativeThreshold(policy?.maxOmittedFiles, OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS.maxOmittedFiles),
    allowDiffTruncated: policy?.allowDiffTruncated ?? OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS.allowDiffTruncated,
    allowDiffOmitted: policy?.allowDiffOmitted ?? OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS.allowDiffOmitted,
    protectedPathPatterns: uniqueStrings(policy?.protectedPathPatterns ?? OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS.protectedPathPatterns),
    warningPathPatterns: uniqueStrings(policy?.warningPathPatterns ?? OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS.warningPathPatterns),
    maxRiskLevel: policy?.maxRiskLevel ?? OMEGA_WORKER_PATCH_POLICY_DEFAULT_THRESHOLDS.maxRiskLevel
  };
}

function patchPolicyMetrics(
  capture: OmegaWorkerPatchCapture,
  policy: Required<OmegaWorkerPatchPolicyThresholds>
): OmegaWorkerPatchPolicyMetrics {
  const protectedPaths = matchingPatchPaths(capture, policy.protectedPathPatterns);
  const warningPaths = matchingPatchPaths(capture, policy.warningPathPatterns);
  return {
    filesChanged: capture.stats.filesChanged,
    insertions: capture.stats.insertions,
    deletions: capture.stats.deletions,
    binaryFiles: capture.stats.binaryFiles,
    omittedFiles: capture.omittedFiles,
    diffByteLength: capture.diffByteLength,
    diffOmittedFiles: capture.files.filter((file) => file.diffOmitted === true).length,
    protectedPathHits: protectedPaths.length,
    warningPathHits: warningPaths.length
  };
}

function patchPolicyFindings(
  capture: OmegaWorkerPatchCapture,
  policy: Required<OmegaWorkerPatchPolicyThresholds>,
  metrics: OmegaWorkerPatchPolicyMetrics
): OmegaWorkerPatchPolicyFinding[] {
  const findings: OmegaWorkerPatchPolicyFinding[] = [];
  if (capture.status === "empty") {
    findings.push(patchPolicyFinding({
      kind: "empty_patch",
      severity: "info",
      summary: "Patch capture is empty; no file mutation risk detected."
    }));
  }
  addThresholdFinding(findings, "files_changed_threshold", "Changed files", metrics.filesChanged, policy.maxFilesChanged);
  addThresholdFinding(findings, "insertions_threshold", "Insertions", metrics.insertions, policy.maxInsertions);
  addThresholdFinding(findings, "deletions_threshold", "Deletions", metrics.deletions, policy.maxDeletions);
  addThresholdFinding(findings, "binary_files_threshold", "Binary files", metrics.binaryFiles, policy.maxBinaryFiles);
  addThresholdFinding(findings, "omitted_files_threshold", "Omitted files", metrics.omittedFiles, policy.maxOmittedFiles);
  if (capture.diffTruncated && !policy.allowDiffTruncated) {
    findings.push(patchPolicyFinding({
      kind: "diff_truncated",
      severity: "blocking",
      summary: "Patch diff was truncated, so the full mutation is not reviewable.",
      observed: 1,
      threshold: 0
    }));
  }
  if (metrics.diffOmittedFiles > 0 && !policy.allowDiffOmitted) {
    findings.push(patchPolicyFinding({
      kind: "diff_omitted",
      severity: "blocking",
      summary: `${metrics.diffOmittedFiles} changed file${metrics.diffOmittedFiles === 1 ? "" : "s"} omitted diff detail.`,
      observed: metrics.diffOmittedFiles,
      threshold: 0
    }));
  }
  const protectedPaths = matchingPatchPaths(capture, policy.protectedPathPatterns);
  if (protectedPaths.length > 0) {
    findings.push(patchPolicyFinding({
      kind: "protected_path_changed",
      severity: "blocking",
      summary: `Patch touched protected path${protectedPaths.length === 1 ? "" : "s"}: ${protectedPaths.join(", ")}.`,
      paths: protectedPaths,
      observed: protectedPaths.length,
      threshold: 0
    }));
  }
  const warningPaths = matchingPatchPaths(capture, policy.warningPathPatterns).filter((path) => !protectedPaths.includes(path));
  if (warningPaths.length > 0) {
    findings.push(patchPolicyFinding({
      kind: "warning_path_changed",
      severity: "warning",
      summary: `Patch touched review-sensitive path${warningPaths.length === 1 ? "" : "s"}: ${warningPaths.join(", ")}.`,
      paths: warningPaths,
      observed: warningPaths.length
    }));
  }
  return findings;
}

function addThresholdFinding(
  findings: OmegaWorkerPatchPolicyFinding[],
  kind: string,
  label: string,
  observed: number,
  threshold: number
): void {
  if (observed > threshold) {
    findings.push(patchPolicyFinding({
      kind,
      severity: "blocking",
      summary: `${label} ${observed} exceeds policy threshold ${threshold}.`,
      observed,
      threshold
    }));
  }
}

function patchPolicyFinding(input: Omit<OmegaWorkerPatchPolicyFinding, "findingId">): OmegaWorkerPatchPolicyFinding {
  const shape = cleanObject(input);
  const fingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject({
    findingId: `worker-patch-policy-finding-${fingerprint.slice(0, 12)}`,
    ...shape
  }) as unknown as OmegaWorkerPatchPolicyFinding;
}

function patchPolicyStatus(findings: readonly OmegaWorkerPatchPolicyFinding[]): OmegaWorkerPatchPolicyEvalStatus {
  if (findings.some((finding) => finding.severity === "blocking")) {
    return "blocked";
  }
  if (findings.some((finding) => finding.severity === "warning")) {
    return "warning";
  }
  return "passed";
}

function patchPolicyRiskLevel(findings: readonly OmegaWorkerPatchPolicyFinding[]): OmegaWorkerPatchRiskLevel {
  if (findings.some((finding) => finding.kind === "protected_path_changed" || finding.kind === "diff_truncated")) {
    return "critical";
  }
  if (findings.some((finding) => finding.severity === "blocking")) {
    return "high";
  }
  if (findings.some((finding) => finding.severity === "warning")) {
    return "medium";
  }
  return "low";
}

function defaultPatchPolicyEvalSummary(
  status: OmegaWorkerPatchPolicyEvalStatus,
  riskLevel: OmegaWorkerPatchRiskLevel,
  metrics: OmegaWorkerPatchPolicyMetrics,
  findings: readonly OmegaWorkerPatchPolicyFinding[]
): string {
  return `${status}: ${riskLevel} patch risk across ${metrics.filesChanged} file${metrics.filesChanged === 1 ? "" : "s"}, +${metrics.insertions}/-${metrics.deletions}, ${findings.length} finding${findings.length === 1 ? "" : "s"}.`;
}

function matchingPatchPaths(capture: OmegaWorkerPatchCapture, rules: readonly string[]): string[] {
  const paths = new Set<string>();
  for (const file of capture.files) {
    if (rules.some((rule) => matchesPathRule(rule, file.path))) {
      paths.add(file.path);
    }
    if (file.previousPath !== undefined && rules.some((rule) => matchesPathRule(rule, file.previousPath!))) {
      paths.add(file.previousPath);
    }
  }
  return Array.from(paths).sort();
}

function matchesPathRule(rule: string, filePath: string): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("re:")) {
    try {
      return new RegExp(trimmed.slice(3)).test(filePath);
    } catch {
      return false;
    }
  }
  if (trimmed === filePath) return true;
  if (!trimmed.includes("*")) return false;
  const pattern = new RegExp(`^${escapeRegExp(trimmed).replace(/\\\*\\\*/g, ".*").replace(/\\\*/g, "[^/]*")}$`, "s");
  return pattern.test(filePath);
}

function normalizeFileChange(input: CreateOmegaWorkerPatchFileChangeInput): OmegaWorkerPatchFileChange {
  const binary = input.binary === true;
  return cleanObject({
    path: input.path.trim(),
    previousPath: optionalText(input.previousPath),
    changeKind: input.changeKind ?? "modified",
    insertions: binary ? 0 : Math.max(0, Math.floor(input.insertions ?? 0)),
    deletions: binary ? 0 : Math.max(0, Math.floor(input.deletions ?? 0)),
    binary,
    diffOmitted: input.diffOmitted === true ? true : undefined,
    metadata: input.metadata
  }) as unknown as OmegaWorkerPatchFileChange;
}

function computeStats(files: readonly OmegaWorkerPatchFileChange[]): OmegaWorkerPatchCaptureStats {
  if (files.length === 0) {
    return ZERO_STATS;
  }
  let insertions = 0;
  let deletions = 0;
  let added = 0;
  let modified = 0;
  let deleted = 0;
  let renamed = 0;
  let binaryFiles = 0;
  for (const file of files) {
    insertions += file.insertions;
    deletions += file.deletions;
    if (file.binary) {
      binaryFiles += 1;
    }
    switch (file.changeKind) {
      case "added":
        added += 1;
        break;
      case "deleted":
        deleted += 1;
        break;
      case "renamed":
      case "copied":
        renamed += 1;
        break;
      default:
        modified += 1;
        break;
    }
  }
  return { filesChanged: files.length, insertions, deletions, added, modified, deleted, renamed, binaryFiles };
}

function mergeGitFileChanges(
  statusEntries: readonly ParsedStatusEntry[],
  numstatEntries: readonly ParsedNumstatEntry[]
): CreateOmegaWorkerPatchFileChangeInput[] {
  const byPath = new Map<string, CreateOmegaWorkerPatchFileChangeInput>();
  const order: string[] = [];
  const ensure = (path: string): CreateOmegaWorkerPatchFileChangeInput => {
    const existing = byPath.get(path);
    if (existing !== undefined) {
      return existing;
    }
    const created: CreateOmegaWorkerPatchFileChangeInput = { path };
    byPath.set(path, created);
    order.push(path);
    return created;
  };
  for (const status of statusEntries) {
    const current = ensure(status.path);
    byPath.set(status.path, {
      ...current,
      changeKind: status.changeKind,
      ...(status.previousPath !== undefined ? { previousPath: status.previousPath } : {})
    });
  }
  for (const numstat of numstatEntries) {
    const current = ensure(numstat.path);
    byPath.set(numstat.path, {
      ...current,
      insertions: numstat.insertions,
      deletions: numstat.deletions,
      binary: numstat.binary,
      ...(numstat.previousPath !== undefined && current.previousPath === undefined
        ? { previousPath: numstat.previousPath }
        : {}),
      ...(current.changeKind === undefined
        ? { changeKind: numstat.previousPath !== undefined ? ("renamed" as const) : ("modified" as const) }
        : {})
    });
  }
  return order.map((path) => byPath.get(path)!);
}

function changeKindFromStatusCode(code: string): OmegaWorkerPatchChangeKind {
  switch (code) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "M":
    case "U":
      return "modified";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "T":
      return "type_changed";
    default:
      return "unknown";
  }
}

function parseRenamePathField(field: string): { path: string; previousPath?: string } {
  if (!field.includes("=>")) {
    return { path: unquoteGitPath(field) };
  }
  const braceMatch = field.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (braceMatch !== null) {
    const [, prefix, oldMid, newMid, suffix] = braceMatch as unknown as [string, string, string, string, string];
    const previousPath = collapseGitPath(`${prefix}${oldMid}${suffix}`);
    const path = collapseGitPath(`${prefix}${newMid}${suffix}`);
    return withRenamePrevious(unquoteGitPath(path), unquoteGitPath(previousPath));
  }
  const parts = field.split(" => ");
  if (parts.length === 2) {
    return withRenamePrevious(unquoteGitPath(parts[1]!.trim()), unquoteGitPath(parts[0]!.trim()));
  }
  return { path: unquoteGitPath(field) };
}

/**
 * `git diff --no-index -- /dev/null <file>` (used to capture untracked files)
 * reports the rename form `/dev/null => <file>`. That `/dev/null` is not a real
 * previous path — an added file has no predecessor — so drop it to avoid a
 * self-contradictory record (changeKind "added" with previousPath "/dev/null").
 */
function withRenamePrevious(path: string, previousPath: string): { path: string; previousPath?: string } {
  if (previousPath === "/dev/null" || previousPath.length === 0) {
    return { path };
  }
  return { path, previousPath };
}

function parseArrowRename(rest: string): { path: string; previousPath?: string } {
  const parts = rest.split(" -> ");
  if (parts.length === 2) {
    return { path: unquoteGitPath(parts[1]!.trim()), previousPath: unquoteGitPath(parts[0]!.trim()) };
  }
  return { path: unquoteGitPath(rest) };
}

function collapseGitPath(value: string): string {
  return value.replace(/\/{2,}/g, "/");
}

const GIT_QUOTE_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  "\"": 0x22,
  "\\": 0x5c
};

/**
 * Decode a git path. When `core.quotepath` is on (or a path has control chars,
 * quotes, or backslashes) git wraps it in double quotes and C-escapes the bytes,
 * emitting non-ASCII as octal `\NNN` UTF-8 byte sequences. We reconstruct the
 * raw bytes into a Buffer and decode as UTF-8 so a path like "caf\303\251.ts"
 * round-trips to "café.ts" — matching the raw path `git diff` emits, so a file
 * is not double-counted as two records.
 */
function unquoteGitPath(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 2 || !trimmed.startsWith("\"") || !trimmed.endsWith("\"")) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]!;
    if (char !== "\\") {
      for (const byte of Buffer.from(char, "utf8")) {
        bytes.push(byte);
      }
      continue;
    }
    const next = inner[index + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      break;
    }
    if (next >= "0" && next <= "7") {
      const octal = (inner.slice(index + 1, index + 4).match(/^[0-7]{1,3}/) ?? ["0"])[0]!;
      bytes.push(Number.parseInt(octal, 8) & 0xff);
      index += octal.length;
      continue;
    }
    const mapped = GIT_QUOTE_ESCAPES[next];
    if (mapped !== undefined) {
      bytes.push(mapped);
    } else {
      for (const byte of Buffer.from(next, "utf8")) {
        bytes.push(byte);
      }
    }
    index += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

function defaultSummary(
  method: OmegaWorkerPatchCaptureMethod,
  status: OmegaWorkerPatchCaptureStatus,
  stats: OmegaWorkerPatchCaptureStats,
  diffTruncated: boolean,
  omittedFiles: number
): string {
  if (status === "empty") {
    return `No changes captured (${method}).`;
  }
  const parts = [
    `${stats.filesChanged} file${stats.filesChanged === 1 ? "" : "s"} changed`,
    `+${stats.insertions}`,
    `-${stats.deletions}`
  ];
  let summary = `${parts.join(", ")} (${method}).`;
  if (diffTruncated) {
    summary += " Diff truncated by cap.";
  }
  if (omittedFiles > 0) {
    summary += ` ${omittedFiles} file record${omittedFiles === 1 ? "" : "s"} omitted by cap.`;
  }
  return summary;
}

function redactPatchDiffSecrets(text: string): { text: string; redacted: boolean } {
  let out = text;
  let redacted = false;
  // The shared free-text rules (`secret-redaction.ts`), conservative so code diffs are not corrupted.
  for (const [pattern, replacement] of SECRET_TEXT_REDACTION_RULES) {
    const next = replaceSecretShape(out, pattern, replacement);
    if (next !== out) {
      redacted = true;
      out = next;
    }
  }
  return { text: out, redacted };
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function normalizeNonNegativeThreshold(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.floor(value);
}

function parseNonNegativeInt(value: string): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function roundRatio(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 1000) / 1000;
}

const FULL_TRUNCATION_MARKER = "\n... [diff truncated by omega-worker-patch-capture cap] ...\n";
const SHORT_TRUNCATION_MARKER = "\n[truncated]\n";

function truncateToBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  // Prefer the descriptive marker; a tiny cap gets the short one so diff text is
  // still kept; a cap below even that keeps raw diff text (diffTruncated flags it).
  const marker =
    [FULL_TRUNCATION_MARKER, SHORT_TRUNCATION_MARKER].find(
      (candidate) => Buffer.byteLength(candidate, "utf8") * 2 <= maxBytes
    ) ?? "";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
  // Slice on a raw byte boundary, then drop a trailing partial code point so we
  // never emit a U+FFFD replacement char, and trim until marker+text fits maxBytes.
  let text = Buffer.from(value, "utf8").subarray(0, budget).toString("utf8");
  if (text.endsWith("�")) {
    text = text.slice(0, -1);
  }
  while (text.length > 0 && Buffer.byteLength(text + marker, "utf8") > maxBytes) {
    text = text.slice(0, -1);
  }
  return `${text}${marker}`;
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
