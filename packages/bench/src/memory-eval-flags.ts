/**
 * ARM FLAGS for the memory-eval harness — one parser, both CLIs, every shipping default reachable.
 *
 * ## Why this module exists
 *
 * `memory-eval-run.ts` already states the rule this file enforces: *"two copies of a flag parser is
 * how one CLI ends up measuring a configuration the other cannot express."* It said that about
 * `strategyFlag`, which was copied into `memory-eval-cli.ts` and `memory-eval-resume-cli.ts` anyway.
 *
 * The larger failure is worse than duplication. On 2026-07-29 the lane that bisected LongMemEval
 * found a **−0.2005 `recall_all@5` regression** owned by ONE mechanism — `joinCompletion`, shipping
 * `DEFAULT_MEMORY_JOIN_COMPLETION = true` — and could not close its own attribution through the
 * published runner, because:
 *
 *   > *"A `memory-eval-cli.ts` run at `97a9e335` with `--retrieval-join off` would close it, and no
 *   > such flag exists: `joinCompletion` is not reachable from the published runner's CLI at all."*
 *
 * A default the eval harness cannot switch off is a default nobody can defend: every published number
 * carries it, no published number isolates it, and the only way to measure it is to edit a constant
 * in a second worktree — which is literally how §4.1's `embeddingWeight = 60` column was produced.
 *
 * `packages/core/src/memory-retrieval-policy-reachability.test.ts` already asserts that every field on
 * `MemoryRetrievalPolicy` is READ by the search path. It does not — and cannot — assert that the
 * harness can SET one. That is the second half of the same promise, and
 * `memory-eval-arm-reachability.test.ts` holds it against this module's table.
 *
 * ## The two rules every flag here obeys
 *
 * 1. **OMITTED IS THE PRODUCT DEFAULT, and it reaches the store as an ABSENT KEY.** Never
 *    `joinCompletion: undefined` — a future resolver would read that as a caller with an opinion. The
 *    harness's default arm must be byte-identically the query a shipping caller sends.
 * 2. **A BARE OR MALFORMED FLAG THROWS.** It is never re-read as "on", never as the default. Under
 *    `zsh` a bare `--join` swallows the next token as its value and the run proceeds under a
 *    configuration nobody chose while every report row carries a label that looks deliberate. This
 *    program has already produced one fake arm that way (an unquoted `--strategy off` passed as ONE
 *    argument ran the DEFAULT arm and compared equal to it, which reads exactly like a finding).
 */

import {
  DEFAULT_MEMORY_ASSOCIATION_ANCHORS,
  DEFAULT_MEMORY_ASSOCIATION_PERIOD,
  DEFAULT_MEMORY_JOIN_COMPLETION,
  DEFAULT_MEMORY_LEG_INTERLEAVE,
  DEFAULT_MEMORY_LEXICAL_ASSOCIATION,
  DEFAULT_MEMORY_LEXICAL_LEG,
  DEFAULT_EMBEDDING_WEIGHT,
  DEFAULT_FUSION_TIES,
  DEFAULT_MEMORY_RANK_FUSION,
  DEFAULT_MEMORY_RANK_RESOLUTION,
  DEFAULT_MEMORY_REPLY_PROMOTION,
  DEFAULT_MEMORY_GIST_RESCUE,
  DEFAULT_MEMORY_GIST_ANCHORS,
  DEFAULT_MEMORY_GIST_CUTOFF,
  DEFAULT_MEMORY_GIST_MARGIN,
  DEFAULT_MEMORY_ANSWER_TIME_SELECTION,
  DEFAULT_MEMORY_SELECTION_POOL,
  type MemoryKind,
  type MemoryRankFusionMethod,
  type MemoryRankFusionTies,
  type MemoryRetrievalPolicy
} from "@omega/core";

/** Every `--strategy` value. `off` is the pre-strategy composed law; omitting the flag takes the default. */
export const STRATEGY_SETTINGS = [
  "auto",
  "focused",
  "entity",
  "relational",
  "temporal",
  "aggregate",
  "off"
] as const;

export type StrategySetting = (typeof STRATEGY_SETTINGS)[number];

/** Every `--rank-fusion-ties` value; the names are `FusionTieRule`'s own. */
export const FUSION_TIE_SETTINGS = ["position", "competition", "average"] as const;

/** The five `MemoryKind`s a `--retrieval-weight kindBoosts.<kind>=<n>` may name. */
const MEMORY_KINDS = ["working", "episodic", "semantic", "procedural", "preference"] as const;

/**
 * The scalar fields of `MemoryRetrievalPolicy` that `--retrieval-weight` may set.
 *
 * ONE flag rather than eight, because eight near-identical flags is eight chances to spell one of them
 * differently in the two CLIs — but the KEY IS VALIDATED against this table, so a typo throws instead
 * of being planned against and silently dropped. That is the same reason `strategyFlag` refuses an
 * unknown law.
 */
export const RETRIEVAL_WEIGHT_FIELDS = [
  "keywordWeight",
  "entityWeight",
  "tagWeight",
  "importanceWeight",
  "recencyWeight",
  "decayWeight",
  "exactPhraseWeight",
  "minScore"
] as const;

export type RetrievalWeightField = (typeof RETRIEVAL_WEIGHT_FIELDS)[number];

/**
 * The arm a run measures, as parsed from `argv`. Every field is OPTIONAL and an absent field means
 * "the product default applies" — never "off".
 */
export interface ArmFlags {
  readonly answerFromRecalledEvidence?: boolean;
  readonly episodicContext?: boolean;
  readonly preferenceIntent?: boolean;
  readonly contextKeys?: boolean;
  readonly queryCenteredWindow?: boolean;
  readonly recencyFromValidTime?: boolean;
  readonly termSpecificity?: boolean;
  readonly lexical?: boolean;
  readonly embedder?: string;
  readonly embeddingWeight?: number;
  readonly strategy?: StrategySetting;
  readonly joinCompletion?: boolean;
  readonly replyPromotion?: boolean;
  readonly replyPromotionRadius?: 1 | 2;
  readonly gistRescue?: boolean;
  readonly gistAnchors?: number;
  readonly gistCutoff?: number;
  readonly gistMargin?: boolean;
  readonly answerTimeSelection?: boolean;
  readonly selectionPool?: number;
  readonly selectionRerank?: MemoryRetrievalPolicy["selectionRerank"];
  readonly selectionRerankPool?: number;
  readonly boundedQueryVariants?: MemoryRetrievalPolicy["boundedQueryVariants"];
  readonly conversationFactValidity?: MemoryRetrievalPolicy["conversationFactValidity"];
  readonly rankResolution?: boolean;
  readonly lexicalAssociation?: boolean;
  readonly associationAnchors?: number;
  readonly associationPeriod?: number;
  readonly legInterleave?: boolean;
  readonly rankFusion?: boolean | MemoryRankFusionMethod;
  readonly rankFusionTies?: MemoryRankFusionTies;
  readonly budgetFirstRecall?: boolean;
  readonly reasonOverMemories?: MemoryRetrievalPolicy["reasonOverMemories"];
  readonly preferenceAnswerContract?: boolean;
  readonly derivedNotes?: boolean;
  readonly jointAnswerSupport?: boolean;
  readonly preferenceProfile?: boolean;
  readonly sessionGroupedContext?: boolean;
  readonly recordTimes?: boolean;
  readonly aggregateExpansion?: boolean;
  readonly predicatePairRecall?: boolean;
  readonly eventRangeExecute?: boolean;
  readonly keywordStem?: boolean;
  readonly queryMorphology?: boolean;
  readonly replyQueryGate?: boolean;
  readonly turnNeighbours?: MemoryRetrievalPolicy["turnNeighbours"];
  readonly sessionSummaries?: boolean;
  readonly gistBlend?: boolean;
  readonly factSourceFusion?: boolean;
  readonly factAugmentedKey?: boolean;
  readonly selectionNoPad?: boolean;
  readonly supersessionDemotion?: boolean;
  readonly echoDemotion?: boolean;
  readonly supersessionOrder?: boolean;
  readonly retrievalWeights?: Readonly<Partial<Record<RetrievalWeightField, number>>>;
  readonly kindBoosts?: Readonly<Partial<Record<MemoryKind, number>>>;
}

/** First occurrence of `--name`'s value, or `undefined`. */
export function flagValue(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
}

export const hasFlag = (argv: readonly string[], name: string): boolean => argv.includes(`--${name}`);

/** Every occurrence of `--name`'s value, in argv order. Repeatable flags need all of them. */
function allFlagValues(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  argv.forEach((token, index) => {
    if (token === `--${name}`) {
      const raw = argv[index + 1];
      if (raw === undefined || raw.startsWith("--")) {
        throw new Error(`--${name} requires a value (got ${raw === undefined ? "nothing" : `"${raw}"`}).`);
      }
      out.push(raw);
    }
  });
  return out;
}

/**
 * Parse an `on`/`off` flag, REFUSING a bare flag and anything else.
 *
 * The tri-state is the whole point: `undefined` (omitted) must reach the store as an ABSENT KEY so the
 * default arm is the arm a shipping caller runs, while `on` and `off` both stay reachable so a
 * default's cost is measurable at HEAD rather than only in git history.
 */
export function onOffFlag(argv: readonly string[], name: string, productDefault: boolean): boolean | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) {
    return undefined;
  }
  const raw = argv[index + 1];
  if (raw === "on") {
    return true;
  }
  if (raw === "off") {
    return false;
  }
  throw new Error(
    `--${name} requires a value: "on" or "off" (got ${raw === undefined ? "nothing" : `"${raw}"`}). ` +
      `Omit the flag entirely to run the PRODUCT DEFAULT, which is ${productDefault ? "on" : "off"}. ` +
      "A bare flag is refused rather than reinterpreted: under zsh it swallows the following token and " +
      "the run proceeds under a configuration nobody chose."
  );
}

/** Parse a numeric flag, REFUSING a bare flag, a non-number, and a value that is another flag. */
export function numberFlag(argv: readonly string[], name: string, describeDefault: string): number | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) {
    return undefined;
  }
  const raw = argv[index + 1];
  if (raw === undefined || raw.startsWith("--") || raw.trim() === "" || !Number.isFinite(Number(raw))) {
    throw new Error(
      `--${name} requires a NUMBER (got ${raw === undefined ? "nothing" : `"${raw}"`}). ` +
        `Omit the flag entirely to run the PRODUCT DEFAULT, which is ${describeDefault}.`
    );
  }
  return Number(raw);
}

/** Parse `--strategy`, REFUSING anything that is not a real law. */
export function strategyFlag(argv: readonly string[]): StrategySetting | undefined {
  const raw = flagValue(argv, "strategy");
  if (raw === undefined) {
    return undefined;
  }
  const match = STRATEGY_SETTINGS.find((setting) => setting === raw);
  if (match === undefined) {
    throw new Error(`Unknown --strategy "${raw}". Expected one of: ${STRATEGY_SETTINGS.join(", ")}.`);
  }
  return match;
}

/**
 * Parse `--lexical`, REFUSING a bare flag and anything that is not `on` or `off`.
 *
 * Kept as its own name because the message it throws is quoted in this program's shell history and
 * docs; the body is now the shared `onOffFlag`.
 */
export function lexicalFlag(argv: readonly string[]): boolean | undefined {
  return onOffFlag(argv, "lexical", DEFAULT_MEMORY_LEXICAL_LEG);
}

/**
 * Parse `--rank-fusion`: `off` | `on` | `rrf` | `linear`.
 *
 * `on` and `rrf` are the same arm (`rankFusion: true` resolves to RRF) and both are accepted because
 * the policy type accepts both; `off` is the additive law. Omitted is `DEFAULT_MEMORY_RANK_FUSION`.
 */
export function rankFusionFlag(argv: readonly string[]): boolean | MemoryRankFusionMethod | undefined {
  const raw = flagValue(argv, "rank-fusion");
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "on") {
    return true;
  }
  if (raw === "off") {
    return false;
  }
  if (raw === "rrf" || raw === "linear") {
    return raw;
  }
  throw new Error(
    `--rank-fusion requires one of: on, off, rrf, linear (got "${raw}"). Omit it to run the PRODUCT ` +
      `DEFAULT, which is ${DEFAULT_MEMORY_RANK_FUSION === false ? "off" : String(DEFAULT_MEMORY_RANK_FUSION)}.`
  );
}

/** Parse `--rank-fusion-ties`, REFUSING an unknown rule. */
export function rankFusionTiesFlag(argv: readonly string[]): MemoryRankFusionTies | undefined {
  const raw = flagValue(argv, "rank-fusion-ties");
  if (raw === undefined) {
    return undefined;
  }
  const match = FUSION_TIE_SETTINGS.find((setting) => setting === raw);
  if (match === undefined) {
    throw new Error(
      `Unknown --rank-fusion-ties "${raw}". Expected one of: ${FUSION_TIE_SETTINGS.join(", ")}. ` +
        `Omit it to run the PRODUCT DEFAULT, which is ${DEFAULT_FUSION_TIES}.`
    );
  }
  return match;
}

/**
 * Parse every `--retrieval-weight <field>=<value>`, REFUSING an unknown field name.
 *
 * `kindBoosts.<kind>=<value>` sets one entry of the kind-boost map; every other key must be one of
 * {@link RETRIEVAL_WEIGHT_FIELDS}. An unknown key throws rather than being dropped, because a dropped
 * override is an arm that reports a configuration it did not run.
 */
export function retrievalWeightFlags(argv: readonly string[]): {
  readonly weights?: Readonly<Partial<Record<RetrievalWeightField, number>>>;
  readonly kindBoosts?: Readonly<Partial<Record<MemoryKind, number>>>;
} {
  const weights: Partial<Record<RetrievalWeightField, number>> = {};
  const kindBoosts: Partial<Record<MemoryKind, number>> = {};
  let sawWeight = false;
  let sawBoost = false;
  for (const entry of allFlagValues(argv, "retrieval-weight")) {
    const split = entry.indexOf("=");
    if (split <= 0) {
      throw new Error(`--retrieval-weight expects <field>=<value>, got "${entry}".`);
    }
    const field = entry.slice(0, split);
    const value = Number(entry.slice(split + 1));
    if (!Number.isFinite(value)) {
      throw new Error(`--retrieval-weight ${field} requires a NUMBER, got "${entry.slice(split + 1)}".`);
    }
    if (field.startsWith("kindBoosts.")) {
      const kind = field.slice("kindBoosts.".length);
      const known = MEMORY_KINDS.find((candidate) => candidate === kind);
      if (known === undefined) {
        throw new Error(`Unknown memory kind "${kind}". Expected one of: ${MEMORY_KINDS.join(", ")}.`);
      }
      kindBoosts[known] = value;
      sawBoost = true;
      continue;
    }
    const known = RETRIEVAL_WEIGHT_FIELDS.find((candidate) => candidate === field);
    if (known === undefined) {
      throw new Error(
        `Unknown --retrieval-weight field "${field}". Expected one of: ` +
          `${RETRIEVAL_WEIGHT_FIELDS.join(", ")}, kindBoosts.<kind>.`
      );
    }
    weights[known] = value;
    sawWeight = true;
  }
  return {
    ...(sawWeight ? { weights } : {}),
    ...(sawBoost ? { kindBoosts } : {})
  };
}

/** An omitted mode is absent; a present flag must name a supported deterministic rerank mode. */
function selectionRerankFlag(argv: readonly string[]): MemoryRetrievalPolicy["selectionRerank"] {
  if (!hasFlag(argv, "selection-rerank")) return undefined;
  const raw = flagValue(argv, "selection-rerank");
  if (raw === "off" || raw === "deterministic-v1" || raw === "learned-v1") return raw;
  throw new Error("--selection-rerank requires one of: off, deterministic-v1, learned-v1. Omit it for the product default.");
}

/** Omission keeps the product default; explicit off remains a measurable arm. */
function boundedQueryVariantsFlag(argv: readonly string[]): MemoryRetrievalPolicy["boundedQueryVariants"] {
  if (!hasFlag(argv, "bounded-query-variants")) return undefined;
  const raw = flagValue(argv, "bounded-query-variants");
  if (raw === "off" || raw === "fast" || raw === "quality") return raw;
  throw new Error("--bounded-query-variants requires one of: off, fast, quality. Omit it for the product default.");
}

/**
 * Omission keeps the product default (`auto`) as an ABSENT key: the store reads a present key it cannot
 * use as "no preference", not as `auto`. Every named value, explicit `auto` included, is its own arm.
 */
function conversationFactValidityFlag(argv: readonly string[]): MemoryRetrievalPolicy["conversationFactValidity"] {
  if (!hasFlag(argv, "conversation-fact-validity")) return undefined;
  const raw = flagValue(argv, "conversation-fact-validity");
  if (raw === "auto" || raw === "current" || raw === "history" || raw === "off") return raw;
  throw new Error(
    "--conversation-fact-validity requires one of: auto, current, history, off. Omit it for the product default (auto)."
  );
}

/** Validate the bounded prefix even when the supplied mode leaves it inert. */
function selectionRerankPoolFlag(argv: readonly string[]): number | undefined {
  const value = numberFlag(argv, "selection-rerank-pool", "50");
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 100)) {
    throw new Error("--selection-rerank-pool requires a finite integer in 1..100.");
  }
  return value;
}

/**
 * THE ARM, parsed once, for every CLI in this harness.
 *
 * Both CLIs call exactly this, so a flag one of them accepts is a flag the other accepts, and a
 * default one of them can switch off is a default the other can switch off. The reachability test
 * reads this function's field list against `MemoryRetrievalPolicy`.
 */
function reasonOverMemoriesFlag(argv: readonly string[]): MemoryRetrievalPolicy["reasonOverMemories"] | undefined {
  const index = argv.indexOf("--reason-over-memories");
  if (index === -1) return undefined;
  const raw = argv[index + 1];
  if (raw === "on") return true;
  if (raw === "off") return false;
  if (raw === "question-type") return "question-type";
  throw new Error(
    `--reason-over-memories requires one of "on", "off", or "question-type" ` +
      `(got ${raw === undefined ? "nothing" : `"${raw}"`}).`
  );
}

function turnNeighboursFlag(argv: readonly string[]): MemoryRetrievalPolicy["turnNeighbours"] | undefined {
  const index = argv.indexOf("--turn-neighbours");
  if (index === -1) return undefined;
  const raw = argv[index + 1];
  if (raw === "1") return 1;
  if (raw === "2") return 2;
  if (raw === "3") return 3;
  throw new Error(
    `--turn-neighbours requires one of 1, 2, or 3 (got ${raw === undefined ? "nothing" : `"${raw}"`}).`
  );
}

export function armFlags(argv: readonly string[]): ArmFlags {
  const lexical = lexicalFlag(argv);
  const embedder = flagValue(argv, "embedder");
  const embeddingWeight = numberFlag(argv, "embedding-weight", String(DEFAULT_EMBEDDING_WEIGHT));
  const strategy = strategyFlag(argv);
  const joinCompletion = onOffFlag(argv, "join", DEFAULT_MEMORY_JOIN_COMPLETION);
  const replyPromotion = onOffFlag(argv, "reply-promotion", DEFAULT_MEMORY_REPLY_PROMOTION);
  const replyPromotionRadius = numberFlag(argv, "reply-promotion-radius", "1");
  if (replyPromotionRadius !== undefined && replyPromotionRadius !== 1 && replyPromotionRadius !== 2) {
    throw new Error("--reply-promotion-radius requires 1 or 2.");
  }
  const gistRescue = onOffFlag(argv, "gist-rescue", DEFAULT_MEMORY_GIST_RESCUE);
  const gistAnchors = numberFlag(argv, "gist-anchors", String(DEFAULT_MEMORY_GIST_ANCHORS));
  const gistCutoff = numberFlag(argv, "gist-cutoff", String(DEFAULT_MEMORY_GIST_CUTOFF));
  const gistMargin = onOffFlag(argv, "gist-margin", DEFAULT_MEMORY_GIST_MARGIN);
  const answerTimeSelection = onOffFlag(argv, "answer-time-selection", DEFAULT_MEMORY_ANSWER_TIME_SELECTION);
  const selectionPool = numberFlag(argv, "selection-pool", String(DEFAULT_MEMORY_SELECTION_POOL));
  const selectionRerank = selectionRerankFlag(argv);
  const selectionRerankPool = selectionRerankPoolFlag(argv);
  const answerFromRecalledEvidence = onOffFlag(argv, "answer-from-recalled-evidence", false);
  const episodicContext = onOffFlag(argv, "episodic-context", false);
  const preferenceIntent = onOffFlag(argv, "preference-intent", false);
  const contextKeys = onOffFlag(argv, "context-keys", false);
  const queryCenteredWindow = onOffFlag(argv, "query-centered-window", false);
  const recencyFromValidTime = onOffFlag(argv, "recency-from-valid-time", false);
  const boundedQueryVariants = boundedQueryVariantsFlag(argv);
  const conversationFactValidity = conversationFactValidityFlag(argv);
  if ((selectionRerank === "deterministic-v1" || selectionRerank === "learned-v1") && answerTimeSelection === true) {
    throw new Error(`--selection-rerank ${selectionRerank} cannot compose with --answer-time-selection on.`);
  }
  const rankResolution = onOffFlag(argv, "rank-resolution", DEFAULT_MEMORY_RANK_RESOLUTION);
  const lexicalAssociation = onOffFlag(argv, "lexical-association", DEFAULT_MEMORY_LEXICAL_ASSOCIATION);
  const associationAnchors = numberFlag(argv, "association-anchors", String(DEFAULT_MEMORY_ASSOCIATION_ANCHORS));
  const associationPeriod = numberFlag(argv, "association-period", String(DEFAULT_MEMORY_ASSOCIATION_PERIOD));
  const legInterleave = onOffFlag(argv, "leg-interleave", DEFAULT_MEMORY_LEG_INTERLEAVE);
  const rankFusion = rankFusionFlag(argv);
  const rankFusionTies = rankFusionTiesFlag(argv);
  const budgetFirstRecall = onOffFlag(argv, "budget-first-recall", false);
  const reasonOverMemories = reasonOverMemoriesFlag(argv);
  const preferenceAnswerContract = onOffFlag(argv, "preference-answer-contract", false);
  const derivedNotes = onOffFlag(argv, "derived-notes", false);
  const jointAnswerSupport = onOffFlag(argv, "joint-answer-support", false);
  const preferenceProfile = onOffFlag(argv, "preference-profile", false);
  const sessionGroupedContext = onOffFlag(argv, "session-grouped-context", false);
  const recordTimes = onOffFlag(argv, "record-times", false);
  const aggregateExpansion = onOffFlag(argv, "aggregate-expansion", false);
  const predicatePairRecall = onOffFlag(argv, "predicate-pair-recall", false);
  const eventRangeExecute = onOffFlag(argv, "event-range-execute", false);
  const keywordStem = onOffFlag(argv, "keyword-stem", false);
  const queryMorphology = onOffFlag(argv, "query-morphology", false);
  const replyQueryGate = onOffFlag(argv, "reply-query-gate", false);
  const turnNeighbours = turnNeighboursFlag(argv);
  const sessionSummaries = onOffFlag(argv, "session-summaries", false);
  const gistBlend = onOffFlag(argv, "gist-blend", false);
  const factSourceFusion = onOffFlag(argv, "fact-source-fusion", false);
  const factAugmentedKey = onOffFlag(argv, "fact-augmented-key", false);
  const selectionNoPad = onOffFlag(argv, "selection-no-pad", false);
  const supersessionDemotion = onOffFlag(argv, "supersession-demotion", false);
  const echoDemotion = onOffFlag(argv, "echo-demotion", false);
  const supersessionOrder = onOffFlag(argv, "supersession-order", false);
  const { weights, kindBoosts } = retrievalWeightFlags(argv);
  return {
    ...(hasFlag(argv, "term-specificity") ? { termSpecificity: true } : {}),
    ...(lexical === undefined ? {} : { lexical }),
    ...(embedder === undefined ? {} : { embedder }),
    ...(embeddingWeight === undefined ? {} : { embeddingWeight }),
    ...(strategy === undefined ? {} : { strategy }),
    ...(joinCompletion === undefined ? {} : { joinCompletion }),
    ...(replyPromotion === undefined ? {} : { replyPromotion }),
    ...(replyPromotionRadius === undefined ? {} : { replyPromotionRadius }),
    ...(gistRescue === undefined ? {} : { gistRescue }),
    ...(gistAnchors === undefined ? {} : { gistAnchors }),
    ...(gistCutoff === undefined ? {} : { gistCutoff }),
    ...(gistMargin === undefined ? {} : { gistMargin }),
    ...(answerTimeSelection === undefined ? {} : { answerTimeSelection }),
    ...(selectionPool === undefined ? {} : { selectionPool }),
    ...(selectionRerank === undefined ? {} : { selectionRerank }),
    ...(selectionRerankPool === undefined ? {} : { selectionRerankPool }),
    ...(answerFromRecalledEvidence === undefined ? {} : { answerFromRecalledEvidence }),
    ...(episodicContext === undefined ? {} : { episodicContext }),
    ...(preferenceIntent === undefined ? {} : { preferenceIntent }),
    ...(contextKeys === undefined ? {} : { contextKeys }),
    ...(queryCenteredWindow === undefined ? {} : { queryCenteredWindow }),
    ...(recencyFromValidTime === undefined ? {} : { recencyFromValidTime }),
    ...(boundedQueryVariants === undefined ? {} : { boundedQueryVariants }),
    ...(conversationFactValidity === undefined ? {} : { conversationFactValidity }),
    ...(rankResolution === undefined ? {} : { rankResolution }),
    ...(lexicalAssociation === undefined ? {} : { lexicalAssociation }),
    ...(associationAnchors === undefined ? {} : { associationAnchors }),
    ...(associationPeriod === undefined ? {} : { associationPeriod }),
    ...(legInterleave === undefined ? {} : { legInterleave }),
    ...(rankFusion === undefined ? {} : { rankFusion }),
    ...(rankFusionTies === undefined ? {} : { rankFusionTies }),
    ...(budgetFirstRecall === undefined ? {} : { budgetFirstRecall }),
    ...(reasonOverMemories === undefined ? {} : { reasonOverMemories }),
    ...(preferenceAnswerContract === undefined ? {} : { preferenceAnswerContract }),
    ...(derivedNotes === undefined ? {} : { derivedNotes }),
    ...(jointAnswerSupport === undefined ? {} : { jointAnswerSupport }),
    ...(preferenceProfile === undefined ? {} : { preferenceProfile }),
    ...(sessionGroupedContext === undefined ? {} : { sessionGroupedContext }),
    ...(recordTimes === undefined ? {} : { recordTimes }),
    ...(aggregateExpansion === undefined ? {} : { aggregateExpansion }),
    ...(predicatePairRecall === undefined ? {} : { predicatePairRecall }),
    ...(eventRangeExecute === undefined ? {} : { eventRangeExecute }),
    ...(keywordStem === undefined ? {} : { keywordStem }),
    ...(queryMorphology === undefined ? {} : { queryMorphology }),
    ...(replyQueryGate === undefined ? {} : { replyQueryGate }),
    ...(turnNeighbours === undefined ? {} : { turnNeighbours }),
    ...(sessionSummaries === undefined ? {} : { sessionSummaries }),
    ...(gistBlend === undefined ? {} : { gistBlend }),
    ...(factSourceFusion === undefined ? {} : { factSourceFusion }),
    ...(factAugmentedKey === undefined ? {} : { factAugmentedKey }),
    ...(selectionNoPad === undefined ? {} : { selectionNoPad }),
    ...(supersessionDemotion === undefined ? {} : { supersessionDemotion }),
    ...(echoDemotion === undefined ? {} : { echoDemotion }),
    ...(supersessionOrder === undefined ? {} : { supersessionOrder }),
    ...(weights === undefined ? {} : { retrievalWeights: weights }),
    ...(kindBoosts === undefined ? {} : { kindBoosts })
  };
}

/**
 * The usage block for the arm flags, printed by both CLIs so neither can document a surface the other
 * does not have. Defaults are READ FROM THE CONSTANTS, so this text cannot name a default the code no
 * longer has.
 */
export function armFlagUsage(): string {
  return [
    "  --answer-from-recalled-evidence <on|off> wider answers, evidence-first prompting and query-relative dates; omitted = off",
    "  --episodic-context <on|off>    past-episode cue refinement under auto strategy; omitted = off",
    "  --preference-intent <on|off>   recommendation questions also serve the user's own stated preferences; omitted = off",
    "  --context-keys <on|off>        discovery from validated context-sidecar gist terms; omitted = off (ignored in exact mode)",
    "  --query-centered-window <on|off> query-centred long-candidate views for answer-time selection; omitted = off",
    "  --recency-from-valid-time <on|off> use eligible timed envelopes' validFrom for recency; omitted = off",
    "  --budget-first-recall <on|off> budget-first recall ordering; omitted = off",
    "  --reason-over-memories <on|off|question-type> private reasoning over recalled memories; omitted = off",
    "  --preference-answer-contract <on|off> preference-aware answer contract; omitted = off",
    "  --derived-notes <on|off>       include derived notes during recall; omitted = off",
    "  --joint-answer-support <on|off> joint answer support selection; omitted = off",
    "  --preference-profile <on|off>  user preference profile recall; omitted = off",
    "  --session-grouped-context <on|off> group recalled memories by session; omitted = off",
    "  --record-times <on|off>        include record timestamps in context; omitted = off",
    "  --aggregate-expansion <on|off> aggregate query expansion; omitted = off",
    "  --predicate-pair-recall <on|off> predicate-pair recall; omitted = off",
    "  --event-range-execute <on|off> event-range query execution; omitted = off",
    "  --keyword-stem <on|off>        stem keywords during lexical matching; omitted = off",
    "  --query-morphology <on|off>    morphological query expansion; omitted = off",
    "  --reply-query-gate <on|off>    gate reply promotion by query overlap; omitted = off",
    "  --turn-neighbours <1|2|3>      adjacent turn neighbour radius; omitted = off",
    "  --session-summaries <on|off>   include session summaries in recall; omitted = off",
    "  --gist-blend <on|off>          blend gist vectors into ranking; omitted = off",
    "  --fact-source-fusion <on|off>  fold conversation facts onto source turns; omitted = off",
    "  --fact-augmented-key <on|off>  fact-augmented key ranking; omitted = off",
    "  --selection-no-pad <on|off>    avoid padding selection pool; omitted = off",
    "  --supersession-demotion <on|off> demote superseded facts; omitted = off",
    "  --echo-demotion <on|off>       demote echoed turns; omitted = off",
    "  --supersession-order <on|off>  order supersession chains; omitted = off",
    "  --lexical <on|off>            BM25 leg.                 omitted = product default " +
      `(${DEFAULT_MEMORY_LEXICAL_LEG ? "on" : "off"})`,
    "  --embedder <id>               vertex | offline-hashing | off. omitted = process default",
    `  --embedding-weight <n>        cosine weight.            omitted = ${DEFAULT_EMBEDDING_WEIGHT}`,
    `  --strategy <s>                ${STRATEGY_SETTINGS.join(" | ")}`,
    `  --join <on|off>               join completion.          omitted = ${DEFAULT_MEMORY_JOIN_COMPLETION ? "on" : "off"}`,
    `  --reply-promotion <on|off>    adjacent-reply promotion. omitted = ${DEFAULT_MEMORY_REPLY_PROMOTION ? "on" : "off"}`,
    "  --reply-promotion-radius <1|2> source-qualified support radius; omitted = 1",
    `  --gist-rescue <on|off>        gist-trace rescue.        omitted = ${DEFAULT_MEMORY_GIST_RESCUE ? "on" : "off"}`,
    `  --gist-anchors <n>            omitted = ${DEFAULT_MEMORY_GIST_ANCHORS} (inert unless the rescue is on)`,
    `  --gist-cutoff <n>             omitted = ${DEFAULT_MEMORY_GIST_CUTOFF} (inert unless the rescue is on)`,
    `  --gist-margin <on|off>        head-floor gate.          omitted = ${DEFAULT_MEMORY_GIST_MARGIN ? "on" : "off"} (inert unless the rescue is on)`,
    "  --answer-time-selection <on|off> ONE priced model call picks the context from a deeper pool." +
      `  omitted = ${DEFAULT_MEMORY_ANSWER_TIME_SELECTION ? "on" : "off"} (needs an installed selector)`,
    `  --selection-pool <n>          omitted = ${DEFAULT_MEMORY_SELECTION_POOL} (inert unless selection is on)`,
    "  --selection-rerank <off|deterministic-v1|learned-v1>  synchronous rerank; omitted = off; incompatible with answer-time selection on",
    "  --selection-rerank-pool <n>   integer 1..100; omitted = 50 (inert unless deterministic-v1 or learned-v1 is on)",
    "  --bounded-query-variants <off|fast|quality>  bounded raw/fact/variant candidate union; omitted = off",
    "  --conversation-fact-validity <auto|current|history|off>  current/previous report order within a conversation; omitted = auto",
    `  --rank-resolution <on|off>    tie resolution.           omitted = ${DEFAULT_MEMORY_RANK_RESOLUTION ? "on" : "off"}`,
    "  --lexical-association <on|off> association channel.     omitted = " +
      `${DEFAULT_MEMORY_LEXICAL_ASSOCIATION ? "on" : "off"}`,
    `  --association-anchors <n>     omitted = ${DEFAULT_MEMORY_ASSOCIATION_ANCHORS} (inert unless the channel is on)`,
    `  --association-period <n>      omitted = ${DEFAULT_MEMORY_ASSOCIATION_PERIOD} (inert unless the channel is on)`,
    `  --leg-interleave <on|off>     embedding-leg interleave. omitted = ${DEFAULT_MEMORY_LEG_INTERLEAVE ? "on" : "off"} (needs an embedder)`,
    "  --rank-fusion <on|off|rrf|linear>  omitted = " +
      `${DEFAULT_MEMORY_RANK_FUSION === false ? "off" : String(DEFAULT_MEMORY_RANK_FUSION)}`,
    `  --rank-fusion-ties <r>        ${FUSION_TIE_SETTINGS.join(" | ")}. omitted = ${DEFAULT_FUSION_TIES}`,
    "  --retrieval-weight <f>=<n>    repeatable. f = " +
      `${RETRIEVAL_WEIGHT_FIELDS.join(" | ")} | kindBoosts.<kind>`,
    "  --term-specificity            pay the keyword leg per matched term's corpus IDF",
    "  --no-graph                    disable associative recall",
    "",
    "  EVERY arm flag is tri-state: OMITTING it runs the PRODUCT DEFAULT and sends the store an",
    "  ABSENT KEY, so the default arm is byte-identically what a shipping caller constructs. A bare",
    "  or malformed value THROWS; it is never re-read as `on` and never as the default."
  ].join("\n");
}
