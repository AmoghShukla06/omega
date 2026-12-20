export const SOCIETY_CANDIDATE_RECONCILIATION_PROTOCOL =
  "omega-society-candidate-reconciliation/v1" as const;

export const SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL =
  "omega-society-candidate-resolution/v1" as const;

export interface SocietyWorkerCandidate {
  readonly unitId: string;
  readonly answer: string;
  readonly normalized: string;
  readonly concrete: boolean;
}

export interface SocietyCandidateReconciliationReceipt {
  readonly protocol: typeof SOCIETY_CANDIDATE_RECONCILIATION_PROTOCOL;
  readonly workerCandidates: readonly SocietyWorkerCandidate[];
  readonly concreteCandidates: readonly string[];
  readonly conflictingConcreteCandidates: boolean;
  readonly synthesizedCandidate?: string;
  readonly synthesizedDiffersFromWorkers: boolean;
  readonly required: boolean;
}

export interface SocietyCandidateResolutionReceipt {
  readonly protocol: typeof SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL;
  readonly status: "supported" | "unresolved";
  readonly selectedCandidate?: string;
  readonly normalizedSelectedCandidate?: string;
  readonly contract: {
    readonly sourceRepresentation: boolean;
    readonly completePeriodPanel: boolean;
    readonly collectionCardinality: boolean;
    readonly collectionOutputMode?: "aggregate" | "per-member";
    readonly coherentRatioGranularity: boolean;
    readonly statisticalDefinition?: string;
    readonly expectedCollectionArity?: number;
    readonly expectedPeriodCount?: number;
  };
  readonly support?: {
    readonly kind: "opened-source" | "source-owned-payload" | "deterministic-computation";
    readonly resultIds: readonly string[];
    readonly artifactDigests: readonly string[];
    readonly supersessions?: readonly {
      readonly blockerResultId: string;
      readonly replacementResultId: string;
    }[];
    /** Legacy summary retained for old durable receipts; new validation uses explicit mappings. */
    readonly supersedesResultIds?: readonly string[];
    readonly quote?: string;
    readonly operation?: string;
    readonly output?: string;
    readonly sourceBasis?: string;
    readonly sourceVintage?: string;
    readonly comparisonVintage?: string;
    readonly predicate?: string;
    readonly statisticalDefinition?: string;
    readonly requestedMemberCount?: number;
    readonly coveredMemberCount?: number;
    readonly matchedExamples?: readonly string[];
    readonly excludedExamples?: readonly string[];
    readonly independentCrossCheck?: boolean;
    /** Runtime-derived fingerprints of the executed programs, never trusted from model output. */
    readonly computationFingerprints?: readonly string[];
    /** Runtime-derived input artifact paths proven visible to the cited executed programs. */
    readonly computationInputPaths?: readonly string[];
    readonly vintageResolution?:
      | "contemporaneous"
      | "comparison-no-change"
      | "comparison-reconciled"
      | "current-explicit";
  };
  readonly reason?: string;
}

const FINAL_ANSWER_RE = /(?:^|\n)\s*FINAL\s+ANSWER\s*:\s*([^\n]+)/giu;
const UNRESOLVED_RE = /^(?:unresolved|unknown|none|n\/a|cannot\s+(?:be\s+)?determined|insufficient\s+evidence)$/iu;

function terminalCandidate(text: string): string | undefined {
  let candidate: string | undefined;
  for (const match of String(text ?? "").matchAll(FINAL_ANSWER_RE)) {
    const value = String(match[1] ?? "").trim();
    if (value.length > 0) candidate = value;
  }
  return candidate;
}

export function normalizeSocietyCandidate(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s*,\s*/gu, ",")
    .replace(/\s+/gu, " ")
    .replace(/[.!?;:]+$/gu, "");
}

function concreteCandidate(normalized: string): boolean {
  return normalized.length > 0 && !UNRESOLVED_RE.test(normalized);
}

/**
 * Record disagreements before synthesis. This does not select an answer or inspect an oracle; it
 * merely prevents a joiner-created third value from erasing the worker evidence that preceded it.
 */
export function societyCandidateReconciliation(options: {
  readonly workers: readonly { readonly unitId: string; readonly output: string }[];
  readonly synthesized: string;
}): SocietyCandidateReconciliationReceipt {
  const workerCandidates = options.workers.flatMap((worker): SocietyWorkerCandidate[] => {
    const answer = terminalCandidate(worker.output);
    if (answer === undefined) return [];
    const normalized = normalizeSocietyCandidate(answer);
    return [{
      unitId: worker.unitId,
      answer,
      normalized,
      concrete: concreteCandidate(normalized),
    }];
  });
  const concreteCandidates = [...new Set(
    workerCandidates.filter((candidate) => candidate.concrete).map((candidate) => candidate.normalized),
  )];
  const synthesizedAnswer = terminalCandidate(options.synthesized);
  const synthesizedCandidate = synthesizedAnswer === undefined
    ? undefined
    : normalizeSocietyCandidate(synthesizedAnswer);
  const synthesizedDiffersFromWorkers = synthesizedCandidate !== undefined
    && concreteCandidate(synthesizedCandidate)
    && concreteCandidates.length > 0
    && !concreteCandidates.includes(synthesizedCandidate);
  const conflictingConcreteCandidates = concreteCandidates.length > 1;
  return {
    protocol: SOCIETY_CANDIDATE_RECONCILIATION_PROTOCOL,
    workerCandidates,
    concreteCandidates,
    conflictingConcreteCandidates,
    ...(synthesizedCandidate !== undefined ? { synthesizedCandidate } : {}),
    synthesizedDiffersFromWorkers,
    required: conflictingConcreteCandidates || synthesizedDiffersFromWorkers,
  };
}

export function societyCandidateReconciliationInstruction(
  receipt: SocietyCandidateReconciliationReceipt,
): string {
  if (!receipt.required) return "";
  return [
    "[candidate conflict boundary] Completed worker candidates disagree, or synthesis introduced a new concrete value.",
    `Concrete worker candidates (${receipt.concreteCandidates.length}): ${receipt.concreteCandidates.join(" | ") || "none"}.`,
    "Do not choose by majority and do not preserve a joiner-created value merely because it is polished.",
    "A concrete replacement must be linked to one successful deterministic computation over recorded inputs/artifacts or to an exact opened-source value that resolves the conflict. If neither receipt exists, return the task's unresolved form.",
  ].join("\n");
}

export function societyCandidateReconciliationVisibleReceipt(): string {
  return "Candidate-conflict audit: reconciling distinct worker values against computation and source receipts before delivery.";
}
