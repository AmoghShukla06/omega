import { createHash } from "node:crypto";
import {
  OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
  WEB_FETCH_BATCH_MAX_REQUESTS,
  evidenceOriginKey,
  type ToolResult,
} from "@omega/core";
import type { AnswerContractTaskShape } from "./answer-contract-audit.js";
import {
  normalizeHistoricalSnapshotAcquisitions,
  parseHistoricalSnapshotBoundary,
  type HistoricalSnapshotAcquisitionUnit,
  type HistoricalSnapshotArtifactKind,
  type HistoricalSnapshotManifest,
} from "./historical-snapshot-boundary.js";
import {
  SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
  normalizeSocietyCandidate,
  type SocietyCandidateReconciliationReceipt,
  type SocietyCandidateResolutionReceipt,
} from "../society/candidate-reconciliation.js";

export const SOCIETY_CANDIDATE_RESOLUTION_MARKER = "OMEGA_CANDIDATE_RESOLUTION:" as const;
export const CANDIDATE_COMPUTATION_RECEIPT_MARKER = "OMEGA_CANDIDATE_COMPUTATION:" as const;
export const CANDIDATE_COMPUTATION_RECEIPT_PROTOCOL = "omega-candidate-computation/v1" as const;
export const CANDIDATE_COLLECTION_UNION_MANIFEST_PROTOCOL =
  "omega-candidate-collection-union/v1" as const;
export const CANDIDATE_MANDATORY_AXIS_COVERAGE_PROTOCOL =
  "omega-candidate-mandatory-axis-coverage/v1" as const;
export const CANDIDATE_RESOLUTION_EVIDENCE_READINESS_PROTOCOL =
  "omega-candidate-evidence-readiness/v1" as const;

export const CANDIDATE_RESOLUTION_VALIDATOR_REASON_CLASSES = [
  "candidate",
  "receipt",
  "source",
  "artifact",
  "computation",
  "coverage",
  "vintage",
  "contract",
  "ambiguity",
  "reconciliation",
  "presentation",
  "other",
] as const;

const FINAL_ANSWER_RE = /(?:^|\n)\s*FINAL\s+ANSWER\s*:\s*([^\n]+)/giu;
const HAS_FINAL_ANSWER_RE = /(?:^|\n)\s*FINAL\s+ANSWER\s*:/iu;
const UNRESOLVED_RE = /^(?:unresolved|unknown|none|n\/a|cannot\s+(?:be\s+)?determined|insufficient\s+evidence)$/iu;
const COMPUTE_TOOL_RE = /(?:^|:)(?:shell|terminal_exec|python|code(?:_execute|_interpreter)?|local_executor|browser_table_aggregate|extract_spreadsheet)$/iu;
const HOST_COMMAND_TOOL_RE = /(?:^|:)(?:shell|terminal_exec|python|code(?:_execute|_interpreter)?|local_executor)$/iu;
const ACQUISITION_TOOL_RE = /(?:^|:)(?:web_fetch(?:_many)?|fetch_url|browser_(?:open|snapshot|read_record|table_aggregate|dom_query))$/iu;
const OPENED_SOURCE_TOOL_RE = /(?:^|:)(?:web_fetch(?:_many)?|fetch_url|browser_(?:open|snapshot|read_record|table_aggregate|dom_query))$/iu;
const CONTRACT_RECEIPT_PROTOCOL_RE = /(?:contract|coverage|predicate|computation|reconciliation|verification)/iu;
const SHA256_RE = /^(?:sha256:)?[a-f0-9]{64}$/iu;

interface JsonRecord {
  readonly [key: string]: unknown;
}

export interface CandidateResolutionBlocker {
  readonly resultId: string;
  readonly toolName: string;
  readonly kind: "compute" | "coverage" | "contract" | "source";
  readonly index: number;
}

export interface ParsedCandidateResolutionOutput {
  readonly answerText: string;
  readonly receipt?: SocietyCandidateResolutionReceipt;
  readonly markerPresent: boolean;
}

export interface CandidateResolutionValidation {
  readonly accepted: boolean;
  readonly answerText: string;
  readonly receipt: HostValidatedCandidateResolutionReceipt;
  readonly reasons: readonly string[];
  readonly blockers: readonly CandidateResolutionBlocker[];
}

export interface CandidateCollectionUnionManifestEntry {
  readonly acquisitionResultId: string;
  readonly itemIndex: number;
  /** Hash of the settled effective URL/title identity; raw URLs need not enter the durable receipt. */
  readonly memberIdentitySha256: string;
  readonly artifactDigest: string;
  readonly artifactPath: string;
}

export interface CandidateCollectionUnionManifest {
  readonly protocol: typeof CANDIDATE_COLLECTION_UNION_MANIFEST_PROTOCOL;
  readonly expectedMemberCount: number;
  readonly acquisitionResultIds: readonly string[];
  readonly entries: readonly CandidateCollectionUnionManifestEntry[];
  readonly sha256: string;
}

/** Positive host evidence for a task-derived collection/period axis; never model-authored. */
export interface CandidateResolutionMandatoryAxisCoverage {
  readonly protocol: typeof CANDIDATE_MANDATORY_AXIS_COVERAGE_PROTOCOL;
  readonly expected: number;
  readonly expectedKeys: readonly string[];
  readonly covered: number;
  readonly missing: readonly string[];
  readonly exact: boolean;
  readonly closureStatus: "exact" | "missing-members" | "non-authoritative-proof";
  readonly minAdditionalBatches: number;
}

export type CandidateResolutionEvidenceReadinessDisposition =
  | "ready"
  | "remediable"
  | "hard-blocked";

export type CandidateResolutionValidatorReasonClass =
  typeof CANDIDATE_RESOLUTION_VALIDATOR_REASON_CLASSES[number];

interface CandidateResolutionBlockerKindCounts {
  readonly compute: number;
  readonly coverage: number;
  readonly contract: number;
  readonly source: number;
}

/**
 * Candidate-neutral host facts available at the typed-resolution boundary.
 *
 * This projection deliberately contains no result identity, task/source label, URL, member key,
 * quote, artifact payload, candidate, or answer. Executable fingerprints are host-derived hashes;
 * they establish only distinct clean computations, never which output is correct.
 */
export interface CandidateResolutionEvidenceReadiness {
  readonly protocol: typeof CANDIDATE_RESOLUTION_EVIDENCE_READINESS_PROTOCOL;
  readonly disposition: CandidateResolutionEvidenceReadinessDisposition;
  readonly contract: {
    readonly required: boolean;
    readonly sourceRepresentation: boolean;
    readonly completePeriodPanel: boolean;
    readonly coherentRatioGranularity: boolean;
    readonly collectionCardinality: boolean;
    readonly reconciliationRequired: boolean;
    readonly statisticalDefinition?: string;
    readonly collectionOutputMode?: "aggregate" | "per-member";
    readonly expectedCollectionArity?: number;
    readonly expectedPeriodCount?: number;
  };
  readonly identity: {
    readonly settledResultCount: number;
    readonly settledToolCallCount: number;
    readonly duplicateResultIdentityCount: number;
    readonly duplicateToolCallIdentityCount: number;
    readonly ambiguous: boolean;
  };
  readonly eligible: {
    readonly sourceCount: number;
    readonly contractCount: number;
    readonly cleanComputationCount: number;
    readonly distinctComputationFingerprints: readonly string[];
    readonly distinctComputationFingerprintCount: number;
  };
  readonly minimums: {
    readonly sourceCount: number;
    readonly contractCount: number;
    readonly cleanComputationCount: number;
    readonly distinctComputationFingerprintCount: number;
    readonly exactMandatoryAxis: boolean;
    readonly reconciliationSupportRequired: boolean;
    readonly reconciliationSupportSatisfied: boolean;
    readonly satisfied: boolean;
  };
  readonly mandatoryAxis: {
    readonly required: boolean;
    readonly available: boolean;
    readonly expectedCount: number;
    readonly coveredCount: number;
    readonly missingCount: number;
    readonly exact: boolean;
    readonly closureStatus:
      | CandidateResolutionMandatoryAxisCoverage["closureStatus"]
      | "missing-axis"
      | "not-required";
    readonly minAdditionalBatches: number;
  };
  readonly blockers: {
    readonly totalCount: number;
    readonly byKind: CandidateResolutionBlockerKindCounts;
    readonly uniquelySupersededCount: number;
    readonly unresolvedCount: number;
    readonly unresolvedByKind: CandidateResolutionBlockerKindCounts;
    readonly ambiguousSupersessionCount: number;
    readonly infeasibleSupersessionCount: number;
    readonly uniqueSupersessionFeasible: boolean;
  };
  readonly fatal: {
    readonly identityAmbiguity: boolean;
    readonly namedSourceUnavailable: boolean;
    readonly collectionOutputModeUnavailable: boolean;
    readonly mandatoryAxisUnavailable: boolean;
    readonly mandatoryAxisNonAuthoritative: boolean;
    readonly supersessionAmbiguity: boolean;
    readonly supersessionInfeasible: boolean;
    readonly any: boolean;
  };
}

type CandidateResolutionSupport = NonNullable<SocietyCandidateResolutionReceipt["support"]>;

/** Model-authored receipts parse as the society base type; only the host can append this manifest. */
export type HostValidatedCandidateResolutionReceipt =
  Omit<SocietyCandidateResolutionReceipt, "support"> & {
    readonly support?: CandidateResolutionSupport & {
      readonly collectionManifest?: CandidateCollectionUnionManifest;
      readonly historicalSnapshotManifest?: HistoricalSnapshotManifest;
    };
  };

/** Host-observed call arguments keyed to the ToolResult identity used by candidate validation. */
export interface CandidateResolutionToolCall {
  readonly resultId: string;
  readonly name: string;
  readonly arguments: unknown;
}

interface CandidateComputationReceipt {
  readonly protocol: typeof CANDIDATE_COMPUTATION_RECEIPT_PROTOCOL;
  readonly status: "supported";
  readonly output: string;
  readonly operation: string;
  readonly predicate?: string;
  readonly statisticalDefinition?: string;
  readonly requestedMemberCount?: number;
  readonly coveredMemberCount?: number;
  readonly inputArtifactDigests: readonly string[];
  readonly memberOutputs: readonly string[];
  readonly matchedExamples: readonly string[];
  readonly excludedExamples: readonly string[];
}

interface CandidateSupersession {
  readonly blockerResultId: string;
  readonly replacementResultId: string;
}

interface CandidateArtifactEvidence {
  readonly resultId: string;
  readonly path: string;
  readonly digest: string;
}

interface CandidateCollectionMemberEvidence {
  readonly resultId: string;
  readonly resultIndex: number;
  readonly itemIndex: number;
  readonly identity: string;
  readonly axisEvidence: string;
  readonly artifact: CandidateArtifactEvidence;
}

interface CandidateCollectionBatchEvidence {
  readonly resultId: string;
  readonly resultIndex: number;
  readonly callIndex: number;
  readonly members: readonly CandidateCollectionMemberEvidence[];
}

interface CandidateCollectionUnionEvidence {
  readonly manifest: CandidateCollectionUnionManifest;
  readonly artifacts: readonly CandidateArtifactEvidence[];
  readonly lastAcquisitionResultIndex: number;
}

interface CandidateHistoricalSnapshotEvidence {
  readonly manifest: HistoricalSnapshotManifest;
  readonly artifacts: readonly CandidateArtifactEvidence[];
  readonly lastAcquisitionResultIndex: number;
}

interface HostComputationEvidence {
  readonly result: ToolResult;
  readonly computation: CandidateComputationReceipt;
  readonly fingerprint?: string;
  readonly dataDependent: boolean;
  readonly dataDependentDivision: boolean;
  readonly percentageScaling: boolean;
  readonly outputObserved: boolean;
  readonly inputArtifacts: readonly CandidateArtifactEvidence[];
  readonly inputsSettledBeforeExecution: boolean;
}

function record(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : undefined;
}

function stringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return undefined;
  return value as readonly string[];
}

function finiteInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && Number.isFinite(value)
    ? value
    : undefined;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const body = value as Record<string, unknown>;
  return `{${Object.keys(body).sort().map((key) => (
    `${JSON.stringify(key)}:${stableJson(body[key])}`
  )).join(",")}}`;
}

function supersessionArray(value: unknown): readonly CandidateSupersession[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: CandidateSupersession[] = [];
  for (const entry of value) {
    const item = record(entry);
    if (
      typeof item?.["blockerResultId"] !== "string"
      || typeof item["replacementResultId"] !== "string"
      || item["blockerResultId"].trim().length === 0
      || item["replacementResultId"].trim().length === 0
    ) return undefined;
    parsed.push({
      blockerResultId: item["blockerResultId"],
      replacementResultId: item["replacementResultId"],
    });
  }
  return parsed;
}

function terminalCandidate(text: string): string | undefined {
  let candidate: string | undefined;
  for (const match of String(text ?? "").matchAll(FINAL_ANSWER_RE)) {
    const value = String(match[1] ?? "").trim();
    if (value.length > 0) candidate = value;
  }
  return candidate;
}

function unresolvedCandidate(candidate: string | undefined): boolean {
  return candidate !== undefined && UNRESOLVED_RE.test(normalizeSocietyCandidate(candidate));
}

function parseSupport(value: unknown): SocietyCandidateResolutionReceipt["support"] | undefined {
  const input = record(value);
  if (input === undefined) return undefined;
  const kind = input["kind"];
  const resultIds = stringArray(input["resultIds"]);
  const artifactDigests = stringArray(input["artifactDigests"]);
  if (
    (kind !== "opened-source" && kind !== "source-owned-payload" && kind !== "deterministic-computation")
    || resultIds === undefined
    || artifactDigests === undefined
  ) return undefined;
  const vintageResolution = input["vintageResolution"];
  const validVintageResolution = vintageResolution === undefined
    || vintageResolution === "contemporaneous"
    || vintageResolution === "comparison-no-change"
    || vintageResolution === "comparison-reconciled"
    || vintageResolution === "current-explicit";
  if (!validVintageResolution) return undefined;
  const optionalStrings = [
    "quote", "operation", "output", "sourceBasis", "sourceVintage", "comparisonVintage", "predicate",
    "statisticalDefinition",
  ] as const;
  if (optionalStrings.some((key) => input[key] !== undefined && typeof input[key] !== "string")) return undefined;
  const supersedesResultIds = stringArray(input["supersedesResultIds"]);
  const supersessions = supersessionArray(input["supersessions"]);
  const matchedExamples = stringArray(input["matchedExamples"]);
  const excludedExamples = stringArray(input["excludedExamples"]);
  const requestedMemberCount = finiteInteger(input["requestedMemberCount"]);
  const coveredMemberCount = finiteInteger(input["coveredMemberCount"]);
  if (input["supersedesResultIds"] !== undefined && supersedesResultIds === undefined) return undefined;
  if (input["supersessions"] !== undefined && supersessions === undefined) return undefined;
  if (input["matchedExamples"] !== undefined && matchedExamples === undefined) return undefined;
  if (input["excludedExamples"] !== undefined && excludedExamples === undefined) return undefined;
  if (input["requestedMemberCount"] !== undefined && requestedMemberCount === undefined) return undefined;
  if (input["coveredMemberCount"] !== undefined && coveredMemberCount === undefined) return undefined;
  if (input["independentCrossCheck"] !== undefined && typeof input["independentCrossCheck"] !== "boolean") return undefined;
  return {
    kind,
    resultIds,
    artifactDigests,
    // Validate legacy/model mapping syntax for receipt compatibility, but intentionally drop both
    // mapping forms here. Only the host-derived mappings appended after validation are authority.
    ...(typeof input["quote"] === "string" ? { quote: input["quote"] } : {}),
    ...(typeof input["operation"] === "string" ? { operation: input["operation"] } : {}),
    ...(typeof input["output"] === "string" ? { output: input["output"] } : {}),
    ...(typeof input["sourceBasis"] === "string" ? { sourceBasis: input["sourceBasis"] } : {}),
    ...(typeof input["sourceVintage"] === "string" ? { sourceVintage: input["sourceVintage"] } : {}),
    ...(typeof input["comparisonVintage"] === "string" ? { comparisonVintage: input["comparisonVintage"] } : {}),
    ...(typeof input["predicate"] === "string" ? { predicate: input["predicate"] } : {}),
    ...(typeof input["statisticalDefinition"] === "string"
      ? { statisticalDefinition: input["statisticalDefinition"] }
      : {}),
    ...(requestedMemberCount !== undefined ? { requestedMemberCount } : {}),
    ...(coveredMemberCount !== undefined ? { coveredMemberCount } : {}),
    ...(matchedExamples !== undefined ? { matchedExamples } : {}),
    ...(excludedExamples !== undefined ? { excludedExamples } : {}),
    ...(typeof input["independentCrossCheck"] === "boolean"
      ? { independentCrossCheck: input["independentCrossCheck"] }
      : {}),
    ...(vintageResolution !== undefined ? { vintageResolution } : {}),
  };
}

function parseReceipt(value: unknown): SocietyCandidateResolutionReceipt | undefined {
  const input = record(value);
  const contract = record(input?.["contract"]);
  if (
    input?.["protocol"] !== SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL
    || (input["status"] !== "supported" && input["status"] !== "unresolved")
    || contract === undefined
    || typeof contract["sourceRepresentation"] !== "boolean"
    || typeof contract["completePeriodPanel"] !== "boolean"
    || typeof contract["collectionCardinality"] !== "boolean"
    || typeof contract["coherentRatioGranularity"] !== "boolean"
    || (input["selectedCandidate"] !== undefined && typeof input["selectedCandidate"] !== "string")
    || (input["normalizedSelectedCandidate"] !== undefined && typeof input["normalizedSelectedCandidate"] !== "string")
    || (input["reason"] !== undefined && typeof input["reason"] !== "string")
  ) return undefined;
  const expectedCollectionArity = finiteInteger(contract["expectedCollectionArity"]);
  const expectedPeriodCount = finiteInteger(contract["expectedPeriodCount"]);
  const statisticalDefinition = contract["statisticalDefinition"];
  const collectionOutputMode = contract["collectionOutputMode"];
  if (statisticalDefinition !== undefined && typeof statisticalDefinition !== "string") return undefined;
  if (contract["expectedCollectionArity"] !== undefined && (expectedCollectionArity === undefined || expectedCollectionArity <= 0)) return undefined;
  if (contract["expectedPeriodCount"] !== undefined && (expectedPeriodCount === undefined || expectedPeriodCount <= 0)) return undefined;
  if (
    collectionOutputMode !== undefined
    && collectionOutputMode !== "aggregate"
    && collectionOutputMode !== "per-member"
  ) return undefined;
  const support = parseSupport(input["support"]);
  if (input["support"] !== undefined && support === undefined) return undefined;
  return {
    protocol: SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
    status: input["status"],
    ...(typeof input["selectedCandidate"] === "string" ? { selectedCandidate: input["selectedCandidate"] } : {}),
    ...(typeof input["normalizedSelectedCandidate"] === "string"
      ? { normalizedSelectedCandidate: input["normalizedSelectedCandidate"] }
      : {}),
    contract: {
      sourceRepresentation: contract["sourceRepresentation"],
      completePeriodPanel: contract["completePeriodPanel"],
      collectionCardinality: contract["collectionCardinality"],
      ...(collectionOutputMode !== undefined ? { collectionOutputMode } : {}),
      coherentRatioGranularity: contract["coherentRatioGranularity"],
      ...(typeof statisticalDefinition === "string" ? { statisticalDefinition } : {}),
      ...(expectedCollectionArity !== undefined ? { expectedCollectionArity } : {}),
      ...(expectedPeriodCount !== undefined ? { expectedPeriodCount } : {}),
    },
    ...(support !== undefined ? { support } : {}),
    ...(typeof input["reason"] === "string" ? { reason: input["reason"] } : {}),
  };
}

export function parseCandidateResolutionOutput(text: string): ParsedCandidateResolutionOutput {
  const raw = String(text ?? "");
  const markerIndex = raw.indexOf(SOCIETY_CANDIDATE_RESOLUTION_MARKER);
  if (markerIndex < 0) return { answerText: raw.trim(), markerPresent: false };
  const answerText = raw.slice(0, markerIndex).trim();
  if (raw.indexOf(SOCIETY_CANDIDATE_RESOLUTION_MARKER, markerIndex + 1) >= 0) {
    return { answerText, markerPresent: true };
  }
  const payload = raw.slice(markerIndex + SOCIETY_CANDIDATE_RESOLUTION_MARKER.length)
    .trim()
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "")
    .trim();
  try {
    const receipt = parseReceipt(JSON.parse(payload));
    return receipt === undefined
      ? { answerText, markerPresent: true }
      : { answerText, receipt, markerPresent: true };
  } catch {
    return { answerText, markerPresent: true };
  }
}

function runtimeMemberWrapper(result: ToolResult): { readonly name: string; readonly content: unknown } | undefined {
  const body = record(result.content);
  const nestedName = typeof body?.["tool"] === "string" ? body["tool"] : undefined;
  if (nestedName === undefined || body === undefined || !("result" in body)) return undefined;
  const outer = /^(elastic|society):(.+)$/u.exec(result.name);
  if (outer === null || outer[2] !== nestedName) return undefined;

  const metadata = record(result.metadata);
  if (outer[1] === "elastic") {
    const runtime = record(metadata?.["elasticMember"]);
    if (
      runtime === undefined
      || runtime["toolName"] !== nestedName
      || typeof body["unitId"] !== "string"
      || typeof body["subtask"] !== "string"
      || runtime["unitId"] !== body["unitId"]
      || runtime["subtask"] !== body["subtask"]
    ) return undefined;
  } else {
    const runtime = record(metadata?.["societyMember"]);
    if (
      runtime === undefined
      || runtime["toolName"] !== nestedName
      || typeof body["memberId"] !== "string"
      || typeof body["subtaskId"] !== "string"
      || typeof body["objective"] !== "string"
      || runtime["memberId"] !== body["memberId"]
      || runtime["subtaskId"] !== body["subtaskId"]
      || runtime["objective"] !== body["objective"]
    ) return undefined;
  }
  return { name: nestedName, content: body["result"] };
}

function unwrappedResult(result: ToolResult): { readonly name: string; readonly content: unknown } {
  const authenticated = runtimeMemberWrapper(result);
  if (authenticated !== undefined) return authenticated;
  return /^(?:elastic|society):/u.test(result.name)
    ? { name: "untrusted-member-wrapper", content: result.content }
    : { name: result.name, content: result.content };
}

function decodedRecord(value: unknown): JsonRecord | undefined {
  const direct = record(value);
  if (direct !== undefined) return direct;
  if (typeof value !== "string") return undefined;
  try { return record(JSON.parse(value)); } catch { return undefined; }
}

function semanticallySuccessfulResult(result: ToolResult): boolean {
  if (!result.ok) return false;
  const unwrapped = unwrappedResult(result);
  const body = decodedRecord(unwrapped.content);
  if (body?.["ok"] === false) return false;
  if (COMPUTE_TOOL_RE.test(unwrapped.name)) {
    const exitCode = finiteInteger(body?.["exitCode"]);
    if (exitCode !== undefined && exitCode !== 0) return false;
    if (body?.["timedOut"] === true) return false;
    if (body?.["status"] === "error" || body?.["status"] === "failed") return false;
  }
  if (ACQUISITION_TOOL_RE.test(unwrapped.name) && body?.["ok"] === false) return false;
  return true;
}

function structuredFailure(content: unknown): "coverage" | "contract" | undefined {
  const body = decodedRecord(content);
  if (body === undefined) return undefined;
  const requested = finiteInteger(body["requested"] ?? body["requestedCount"] ?? body["requestedMemberCount"]);
  const succeeded = finiteInteger(body["succeeded"] ?? body["covered"] ?? body["coveredCount"] ?? body["coveredMemberCount"]);
  const failed = finiteInteger(body["failed"] ?? body["failedCount"]);
  if (
    body["complete"] === false
    || (failed !== undefined && failed > 0)
    || (requested !== undefined && succeeded !== undefined && requested > succeeded)
  ) return "coverage";
  const protocol = typeof body["protocol"] === "string" ? body["protocol"] : "";
  const status = body["status"];
  if (CONTRACT_RECEIPT_PROTOCOL_RE.test(protocol) && (status === "failed" || status === "unresolved")) {
    return "contract";
  }
  return undefined;
}

export function candidateResolutionBlockers(
  toolResults: readonly ToolResult[],
  contract: Pick<AnswerContractTaskShape, "required" | "sourceRepresentation" | "completePeriodPanel" | "collectionCardinality" | "coherentRatioGranularity">,
  reconciliationRequired = false,
  supportScoped = false,
): readonly CandidateResolutionBlocker[] {
  const blockers: CandidateResolutionBlocker[] = [];
  toolResults.forEach((result, index) => {
    const unwrapped = unwrappedResult(result);
    const structured = structuredFailure(unwrapped.content);
    if (
      structured === "coverage"
      && unwrapped.name === "web_fetch_many"
      && (
        supportScoped
        || contract.sourceRepresentation
        || contract.completePeriodPanel
        || contract.collectionCardinality
      )
    ) {
      blockers.push({ resultId: result.id, toolName: unwrapped.name, kind: structured, index });
      return;
    }
    if (
      structured === "coverage"
      && (reconciliationRequired || contract.coherentRatioGranularity)
      && ACQUISITION_TOOL_RE.test(unwrapped.name)
    ) {
      blockers.push({ resultId: result.id, toolName: unwrapped.name, kind: "source", index });
      return;
    }
    if (structured === "contract" && (supportScoped || COMPUTE_TOOL_RE.test(unwrapped.name))) {
      blockers.push({ resultId: result.id, toolName: unwrapped.name, kind: structured, index });
      return;
    }
    if (
      (supportScoped || contract.required || reconciliationRequired)
      && COMPUTE_TOOL_RE.test(unwrapped.name)
      && !semanticallySuccessfulResult(result)
    ) {
      blockers.push({ resultId: result.id, toolName: unwrapped.name, kind: "compute", index });
      return;
    }
    if (
      (
        reconciliationRequired
        || supportScoped
        || contract.sourceRepresentation
        || contract.completePeriodPanel
        || contract.collectionCardinality
        || contract.coherentRatioGranularity
      )
      && ACQUISITION_TOOL_RE.test(unwrapped.name)
      && !semanticallySuccessfulResult(result)
    ) {
      blockers.push({
        resultId: result.id,
        toolName: unwrapped.name,
        kind: "source",
        index,
      });
    }
  });
  return blockers;
}

function candidateContract(shape: AnswerContractTaskShape): SocietyCandidateResolutionReceipt["contract"] {
  return {
    sourceRepresentation: shape.sourceRepresentation,
    completePeriodPanel: shape.completePeriodPanel,
    collectionCardinality: shape.collectionCardinality,
    ...(shape.collectionOutputMode !== undefined
      ? { collectionOutputMode: shape.collectionOutputMode }
      : {}),
    coherentRatioGranularity: shape.coherentRatioGranularity,
    ...(shape.statisticalDefinition !== undefined
      ? { statisticalDefinition: shape.statisticalDefinition }
      : {}),
    ...(shape.expectedCollectionArity !== undefined
      ? { expectedCollectionArity: shape.expectedCollectionArity }
      : {}),
    ...(shape.expectedPeriodCount !== undefined ? { expectedPeriodCount: shape.expectedPeriodCount } : {}),
  };
}

function unresolvedReceipt(
  shape: AnswerContractTaskShape,
  reason: string,
): SocietyCandidateResolutionReceipt {
  return {
    protocol: SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
    status: "unresolved",
    contract: candidateContract(shape),
    reason,
  };
}

function serializedResult(result: ToolResult): string {
  try { return JSON.stringify(result); } catch { return ""; }
}

function normalizedBindingText(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u201c\u201d]/gu, "\"")
    .replace(/\s*,\s*/gu, ",")
    .replace(/\s+/gu, " ")
    .trim();
}

function canonicalHttpIdentity(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    // Scheme and host are case-insensitive, while the path and query can be case-sensitive at the
    // origin. URL normalizes the former for us; preserve the latter exactly and discard only the
    // client-local fragment. In particular, sorting or text-normalizing the query would conflate
    // distinct fetched resources.
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    url.hash = "";
    return `url:${url.href}`;
  } catch {
    return undefined;
  }
}

function evidenceContains(haystack: string, needle: string): boolean {
  const normalizedNeedle = normalizedBindingText(needle);
  return normalizedNeedle.length > 0 && normalizedBindingText(haystack).includes(normalizedNeedle);
}

function exactEvidenceValue(haystack: string, needle: string): boolean {
  const normalizedNeedle = normalizedBindingText(needle);
  if (normalizedNeedle.length === 0) return false;
  const boundary = new RegExp(
    `(?:^|[^a-z0-9])${escapedRegExp(normalizedNeedle)}(?:$|[^a-z0-9])`,
    "u",
  );
  return boundary.test(normalizedBindingText(haystack));
}

function focusedTaskQuestion(taskText: string): string {
  const questions = String(taskText ?? "")
    .split(/\r?\n/gu)
    .map((line) => line.trim())
    .filter((line) => line.includes("?") && !/FINAL\s+ANSWER/iu.test(line));
  return questions.at(-1) ?? String(taskText ?? "");
}

function namedSourceLabel(taskText: string): string | undefined {
  const question = focusedTaskQuestion(taskText);
  const match = question.match(
    /\baccording\s+to\s+(?:the\s+)?(.{2,100}?)(?=\s*,|\s+when\b|\s+what\b|\s+which\b|\s+who\b|\s+how\b|[?.;]|$)/iu,
  );
  const captured = match?.[1]?.trim().replace(/^(?:a|an|the)\s+/iu, "");
  // Possessive resource phrasing names the publisher before the possessive; the chart/report/etc.
  // is the publisher-owned object, not part of its identity. Only strip when a generic resource
  // descriptor follows, so organization names such as "People's Bank" remain intact.
  const possessiveResource = captured?.match(
    /^(.{2,80}?)['’]s\s+(?=(?:(?:displayed|published|reported|official|interactive|current|latest|historical|archived|annual|monthly|daily)\s+)*(?:chart|dashboard|dataset|document|figure|graph|page|panel|publication|record|report|series|table|website)\b)/iu,
  );
  const label = (possessiveResource?.[1] ?? captured)?.trim();
  return label !== undefined && label.length >= 2 ? label : undefined;
}

const SEMANTIC_STOP_WORDS = new Set([
  "about", "after", "also", "been", "before", "each", "english", "every", "from", "give",
  "have", "into", "many", "most", "names", "pages", "period", "report", "should", "their",
  "there", "these", "this", "times", "using", "versions", "what", "when", "which", "with", "year",
]);
const TASK_BINDING_STOP_WORDS = new Set([
  ...SEMANTIC_STOP_WORDS,
  "answer", "candidate", "correct", "determine", "find", "give", "please", "report",
  "request", "requested", "resolve", "result", "return", "show", "tell",
]);
const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
] as const;
const MONTH_DAY_COUNTS: Readonly<Record<(typeof MONTH_NAMES)[number], number>> = {
  january: 31,
  february: 28,
  march: 31,
  april: 30,
  may: 31,
  june: 30,
  july: 31,
  august: 31,
  september: 30,
  october: 31,
  november: 30,
  december: 31,
};

function hostSemanticTokens(taskText: string): readonly string[] {
  const question = normalizedBindingText(focusedTaskQuestion(taskText));
  const tokens = new Set<string>();
  for (const number of question.match(/(?<![a-z])\d+(?:\.\d+)?/gu) ?? []) tokens.add(number);
  for (const month of MONTH_NAMES) if (question.includes(month)) tokens.add(month);
  for (const alias of question.match(/(?<![:/.])\b[a-z][a-z0-9-]{2,}\/[a-z][a-z0-9-]{0,}/gu) ?? []) {
    for (const part of alias.split("/")) if (part.length >= 3) tokens.add(part);
  }
  const semanticPhrases = [
    ...question.matchAll(/\b(?:had|has|have|with)\s+([a-z][a-z\s-]{2,60}?)\s+(?:of\s+)?(?:above|over|below|under|at\s+least|at\s+most|greater\s+than|less\s+than)\b/gu),
    ...question.matchAll(/\b([a-z0-9/-]+(?:\s+[a-z0-9/-]+){0,4})\s+(?:was\s+)?(?:cited|referenced|mentioned|linked)\b/gu),
  ];
  for (const match of semanticPhrases) {
    for (const word of String(match[1] ?? "").split(/[^a-z0-9]+/gu)) {
      if (word.length >= 4 && !SEMANTIC_STOP_WORDS.has(word)) tokens.add(word);
    }
  }
  return [...tokens];
}

/**
 * Source reconciliation needs task/entity semantics, not merely the selected scalar. Keep this
 * deliberately lexical and source-neutral: no publisher, benchmark, or answer knowledge enters it.
 */
function hostTaskBindingTokens(taskText: string, candidate?: string): readonly string[] {
  const candidateTokens = new Set(
    normalizedBindingText(candidate ?? "").split(/[^a-z0-9]+/gu).filter(Boolean),
  );
  const tokens = normalizedBindingText(focusedTaskQuestion(taskText))
    .split(/[^a-z0-9]+/gu)
    .filter((token) => (
      token.length >= 4
      && !TASK_BINDING_STOP_WORDS.has(token)
      && !candidateTokens.has(token)
    ));
  return [...new Set(tokens)];
}

function taskSemanticQuoteMatch(taskText: string, quote: string, candidate: string): boolean {
  if (!exactEvidenceValue(quote, candidate)) return false;
  const taskTokens = hostTaskBindingTokens(taskText, candidate);
  if (taskTokens.length === 0) return false;
  const quoteWords = new Set(normalizedBindingText(quote).split(/[^a-z0-9]+/gu).filter(Boolean));
  const matched = taskTokens.filter((token) => quoteWords.has(token)).length;
  return matched >= Math.min(2, taskTokens.length);
}

interface SourceEvidenceUnit {
  readonly result: ToolResult;
  readonly content: unknown;
  readonly effectiveUrls: readonly string[];
}

function directSourceEffectiveUrls(value: unknown): readonly string[] {
  const body = decodedRecord(value);
  if (body === undefined) return [];
  // A redirect-capable acquisition may retain the requested/original `url` beside the settled
  // destination. Use one authoritative location by precedence; treating every field as an
  // independent source would let a stale matching URL mask an unrelated final host.
  for (const key of ["finalUrl", "effectiveUrl", "url"] as const) {
    const entry = body[key];
    if (entry === undefined) continue;
    return typeof entry === "string" && canonicalHttpIdentity(entry) !== undefined ? [entry] : [];
  }
  return [];
}

function sourceEvidenceUnits(result: ToolResult): readonly SourceEvidenceUnit[] {
  const unwrapped = unwrappedResult(result);
  const body = decodedRecord(unwrapped.content);
  // A batch result is only an envelope. Each settled item owns its URL, quote, and asserted value;
  // never merge sibling items into one provenance unit.
  if (unwrapped.name === "web_fetch_many") {
    if (!Array.isArray(body?.["results"])) return [];
    return body["results"].flatMap((content) => {
      const item = record(content);
      return item === undefined || item["ok"] === false
        ? []
        : [{ result, content, effectiveUrls: directSourceEffectiveUrls(content) }];
    });
  }
  return [{ result, content: unwrapped.content, effectiveUrls: directSourceEffectiveUrls(unwrapped.content) }];
}

/**
 * Candidate-neutral proof that an opened source unit carries payload beyond routing/status metadata.
 * Source-representation readiness cannot use a matching-host landing page, title, or CAS pointer as
 * evidence that the requested displayed value is available. Exact value/quote ownership remains a
 * later candidate-aware validator decision.
 */
function sourceUnitHasSubstantivePayload(unit: SourceEvidenceUnit): boolean {
  const routingMetadataKey = /^(?:artifact|artifacts|authorization|effectiveUrl|finalUrl|headers|href|originalUrl|path|protocol|request(?:ed)?Url|saved|sha256|uri|url)$/iu;
  const envelopeMetadataKey = /^(?:accessibilitySnapshotTruncated|action|adapterFamily|backend|challengeNotice|complete|contentType|droppedPageCount|engine|error|evidence|failed(?:Count)?|httpStatus|message|method|ok|originPolicyDenials|pageCount|progressGuard|provider|providerId|repetitionNotice|requested(?:Count|MemberCount)?|screenshot|screenshotBytes|screenshotDeliveredAsMedia|screenshotMediaOmitted|screenshotMediaOmissionReason|screenshotMimeType|screenshotRequestedDetail|status|succeeded(?:Count)?|title|truncated)$/iu;
  const projectedPayload = (value: unknown, depth = 0): boolean => {
    if (depth > 10 || value === null || value === undefined) return false;
    if (typeof value === "string") return value.trim().length > 0;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value === "boolean") return true;
    if (Array.isArray(value)) return value.some((entry) => projectedPayload(entry, depth + 1));
    if (typeof value !== "object") return false;
    return Object.values(value as JsonRecord).some((entry) => projectedPayload(entry, depth + 1));
  };
  const seen = new WeakSet<object>();
  const visit = (value: unknown, key: string, depth: number): boolean => {
    if (
      depth > 10
      || value === null
      || value === undefined
      || routingMetadataKey.test(key)
      || (depth <= 1 && envelopeMetadataKey.test(key))
    ) return false;
    if (typeof value === "string") return value.trim().length > 0;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value === "boolean") return true;
    if (typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some((entry) => visit(entry, "", depth + 1));
    const body = value as JsonRecord;
    if (body["protocol"] === OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL) return false;
    if (key === "interactiveControls" || key === "visibleTables") {
      return Array.isArray(body["items"])
        && body["items"].some((entry) => visit(entry, "", depth + 1));
    }
    return Object.entries(body).some(([childKey, child]) => visit(child, childKey, depth + 1));
  };
  const decoded = decodedRecord(unit.content);
  if (decoded?.["challengeNotice"] !== undefined) return false;
  const toolName = unwrappedResult(unit.result).name;
  if (/(?:^|:)browser_read_record$/iu.test(toolName)) {
    return projectedPayload(record(decoded?.["fields"]));
  }
  if (/(?:^|:)browser_dom_query$/iu.test(toolName)) {
    return projectedPayload(Array.isArray(decoded?.["rows"]) ? decoded["rows"] : []);
  }
  if (/(?:^|:)browser_table_aggregate$/iu.test(toolName)) {
    const rowQuery = record(decoded?.["rowQuery"]);
    return projectedPayload(Array.isArray(decoded?.["groups"]) ? decoded["groups"] : [])
      || projectedPayload(Array.isArray(rowQuery?.["rows"]) ? rowQuery["rows"] : []);
  }
  return visit(decoded ?? unit.content, "", 0);
}

const SOURCE_LABEL_STOP_WORDS = new Set(["a", "an", "and", "for", "of", "the"]);

function sourceLabelWords(label: string): readonly string[] {
  return normalizedBindingText(label)
    .replace(/([a-z0-9])['’]s\b/gu, "$1s")
    .split(/[^a-z0-9]+/gu)
    .filter((word) => (
      word.length >= 2
      && !SEMANTIC_STOP_WORDS.has(word)
      && !SOURCE_LABEL_STOP_WORDS.has(word)
    ));
}

function decodedUrlPath(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/**
 * A named publisher can expose a product on its parent domain (for example, `Publisher Product`
 * at `publisher.example/product/...`). Keep that relationship host-derived: the registrable site
 * label must equal an exact leading portion of the publisher label, and every remaining product
 * word must occur in the settled effective subdomain/path. Query text is deliberately excluded
 * because a requested/reflected query can be model-controlled routing rather than publisher identity.
 */
function parentDomainProductMatchesLabel(options: {
  readonly labelWords: readonly string[];
  readonly rawSiteLabel: string;
  readonly effectiveUrl: string;
  readonly origin: string;
}): boolean {
  let matchingPrefixLength = 0;
  let compactPrefix = "";
  let acronymPrefix = "";
  for (const [index, word] of options.labelWords.entries()) {
    compactPrefix += word;
    acronymPrefix += word[0] ?? "";
    if (
      compactPrefix === options.rawSiteLabel
      || options.labelWords.slice(0, index + 1).join("-") === options.rawSiteLabel
      || (acronymPrefix.length >= 2 && acronymPrefix === options.rawSiteLabel)
    ) matchingPrefixLength = index + 1;
  }
  if (matchingPrefixLength === 0 || matchingPrefixLength >= options.labelWords.length) return false;

  let url: URL;
  try {
    url = new URL(options.effectiveUrl);
  } catch {
    return false;
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/u, "");
  const origin = options.origin.toLowerCase().replace(/\.$/u, "");
  const subdomain = hostname.endsWith(`.${origin}`)
    ? hostname.slice(0, -(origin.length + 1))
    : "";
  const routeWords = new Set(
    normalizedBindingText(`${subdomain} ${decodedUrlPath(url.pathname)}`)
      .split(/[^a-z0-9]+/gu)
      .filter((word) => word.length >= 2 && word !== "www"),
  );
  return options.labelWords.slice(matchingPrefixLength).every((word) => routeWords.has(word));
}

function sourceUnitHostMatchesLabel(label: string, unit: SourceEvidenceUnit): boolean {
  const labelWords = sourceLabelWords(label);
  if (labelWords.length === 0) return false;
  const compactLabel = labelWords.join("");
  const acronym = labelWords.map((word) => word[0]).join("");
  return unit.effectiveUrls.some((value) => {
    const origin = evidenceOriginKey(value);
    if (origin === undefined) return false;
    const rawSiteLabel = origin.split(".")[0] ?? "";
    const siteLabel = rawSiteLabel.replace(/[^a-z0-9]+/gu, "");
    return siteLabel.length > 0
      && (
        siteLabel === compactLabel
        || (acronym.length >= 2 && siteLabel === acronym)
        || parentDomainProductMatchesLabel({
          labelWords,
          rawSiteLabel,
          effectiveUrl: value,
          origin,
        })
      );
  });
}

function sourceHostMatchesLabel(label: string, result: ToolResult): boolean {
  return sourceEvidenceUnits(result).some((unit) => sourceUnitHostMatchesLabel(label, unit));
}

function namedSourceMatchesEvidence(label: string, evidence: string): boolean {
  if (evidenceContains(evidence, label)) return true;
  const words = normalizedBindingText(label)
    .split(/[^a-z0-9]+/gu)
    .filter((word) => word.length >= 3 && !SEMANTIC_STOP_WORDS.has(word));
  const normalizedEvidence = normalizedBindingText(evidence).replace(/[^a-z0-9]+/gu, "");
  return words.length > 0 && words.every((word) => normalizedEvidence.includes(word));
}

function candidateItems(candidate: string): { readonly count: number; readonly valid: boolean } {
  const items = candidate.split(",");
  return {
    count: items.length,
    valid: items.every((item) => item.trim().length > 0),
  };
}

function aggregateCandidate(candidate: string): boolean {
  const value = candidate.trim();
  if (value.length === 0) return false;
  // A thousands separator is part of one ordinary scalar, not a collection delimiter.
  if (/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*%)?$/u.test(value)) return true;
  return !value.includes(",");
}

function numericScalar(value: string): number | undefined {
  const normalized = value.trim().replace(/,/gu, "").replace(/%$/u, "").trim();
  if (!/^[+-]?\d+(?:\.\d+)?$/u.test(normalized)) return undefined;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function collectionComputationOutputMatches(options: {
  readonly computation: CandidateComputationReceipt;
  readonly candidate: string;
  readonly mode?: "aggregate" | "per-member";
  readonly expectedArity: number;
}): boolean {
  const memberOutputs = options.computation.memberOutputs.map((value) => value.trim());
  if (memberOutputs.length !== options.expectedArity || memberOutputs.some((value) => value.length === 0)) {
    return false;
  }
  if (options.mode === "per-member") {
    const candidateMembers = options.candidate.split(",").map((value) => value.trim());
    return candidateMembers.length === options.expectedArity
      && candidateMembers.every((value, index) => value === memberOutputs[index]);
  }
  const total = numericScalar(options.candidate);
  const values = memberOutputs.map(numericScalar);
  if (total === undefined || values.some((value) => value === undefined)) return false;
  const sum = values.reduce<number>((acc, value) => acc + value!, 0);
  return Math.abs(sum - total) <= 1e-9 * Math.max(1, Math.abs(total));
}

function hostCollectionMemberKeys(taskText: string, expectedArity: number): readonly string[] | undefined {
  const question = focusedTaskQuestion(taskText);
  if (/\b(?:for\s+)?(?:each|every)\s+year\b/iu.test(question)) {
    const range = question.match(
      /\b(?:period\s+|from\s+|between\s+)?(\d{4})\s*(?:-|–|—|to|through|and)\s*(\d{4})\b/iu,
    );
    const first = Number(range?.[1]);
    const last = Number(range?.[2]);
    if (
      Number.isSafeInteger(first)
      && Number.isSafeInteger(last)
      && last >= first
      && last - first + 1 === expectedArity
    ) return Array.from({ length: expectedArity }, (_, index) => String(first + index));
  }
  const match = question.match(
    /\b(?:(?:for\s+)?(?:each|every))\s+day\s+(?:of|in)\s+(january|february|march|april|may|june|july|august|september|october|november|december)(?:\s+(\d{4}))?\b/iu,
  );
  const month = match?.[1]?.toLowerCase() as (typeof MONTH_NAMES)[number] | undefined;
  if (month !== undefined) {
    const year = Number(match?.[2]);
    const monthDays = month === "february" && Number.isSafeInteger(year) && year > 0
      ? (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28)
      : MONTH_DAY_COUNTS[month];
    // February without a named year is not an exact axis because leap-day membership is unknown.
    if (month === "february" && match?.[2] === undefined) return undefined;
    if (monthDays !== expectedArity) return undefined;
    return Array.from({ length: expectedArity }, (_, index) => (
      `${month} ${index + 1}${match?.[2] === undefined ? "" : ` ${match[2]}`}`
    ));
  }

  // A generic page/item axis is exact only when the task itself supplies every member identity.
  // Host-owned canonicalization then compares those URLs directly with settled effective URLs;
  // an arity alone cannot authorize arbitrary acquisitions.
  const taskUrls = [...question.matchAll(/https?:\/\/[^\s<>"'`\])}]+/giu)]
    .map((entry) => String(entry[0] ?? "").replace(/[.,;:!?]+$/u, ""))
    .flatMap((value) => {
      const identity = canonicalHttpIdentity(value);
      return identity === undefined ? [] : [identity];
    });
  if (taskUrls.length !== expectedArity || new Set(taskUrls).size !== taskUrls.length) return undefined;
  return taskUrls;
}

function axisEvidenceText(value: unknown): string {
  let serialized = "";
  try { serialized = JSON.stringify(value); } catch { return ""; }
  const decoded = serialized.replace(/%([a-f0-9]{2})/giu, (_match, byte: string) => (
    String.fromCharCode(Number.parseInt(byte, 16))
  ));
  return normalizedBindingText(decoded).replace(/[^a-z0-9]+/gu, " ").trim();
}

function axisMemberMatches(member: CandidateCollectionMemberEvidence, expectedMemberKey: string): boolean {
  if (expectedMemberKey.startsWith("url:")) return member.identity === expectedMemberKey;
  const evidence = member.axisEvidence;
  const evidenceTokens = new Set(evidence.split(/\s+/gu).filter(Boolean));
  return expectedMemberKey.split(/\s+/gu).every((token) => evidenceTokens.has(token));
}

function uniqueOrderedAxisAssignment(
  members: readonly CandidateCollectionMemberEvidence[],
  expectedMemberKeys: readonly string[],
): boolean {
  if (members.length !== expectedMemberKeys.length) return false;
  const compatibleExpectedIndexes = members.map((member) => expectedMemberKeys.flatMap(
    (expectedMemberKey, expectedIndex) => axisMemberMatches(member, expectedMemberKey)
      ? [expectedIndex]
      : [],
  ));
  if (compatibleExpectedIndexes.some((indexes) => indexes.length === 0)) return false;

  // Find one perfect matching. This is host-derived compatibility only; settled result order and
  // model-authored labels do not grant membership by themselves.
  const expectedToMember = Array.from({ length: expectedMemberKeys.length }, () => -1);
  const augment = (memberIndex: number, visitedExpected: Set<number>): boolean => {
    for (const expectedIndex of compatibleExpectedIndexes[memberIndex]!) {
      if (visitedExpected.has(expectedIndex)) continue;
      visitedExpected.add(expectedIndex);
      const previousMember = expectedToMember[expectedIndex]!;
      if (previousMember < 0 || augment(previousMember, visitedExpected)) {
        expectedToMember[expectedIndex] = memberIndex;
        return true;
      }
    }
    return false;
  };
  for (const memberIndex of members.keys()) {
    if (!augment(memberIndex, new Set())) return false;
  }
  const memberToExpected = Array.from({ length: members.length }, () => -1);
  expectedToMember.forEach((memberIndex, expectedIndex) => {
    if (memberIndex >= 0) memberToExpected[memberIndex] = expectedIndex;
  });

  // A perfect bipartite matching is unique exactly when its alternating-edge graph has no cycle.
  // Direct each unmatched compatible edge from a member's matched key to its alternate key, then
  // reject any directed cycle. This avoids exponential matching enumeration for wide collections.
  const alternates = expectedMemberKeys.map(() => new Set<number>());
  compatibleExpectedIndexes.forEach((expectedIndexes, memberIndex) => {
    const matchedExpected = memberToExpected[memberIndex]!;
    for (const expectedIndex of expectedIndexes) {
      if (expectedIndex !== matchedExpected) alternates[matchedExpected]!.add(expectedIndex);
    }
  });
  const visiting = new Set<number>();
  const visited = new Set<number>();
  const hasCycle = (expectedIndex: number): boolean => {
    if (visiting.has(expectedIndex)) return true;
    if (visited.has(expectedIndex)) return false;
    visiting.add(expectedIndex);
    for (const alternate of alternates[expectedIndex]!) {
      if (hasCycle(alternate)) return true;
    }
    visiting.delete(expectedIndex);
    visited.add(expectedIndex);
    return false;
  };
  if (expectedMemberKeys.some((_key, expectedIndex) => hasCycle(expectedIndex))) return false;

  // Computation member outputs and the durable manifest retain task-axis order. A unique but
  // reordered settlement is therefore still not interchangeable with the requested ordering.
  return memberToExpected.every((expectedIndex, memberIndex) => expectedIndex === memberIndex);
}

function walkEvidence(
  value: unknown,
  visitRecord: (value: JsonRecord) => void,
  visitString: (value: string) => void,
  seen = new WeakSet<object>(),
  depth = 0,
): void {
  if (depth > 10) return;
  if (typeof value === "string") {
    visitString(value);
    return;
  }
  if (typeof value !== "object" || value === null || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 512)) walkEvidence(entry, visitRecord, visitString, seen, depth + 1);
    return;
  }
  const body = value as JsonRecord;
  visitRecord(body);
  for (const entry of Object.values(body).slice(0, 512)) {
    walkEvidence(entry, visitRecord, visitString, seen, depth + 1);
  }
}

function parseComputationReceipt(value: unknown): CandidateComputationReceipt | undefined {
  const body = record(value);
  if (
    body?.["protocol"] !== CANDIDATE_COMPUTATION_RECEIPT_PROTOCOL
    || body["status"] !== "supported"
    || typeof body["output"] !== "string"
    || typeof body["operation"] !== "string"
    || body["output"].trim().length === 0
    || body["operation"].trim().length === 0
  ) return undefined;
  const predicate = body["predicate"];
  if (predicate !== undefined && typeof predicate !== "string") return undefined;
  const statisticalDefinition = body["statisticalDefinition"];
  if (statisticalDefinition !== undefined && typeof statisticalDefinition !== "string") return undefined;
  const requestedMemberCount = finiteInteger(body["requestedMemberCount"]);
  const coveredMemberCount = finiteInteger(body["coveredMemberCount"]);
  if (body["requestedMemberCount"] !== undefined && requestedMemberCount === undefined) return undefined;
  if (body["coveredMemberCount"] !== undefined && coveredMemberCount === undefined) return undefined;
  const inputArtifactDigests = stringArray(body["inputArtifactDigests"] ?? []);
  const memberOutputs = stringArray(body["memberOutputs"] ?? []);
  const matchedExamples = stringArray(body["matchedExamples"] ?? []);
  const excludedExamples = stringArray(body["excludedExamples"] ?? []);
  if (
    inputArtifactDigests === undefined
    || memberOutputs === undefined
    || matchedExamples === undefined
    || excludedExamples === undefined
    || inputArtifactDigests.some((digest) => !SHA256_RE.test(digest))
  ) return undefined;
  return {
    protocol: CANDIDATE_COMPUTATION_RECEIPT_PROTOCOL,
    status: "supported",
    output: body["output"],
    operation: body["operation"],
    ...(typeof predicate === "string" ? { predicate } : {}),
    ...(typeof statisticalDefinition === "string" ? { statisticalDefinition } : {}),
    ...(requestedMemberCount !== undefined ? { requestedMemberCount } : {}),
    ...(coveredMemberCount !== undefined ? { coveredMemberCount } : {}),
    inputArtifactDigests,
    memberOutputs,
    matchedExamples,
    excludedExamples,
  };
}

function computationReceipts(result: ToolResult): readonly CandidateComputationReceipt[] {
  const receipts: CandidateComputationReceipt[] = [];
  const add = (value: unknown): void => {
    const parsed = parseComputationReceipt(value);
    if (parsed !== undefined) receipts.push(parsed);
  };
  const parseOutputText = (text: string): void => {
    for (const line of text.split(/\r?\n/gu)) {
      const marker = line.indexOf(CANDIDATE_COMPUTATION_RECEIPT_MARKER);
      if (marker < 0) continue;
      const payload = line.slice(marker + CANDIDATE_COMPUTATION_RECEIPT_MARKER.length).trim();
      try { add(JSON.parse(payload)); } catch { /* malformed executed receipts are ignored */ }
    }
  };
  const content = unwrappedResult(result).content;
  if (typeof content === "string") {
    parseOutputText(content);
    try { add(JSON.parse(content)); } catch { /* ordinary stdout */ }
  } else {
    const body = record(content);
    add(body);
    // Only executed-output fields may carry a computation receipt. Command lines, arguments, and
    // evidence previews can contain the code that intended to print a receipt but prove no output.
    for (const key of ["stdout", "output", "result"] as const) {
      const value = body?.[key];
      if (typeof value === "string") parseOutputText(value);
      else add(value);
    }
  }
  return receipts;
}

function typedArtifactReceipt(body: JsonRecord): { readonly path: string; readonly digest: string } | undefined {
  if (
    body["protocol"] !== OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL
    || body["saved"] !== true
    || body["complete"] !== true
    || typeof body["path"] !== "string"
    || typeof body["sha256"] !== "string"
    || !SHA256_RE.test(body["sha256"])
  ) return undefined;
  const digest = body["sha256"].replace(/^sha256:/iu, "").toLowerCase();
  const path = body["path"].trim();
  const expectedPath = new RegExp(
    `^\\.omega-artifacts/web-fetch/${digest}\\.[a-z0-9]+(?:\\.[a-z0-9]+)*$`,
    "u",
  );
  return expectedPath.test(path) ? { path, digest } : undefined;
}

function typedArtifactEvidence(result: ToolResult): readonly CandidateArtifactEvidence[] {
  const artifacts = new Map<string, CandidateArtifactEvidence>();
  walkEvidence(
    [unwrappedResult(result).content, result.artifacts ?? []],
    (body) => {
      const artifact = typedArtifactReceipt(body);
      if (artifact === undefined) return;
      artifacts.set(`${artifact.digest}:${artifact.path}`, { resultId: result.id, ...artifact });
    },
    () => {},
  );
  return [...artifacts.values()];
}

function typedArtifactDigests(result: ToolResult): ReadonlySet<string> {
  return new Set(typedArtifactEvidence(result).map((artifact) => artifact.digest));
}

function toolCallIndex(toolCalls: readonly CandidateResolutionToolCall[]): {
  readonly calls: ReadonlyMap<string, CandidateResolutionToolCall>;
  readonly indexes: ReadonlyMap<string, number>;
  readonly duplicateIds: ReadonlySet<string>;
} {
  const calls = new Map<string, CandidateResolutionToolCall>();
  const indexes = new Map<string, number>();
  const duplicateIds = new Set<string>();
  for (const [index, call] of toolCalls.entries()) {
    const previous = calls.get(call.resultId);
    if (previous === undefined) {
      calls.set(call.resultId, call);
      indexes.set(call.resultId, index);
      continue;
    }
    // One result id must identify one runtime call event, not merely one equivalence class of
    // model-visible envelopes. Even byte-equivalent repeats make causal order ambiguous.
    duplicateIds.add(call.resultId);
  }
  return { calls, indexes, duplicateIds };
}

function recordedCallIdentity(options: {
  readonly result: ToolResult;
  readonly calls: ReadonlyMap<string, CandidateResolutionToolCall>;
  readonly duplicateCallIds: ReadonlySet<string>;
}): string | undefined {
  if (options.duplicateCallIds.has(options.result.id)) return undefined;
  const call = options.calls.get(options.result.id);
  const resultName = unwrappedResult(options.result).name;
  if (call === undefined || call.name !== resultName) return undefined;
  return stableJson({ name: call.name, arguments: call.arguments });
}

function candidateProofClosureBlockers(options: {
  readonly blockers: readonly CandidateResolutionBlocker[];
  readonly toolResults: readonly ToolResult[];
  readonly supportResultIds: readonly string[];
  readonly supportArtifactDigests: readonly string[];
  readonly matchingComputations: readonly HostComputationEvidence[];
  readonly calls: ReadonlyMap<string, CandidateResolutionToolCall>;
  readonly duplicateCallIds: ReadonlySet<string>;
  readonly mandatoryCoverageResultIds: ReadonlySet<string>;
}): readonly CandidateResolutionBlocker[] {
  const indexedResults = new Map(options.toolResults.map((result) => [result.id, result]));
  const proofResultIds = new Set(options.supportResultIds);
  const supportArtifactDigests = new Set(options.supportArtifactDigests);
  const proofArtifactKeys = new Set<string>();
  for (const resultId of proofResultIds) {
    const result = indexedResults.get(resultId);
    if (result === undefined || !OPENED_SOURCE_TOOL_RE.test(unwrappedResult(result).name)) continue;
    for (const artifact of typedArtifactEvidence(result)) {
      if (supportArtifactDigests.has(artifact.digest)) {
        proofArtifactKeys.add(`${artifact.digest}:${artifact.path}`);
      }
    }
  }
  for (const computation of options.matchingComputations) {
    proofResultIds.add(computation.result.id);
    for (const artifact of computation.inputArtifacts) {
      proofResultIds.add(artifact.resultId);
      proofArtifactKeys.add(`${artifact.digest}:${artifact.path}`);
    }
  }

  const proofResults = [...proofResultIds].flatMap((resultId) => {
    const result = indexedResults.get(resultId);
    return result === undefined ? [] : [result];
  });
  const proofCallIdentities = new Set(proofResults.flatMap((result) => {
    const identity = recordedCallIdentity({
      result,
      calls: options.calls,
      duplicateCallIds: options.duplicateCallIds,
    });
    return identity === undefined ? [] : [identity];
  }));
  const proofResultsByTool = new Map<string, ToolResult[]>();
  for (const result of proofResults) {
    const toolName = unwrappedResult(result).name;
    proofResultsByTool.set(toolName, [...(proofResultsByTool.get(toolName) ?? []), result]);
  }

  return options.blockers.filter((blocker) => {
    if (proofResultIds.has(blocker.resultId)) return true;
    if (options.mandatoryCoverageResultIds.has(blocker.resultId)) return true;
    const blockerResult = indexedResults.get(blocker.resultId);
    if (blockerResult === undefined) return true;
    if (
      OPENED_SOURCE_TOOL_RE.test(unwrappedResult(blockerResult).name)
      && typedArtifactEvidence(blockerResult).some(({ digest, path }) => (
        proofArtifactKeys.has(`${digest}:${path}`)
      ))
    ) {
      return true;
    }

    const sameToolProofResults = proofResultsByTool.get(blocker.toolName) ?? [];
    if (sameToolProofResults.length === 0) return false;
    const blockerCallIdentity = recordedCallIdentity({
      result: blockerResult,
      calls: options.calls,
      duplicateCallIds: options.duplicateCallIds,
    });
    if (blockerCallIdentity !== undefined && proofCallIdentities.has(blockerCallIdentity)) return true;
    // Missing or ambiguous identities cannot prove that two same-tool operations are distinct.
    return blockerCallIdentity === undefined || sameToolProofResults.some((result) => (
      recordedCallIdentity({
        result,
        calls: options.calls,
        duplicateCallIds: options.duplicateCallIds,
      }) === undefined
    ));
  });
}

function axisProbeMatches(value: unknown, expectedMemberKeys: readonly string[]): boolean {
  let matched = false;
  walkEvidence(value, (body) => {
    if (matched) return;
    const location = {
      url: body["url"],
      effectiveUrl: body["effectiveUrl"],
      finalUrl: body["finalUrl"],
      title: body["title"],
      member: body["member"],
      memberKey: body["memberKey"],
      label: body["label"],
      name: body["name"],
    };
    const identity = [location.url, location.effectiveUrl, location.finalUrl]
      .flatMap((entry) => {
        const canonical = typeof entry === "string" ? canonicalHttpIdentity(entry) : undefined;
        return canonical === undefined ? [] : [canonical];
      })[0] ?? "";
    const probe: CandidateCollectionMemberEvidence = {
      resultId: "mandatory-axis-probe",
      resultIndex: 0,
      itemIndex: 0,
      identity,
      axisEvidence: axisEvidenceText(location),
      artifact: { resultId: "mandatory-axis-probe", path: "", digest: "" },
    };
    matched = expectedMemberKeys.some((memberKey) => axisMemberMatches(probe, memberKey));
  }, () => {});
  return matched;
}

function mandatoryAxisCoverageResultIds(options: {
  readonly blockers: readonly CandidateResolutionBlocker[];
  readonly toolResults: readonly ToolResult[];
  readonly calls: ReadonlyMap<string, CandidateResolutionToolCall>;
  readonly duplicateCallIds: ReadonlySet<string>;
  readonly expectedMemberKeys?: readonly string[];
  readonly exactAxisCoverageComplete: boolean;
  readonly historicalSnapshotStrict: boolean;
}): ReadonlySet<string> {
  if (options.expectedMemberKeys === undefined) return new Set();
  if (options.exactAxisCoverageComplete && !options.historicalSnapshotStrict) return new Set();
  const indexedResults = new Map(options.toolResults.map((result) => [result.id, result]));
  return new Set(options.blockers.flatMap((blocker) => {
    if (blocker.kind !== "coverage") return [];
    const result = indexedResults.get(blocker.resultId);
    if (result === undefined) return [blocker.resultId];
    const call = recordedCallIdentity({
      result,
      calls: options.calls,
      duplicateCallIds: options.duplicateCallIds,
    }) === undefined
      ? undefined
      : options.calls.get(result.id);
    return axisProbeMatches(unwrappedResult(result).content, options.expectedMemberKeys!)
      || (call !== undefined && axisProbeMatches(call.arguments, options.expectedMemberKeys!))
      ? [blocker.resultId]
      : [];
  }));
}

function settledAxisCoverageComplete(options: {
  readonly toolResults: readonly ToolResult[];
  readonly calls: ReadonlyMap<string, CandidateResolutionToolCall>;
  readonly callIndexes: ReadonlyMap<string, number>;
  readonly duplicateCallIds: ReadonlySet<string>;
  readonly expectedMemberKeys?: readonly string[];
}): boolean {
  if (options.expectedMemberKeys === undefined || options.expectedMemberKeys.length === 0) return false;
  return mandatoryAxisCoverageForExpectedKeys({
    ...options,
    expectedMemberKeys: options.expectedMemberKeys,
  }).exact;
}

function uniqueOrderedMandatoryAxisBatchProof(
  batches: readonly CandidateCollectionBatchEvidence[],
  expectedMemberKeys: readonly string[],
): readonly CandidateCollectionBatchEvidence[] | undefined {
  interface ProofState {
    readonly ways: number;
    readonly batches?: readonly CandidateCollectionBatchEvidence[];
  }

  // Select whole batches in authenticated call-plan order. Skipping a superseded or overlapping
  // batch is safe only when exactly one remaining subset proves the complete ordered task axis.
  let states = new Map<number, ProofState>([[0, { ways: 1, batches: [] }]]);
  for (const batch of batches) {
    const next = new Map(states);
    for (const [offset, state] of states) {
      const end = offset + batch.members.length;
      if (batch.members.length === 0 || end > expectedMemberKeys.length) continue;
      const expectedSlice = expectedMemberKeys.slice(offset, end);
      const batchIdentitiesUnique = new Set(batch.members.map((member) => member.identity)).size
        === batch.members.length;
      if (!batchIdentitiesUnique || !uniqueOrderedAxisAssignment(batch.members, expectedSlice)) continue;

      const existing = next.get(end);
      const ways = Math.min(2, (existing?.ways ?? 0) + state.ways);
      next.set(end, {
        ways,
        ...(ways === 1 && state.batches !== undefined
          ? { batches: [...state.batches, batch] }
          : {}),
      });
    }
    states = next;
  }

  const proof = states.get(expectedMemberKeys.length);
  if (proof?.ways !== 1 || proof.batches === undefined) return undefined;
  const members = proof.batches.flatMap((batch) => batch.members);
  const identitiesUnique = new Set(members.map((member) => member.identity)).size === members.length;
  return members.length === expectedMemberKeys.length
    && identitiesUnique
    && uniqueOrderedAxisAssignment(members, expectedMemberKeys)
    ? proof.batches
    : undefined;
}

function mandatoryAxisCoverageForExpectedKeys(options: {
  readonly toolResults: readonly ToolResult[];
  readonly calls: ReadonlyMap<string, CandidateResolutionToolCall>;
  readonly callIndexes: ReadonlyMap<string, number>;
  readonly duplicateCallIds: ReadonlySet<string>;
  readonly expectedMemberKeys: readonly string[];
}): CandidateResolutionMandatoryAxisCoverage {
  const resultIndexes = new Map<string, number>();
  const duplicateResultIds = new Set<string>();
  options.toolResults.forEach((result, index) => {
    if (resultIndexes.has(result.id)) duplicateResultIds.add(result.id);
    else resultIndexes.set(result.id, index);
  });
  const batches: CandidateCollectionBatchEvidence[] = [];
  for (const result of options.toolResults) {
    if (unwrappedResult(result).name !== "web_fetch_many") continue;
    if (duplicateResultIds.has(result.id) || options.duplicateCallIds.has(result.id)) continue;
    const resultIndex = resultIndexes.get(result.id);
    const call = options.calls.get(result.id);
    const callIndex = options.callIndexes.get(result.id);
    if (resultIndex === undefined || call === undefined || callIndex === undefined) continue;
    const batch = completeCollectionBatch({ result, resultIndex, callIndex, call });
    if (batch !== undefined) batches.push(batch);
  }
  // Call-plan order plus each settled batch's item order is the only positive collection order.
  batches.sort((left, right) => left.callIndex - right.callIndex);
  const members = batches.flatMap((batch) => batch.members);
  const compatibleExpectedIndexes = members.map((member) => options.expectedMemberKeys.flatMap(
    (expectedMemberKey, expectedIndex) => axisMemberMatches(member, expectedMemberKey)
      ? [expectedIndex]
      : [],
  ));

  // Count the maximum proven coverage without letting model labels choose identities or order.
  const expectedToMember = Array.from({ length: options.expectedMemberKeys.length }, () => -1);
  const assign = (memberIndex: number, visitedExpected: Set<number>): boolean => {
    for (const expectedIndex of compatibleExpectedIndexes[memberIndex] ?? []) {
      if (visitedExpected.has(expectedIndex)) continue;
      visitedExpected.add(expectedIndex);
      const previousMember = expectedToMember[expectedIndex]!;
      if (previousMember < 0 || assign(previousMember, visitedExpected)) {
        expectedToMember[expectedIndex] = memberIndex;
        return true;
      }
    }
    return false;
  };
  for (const memberIndex of members.keys()) assign(memberIndex, new Set());
  const missing = options.expectedMemberKeys.filter((_key, expectedIndex) => (
    expectedToMember[expectedIndex] === -1
  ));
  const covered = options.expectedMemberKeys.length - missing.length;
  const exact = uniqueOrderedMandatoryAxisBatchProof(batches, options.expectedMemberKeys) !== undefined;
  const closureStatus = exact
    ? "exact"
    : missing.length > 0
      ? "missing-members"
      : "non-authoritative-proof";
  return {
    protocol: CANDIDATE_MANDATORY_AXIS_COVERAGE_PROTOCOL,
    expected: options.expectedMemberKeys.length,
    expectedKeys: [...options.expectedMemberKeys],
    covered,
    missing,
    exact,
    closureStatus,
    // This is the lower bound for missing-member acquisition, not a promise that more evidence
    // can remove an already complete but non-authoritative proof set.
    minAdditionalBatches: Math.ceil(missing.length / WEB_FETCH_BATCH_MAX_REQUESTS),
  };
}

export function candidateResolutionMandatoryAxisCoverage(options: {
  readonly contract: Pick<AnswerContractTaskShape,
    | "completePeriodPanel"
    | "collectionCardinality"
    | "expectedCollectionArity"
    | "expectedPeriodCount"
  >;
  readonly taskText: string;
  readonly toolResults: readonly ToolResult[];
  readonly toolCalls?: readonly CandidateResolutionToolCall[];
}): CandidateResolutionMandatoryAxisCoverage | undefined {
  const expected = options.contract.collectionCardinality
    ? options.contract.expectedCollectionArity
    : options.contract.completePeriodPanel
      ? options.contract.expectedPeriodCount
      : undefined;
  if (
    expected === undefined
    || !Number.isSafeInteger(expected)
    || expected <= 0
  ) return undefined;
  const expectedMemberKeys = hostCollectionMemberKeys(options.taskText, expected);
  if (expectedMemberKeys === undefined || expectedMemberKeys.length !== expected) return undefined;
  const indexedCalls = toolCallIndex(options.toolCalls ?? []);
  return mandatoryAxisCoverageForExpectedKeys({
    toolResults: options.toolResults,
    calls: indexedCalls.calls,
    callIndexes: indexedCalls.indexes,
    duplicateCallIds: indexedCalls.duplicateIds,
    expectedMemberKeys,
  });
}

function exactAcquisitionRetry(options: {
  readonly blockerResultId: string;
  readonly replacementResult: ToolResult;
  readonly calls: ReadonlyMap<string, CandidateResolutionToolCall>;
}): boolean {
  const blockerCall = options.calls.get(options.blockerResultId);
  const replacementCall = options.calls.get(options.replacementResult.id);
  const replacementName = unwrappedResult(options.replacementResult).name;
  if (
    blockerCall === undefined
    || replacementCall === undefined
    || blockerCall.name !== replacementCall.name
    || replacementCall.name !== replacementName
    || !ACQUISITION_TOOL_RE.test(replacementName)
  ) return false;
  // Planned arguments identify the exact failed operation being retried; they never establish the
  // settled collection member identity, which remains owned by the replacement result's URL/title.
  return stableJson(blockerCall.arguments) === stableJson(replacementCall.arguments);
}

function exactToolRetry(options: {
  readonly blockerResultId: string;
  readonly replacementResult: ToolResult;
  readonly calls: ReadonlyMap<string, CandidateResolutionToolCall>;
}): boolean {
  const blockerCall = options.calls.get(options.blockerResultId);
  const replacementCall = options.calls.get(options.replacementResult.id);
  const replacementName = unwrappedResult(options.replacementResult).name;
  return blockerCall !== undefined
    && replacementCall !== undefined
    && blockerCall.name === replacementCall.name
    && replacementCall.name === replacementName
    && stableJson(blockerCall.arguments) === stableJson(replacementCall.arguments);
}

function compatibleComputeRetry(options: {
  readonly blockerResultId: string;
  readonly replacementResult: ToolResult;
  readonly calls: ReadonlyMap<string, CandidateResolutionToolCall>;
}): boolean {
  return exactToolRetry(options);
}

function escapedRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function commandDefinesUntrustedReader(command: string): boolean {
  const reader = "(?:open|readFile|readFileSync|read_text|read_bytes|load|Path)";
  // Remove only canonical module bindings. Any later reassignment remains visible and invalidates
  // the static read claim; this is a binding check, not a claim that the host traced execution.
  const withoutTrustedBindings = command
    .replace(
      /\b(?:const|let|var)\s*\{[^{}]*\b(?:readFile|readFileSync)\b[^{}]*\}\s*=\s*require\s*\(\s*["'](?:node:)?fs["']\s*\)/giu,
      " ",
    )
    .replace(
      /\bimport\s*\{[^{}]*\b(?:readFile|readFileSync)\b[^{}]*\}\s*from\s*["'](?:node:)?fs["']/giu,
      " ",
    );
  return new RegExp(
    [
      `\\b(?:const|let|var)\\s+${reader}\\s*=`,
      `\\b(?:def|function)\\s+${reader}\\s*\\(`,
      `\\b${reader}\\s*=\\s*(?:function\\b|(?:async\\s*)?\\(?[^=]*=>|lambda\\b)`,
      `\\b${reader}\\s*:\\s*(?:function\\b|(?:async\\s*)?\\(?[^=]*=>|lambda\\b)`,
      `\\b${reader}\\s*\\([^)]*\\)\\s*\\{`,
      `(?:\\([^)]*\\b${reader}\\b[^)]*\\)|\\b${reader}\\b)\\s*=>`,
    ].join("|"),
    "iu",
  ).test(withoutTrustedBindings);
}

function commandReadsArtifact(command: string, artifactPath: string): boolean {
  if (!evidenceContains(command, artifactPath)) return false;
  const executable = command
    .replace(/\/\*[\s\S]*?\*\//gu, " ")
    .replace(/(^|\s)\/\/[^\n]*/gu, "$1 ")
    .replace(/(^|\s)#[^\n]*/gu, "$1 ");
  const path = escapedRegExp(artifactPath);
  const quotedPath = `["'\`]${path}["'\`]`;
  const directRead = new RegExp(
    `\\b(?:open|readFile|readFileSync|read_text|read_bytes|json\\.load|load)\\s*\\(\\s*${quotedPath}`,
    "iu",
  );
  const pathObjectRead = new RegExp(
    `\\b(?:Path|pathlib\\.Path)\\s*\\(\\s*${quotedPath}\\s*\\)\\s*\\.\\s*(?:read_text|read_bytes)\\s*\\(`,
    "iu",
  );
  const shellRead = new RegExp(
    `\\b(?:cat|jq|awk|sed|grep|rg)\\b[^\\n;|&]*?(?:${quotedPath}|${path}(?=\\s|$))`,
    "iu",
  );
  const staticReaderBindingTrusted = !commandDefinesUntrustedReader(executable);
  return (staticReaderBindingTrusted && (directRead.test(executable) || pathObjectRead.test(executable)))
    || shellRead.test(executable);
}

function executionCommandText(result: ToolResult): string {
  const body = decodedRecord(unwrappedResult(result).content);
  const evidence = record(body?.["evidence"]);
  const commandLine = stringArray(evidence?.["commandLine"]);
  return commandLine === undefined ? "" : commandLine.join("\n");
}

function executionStdoutText(result: ToolResult): string {
  const body = decodedRecord(unwrappedResult(result).content);
  return typeof body?.["stdout"] === "string" ? body["stdout"] : "";
}

function computationOutputObserved(result: ToolResult, output: string): boolean {
  const visibleLines = executionStdoutText(result)
    .split(/\r?\n/gu)
    .filter((line) => !line.includes(CANDIDATE_COMPUTATION_RECEIPT_MARKER))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return visibleLines.includes(output.trim());
}

function executableCommandText(result: ToolResult): string {
  // Treat the entire runtime-recorded command as executable evidence. Receipt sentinels are an
  // output framing convention, not a trustworthy code boundary: a program can construct either
  // sentinel from fragments, escapes, or variables. The dependency audit below therefore cannot
  // rely on finding one contiguous marker literal in model-authored source.
  return executionCommandText(result);
}

function hostExecutedCommand(result: ToolResult): boolean {
  if (!semanticallySuccessfulResult(result)) return false;
  const unwrapped = unwrappedResult(result);
  if (!HOST_COMMAND_TOOL_RE.test(unwrapped.name)) return false;
  const body = decodedRecord(unwrapped.content);
  return finiteInteger(body?.["exitCode"]) === 0
    && body?.["timedOut"] === false
    && executionCommandText(result).length > 0;
}

interface CommandDependencyEvidence {
  readonly artifactPaths: ReadonlySet<string>;
  readonly inlineTaskInputs: boolean;
  readonly hardcodedOutput: boolean;
  readonly dataDependentDivision: boolean;
  readonly percentageScaling: boolean;
  readonly fingerprint?: string;
}

function expressionContainsCandidateLiteral(expression: string, candidate: string): boolean {
  const value = candidate.trim();
  if (value.length === 0) return false;
  const quoted = new RegExp(`(["'\x60])${escapedRegExp(value)}\\1`, "u");
  if (quoted.test(expression)) return true;
  if (!/^[+-]?\d+(?:\.\d+)?$/u.test(value)) return false;
  return new RegExp(
    `(?:^|[^a-z0-9.])${escapedRegExp(value)}(?:$|[^a-z0-9.])`,
    "u",
  ).test(expression);
}

function numericConstant(value: string): number | undefined {
  const normalized = value.trim();
  if (!/^(?:0x[a-f0-9]+|\d+)$/iu.test(normalized)) return undefined;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0x10ffff ? parsed : undefined;
}

function expressionContainsEncodedCandidate(expression: string, candidate: string): boolean {
  const expectedCodePoints = [...candidate].map((character) => character.codePointAt(0)!);
  const expectedBytes = [...new TextEncoder().encode(candidate)];
  if (expectedCodePoints.length === 0) return false;
  const sequenceMatches = (values: readonly number[]): boolean => (
    (values.length === expectedCodePoints.length
      && values.every((value, index) => value === expectedCodePoints[index]))
    || (values.length === expectedBytes.length
      && values.every((value, index) => value === expectedBytes[index]))
  );
  const numericSequence = (value: string): readonly number[] | undefined => {
    const parts = value.split(",").map((part) => numericConstant(part));
    return parts.length > 0 && parts.every((part) => part !== undefined)
      ? parts as readonly number[]
      : undefined;
  };

  for (const match of expression.matchAll(/\[((?:\s*(?:0x[a-f0-9]+|\d+)\s*,?)+)\]/giu)) {
    const values = numericSequence(match[1] ?? "");
    if (values !== undefined && sequenceMatches(values)) return true;
  }
  for (const match of expression.matchAll(
    /\b(?:String\.)?(?:fromCharCode|fromCodePoint)\s*\(([^)]*)\)|\b(?:Buffer\.from|Uint8Array\.from|bytes)\s*\(\s*\[([^\]]*)\]|\bchr\s*\(([^)]*)\)/giu,
  )) {
    const argumentsText = match[1] ?? match[2] ?? match[3] ?? "";
    const values = numericSequence(argumentsText);
    if (values !== undefined && sequenceMatches(values)) return true;
    const constantOnlyRemainder = argumentsText
      .replace(/(?:0x[a-f0-9]+|\d+(?:\.\d+)?)/giu, "")
      .replace(/[\s,+\-*\/%().&|^<>~]/gu, "");
    if (/\d/u.test(argumentsText) && constantOnlyRemainder.length === 0) return true;
    // If every code point of the candidate is embedded in an encoding constructor, fail closed
    // even when dummy data-derived terms are added and subtracted around those constants.
    const constants = [...argumentsText.matchAll(/(?:^|[^a-z0-9])((?:0x[a-f0-9]+|\d+))(?![a-z0-9])/giu)]
      .flatMap((entry) => {
        const parsed = numericConstant(entry[1] ?? "");
        return parsed === undefined ? [] : [parsed];
      });
    if (expectedCodePoints.every((codePoint) => constants.includes(codePoint))) return true;
  }
  return false;
}

function commandHasCandidateAssertion(command: string, candidate: string): boolean {
  const executable = command
    .replace(/\/\*[\s\S]*?\*\//gu, " ")
    .replace(/(^|\s)\/\/[^\n]*/gu, "$1 ")
    .replace(/(^|\s)#[^\n]*/gu, "$1 ");
  const candidateBindings = new Set<string>();
  const referencesCandidateBinding = (value: string): boolean => [...candidateBindings].some(
    (binding) => new RegExp(
      `(?:^|[^a-z0-9_$])${escapedRegExp(binding)}(?:$|[^a-z0-9_$])`,
      "iu",
    ).test(value),
  );
  const statements = executable.split(/[;\n]+/gu).map((statement) => statement.trim()).filter(Boolean);
  for (const statement of statements) {
    const assignment = statement.match(
      /(?:^|[{}]\s*|\b(?:const|let|var)\s+)([a-z_$][a-z0-9_$]*)\s*=\s*([\s\S]+)$/iu,
    );
    if (
      assignment !== null
      && (
        expressionContainsCandidateLiteral(assignment[2]!, candidate)
        || expressionContainsEncodedCandidate(assignment[2]!, candidate)
        || referencesCandidateBinding(assignment[2]!)
      )
    ) candidateBindings.add(assignment[1]!);
    const assertion = /\b(?:assert|expect|verify|check)\s*(?:\.|\()/iu.test(statement)
      || /(?:===|!==|==|!=|>=|<=|>|<)/u.test(executableOperatorText(statement));
    if (!assertion) continue;
    if (
      expressionContainsCandidateLiteral(statement, candidate)
      || expressionContainsEncodedCandidate(statement, candidate)
      || referencesCandidateBinding(statement)
    ) return true;
  }
  return false;
}

function commandPrecommitsReceiptOutput(command: string, candidate: string): boolean {
  const normalized = command.replace(/\\(["'`])/gu, "$1");
  const value = escapedRegExp(candidate.trim());
  if (value.length === 0) return false;
  if (new RegExp(
    `(?:["']?output["']?\\s*[:=]\\s*)(["'\x60])${value}\\1`,
    "iu",
  ).test(normalized)) return true;

  const candidateBindings = new Set<string>();
  const referencesCandidateBinding = (expression: string): boolean => [...candidateBindings].some(
    (binding) => new RegExp(
      `(?:^|[^a-z0-9_$])${escapedRegExp(binding)}(?:$|[^a-z0-9_$])`,
      "iu",
    ).test(expression),
  );
  for (const statement of normalized.split(/[;\n]+/gu).map((entry) => entry.trim()).filter(Boolean)) {
    const assignment = statement.match(
      /(?:^|[{}]\s*|\b(?:const|let|var)\s+)([a-z_$][a-z0-9_$]*)\s*=\s*([\s\S]+)$/iu,
    );
    const expression = assignment?.[2] ?? statement;
    const candidateBound = expressionContainsCandidateLiteral(expression, candidate)
      || expressionContainsEncodedCandidate(expression, candidate)
      || referencesCandidateBinding(expression);
    if (assignment !== null && candidateBound) candidateBindings.add(assignment[1]!);
    if (/["']?output["']?\s*[:=]/iu.test(statement) && candidateBound) return true;
  }
  return false;
}

function executableOperatorText(expression: string): string {
  return expression
    .replace(/'(?:\\.|[^'\\])*'/gu, " ")
    .replace(/"(?:\\.|[^"\\])*"/gu, " ")
    .replace(/`(?:\\.|[^`\\])*`/gu, " ");
}

function expressionHasDivision(expression: string): boolean {
  return /\/(?![/*])/u.test(executableOperatorText(expression));
}

function expressionHasPercentageScaling(expression: string): boolean {
  const executable = executableOperatorText(expression);
  return /(?:\*\s*100(?:\.0+)?\b|\b100(?:\.0+)?\s*\*)/u.test(executable);
}

function statementAlgorithmFeatures(statement: string): readonly string[] {
  const features: string[] = [];
  const checks: readonly [string, RegExp][] = [
    ["filter", /\.filter\s*\(|\bfilter\s*\(/iu],
    ["reduce", /\.reduce\s*\(|\breduce\s*\(/iu],
    ["map", /\.map\s*\(|\bmap\s*\(/iu],
    ["loop", /\b(?:for|while)\b/iu],
    ["predicate", /\.(?:some|every|find)\s*\(|\b(?:any|all)\s*\(/iu],
    ["aggregate", /\b(?:sum|count|len)\s*\(|\.length\b/iu],
    ["match", /\b(?:match|test|search|includes)\s*\(|\.match\s*\(/iu],
    ["split", /\.split\s*\(/iu],
    ["sort", /\.sort\s*\(|\bsorted\s*\(/iu],
    ["index", /\[[^\]]+\]/u],
    ["arithmetic", /(?:[+*/%]|-(?!>))/u],
    ["comparison", /(?:===|!==|==|!=|>=|<=|>|<)/u],
    ["property", /\.[a-z_$][a-z0-9_$]*/iu],
  ];
  for (const [name, pattern] of checks) if (pattern.test(statement)) features.push(name);
  return features;
}

function constantArithmeticValue(
  expression: string,
  bindings: ReadonlyMap<string, number> = new Map(),
): number | undefined {
  const tokens: string[] = [];
  let cursor = 0;
  while (cursor < expression.length) {
    const whitespace = /^\s+/u.exec(expression.slice(cursor));
    if (whitespace !== null) {
      cursor += whitespace[0].length;
      continue;
    }
    const token = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|^[a-z_$][a-z0-9_$]*|^[()+\-*/%]/iu.exec(
      expression.slice(cursor),
    );
    if (token === null) return undefined;
    tokens.push(token[0]!);
    cursor += token[0]!.length;
  }
  if (tokens.length === 0) return undefined;

  let index = 0;
  const primary = (): number | undefined => {
    const token = tokens[index];
    if (token === "+" || token === "-") {
      index += 1;
      const value = primary();
      return value === undefined ? undefined : token === "-" ? -value : value;
    }
    if (token === "(") {
      index += 1;
      const value = additive();
      if (tokens[index] !== ")") return undefined;
      index += 1;
      return value;
    }
    if (token !== undefined && /^[a-z_$][a-z0-9_$]*$/iu.test(token)) {
      index += 1;
      return bindings.get(token);
    }
    if (token === undefined || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(token)) {
      return undefined;
    }
    index += 1;
    const value = Number(token);
    return Number.isFinite(value) ? value : undefined;
  };
  const multiplicative = (): number | undefined => {
    let value = primary();
    if (value === undefined) return undefined;
    while (tokens[index] === "*" || tokens[index] === "/" || tokens[index] === "%") {
      const operator = tokens[index++]!;
      const right = primary();
      if (right === undefined || ((operator === "/" || operator === "%") && right === 0)) {
        return undefined;
      }
      value = operator === "*" ? value * right : operator === "/" ? value / right : value % right;
      if (!Number.isFinite(value)) return undefined;
    }
    return value;
  };
  const additive = (): number | undefined => {
    let value = multiplicative();
    if (value === undefined) return undefined;
    while (tokens[index] === "+" || tokens[index] === "-") {
      const operator = tokens[index++]!;
      const right = multiplicative();
      if (right === undefined) return undefined;
      value = operator === "+" ? value + right : value - right;
      if (!Number.isFinite(value)) return undefined;
    }
    return value;
  };
  const value = additive();
  return value !== undefined && index === tokens.length ? value : undefined;
}

type DependencyExpressionNode =
  | {
      readonly kind: "literal";
      readonly value: number | string | boolean | null | undefined;
      readonly taskOrigin: string | undefined;
      readonly artifactOrigin: string | undefined;
    }
  | { readonly kind: "identifier"; readonly name: string }
  | { readonly kind: "array"; readonly elements: readonly DependencyExpressionNode[] }
  | { readonly kind: "unary"; readonly operator: string; readonly argument: DependencyExpressionNode }
  | {
      readonly kind: "binary";
      readonly operator: string;
      readonly left: DependencyExpressionNode;
      readonly right: DependencyExpressionNode;
    }
  | {
      readonly kind: "conditional";
      readonly test: DependencyExpressionNode;
      readonly consequent: DependencyExpressionNode;
      readonly alternate: DependencyExpressionNode;
    }
  | {
      readonly kind: "member";
      readonly object: DependencyExpressionNode;
      readonly property: string | DependencyExpressionNode;
      readonly computed: boolean;
    }
  | {
      readonly kind: "call";
      readonly callee: DependencyExpressionNode;
      readonly arguments: readonly DependencyExpressionNode[];
    }
  | {
      readonly kind: "arrow";
      readonly parameters: readonly string[];
      readonly body: DependencyExpressionNode;
    };

interface DependencyExpressionToken {
  readonly kind: "number" | "string" | "identifier" | "operator" | "eof";
  readonly text: string;
  readonly value: number | string | undefined;
}

function dependencyExpressionTokens(expression: string): readonly DependencyExpressionToken[] | undefined {
  if (expression.length > 8_192) return undefined;
  const tokens: DependencyExpressionToken[] = [];
  const operators = [
    "===", "!==", ">>>", "**", "=>", "&&", "||", "??", "==", "!=", "<=", ">=",
    "<<", ">>", "?.", "+", "-", "*", "/", "%", "&", "|", "^", "!", "~", "<", ">",
    "?", ":", ",", ".", "(", ")", "[", "]",
  ];
  let cursor = 0;
  while (cursor < expression.length) {
    const whitespace = /^\s+/u.exec(expression.slice(cursor));
    if (whitespace !== null) {
      cursor += whitespace[0].length;
      continue;
    }
    const numeric = /^(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)/iu.exec(expression.slice(cursor));
    if (numeric !== null) {
      const value = Number(numeric[0]);
      if (!Number.isFinite(value)) return undefined;
      tokens.push({ kind: "number", text: numeric[0], value });
      cursor += numeric[0].length;
      if (tokens.length > 256) return undefined;
      continue;
    }
    const identifier = /^[a-z_$][a-z0-9_$]*/iu.exec(expression.slice(cursor));
    if (identifier !== null) {
      tokens.push({ kind: "identifier", text: identifier[0], value: undefined });
      cursor += identifier[0].length;
      if (tokens.length > 256) return undefined;
      continue;
    }
    const quote = expression[cursor];
    if (quote === "\"" || quote === "'" || quote === "`") {
      let end = cursor + 1;
      let escaped = false;
      for (; end < expression.length; end += 1) {
        const character = expression[end]!;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (character === "\\") {
          escaped = true;
          continue;
        }
        if (character === quote) break;
        if (character === "\n" || (quote === "`" && character === "$" && expression[end + 1] === "{")) {
          return undefined;
        }
      }
      if (end >= expression.length) return undefined;
      const raw = expression.slice(cursor + 1, end);
      const decoded = raw.replace(/\\([\\'"`nrt])/gu, (_matched, character: string) => {
        if (character === "n") return "\n";
        if (character === "r") return "\r";
        if (character === "t") return "\t";
        return character;
      });
      tokens.push({ kind: "string", text: expression.slice(cursor, end + 1), value: decoded });
      cursor = end + 1;
      if (tokens.length > 256) return undefined;
      continue;
    }
    const operator = operators.find((candidate) => expression.startsWith(candidate, cursor));
    if (operator === undefined) return undefined;
    tokens.push({ kind: "operator", text: operator, value: undefined });
    cursor += operator.length;
    if (tokens.length > 256) return undefined;
  }
  tokens.push({ kind: "eof", text: "", value: undefined });
  return tokens;
}

type DependencyTaskLiteralOrigins = ReadonlyMap<string, readonly (string | undefined)[]>;

function normalizedDependencyNumber(value: string | number): string | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? String(parsed) : undefined;
}

function parseDependencyExpression(
  expression: string,
  taskLiteralOrigins: DependencyTaskLiteralOrigins = new Map(),
  artifactLiteralOrigins: ReadonlyMap<string, string> = new Map(),
): DependencyExpressionNode | undefined {
  const tokens = dependencyExpressionTokens(expression);
  if (tokens === undefined) return undefined;
  const numericLiteralIndexes = new Map<string, number>();
  const precedence = new Map<string, number>([
    [",", 1], ["||", 3], ["??", 3], ["&&", 4], ["|", 5], ["^", 6], ["&", 7],
    ["==", 8], ["!=", 8], ["===", 8], ["!==", 8],
    ["<", 9], ["<=", 9], [">", 9], [">=", 9],
    ["<<", 10], [">>", 10], [">>>", 10], ["+", 11], ["-", 11],
    ["*", 12], ["/", 12], ["%", 12], ["**", 13],
  ]);
  let index = 0;
  let nodeCount = 0;
  const token = (): DependencyExpressionToken => tokens[index]!;
  const consume = (text?: string): DependencyExpressionToken | undefined => {
    const current = token();
    if (text !== undefined && current.text !== text) return undefined;
    index += 1;
    return current;
  };
  const make = <T extends DependencyExpressionNode>(node: T): T | undefined => {
    nodeCount += 1;
    return nodeCount <= 512 ? node : undefined;
  };
  let parse: (minimumPrecedence: number, depth: number) => DependencyExpressionNode | undefined;
  const postfix = (initial: DependencyExpressionNode, depth: number): DependencyExpressionNode | undefined => {
    let value = initial;
    while (depth <= 32) {
      if (token().text === "." || token().text === "?.") {
        consume();
        const property = consume();
        if (property?.kind !== "identifier") return undefined;
        const member = make({ kind: "member", object: value, property: property.text, computed: false });
        if (member === undefined) return undefined;
        value = member;
        continue;
      }
      if (token().text === "[") {
        consume("[");
        const property = parse(0, depth + 1);
        if (property === undefined || consume("]") === undefined) return undefined;
        const member = make({ kind: "member", object: value, property, computed: true });
        if (member === undefined) return undefined;
        value = member;
        continue;
      }
      if (token().text === "(") {
        consume("(");
        const argumentsList: DependencyExpressionNode[] = [];
        if (token().text !== ")") {
          while (true) {
            const argument = parse(2, depth + 1);
            if (argument === undefined) return undefined;
            argumentsList.push(argument);
            if (argumentsList.length > 32) return undefined;
            if (token().text !== ",") break;
            consume(",");
          }
        }
        if (consume(")") === undefined) return undefined;
        const call = make({ kind: "call", callee: value, arguments: argumentsList });
        if (call === undefined) return undefined;
        value = call;
        continue;
      }
      break;
    }
    return value;
  };
  const prefix = (depth: number): DependencyExpressionNode | undefined => {
    if (depth > 32) return undefined;
    const current = token();
    if (current.kind === "number" || current.kind === "string") {
      consume();
      const normalized = current.kind === "number"
        ? normalizedDependencyNumber(current.value as number)
        : undefined;
      const literalIndex = normalized === undefined ? undefined : (numericLiteralIndexes.get(normalized) ?? 0);
      if (normalized !== undefined && literalIndex !== undefined) {
        numericLiteralIndexes.set(normalized, literalIndex + 1);
      }
      const literal = make({
        kind: "literal",
        value: current.value!,
        taskOrigin: normalized === undefined || literalIndex === undefined
          ? undefined
          : taskLiteralOrigins.get(normalized)?.[literalIndex],
        artifactOrigin: typeof current.value === "string"
          ? artifactLiteralOrigins.get(current.value)
          : undefined,
      });
      return literal === undefined ? undefined : postfix(literal, depth);
    }
    if (current.kind === "identifier") {
      consume();
      if (token().text === "=>") {
        consume("=>");
        const body = parse(2, depth + 1);
        return body === undefined ? undefined : make({ kind: "arrow", parameters: [current.text], body });
      }
      const literal = current.text === "true" ? true
        : current.text === "false" ? false
          : current.text === "null" ? null
            : current.text === "undefined" ? undefined
              : undefined;
      const value = new Set(["true", "false", "null", "undefined"]).has(current.text)
        ? make({ kind: "literal", value: literal, taskOrigin: undefined, artifactOrigin: undefined })
        : make({ kind: "identifier", name: current.text });
      return value === undefined ? undefined : postfix(value, depth);
    }
    if (current.text === "(") {
      const savedIndex = index;
      consume("(");
      const parameters: string[] = [];
      let parameterList = true;
      if (token().text !== ")") {
        while (true) {
          if (token().kind !== "identifier") {
            parameterList = false;
            break;
          }
          parameters.push(token().text);
          consume();
          if (token().text !== ",") break;
          consume(",");
        }
      }
      if (parameterList && token().text === ")") {
        consume(")");
        if (token().text === "=>") {
          consume("=>");
          const body = parse(2, depth + 1);
          const arrow = body === undefined ? undefined : make({ kind: "arrow", parameters, body });
          return arrow === undefined ? undefined : postfix(arrow, depth);
        }
      }
      index = savedIndex;
      consume("(");
      const grouped = parse(0, depth + 1);
      if (grouped === undefined || consume(")") === undefined) return undefined;
      return postfix(grouped, depth);
    }
    if (current.text === "[") {
      consume("[");
      const elements: DependencyExpressionNode[] = [];
      if (token().text !== "]") {
        while (true) {
          const element = parse(2, depth + 1);
          if (element === undefined) return undefined;
          elements.push(element);
          if (elements.length > 64) return undefined;
          if (token().text !== ",") break;
          consume(",");
        }
      }
      if (consume("]") === undefined) return undefined;
      const array = make({ kind: "array", elements });
      return array === undefined ? undefined : postfix(array, depth);
    }
    if (new Set(["+", "-", "!", "~"]).has(current.text)) {
      consume();
      const argument = prefix(depth + 1);
      const unary = argument === undefined
        ? undefined
        : make({ kind: "unary", operator: current.text, argument });
      return unary === undefined ? undefined : postfix(unary, depth);
    }
    return undefined;
  };
  parse = (minimumPrecedence: number, depth: number): DependencyExpressionNode | undefined => {
    if (depth > 32) return undefined;
    const initial = prefix(depth);
    if (initial === undefined) return undefined;
    let left: DependencyExpressionNode = initial;
    while (true) {
      if (token().text === "?" && minimumPrecedence <= 2) {
        consume("?");
        const consequent = parse(0, depth + 1);
        if (consequent === undefined || consume(":") === undefined) return undefined;
        const alternate = parse(2, depth + 1);
        if (alternate === undefined) return undefined;
        const conditional: DependencyExpressionNode | undefined = make({
          kind: "conditional", test: left, consequent, alternate,
        });
        if (conditional === undefined) return undefined;
        left = conditional;
        continue;
      }
      const operator = token().text;
      const operatorPrecedence = precedence.get(operator);
      if (operatorPrecedence === undefined || operatorPrecedence < minimumPrecedence) break;
      consume();
      const right = parse(operator === "**" ? operatorPrecedence : operatorPrecedence + 1, depth + 1);
      if (right === undefined) return undefined;
      const binary: DependencyExpressionNode | undefined = make({ kind: "binary", operator, left, right });
      if (binary === undefined) return undefined;
      left = binary;
    }
    return left;
  };
  const parsed = parse(0, 0);
  return parsed !== undefined && token().kind === "eof" ? parsed : undefined;
}

type DependencyInfluence = "none" | "exceptional" | "value";
type DependencyConstant = number | string | boolean | null | undefined;

interface DependencyNumericFacts {
  readonly finite: boolean;
  readonly integer: boolean;
  readonly min: number | undefined;
  readonly max: number | undefined;
}

interface DependencySemanticValue {
  readonly influence: DependencyInfluence;
  readonly kind: "unknown" | "number" | "string" | "boolean" | "array" | "function";
  readonly exactKnown: boolean;
  readonly exact: DependencyConstant;
  readonly symbol: string | undefined;
  readonly numeric: DependencyNumericFacts | undefined;
  readonly elements: readonly DependencySemanticValue[] | undefined;
  readonly length: DependencyNumericFacts | undefined;
  readonly lengthInfluence: DependencyInfluence | undefined;
  readonly callable: {
    readonly parameters: readonly string[];
    readonly body: DependencyExpressionNode;
  } | undefined;
}

function dependencyInfluence(...values: readonly DependencyInfluence[]): DependencyInfluence {
  return values.includes("value") ? "value" : values.includes("exceptional") ? "exceptional" : "none";
}

function dependencyNumber(value: number, influence: DependencyInfluence = "none"): DependencySemanticValue {
  return {
    influence,
    kind: "number",
    exactKnown: true,
    exact: value,
    symbol: `number:${Object.is(value, -0) ? "-0" : String(value)}`,
    numeric: { finite: Number.isFinite(value), integer: Number.isInteger(value), min: value, max: value },
    elements: undefined,
    length: undefined,
    lengthInfluence: undefined,
    callable: undefined,
  };
}

function dependencyUnknown(options: {
  readonly influence?: DependencyInfluence;
  readonly kind?: DependencySemanticValue["kind"];
  readonly symbol?: string | undefined;
  readonly numeric?: DependencyNumericFacts;
  readonly elements?: readonly DependencySemanticValue[];
  readonly length?: DependencyNumericFacts;
  readonly lengthInfluence?: DependencyInfluence;
  readonly callable?: DependencySemanticValue["callable"];
} = {}): DependencySemanticValue {
  return {
    influence: options.influence ?? "none",
    kind: options.kind ?? "unknown",
    exactKnown: false,
    exact: undefined,
    symbol: options.symbol,
    numeric: options.numeric,
    elements: options.elements,
    length: options.length,
    lengthInfluence: options.lengthInfluence,
    callable: options.callable,
  };
}

function dependencyLiteral(value: DependencyConstant): DependencySemanticValue {
  if (typeof value === "number") return dependencyNumber(value);
  return {
    influence: "none",
    kind: typeof value === "string" ? "string" : typeof value === "boolean" ? "boolean" : "unknown",
    exactKnown: true,
    exact: value,
    symbol: `${typeof value}:${String(value)}`,
    numeric: undefined,
    elements: undefined,
    length: typeof value === "string"
      ? { finite: true, integer: true, min: value.length, max: value.length }
      : undefined,
    lengthInfluence: undefined,
    callable: undefined,
  };
}

function dependencyExact(
  value: DependencyConstant,
  influence: DependencyInfluence,
  symbol: string,
): DependencySemanticValue {
  return { ...dependencyLiteral(value), influence, symbol };
}

function dependencyTruth(value: DependencySemanticValue): boolean | undefined {
  if (value.exactKnown) return Boolean(value.exact);
  const numeric = value.numeric;
  if (numeric?.min !== undefined && numeric.max !== undefined) {
    if (numeric.min === 0 && numeric.max === 0) return false;
    if (numeric.min > 0 || numeric.max < 0) return true;
  }
  return undefined;
}

function dependencySameConstant(
  left: DependencySemanticValue,
  right: DependencySemanticValue,
): boolean {
  return left.exactKnown
    && right.exactKnown
    && Object.is(left.exact, right.exact)
    && left.symbol !== undefined
    && left.symbol === right.symbol;
}

function evaluateDependencyExpression(options: {
  readonly node: DependencyExpressionNode;
  readonly variable: string | undefined;
  readonly targetTaskOrigin?: string;
  readonly targetArtifactOrigin?: string;
  readonly constantBindings: ReadonlyMap<string, number>;
  readonly numericBindings: ReadonlyMap<string, DependencyNumericFacts>;
  readonly provenanceBindings?: ReadonlyMap<string, string>;
  readonly shadowedBuiltins?: ReadonlySet<string>;
  readonly localBindings?: ReadonlyMap<string, DependencySemanticValue>;
  readonly depth?: number;
}): DependencySemanticValue | undefined {
  const depth = options.depth ?? 0;
  if (depth > 32) return undefined;
  const evaluate = (
    node: DependencyExpressionNode,
    localBindings = options.localBindings,
  ): DependencySemanticValue | undefined => evaluateDependencyExpression({
    ...options,
    node,
    ...(localBindings === undefined ? {} : { localBindings }),
    depth: depth + 1,
  });
  const node = options.node;
  if (node.kind === "literal") {
    const literal = dependencyLiteral(node.value);
    const selectedOrigin = node.taskOrigin !== undefined && node.taskOrigin === options.targetTaskOrigin
      ? node.taskOrigin
      : node.artifactOrigin !== undefined && node.artifactOrigin === options.targetArtifactOrigin
        ? node.artifactOrigin
        : undefined;
    const provenance = node.taskOrigin ?? node.artifactOrigin;
    if (provenance === undefined) return literal;
    return {
      ...literal,
      influence: selectedOrigin === undefined ? "none" : "value",
      symbol: provenance,
    };
  }
  if (node.kind === "identifier") {
    const local = options.localBindings?.get(node.name);
    if (local !== undefined) return local;
    const constant = options.constantBindings.get(node.name);
    const provenance = options.provenanceBindings?.get(node.name) ?? `identifier:${node.name}`;
    // Exactness and provenance are independent facts. A task/source-derived variable can be
    // statically known while still influencing the result; dropping that influence here makes
    // ordinary `const left = 4; output = left * right` programs look input-free. The operator
    // rules below still erase the influence for true cancellations such as x - x or x * 0.
    if (constant !== undefined) {
      const numeric = dependencyNumber(constant, node.name === options.variable ? "value" : "none");
      return { ...numeric, symbol: provenance };
    }
    const numeric = options.numericBindings.get(node.name);
    return dependencyUnknown({
      influence: node.name === options.variable ? "value" : "none",
      symbol: provenance,
      ...(numeric === undefined ? {} : { kind: "number", numeric }),
    });
  }
  if (node.kind === "array") {
    const elements = node.elements.map((element) => evaluate(element));
    if (elements.some((element) => element === undefined)) return undefined;
    const values = elements as readonly DependencySemanticValue[];
    return dependencyUnknown({
      influence: dependencyInfluence(...values.map((value) => value.influence)),
      kind: "array",
      symbol: `array:[${values.map((value) => value.symbol ?? "?").join(",")}]`,
      elements: values,
      length: { finite: true, integer: true, min: values.length, max: values.length },
      lengthInfluence: "none",
    });
  }
  if (node.kind === "arrow") {
    return dependencyUnknown({
      kind: "function",
      symbol: `arrow:${node.parameters.join(",")}`,
      callable: { parameters: node.parameters, body: node.body },
    });
  }
  if (node.kind === "unary") {
    const argument = evaluate(node.argument);
    if (argument === undefined) return undefined;
    if (node.operator === "!") {
      const truth = dependencyTruth(argument);
      return truth === undefined
        ? dependencyUnknown({ influence: argument.influence, kind: "boolean", symbol: `!${argument.symbol ?? "?"}` })
        : dependencyExact(!truth, argument.influence, `!${argument.symbol ?? "?"}`);
    }
    if (argument.exactKnown && typeof argument.exact === "number") {
      if (node.operator === "+") return { ...dependencyNumber(+argument.exact, argument.influence), symbol: argument.symbol };
      if (node.operator === "-") {
        return dependencyExact(-argument.exact, argument.influence, `(-${argument.symbol ?? "?"})`);
      }
      if (node.operator === "~") {
        return dependencyExact(~argument.exact, argument.influence, `(~${argument.symbol ?? "?"})`);
      }
    }
    if ((node.operator === "+" || node.operator === "-" || node.operator === "~") && argument.numeric !== undefined) {
      const numeric = node.operator === "-" && argument.numeric.min !== undefined && argument.numeric.max !== undefined
        ? { ...argument.numeric, min: -argument.numeric.max, max: -argument.numeric.min }
        : argument.numeric;
      return dependencyUnknown({
        influence: argument.influence,
        kind: "number",
        symbol: node.operator === "+" ? argument.symbol : `${node.operator}${argument.symbol ?? "?"}`,
        numeric,
      });
    }
    return undefined;
  }
  if (node.kind === "conditional") {
    const test = evaluate(node.test);
    if (test === undefined) return undefined;
    const truth = dependencyTruth(test);
    const consequent = evaluate(node.consequent);
    const alternate = evaluate(node.alternate);
    if (consequent === undefined || alternate === undefined) return undefined;
    if (truth === true && test.influence === "none") return consequent;
    if (truth === false && test.influence === "none") return alternate;
    if (dependencySameConstant(consequent, alternate)) return dependencyLiteral(consequent.exact);
    if (truth !== undefined) {
      const selected = truth ? consequent : alternate;
      const influence = dependencyInfluence(test.influence, selected.influence);
      const symbol = `conditional:${test.symbol ?? "?"}?${consequent.symbol ?? "?"}:${alternate.symbol ?? "?"}`;
      return selected.exactKnown
        ? dependencyExact(selected.exact, influence, symbol)
        : dependencyUnknown({ influence, kind: selected.kind, symbol });
    }
    return dependencyUnknown({
      influence: dependencyInfluence(test.influence, consequent.influence, alternate.influence),
      kind: consequent.kind === alternate.kind ? consequent.kind : "unknown",
      symbol: `conditional:${test.symbol ?? "?"}`,
    });
  }
  if (node.kind === "member") {
    const object = evaluate(node.object);
    if (object === undefined) return undefined;
    if (!node.computed) {
      const property = node.property as string;
      if (property === "length") {
        if (object.length?.min !== undefined && object.length.max !== undefined
          && object.length.min === object.length.max) {
          if (object.kind === "array" && object.elements !== undefined) {
            return dependencyNumber(object.length.min);
          }
          return dependencyExact(
            object.length.min,
            object.lengthInfluence ?? object.influence,
            `${object.symbol ?? "?"}.length`,
          );
        }
        return dependencyUnknown({
          influence: object.lengthInfluence ?? object.influence,
          kind: "number",
          symbol: `${object.symbol ?? "?"}.length`,
          numeric: object.length ?? { finite: true, integer: true, min: 0, max: undefined },
        });
      }
      return dependencyUnknown({
        influence: object.influence,
        symbol: `${object.symbol ?? "?"}.${property}`,
      });
    }
    const property = evaluate(node.property as DependencyExpressionNode);
    if (property === undefined) return undefined;
    if (object.elements !== undefined && property.numeric?.min !== undefined && property.numeric.max !== undefined) {
      const minimum = property.numeric.min;
      const maximum = property.numeric.max;
      if (Number.isInteger(minimum) && Number.isInteger(maximum)
        && minimum >= 0 && maximum < object.elements.length && maximum - minimum <= 64) {
        const selected = object.elements.slice(minimum, maximum + 1);
        const first = selected[0];
        if (first !== undefined && selected.every((entry) => dependencySameConstant(entry, first))) {
          return dependencyLiteral(first.exact);
        }
      }
    }
    return dependencyUnknown({
      influence: dependencyInfluence(object.influence, property.influence),
      symbol: `${object.symbol ?? "?"}[${property.symbol ?? "?"}]`,
    });
  }
  if (node.kind === "call") {
    const argumentsList = node.arguments.map((argument) => evaluate(argument));
    if (argumentsList.some((argument) => argument === undefined)) return undefined;
    const argumentsValues = argumentsList as readonly DependencySemanticValue[];
    const callee = evaluate(node.callee);
    if (callee === undefined) return undefined;
    if (callee.callable !== undefined) {
      const localBindings = new Map(options.localBindings ?? []);
      callee.callable.parameters.forEach((parameter, parameterIndex) => {
        localBindings.set(parameter, argumentsValues[parameterIndex] ?? dependencyUnknown());
      });
      return evaluate(callee.callable.body, localBindings);
    }
    if (node.callee.kind === "identifier") {
      const argument = argumentsValues[0] ?? dependencyLiteral(undefined);
      if (new Set(["readFile", "readFileSync", "readTextFile", "readTextFileSync"]).has(node.callee.name)) {
        return dependencyUnknown({
          influence: argument.influence,
          kind: "string",
          symbol: `${node.callee.name}(${argument.symbol ?? "?"})`,
        });
      }
      if (node.callee.name === "String" && options.shadowedBuiltins?.has("String") !== true) {
        return argument.exactKnown
          ? dependencyExact(
              String(argument.exact),
              argument.influence,
              `String(${argument.symbol ?? "?"})`,
            )
          : dependencyUnknown({
              influence: argument.influence,
              kind: "string",
              symbol: `String(${argument.symbol ?? "?"})`,
              length: { finite: true, integer: true, min: 0, max: undefined },
            });
      }
      if (node.callee.name === "Number" && options.shadowedBuiltins?.has("Number") !== true) {
        if (argument.exactKnown) {
          const converted = Number(argument.exact);
          if (!Number.isFinite(converted)) return undefined;
          return typeof argument.exact === "number"
            ? { ...dependencyNumber(converted, argument.influence), symbol: argument.symbol }
            : dependencyExact(converted, argument.influence, `Number(${argument.symbol ?? "?"})`);
        }
        return dependencyUnknown({
          influence: argument.influence,
          kind: "number",
          symbol: `Number(${argument.symbol ?? "?"})`,
          numeric: { finite: false, integer: false, min: undefined, max: undefined },
        });
      }
      return argumentsValues.some((argumentValue) => argumentValue.influence !== "none")
        ? undefined
        : dependencyUnknown();
    }
    if (node.callee.kind === "member" && !node.callee.computed) {
      const receiver = evaluate(node.callee.object);
      if (receiver === undefined) return undefined;
      const method = node.callee.property as string;
      if (new Set(["readFile", "readFileSync", "readTextFile", "readTextFileSync"]).has(method)) {
        const argument = argumentsValues[0] ?? dependencyLiteral(undefined);
        return dependencyUnknown({
          influence: argument.influence,
          kind: "string",
          symbol: `${receiver.symbol ?? "?"}.${method}(${argument.symbol ?? "?"})`,
        });
      }
      if (method === "parse" && node.callee.object.kind === "identifier"
        && node.callee.object.name === "JSON" && options.shadowedBuiltins?.has("JSON") !== true) {
        const argument = argumentsValues[0] ?? dependencyLiteral(undefined);
        return dependencyUnknown({ influence: argument.influence, symbol: `JSON.parse(${argument.symbol ?? "?"})` });
      }
      if (method === "min" && node.callee.object.kind === "identifier"
        && node.callee.object.name === "Math" && options.shadowedBuiltins?.has("Math") !== true) {
        const allNonnegative = argumentsValues.every((argument) => argument.numeric?.min !== undefined
          && argument.numeric.min >= 0);
        if (allNonnegative && argumentsValues.some((argument) => argument.exactKnown && argument.exact === 0)) {
          return dependencyNumber(0);
        }
        if (argumentsValues.every((argument) => argument.exactKnown && typeof argument.exact === "number")) {
          return dependencyExact(
            Math.min(...argumentsValues.map((argument) => argument.exact as number)),
            dependencyInfluence(...argumentsValues.map((argument) => argument.influence)),
            `Math.min(${argumentsValues.map((argument) => argument.symbol ?? "?").join(",")})`,
          );
        }
        return dependencyUnknown({
          influence: dependencyInfluence(...argumentsValues.map((argument) => argument.influence)),
          kind: "number",
          symbol: `Math.min(${argumentsValues.map((argument) => argument.symbol ?? "?").join(",")})`,
          numeric: { finite: false, integer: false, min: undefined, max: undefined },
        });
      }
      if (method === "slice") {
        const start = argumentsValues[0];
        const end = argumentsValues[1];
        if (start?.exactKnown === true && end?.exactKnown === true
          && typeof start.exact === "number" && Object.is(start.exact, end.exact)) {
          return receiver.kind === "array"
            ? dependencyUnknown({
                kind: "array",
                elements: [],
                length: { finite: true, integer: true, min: 0, max: 0 },
              })
            : dependencyLiteral("");
        }
      }
      if (method === "map" || method === "filter") {
        const callback = argumentsValues[0];
        let callbackResult: DependencySemanticValue | undefined;
        if (callback?.callable !== undefined) {
          const localBindings = new Map(options.localBindings ?? []);
          callback.callable.parameters.forEach((parameter, index) => localBindings.set(
            parameter,
            index === 0
              ? dependencyUnknown({
                  influence: receiver.influence,
                  symbol: `${receiver.symbol ?? "?"}.element`,
                })
              : index === 1
                ? dependencyUnknown({
                    influence: receiver.lengthInfluence ?? "none",
                    kind: "number",
                    symbol: `${receiver.symbol ?? "?"}.index`,
                    numeric: { finite: true, integer: true, min: 0, max: undefined },
                  })
                : receiver,
          ));
          callbackResult = evaluate(callback.callable.body, localBindings);
        }
        const receiverLength = receiver.length ?? { finite: true, integer: true, min: 0, max: undefined };
        const callbackInfluence = callbackResult?.influence ?? (callback?.callable === undefined ? "value" : "none");
        const callbackTruth = callbackResult === undefined ? undefined : dependencyTruth(callbackResult);
        if (method === "filter" && callbackTruth === false && callbackInfluence === "none") {
          return dependencyUnknown({
            kind: "array",
            symbol: `${receiver.symbol ?? "?"}.filter:false`,
            elements: [],
            length: { finite: true, integer: true, min: 0, max: 0 },
            lengthInfluence: "none",
          });
        }
        const lengthInfluence = method === "filter"
          ? dependencyInfluence(
              receiver.lengthInfluence ?? "none",
              callbackTruth === true && callbackInfluence === "none" ? "none" : callbackInfluence,
            )
          : receiver.lengthInfluence ?? "none";
        return dependencyUnknown({
          influence: method === "map"
            ? dependencyInfluence(callbackInfluence, lengthInfluence)
            : receiver.influence,
          kind: "array",
          symbol: `${receiver.symbol ?? "?"}.${method}(${callbackResult?.symbol ?? "?"})`,
          length: method === "map"
            ? receiverLength
            : { ...receiverLength, min: 0 },
          lengthInfluence,
        });
      }
      if (method === "reduce") {
        const callback = argumentsValues[0];
        if (callback?.callable !== undefined) {
          const localBindings = new Map(options.localBindings ?? []);
          const seed = argumentsValues[1] ?? dependencyUnknown({
            influence: receiver.influence,
            symbol: `${receiver.symbol ?? "?"}.first`,
          });
          callback.callable.parameters.forEach((parameter, index) => localBindings.set(
            parameter,
            index === 0 ? seed
              : index === 1 ? dependencyUnknown({
                  influence: receiver.influence,
                  symbol: `${receiver.symbol ?? "?"}.element`,
                })
                : index === 2 ? dependencyUnknown({
                    influence: receiver.lengthInfluence ?? "none",
                    kind: "number",
                    symbol: `${receiver.symbol ?? "?"}.index`,
                    numeric: { finite: true, integer: true, min: 0, max: undefined },
                  })
                  : receiver,
          ));
          const reduced = evaluate(callback.callable.body, localBindings);
          if (reduced === undefined) return undefined;
          return reduced.exactKnown
            ? dependencyExact(
                reduced.exact,
                dependencyInfluence(reduced.influence, receiver.lengthInfluence ?? "none"),
                `${receiver.symbol ?? "?"}.reduce(${reduced.symbol ?? "?"})`,
              )
            : dependencyUnknown({
                influence: dependencyInfluence(reduced.influence, receiver.lengthInfluence ?? "none"),
                kind: reduced.kind,
                symbol: `${receiver.symbol ?? "?"}.reduce(${reduced.symbol ?? "?"})`,
                ...(reduced.numeric === undefined ? {} : { numeric: reduced.numeric }),
              });
        }
        return dependencyUnknown({
          influence: dependencyInfluence(receiver.influence, ...argumentsValues.map((value) => value.influence)),
          symbol: `${receiver.symbol ?? "?"}.reduce`,
        });
      }
      if (new Set(["join", "toLocaleString", "toString", "trim", "split", "sort"]).has(method)) {
        return dependencyUnknown({
          influence: dependencyInfluence(receiver.influence, ...argumentsValues.map((value) => value.influence)),
          kind: method === "split" ? "array" : method === "sort" ? receiver.kind : "string",
          symbol: `${receiver.symbol ?? "?"}.${method}`,
          ...(method === "split" ? { length: { finite: true, integer: true, min: 0, max: undefined } } : {}),
        });
      }
      return dependencyInfluence(receiver.influence, ...argumentsValues.map((value) => value.influence)) === "none"
        ? dependencyUnknown()
        : undefined;
    }
    return dependencyInfluence(callee.influence, ...argumentsValues.map((value) => value.influence)) === "none"
      ? dependencyUnknown()
      : undefined;
  }
  const left = evaluate(node.left);
  const right = evaluate(node.right);
  if (left === undefined || right === undefined) return undefined;
  const operator = node.operator;
  if (operator === ",") return right;
  if (operator === "&&" || operator === "||" || operator === "??") {
    if (operator === "&&" && left.numeric?.min !== undefined && left.numeric.min >= 0
      && right.exactKnown && right.exact === 0) return dependencyNumber(0, right.influence);
    const truth = dependencyTruth(left);
    if (left.influence === "none") {
      if (operator === "&&" && truth === false) return left;
      if (operator === "&&" && truth === true) return right;
      if (operator === "||" && truth === true) return left;
      if (operator === "||" && truth === false) return right;
      if (operator === "??" && left.exactKnown) return left.exact === null || left.exact === undefined ? right : left;
    }
    if (dependencySameConstant(left, right)) return dependencyLiteral(left.exact);
    return dependencyUnknown({
      influence: dependencyInfluence(left.influence, right.influence),
      symbol: `(${left.symbol ?? "?"}${operator}${right.symbol ?? "?"})`,
    });
  }
  const sameSymbol = left.symbol !== undefined && left.symbol === right.symbol;
  const leftNumber = left.exactKnown && typeof left.exact === "number" ? left.exact : undefined;
  const rightNumber = right.exactKnown && typeof right.exact === "number" ? right.exact : undefined;
  const expressionSymbol = `(${left.symbol ?? "?"}${operator}${right.symbol ?? "?"})`;
  if (operator === "-" && sameSymbol && left.numeric?.finite === true) return dependencyNumber(0);
  if (operator === "^" && sameSymbol && left.numeric?.finite === true) return dependencyNumber(0);
  if (operator === "&" && (leftNumber === 0 || rightNumber === 0)) return dependencyNumber(0);
  if (operator === "%" && rightNumber !== undefined && Math.abs(rightNumber) === 1
    && left.numeric?.finite === true && left.numeric.integer) return dependencyNumber(0);
  if (operator === "%" && sameSymbol && left.numeric?.finite === true) {
    return dependencyNumber(0, left.numeric.min !== undefined && left.numeric.min > 0 ? "none" : "exceptional");
  }
  if (operator === "/" && sameSymbol && left.numeric?.finite === true) {
    return dependencyNumber(1, left.numeric.min !== undefined && left.numeric.min > 0 ? "none" : "exceptional");
  }
  if (operator === "/" && leftNumber === 0 && right.numeric?.finite === true) {
    return dependencyNumber(0, right.numeric.min !== undefined && right.numeric.min > 0 ? "none" : "exceptional");
  }
  if (operator === "*" && leftNumber === 0 && right.numeric?.finite === true) return dependencyNumber(0);
  if (operator === "*" && rightNumber === 0 && left.numeric?.finite === true) return dependencyNumber(0);
  if (operator === "**" && rightNumber === 0) return dependencyNumber(1);
  if (operator === "+" && rightNumber === 0) return left;
  if (operator === "+" && leftNumber === 0) return right;
  if (operator === "-" && rightNumber === 0) return left;
  if (operator === "*" && rightNumber === 1) return left;
  if (operator === "*" && leftNumber === 1) return right;
  if (operator === "/" && rightNumber === 1) return left;
  if (operator === "**" && rightNumber === 1) return left;

  if (leftNumber !== undefined && rightNumber !== undefined) {
    const influence = dependencyInfluence(left.influence, right.influence);
    if (operator === "+") return dependencyExact(leftNumber + rightNumber, influence, expressionSymbol);
    if (operator === "-") return dependencyExact(leftNumber - rightNumber, influence, expressionSymbol);
    if (operator === "*") return dependencyExact(leftNumber * rightNumber, influence, expressionSymbol);
    if (operator === "/" && rightNumber !== 0) {
      return dependencyExact(leftNumber / rightNumber, influence, expressionSymbol);
    }
    if (operator === "%" && rightNumber !== 0) {
      return dependencyExact(leftNumber % rightNumber, influence, expressionSymbol);
    }
    if (operator === "**") return dependencyExact(leftNumber ** rightNumber, influence, expressionSymbol);
    if (operator === "&") return dependencyExact(leftNumber & rightNumber, influence, expressionSymbol);
    if (operator === "|") return dependencyExact(leftNumber | rightNumber, influence, expressionSymbol);
    if (operator === "^") return dependencyExact(leftNumber ^ rightNumber, influence, expressionSymbol);
    if (operator === "<<") return dependencyExact(leftNumber << rightNumber, influence, expressionSymbol);
    if (operator === ">>") return dependencyExact(leftNumber >> rightNumber, influence, expressionSymbol);
    if (operator === ">>>") return dependencyExact(leftNumber >>> rightNumber, influence, expressionSymbol);
  }
  if (operator === "%" && rightNumber !== undefined && rightNumber > 0
    && left.numeric?.finite === true && left.numeric.integer && left.numeric.min !== undefined
    && left.numeric.min >= 0) {
    return dependencyUnknown({
      influence: dependencyInfluence(left.influence, right.influence),
      kind: "number",
      symbol: `(${left.symbol ?? "?"}%${right.symbol ?? "?"})`,
      numeric: { finite: true, integer: true, min: 0, max: rightNumber - 1 },
    });
  }
  if (new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">="]).has(operator)) {
    if (left.exactKnown && right.exactKnown) {
      const exactComparison = operator === "===" ? Object.is(left.exact, right.exact)
        : operator === "!==" ? !Object.is(left.exact, right.exact)
          : operator === "==" ? left.exact === right.exact
            : operator === "!=" ? left.exact !== right.exact
              : typeof left.exact === "number" && typeof right.exact === "number"
                ? operator === "<" ? left.exact < right.exact
                  : operator === "<=" ? left.exact <= right.exact
                    : operator === ">" ? left.exact > right.exact
                      : left.exact >= right.exact
                : undefined;
      if (exactComparison !== undefined) {
        // Equal scalar values are not equal provenance. Only a comparison of the same finite
        // symbolic value is input-independent; distinct task occurrences may happen to carry the
        // same number and must still influence the boolean result.
        if (sameSymbol && left.numeric?.finite === true && right.numeric?.finite === true) {
          return dependencyLiteral(exactComparison);
        }
        return dependencyExact(
          exactComparison,
          dependencyInfluence(left.influence, right.influence),
          expressionSymbol,
        );
      }
    }
    return dependencyUnknown({
      influence: dependencyInfluence(left.influence, right.influence),
      kind: "boolean",
      symbol: `(${left.symbol ?? "?"}${operator}${right.symbol ?? "?"})`,
    });
  }
  if (new Set(["+", "-", "*", "/", "%", "**", "&", "|", "^", "<<", ">>", ">>>"]).has(operator)) {
    const numeric = left.numeric !== undefined && right.numeric !== undefined
      ? { finite: left.numeric.finite && right.numeric.finite, integer: false, min: undefined, max: undefined }
      : undefined;
    return dependencyUnknown({
      influence: dependencyInfluence(left.influence, right.influence),
      kind: numeric === undefined ? "unknown" : "number",
      symbol: `(${left.symbol ?? "?"}${operator}${right.symbol ?? "?"})`,
      ...(numeric === undefined ? {} : { numeric }),
    });
  }
  return undefined;
}

function expressionHasInfluentialVariableReference(
  expression: string,
  variable: string,
  constantBindings: ReadonlyMap<string, number>,
  numericBindings: ReadonlyMap<string, DependencyNumericFacts>,
  shadowedBuiltins: ReadonlySet<string>,
  provenanceBindings: ReadonlyMap<string, string> = new Map(),
  parsedExpression?: DependencyExpressionNode,
): boolean {
  const identifier = escapedRegExp(variable);
  if (!new RegExp(`(?:^|[^a-z0-9_$])${identifier}(?=$|[^a-z0-9_$])`, "iu").test(expression)) {
    return false;
  }
  const parsed = parsedExpression ?? parseDependencyExpression(expression);
  if (parsed === undefined) return false;
  return evaluateDependencyExpression({
    node: parsed,
    variable,
    constantBindings,
    numericBindings,
    provenanceBindings,
    shadowedBuiltins,
  })?.influence === "value";
}

function splitShellPipeline(command: string): readonly string[] {
  const stages: string[] = [];
  let start = 0;
  let quote: "'" | "\"" | "`" | undefined;
  let escaped = false;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === "\"" || character === "`") {
      quote = character;
      continue;
    }
    if (character === "|" && command[index - 1] !== "|" && command[index + 1] !== "|") {
      stages.push(command.slice(start, index).trim());
      start = index + 1;
    }
  }
  stages.push(command.slice(start).trim());
  return stages.filter(Boolean);
}

function shellArgumentTokens(value: string): readonly string[] {
  return value.match(/'(?:[^']*)'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|[^\s]+/gu) ?? [];
}

function unquotedShellToken(value: string): string {
  const first = value[0];
  return value.length >= 2
    && (first === "'" || first === "\"" || first === "`")
    && value.at(-1) === first
    ? value.slice(1, -1)
    : value;
}

function pipelineStageConsumesStdin(stage: string): string | undefined {
  const matched = stage.match(/^\s*(?:command\s+)?(jq|awk|sed|grep|rg)\b([\s\S]*)$/iu);
  if (matched === null) return undefined;
  const tool = matched[1]!.toLowerCase();
  const tokens = shellArgumentTokens(matched[2] ?? "").map(unquotedShellToken);
  if (tool === "jq") {
    if (tokens.some((token) => token === "--null-input" || /^-[a-z]*n[a-z]*$/iu.test(token))) return undefined;
    let filterFromOption = false;
    const positionals: string[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token === "--") {
        positionals.push(...tokens.slice(index + 1));
        break;
      }
      const optionInputs = new Map<string, number>([
        ["--arg", 2], ["--argjson", 2], ["--argfile", 2], ["--rawfile", 2],
        ["--slurpfile", 2], ["-L", 1],
      ]);
      const optionInputCount = optionInputs.get(token);
      if (optionInputCount !== undefined) {
        index += optionInputCount;
        continue;
      }
      if (token === "-f" || token === "--from-file") {
        filterFromOption = true;
        index += 1;
        continue;
      }
      if (token.startsWith("-")) continue;
      positionals.push(token);
    }
    // One positional is the filter; any later positional is an explicit input file, which wins
    // over pipeline stdin. A filter loaded with -f needs zero positional inputs.
    return positionals.length === (filterFromOption ? 0 : 1) ? tool : undefined;
  }

  if (tool === "awk") {
    let programFromFile = false;
    const positionals: string[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token === "-f" || token === "--file") {
        programFromFile = true;
        index += 1;
        continue;
      }
      if (token === "-F" || token === "-v" || token === "--assign") {
        index += 1;
        continue;
      }
      if (token.startsWith("-")) continue;
      positionals.push(token);
    }
    if (programFromFile) return positionals.length === 0 ? tool : undefined;
    if (positionals.length !== 1) return undefined;
    const recordProgram = positionals[0]!
      .replace(/\b(?:BEGIN|END)\s*\{[^{}]*\}/giu, " ")
      .trim();
    return recordProgram.length > 0 ? tool : undefined;
  }

  let expressionFromOption = false;
  const positionals: string[] = [];
  const optionsWithValue = new Set([
    "-A", "-B", "-C", "-d", "-D", "-e", "-f", "-m",
    "--after-context", "--before-context", "--context", "--regexp", "--file", "--max-count",
  ]);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") {
      positionals.push(...tokens.slice(index + 1));
      break;
    }
    if (optionsWithValue.has(token)) {
      if (token === "-e" || token === "-f" || token === "--regexp" || token === "--file") {
        expressionFromOption = true;
      }
      index += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    positionals.push(token);
  }
  // sed/grep/rg consume stdin only when no positional input file follows their script/pattern.
  return positionals.length === (expressionFromOption ? 0 : 1) ? tool : undefined;
}

function pipelineDependencyEvidence(
  statement: string,
  artifactPaths: readonly string[],
): { readonly artifactPaths: readonly string[]; readonly tools: readonly string[] } | undefined {
  const stages = splitShellPipeline(statement);
  if (stages.length < 2) return undefined;
  const sourceIndexes = stages.flatMap((stage, index) => (
    artifactPaths.some((artifactPath) => commandReadsArtifact(stage, artifactPath)) ? [index] : []
  ));
  if (sourceIndexes.length === 0) return undefined;
  const firstSourceIndex = Math.min(...sourceIndexes);
  const downstream = stages.slice(firstSourceIndex + 1);
  if (downstream.length === 0) return undefined;
  const tools = downstream.map(pipelineStageConsumesStdin);
  if (tools.some((tool) => tool === undefined)) return undefined;
  return {
    artifactPaths: artifactPaths.filter((artifactPath) => (
      stages.slice(0, firstSourceIndex + 1).some((stage) => commandReadsArtifact(stage, artifactPath))
    )),
    tools: tools as readonly string[],
  };
}

function commandDependencyEvidence(options: {
  readonly command: string;
  readonly auditCommand?: string;
  readonly artifactPaths: readonly string[];
  readonly taskText: string;
  readonly expectedOutput: string;
}): CommandDependencyEvidence {
  const executable = options.command
    .replace(/\/\*[\s\S]*?\*\//gu, " ")
    .replace(/(^|\s)\/\/[^\n]*/gu, "$1 ")
    .replace(/(^|\s)#[^\n]*/gu, "$1 ");
  const statements = executable.split(/[;\n]+/gu).map((statement) => statement.trim()).filter(Boolean);
  const shadowedBuiltins = new Set(["JSON", "Math", "Number", "String"].filter((name) => (
    new RegExp(
      `(?:\\b(?:const|let|var|function|class)\\s+${name}\\b|(?:^|[;{}]\\s*)${name}\\s*=|\\b${name}\\s*\\.\\s*[a-z_$][a-z0-9_$]*\\s*=)`,
      "u",
    ).test(executable)
  )));
  interface VariableDependency {
    readonly origins: Set<string>;
    readonly features: Set<string>;
    readonly hardcodedCandidate: boolean;
    readonly dataDependentDivision: boolean;
    readonly percentageScaling: boolean;
  }
  const dependencyByVariable = new Map<string, VariableDependency>();
  const numericConstantByVariable = new Map<string, number>();
  const numericDomainByVariable = new Map<string, DependencyNumericFacts>();
  const provenanceExpressionByVariable = new Map<string, string>();
  const outputOrigins = new Set<string>();
  const outputFeatures = new Set<string>();
  let taintedArithmetic = false;
  let hardcodedOutput = false;
  let outputDataDependentDivision = false;
  let outputPercentageScaling = false;

  const variablesIn = (statement: string): readonly string[] => [...dependencyByVariable.keys()].filter(
    (variable) => new RegExp(`(?:^|[^a-z0-9_$])${escapedRegExp(variable)}(?:$|[^a-z0-9_$])`, "iu").test(statement),
  );
  const influentialVariablesIn = (
    statement: string,
    parsedExpression?: DependencyExpressionNode,
  ): readonly string[] => variablesIn(statement).filter(
    (variable) => expressionHasInfluentialVariableReference(
      statement,
      variable,
      numericConstantByVariable,
      numericDomainByVariable,
      shadowedBuiltins,
      provenanceExpressionByVariable,
      parsedExpression,
    ),
  );
  const assignment = (statement: string): { readonly name: string; readonly rhs: string } | undefined => {
    const matched = statement.match(/(?:^|[{}]\s*|\b(?:const|let|var)\s+)([a-z_$][a-z0-9_$]*)\s*=\s*([\s\S]+)$/iu)
      ?? statement.match(/^([a-z_$][a-z0-9_$]*)\s*=\s*([\s\S]+)$/iu);
    if (matched !== null) return { name: matched[1]!, rhs: matched[2]! };
    const compound = /^([a-z_$][a-z0-9_$]*)\s*(\*\*=|>>>=|<<=|>>=|\+=|-=|\*=|\/=|%=|&=|\|=|\^=)\s*([\s\S]+)$/iu
      .exec(statement);
    if (compound !== null) {
      const operator = compound[2]!.slice(0, -1);
      const rhs = `${compound[1]!} ${operator} (${compound[3]!})`;
      // Semicolon splitting can expose the update clause from a one-line `for` header together
      // with its loop body (`index += 1) values.push(...)`). Do not misclassify that fragment as
      // a compound assignment; the mutation path below owns it.
      return parseDependencyExpression(rhs) === undefined
        ? undefined
        : { name: compound[1]!, rhs };
    }
    const increment = /^([a-z_$][a-z0-9_$]*)\s*(\+\+|--)$/iu.exec(statement)
      ?? /^(\+\+|--)([a-z_$][a-z0-9_$]*)$/iu.exec(statement);
    if (increment === null) return undefined;
    const prefix = increment[1] === "++" || increment[1] === "--";
    const name = prefix ? increment[2]! : increment[1]!;
    const operator = (prefix ? increment[1] : increment[2]) === "++" ? "+" : "-";
    return { name, rhs: `${name} ${operator} 1` };
  };
  const taskOriginsByValue = new Map<string, string[]>();
  const taskMatches = [...focusedTaskQuestion(options.taskText).matchAll(/(?<![a-z])\d+(?:\.\d+)?/giu)];
  taskMatches.forEach((match, index) => {
    const normalized = normalizedDependencyNumber(match[0]);
    if (normalized === undefined) return;
    const origins = taskOriginsByValue.get(normalized) ?? [];
    origins.push(`task:${index}:${normalized}`);
    taskOriginsByValue.set(normalized, origins);
  });
  const consumedTaskOriginsByValue = new Map<string, number>();
  const artifactLiteralOrigins = new Map(
    options.artifactPaths.map((artifactPath) => [artifactPath, `artifact:${artifactPath}`] as const),
  );
  const taskLiteralOriginsFor = (expression: string): DependencyTaskLiteralOrigins => {
    const tokens = dependencyExpressionTokens(expression);
    if (tokens === undefined) return new Map();
    const mapped = new Map<string, (string | undefined)[]>();
    const localOrigins = new Map<string, string[]>();
    for (const token of tokens) {
      if (token.kind !== "number") continue;
      const normalized = normalizedDependencyNumber(token.value as number);
      if (normalized === undefined) continue;
      const positions = mapped.get(normalized) ?? [];
      const available = taskOriginsByValue.get(normalized) ?? [];
      const consumed = consumedTaskOriginsByValue.get(normalized) ?? 0;
      let origin: string | undefined;
      if (consumed < available.length) {
        origin = available[consumed];
        consumedTaskOriginsByValue.set(normalized, consumed + 1);
        if (origin !== undefined) {
          const local = localOrigins.get(normalized) ?? [];
          local.push(origin);
          localOrigins.set(normalized, local);
        }
      } else {
        // Repeated spelling in the same expression denotes the already-selected task occurrence.
        // This lets `4 - 4` cancel when the prompt supplied one 4, without treating every later
        // algorithmic constant 4 in the program as a fresh task-derived input.
        const local = localOrigins.get(normalized) ?? [];
        origin = local.at(-1);
      }
      positions.push(origin);
      mapped.set(normalized, positions);
    }
    return mapped;
  };

  for (const statement of statements) {
    const deadStatement = /\bif\s*\(\s*false\s*\)|\bif\s+false\s*:|\b(?:false|0|null|undefined)\s*&&/iu.test(statement);
    const assigned = assignment(statement);
    const statementOrigins = new Set<string>();
    const inheritedFeatures = new Set<string>();
    let inheritedHardcodedCandidate = false;
    let inheritedDivision = false;
    let inheritedPercentageScaling = false;
    // A one-line `for (...; ...; ...) receiver.push(value)` is split at semicolons above. Analyze
    // the mutation argument as the value-flow expression instead of asking the restricted parser
    // to accept the syntactically incomplete loop suffix.
    const mutationArgument = /\b[a-z_$][a-z0-9_$]*\s*\.\s*(?:push|append|add|set)\s*\(([\s\S]*)\)\s*$/iu
      .exec(statement)?.[1];
    const outputArgument = /\b(?:console\.log|print|printf|process\.stdout\.write)\s*\(([\s\S]*)\)\s*$/iu
      .exec(statement)?.[1];
    const dependencyExpression = assigned?.rhs ?? mutationArgument ?? outputArgument ?? statement;
    const taskLiteralOrigins = taskLiteralOriginsFor(dependencyExpression);
    const parsedDependencyExpression = parseDependencyExpression(
      dependencyExpression,
      taskLiteralOrigins,
      artifactLiteralOrigins,
    );

    if (!deadStatement) {
      for (const artifactPath of options.artifactPaths) {
        if (!commandReadsArtifact(statement, artifactPath)) continue;
        const origin = `artifact:${artifactPath}`;
        // Keep the legacy syntactic proof for languages outside the bounded expression grammar.
        // When the expression is parseable, however, a read must survive its actual value flow;
        // comma expressions and constant callbacks cannot turn a discarded read into evidence.
        if (parsedDependencyExpression === undefined || evaluateDependencyExpression({
          node: parsedDependencyExpression,
          variable: undefined,
          targetArtifactOrigin: origin,
          constantBindings: numericConstantByVariable,
          numericBindings: numericDomainByVariable,
          provenanceBindings: provenanceExpressionByVariable,
          shadowedBuiltins,
        })?.influence === "value") {
          statementOrigins.add(origin);
        }
      }
      if (parsedDependencyExpression !== undefined) {
        for (const origin of new Set([...taskLiteralOrigins.values()].flatMap((origins) => origins))) {
          if (origin !== undefined && evaluateDependencyExpression({
            node: parsedDependencyExpression,
            variable: undefined,
            targetTaskOrigin: origin,
            constantBindings: numericConstantByVariable,
            numericBindings: numericDomainByVariable,
            provenanceBindings: provenanceExpressionByVariable,
            shadowedBuiltins,
          })?.influence === "value") {
            statementOrigins.add(origin);
          }
        }
      }
      for (const variable of influentialVariablesIn(dependencyExpression, parsedDependencyExpression)) {
        const dependency = dependencyByVariable.get(variable);
        for (const origin of dependency?.origins ?? []) statementOrigins.add(origin);
        for (const feature of dependency?.features ?? []) inheritedFeatures.add(feature);
        if (dependency?.hardcodedCandidate === true) inheritedHardcodedCandidate = true;
        if (dependency?.dataDependentDivision === true) inheritedDivision = true;
        if (dependency?.percentageScaling === true) inheritedPercentageScaling = true;
      }
    }

    const statementFeatures = new Set(inheritedFeatures);
    if (statementOrigins.size > 0) {
      for (const feature of statementAlgorithmFeatures(dependencyExpression)) {
        // A constant identity suffix is not an independent artifact algorithm. Artifact-backed
        // collection independence is established by structural transforms (map/filter/loop/etc.),
        // while arithmetic remains authoritative for genuinely inline task-supplied calculations.
        if (feature !== "arithmetic" || [...statementOrigins].some((origin) => origin.startsWith("task:"))) {
          statementFeatures.add(feature);
        }
        if (feature === "arithmetic" || feature === "comparison") taintedArithmetic = true;
      }
    }
    if (assigned !== undefined) {
      const expressionHardcodesCandidate = expressionContainsCandidateLiteral(
        dependencyExpression,
        options.expectedOutput,
      ) || expressionContainsEncodedCandidate(dependencyExpression, options.expectedOutput);
      if (statementOrigins.size > 0 || inheritedHardcodedCandidate || expressionHardcodesCandidate) {
        dependencyByVariable.set(assigned.name, {
          origins: new Set(statementOrigins),
          features: statementFeatures,
          hardcodedCandidate: inheritedHardcodedCandidate || expressionHardcodesCandidate,
          dataDependentDivision: inheritedDivision || expressionHasDivision(dependencyExpression),
          percentageScaling: inheritedPercentageScaling
            || expressionHasPercentageScaling(dependencyExpression),
        });
      } else dependencyByVariable.delete(assigned.name);

      // Track only expressions accepted by the deliberately small no-eval arithmetic parser.
      // These bindings can prove that a later multiplicative factor is exactly zero; any call,
      // property access, unknown identifier, or unsupported operator clears the binding and keeps
      // the corresponding data flow conservatively tainted.
      const semanticValue = parsedDependencyExpression === undefined
        ? undefined
        : evaluateDependencyExpression({
            node: parsedDependencyExpression,
            variable: undefined,
            constantBindings: numericConstantByVariable,
            numericBindings: numericDomainByVariable,
            provenanceBindings: provenanceExpressionByVariable,
            shadowedBuiltins,
          });
      const numericConstantValue = constantArithmeticValue(
        dependencyExpression,
        numericConstantByVariable,
      );
      if (numericConstantValue === undefined) numericConstantByVariable.delete(assigned.name);
      else numericConstantByVariable.set(assigned.name, numericConstantValue);
      const numericDomain = semanticValue?.numeric;
      if (numericDomain === undefined) numericDomainByVariable.delete(assigned.name);
      else numericDomainByVariable.set(assigned.name, numericDomain);
      if (semanticValue?.symbol === undefined) provenanceExpressionByVariable.delete(assigned.name);
      else provenanceExpressionByVariable.set(assigned.name, semanticValue.symbol);
    }

    // Mutating loops commonly build an output vector rather than reassigning it. Carry the source
    // dependency into the mutated receiver so a later fold/print is still host-checkable.
    const mutation = /\b([a-z_$][a-z0-9_$]*)\s*\.\s*(push|append|add|set)\s*\(/iu.exec(statement);
    if (!deadStatement && mutation !== null && statementOrigins.size > 0) {
      const receiver = mutation[1]!;
      const previous = dependencyByVariable.get(receiver);
      const mutationFeatures = new Set([
        ...(previous?.features ?? []),
        ...statementFeatures,
        `mutation:${mutation[2]!.toLowerCase()}`,
      ]);
      dependencyByVariable.set(receiver, {
        origins: new Set([...(previous?.origins ?? []), ...statementOrigins]),
        features: mutationFeatures,
        dataDependentDivision: previous?.dataDependentDivision === true
          || inheritedDivision
          || expressionHasDivision(statement),
        percentageScaling: previous?.percentageScaling === true
          || inheritedPercentageScaling
          || expressionHasPercentageScaling(statement),
        hardcodedCandidate: previous?.hardcodedCandidate === true || inheritedHardcodedCandidate,
      });
      for (const feature of statementAlgorithmFeatures(statement)) {
        if (feature !== "arithmetic") mutationFeatures.add(feature);
      }
      numericConstantByVariable.delete(receiver);
      numericDomainByVariable.delete(receiver);
      provenanceExpressionByVariable.set(
        receiver,
        `${provenanceExpressionByVariable.get(receiver) ?? `identifier:${receiver}`}.${mutation[2]!.toLowerCase()}`,
      );
    }

    const outputCall = /\b(?:console\.log|print|printf|process\.stdout\.write)\s*\(([\s\S]*)\)\s*$/iu.exec(statement);
    if (!deadStatement && outputCall !== null) {
      const expression = outputCall[1] ?? "";
      const directTaskOutputOrigins = [...statementOrigins].filter((origin) => origin.startsWith("task:"));
      for (const origin of directTaskOutputOrigins) outputOrigins.add(origin);
      if (directTaskOutputOrigins.length > 0) {
        for (const feature of statementFeatures) outputFeatures.add(feature);
      }
      for (const variable of influentialVariablesIn(expression)) {
        const dependency = dependencyByVariable.get(variable);
        for (const origin of dependency?.origins ?? []) outputOrigins.add(origin);
        for (const feature of dependency?.features ?? []) outputFeatures.add(feature);
        if (dependency?.hardcodedCandidate === true) hardcodedOutput = true;
        if (dependency?.dataDependentDivision === true) outputDataDependentDivision = true;
        if (dependency?.percentageScaling === true) outputPercentageScaling = true;
      }
      if (
        expressionContainsCandidateLiteral(expression, options.expectedOutput)
        || expressionContainsEncodedCandidate(expression, options.expectedOutput)
      ) hardcodedOutput = true;
    }

    // A shell pipeline emits its transformed stdout without an explicit print function. Every
    // downstream stage must actually consume its preceding stdin; a source read followed by a
    // null-input/BEGIN-only/explicit-file transform does not make the emitted constant source-owned.
    if (!deadStatement) {
      const pipeline = pipelineDependencyEvidence(statement, options.artifactPaths);
      if (pipeline !== undefined && pipeline.artifactPaths.length > 0) {
        for (const artifactPath of pipeline.artifactPaths) outputOrigins.add(`artifact:${artifactPath}`);
        outputFeatures.add("pipeline");
        for (const tool of pipeline.tools) outputFeatures.add(`pipeline:${tool}`);
      }
    }
  }

  const artifactPaths = new Set(
    [...outputOrigins]
      .filter((origin) => origin.startsWith("artifact:"))
      .map((origin) => origin.slice("artifact:".length)),
  );
  const inlineTaskOrigins = [...outputOrigins].filter((origin) => origin.startsWith("task:"));
  const inlineTaskInputs = artifactPaths.size === 0
    && inlineTaskOrigins.length >= 2
    && taintedArithmetic;
  const fingerprintBasis = [...outputFeatures].sort().join("|");
  return {
    artifactPaths,
    inlineTaskInputs,
    hardcodedOutput: hardcodedOutput
      || commandHasCandidateAssertion(options.auditCommand ?? options.command, options.expectedOutput)
      || commandPrecommitsReceiptOutput(options.auditCommand ?? options.command, options.expectedOutput),
    dataDependentDivision: outputDataDependentDivision,
    percentageScaling: outputPercentageScaling,
    ...(fingerprintBasis.length > 0 && (artifactPaths.size > 0 || inlineTaskInputs)
      ? { fingerprint: createHash("sha256").update(fingerprintBasis).digest("hex") }
      : {}),
  };
}

function semanticTokenPresent(evidence: string, token: string): boolean {
  const words = normalizedBindingText(evidence).split(/[^a-z0-9.]+/gu).filter(Boolean);
  return words.includes(normalizedBindingText(token));
}

function hostComputationEvidence(options: {
  readonly result: ToolResult;
  readonly computation: CandidateComputationReceipt;
  readonly artifacts: readonly CandidateArtifactEvidence[];
  readonly resultIndexes: ReadonlyMap<string, number>;
  readonly taskText: string;
}): HostComputationEvidence {
  const command = executionCommandText(options.result);
  const resultIndex = options.resultIndexes.get(options.result.id);
  const syntacticallyReadArtifacts = options.artifacts.filter((artifact) => commandReadsArtifact(command, artifact.path));
  const dependency = commandDependencyEvidence({
    command: executableCommandText(options.result),
    auditCommand: command,
    artifactPaths: syntacticallyReadArtifacts.map((artifact) => artifact.path),
    taskText: options.taskText,
    expectedOutput: options.computation.output,
  });
  const readArtifacts = syntacticallyReadArtifacts.filter((artifact) => dependency.artifactPaths.has(artifact.path));
  const uniqueReadArtifacts = new Map<string, CandidateArtifactEvidence>();
  for (const artifact of readArtifacts) {
    const key = `${artifact.digest}:${artifact.path}`;
    const previous = uniqueReadArtifacts.get(key);
    if (
      previous === undefined
      || (options.resultIndexes.get(artifact.resultId) ?? Number.POSITIVE_INFINITY)
        < (options.resultIndexes.get(previous.resultId) ?? Number.POSITIVE_INFINITY)
    ) uniqueReadArtifacts.set(key, artifact);
  }
  const inputArtifacts = [...uniqueReadArtifacts.values()];
  return {
    result: options.result,
    computation: options.computation,
    ...(dependency.fingerprint !== undefined ? { fingerprint: dependency.fingerprint } : {}),
    dataDependent: !dependency.hardcodedOutput
      && (inputArtifacts.length > 0 || dependency.inlineTaskInputs),
    dataDependentDivision: dependency.dataDependentDivision,
    percentageScaling: dependency.percentageScaling,
    outputObserved: computationOutputObserved(options.result, options.computation.output),
    inputArtifacts,
    inputsSettledBeforeExecution: resultIndex !== undefined && inputArtifacts.every((artifact) => {
      const artifactIndex = options.resultIndexes.get(artifact.resultId);
      return artifactIndex !== undefined && artifactIndex < resultIndex;
    }),
  };
}

function computationReadsExactlyClaimedArtifacts(entry: HostComputationEvidence): boolean {
  const claimedDigests = entry.computation.inputArtifactDigests
    .map((digest) => digest.replace(/^sha256:/iu, "").toLowerCase())
    .sort();
  const observedDigests = entry.inputArtifacts.map((artifact) => artifact.digest).sort();
  return claimedDigests.length === observedDigests.length
    && claimedDigests.every((digest, index) => digest === observedDigests[index]);
}

function cleanHostComputation(entry: HostComputationEvidence): boolean {
  return entry.dataDependent
    && entry.fingerprint !== undefined
    && entry.outputObserved
    && entry.inputsSettledBeforeExecution
    && computationReadsExactlyClaimedArtifacts(entry);
}

function completeCoverageResult(result: ToolResult): boolean {
  if (!semanticallySuccessfulResult(result)) return false;
  const body = decodedRecord(unwrappedResult(result).content);
  const requested = finiteInteger(body?.["requested"] ?? body?.["requestedCount"] ?? body?.["requestedMemberCount"]);
  const succeeded = finiteInteger(body?.["succeeded"] ?? body?.["covered"] ?? body?.["coveredCount"] ?? body?.["coveredMemberCount"]);
  const failed = finiteInteger(body?.["failed"] ?? body?.["failedCount"]);
  return body?.["complete"] === true
    && requested !== undefined && requested > 0
    && succeeded === requested
    && (failed ?? 0) === 0;
}

function completeCollectionBatch(options: {
  readonly result: ToolResult;
  readonly resultIndex: number;
  readonly callIndex: number;
  readonly call: CandidateResolutionToolCall;
}): CandidateCollectionBatchEvidence | undefined {
  const unwrapped = unwrappedResult(options.result);
  if (!completeCoverageResult(options.result) || unwrapped.name !== "web_fetch_many") return undefined;
  const body = decodedRecord(unwrapped.content);
  const results = body?.["results"];
  const requested = finiteInteger(body?.["requested"]);
  const succeeded = finiteInteger(body?.["succeeded"]);
  const failed = finiteInteger(body?.["failed"]);
  if (
    body?.["ok"] !== true
    || body?.["complete"] !== true
    || !Array.isArray(results)
    || results.length < 1
    || results.length > WEB_FETCH_BATCH_MAX_REQUESTS
    || requested !== results.length
    || succeeded !== results.length
    || failed !== 0
  ) return undefined;

  const callBody = record(options.call.arguments);
  const requests = callBody?.["requests"];
  if (
    options.call.name !== unwrapped.name
    || !Array.isArray(requests)
    || requests.length !== results.length
  ) return undefined;

  const members: CandidateCollectionMemberEvidence[] = [];
  for (const [index, raw] of results.entries()) {
    const item = record(raw);
    const directArtifact = record(item?.["artifact"]);
    const artifactReceipt = directArtifact === undefined ? undefined : typedArtifactReceipt(directArtifact);
    if (item?.["ok"] !== true || artifactReceipt === undefined) return undefined;
    const effectiveUrl = typeof item["url"] === "string" && item["url"].trim().length > 0
      ? item["url"].trim()
      : undefined;
    const effectiveTitle = typeof item["title"] === "string" && item["title"].trim().length > 0
      ? item["title"].trim()
      : undefined;
    if (effectiveUrl === undefined && effectiveTitle === undefined) return undefined;
    let identity: string;
    if (effectiveUrl !== undefined) {
      const canonicalIdentity = canonicalHttpIdentity(effectiveUrl);
      if (canonicalIdentity === undefined) return undefined;
      identity = canonicalIdentity;
    } else {
      identity = `title:${normalizedBindingText(effectiveTitle!)}`;
    }
    members.push({
      resultId: options.result.id,
      resultIndex: options.resultIndex,
      itemIndex: index,
      identity,
      axisEvidence: axisEvidenceText({ url: effectiveUrl, title: effectiveTitle }),
      artifact: { resultId: options.result.id, ...artifactReceipt },
    });
  }
  return {
    resultId: options.result.id,
    resultIndex: options.resultIndex,
    callIndex: options.callIndex,
    members,
  };
}

const HISTORICAL_SNAPSHOT_PAYLOAD_KEYS = [
  "text", "json", "data", "body", "content", "payload", "value",
] as const;
const HISTORICAL_SNAPSHOT_TIMESTAMP_KEYS = new Set([
  "asof",
  "date",
  "datetime",
  "effectiveat",
  "effectivedate",
  "lastmodified",
  "modifiedat",
  "publishedat",
  "recordat",
  "recorddate",
  "recordedat",
  "recordtimestamp",
  "revisionat",
  "revisiondate",
  "revisiontimestamp",
  "snapshotat",
  "snapshotdate",
  "snapshottimestamp",
  "timestamp",
  "timestamputc",
  "updatedat",
  "versionat",
  "versiondate",
  "versiontimestamp",
]);

interface HistoricalSnapshotTimedRecord {
  readonly timestamp: string;
  readonly content: unknown;
  readonly path: readonly string[];
  readonly slotWrapped: boolean;
}

interface HistoricalSnapshotObservedUnit extends HistoricalSnapshotAcquisitionUnit {
  readonly resultId: string;
  readonly resultIndex: number;
  readonly artifactTimedRecordCount: number;
  readonly artifactExhaustionProven: boolean;
}

function decodedStructuredValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return value;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null ? parsed : value;
  } catch {
    return value;
  }
}

function historicalSnapshotPayload(item: JsonRecord): unknown {
  for (const key of HISTORICAL_SNAPSHOT_PAYLOAD_KEYS) {
    if (item[key] === undefined) continue;
    const decoded = decodedStructuredValue(item[key]);
    if (typeof decoded === "object" && decoded !== null) return decoded;
  }
  return item;
}

function historicalSnapshotPayloadTraversalExhaustive(raw: unknown): boolean {
  const seen = new WeakSet<object>();
  const visit = (rawValue: unknown, depth: number): boolean => {
    const value = decodedStructuredValue(rawValue);
    if (typeof value !== "object" || value === null) return true;
    // The downstream normalizers are deliberately bounded. Crossing a bound is an unresolved
    // evidence condition, never permission to treat the traversed prefix as the complete source.
    if (depth > 10) return false;
    if (seen.has(value)) return true;
    seen.add(value);
    if (Array.isArray(value)) {
      return value.length <= 512 && value.every((entry) => visit(entry, depth + 1));
    }
    const entries = Object.entries(value as JsonRecord);
    return entries.length <= 512 && entries.every(([, entry]) => visit(entry, depth + 1));
  };
  return visit(raw, 0);
}

function historicalSnapshotPayloadHasContinuation(raw: unknown): boolean {
  const seen = new WeakSet<object>();
  const truthyContinuationKeys = new Set([
    "hasmore", "hasnext", "hasnextpage", "morepages", "istruncated", "truncated",
  ]);
  const valuedContinuationKeys = new Set([
    "continuationtoken", "nextcursor", "nextlink", "nextpage", "nextpageurl", "nexttoken",
    "odatanextlink",
  ]);
  const collectionKeys = new Set([
    "data", "entries", "items", "nodes", "records", "results", "revisions", "rows",
    "snapshots", "values", "versions",
  ]);
  const collectionEnvelopeKeys = new Set([
    ...collectionKeys,
    "collection", "list", "page", "pageinfo", "pagination", "payload", "response",
  ]);
  const totalCountKeys = new Set([
    "availablecount", "numbermatched", "total", "totalcount", "totalitems", "totalrecords",
    "totalresults",
  ]);
  const returnedCountKeys = new Set([
    "count", "itemcount", "numberreturned", "recordcount", "resultcount", "returned",
    "returnedcount", "returneditems",
  ]);
  const sourceCount = (value: unknown): number | undefined => {
    const direct = finiteInteger(value);
    if (direct !== undefined && direct >= 0) return direct;
    if (typeof value !== "string" || !/^\d+$/u.test(value.trim())) return undefined;
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  };
  const visit = (
    rawValue: unknown,
    path: readonly string[],
    depth: number,
    inheritedTotal?: number,
    inheritedReturned?: number,
  ): boolean => {
    const value = decodedStructuredValue(rawValue);
    if (depth > 10 || typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
      const returned = inheritedReturned ?? value.length;
      if (inheritedReturned !== undefined && inheritedReturned !== value.length) return true;
      if (inheritedTotal !== undefined && returned < inheritedTotal) return true;
      return value.slice(0, 512).some((entry) => visit(entry, path, depth + 1));
    }
    const body = value as JsonRecord;
    const normalizedEntries = Object.entries(body).slice(0, 512).map(([key, entry]) => ({
      key,
      normalized: key.replace(/[^a-z0-9]/giu, "").toLowerCase(),
      entry,
    }));
    const collectionLengths = normalizedEntries.flatMap(({ normalized, entry }) => {
      const decoded = decodedStructuredValue(entry);
      return collectionKeys.has(normalized) && Array.isArray(decoded) ? [decoded.length] : [];
    });
    const localTotals = normalizedEntries.flatMap(({ normalized, entry }) => {
      const count = totalCountKeys.has(normalized) ? sourceCount(entry) : undefined;
      return count === undefined ? [] : [count];
    });
    const localReturnedCounts = normalizedEntries.flatMap(({ normalized, entry }) => {
      const count = returnedCountKeys.has(normalized) ? sourceCount(entry) : undefined;
      return count === undefined ? [] : [count];
    });
    const totalCounts = [
      ...(inheritedTotal === undefined ? [] : [inheritedTotal]),
      ...localTotals,
    ];
    const returnedCounts = [
      ...(inheritedReturned === undefined ? [] : [inheritedReturned]),
      ...localReturnedCounts,
    ];
    // Count aliases are co-authoritative source metadata. Choosing whichever property happened to
    // enumerate first makes exhaustion depend on object key order, so any distinct values fail closed.
    if (new Set(totalCounts).size > 1 || new Set(returnedCounts).size > 1) return true;
    const effectiveTotal = totalCounts.at(0);
    const effectiveReturned = returnedCounts.at(0);
    if (
      effectiveTotal !== undefined
      && effectiveReturned !== undefined
      && effectiveReturned > effectiveTotal
    ) return true;
    if (collectionLengths.length > 0) {
      const returned = effectiveReturned ?? Math.max(...collectionLengths);
      if (
        effectiveReturned !== undefined
        && collectionLengths.some((length) => length !== effectiveReturned)
      ) return true;
      if (effectiveTotal !== undefined && returned < effectiveTotal) return true;
    }
    const currentPage = sourceCount(body["currentPage"] ?? body["current_page"] ?? body["page"]);
    const totalPages = sourceCount(body["totalPages"] ?? body["total_pages"] ?? body["pageCount"]);
    if (currentPage !== undefined && totalPages !== undefined && currentPage < totalPages) return true;
    for (const { key, normalized, entry } of normalizedEntries) {
      if (
        truthyContinuationKeys.has(normalized)
        && (
          entry === true
          || entry === 1
          || (
            typeof entry === "string"
            && new Set(["1", "on", "true", "yes"]).has(normalizedBindingText(entry))
          )
        )
      ) return true;
      if (
        valuedContinuationKeys.has(normalized)
        && entry !== undefined
        && entry !== null
        && entry !== false
        && String(entry).trim().length > 0
      ) return true;
      if (
        normalized === "next"
        && path.some((segment) => /^(?:links?|pageinfo|pagination)$/iu.test(segment))
        && entry !== undefined
        && entry !== null
        && entry !== false
        && String(entry).trim().length > 0
      ) return true;
      const decodedEntry = decodedStructuredValue(entry);
      const carriesCollectionCounts = collectionEnvelopeKeys.has(normalized)
        || (typeof decodedEntry === "object" && decodedEntry !== null && !Array.isArray(decodedEntry));
      if (visit(
        entry,
        [...path, key],
        depth + 1,
        ...(carriesCollectionCounts
          ? [effectiveTotal, effectiveReturned] as const
          : []),
      )) return true;
    }
    return false;
  };
  return visit(raw, [], 0);
}

function historicalSnapshotTimedRecordExhaustionProven(
  raw: unknown,
  recordPath: readonly string[],
): boolean {
  const collectionKeys = new Set([
    "data", "entries", "items", "nodes", "records", "results", "revisions", "rows",
    "snapshots", "values", "versions",
  ]);
  const collectionEnvelopeKeys = new Set([
    ...collectionKeys,
    "collection", "list", "page",
  ]);
  const totalCountKeys = new Set([
    "availablecount", "numbermatched", "total", "totalcount", "totalitems", "totalrecords",
    "totalresults",
  ]);
  const returnedCountKeys = new Set([
    "count", "itemcount", "numberreturned", "recordcount", "resultcount", "returned",
    "returnedcount", "returneditems",
  ]);
  const negativeContinuationKeys = new Set([
    "hasmore", "hasnext", "hasnextpage", "istruncated", "morepages", "truncated",
  ]);
  const positiveExhaustionKeys = new Set([
    "exhausted", "isexhausted", "islastpage", "lastpage",
  ]);
  const nextValueKeys = new Set([
    "continuationtoken", "nextcursor", "nextlink", "nextpage", "nextpageurl", "nexttoken",
    "odatanextlink",
  ]);
  const normalizedKey = (key: string): string => key.replace(/[^a-z0-9]/giu, "").toLowerCase();
  const sourceCount = (value: unknown): number | undefined => {
    const direct = finiteInteger(value);
    if (direct !== undefined && direct >= 0) return direct;
    if (typeof value !== "string" || !/^\d+$/u.test(value.trim())) return undefined;
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  };
  const normalizedFlag = (value: unknown): string => (
    typeof value === "string" ? normalizedBindingText(value) : String(value)
  );
  const falseFlag = (value: unknown): boolean => (
    value === false || value === 0 || new Set(["0", "false", "no", "off"]).has(normalizedFlag(value))
  );
  const trueFlag = (value: unknown): boolean => (
    value === true || value === 1 || new Set(["1", "on", "true", "yes"]).has(normalizedFlag(value))
  );

  let value = decodedStructuredValue(raw);
  let inheritedTotal: number | undefined;
  let inheritedReturned: number | undefined;
  for (let pathIndex = 0; pathIndex <= recordPath.length; pathIndex += 1) {
    if (typeof value !== "object" || value === null) return false;
    if (Array.isArray(value)) {
      if (pathIndex >= recordPath.length) return false;
      const index = Number(recordPath[pathIndex]);
      if (!Number.isSafeInteger(index) || index < 0 || index >= value.length) return false;
      value = decodedStructuredValue(value[index]);
      continue;
    }
    const body = value as JsonRecord;
    const entries = Object.entries(body).map(([key, entry]) => ({
      key,
      normalized: normalizedKey(key),
      entry,
    }));
    const localTotals = entries.flatMap(({ normalized, entry }) => {
      const count = totalCountKeys.has(normalized) ? sourceCount(entry) : undefined;
      return count === undefined ? [] : [count];
    });
    const localReturnedCounts = entries.flatMap(({ normalized, entry }) => {
      const count = returnedCountKeys.has(normalized) ? sourceCount(entry) : undefined;
      return count === undefined ? [] : [count];
    });
    const totalCounts = [
      ...(inheritedTotal === undefined ? [] : [inheritedTotal]),
      ...localTotals,
    ];
    const returnedCounts = [
      ...(inheritedReturned === undefined ? [] : [inheritedReturned]),
      ...localReturnedCounts,
    ];
    if (new Set(totalCounts).size > 1 || new Set(returnedCounts).size > 1) return false;
    inheritedTotal = totalCounts.at(0);
    inheritedReturned = returnedCounts.at(0);
    // A selected revision is business data, not a pagination receipt. In particular, fields such
    // as `exhausted: true` or `hasMore: false` on the timed record itself cannot certify that no
    // sibling revision exists. Only an ancestor list/page envelope that owns the selected record
    // may contribute those flags; exact collection counts remain an independent proof below.
    if (pathIndex >= recordPath.length) return false;
    const segment = recordPath[pathIndex]!;
    const entry = body[segment];
    if (entry === undefined) return false;
    const decodedEntry = decodedStructuredValue(entry);
    const ownsSelectedCollection = collectionEnvelopeKeys.has(normalizedKey(segment))
      && typeof decodedEntry === "object"
      && decodedEntry !== null;
    if (ownsSelectedCollection && entries.some(({ normalized, entry }) => (
      negativeContinuationKeys.has(normalized) && falseFlag(entry)
    ))) return true;
    if (ownsSelectedCollection && entries.some(({ normalized, entry }) => (
      positiveExhaustionKeys.has(normalized) && trueFlag(entry)
    ))) return true;
    if (ownsSelectedCollection && entries.some(({ normalized, entry }) => (
      nextValueKeys.has(normalized)
      && (entry === null || entry === false || (typeof entry === "string" && entry.trim().length === 0))
    ))) return true;
    if (collectionKeys.has(normalizedKey(segment)) && Array.isArray(decodedEntry)) {
      if (
        inheritedTotal !== undefined
        && inheritedTotal === decodedEntry.length
        && (inheritedReturned === undefined || inheritedReturned === decodedEntry.length)
      ) return true;
    }
    value = decodedEntry;
  }
  return false;
}

function historicalSnapshotTimestampPriority(
  key: string,
  artifactKind: HistoricalSnapshotArtifactKind,
): number | undefined {
  const normalized = key.replace(/[^a-z0-9]/giu, "").toLowerCase();
  if (!HISTORICAL_SNAPSHOT_TIMESTAMP_KEYS.has(normalized)) return undefined;
  // A bare `date`/`datetime` field is commonly business-domain data (event date, period date,
  // filing date, and so on). It is not provenance that the enclosing payload is a historical
  // revision. Accept only keys whose names identify version/revision/record/snapshot or another
  // explicit lifecycle timestamp; otherwise a business date can silently mint a revision.
  if (normalized === "date" || normalized === "datetime") return undefined;
  if ([`${artifactKind}timestamp`, `${artifactKind}date`, `${artifactKind}at`].includes(normalized)) {
    return 0;
  }
  return 1;
}

function historicalSnapshotMemberAxisValue(
  raw: unknown,
  artifactKind: HistoricalSnapshotArtifactKind,
): unknown {
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number): unknown => {
    if (depth > 10 || typeof value !== "object" || value === null) return value;
    if (seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, 512).map((entry) => visit(entry, depth + 1));
    return Object.fromEntries(Object.entries(value as JsonRecord)
      .slice(0, 512)
      .filter(([key]) => {
        const normalized = key.replace(/[^a-z0-9]/giu, "").toLowerCase();
        // Timestamp values select a revision; they must never also manufacture the requested
        // member identity (for example, assigning member 2021 from versionTimestamp=2021-...).
        return !HISTORICAL_SNAPSHOT_TIMESTAMP_KEYS.has(normalized)
          && historicalSnapshotTimestampPriority(key, artifactKind) === undefined;
      })
      .map(([key, value]) => [key, visit(value, depth + 1)]));
  };
  return visit(raw, 0);
}

function historicalSnapshotTimedRecords(
  value: unknown,
  artifactKind: HistoricalSnapshotArtifactKind,
): readonly HistoricalSnapshotTimedRecord[] {
  const records: HistoricalSnapshotTimedRecord[] = [];
  const seen = new WeakSet<object>();
  const visit = (
    raw: unknown,
    path: readonly string[],
    slotWrapped: boolean,
    depth: number,
  ): void => {
    if (depth > 10) return;
    const value = decodedStructuredValue(raw);
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.slice(0, 512).forEach((entry, index) => visit(
        entry,
        [...path, String(index)],
        slotWrapped,
        depth + 1,
      ));
      return;
    }
    const body = value as JsonRecord;
    const timestampFields = Object.entries(body).flatMap(([key, entry]) => {
      const priority = historicalSnapshotTimestampPriority(key, artifactKind);
      return priority === undefined
        ? []
        : [{ priority, value: typeof entry === "string" ? entry.trim() : "" }];
    });
    if (timestampFields.length > 0) {
      const selectedPriority = Math.min(...timestampFields.map(({ priority }) => priority));
      const timestampValues = timestampFields
        .filter(({ priority }) => priority === selectedPriority)
        .map(({ value }) => value);
      const distinct = [...new Set(timestampValues)];
      records.push({
        timestamp: distinct.length === 1 ? distinct[0]! : "",
        content: body,
        path,
        slotWrapped,
      });
      // A timestamped parent can still contain a newer eligible child revision. Continue walking
      // so the artifact is counted as multi-record and cannot be treated as an isolated selected
      // revision merely because the first lifecycle timestamp appeared higher in the envelope.
    }
    for (const [key, entry] of Object.entries(body).slice(0, 512)) {
      if (/^(?:artifact|artifacts)$/iu.test(key)) continue;
      visit(
        entry,
        [...path, key],
        slotWrapped || /^(?:slot|slots)$/iu.test(key),
        depth + 1,
      );
    }
  };
  visit(value, [], false, 0);
  return records;
}

function historicalSnapshotItemIdentity(item: JsonRecord): string | undefined {
  for (const key of ["url", "effectiveUrl", "finalUrl"] as const) {
    const value = item[key];
    if (typeof value !== "string") continue;
    const identity = canonicalHttpIdentity(value);
    if (identity !== undefined) return identity;
  }
  const title = item["title"];
  return typeof title === "string" && title.trim().length > 0
    ? `title:${normalizedBindingText(title)}`
    : undefined;
}

function historicalSnapshotAxisLocationWithoutLifecycleDate(
  value: unknown,
  timestamp: string,
): unknown {
  if (typeof value !== "string") return value;
  let sanitized = value.replace(/%([a-f0-9]{2})/giu, (_match, byte: string) => (
    String.fromCharCode(Number.parseInt(byte, 16))
  ));
  const dateParts: string[][] = [...timestamp.matchAll(/(\d{4})-(\d{2})-(\d{2})/gu)]
    .map((match) => [match[1]!, match[2]!, match[3]!]);
  const epochMs = Date.parse(timestamp);
  if (Number.isFinite(epochMs)) {
    const canonical = new Date(epochMs).toISOString().slice(0, 10).split("-");
    if (canonical.length === 3) dateParts.push(canonical);
  }
  for (const [year, month, day] of dateParts) {
    if (year === undefined || month === undefined || day === undefined) continue;
    const lifecycleTokens = [
      `${year}-${month}-${day}`,
      `${year}/${month}/${day}`,
      `${year}_${month}_${day}`,
      `${year}.${month}.${day}`,
      `${year}${month}${day}`,
      `${year}-${month}`,
      `${year}/${month}`,
      `${year}_${month}`,
      `${year}.${month}`,
      `${year}${month}`,
      year,
    ];
    for (const token of lifecycleTokens) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      sanitized = sanitized.replace(
        new RegExp(`(^|[^0-9])${escaped}(?=$|[^0-9])`, "gu"),
        (_match, prefix: string) => `${prefix} `,
      );
    }
  }
  return sanitized;
}

function historicalSnapshotMemberAxisEvidence(options: {
  readonly item: JsonRecord;
  readonly timedRecord: HistoricalSnapshotTimedRecord;
  readonly artifactKind: HistoricalSnapshotArtifactKind;
}): string {
  const location = (value: unknown): unknown => historicalSnapshotAxisLocationWithoutLifecycleDate(
    value,
    options.timedRecord.timestamp,
  );
  return axisEvidenceText({
    url: location(options.item["url"]),
    effectiveUrl: location(options.item["effectiveUrl"]),
    finalUrl: location(options.item["finalUrl"]),
    title: location(options.item["title"]),
    // Traversal path and lifecycle timestamp fields describe the selected revision, not its axis
    // member. Member identity must come from independent source-owned labels/fields or a location
    // token that remains after removing the selected lifecycle date itself.
    record: historicalSnapshotMemberAxisValue(options.timedRecord.content, options.artifactKind),
  });
}

function historicalSnapshotMemberKey(options: {
  readonly item: JsonRecord;
  readonly timedRecord: HistoricalSnapshotTimedRecord;
  readonly expectedMemberKeys: readonly string[];
  readonly artifactKind: HistoricalSnapshotArtifactKind;
}): string | undefined {
  const evidence = historicalSnapshotMemberAxisEvidence({
    item: options.item,
    timedRecord: options.timedRecord,
    artifactKind: options.artifactKind,
  });
  const member: CandidateCollectionMemberEvidence = {
    resultId: "historical-snapshot-axis-probe",
    resultIndex: 0,
    itemIndex: 0,
    identity: historicalSnapshotItemIdentity(options.item) ?? "",
    axisEvidence: evidence,
    artifact: { resultId: "historical-snapshot-axis-probe", path: "", digest: "" },
  };
  const compatible = options.expectedMemberKeys.filter((key) => axisMemberMatches(member, key));
  return compatible.length === 1 ? compatible[0] : undefined;
}

function historicalSnapshotCollectionEvidence(options: {
  readonly results: readonly ToolResult[];
  readonly resultIndexes: ReadonlyMap<string, number>;
  readonly expectedMemberKeys: readonly string[];
  readonly taskText: string;
}): CandidateHistoricalSnapshotEvidence | undefined {
  const boundaryContract = parseHistoricalSnapshotBoundary(options.taskText);
  if (boundaryContract === undefined) return undefined;
  const observed: HistoricalSnapshotObservedUnit[] = [];
  let ambiguousMemberAssignment = false;

  for (const result of options.results) {
    if (!sourceEvidenceResult(result)) continue;
    const resultIndex = options.resultIndexes.get(result.id);
    if (resultIndex === undefined) continue;
    const unwrapped = unwrappedResult(result);
    const body = decodedRecord(unwrapped.content);
    if (body === undefined) continue;
    const resultWrapped = runtimeMemberWrapper(result) !== undefined;
    const items = unwrapped.name === "web_fetch_many"
      ? (Array.isArray(body["results"])
          ? body["results"].flatMap((value) => {
              const item = record(value);
              return item?.["ok"] === true ? [item] : [];
            })
          : [])
      : [body];
    for (const item of items) {
      const artifactBody = record(item["artifact"]);
      const artifact = artifactBody === undefined ? undefined : typedArtifactReceipt(artifactBody);
      if (artifact === undefined) continue;
      const payload = historicalSnapshotPayload(item);
      // Transport-level success proves only that this response settled. Source-owned continuation
      // signals mean the revision listing itself is not exhausted, so the host cannot know the
      // latest eligible revision without a separate authenticated pagination manifest.
      if (
        !historicalSnapshotPayloadTraversalExhaustive(item)
        || !historicalSnapshotPayloadTraversalExhaustive(payload)
        || historicalSnapshotPayloadHasContinuation(item)
        || historicalSnapshotPayloadHasContinuation(payload)
      ) return undefined;
      const timedRecords = historicalSnapshotTimedRecords(payload, boundaryContract.artifactKind);
      for (const timedRecord of timedRecords) {
        const memberKey = historicalSnapshotMemberKey({
          item,
          timedRecord,
          expectedMemberKeys: options.expectedMemberKeys,
          artifactKind: boundaryContract.artifactKind,
        });
        if (memberKey === undefined) {
          const evidence = historicalSnapshotMemberAxisEvidence({
            item,
            timedRecord,
            artifactKind: boundaryContract.artifactKind,
          });
          const compatibleCount = options.expectedMemberKeys.filter((key) => {
            const probe: CandidateCollectionMemberEvidence = {
              resultId: result.id,
              resultIndex,
              itemIndex: 0,
              identity: historicalSnapshotItemIdentity(item) ?? "",
              axisEvidence: evidence,
              artifact: { resultId: result.id, ...artifact },
            };
            return axisMemberMatches(probe, key);
          }).length;
          if (compatibleCount > 1) ambiguousMemberAssignment = true;
          continue;
        }
        observed.push({
          memberKey,
          timestamp: timedRecord.timestamp,
          artifactDigest: artifact.digest,
          artifactPath: artifact.path,
          representation: resultWrapped || timedRecord.slotWrapped ? "wrapped" : "direct",
          payloadIdentityDigest: createHash("sha256")
            .update(stableJson(timedRecord.content))
            .digest("hex"),
          resultId: result.id,
          resultIndex,
          artifactTimedRecordCount: timedRecords.length,
          artifactExhaustionProven: historicalSnapshotTimedRecordExhaustionProven(
            payload,
            timedRecord.path,
          ),
        });
      }
    }
  }
  if (observed.length === 0 || ambiguousMemberAssignment) return undefined;

  const normalized = normalizeHistoricalSnapshotAcquisitions({
    contract: boundaryContract,
    requestedMemberKeys: options.expectedMemberKeys,
    units: observed,
  });
  if (!normalized.accepted) return undefined;

  const selectedArtifacts = new Map<string, CandidateArtifactEvidence>();
  for (const entry of normalized.manifest.memberToArtifact) {
    const selected = observed
      .filter((unit) => (
        unit.memberKey === entry.memberKey
        && unit.artifactDigest === entry.artifactDigest
        && unit.artifactPath === entry.artifactPath
      ))
      .sort((left, right) => left.resultIndex - right.resultIndex)[0];
    // Digest/path binding is artifact-level. Until the runtime materializes the selected subrecord
    // as its own content-addressed artifact (or traces a selector bound to its path and payload
    // digest), an artifact containing sibling historical records could be read at the wrong index.
    if (
      selected === undefined
      || selected.artifactTimedRecordCount !== 1
      || !selected.artifactExhaustionProven
    ) return undefined;
    selectedArtifacts.set(`${selected.artifactDigest}:${selected.artifactPath}`, {
      resultId: selected.resultId,
      digest: selected.artifactDigest,
      path: selected.artifactPath,
    });
  }
  return {
    manifest: normalized.manifest,
    artifacts: [...selectedArtifacts.values()],
    lastAcquisitionResultIndex: Math.max(...observed.map((unit) => unit.resultIndex)),
  };
}

function exactCollectionUnion(options: {
  readonly results: readonly ToolResult[];
  readonly calls: ReadonlyMap<string, CandidateResolutionToolCall>;
  readonly callIndexes: ReadonlyMap<string, number>;
  readonly resultIndexes: ReadonlyMap<string, number>;
  readonly expectedArity: number;
  readonly expectedMemberKeys: readonly string[];
}): CandidateCollectionUnionEvidence | undefined {
  const acquisitionResults = options.results.filter((result) => (
    unwrappedResult(result).name === "web_fetch_many"
  ));
  if (acquisitionResults.length === 0) return undefined;

  const batches: CandidateCollectionBatchEvidence[] = [];
  for (const result of acquisitionResults) {
    const resultIndex = options.resultIndexes.get(result.id);
    if (resultIndex === undefined) return undefined;
    const call = options.calls.get(result.id);
    const callIndex = options.callIndexes.get(result.id);
    if (call === undefined || callIndex === undefined) return undefined;
    const batch = completeCollectionBatch({
      result,
      resultIndex,
      callIndex,
      call,
    });
    if (batch === undefined) return undefined;
    batches.push(batch);
  }
  // The host records call-plan order before execution. Parallel settlement order is causal evidence,
  // not collection order, and the model-authored support.resultIds sequence is never authority.
  batches.sort((left, right) => left.callIndex - right.callIndex);

  const members = batches.flatMap((batch) => batch.members);
  if (members.length !== options.expectedArity) return undefined;
  if (new Set(members.map((member) => member.identity)).size !== members.length) return undefined;
  const expectedMemberKeys = options.expectedMemberKeys;
  if (!uniqueOrderedAxisAssignment(members, expectedMemberKeys)) return undefined;

  const artifactIndex = new Map<string, CandidateArtifactEvidence>();
  for (const member of members) {
    artifactIndex.set(`${member.artifact.digest}:${member.artifact.path}`, member.artifact);
  }
  const acquisitionResultIds = batches.map((batch) => batch.resultId);
  const entries = members.map((member): CandidateCollectionUnionManifestEntry => ({
    acquisitionResultId: member.resultId,
    itemIndex: member.itemIndex,
    memberIdentitySha256: createHash("sha256").update(member.identity).digest("hex"),
    artifactDigest: member.artifact.digest,
    artifactPath: member.artifact.path,
  }));
  const manifestBody = {
    protocol: CANDIDATE_COLLECTION_UNION_MANIFEST_PROTOCOL,
    expectedMemberCount: options.expectedArity,
    acquisitionResultIds,
    entries,
  } as const;
  const manifest: CandidateCollectionUnionManifest = {
    ...manifestBody,
    sha256: createHash("sha256").update(stableJson(manifestBody)).digest("hex"),
  };
  return {
    manifest,
    artifacts: [...artifactIndex.values()],
    lastAcquisitionResultIndex: Math.max(...batches.map((batch) => batch.resultIndex)),
  };
}

function historicalPeriodEnd(taskText: string): number | undefined {
  const match = taskText.match(
    /\b(?:period\s+|from\s+|between\s+)?(\d{4})\s*(?:-|–|—|to|through|and)\s*(\d{4})\b/iu,
  );
  const year = Number(match?.[2]);
  return Number.isInteger(year) && year > 0 ? year : undefined;
}

function firstYear(value: string | undefined): number | undefined {
  const year = Number(value?.match(/\b(1\d{3}|20\d{2}|21\d{2})\b/u)?.[1]);
  return Number.isInteger(year) && year > 0 ? year : undefined;
}

function successfulContractResult(result: ToolResult): boolean {
  if (!semanticallySuccessfulResult(result)) return false;
  const body = decodedRecord(unwrappedResult(result).content);
  const protocol = typeof body?.["protocol"] === "string" ? body["protocol"] : "";
  const status = body?.["status"];
  return CONTRACT_RECEIPT_PROTOCOL_RE.test(protocol)
    && (status === "supported" || status === "passed" || status === "success" || status === "ok");
}

function sourceEvidenceResult(result: ToolResult): boolean {
  if (!semanticallySuccessfulResult(result)) return false;
  const unwrapped = unwrappedResult(result);
  // Source authority comes from the runtime-owned acquisition surface, never from words or URL-like
  // fields inside arbitrary tool output. A file/custom tool can legitimately read model-controlled
  // JSON such as `{ source, value }`; treating that shape as an opened source lets it forge the
  // reconciliation boundary without an authenticated acquisition call.
  return OPENED_SOURCE_TOOL_RE.test(unwrapped.name);
}

interface CandidateResolutionReadinessAxisEvidence {
  readonly artifacts: readonly CandidateArtifactEvidence[];
  readonly lastAcquisitionResultIndex: number;
}

function readinessExactAxisEvidence(options: {
  readonly contract: AnswerContractTaskShape;
  readonly taskText: string;
  readonly sourceResults: readonly ToolResult[];
  readonly indexedCalls: ReturnType<typeof toolCallIndex>;
  readonly resultIndexes: ReadonlyMap<string, number>;
}): CandidateResolutionReadinessAxisEvidence | undefined {
  const expected = options.contract.collectionCardinality
    ? options.contract.expectedCollectionArity
    : options.contract.completePeriodPanel
      ? options.contract.expectedPeriodCount
      : undefined;
  if (expected === undefined) return undefined;
  const expectedMemberKeys = hostCollectionMemberKeys(options.taskText, expected);
  if (expectedMemberKeys === undefined || expectedMemberKeys.length !== expected) return undefined;

  if (
    options.contract.collectionCardinality
    && parseHistoricalSnapshotBoundary(options.taskText) !== undefined
  ) {
    const historical = historicalSnapshotCollectionEvidence({
      results: options.sourceResults,
      resultIndexes: options.resultIndexes,
      expectedMemberKeys,
      taskText: options.taskText,
    });
    return historical === undefined
      ? undefined
      : {
          artifacts: historical.artifacts,
          lastAcquisitionResultIndex: historical.lastAcquisitionResultIndex,
        };
  }

  const batches: CandidateCollectionBatchEvidence[] = [];
  for (const result of options.sourceResults) {
    if (unwrappedResult(result).name !== "web_fetch_many") continue;
    const resultIndex = options.resultIndexes.get(result.id);
    const call = options.indexedCalls.calls.get(result.id);
    const callIndex = options.indexedCalls.indexes.get(result.id);
    if (
      resultIndex === undefined
      || call === undefined
      || callIndex === undefined
      || options.indexedCalls.duplicateIds.has(result.id)
    ) continue;
    const batch = completeCollectionBatch({ result, resultIndex, callIndex, call });
    if (batch !== undefined) batches.push(batch);
  }
  batches.sort((left, right) => left.callIndex - right.callIndex);
  const proof = uniqueOrderedMandatoryAxisBatchProof(batches, expectedMemberKeys);
  if (proof === undefined) return undefined;
  const artifacts = new Map<string, CandidateArtifactEvidence>();
  for (const member of proof.flatMap((batch) => batch.members)) {
    artifacts.set(`${member.artifact.digest}:${member.artifact.path}`, member.artifact);
  }
  // CAS inputs are intentionally set-valued: distinct authenticated axis members may resolve to
  // byte-identical content and therefore share one digest/path. Member multiplicity and order stay
  // in the host-owned axis proof; executable input closure requires each distinct byte artifact.
  return {
    artifacts: [...artifacts.values()],
    lastAcquisitionResultIndex: Math.max(...proof.map((batch) => batch.resultIndex)),
  };
}

function sameArtifactSet(
  actual: readonly CandidateArtifactEvidence[],
  expected: readonly CandidateArtifactEvidence[],
): boolean {
  // Compare distinct CAS identities, not axis-member multiplicity. The ordered axis proof above is
  // the authority for members; duplicate reads of the same immutable bytes add no input evidence.
  if (expected.length === 0) return false;
  const actualKeys = new Set(actual.map(({ digest, path }) => `${digest}:${path}`));
  const expectedKeys = new Set(expected.map(({ digest, path }) => `${digest}:${path}`));
  return actualKeys.size === expectedKeys.size
    && [...actualKeys].every((key) => expectedKeys.has(key));
}

function readinessComputationEligible(options: {
  readonly entry: HostComputationEvidence;
  readonly contract: AnswerContractTaskShape;
  readonly sourceBackedRatio: boolean;
  readonly axisEvidence?: CandidateResolutionReadinessAxisEvidence;
  readonly resultIndexes: ReadonlyMap<string, number>;
}): boolean {
  const { computation } = options.entry;
  if (!cleanHostComputation(options.entry)) return false;

  if (options.contract.coherentRatioGranularity) {
    if (
      !options.entry.dataDependentDivision
      || computation.predicate?.trim().length === 0
      || computation.predicate === undefined
      || (options.sourceBackedRatio && options.entry.inputArtifacts.length === 0)
    ) return false;
  }

  if (
    options.contract.statisticalDefinition !== undefined
    && computation.statisticalDefinition !== options.contract.statisticalDefinition
  ) return false;

  if (options.contract.completePeriodPanel || options.contract.collectionCardinality) {
    const expected = options.contract.collectionCardinality
      ? options.contract.expectedCollectionArity
      : options.contract.expectedPeriodCount;
    const resultIndex = options.resultIndexes.get(options.entry.result.id);
    if (
      expected === undefined
      || options.axisEvidence === undefined
      || computation.predicate?.trim().length === 0
      || computation.predicate === undefined
      || computation.requestedMemberCount !== expected
      || computation.coveredMemberCount !== expected
      || !sameArtifactSet(options.entry.inputArtifacts, options.axisEvidence.artifacts)
      || resultIndex === undefined
      || resultIndex <= options.axisEvidence.lastAcquisitionResultIndex
    ) return false;
  }

  if (options.contract.collectionCardinality) {
    const expected = options.contract.expectedCollectionArity;
    if (
      expected === undefined
      || options.contract.collectionOutputMode === undefined
      || !collectionComputationOutputMatches({
        computation,
        candidate: computation.output,
        ...(options.contract.collectionOutputMode !== undefined
          ? { mode: options.contract.collectionOutputMode }
          : {}),
        expectedArity: expected,
      })
      || computation.matchedExamples.length + computation.excludedExamples.length === 0
    ) return false;
  }

  return true;
}

function candidateResolutionBlockerKindCounts(
  blockers: readonly CandidateResolutionBlocker[],
): CandidateResolutionBlockerKindCounts {
  const counts = { compute: 0, coverage: 0, contract: 0, source: 0 };
  for (const blocker of blockers) counts[blocker.kind] += 1;
  return counts;
}

/** Collapse one host validator reason to a finite, source-neutral issue class. */
export function candidateResolutionValidatorReasonClass(
  reason: string,
): CandidateResolutionValidatorReasonClass {
  // Host reasons use a colon before dynamic identity/detail suffixes. Classify only the stable
  // prefix so sensitive suffix vocabulary cannot either escape or steer the public projection.
  const normalized = String(reason ?? "").normalize("NFKC").toLowerCase().split(":", 1)[0] ?? "";
  // Ordering is intentional. For example, an ambiguous replacement is ambiguity rather than a
  // source/computation issue, and a vintage artifact issue remains a vintage issue.
  if (/\b(?:ambiguous|ambiguity|duplicate|not\s+unambiguously|identit(?:y|ies)\s+must\s+be\s+unique)\b/u.test(normalized)) {
    return "ambiguity";
  }
  if (/\b(?:reconcil(?:e|ed|iation)|conflict|supersession|replacement|blocking)\b/u.test(normalized)) {
    return "reconciliation";
  }
  if (/\b(?:vintage|historical|contemporaneous|comparison|release|latest-at-or-before)\b/u.test(normalized)) {
    return "vintage";
  }
  if (/\b(?:comput(?:ation|e)|executable|execution|deterministic|operation|data-dependent|division|scaling|output\s+fold|program\s+hash)\b/u.test(normalized)) {
    return "computation";
  }
  if (/\b(?:artifact|digest|manifest)\b/u.test(normalized)) return "artifact";
  if (/\b(?:source|quote|opened\s+evidence|publisher|origin)\b/u.test(normalized)) return "source";
  if (/\b(?:coverage|covered|collection|period\s+panel|cardinality|member|requested\s+axis)\b/u.test(normalized)) {
    return "coverage";
  }
  if (/\b(?:contract|task\s+shape|granularity|predicate)\b/u.test(normalized)) return "contract";
  if (/\b(?:receipt|marker|protocol)\b/u.test(normalized)) return "receipt";
  if (/\b(?:candidate|selected\s+value|support\s+output|answer)\b/u.test(normalized)) return "candidate";
  if (/\b(?:terminal|final|presentation|format|scalar)\b/u.test(normalized)) return "presentation";
  return "other";
}

/** Classify and de-duplicate validator reasons without retaining their text or dynamic suffixes. */
export function candidateResolutionValidatorReasonClasses(
  reasons: readonly string[],
): readonly CandidateResolutionValidatorReasonClass[] {
  return [...new Set(reasons.map(candidateResolutionValidatorReasonClass))];
}

/**
 * Derive a fresh candidate-neutral readiness projection directly from settled host evidence.
 * This function intentionally does not consume the model-facing JSON evidence catalog.
 */
export function candidateResolutionEvidenceReadiness(options: {
  readonly contract: AnswerContractTaskShape;
  readonly taskText: string;
  readonly toolResults: readonly ToolResult[];
  readonly toolCalls?: readonly CandidateResolutionToolCall[];
  readonly reconciliationRequired?: boolean;
}): CandidateResolutionEvidenceReadiness {
  const reconciliationRequired = options.reconciliationRequired === true;
  const indexedCalls = toolCallIndex(options.toolCalls ?? []);
  const duplicateResultIds = new Set<string>();
  const resultIndexes = new Map<string, number>();
  const indexedResults = new Map<string, ToolResult>();
  options.toolResults.forEach((result, index) => {
    if (indexedResults.has(result.id)) duplicateResultIds.add(result.id);
    else {
      indexedResults.set(result.id, result);
      resultIndexes.set(result.id, index);
    }
  });
  const identityAmbiguity = duplicateResultIds.size > 0 || indexedCalls.duplicateIds.size > 0;
  const taskNamedSource = options.contract.sourceRepresentation
    ? namedSourceLabel(options.taskText)
    : undefined;
  const sourceEligible = (result: ToolResult): boolean => {
    const unwrapped = unwrappedResult(result);
    if (
      !sourceEvidenceResult(result)
      || structuredFailure(unwrapped.content) !== undefined
    ) return false;
    if (!options.contract.sourceRepresentation && !reconciliationRequired) return true;
    if (!options.contract.sourceRepresentation) {
      return sourceEvidenceUnits(result).some(sourceUnitHasSubstantivePayload);
    }
    if (taskNamedSource === undefined) return false;
    return sourceEvidenceUnits(result).some((unit) => (
      sourceUnitHostMatchesLabel(taskNamedSource, unit)
      && sourceUnitHasSubstantivePayload(unit)
    ));
  };
  const eligibleSourceResults = identityAmbiguity
    ? []
    : options.toolResults.filter(sourceEligible);
  const allArtifactEvidence = eligibleSourceResults.flatMap(typedArtifactEvidence);
  const observedComputations = options.toolResults.flatMap((result) => (
    hostExecutedCommand(result)
      ? computationReceipts(result).map((computation) => hostComputationEvidence({
          result,
          computation,
          artifacts: allArtifactEvidence,
          resultIndexes,
          taskText: options.taskText,
        }))
      : []
  ));
  const readinessAxisEvidence = identityAmbiguity
    || (!options.contract.completePeriodPanel && !options.contract.collectionCardinality)
    ? undefined
    : readinessExactAxisEvidence({
        contract: options.contract,
        taskText: options.taskText,
        sourceResults: eligibleSourceResults,
        indexedCalls,
        resultIndexes,
      });
  const sourceBackedRatio = options.contract.sourceRepresentation
    || options.toolResults.some((result) => ACQUISITION_TOOL_RE.test(unwrappedResult(result).name));
  const contractEligibleComputations = identityAmbiguity
    ? []
    : observedComputations.filter((entry) => readinessComputationEligible({
        entry,
        contract: options.contract,
        sourceBackedRatio,
        ...(readinessAxisEvidence !== undefined ? { axisEvidence: readinessAxisEvidence } : {}),
        resultIndexes,
      }));
  const computationCohort = (() => {
    if (!options.contract.collectionCardinality) return contractEligibleComputations;
    const cohorts = new Map<string, HostComputationEvidence[]>();
    for (const entry of contractEligibleComputations) {
      const key = stableJson({
        output: entry.computation.output.trim(),
        predicate: normalizedBindingText(entry.computation.predicate ?? ""),
      });
      cohorts.set(key, [...(cohorts.get(key) ?? []), entry]);
    }
    return [...cohorts.values()].sort((left, right) => {
      const distinctResults = (entries: readonly HostComputationEvidence[]): number => (
        new Set(entries.map(({ result }) => result.id)).size
      );
      const distinctFingerprints = (entries: readonly HostComputationEvidence[]): number => (
        new Set(entries.flatMap(({ fingerprint }) => fingerprint === undefined ? [] : [fingerprint])).size
      );
      return distinctResults(right) - distinctResults(left)
        || distinctFingerprints(right) - distinctFingerprints(left);
    })[0] ?? [];
  })();
  const eligibleComputationByResult = new Map<string, HostComputationEvidence>();
  for (const entry of computationCohort) {
    if (!eligibleComputationByResult.has(entry.result.id)) {
      eligibleComputationByResult.set(entry.result.id, entry);
    }
  }
  const eligibleCleanComputations = [...eligibleComputationByResult.values()];
  const distinctComputationFingerprints = [...new Set(eligibleCleanComputations.flatMap(({ fingerprint }) => (
    fingerprint === undefined ? [] : [fingerprint]
  )))].sort();
  const eligibleSourceCount = eligibleSourceResults.length;
  const eligibleContractCount = identityAmbiguity
    ? 0
    : options.toolResults.filter(successfulContractResult).length;

  const mandatoryAxisRequired = options.contract.completePeriodPanel
    || options.contract.collectionCardinality;
  const axisCoverage = mandatoryAxisRequired
    ? candidateResolutionMandatoryAxisCoverage({
        contract: options.contract,
        taskText: options.taskText,
        toolResults: options.toolResults,
        toolCalls: options.toolCalls ?? [],
      })
    : undefined;
  const expectedAxisCount = options.contract.collectionCardinality
    ? options.contract.expectedCollectionArity
    : options.contract.completePeriodPanel
      ? options.contract.expectedPeriodCount
      : undefined;
  const mandatoryAxis = mandatoryAxisRequired
    ? axisCoverage === undefined
      ? {
          required: true,
          available: false,
          expectedCount: expectedAxisCount ?? 0,
          coveredCount: 0,
          missingCount: expectedAxisCount ?? 0,
          exact: false,
          closureStatus: "missing-axis" as const,
          minAdditionalBatches: 0,
        }
      : {
          required: true,
          available: true,
          expectedCount: axisCoverage.expected,
          coveredCount: axisCoverage.covered,
          missingCount: axisCoverage.missing.length,
          exact: axisCoverage.exact,
          closureStatus: axisCoverage.closureStatus,
          minAdditionalBatches: axisCoverage.minAdditionalBatches,
        }
    : {
        required: false,
        available: true,
        expectedCount: 0,
        coveredCount: 0,
        missingCount: 0,
        exact: true,
        closureStatus: "not-required" as const,
        minAdditionalBatches: 0,
      };

  const sourceMinimum = options.contract.sourceRepresentation
    || options.contract.completePeriodPanel
    || options.contract.collectionCardinality
    ? 1
    : 0;
  const computationMinimum = options.contract.collectionCardinality
    ? 2
    : options.contract.completePeriodPanel || options.contract.coherentRatioGranularity || options.contract.statisticalDefinition !== undefined
      ? 1
      : 0;
  const distinctFingerprintMinimum = computationMinimum;
  // A standalone successful contract receipt is never mandatory. Such receipts are counted because
  // they can close a settled contract blocker, while the typed terminal receipt remains validated
  // independently by validateCandidateResolution.
  const contractMinimum = 0;
  const reconciliationSupportSatisfied = !reconciliationRequired
    || eligibleSourceCount > 0
    || eligibleCleanComputations.length > 0;
  const minimumsSatisfied = eligibleSourceCount >= sourceMinimum
    && eligibleContractCount >= contractMinimum
    && eligibleCleanComputations.length >= computationMinimum
    && distinctComputationFingerprints.length >= distinctFingerprintMinimum
    && (!mandatoryAxisRequired || mandatoryAxis.exact)
    && reconciliationSupportSatisfied;

  // Exact fresh mandatory-axis proof closes the generic coverage obligation even when an earlier
  // partial batch remains in history. All other failed result classes require one exact later retry.
  const blockers = candidateResolutionBlockers(
    options.toolResults,
    options.contract,
    reconciliationRequired,
  ).filter((blocker) => (
    blocker.kind !== "coverage"
    || !mandatoryAxisRequired
    || !mandatoryAxis.exact
  ));
  const cleanComputationResultIds = new Set(eligibleCleanComputations.map(({ result }) => result.id));
  const replacementSets = blockers.map((blocker) => {
    const blockerResult = indexedResults.get(blocker.resultId);
    const identityFeasible = blockerResult !== undefined
      && !duplicateResultIds.has(blocker.resultId)
      && recordedCallIdentity({
        result: blockerResult,
        calls: indexedCalls.calls,
        duplicateCallIds: indexedCalls.duplicateIds,
      }) !== undefined;
    if (!identityFeasible) return { blocker, identityFeasible, replacements: [] as ToolResult[] };
    const replacements = options.toolResults.filter((replacementResult, replacementIndex) => {
      if (
        replacementIndex <= blocker.index
        || duplicateResultIds.has(replacementResult.id)
        || indexedCalls.duplicateIds.has(replacementResult.id)
        || !semanticallySuccessfulResult(replacementResult)
      ) return false;
      if (blocker.kind === "compute") {
        return cleanComputationResultIds.has(replacementResult.id) && compatibleComputeRetry({
          blockerResultId: blocker.resultId,
          replacementResult,
          calls: indexedCalls.calls,
        });
      }
      if (blocker.kind === "coverage") {
        return completeCoverageResult(replacementResult) && exactAcquisitionRetry({
          blockerResultId: blocker.resultId,
          replacementResult,
          calls: indexedCalls.calls,
        });
      }
      if (blocker.kind === "source") {
        return sourceEligible(replacementResult) && exactAcquisitionRetry({
          blockerResultId: blocker.resultId,
          replacementResult,
          calls: indexedCalls.calls,
        });
      }
      return (cleanComputationResultIds.has(replacementResult.id)
        || successfulContractResult(replacementResult)) && exactToolRetry({
        blockerResultId: blocker.resultId,
        replacementResult,
        calls: indexedCalls.calls,
      });
    });
    return { blocker, identityFeasible, replacements };
  });
  const replacementClaimCount = new Map<string, number>();
  for (const { replacements } of replacementSets) {
    for (const replacement of replacements) {
      replacementClaimCount.set(
        replacement.id,
        (replacementClaimCount.get(replacement.id) ?? 0) + 1,
      );
    }
  }
  const uniquelySuperseded = replacementSets.filter(({ replacements }) => (
    replacements.length === 1
    && (replacementClaimCount.get(replacements[0]!.id) ?? 0) === 1
  ));
  const ambiguousSupersessions = replacementSets.filter(({ replacements }) => (
    replacements.length > 1
    || (
      replacements.length === 1
      && (replacementClaimCount.get(replacements[0]!.id) ?? 0) > 1
    )
  ));
  const infeasibleSupersessions = replacementSets.filter(({ identityFeasible }) => !identityFeasible);
  const uniquelySupersededBlockers = new Set(uniquelySuperseded.map(({ blocker }) => blocker));
  const unresolvedBlockers = blockers.filter((blocker) => !uniquelySupersededBlockers.has(blocker));
  const supersessionAmbiguity = ambiguousSupersessions.length > 0;
  const supersessionInfeasible = infeasibleSupersessions.length > 0;
  const namedSourceUnavailable = options.contract.sourceRepresentation
    && taskNamedSource === undefined;
  const collectionOutputModeUnavailable = options.contract.collectionCardinality
    && options.contract.collectionOutputMode === undefined;
  const mandatoryAxisUnavailable = mandatoryAxisRequired && !mandatoryAxis.available;
  const mandatoryAxisNonAuthoritative = mandatoryAxis.closureStatus === "non-authoritative-proof";
  const fatal = identityAmbiguity
    || namedSourceUnavailable
    || collectionOutputModeUnavailable
    || mandatoryAxisUnavailable
    || mandatoryAxisNonAuthoritative
    || supersessionAmbiguity
    || supersessionInfeasible;
  const disposition: CandidateResolutionEvidenceReadinessDisposition = fatal
    ? "hard-blocked"
    : minimumsSatisfied && unresolvedBlockers.length === 0
      ? "ready"
      : "remediable";

  return {
    protocol: CANDIDATE_RESOLUTION_EVIDENCE_READINESS_PROTOCOL,
    disposition,
    contract: {
      required: options.contract.required,
      sourceRepresentation: options.contract.sourceRepresentation,
      completePeriodPanel: options.contract.completePeriodPanel,
      coherentRatioGranularity: options.contract.coherentRatioGranularity,
      collectionCardinality: options.contract.collectionCardinality,
      reconciliationRequired,
      ...(options.contract.statisticalDefinition !== undefined
        ? { statisticalDefinition: options.contract.statisticalDefinition }
        : {}),
      ...(options.contract.collectionOutputMode !== undefined
        ? { collectionOutputMode: options.contract.collectionOutputMode }
        : {}),
      ...(options.contract.expectedCollectionArity !== undefined
        ? { expectedCollectionArity: options.contract.expectedCollectionArity }
        : {}),
      ...(options.contract.expectedPeriodCount !== undefined
        ? { expectedPeriodCount: options.contract.expectedPeriodCount }
        : {}),
    },
    identity: {
      settledResultCount: options.toolResults.length,
      settledToolCallCount: options.toolCalls?.length ?? 0,
      duplicateResultIdentityCount: duplicateResultIds.size,
      duplicateToolCallIdentityCount: indexedCalls.duplicateIds.size,
      ambiguous: identityAmbiguity,
    },
    eligible: {
      sourceCount: eligibleSourceCount,
      contractCount: eligibleContractCount,
      cleanComputationCount: eligibleCleanComputations.length,
      distinctComputationFingerprints,
      distinctComputationFingerprintCount: distinctComputationFingerprints.length,
    },
    minimums: {
      sourceCount: sourceMinimum,
      contractCount: contractMinimum,
      cleanComputationCount: computationMinimum,
      distinctComputationFingerprintCount: distinctFingerprintMinimum,
      exactMandatoryAxis: mandatoryAxisRequired,
      reconciliationSupportRequired: reconciliationRequired,
      reconciliationSupportSatisfied,
      satisfied: minimumsSatisfied,
    },
    mandatoryAxis,
    blockers: {
      totalCount: blockers.length,
      byKind: candidateResolutionBlockerKindCounts(blockers),
      uniquelySupersededCount: uniquelySuperseded.length,
      unresolvedCount: unresolvedBlockers.length,
      unresolvedByKind: candidateResolutionBlockerKindCounts(unresolvedBlockers),
      ambiguousSupersessionCount: ambiguousSupersessions.length,
      infeasibleSupersessionCount: infeasibleSupersessions.length,
      uniqueSupersessionFeasible: !supersessionAmbiguity && !supersessionInfeasible,
    },
    fatal: {
      identityAmbiguity,
      namedSourceUnavailable,
      collectionOutputModeUnavailable,
      mandatoryAxisUnavailable,
      mandatoryAxisNonAuthoritative,
      supersessionAmbiguity,
      supersessionInfeasible,
      any: fatal,
    },
  };
}

function settledSourceUnitEvidence(unit: SourceEvidenceUnit): string {
  try {
    return JSON.stringify(unit.content, (key, value: unknown) => (
      /^(?:request(?:ed)?Url|originalUrl|inputUrl)$/iu.test(key) ? undefined : value
    ));
  } catch {
    return "";
  }
}

function sourceUnitOwnedValueEvidence(unit: SourceEvidenceUnit): string {
  const values: string[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 10 || value === null || value === undefined) return;
    if (typeof value === "string" || typeof value === "number") {
      values.push(String(value));
      return;
    }
    if (typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value.slice(0, 512)) visit(entry, depth + 1);
      return;
    }
    const body = value as JsonRecord;
    if (body["protocol"] === OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL) return;
    for (const [childKey, child] of Object.entries(body).slice(0, 512)) {
      // Routing and persistence metadata identify where evidence came from, not the value that
      // source asserted. In particular, a candidate embedded in a URL or digest is not an answer.
      if (/^(?:request(?:ed)?Url|originalUrl|inputUrl|url|uri|href|backend|artifact|artifacts|sha256|path)$/iu.test(childKey)) {
        continue;
      }
      visit(child, depth + 1);
    }
  };
  visit(unit.content, 0);
  return values.join("\n");
}

function sourceUnitOwnsCandidate(unit: SourceEvidenceUnit, candidate: string): boolean {
  return exactEvidenceValue(sourceUnitOwnedValueEvidence(unit), candidate);
}

export function candidateResolutionEvidenceCatalog(
  toolResults: readonly ToolResult[],
  toolCalls: readonly CandidateResolutionToolCall[] = [],
  taskText = "",
): string {
  const CATALOG_MAX_CHARS = 16_000;
  const indexedCalls = toolCallIndex(toolCalls);
  const duplicateResultIds = new Set<string>();
  const seenResultIds = new Set<string>();
  const resultIndexes = new Map<string, number>();
  toolResults.forEach((result, index) => {
    if (seenResultIds.has(result.id)) duplicateResultIds.add(result.id);
    else {
      seenResultIds.add(result.id);
      resultIndexes.set(result.id, index);
    }
  });
  const identityLedgerUnambiguous = duplicateResultIds.size === 0
    && indexedCalls.duplicateIds.size === 0;
  const allArtifactEvidence = toolResults
    .filter(sourceEvidenceResult)
    .flatMap(typedArtifactEvidence);
  const compactStringList = (values: readonly string[]): readonly string[] | {
    readonly count: number;
    readonly sha256: string;
    readonly firstPreview?: string;
    readonly lastPreview?: string;
  } => {
    if (JSON.stringify(values).length <= 1_024) return values;
    const preview = (value: string | undefined): string | undefined => (
      value === undefined ? undefined : value.slice(0, 256)
    );
    const firstPreview = preview(values[0]);
    const lastPreview = preview(values.at(-1));
    return {
      count: values.length,
      sha256: createHash("sha256").update(stableJson(values)).digest("hex"),
      ...(firstPreview !== undefined ? { firstPreview } : {}),
      ...(lastPreview !== undefined ? { lastPreview } : {}),
    };
  };
  const entries = toolResults.map((result) => {
    const unwrapped = unwrappedResult(result);
    const body = decodedRecord(unwrapped.content);
    const identityUnique = !duplicateResultIds.has(result.id);
    const artifacts = typedArtifactEvidence(result).map(({ path, digest }) => ({ path, digest }));
    const executedComputation = hostExecutedCommand(result);
    const command = executedComputation ? executionCommandText(result) : "";
    const computationEntries = (executedComputation ? computationReceipts(result) : []).map((receipt) => {
      const evidence = hostComputationEvidence({
        result,
        computation: receipt,
        artifacts: allArtifactEvidence,
        resultIndexes,
        taskText,
      });
      return {
        dependencyResultIds: evidence.inputArtifacts.map(({ resultId }) => resultId),
        catalog: {
          supportEligible: identityLedgerUnambiguous && cleanHostComputation(evidence),
          output: receipt.output,
          operation: receipt.operation,
          ...(receipt.predicate !== undefined ? { predicate: receipt.predicate } : {}),
          ...(receipt.requestedMemberCount !== undefined ? { requested: receipt.requestedMemberCount } : {}),
          ...(receipt.coveredMemberCount !== undefined ? { covered: receipt.coveredMemberCount } : {}),
          inputArtifactDigests: receipt.inputArtifactDigests,
          ...(receipt.memberOutputs.length > 0 ? { memberOutputs: receipt.memberOutputs } : {}),
          ...(receipt.matchedExamples.length > 0 ? { matchedExamples: receipt.matchedExamples } : {}),
          ...(receipt.excludedExamples.length > 0 ? { excludedExamples: receipt.excludedExamples } : {}),
          ...(evidence.fingerprint !== undefined
            ? { commandFingerprint: evidence.fingerprint }
            : {}),
          hostChecks: {
            dataDependent: evidence.dataDependent,
            outputObserved: evidence.outputObserved,
            inputsSettledBeforeExecution: evidence.inputsSettledBeforeExecution,
            readsClaimedArtifacts: computationReadsExactlyClaimedArtifacts(evidence),
          },
        },
      };
    });
    const computations = computationEntries.map(({ catalog }) => catalog);
    const recordedIdentity = recordedCallIdentity({
      result,
      calls: indexedCalls.calls,
      duplicateCallIds: indexedCalls.duplicateIds,
    });
    const base = {
      id: result.id,
      tool: unwrapped.name,
      ok: result.ok,
      semanticSuccess: semanticallySuccessfulResult(result),
      identityUnique,
      supportEligibility: {
        source: identityLedgerUnambiguous && sourceEvidenceResult(result),
        computation: computations.some(({ supportEligible }) => supportEligible),
        contract: identityLedgerUnambiguous && successfulContractResult(result),
      },
      ...(finiteInteger(body?.["requested"] ?? body?.["requestedCount"]) !== undefined
        ? { requested: finiteInteger(body?.["requested"] ?? body?.["requestedCount"]) }
        : {}),
      ...(finiteInteger(body?.["succeeded"] ?? body?.["covered"] ?? body?.["coveredCount"]) !== undefined
        ? { covered: finiteInteger(body?.["succeeded"] ?? body?.["covered"] ?? body?.["coveredCount"]) }
        : {}),
      ...(finiteInteger(body?.["failed"] ?? body?.["failedCount"]) !== undefined
        ? { failed: finiteInteger(body?.["failed"] ?? body?.["failedCount"]) }
        : {}),
      ...(body?.["complete"] !== undefined ? { complete: body["complete"] } : {}),
    };
    const details = {
      ...(artifacts.length > 0 ? { artifacts } : {}),
      ...(computations.length > 0 ? { computations } : {}),
      ...(command.length > 0
        ? { commandFingerprint: createHash("sha256").update(command).digest("hex") }
        : {}),
      ...(recordedIdentity !== undefined
        ? { callIdentitySha256: createHash("sha256").update(recordedIdentity).digest("hex") }
        : {}),
    };
    const compactComputations = computations.map((computation) => ({
      ...computation,
      ...(computation.memberOutputs !== undefined
        ? { memberOutputs: compactStringList(computation.memberOutputs) }
        : {}),
      ...(computation.matchedExamples !== undefined
        ? { matchedExamples: compactStringList(computation.matchedExamples) }
        : {}),
      ...(computation.excludedExamples !== undefined
        ? { excludedExamples: compactStringList(computation.excludedExamples) }
        : {}),
    }));
    const compactDetails = {
      ...(artifacts.length > 0 ? { artifacts } : {}),
      ...(compactComputations.length > 0 ? { computations: compactComputations } : {}),
      ...(command.length > 0
        ? { commandFingerprint: createHash("sha256").update(command).digest("hex") }
        : {}),
      ...(recordedIdentity !== undefined
        ? { callIdentitySha256: createHash("sha256").update(recordedIdentity).digest("hex") }
        : {}),
    };
    return {
      base,
      details,
      compactDetails,
      hasDetails: Object.keys(details).length > 0,
      proofDependencyResultIds: computationEntries.flatMap(({ catalog, dependencyResultIds }) => (
        catalog.supportEligible ? dependencyResultIds : []
      )),
    };
  });
  const fullCatalog = {
    protocol: "omega-candidate-evidence-catalog/v1",
    compacted: false,
    entries: entries.map(({ base, details }) => ({ ...base, ...details })),
  };
  const fullSerialized = JSON.stringify(fullCatalog);
  if (fullSerialized.length <= CATALOG_MAX_CHARS) return fullSerialized;

  // Preserve every settled identity/status in a compact host-owned ledger, then admit detail in
  // proof-closure groups. A retained computation is added atomically with every source-artifact
  // owner it actually read, so compaction cannot leave a tempting receipt whose digests/paths were
  // dropped. Bulky member/example vectors become counted hashes before any artifact detail is lost.
  const tools = [...new Set(entries.map(({ base }) => base.tool))];
  const toolIndexes = new Map(tools.map((tool, index) => [tool, index]));
  const statusEncoding = {
    row: ["resultIdentity", "toolIndex", "statusBits", "supportEligibilityBits"],
    statusBits: { ok: 1, semanticSuccess: 2, identityUnique: 4 },
    supportEligibilityBits: { source: 1, computation: 2, contract: 4 },
  } as const;
  const statusBits = (base: (typeof entries)[number]["base"]): number => (
    (base.ok ? 1 : 0) | (base.semanticSuccess ? 2 : 0) | (base.identityUnique ? 4 : 0)
  );
  const supportEligibilityBits = (base: (typeof entries)[number]["base"]): number => (
    (base.supportEligibility.source ? 1 : 0)
      | (base.supportEligibility.computation ? 2 : 0)
      | (base.supportEligibility.contract ? 4 : 0)
  );
  const statusRows = (identity: (id: string) => string) => entries.map(({ base }) => [
    identity(base.id),
    toolIndexes.get(base.tool)!,
    statusBits(base),
    supportEligibilityBits(base),
  ] as const);
  const statusChunks = (maximumChunkCount: number) => {
    const chunkSize = Math.max(1, Math.ceil(entries.length / maximumChunkCount));
    const chunks: Array<readonly [
      startIndex: number,
      resultCount: number,
      orderedIdentityAndToolSha256: string,
      orderedStatusSha256: string,
      statusCounts: readonly (readonly [combinedStatusBits: number, count: number])[],
    ]> = [];
    for (let startIndex = 0; startIndex < entries.length; startIndex += chunkSize) {
      const chunk = entries.slice(startIndex, startIndex + chunkSize);
      const identityHash = createHash("sha256");
      const statusHash = createHash("sha256");
      const counts = new Map<number, number>();
      for (const { base } of chunk) {
        const combinedStatusBits = statusBits(base) | (supportEligibilityBits(base) << 3);
        // Length-delimited stable JSON prevents adjacent identities from sharing an ambiguous byte
        // representation. Matching ordered hashes bind every result identity/tool and its status at
        // the same index, while the counts keep the complete status distribution inspectable.
        const identity = stableJson([base.id, base.tool]);
        identityHash.update(`${identity.length}:`).update(identity);
        statusHash.update(String.fromCharCode(combinedStatusBits));
        counts.set(combinedStatusBits, (counts.get(combinedStatusBits) ?? 0) + 1);
      }
      chunks.push([
        startIndex,
        chunk.length,
        identityHash.digest("hex"),
        statusHash.digest("hex"),
        [...counts].sort(([left], [right]) => left - right),
      ]);
    }
    return chunks;
  };
  type IdentityEncoding = "exact-v1" | "sha256-v1" | "chunked-sha256-v1";
  let identityEncoding: IdentityEncoding = "exact-v1";
  let statusLedger = statusRows((id) => id);
  let aggregateStatusChunks = statusChunks(8);
  const retainedDetails = new Map<number, Record<string, unknown>>();
  const compactCatalog = () => {
    const identityLedger = identityEncoding === "chunked-sha256-v1"
      ? {
          resultCount: entries.length,
          statusAggregateEncoding: {
            chunk: [
              "startIndex",
              "resultCount",
              "orderedIdentityAndToolSha256",
              "orderedStatusSha256",
              "statusCounts",
            ],
            statusCount: ["combinedStatusBits", "count"],
            combinedStatusBits: {
              statusBits: { ok: 1, semanticSuccess: 2, identityUnique: 4 },
              supportEligibilityBitsShift: 3,
              supportEligibilityBits: { source: 1, computation: 2, contract: 4 },
            },
          },
          statusChunks: aggregateStatusChunks,
        }
      : { tools, statusEncoding, statusLedger };
    return {
      protocol: "omega-candidate-evidence-catalog/v1",
      compacted: true,
      identityEncoding,
      ...identityLedger,
      details: [...retainedDetails]
        .sort(([left], [right]) => left - right)
        .map(([entryIndex, detail]) => ({ entryIndex, ...detail })),
      omittedDetailCount: entries.filter(({ hasDetails }, index) => (
        hasDetails && !retainedDetails.has(index)
      )).length,
    };
  };
  const advanceIdentityEncoding = (): boolean => {
    if (identityEncoding === "exact-v1") {
      identityEncoding = "sha256-v1";
      statusLedger = statusRows((id) => createHash("sha256").update(id).digest("hex"));
      return true;
    }
    if (identityEncoding === "sha256-v1") {
      identityEncoding = "chunked-sha256-v1";
      // Eight chunks localize any later audit while keeping the catalog size independent of result
      // count and identity length. If even that fixed schema ever approaches the transport ceiling,
      // collapse to one commitment chunk without dropping any identity/status from the hashes.
      aggregateStatusChunks = statusChunks(8);
      if (JSON.stringify(compactCatalog()).length > CATALOG_MAX_CHARS) {
        aggregateStatusChunks = statusChunks(1);
      }
      return true;
    }
    return false;
  };
  while (
    JSON.stringify(compactCatalog()).length > CATALOG_MAX_CHARS
    && advanceIdentityEncoding()
  ) {
    // Advance until the empty-detail catalog has a bounded representation.
  }

  const addDetailGroup = (indexes: readonly number[]): void => {
    const uniqueIndexes = [...new Set(indexes)].filter((index) => entries[index]?.hasDetails === true);
    const inserted: number[] = [];
    for (const index of uniqueIndexes) {
      if (retainedDetails.has(index)) continue;
      const entry = entries[index]!;
      retainedDetails.set(index, {
        resultId: entry.base.id,
        ...entry.compactDetails,
      });
      inserted.push(index);
    }
    if (JSON.stringify(compactCatalog()).length > CATALOG_MAX_CHARS) {
      for (const index of inserted) retainedDetails.delete(index);
    }
  };
  const entryIndexByResultId = new Map(entries.map(({ base }, index) => [base.id, index]));
  const eligibleComputations = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.base.supportEligibility.computation)
    .sort((left, right) => right.index - left.index);
  let proofDetailAdmitted = false;
  for (const { entry, index } of eligibleComputations) {
    const proofGroup = [
      ...entry.proofDependencyResultIds.flatMap((resultId) => {
        const dependencyIndex = entryIndexByResultId.get(resultId);
        return dependencyIndex === undefined ? [] : [dependencyIndex];
      }),
      index,
    ];
    addDetailGroup(proofGroup);
    if (retainedDetails.has(index)) {
      proofDetailAdmitted = true;
      continue;
    }
    while (!proofDetailAdmitted && !retainedDetails.has(index) && advanceIdentityEncoding()) {
      // Long diagnostic identities must not crowd the newest usable proof closure out of the
      // bounded catalog. Progress from exact identities to per-result fingerprints and finally to
      // bounded ordered chunk commitments, retrying the computation and its artifact owners as one
      // atomic group at each smaller representation.
      retainedDetails.clear();
      addDetailGroup(proofGroup);
      proofDetailAdmitted = retainedDetails.has(index);
    }
  }
  const remainingDetailOrder = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry, index }) => entry.hasDetails && !retainedDetails.has(index))
    .sort((left, right) => {
      const priority = (entry: (typeof entries)[number]): number => (
        entry.base.supportEligibility.source || entry.base.supportEligibility.contract ? 2 : 1
      );
      return priority(right.entry) - priority(left.entry) || right.index - left.index;
    });
  for (const { index } of remainingDetailOrder) addDetailGroup([index]);
  return JSON.stringify(compactCatalog());
}

export function validateCandidateResolution(options: {
  readonly output: string;
  readonly contract: AnswerContractTaskShape;
  readonly reconciliation?: SocietyCandidateReconciliationReceipt;
  readonly toolResults: readonly ToolResult[];
  readonly toolCalls?: readonly CandidateResolutionToolCall[];
  readonly hasSourceQuote: (quote: string) => boolean;
  readonly taskText: string;
}): CandidateResolutionValidation {
  const parsed = parseCandidateResolutionOutput(options.output);
  const candidate = terminalCandidate(parsed.answerText);
  const reconciliationRequired = options.reconciliation?.required === true;
  let blockers: readonly CandidateResolutionBlocker[] = [];
  const indexedCalls = toolCallIndex(options.toolCalls ?? []);
  const reasons: string[] = [];
  let hostComputationFingerprints: readonly string[] = [];
  let hostComputationInputPaths: readonly string[] = [];
  let hostSupersessions: readonly CandidateSupersession[] = [];
  let hostCollectionManifest: CandidateCollectionUnionManifest | undefined;
  let hostHistoricalSnapshotManifest: HistoricalSnapshotManifest | undefined;
  let hostHistoricalSnapshotEvidence: CandidateHistoricalSnapshotEvidence | undefined;
  const historicalSnapshotContract = options.contract.collectionCardinality
    ? parseHistoricalSnapshotBoundary(options.taskText)
    : undefined;
  const historicalSnapshotExpectedMemberKeys = historicalSnapshotContract === undefined
    || options.contract.expectedCollectionArity === undefined
    ? undefined
    : hostCollectionMemberKeys(
        options.taskText,
        options.contract.expectedCollectionArity,
      );
  const mandatoryAxisExpectedCount = options.contract.expectedCollectionArity
    ?? options.contract.expectedPeriodCount;
  const mandatoryAxisExpectedMemberKeys = historicalSnapshotExpectedMemberKeys
    ?? (mandatoryAxisExpectedCount === undefined
      ? undefined
      : hostCollectionMemberKeys(options.taskText, mandatoryAxisExpectedCount));
  const prepassDiagnostics = candidateResolutionBlockers(
    options.toolResults,
    options.contract,
    reconciliationRequired,
  );
  const prepassExactAxisCoverageComplete = settledAxisCoverageComplete({
    toolResults: options.toolResults,
    calls: indexedCalls.calls,
    callIndexes: indexedCalls.indexes,
    duplicateCallIds: indexedCalls.duplicateIds,
    ...(mandatoryAxisExpectedMemberKeys !== undefined
      ? { expectedMemberKeys: mandatoryAxisExpectedMemberKeys }
      : {}),
  });
  const prepassMandatoryCoverageResultIds = mandatoryAxisCoverageResultIds({
    blockers: prepassDiagnostics,
    toolResults: options.toolResults,
    calls: indexedCalls.calls,
    duplicateCallIds: indexedCalls.duplicateIds,
    exactAxisCoverageComplete: prepassExactAxisCoverageComplete,
    historicalSnapshotStrict: historicalSnapshotContract !== undefined,
    ...(mandatoryAxisExpectedMemberKeys !== undefined
      ? { expectedMemberKeys: mandatoryAxisExpectedMemberKeys }
      : {}),
  });
  blockers = prepassDiagnostics.filter(({ resultId }) => (
    prepassMandatoryCoverageResultIds.has(resultId)
  ));
  const receipt = parsed.receipt;
  if (!parsed.markerPresent) reasons.push("missing candidate-resolution marker");
  if (receipt === undefined) reasons.push("missing or malformed candidate-resolution receipt");
  if (candidate === undefined) reasons.push("missing terminal candidate");
  if (receipt !== undefined) {
    const expectedContract = candidateContract(options.contract);
    if (
      receipt.contract.sourceRepresentation !== expectedContract.sourceRepresentation
      || receipt.contract.completePeriodPanel !== expectedContract.completePeriodPanel
      || receipt.contract.collectionCardinality !== expectedContract.collectionCardinality
      || receipt.contract.collectionOutputMode !== expectedContract.collectionOutputMode
      || receipt.contract.coherentRatioGranularity !== expectedContract.coherentRatioGranularity
      || receipt.contract.statisticalDefinition !== expectedContract.statisticalDefinition
      || receipt.contract.expectedCollectionArity !== expectedContract.expectedCollectionArity
      || receipt.contract.expectedPeriodCount !== expectedContract.expectedPeriodCount
    ) reasons.push("receipt contract does not match the runtime-derived task shape");
    if (receipt.status === "unresolved") {
      if (!unresolvedCandidate(candidate)) reasons.push("unresolved receipt cannot support a concrete candidate");
      if (receipt.support !== undefined) reasons.push("unresolved receipt must omit support");
    } else {
      if (candidate === undefined || unresolvedCandidate(candidate)) reasons.push("supported receipt requires a concrete candidate");
      const selected = receipt.selectedCandidate;
      const normalized = selected === undefined ? "" : normalizeSocietyCandidate(selected);
      if (selected === undefined || candidate === undefined || selected.trim() !== candidate.trim()) {
        reasons.push("selected candidate does not match the terminal answer");
      }
      if (receipt.normalizedSelectedCandidate !== undefined
        && normalizeSocietyCandidate(receipt.normalizedSelectedCandidate) !== normalized) {
        reasons.push("normalized selected candidate is inconsistent");
      }
      const support = receipt.support;
      if (support === undefined) {
        reasons.push("supported receipt has no evidence support");
      } else {
        const indexedResults = new Map<string, { readonly result: ToolResult; readonly index: number }>();
        const duplicateResultIds = new Set<string>();
        options.toolResults.forEach((result, index) => {
          if (indexedResults.has(result.id)) duplicateResultIds.add(result.id);
          else indexedResults.set(result.id, { result, index });
        });
        if (duplicateResultIds.size > 0) {
          reasons.push(`settled result identities are ambiguous: ${[...duplicateResultIds].join(", ")}`);
        }
        if (indexedCalls.duplicateIds.size > 0) {
          reasons.push(`tool call identities are ambiguous: ${[...indexedCalls.duplicateIds].join(", ")}`);
        }
        const uniqueSupportIds = [...new Set(support.resultIds)];
        if (uniqueSupportIds.length !== support.resultIds.length) reasons.push("support result identities must be unique");
        const referenced = uniqueSupportIds.flatMap((id) => {
          const entry = indexedResults.get(id);
          return entry === undefined ? [] : [entry.result];
        });
        if (uniqueSupportIds.length === 0 || referenced.length !== uniqueSupportIds.length) {
          reasons.push("support result identities are missing from the settled turn");
        }
        if (referenced.some((result) => !semanticallySuccessfulResult(result))) {
          reasons.push("support references a semantically failed tool result");
        }
        const sourceResults = referenced.filter(sourceEvidenceResult);
        // Typed fetch artifacts are acquisition-owned runtime evidence. A computation result cannot
        // grant itself source authority by nesting an artifact-shaped object in its stdout/content.
        const artifactEvidence = sourceResults.flatMap(typedArtifactEvidence);
        const typedDigests = new Set(artifactEvidence.map((artifact) => artifact.digest));
        const supportDigests = support.artifactDigests.map((digest) => digest.replace(/^sha256:/iu, "").toLowerCase());
        if (new Set(supportDigests).size !== supportDigests.length) reasons.push("artifact digests must be unique");
        for (const [index, digest] of support.artifactDigests.entries()) {
          if (!SHA256_RE.test(digest) || !typedDigests.has(supportDigests[index]!)) {
            reasons.push("artifact digest is not bound to a cited successful result");
            break;
          }
        }
        const resultIndexes = new Map([...indexedResults].map(([id, entry]) => [id, entry.index]));
        const exactSupportedCollectionUnion = historicalSnapshotContract === undefined
          && options.contract.collectionCardinality
          && options.contract.expectedCollectionArity !== undefined
          && mandatoryAxisExpectedMemberKeys !== undefined
          ? exactCollectionUnion({
              results: referenced,
              calls: indexedCalls.calls,
              callIndexes: indexedCalls.indexes,
              resultIndexes,
              expectedArity: options.contract.expectedCollectionArity,
              expectedMemberKeys: mandatoryAxisExpectedMemberKeys,
            })
          : undefined;
        if (historicalSnapshotContract !== undefined) {
          const expectedArity = options.contract.expectedCollectionArity;
          const expectedMemberKeys = historicalSnapshotExpectedMemberKeys;
          if (expectedArity === undefined || expectedMemberKeys === undefined) {
            reasons.push("historical snapshot collection has no exact runtime-derived member axis");
          } else {
            hostHistoricalSnapshotEvidence = historicalSnapshotCollectionEvidence({
              // Snapshot selection is host-owned over every settled acquisition, not a
              // model-selected citation subset. The ordinary support checks below still require
              // the selected artifacts and result identities to be cited explicitly.
              results: options.toolResults,
              resultIndexes,
              expectedMemberKeys,
              taskText: options.taskText,
            });
            if (hostHistoricalSnapshotEvidence === undefined) {
              reasons.push("historical snapshot collection lacks an exact latest-at-or-before host manifest");
            } else {
              hostHistoricalSnapshotManifest = hostHistoricalSnapshotEvidence.manifest;
              // A manifest proves only what successful acquisitions exposed. A partially failed
              // batch can still hide a later eligible revision, so its coverage obligation remains
              // fail-closed until the generic exact-retry logic derives one complete replacement.
            }
          }
        }
        const computationEntries = referenced.flatMap((result) => hostExecutedCommand(result)
          ? computationReceipts(result).map((computation) => hostComputationEvidence({
              result,
              computation,
              artifacts: artifactEvidence,
              resultIndexes,
              taskText: options.taskText,
            }))
          : []);
        const matchingComputations = candidate === undefined
          ? []
          : computationEntries.filter(({ computation }) => computation.output.trim() === candidate.trim());
        const exactSupportedPeriodCoverageComplete = options.contract.completePeriodPanel
          && options.contract.expectedPeriodCount !== undefined
          && support.requestedMemberCount === options.contract.expectedPeriodCount
          && support.coveredMemberCount === options.contract.expectedPeriodCount
          && matchingComputations.some((entry) => (
            cleanHostComputation(entry)
            && entry.computation.requestedMemberCount === options.contract.expectedPeriodCount
            && entry.computation.coveredMemberCount === options.contract.expectedPeriodCount
          ));
        const supportDiagnosticBlockers = candidateResolutionBlockers(
          options.toolResults,
          options.contract,
          reconciliationRequired,
          true,
        );
        blockers = candidateProofClosureBlockers({
          blockers: supportDiagnosticBlockers,
          toolResults: options.toolResults,
          supportResultIds: uniqueSupportIds,
          supportArtifactDigests: supportDigests,
          matchingComputations,
          calls: indexedCalls.calls,
          duplicateCallIds: indexedCalls.duplicateIds,
          mandatoryCoverageResultIds: mandatoryAxisCoverageResultIds({
            blockers: supportDiagnosticBlockers,
            toolResults: options.toolResults,
            calls: indexedCalls.calls,
            duplicateCallIds: indexedCalls.duplicateIds,
            exactAxisCoverageComplete: exactSupportedCollectionUnion !== undefined
              || exactSupportedPeriodCoverageComplete,
            historicalSnapshotStrict: historicalSnapshotContract !== undefined,
            ...(mandatoryAxisExpectedMemberKeys !== undefined
              ? { expectedMemberKeys: mandatoryAxisExpectedMemberKeys }
              : {}),
          }),
        });
        const allSourceResults = options.toolResults.filter(sourceEvidenceResult);
        const allArtifactEvidence = allSourceResults.flatMap(typedArtifactEvidence);
        const allMatchingComputations = candidate === undefined
          ? []
          : options.toolResults.flatMap((result) => hostExecutedCommand(result)
            ? computationReceipts(result).map((computation) => hostComputationEvidence({
                result,
                computation,
                artifacts: allArtifactEvidence,
                resultIndexes,
                taskText: options.taskText,
              }))
            : []).filter(({ computation }) => computation.output.trim() === candidate.trim());
        hostComputationFingerprints = [...new Set(matchingComputations.flatMap(({ fingerprint }) => (
          fingerprint === undefined ? [] : [fingerprint]
        )))];
        hostComputationInputPaths = [...new Set(matchingComputations.flatMap(({ inputArtifacts }) => (
          inputArtifacts.map((artifact) => artifact.path)
        )))];
        // Requested URLs and page prose are routing/model content, not publisher ownership. Bind a
        // named source only to the settled effective host exposed by the runtime acquisition result.
        const sourceUnits = sourceResults.flatMap(sourceEvidenceUnits);
        const allSourceUnits = allSourceResults.flatMap(sourceEvidenceUnits);
        const sourceResultEvidenceText = (result: ToolResult): string => (
          sourceEvidenceUnits(result).map(settledSourceUnitEvidence).join("\n")
        );
        const sourceText = sourceUnits.map(settledSourceUnitEvidence).join("\n");
        const taskNamedSource = namedSourceLabel(options.taskText);
        const taskNamedSourceUnits = taskNamedSource === undefined
          ? []
          : sourceUnits.filter((unit) => sourceUnitHostMatchesLabel(taskNamedSource, unit));
        const hostSemanticEvidence = [
          sourceText,
          ...matchingComputations.map(({ result }) => executableCommandText(result)),
        ].join("\n");

        for (const entry of matchingComputations) {
          if (!entry.dataDependent) {
            reasons.push(`computation result ${entry.result.id} has no host-proven data-dependent input`);
          }
          if (entry.fingerprint === undefined) {
            reasons.push(`computation result ${entry.result.id} has no host-recorded executable identity`);
          }
          if (!entry.outputObserved) {
            reasons.push(`computation result ${entry.result.id} did not expose its candidate as executed output`);
          }
          if (!entry.inputsSettledBeforeExecution) {
            reasons.push(`computation result ${entry.result.id} did not run after its cited source acquisitions`);
          }
          if (!computationReadsExactlyClaimedArtifacts(entry)) {
            reasons.push(`computation result ${entry.result.id} did not read its claimed typed source artifacts`);
          }
        }
        if (
          (options.contract.completePeriodPanel || options.contract.collectionCardinality)
          && matchingComputations.length > 0
        ) {
          for (const token of hostSemanticTokens(options.taskText)) {
            if (!semanticTokenPresent(hostSemanticEvidence, token)) {
              reasons.push(`host execution evidence does not bind task semantic token '${token}'`);
            }
          }
        }
        if (
          taskNamedSource !== undefined
          && (options.contract.sourceRepresentation || options.contract.completePeriodPanel || options.contract.collectionCardinality)
          && taskNamedSourceUnits.length === 0
        ) reasons.push("cited evidence is not bound to the task-named source");

        if (support.output === undefined || candidate === undefined || support.output.trim() !== candidate.trim()) {
          reasons.push("support output does not exactly match the selected candidate");
        }
        if (support.kind === "deterministic-computation" && matchingComputations.length === 0) {
          reasons.push("deterministic support has no typed executed computation receipt for the candidate");
        }
        if ((support.kind === "opened-source" || support.kind === "source-owned-payload") && sourceResults.length === 0) {
          reasons.push("source support has no cited opened/source-owned result");
        }
        const sourceCandidateUnits = candidate === undefined
          ? []
          : sourceUnits.filter((unit) => sourceUnitOwnsCandidate(unit, candidate));
        const reconciliationSourceQuoteUnits = candidate !== undefined
          && support.quote !== undefined
          && options.hasSourceQuote(support.quote)
          && taskSemanticQuoteMatch(options.taskText, support.quote, candidate)
          ? sourceCandidateUnits.filter((unit) => (
              settledSourceUnitEvidence(unit).length > 0
              && evidenceContains(settledSourceUnitEvidence(unit), support.quote!)
              && (taskNamedSource === undefined || taskNamedSourceUnits.includes(unit))
            ))
          : [];
        const reconciliationSourceQuoteBound = reconciliationSourceQuoteUnits.length > 0;
        const allReconciliationSourceQuoteUnits = candidate !== undefined
          && support.quote !== undefined
          && options.hasSourceQuote(support.quote)
          && taskSemanticQuoteMatch(options.taskText, support.quote, candidate)
          ? allSourceUnits.filter((unit) => (
              sourceUnitOwnsCandidate(unit, candidate)
              && settledSourceUnitEvidence(unit).length > 0
              && evidenceContains(settledSourceUnitEvidence(unit), support.quote!)
              && (taskNamedSource === undefined || sourceUnitHostMatchesLabel(taskNamedSource, unit))
            ))
          : [];
        if (
          reconciliationRequired
          && (support.kind === "opened-source" || support.kind === "source-owned-payload")
          && !reconciliationSourceQuoteBound
        ) {
          reasons.push("candidate conflict is not bound to the selected value and task semantics in cited source-owned evidence");
        }
        if (support.kind === "deterministic-computation" && (support.operation === undefined || support.operation.trim().length === 0)) {
          reasons.push("deterministic support has no recorded operation");
        }

        const cleanComputationIds = new Set(
          allMatchingComputations.filter(cleanHostComputation).map(({ result }) => result.id),
        );
        const compatibleReplacementsByBlocker = new Map<CandidateResolutionBlocker, readonly ToolResult[]>();
        for (const blocker of blockers) {
          compatibleReplacementsByBlocker.set(blocker, options.toolResults.filter((replacementResult) => {
            const replacement = indexedResults.get(replacementResult.id);
            if (
              replacement === undefined
              || replacement.index <= blocker.index
              || !semanticallySuccessfulResult(replacementResult)
            ) return false;
            const replacementName = unwrappedResult(replacementResult).name;
            const cleanRecomputation = replacementName === blocker.toolName
              && cleanComputationIds.has(replacementResult.id);
            if (blocker.kind === "compute") {
              return cleanRecomputation && compatibleComputeRetry({
                blockerResultId: blocker.resultId,
                replacementResult,
                calls: indexedCalls.calls,
              });
            }
            if (blocker.kind === "coverage") {
              return completeCoverageResult(replacementResult)
                && exactAcquisitionRetry({
                  blockerResultId: blocker.resultId,
                  replacementResult,
                  calls: indexedCalls.calls,
                })
                && (
                  historicalSnapshotContract === undefined
                  || (
                    historicalSnapshotExpectedMemberKeys !== undefined
                    && historicalSnapshotCollectionEvidence({
                      results: [replacementResult],
                      resultIndexes,
                      expectedMemberKeys: historicalSnapshotExpectedMemberKeys,
                      taskText: options.taskText,
                    }) !== undefined
                  )
                );
            }
            if (blocker.kind === "source") {
              return sourceEvidenceResult(replacementResult)
                && exactAcquisitionRetry({
                  blockerResultId: blocker.resultId,
                  replacementResult,
                  calls: indexedCalls.calls,
                })
                && (
                  !options.contract.sourceRepresentation
                  || (
                    taskNamedSource !== undefined
                    && sourceHostMatchesLabel(taskNamedSource, replacementResult)
                    && allReconciliationSourceQuoteUnits.some((unit) => unit.result === replacementResult)
                  )
                )
                && (
                  !reconciliationRequired
                  || (
                    allReconciliationSourceQuoteUnits.some((unit) => unit.result === replacementResult)
                    && support.quote !== undefined
                  )
                );
            }
            return (cleanRecomputation || (
              replacementName === blocker.toolName
              && successfulContractResult(replacementResult)
            )) && exactToolRetry({
              blockerResultId: blocker.resultId,
              replacementResult,
              calls: indexedCalls.calls,
            });
          }));
        }
        const replacementClaimCount = new Map<string, number>();
        for (const replacements of compatibleReplacementsByBlocker.values()) {
          for (const replacement of replacements) {
            replacementClaimCount.set(
              replacement.id,
              (replacementClaimCount.get(replacement.id) ?? 0) + 1,
            );
          }
        }

        const derivedSupersessions: CandidateSupersession[] = [];
        for (const blocker of blockers) {
          const compatibleReplacements = compatibleReplacementsByBlocker.get(blocker) ?? [];
          if (compatibleReplacements.length === 1) {
            const replacementResultId = compatibleReplacements[0]!.id;
            if ((replacementClaimCount.get(replacementResultId) ?? 0) > 1) {
              reasons.push(`blocking ${blocker.kind} result ${blocker.resultId} has ambiguous host-derived compatible later replacements`);
            } else if (uniqueSupportIds.includes(replacementResultId)) {
              derivedSupersessions.push({
                blockerResultId: blocker.resultId,
                replacementResultId,
              });
            } else {
              reasons.push(`host-derived replacement ${replacementResultId} for blocking result ${blocker.resultId} is not cited by support`);
            }
          } else if (compatibleReplacements.length === 0) {
            reasons.push(`blocking ${blocker.kind} result ${blocker.resultId} has no unique host-derived compatible later replacement`);
          } else {
            reasons.push(`blocking ${blocker.kind} result ${blocker.resultId} has ambiguous host-derived compatible later replacements`);
          }
        }
        hostSupersessions = derivedSupersessions;

        if (options.contract.sourceRepresentation) {
          const namedSource = taskNamedSource;
          const namedSourceUnits = taskNamedSourceUnits;
          if (namedSource === undefined) reasons.push("named-source representation has no host-derived source label");
          if (namedSourceUnits.length === 0) {
            reasons.push("named-source representation requires evidence from the task-named source");
          }
          if (support.sourceBasis?.trim().length === 0 || support.sourceBasis === undefined) {
            reasons.push("named-source representation has no recorded source basis");
          } else if (namedSource !== undefined && !namedSourceMatchesEvidence(namedSource, support.sourceBasis)) {
            reasons.push("recorded source basis does not identify the task-named source");
          }
          const quoteBoundToNamedSource = support.quote !== undefined && namedSourceUnits.some((unit) => {
            const evidence = settledSourceUnitEvidence(unit);
            return evidenceContains(evidence, support.quote!)
              && (
                candidate === undefined
                || (
                  exactEvidenceValue(support.quote!, candidate)
                  && taskSemanticQuoteMatch(options.taskText, support.quote!, candidate)
                )
              );
          });
          if (support.quote === undefined || !options.hasSourceQuote(support.quote) || !quoteBoundToNamedSource) {
            reasons.push("named-source support quote is absent from opened evidence");
          }
          if (
            candidate !== undefined
            && !namedSourceUnits.some((unit) => sourceUnitOwnsCandidate(unit, candidate))
          ) {
            reasons.push("named-source candidate is absent from the cited opened evidence");
          }
        }

        if (options.contract.completePeriodPanel) {
          if (matchingComputations.length === 0) reasons.push("period panel requires a typed executed computation receipt");
          if (sourceResults.length === 0) reasons.push("period panel requires cited source-owned evidence");
          if (support.artifactDigests.length === 0) reasons.push("period panel has no source artifact digest");
          const explicitCurrent = /\b(?:current|currently|latest|most recent|as of today|now)\b/iu.test(options.taskText);
          const historicalResolution = support.vintageResolution === "contemporaneous"
            || support.vintageResolution === "comparison-no-change"
            || support.vintageResolution === "comparison-reconciled";
          if (support.sourceVintage?.trim().length === 0 || support.sourceVintage === undefined) {
            reasons.push("period panel has no source vintage");
          }
          if (!explicitCurrent && !historicalResolution) reasons.push("historical mutable panel has no contemporaneous or comparison resolution");
          if (
            (support.vintageResolution === "comparison-no-change" || support.vintageResolution === "comparison-reconciled")
            && (support.comparisonVintage?.trim().length === 0 || support.comparisonVintage === undefined)
          ) reasons.push("vintage comparison has no comparison vintage");
          const comparisonResolution = support.vintageResolution === "comparison-no-change"
            || support.vintageResolution === "comparison-reconciled";
          if (comparisonResolution && new Set(supportDigests).size < 2) {
            reasons.push("vintage comparison requires two distinct source artifacts");
          }
          if (support.sourceVintage !== undefined && !evidenceContains(sourceText, support.sourceVintage)) {
            reasons.push("source vintage is not bound to cited source evidence");
          }
          if (support.comparisonVintage !== undefined && !evidenceContains(sourceText, support.comparisonVintage)) {
            reasons.push("comparison vintage is not bound to cited source evidence");
          }
          if (
            support.comparisonVintage !== undefined
            && normalizedBindingText(support.comparisonVintage) === normalizedBindingText(support.sourceVintage ?? "")
          ) reasons.push("vintage comparison must use distinct releases");
          if (
            comparisonResolution
            && support.sourceVintage !== undefined
            && support.comparisonVintage !== undefined
          ) {
            const sourceVintageResults = sourceResults.filter((result) => (
              evidenceContains(sourceResultEvidenceText(result), support.sourceVintage!)
              && !evidenceContains(sourceResultEvidenceText(result), support.comparisonVintage!)
              && typedArtifactEvidence(result).length > 0
            ));
            const comparisonVintageResults = sourceResults.filter((result) => (
              evidenceContains(sourceResultEvidenceText(result), support.comparisonVintage!)
              && !evidenceContains(sourceResultEvidenceText(result), support.sourceVintage!)
              && typedArtifactEvidence(result).length > 0
            ));
            const distinctReleasePair = sourceVintageResults.some((left) => comparisonVintageResults.some((right) => (
              left.id !== right.id
              && typedArtifactEvidence(left).every((leftArtifact) => (
                typedArtifactEvidence(right).every((rightArtifact) => rightArtifact.digest !== leftArtifact.digest)
              ))
              && (() => {
                const pairDigests = new Set([
                  ...typedArtifactDigests(left),
                  ...typedArtifactDigests(right),
                ]);
                return pairDigests.size === new Set(supportDigests).size
                  && [...pairDigests].every((digest) => supportDigests.includes(digest));
              })()
            )));
            if (!distinctReleasePair) reasons.push("vintage labels are not bound to two distinct release artifacts");
          }
          const periodEnd = historicalPeriodEnd(options.taskText);
          const sourceYear = firstYear(support.sourceVintage);
          const comparisonYear = firstYear(support.comparisonVintage);
          if (
            !explicitCurrent
            && support.vintageResolution === "contemporaneous"
            && periodEnd !== undefined
            && (sourceYear === undefined || sourceYear > periodEnd + 2)
          ) reasons.push("claimed contemporaneous vintage is later than the requested historical panel");
          if (
            comparisonResolution
            && periodEnd !== undefined
            && (comparisonYear === undefined || comparisonYear > periodEnd + 2)
          ) reasons.push("comparison vintage is later than the requested historical panel");
          const expectedPeriodCount = options.contract.expectedPeriodCount;
          if (
            support.requestedMemberCount === undefined
            || support.coveredMemberCount !== support.requestedMemberCount
            || support.requestedMemberCount <= 0
          ) reasons.push("period panel does not prove complete requested coverage");
          if (expectedPeriodCount !== undefined && support.requestedMemberCount !== expectedPeriodCount) {
            reasons.push("period panel coverage differs from the runtime-derived period width");
          }
          if (support.predicate?.trim().length === 0 || support.predicate === undefined) {
            reasons.push("period panel has no semantic predicate");
          }
          const panelComputations = matchingComputations.filter(({ computation }) => (
            support.predicate !== undefined
            && normalizedBindingText(computation.predicate ?? "") === normalizedBindingText(support.predicate)
            && computation.requestedMemberCount === support.requestedMemberCount
            && computation.coveredMemberCount === support.coveredMemberCount
          ));
          if (panelComputations.length === 0) reasons.push("period panel fields are not bound to an executed computation receipt");
          const supportDigestSet = new Set(supportDigests);
          if (panelComputations.some(({ inputArtifacts }) => {
            const observed = new Set(inputArtifacts.map((artifact) => artifact.digest));
            return supportDigests.some((digest) => !observed.has(digest))
              || [...observed].some((digest) => !supportDigestSet.has(digest));
          })) reasons.push("period panel computation is not host-bound to the cited source artifacts");
        }

        if (options.contract.collectionCardinality) {
          if (matchingComputations.length === 0) reasons.push("collection count requires typed executed computation support");
          if (support.artifactDigests.length === 0) reasons.push("collection count has no source artifact digest");
          if (support.predicate?.trim().length === 0 || support.predicate === undefined) reasons.push("collection count has no semantic predicate");
          // Acquisition cardinality is an answer-contract fact, not something one model-selected
          // batch may define for itself. The host unions only complete bounded runtime batches and
          // authenticates every member from its settled effective identity and direct CAS receipt.
          const expectedArity = options.contract.expectedCollectionArity;
          if (expectedArity === undefined) reasons.push("collection count has no runtime-derived axis cardinality");
          const expectedMemberKeys = expectedArity === undefined
            ? undefined
            : hostCollectionMemberKeys(options.taskText, expectedArity);
          const collectionUnion = historicalSnapshotContract !== undefined
            || expectedArity === undefined
            || expectedMemberKeys === undefined
            ? undefined
            : exactCollectionUnion({
              results: referenced,
              calls: indexedCalls.calls,
              callIndexes: indexedCalls.indexes,
              resultIndexes,
              expectedArity,
              expectedMemberKeys,
            });
          if (collectionUnion !== undefined) hostCollectionManifest = collectionUnion.manifest;
          if (
            historicalSnapshotContract === undefined
            && expectedArity !== undefined
            && collectionUnion === undefined
          ) {
            reasons.push("collection count lacks an exact runtime-authenticated acquisition union of the requested axis");
          }
          if (
            support.requestedMemberCount === undefined
            || support.coveredMemberCount !== support.requestedMemberCount
            || support.requestedMemberCount <= 0
          ) reasons.push("collection count does not prove complete requested coverage");
          if (expectedArity !== undefined && support.requestedMemberCount !== expectedArity) {
            reasons.push("collection receipt cardinality differs from the runtime-derived axis");
          }
          const items = candidate === undefined ? undefined : candidateItems(candidate);
          if (options.contract.collectionOutputMode === undefined) {
            reasons.push("collection output mode is not unambiguously task-grounded");
          }
          if (items !== undefined) {
            if (options.contract.collectionOutputMode === "per-member") {
              if (!items.valid || items.count !== expectedArity) {
                reasons.push("terminal per-member collection cardinality differs from the receipt");
              }
            } else if (
              options.contract.collectionOutputMode === "aggregate"
              && !aggregateCandidate(candidate!)
            ) {
              reasons.push("terminal aggregate collection answer must be one scalar value");
            }
          }
          const collectionComputations = matchingComputations.filter(({ computation }) => (
            support.predicate !== undefined
            && normalizedBindingText(computation.predicate ?? "") === normalizedBindingText(support.predicate)
            && computation.requestedMemberCount === expectedArity
            && computation.coveredMemberCount === expectedArity
            && expectedArity !== undefined
            && candidate !== undefined
            && collectionComputationOutputMatches({
              computation,
              candidate,
              ...(options.contract.collectionOutputMode !== undefined
                ? { mode: options.contract.collectionOutputMode }
                : {}),
              expectedArity,
            })
          ));
          if (matchingComputations.length > 0 && collectionComputations.length === 0) {
            reasons.push("collection computation receipts lack a host-checkable per-member output fold");
          }
          const computationResultIds = new Set(collectionComputations.map(({ result }) => result.id));
          const computationFingerprints = new Set(collectionComputations.flatMap(({ fingerprint }) => (
            fingerprint === undefined ? [] : [fingerprint]
          )));
          if (
            support.independentCrossCheck !== true
            || computationResultIds.size < 2
            || computationFingerprints.size < 2
          ) {
            reasons.push("collection count lacks two host-distinct successful computation receipts");
          }
          if ((support.matchedExamples?.length ?? 0) + (support.excludedExamples?.length ?? 0) === 0) {
            reasons.push("collection count has no matched or excluded semantic examples");
          }
          const executedExamples = new Set(collectionComputations.flatMap(({ computation }) => (
            [...computation.matchedExamples, ...computation.excludedExamples].map(normalizedBindingText)
          )));
          const claimedExamples = [...(support.matchedExamples ?? []), ...(support.excludedExamples ?? [])];
          if (claimedExamples.some((example) => !executedExamples.has(normalizedBindingText(example)))) {
            reasons.push("collection semantic examples are not bound to executed computation receipts");
          }
          const supportDigestSet = new Set(supportDigests);
          const collectionArtifacts = hostHistoricalSnapshotEvidence?.artifacts
            ?? collectionUnion?.artifacts
            ?? [];
          const unionDigestSet = new Set(collectionArtifacts.map((artifact) => artifact.digest));
          const coverageArtifactsBound = unionDigestSet.size > 0
            && unionDigestSet.size === supportDigestSet.size
            && [...unionDigestSet].every((digest) => supportDigestSet.has(digest));
          if (!coverageArtifactsBound) {
            reasons.push(historicalSnapshotContract === undefined
              ? "collection computation artifacts do not exactly match the acquired union manifest"
              : "historical snapshot computation artifacts do not exactly match the selected host manifest");
          }
          const unionArtifactKeys = new Set(collectionArtifacts.map((artifact) => (
            `${artifact.digest}:${artifact.path}`
          )));
          if (collectionComputations.some(({ inputArtifacts }) => {
            const observed = new Set(inputArtifacts.map((artifact) => `${artifact.digest}:${artifact.path}`));
            return observed.size !== unionArtifactKeys.size
              || [...observed].some((artifact) => !unionArtifactKeys.has(artifact));
          })) reasons.push(historicalSnapshotContract === undefined
            ? "collection computation is not host-bound to the exact union artifact set"
            : "historical snapshot computation is not host-bound to the exact selected artifact set");
          const lastCollectionAcquisitionResultIndex = hostHistoricalSnapshotEvidence?.lastAcquisitionResultIndex
            ?? collectionUnion?.lastAcquisitionResultIndex;
          if (
            lastCollectionAcquisitionResultIndex !== undefined
            && collectionComputations.some(({ result }) => (
              (resultIndexes.get(result.id) ?? Number.NEGATIVE_INFINITY)
                <= lastCollectionAcquisitionResultIndex
            ))
          ) reasons.push(historicalSnapshotContract === undefined
            ? "collection computation did not run after every acquisition in the union manifest"
            : "historical snapshot computation did not run after the selected manifest settled");
        }

        if (options.contract.statisticalDefinition !== undefined) {
          const expectedDefinition = options.contract.statisticalDefinition;
          if (support.statisticalDefinition !== expectedDefinition) {
            reasons.push("statistical support does not preserve the requested definition");
          }
          if (matchingComputations.length === 0) {
            reasons.push("statistical answer has no typed executed computation receipt");
          } else if (!matchingComputations.some(({ computation }) => (
            computation.statisticalDefinition === expectedDefinition
          ))) {
            reasons.push("statistical computation uses a different definition than the request");
          }
        }

        if (options.contract.coherentRatioGranularity) {
          if (matchingComputations.length === 0) reasons.push("ratio answer has no typed executed computation receipt");
          const ratioPredicate = support.predicate;
          const ratioComputations = ratioPredicate === undefined
            ? []
            : matchingComputations.filter(({ computation }) => (
              normalizedBindingText(computation.predicate ?? "") === normalizedBindingText(ratioPredicate)
            ));
          if (ratioPredicate?.trim().length === 0 || ratioPredicate === undefined) {
            reasons.push("ratio answer has no same-record granularity basis");
          } else if (ratioComputations.length === 0) {
            reasons.push("ratio granularity basis is not bound to an executed computation receipt");
          }
          for (const computation of ratioComputations) {
            if (!computation.dataDependentDivision) {
              reasons.push(`ratio computation ${computation.result.id} has no host-observed data-dependent division`);
            }
            if (candidate?.trim().endsWith("%") === true && !computation.percentageScaling) {
              reasons.push(`percentage ratio computation ${computation.result.id} has no host-observed scaling by 100`);
            }
          }
          const sourceBackedRatio = options.contract.sourceRepresentation
            || sourceResults.length > 0
            || supportDigests.length > 0
            || options.toolResults.some((result) => ACQUISITION_TOOL_RE.test(unwrappedResult(result).name));
          if (sourceBackedRatio && ratioComputations.length > 0) {
            const expectedDigests = new Set(supportDigests);
            const hasExactBoundInputs = expectedDigests.size > 0 && ratioComputations.some(({ inputArtifacts }) => {
              const observedDigests = new Set(inputArtifacts.map((artifact) => artifact.digest));
              return observedDigests.size > 0
                && observedDigests.size === expectedDigests.size
                && [...observedDigests].every((digest) => expectedDigests.has(digest));
            });
            if (!hasExactBoundInputs) {
              reasons.push("source-backed ratio computation lacks nonzero exact host-bound artifact inputs");
            }
          }
        }
      }
      if (options.reconciliation?.required === true && receipt.support === undefined) {
        reasons.push("candidate conflict has no linked resolution support");
      }
    }
  }
  const accepted = receipt !== undefined && reasons.length === 0;
  const validatedReceipt = accepted && receipt?.support !== undefined
    ? {
        ...receipt,
        support: {
          ...receipt.support,
          // A model may describe intended retries, but only this host-derived one-to-one mapping is
          // durable authority. Overwriting also prevents legacy/model mappings from surviving.
          supersessions: hostSupersessions,
          computationFingerprints: hostComputationFingerprints,
          computationInputPaths: hostComputationInputPaths,
          ...(hostCollectionManifest !== undefined
            ? { collectionManifest: hostCollectionManifest }
            : {}),
          ...(hostHistoricalSnapshotManifest !== undefined
            ? { historicalSnapshotManifest: hostHistoricalSnapshotManifest }
            : {}),
        },
      } satisfies HostValidatedCandidateResolutionReceipt
    : receipt;
  return {
    accepted,
    answerText: parsed.answerText,
    receipt: accepted
      ? validatedReceipt!
      : unresolvedReceipt(options.contract, reasons.join("; ") || "candidate resolution failed closed"),
    reasons,
    blockers,
  };
}

export function candidateResolutionInstruction(options: {
  readonly contract: AnswerContractTaskShape;
  readonly taskText?: string;
  readonly reconciliation?: SocietyCandidateReconciliationReceipt;
  readonly blockers?: readonly CandidateResolutionBlocker[];
  readonly validationReasons?: readonly string[];
  readonly evidenceCatalog?: string;
  readonly mandatoryAxisCoverage?: CandidateResolutionMandatoryAxisCoverage;
  readonly includeFinalEnvelope?: boolean;
}): string {
  const contract = candidateContract(options.contract);
  const reconciliation = options.reconciliation === undefined
    ? "none"
    : JSON.stringify(options.reconciliation);
  const blockers = JSON.stringify((options.blockers ?? []).map(({ resultId, toolName, kind }) => ({ resultId, toolName, kind })));
  const namedSource = namedSourceLabel(options.taskText ?? "");
  const semanticTokens = hostSemanticTokens(options.taskText ?? "");
  const expectedMemberKeys = options.contract.expectedCollectionArity === undefined
    ? undefined
    : hostCollectionMemberKeys(options.taskText ?? "", options.contract.expectedCollectionArity);
  const historicalSnapshot = options.contract.collectionCardinality
    ? parseHistoricalSnapshotBoundary(options.taskText ?? "")
    : undefined;
  const requiresMultipleBatches = (options.contract.expectedCollectionArity ?? 0)
    > WEB_FETCH_BATCH_MAX_REQUESTS;
  return [
    "[candidate resolution receipt boundary] The runtime will validate the final candidate against settled tool identities; this supplies no answer and is not an oracle.",
    `Runtime-derived contract: ${JSON.stringify(contract)}.`,
    `Runtime-derived named source: ${namedSource ?? "none"}. Runtime-derived semantic tokens: ${JSON.stringify(semanticTokens)}.`,
    ...(expectedMemberKeys !== undefined
      ? [`Runtime-derived ordered collection member keys: ${JSON.stringify(expectedMemberKeys)}.`]
      : []),
    ...(options.mandatoryAxisCoverage !== undefined ? [
      `Host-derived mandatory-axis coverage: ${JSON.stringify(options.mandatoryAxisCoverage)}. Only authenticated, complete, ordered web_fetch_many batches contribute to this positive state. When missing is non-empty, acquire those keys in at least minAdditionalBatches bounded, non-overlapping batches before computation; that lower bound does not by itself guarantee exact closure. When exact is false but missing is empty, closureStatus is non-authoritative-proof: another acquisition is not a claimed remedy, so return unresolved unless a host-owned evidence lifecycle removes the ambiguity. Standalone fetches, partial batches, overlapping effective identities, ambiguous member evidence, and model-authored claims cannot close coverage.`,
    ] : []),
    ...(historicalSnapshot !== undefined ? [
      `Runtime-derived historical snapshot boundary: ${JSON.stringify(historicalSnapshot)}. For every runtime-derived member, use the greatest source-owned timestamp at or before the inclusive UTC boundary; that timestamp may precede the named period. Records after the boundary are ineligible. Direct and authenticated slot-wrapped acquisitions of the same canonical source payload are one observation, while different payloads at the same latest timestamp remain ambiguous. Once the host evidence catalog has exact member coverage, do not reacquire duplicate revisions; run the final computation only over the selected content-addressed manifest artifacts after all cited acquisitions settle.`,
    ] : []),
    ...(requiresMultipleBatches ? [
      `The explicit collection exceeds the runtime batch bound of ${WEB_FETCH_BATCH_MAX_REQUESTS}: acquire it in multiple ordered, non-overlapping web_fetch_many calls, cite every batch, and compute only after all batches settle. The host will derive one exact union manifest from settled effective member identities and direct content-addressed artifacts; a model-authored manifest or planned request label has no authority.`,
    ] : []),
    `Society candidate reconciliation: ${reconciliation}.`,
    `Settled failure diagnostics (not terminal blockers unless the host binds them to the selected exact proof closure or a mandatory task-axis coverage gap): ${blockers}.`,
    ...(options.evidenceCatalog !== undefined ? [`Runtime evidence catalog: ${options.evidenceCatalog}.`] : []),
    ...(options.validationReasons?.length ? [`Prior validation failures: ${options.validationReasons.join("; ")}.`] : []),
    `For every deterministic tool result used as support, run an inline executable that actually reads every cited typed artifact path, embeds/applies the runtime semantic tokens, prints the exact candidate on its own stdout line, and then prints one single-line ${CANDIDATE_COMPUTATION_RECEIPT_MARKER} {"protocol":"${CANDIDATE_COMPUTATION_RECEIPT_PROTOCOL}","status":"supported","output":"exact terminal candidate","operation":"executed operation","predicate":"exact semantic or same-record predicate","statisticalDefinition":"runtime-derived requested statistical definition when present","requestedMemberCount":0,"coveredMemberCount":0,"inputArtifactDigests":["typed saved source artifact digests actually read"],"memberOutputs":["one executed output per acquired member, in host order"],"matchedExamples":[],"excludedExamples":[]} receipt. For aggregate collection counts, memberOutputs must be numeric and the host must be able to fold them to the scalar candidate; for per-member mode they must exactly equal the terminal vector. The host requires exitCode 0, timedOut false, the runtime-recorded command line, actual artifact paths as arguments to recognized read calls, executed candidate stdout, and host-derived program hashes; receipt claims alone are not evidence.`,
    ...(options.includeFinalEnvelope === false ? [
      "You are an evidence-producing member, not the terminal owner: emit computation receipts in executed stdout, but do not append the final candidate-resolution envelope.",
    ] : [
      "Return one complete answer, then append exactly one final single-line runtime block:",
      `${SOCIETY_CANDIDATE_RESOLUTION_MARKER} {"protocol":"${SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL}","status":"supported|unresolved","selectedCandidate":"exact terminal candidate","normalizedSelectedCandidate":"normalized candidate","contract":${JSON.stringify(contract)},"support":{"kind":"opened-source|source-owned-payload|deterministic-computation","resultIds":["successful settled result ids"],"artifactDigests":["digests from typed saved:true complete:true source artifact receipts"],"quote":"exact opened-source quote when required","operation":"deterministic operation","output":"exact candidate","sourceBasis":"named display/payload basis","sourceVintage":"release or timestamp","comparisonVintage":"archive/comparison release","vintageResolution":"contemporaneous|comparison-no-change|comparison-reconciled|current-explicit","predicate":"exact collection or same-record predicate","statisticalDefinition":"runtime-derived requested statistical definition when present","requestedMemberCount":0,"coveredMemberCount":0,"matchedExamples":[],"excludedExamples":[],"independentCrossCheck":true},"reason":"why unresolved"}`,
      `Use only actual settled result ids and digests from typed successful artifact receipts. A supported receipt must copy the terminal FINAL ANSWER value exactly. Conflict resolution by source requires that exact value in the cited source-owned payload; routing URLs and artifact metadata are not answer evidence. Opened-source support requires a verbatim quote from the same result that the host binds to the task-named source. Acquire every cited content-addressed source artifact before running the computation that consumes it. Historical comparisons require two distinct release artifacts and an executed comparison that reads both. Collection tasks require one exact runtime-authenticated acquisition union over the runtime-derived axis; each web_fetch_many batch is bounded to ${WEB_FETCH_BATCH_MAX_REQUESTS}, batches may not overlap by settled effective identity, and computations must run after the final batch. A parsed latest-at-or-before snapshot contract instead requires the host-selected historical snapshot manifest and computations over exactly its selected artifacts; never require a selected timestamp to fall inside the named period when it is the latest eligible predecessor. Aggregate mode returns one scalar, while per-member mode returns the ordered vector, and an omitted mode is ambiguous and cannot support a concrete candidate. The host derives every durable collection or snapshot manifest; never claim or invent one in the model envelope. Independent checks must use two host-distinct executable program hashes over the same cited artifacts. Unrelated failure diagnostics grant no evidence, do not veto a complete proof, and need not be retried or cited. Do not author supersession mappings: for a failure in the selected exact proof closure or a mandatory task-axis gap, cite the successful exact retry, and the host will append a mapping only when exactly one later compatible result has the same runtime-recorded operation identity. Exact host-owned snapshot coverage does not clear a causally related partially failed acquisition: only one later complete exact retry can supersede that coverage blocker. A generic, earlier, failed, ambiguous, non-exact, or source-incompatible result does not clear any remaining blocker. If any required link is absent, return the unresolved form with status unresolved and omit support. The runtime strips this block before presentation.`,
    ]),
  ].join("\n");
}

export function candidateResolutionVisibleReceipt(): string {
  return "Candidate-resolution audit: binding the terminal value to durable source/computation receipts before delivery.";
}

export function candidateResolutionMatchesPresentedAnswer(
  receipt: SocietyCandidateResolutionReceipt,
  presentedText: string,
): boolean {
  const candidate = terminalCandidate(presentedText);
  if (receipt.status === "unresolved") return unresolvedCandidate(candidate);
  return candidate !== undefined
    && receipt.selectedCandidate !== undefined
    && receipt.selectedCandidate.trim() === candidate.trim();
}

export function candidateResolutionUnresolvedAnswer(candidateText: string): string {
  return HAS_FINAL_ANSWER_RE.test(candidateText)
    ? "FINAL ANSWER: unresolved"
    : "The requested answer remains unresolved because the completed evidence did not satisfy the final receipt boundary.";
}
