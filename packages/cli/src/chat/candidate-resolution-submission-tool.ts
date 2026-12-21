import { withBuiltInToolIdentity, type JsonObject, type ToolDefinition } from "@omega/core";
import {
  normalizeSocietyCandidate,
  SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
  type SocietyCandidateResolutionReceipt,
} from "../society/candidate-reconciliation.js";
import { SOCIETY_CANDIDATE_RESOLUTION_MARKER } from "./candidate-resolution.js";

export const CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME =
  "submit_candidate_resolution" as const;

export const UNRESOLVED_CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME =
  "submit_unresolved_candidate_resolution" as const;

export const CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES = Object.freeze([
  CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME,
  UNRESOLVED_CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME,
] as const);

export const CANDIDATE_RESOLUTION_UNRESOLVED_REASON_CODES = Object.freeze([
  "evidence_incomplete",
  "evidence_conflicting",
  "candidate_unsupported",
] as const);

export type CandidateResolutionUnresolvedReasonCode =
  (typeof CANDIDATE_RESOLUTION_UNRESOLVED_REASON_CODES)[number];

export type CandidateResolutionGenerationToken = string | number;
export type CandidateResolutionRuntimeContract =
  SocietyCandidateResolutionReceipt["contract"];

export interface AcceptedCandidateResolutionSubmission {
  readonly generationToken: CandidateResolutionGenerationToken;
  readonly receipt: SocietyCandidateResolutionReceipt;
}

/**
 * Turn-local storage owned by the controller mounting the submission tool. The tool writes this
 * slot once and never clears or replaces it; a new turn should receive a new sink.
 */
export interface CandidateResolutionSubmissionSink {
  accepted?: AcceptedCandidateResolutionSubmission;
}

export interface CreateCandidateResolutionSubmissionToolOptions {
  readonly generationToken: CandidateResolutionGenerationToken;
  readonly runtimeContract: CandidateResolutionRuntimeContract;
  readonly sink: CandidateResolutionSubmissionSink;
  /** Extra lifecycle fence for a tool retained after its owning turn was superseded. */
  readonly isCurrent?: () => boolean;
}

export interface CandidateResolutionSubmissionTools {
  readonly candidate: ToolDefinition;
  readonly unresolved: ToolDefinition;
}

export type CandidateResolutionSubmissionCode =
  | "accepted"
  | "duplicate"
  | "malformed"
  | "stale_generation";

interface UnknownRecord {
  readonly [key: string]: unknown;
}

const HOST_RECEIPT_KEYS = new Set([
  "protocol",
  "status",
  "selectedCandidate",
  "normalizedSelectedCandidate",
  "contract",
  "support",
  "reason",
]);

const CANDIDATE_SUBMISSION_KEYS = new Set([
  "generationToken",
  "selectedCandidate",
  "support",
]);

const UNRESOLVED_SUBMISSION_KEYS = new Set(["generationToken", "reasonCode"]);

const CONTRACT_KEYS = new Set([
  "sourceRepresentation",
  "completePeriodPanel",
  "collectionCardinality",
  "collectionOutputMode",
  "coherentRatioGranularity",
  "statisticalDefinition",
  "expectedCollectionArity",
  "expectedPeriodCount",
]);

const SUPPORT_KEYS = new Set([
  "kind",
  "resultIds",
  "artifactDigests",
  "quote",
  "operation",
  "output",
  "sourceBasis",
  "sourceVintage",
  "comparisonVintage",
  "predicate",
  "statisticalDefinition",
  "requestedMemberCount",
  "coveredMemberCount",
  "matchedExamples",
  "excludedExamples",
  "independentCrossCheck",
  "vintageResolution",
]);

function exactRecord(value: unknown, allowedKeys: ReadonlySet<string>): UnknownRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const input = value as UnknownRecord;
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) return undefined;
  return input;
}

function hasOwn(input: UnknownRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(input, key);
}

function parseStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return undefined;
  }
  return value.map((entry) => String(entry));
}

function parseOptionalString(
  input: UnknownRecord,
  key: string,
): string | undefined | false {
  if (!hasOwn(input, key)) return undefined;
  return typeof input[key] === "string" ? input[key] : false;
}

function parseOptionalInteger(
  input: UnknownRecord,
  key: string,
  minimum: number,
): number | undefined | false {
  if (!hasOwn(input, key)) return undefined;
  const value = input[key];
  return typeof value === "number"
    && Number.isFinite(value)
    && Number.isInteger(value)
    && value >= minimum
    ? value
    : false;
}

function parseOptionalStringArray(
  input: UnknownRecord,
  key: string,
): readonly string[] | undefined | false {
  if (!hasOwn(input, key)) return undefined;
  return parseStringArray(input[key]) ?? false;
}

function parseContract(value: unknown): CandidateResolutionRuntimeContract | undefined {
  const input = exactRecord(value, CONTRACT_KEYS);
  if (
    input === undefined
    || typeof input["sourceRepresentation"] !== "boolean"
    || typeof input["completePeriodPanel"] !== "boolean"
    || typeof input["collectionCardinality"] !== "boolean"
    || typeof input["coherentRatioGranularity"] !== "boolean"
  ) return undefined;

  const collectionOutputMode = hasOwn(input, "collectionOutputMode")
    ? input["collectionOutputMode"]
    : undefined;
  if (
    (hasOwn(input, "collectionOutputMode") && collectionOutputMode === undefined)
    || (collectionOutputMode !== undefined
      && collectionOutputMode !== "aggregate"
      && collectionOutputMode !== "per-member")
  ) return undefined;

  const expectedCollectionArity = parseOptionalInteger(
    input,
    "expectedCollectionArity",
    1,
  );
  const expectedPeriodCount = parseOptionalInteger(input, "expectedPeriodCount", 1);
  if (expectedCollectionArity === false || expectedPeriodCount === false) return undefined;
  const statisticalDefinition = parseOptionalString(input, "statisticalDefinition");
  if (statisticalDefinition === false) return undefined;

  return {
    sourceRepresentation: input["sourceRepresentation"],
    completePeriodPanel: input["completePeriodPanel"],
    collectionCardinality: input["collectionCardinality"],
    ...(collectionOutputMode !== undefined ? { collectionOutputMode } : {}),
    coherentRatioGranularity: input["coherentRatioGranularity"],
    ...(statisticalDefinition !== undefined ? { statisticalDefinition } : {}),
    ...(expectedCollectionArity !== undefined ? { expectedCollectionArity } : {}),
    ...(expectedPeriodCount !== undefined ? { expectedPeriodCount } : {}),
  };
}

function parseSupport(
  value: unknown,
): SocietyCandidateResolutionReceipt["support"] | undefined {
  const input = exactRecord(value, SUPPORT_KEYS);
  if (input === undefined) return undefined;
  const kind = input["kind"];
  const resultIds = parseStringArray(input["resultIds"]);
  const artifactDigests = parseStringArray(input["artifactDigests"]);
  if (
    (kind !== "opened-source"
      && kind !== "source-owned-payload"
      && kind !== "deterministic-computation")
    || resultIds === undefined
    || artifactDigests === undefined
  ) return undefined;

  const matchedExamples = parseOptionalStringArray(input, "matchedExamples");
  const excludedExamples = parseOptionalStringArray(input, "excludedExamples");
  if (
    matchedExamples === false
    || excludedExamples === false
  ) return undefined;

  const quote = parseOptionalString(input, "quote");
  const operation = parseOptionalString(input, "operation");
  const output = parseOptionalString(input, "output");
  const sourceBasis = parseOptionalString(input, "sourceBasis");
  const sourceVintage = parseOptionalString(input, "sourceVintage");
  const comparisonVintage = parseOptionalString(input, "comparisonVintage");
  const predicate = parseOptionalString(input, "predicate");
  const statisticalDefinition = parseOptionalString(input, "statisticalDefinition");
  if (
    statisticalDefinition === false
    || quote === false
    || operation === false
    || output === false
    || sourceBasis === false
    || sourceVintage === false
    || comparisonVintage === false
    || predicate === false
  ) return undefined;

  const requestedMemberCount = parseOptionalInteger(input, "requestedMemberCount", 0);
  const coveredMemberCount = parseOptionalInteger(input, "coveredMemberCount", 0);
  if (requestedMemberCount === false || coveredMemberCount === false) return undefined;

  const independentCrossCheck = hasOwn(input, "independentCrossCheck")
    ? input["independentCrossCheck"]
    : undefined;
  if (
    (hasOwn(input, "independentCrossCheck") && independentCrossCheck === undefined)
    || (independentCrossCheck !== undefined && typeof independentCrossCheck !== "boolean")
  ) {
    return undefined;
  }

  const vintageResolution = hasOwn(input, "vintageResolution")
    ? input["vintageResolution"]
    : undefined;
  if (
    (hasOwn(input, "vintageResolution") && vintageResolution === undefined)
    || (vintageResolution !== undefined
      && vintageResolution !== "contemporaneous"
      && vintageResolution !== "comparison-no-change"
      && vintageResolution !== "comparison-reconciled"
      && vintageResolution !== "current-explicit")
  ) return undefined;

  return {
    kind,
    resultIds,
    artifactDigests,
    ...(quote !== undefined ? { quote } : {}),
    ...(operation !== undefined ? { operation } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(sourceBasis !== undefined ? { sourceBasis } : {}),
    ...(sourceVintage !== undefined ? { sourceVintage } : {}),
    ...(comparisonVintage !== undefined ? { comparisonVintage } : {}),
    ...(predicate !== undefined ? { predicate } : {}),
    ...(statisticalDefinition !== undefined ? { statisticalDefinition } : {}),
    ...(requestedMemberCount !== undefined ? { requestedMemberCount } : {}),
    ...(coveredMemberCount !== undefined ? { coveredMemberCount } : {}),
    ...(matchedExamples !== undefined ? { matchedExamples } : {}),
    ...(excludedExamples !== undefined ? { excludedExamples } : {}),
    ...(independentCrossCheck !== undefined ? { independentCrossCheck } : {}),
    ...(vintageResolution !== undefined ? { vintageResolution } : {}),
  };
}

function parseHostReceipt(value: unknown): SocietyCandidateResolutionReceipt | undefined {
  const input = exactRecord(value, HOST_RECEIPT_KEYS);
  if (
    input === undefined
    || input["protocol"] !== SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL
    || (input["status"] !== "supported" && input["status"] !== "unresolved")
  ) return undefined;

  const contract = parseContract(input["contract"]);
  if (contract === undefined) return undefined;

  const selectedCandidate = parseOptionalString(input, "selectedCandidate");
  const normalizedSelectedCandidate = parseOptionalString(input, "normalizedSelectedCandidate");
  const reason = parseOptionalString(input, "reason");
  if (
    selectedCandidate === false
    || normalizedSelectedCandidate === false
    || reason === false
  ) return undefined;

  const support = hasOwn(input, "support") ? parseSupport(input["support"]) : undefined;
  if (hasOwn(input, "support") && support === undefined) return undefined;

  return {
    protocol: SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
    status: input["status"],
    ...(selectedCandidate !== undefined ? { selectedCandidate } : {}),
    ...(normalizedSelectedCandidate !== undefined ? { normalizedSelectedCandidate } : {}),
    contract,
    ...(support !== undefined ? { support } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

function supportedReceipt(
  selectedCandidate: string,
  support: NonNullable<SocietyCandidateResolutionReceipt["support"]>,
  runtimeContract: CandidateResolutionRuntimeContract,
): SocietyCandidateResolutionReceipt {
  return {
    protocol: SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
    status: "supported",
    selectedCandidate,
    normalizedSelectedCandidate: normalizeSocietyCandidate(selectedCandidate),
    contract: { ...runtimeContract },
    support,
  };
}

const UNRESOLVED_REASON_BY_CODE: Readonly<
  Record<CandidateResolutionUnresolvedReasonCode, string>
> = Object.freeze({
  evidence_incomplete: "settled evidence is incomplete",
  evidence_conflicting: "settled evidence is conflicting",
  candidate_unsupported: "the terminal candidate is not supported by settled evidence",
});

function unresolvedReasonCode(
  value: unknown,
): CandidateResolutionUnresolvedReasonCode | undefined {
  return typeof value === "string"
    && (CANDIDATE_RESOLUTION_UNRESOLVED_REASON_CODES as readonly string[]).includes(value)
    ? value as CandidateResolutionUnresolvedReasonCode
    : undefined;
}

function unresolvedReceipt(
  reasonCode: CandidateResolutionUnresolvedReasonCode,
  runtimeContract: CandidateResolutionRuntimeContract,
): SocietyCandidateResolutionReceipt {
  return {
    protocol: SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
    status: "unresolved",
    contract: { ...runtimeContract },
    reason: UNRESOLVED_REASON_BY_CODE[reasonCode],
  };
}

function validGenerationToken(value: unknown): value is CandidateResolutionGenerationToken {
  return (typeof value === "string" && value.length > 0)
    || (typeof value === "number"
      && Number.isSafeInteger(value)
      && value >= 0);
}

function stringArraySchema(): JsonObject {
  return { type: "array", items: { type: "string" } };
}

function candidateResolutionSupportSchema(): JsonObject {
  return {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: ["opened-source", "source-owned-payload", "deterministic-computation"],
      },
      resultIds: stringArraySchema(),
      artifactDigests: stringArraySchema(),
      quote: { type: "string" },
      operation: { type: "string" },
      output: { type: "string" },
      sourceBasis: { type: "string" },
      sourceVintage: { type: "string" },
      comparisonVintage: { type: "string" },
      predicate: { type: "string" },
      statisticalDefinition: { type: "string" },
      requestedMemberCount: { type: "integer", minimum: 0 },
      coveredMemberCount: { type: "integer", minimum: 0 },
      matchedExamples: stringArraySchema(),
      excludedExamples: stringArraySchema(),
      independentCrossCheck: { type: "boolean" },
      vintageResolution: {
        type: "string",
        enum: [
          "contemporaneous",
          "comparison-no-change",
          "comparison-reconciled",
          "current-explicit",
        ],
      },
    },
    required: ["kind", "resultIds", "artifactDigests"],
    additionalProperties: false,
  };
}

function generationTokenSchema(
  generationToken: CandidateResolutionGenerationToken,
): JsonObject {
  // Do not embed the opaque capability as a schema `const`: generic schema validators include the
  // expected value in mismatch errors, which can surface through tool cards, activity, or failure
  // memory. The model receives the token in the private boundary instruction, and execute-time
  // submissionState remains the authoritative exact-generation fence.
  return typeof generationToken === "string"
    ? { type: "string", minLength: 1 }
    : { type: "integer", minimum: 0 };
}

function candidateResolutionSubmissionInputSchema(
  generationToken: CandidateResolutionGenerationToken,
): JsonObject {
  return {
    type: "object",
    properties: {
      generationToken: generationTokenSchema(generationToken),
      selectedCandidate: { type: "string", minLength: 1 },
      support: candidateResolutionSupportSchema(),
    },
    required: ["generationToken", "selectedCandidate", "support"],
    additionalProperties: false,
  };
}

function unresolvedCandidateResolutionSubmissionInputSchema(
  generationToken: CandidateResolutionGenerationToken,
): JsonObject {
  return {
    type: "object",
    properties: {
      generationToken: generationTokenSchema(generationToken),
      reasonCode: {
        type: "string",
        enum: [...CANDIDATE_RESOLUTION_UNRESOLVED_REASON_CODES],
      },
    },
    required: ["generationToken", "reasonCode"],
    additionalProperties: false,
  };
}

function acknowledgement(
  code: CandidateResolutionSubmissionCode,
): JsonObject {
  const accepted = code === "accepted";
  const messages: Record<CandidateResolutionSubmissionCode, string> = {
    accepted:
      "Candidate-resolution payload recorded for host validation; this acknowledgement does not approve the candidate.",
    duplicate:
      "Candidate-resolution payload rejected because this turn already has a submission.",
    malformed:
      "Candidate-resolution payload rejected because it does not match the strict submission shape.",
    stale_generation:
      "Candidate-resolution payload rejected because it does not belong to the active turn generation.",
  };
  return {
    ok: accepted,
    accepted,
    authoritative: false,
    code,
    message: messages[code],
  };
}

function submissionAnnotations(title: string): NonNullable<ToolDefinition["annotations"]> {
  return {
    title,
    readOnly: true,
    destructive: false,
    idempotent: false,
    openWorld: false,
    risk: "low",
    approval: {
      mode: "never",
      reason: "Stores one typed proposal in turn-local memory without external I/O.",
    },
    provenance: {
      kind: "local",
      source: "@omega/cli/chat/candidate-resolution-submission-tool",
    },
    metadata: { internal: true, authoritative: false },
  };
}

/**
 * Create two model-callable, process-local submission boundaries with disjoint machine schemas.
 * The tools share one accepted fence and one sink, so the first structurally valid submission wins
 * across both branches. Protocol, status, normalization, reason text, and answer contract remain
 * host-owned; evidence semantics remain the responsibility of the existing host validator.
 */
export function createCandidateResolutionSubmissionTools(
  options: CreateCandidateResolutionSubmissionToolOptions,
): CandidateResolutionSubmissionTools {
  if (!validGenerationToken(options.generationToken)) {
    throw new TypeError("Candidate-resolution generation token must be a non-empty string or non-negative safe integer.");
  }
  const runtimeContract = parseContract(options.runtimeContract);
  if (runtimeContract === undefined) {
    throw new TypeError("Candidate-resolution runtime contract is malformed.");
  }

  let accepted = options.sink.accepted !== undefined;
  const accept = (receipt: SocietyCandidateResolutionReceipt): JsonObject => {
    const submission: AcceptedCandidateResolutionSubmission = {
      generationToken: options.generationToken,
      receipt,
    };
    options.sink.accepted = submission;
    accepted = true;
    return acknowledgement("accepted");
  };
  const submissionState = (
    generationToken: CandidateResolutionGenerationToken,
  ): "current" | "duplicate" | "stale_generation" => {
    if (
      generationToken !== options.generationToken
      || options.isCurrent?.() === false
    ) return "stale_generation";
    return accepted || options.sink.accepted !== undefined ? "duplicate" : "current";
  };

  const candidate: ToolDefinition = {
    name: CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME,
    description:
      "Submit one concrete terminal candidate with settled support for this exact turn. This internal, read-only "
      + "boundary records a proposal only; its acknowledgement is not evidence, verification, or answer approval.",
    inputSchema: candidateResolutionSubmissionInputSchema(options.generationToken),
    annotations: withBuiltInToolIdentity(CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME, submissionAnnotations("Submit candidate resolution")),
    execute(rawInput): JsonObject {
      const input = exactRecord(rawInput, CANDIDATE_SUBMISSION_KEYS);
      const support = input === undefined ? undefined : parseSupport(input["support"]);
      if (
        input === undefined
        || !hasOwn(input, "generationToken")
        || !hasOwn(input, "selectedCandidate")
        || !hasOwn(input, "support")
        || !validGenerationToken(input["generationToken"])
        || typeof input["selectedCandidate"] !== "string"
        || input["selectedCandidate"].length === 0
        || support === undefined
      ) return acknowledgement("malformed");

      const state = submissionState(input["generationToken"]);
      if (state !== "current") return acknowledgement(state);
      return accept(supportedReceipt(input["selectedCandidate"], support, runtimeContract));
    },
  };

  const unresolved: ToolDefinition = {
    name: UNRESOLVED_CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME,
    description:
      "Submit one fixed unresolved-evidence reason code for this exact turn when no concrete candidate is fully supported. "
      + "The host derives the receipt and reason text; the acknowledgement is not evidence or answer approval.",
    inputSchema: unresolvedCandidateResolutionSubmissionInputSchema(options.generationToken),
    annotations: withBuiltInToolIdentity(UNRESOLVED_CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME, submissionAnnotations("Submit unresolved candidate resolution")),
    execute(rawInput): JsonObject {
      const input = exactRecord(rawInput, UNRESOLVED_SUBMISSION_KEYS);
      const reasonCode = input === undefined
        ? undefined
        : unresolvedReasonCode(input["reasonCode"]);
      if (
        input === undefined
        || !hasOwn(input, "generationToken")
        || !hasOwn(input, "reasonCode")
        || !validGenerationToken(input["generationToken"])
        || reasonCode === undefined
      ) return acknowledgement("malformed");

      const state = submissionState(input["generationToken"]);
      if (state !== "current") return acknowledgement(state);
      return accept(unresolvedReceipt(reasonCode, runtimeContract));
    },
  };

  return Object.freeze({ candidate, unresolved });
}

/** Serialize only a structurally valid receipt into the existing host-validation marker format. */
export function serializeCandidateResolutionMarker(
  receipt: SocietyCandidateResolutionReceipt,
): string {
  const parsed = parseHostReceipt(receipt);
  if (parsed === undefined) {
    throw new TypeError("Cannot serialize a malformed candidate-resolution receipt.");
  }
  return `${SOCIETY_CANDIDATE_RESOLUTION_MARKER} ${JSON.stringify(parsed)}`;
}

/**
 * Build the host-only validation buffer. The returned marker-bearing string must not be streamed or
 * rendered; callers should display the validator's marker-free answer projection instead.
 */
export function appendHiddenCandidateResolutionMarker(
  answerText: string,
  receipt: SocietyCandidateResolutionReceipt,
): string {
  const answer = String(answerText ?? "").trimEnd();
  const marker = serializeCandidateResolutionMarker(receipt);
  return answer.length > 0 ? `${answer}\n${marker}` : marker;
}
