/**
 * Detect answer shapes where a locally coherent draft can still use the wrong semantic basis.
 *
 * This gate is deliberately task-shape-only. It does not inspect reference answers, recognize a
 * benchmark, or decide which candidate is correct. It opens one bounded model audit that must
 * reconcile the original wording with evidence already gathered during the turn.
 */

import { WEB_FETCH_BATCH_MAX_REQUESTS } from "@omega/core";

export type StatisticalDefinition =
  | "population-variance"
  | "sample-variance"
  | "population-standard-deviation"
  | "sample-standard-deviation"
  | "grouped-median"
  | "overall-median";

export interface AnswerContractTaskShape {
  readonly required: boolean;
  readonly sourceRepresentation: boolean;
  readonly completePeriodPanel: boolean;
  readonly coherentRatioGranularity: boolean;
  readonly collectionCardinality: boolean;
  /** A user-named statistical basis that the answer and executed computation must preserve. */
  readonly statisticalDefinition?: StatisticalDefinition;
  /** Whether a collection count returns one aggregate or one value per member; omitted if ambiguous. */
  readonly collectionOutputMode?: "aggregate" | "per-member";
  /** Host-derived input/acquisition width; it is terminal width only for per-member output. */
  readonly expectedCollectionArity?: number;
  /** Host-derived inclusive period width when the task names a year range. */
  readonly expectedPeriodCount?: number;
}

export type AnswerContractAuditGate = AnswerContractTaskShape;

const STATISTICAL_DEFINITION_PATTERNS: readonly {
  readonly definition: StatisticalDefinition;
  readonly pattern: RegExp;
}[] = [
  {
    definition: "population-standard-deviation",
    pattern: /\b(?:population|entire|full)\s+(?:standard\s+deviation|std\.?\s*dev(?:iation)?)\b|\b(?:standard\s+deviation|std\.?\s*dev(?:iation)?)\s+of\s+(?:the\s+)?population\b/iu,
  },
  {
    definition: "sample-standard-deviation",
    pattern: /\b(?:sample|unbiased)\s+(?:standard\s+deviation|std\.?\s*dev(?:iation)?)\b|\b(?:standard\s+deviation|std\.?\s*dev(?:iation)?)\s+(?:using|with)\s+n\s*[−-]\s*1\b/iu,
  },
  {
    definition: "population-variance",
    pattern: /\b(?:population|entire|full)\s+variance\b|\bvariance\s+of\s+(?:the\s+)?population\b|\bvariance\s+(?:using|with|divid(?:e|ed)\s+by)\s+n\b/iu,
  },
  {
    definition: "sample-variance",
    pattern: /\b(?:sample|unbiased)\s+variance\b|\bvariance\s+(?:using|with|divid(?:e|ed)\s+by)\s+n\s*[−-]\s*1\b/iu,
  },
  {
    definition: "grouped-median",
    pattern: /\b(?:group(?:ed|wise)\s+median|median\b[^.!?;]{0,100}\b(?:for|within|per)\s+(?:each|every|individual)\s+(?:group|category|cohort|bucket))\b/iu,
  },
  {
    definition: "overall-median",
    pattern: /\b(?:overall|pooled|combined|all|entire)\s+median\b|\bmedian\b[^.!?;]{0,100}\b(?:across|over)\s+(?:all\s+)?(?:groups?|categories?|values?|observations?)\b/iu,
  },
];

const STATISTICAL_DEFINITION_LABELS: Readonly<Record<StatisticalDefinition, string>> = {
  "population-variance": "population variance (divide the squared deviations by n)",
  "sample-variance": "sample variance (divide the squared deviations by n - 1)",
  "population-standard-deviation": "population standard deviation (the square root of population variance, using n)",
  "sample-standard-deviation": "sample standard deviation (the square root of sample variance, using n - 1)",
  "grouped-median": "the median computed separately within each group",
  "overall-median": "one overall median over the pooled values rather than one median per group",
};

export function statisticalDefinitionFromTask(taskText: string): StatisticalDefinition | undefined {
  const affirmativeTask = String(taskText ?? "").replace(
    /\b(?:not|rather\s+than|instead\s+of|do\s+not\s+use|don't\s+use)\s+(?:one\s+)?(?:population|sample|unbiased|overall|pooled|combined|group(?:ed|wise))?\s*(?:standard\s+deviation|std\.?\s*dev(?:iation)?|variance|median)\b/giu,
    "",
  );
  const matches = STATISTICAL_DEFINITION_PATTERNS
    .filter(({ pattern }) => pattern.test(affirmativeTask))
    .map(({ definition }) => definition);
  return matches.length === 1 ? matches[0] : undefined;
}

function statisticalDefinitionLabel(definition: StatisticalDefinition): string {
  return STATISTICAL_DEFINITION_LABELS[definition];
}

const SOURCE_BINDING_RE = /\baccording\s+to\b/iu;
const REPRESENTATION_QUALIFIER_RE =
  /\b(?:adjust(?:ed|ing|ment)?|unadjust(?:ed|ing)?|split|nominal|real|converted?|conversion|seasonally|inflation)\b/iu;
const PERIOD_AXIS_RE = /\b(?:for\s+(?:every|each)|every)\s+(?:year|month|week|day|quarter|period)\b/iu;
const PANEL_QUALIFICATION_RE =
  /\b(?:which|what)\s+(?:entities|items|records|regions|locations|organizations|countries|companies|people|names)\b|\b(?:qualif(?:y|ied|ies)|remain(?:ed|s)?|exceed(?:ed|s)?|(?:above|below|over|under)\s+(?:the\s+)?(?:threshold|limit|value))\b/iu;
const COLLECTION_COUNT_RE = /\b(?:how\s+many(?:\s+times)?|counts?|number\s+of)\b/iu;
const COLLECTION_AXIS_RE =
  /\b(?:(?:for\s+)?(?:each|every)\s+(?:year|month|week|day|quarter|period|item|record|page|file|row|entity)|(?:each|every)\s+of\s+(?:the\s+)?\d{1,4}\s+(?:items?|records?|pages?|files?|rows?|entities?))\b/iu;
const CONJUNCTIVE_PERIOD_PREDICATE_RE =
  /\b(?:qualif(?:y|ied|ies)|remain(?:ed|s)?|stay(?:ed|s)?|exceed(?:ed|s)?|above|below|over|under|at\s+(?:least|most)|greater\s+than|less\s+than)\b[^.!?;]{0,160}\bfor\s+every\s+(?:year|period)\b/iu;
const FRONTED_COLLECTION_OUTPUT_RE =
  /^(?:(?:for\s+)?(?:each|every)\s+(?:year|month|week|day|quarter|period|item|record|page|file|row|entity)|(?:for\s+)?(?:each|every)\s+of\s+(?:the\s+)?\d{1,4}\s+(?:items?|records?|pages?|files?|rows?|entities?))\b[^,:?]{0,100}[,:]\s*(?:how\s+many(?:\s+times)?|what\s+is\s+(?:the\s+)?(?:count|number)|count|report|provide|give|list|return|state|show)\b/iu;
const DIRECT_COLLECTION_OUTPUT_RE =
  /\b(?:how\s+many(?:\s+times)?|what\s+is\s+(?:the\s+)?(?:count|number)|count\b|(?:report|provide|give|list|return|state|show)(?:\s+me)?\b[^.!?;]{0,40}(?:how\s+many(?:\s+times)?|(?:the\s+)?(?:counts?|numbers?)))\b[^.!?;]{0,160}\b(?:for|per)\s+(?:(?:each|every)\s+(?:year|month|week|day|quarter|period|item|record|page|file|row|entity)|(?:each|every)\s+of\s+(?:the\s+)?\d{1,4}\s+(?:items?|records?|pages?|files?|rows?|entities?))\b/iu;
const EXPLICIT_AGGREGATE_COLLECTION_RE =
  /\b(?:aggregate|combined|grand\s+total|overall|altogether|total|across)\b|\b(?:how\s+many(?:\s+times)?|counts?|number\s+of)\b[^.!?;]{0,80}\ball\b/iu;
const ACQUISITION_NOUN_MODIFIER_RE =
  /\b(?:on|in|within|from|over)\s+[^.!?;]{0,120}?\b(?:pages?|items?|records?|files?|rows?|entities?|articles?|documents?|entries?|resources?|sources?|responses?|datasets?)\s+for\s+(?:each|every)\s+(?:year|month|week|day|quarter|period|item|record|page|file|row|entity)\b/iu;
const RESPECTIVE_COLLECTION_OUTPUT_RE = /\brespectively\b/iu;
const PERCENTAGE_RE = /\bpercent(?:age)?\b/iu;
const RATIO_GRANULARITY_RE =
  /\b(?:per[ -](?:item|unit|serving|container|row|record)|servings?|containers?|whole\s+(?:item|package|pint)|composition|ratio|standard)\b/iu;

const MONTH_DAYS: Readonly<Record<string, number>> = {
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

function leapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function expectedCollectionArity(task: string): number | undefined {
  if (/\b(?:for\s+)?(?:each|every)\s+year\b/iu.test(task)) {
    const periodCount = expectedPeriodCount(task);
    if (periodCount !== undefined) return periodCount;
  }
  const monthMatch = task.match(
    /\b(?:(?:for\s+)?(?:each|every))\s+day\s+(?:of|in)\s+(january|february|march|april|may|june|july|august|september|october|november|december)(?:\s+(\d{4}))?\b/iu,
  );
  if (monthMatch !== null) {
    const month = String(monthMatch[1] ?? "").toLowerCase();
    const days = MONTH_DAYS[month];
    if (days === undefined) return undefined;
    if (month !== "february") return days;
    const year = Number(monthMatch[2]);
    return Number.isInteger(year) && year > 0 ? (leapYear(year) ? 29 : 28) : undefined;
  }
  const explicitCount = task.match(
    /\b(?:(?:for\s+)?(?:each|every))\s+of\s+(?:the\s+)?(\d{1,4})\s+(?:items?|records?|pages?|files?|rows?|entities?)\b/iu,
  );
  const count = Number(explicitCount?.[1]);
  return Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

function taskClauses(task: string): readonly string[] {
  return task
    .split(/(?:[!?;]+|\.(?=\s|$)|,\s+(?=(?:and|but|while|whereas|then)\b)|\r?\n+)/giu)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
}

function collectionOutputMode(clause: string): "aggregate" | "per-member" | undefined {
  if (EXPLICIT_AGGREGATE_COLLECTION_RE.test(clause) || ACQUISITION_NOUN_MODIFIER_RE.test(clause)) {
    return "aggregate";
  }
  if (
    FRONTED_COLLECTION_OUTPUT_RE.test(clause)
    || DIRECT_COLLECTION_OUTPUT_RE.test(clause)
    || RESPECTIVE_COLLECTION_OUTPUT_RE.test(clause)
  ) {
    return "per-member";
  }
  return undefined;
}

function expectedPeriodCount(task: string): number | undefined {
  const range = task.match(
    /\b(?:period\s+|from\s+|between\s+)?(\d{4})\s*(?:-|–|—|to|through|and)\s*(\d{4})\b/iu,
  );
  if (range === null) return undefined;
  const first = Number(range[1]);
  const last = Number(range[2]);
  const count = last - first + 1;
  return Number.isSafeInteger(count) && count > 0 && count <= 1_000 ? count : undefined;
}

export function answerContractTaskShape(taskText: string): AnswerContractTaskShape {
  const task = String(taskText ?? "");
  const sourceRepresentation = SOURCE_BINDING_RE.test(task) && REPRESENTATION_QUALIFIER_RE.test(task);
  const completePeriodPanel = PERIOD_AXIS_RE.test(task) && PANEL_QUALIFICATION_RE.test(task);
  const coherentRatioGranularity = PERCENTAGE_RE.test(task) && RATIO_GRANULARITY_RE.test(task);
  const statisticalDefinition = statisticalDefinitionFromTask(task);
  const collectionClauses = taskClauses(task).filter((clause) => (
    COLLECTION_COUNT_RE.test(clause) && COLLECTION_AXIS_RE.test(clause)
    && !CONJUNCTIVE_PERIOD_PREDICATE_RE.test(clause)
  ));
  const collectionCardinality = collectionClauses.length > 0;
  const outputModes = [...new Set(collectionClauses.map(collectionOutputMode))];
  const outputMode = outputModes.length === 1 ? outputModes[0] : undefined;
  const collectionArities = [...new Set(collectionClauses.flatMap((clause) => {
    const arity = expectedCollectionArity(clause);
    return arity === undefined ? [] : [arity];
  }))];
  const collectionArity = collectionArities.length === 1 ? collectionArities[0] : undefined;
  const periodCount = completePeriodPanel ? expectedPeriodCount(task) : undefined;
  return {
    required: sourceRepresentation
      || completePeriodPanel
      || coherentRatioGranularity
      || collectionCardinality
      || statisticalDefinition !== undefined,
    sourceRepresentation,
    completePeriodPanel,
    coherentRatioGranularity,
    collectionCardinality,
    ...(statisticalDefinition !== undefined ? { statisticalDefinition } : {}),
    ...(outputMode !== undefined ? { collectionOutputMode: outputMode } : {}),
    ...(collectionArity !== undefined ? { expectedCollectionArity: collectionArity } : {}),
    ...(periodCount !== undefined ? { expectedPeriodCount: periodCount } : {}),
  };
}

export function answerContractAuditGate(
  taskText: string,
  candidateAnswer: string,
): AnswerContractAuditGate {
  if (String(candidateAnswer ?? "").trim().length === 0) {
    return {
      required: false,
      sourceRepresentation: false,
      completePeriodPanel: false,
      coherentRatioGranularity: false,
      collectionCardinality: false,
    };
  }
  return answerContractTaskShape(taskText);
}

function answerContractChecks(shape: AnswerContractTaskShape, phase: "before" | "audit"): readonly string[] {
  const checks: string[] = [];
  const multiBatchCollection = (shape.expectedCollectionArity ?? 0) > WEB_FETCH_BATCH_MAX_REQUESTS
    ? ` The explicit axis exceeds the runtime batch bound of ${WEB_FETCH_BATCH_MAX_REQUESTS}; use multiple ordered, non-overlapping bounded acquisitions and retain every settled batch for one exact host-derived union manifest before computing.`
    : "";
  if (shape.statisticalDefinition !== undefined) {
    const definition = statisticalDefinitionLabel(shape.statisticalDefinition);
    checks.push(phase === "before"
      ? `Statistical definition: the request names ${definition}. State that exact definition in the answer and computation receipt. Do not substitute a nearby definition: population variance uses n, sample variance uses n - 1, and a median over groups must say whether it is computed per group or over pooled values. If the requested and computed definitions differ, recompute or return the unresolved form.`
      : `Statistical-definition audit: compare the answer's stated definition and the executed computation with the requested ${definition}. A mismatch such as population variance versus sample variance, or per-group median versus pooled median, is a semantic failure even when the numeric answer has the expected shape; repair and recompute, show a visible warning, or return the unresolved form. Preserve the requested definition in the final answer.`);
  }
  if (shape.sourceRepresentation) {
    checks.push(phase === "before"
      ? "Named-source representation: make the first retrieval wave open the exact named source through a rendered browser/UI path; use search only to locate that page. If the value is absent from extracted text, inspect the rendered display or a source-owned embedded/network payload saved with the page. Record the exact displayed value, its basis, and the relevant timestamp. A negative operation such as 'without adjusting' or 'without converting' means leave the named display unchanged unless the request explicitly asks you to construct a transformed series; do not manually apply or undo splits, conversions, or other transformations. A third-party or raw series may corroborate but must not silently substitute for the requested display. Do not propose a candidate without that named-source receipt."
      : "The requested named source and its displayed representation are part of the answer contract. Require a captured value from its rendered display or source-owned payload together with the display basis and relevant timestamp. Distinguish that representation from a third-party or raw series. Treat a negative operation such as 'without adjusting' or 'without converting' as an instruction not to apply an extra manual transformation to the named display unless the request explicitly asks for a constructed transformed series. If the named display point is absent, do not invent or preserve a candidate from substituted evidence.");
  }
  if (shape.completePeriodPanel) {
    checks.push(phase === "before"
      ? `Every-period predicate: acquire a source-owned machine-readable endpoint or export before broad search. Pass a base URL plus structured query parameters to a typed fetch tool when available; encode each value once and never encode query separators into a neighboring value. Validate status and content type, effective request parameters, record schema, entity identities, and the complete requested period axis${shape.expectedPeriodCount !== undefined ? ` of ${shape.expectedPeriodCount} host-derived members` : ""} before analysis. Record the source release, last-updated timestamp, or dataset vintage. For a closed historical interval from a mutable source, check whether later revisions or backfills change inclusion; when the request is not explicitly current/latest, reconcile a revision-sensitive result against a contemporaneous archived or source release instead of silently treating newly backfilled cells as timeless. Treat error documents, invalid-parameter bodies, partial pages, failed commands, missing cells, and unresolved vintage conflicts as no evidence. Run one deterministic batch/pivot, exclude aggregate/non-entity rows, require one non-null strict-comparator success in every cell, and print requested period count, qualifying count, vintage, plus each qualifier's minimum/maximum or first failure before selecting names. Do not propose a list without that receipt.`
      : `For an entity that must qualify in every requested period, require a validated source-owned structured response and deterministic matrix receipt: successful status/content type and effective parameter round trip, expected schema and complete period axis${shape.expectedPeriodCount !== undefined ? ` of exactly ${shape.expectedPeriodCount} host-derived members` : ""}, one non-null strict-comparator success in every period, and no aggregate/non-entity rows. The receipt must show requested period count, qualifying count, source release/last-updated/vintage, plus minimum/maximum or first failing period before names. For a closed historical interval from a mutable source, reconcile a result that is sensitive to later revisions/backfills against a contemporaneous archived or source release when the request is not explicitly current/latest. An error payload, partial page, failed computation, unresolved vintage conflict, or absent receipt cannot support preserving the draft list.`);
  }
  if (shape.coherentRatioGranularity) {
    checks.push(phase === "before"
      ? "Ratio/composition: take numerator and denominator from the same record and granularity. Compute composition_percent = 100 * numerator / denominator; for comparison with a percentage standard compute signed_gap = composition_percent - standard_percent. 'Percent above/below' alone does not authorize dividing that gap by the standard; round only at the end."
      : "For a ratio or percentage composition, keep numerator and denominator on the same record and granularity. If a same-record per-unit pair is available, do not combine a rounded group/container total with a per-unit-derived denominator. For comparison with a percentage standard, compute the signed percentage-point gap unless relative change is explicit, and round only at the end.");
  }
  if (shape.collectionCardinality) {
    if (shape.collectionOutputMode === "per-member") {
      checks.push(phase === "before"
        ? `Per-member collection count: preserve the complete requested acquisition axis, order, and cardinality${shape.expectedCollectionArity !== undefined ? `; the host derives exactly ${shape.expectedCollectionArity} input members and therefore ${shape.expectedCollectionArity} terminal values` : ""}; do not collapse it to one aggregate.${multiBatchCollection} Source-link every requested member and define the exact counting predicate, boundary/vintage rule, and inclusion/exclusion semantics before computing. Keep a deterministic receipt with requested and covered member counts, the predicate, per-member counts, and representative matched and excluded cases. A failed coverage, predicate, parser, or independent cross-check remains blocking until a later successful independent receipt explicitly supersedes it; cardinality alone never certifies the values.`
        : `For an explicit per-member collection count, require the complete requested acquisition axis in its requested order${shape.expectedCollectionArity !== undefined ? ` with exactly ${shape.expectedCollectionArity} input members and ${shape.expectedCollectionArity} terminal values` : ""}, one source-linked result per member, and a deterministic receipt that records requested and covered counts, the exact semantic predicate and boundary/vintage rule, per-member counts, and representative matched and excluded cases.${multiBatchCollection} Do not treat a correctly sized vector as verified when a coverage, predicate, parser, or independent cross-check failed; require a later successful independent receipt that explicitly supersedes each blocking failure, otherwise return the unresolved form.`);
    } else if (shape.collectionOutputMode === "aggregate") {
      checks.push(phase === "before"
        ? `Aggregate collection count: preserve and source-link the complete requested acquisition axis${shape.expectedCollectionArity !== undefined ? ` of exactly ${shape.expectedCollectionArity} host-derived input members` : ""}, but return one scalar total across that axis rather than a per-member vector.${multiBatchCollection} Define the exact counting predicate, boundary/vintage rule, and inclusion/exclusion semantics before computing. Keep a deterministic receipt with requested and covered member counts, per-member intermediate counts, the aggregate operation and scalar output, plus representative matched and excluded cases. A failed coverage, predicate, parser, or independent cross-check remains blocking until a later successful independent receipt explicitly supersedes it.`
        : `For an aggregate collection count, require the complete source-linked acquisition axis${shape.expectedCollectionArity !== undefined ? ` of exactly ${shape.expectedCollectionArity} host-derived input members` : ""} and a deterministic receipt containing requested and covered counts, the exact semantic predicate and boundary/vintage rule, per-member intermediate counts, aggregate operation, scalar total, and representative matched and excluded cases.${multiBatchCollection} The terminal output is one aggregate scalar, not one value per acquired member. Require a later successful independent receipt to explicitly supersede each blocking coverage, predicate, parser, or cross-check failure, otherwise return the unresolved form.`);
    } else {
      checks.push(phase === "before"
        ? `Ambiguous collection output: the task names a count over a collection axis but does not unambiguously say whether the terminal answer is one aggregate scalar or one value per member${shape.expectedCollectionArity !== undefined ? ` across ${shape.expectedCollectionArity} host-derived input members` : ""}. Preserve and source-link the complete axis, but do not guess or silently choose an output mode.${multiBatchCollection} Resolve the requested shape from the task or user before computing; if it remains ambiguous, fail closed with the unresolved form.`
        : `The collection output mode remains ambiguous between one aggregate scalar and one value per member${shape.expectedCollectionArity !== undefined ? ` across ${shape.expectedCollectionArity} host-derived input members` : ""}. Do not preserve a candidate by assuming either shape.${multiBatchCollection} Require an unambiguous task-grounded output mode; otherwise return the unresolved form.`);
    }
  }
  return checks;
}

export function answerContractTaskGuidance(shape: AnswerContractTaskShape): string {
  if (!shape.required) return "";
  return [
    "[answer contract before execution] Plan retrieval, verification, and computation against the original wording before proposing an answer.",
    ...answerContractChecks(shape, "before"),
    "Keep a compact evidence/computation receipt that the finalizer and isolated workers can inspect. A failed retrieval or computation and an absent required receipt are unresolved work, never support for a prior draft. This contract is not an oracle and supplies no answer.",
  ].join("\n");
}

export function answerContractAuditInstruction(gate: AnswerContractAuditGate): string {
  if (!gate.required) return "";
  return [
    "[answer contract audit] Reconsider the current candidate against the original wording and completed evidence.",
    "This audit is not an oracle and does not certify any candidate or computation.",
    ...answerContractChecks(gate, "audit"),
    "Use only genuinely unresolved evidence work if tools remain available. If this is a tools-off continuation, use the completed evidence and receipts already provided. A failed retrieval or computation and an absent required receipt are unresolved work, never support for inventing or preserving a prior draft.",
    "Return one complete replacement answer only in the exact requested format, preserving terminal markers, ordering, units, signs, and rounding rules.",
  ].join("\n");
}

export function answerContractAuditReceipt(): string {
  return "Answer-contract audit: checking source representation, statistical definitions, complete-period qualification, and coherent ratio granularity before accepting the candidate.";
}
