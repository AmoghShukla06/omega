/**
 * The memory-eval orchestrator: load datasets, run the lanes, build per-benchmark reports.
 *
 * Every retrieval lane runs THREE arms through the identical code path — the system under test, a
 * seeded shuffle (chance), and an oracle (ceiling) — because "recall@10 = 0.42" is uninterpretable
 * without knowing that chance is 0.03 and the ceiling is 1.00 on the same corpus. The three arms are
 * also what makes a fixture detectable: a harness that is not really measuring anything returns the
 * same number three times.
 *
 * Nothing in this file blends. It returns a list of `BenchmarkReport`s, each with its own grader and
 * its own denominator.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_EMBEDDING_WEIGHT,
  DEFAULT_FUSION_TIES,
  DEFAULT_MEMORY_ASSOCIATION_ANCHORS,
  DEFAULT_MEMORY_ASSOCIATION_PERIOD,
  DEFAULT_MEMORY_JOIN_COMPLETION,
  DEFAULT_MEMORY_LEG_INTERLEAVE,
  DEFAULT_MEMORY_LEXICAL_ASSOCIATION,
  DEFAULT_MEMORY_LEXICAL_LEG,
  DEFAULT_MEMORY_RANK_FUSION,
  DEFAULT_MEMORY_RANK_RESOLUTION,
  DEFAULT_MEMORY_REPLY_PROMOTION,
  DEFAULT_MEMORY_GIST_RESCUE,
  DEFAULT_MEMORY_GIST_ANCHORS,
  DEFAULT_MEMORY_GIST_CUTOFF,
  DEFAULT_MEMORY_GIST_MARGIN,
  DEFAULT_MEMORY_ANSWER_TIME_SELECTION,
  DEFAULT_MEMORY_SELECTION_POOL,
  DEFAULT_MEMORY_RETRIEVAL_STRATEGY,
  DEFAULT_MEMORY_TERM_SPECIFICITY,
  InMemoryMemoryStore,
  SqliteVectorMemoryStore,
  resolveDefaultMemoryEmbedder,
  type MemoryEmbedder,
  type MemoryStore,
  type MemoryKind,
  type MemoryRankFusionMethod,
  type MemoryRankFusionTies,
  type MemoryRetrievalPolicy
} from "@omega/core";

import type { RetrievalWeightField, StrategySetting } from "./memory-eval-flags.js";
import { resolveEvalEmbedder, type EvalEmbedderFallbacks } from "./memory-eval-embedder.js";
import {
  aggregate,
  aggregateByStrategy,
  aggregateByType,
  buildLocomoDatasets,
  buildLongMemEvalDatasets,
  buildReport,
  ingestCorpus,
  memoryStoreRanker,
  oracleRanker,
  runRetrieval,
  shuffleRanker,
  type BenchmarkReport,
  type BuildReportInput,
  type MemoryEvalDataset,
  type ReportMetric,
  type RetrievalQuestionResult
} from "@omega/core/harness-os-memory-eval";

export interface RunOptions {
  readonly datasetRoot: string;
  readonly cutoffs: readonly number[];
  readonly questionLimit?: number;
  readonly graph: boolean;
  /**
   * Pay the keyword leg per matched term's corpus specificity instead of per matched term (`--term-specificity`).
   *
   * An ARM, not a default: `DEFAULT_MEMORY_TERM_SPECIFICITY` is `false` and the numbers that set it
   * are on that constant. Present here so the arm is reproducible from the CLI rather than a patch.
   */
  readonly termSpecificity?: boolean;
  /**
   * OVERRIDE for the BM25 leg (`--lexical on` | `--lexical off`).
   *
   * OMITTED MEANS THE PRODUCT DEFAULT, which is what an omitted `--embedder` and an omitted
   * `--strategy` also mean: the harness builds the store a SHIPPING CALLER builds — no `lexical`
   * option at all — and the store applies `DEFAULT_MEMORY_LEXICAL_LEG` (`memory-lexical-default.ts`).
   *
   * That default is currently **OFF**, and the tri-state matters anyway: an omitted flag must reach
   * the store as an ABSENT KEY so the default arm is byte-identically the store a shipping caller
   * constructs, and `on` must stay reachable so the enabled arm is measurable at HEAD rather than
   * only in git history. The leg was defaulted ON for one day and reverted on measurement (see that
   * module), which is precisely the sequence this tri-state exists to keep auditable.
   */
  readonly lexical?: boolean;
  /**
   * OVERRIDE for the EMBEDDING leg: `vertex` | `offline-hashing` | `off`.
   *
   * OMITTED IS NO LONGER "off". It now means what an omitted `--strategy` means: the harness builds
   * the store a SHIPPING CALLER builds — no `embedder` option at all — and the store applies
   * `memory-embedding-default.ts`. On a process whose composition root installed an embedder that is
   * a real one; on a process without credentials it is `undefined` and the arm is the lexical/graph
   * one every earlier number was measured on.
   *
   * That flip is the point. `--embedder` defaulted to `off`, so EVERY LongMemEval and LoCoMo number
   * this program has published describes an arm with a leg switched off that the product ships on.
   * `off` still exists and still means off, so the old arm stays measurable at HEAD.
   *
   * The resolved embedder's id is printed in `System under test:` so no report can under-describe its
   * own run — and `vertex` throws rather than silently substituting the offline toy for a model.
   */
  readonly embedder?: string;
  /**
   * OVERRIDE for the cosine leg's weight (`--embedding-weight`). Absent ⇒ `DEFAULT_EMBEDDING_WEIGHT`.
   *
   * THIS FLAG IS A CORRECTION. `SHIPPING-MECHANISM-2026-07-28.md` §4.1's whole LongMemEval column —
   * the one column that raised the embedding default above a fitted constant — was produced by
   * **editing the constant in a second worktree**, because the harness could not set it. A default the
   * harness cannot set is a default whose published evidence can never be re-run by anyone but its
   * author, which is the same defect as `joinCompletion` being unreachable and it was in the same file.
   */
  readonly embeddingWeight?: number;
  readonly retrievalMode: "keyword" | "hybrid";
  /**
   * OVERRIDE for the named retrieval law (`--strategy`). `"auto"` classifies each query's shape and
   * picks one of the five laws; a literal name pins one; `"off"` runs the single composed law that
   * used to be the default.
   *
   * OMITTED IS NO LONGER "no strategy". As of T2 (2026-07-28) an omitted field means the harness sends
   * the query a SHIPPING CALLER sends — no `strategy` at all — and the store applies
   * `DEFAULT_MEMORY_RETRIEVAL_STRATEGY` ("auto"). That is deliberate and it is the whole point of the
   * lane: the default arm of this harness must be the arm the product runs, or the harness measures a
   * configuration nobody ships.
   *
   * `"off"` is what keeps a before/after honest now. It reproduces the pre-strategy composed law AND
   * its exact result shape, so the arm every number recorded before 2026-07-28 was measured on stays
   * reproducible at HEAD instead of only in git history.
   */
  readonly strategy?: StrategySetting;
  /**
   * OVERRIDE for JOIN COMPLETION (`--join on|off`). Absent ⇒ `DEFAULT_MEMORY_JOIN_COMPLETION` (`true`).
   *
   * THE REASON THIS FIELD EXISTS IS A REGRESSION WE SHIPPED AND COULD NOT MEASURE. `joinCompletion`
   * landed default-ON in `5444748c` and costs LongMemEval `s` **`recall_all@5` −0.2005, b=93, c=9,
   * exact McNemar p=9.98e-19** at the arm that ships (the sealed LME bisect record). That lane could not
   * close its own attribution through the published runner and said so:
   *
   *   > *"no such flag exists: `joinCompletion` is not reachable from the published runner's CLI at
   *   > all. That is its own gap — the mechanism that costs a fifth of `@5` cannot be turned off by
   *   > the harness every published number comes from."*
   *
   * It is now reachable, from both CLIs, on the same tri-state as every other arm flag.
   */
  readonly joinCompletion?: boolean;
  /** OVERRIDE for reply promotion (`--reply-promotion on|off`). Absent ⇒ `DEFAULT_MEMORY_REPLY_PROMOTION`. */
  readonly replyPromotion?: boolean;
  /** Explicit source-qualified neighbor radius; omitted preserves the product control. */
  readonly replyPromotionRadius?: 1 | 2;
  /** OVERRIDE for gist rescue (`--gist-rescue on|off`). Absent ⇒ `DEFAULT_MEMORY_GIST_RESCUE`. */
  readonly gistRescue?: boolean;
  /** OVERRIDE for the rescue's anchor budget (`--gist-anchors <n>`). Absent ⇒ `DEFAULT_MEMORY_GIST_ANCHORS`. */
  readonly gistAnchors?: number;
  /** OVERRIDE for the rescue's eligibility cutoff (`--gist-cutoff <n>`). Absent ⇒ `DEFAULT_MEMORY_GIST_CUTOFF`. */
  readonly gistCutoff?: number;
  /** OVERRIDE for the head-floor gate (`--gist-margin on|off`). Absent ⇒ `DEFAULT_MEMORY_GIST_MARGIN`. */
  readonly gistMargin?: boolean;
  /**
   * OVERRIDE for answer-time selection (`--answer-time-selection on|off`). Absent ⇒
   * `DEFAULT_MEMORY_ANSWER_TIME_SELECTION` (off). Inert unless the run also installs a selector — the
   * stage takes BOTH switches, because it is the one retrieval leg that spends money.
   */
  readonly answerTimeSelection?: boolean;
  /** Programmatic eval option: retain the selected answer head without metric-ranking fillers. */
  readonly selectionNoPad?: boolean;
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
  readonly supersessionDemotion?: boolean;
  readonly echoDemotion?: boolean;
  readonly supersessionOrder?: boolean;
  /** OVERRIDE for the selection pool depth (`--selection-pool <n>`). Absent ⇒ `DEFAULT_MEMORY_SELECTION_POOL`. */
  readonly selectionPool?: number;
  /** Explicit deterministic rerank arm; omitted preserves the library default and existing report label. */
  readonly selectionRerank?: MemoryRetrievalPolicy["selectionRerank"];
  /** Deterministic rerank prefix, independent of the model selector pool. */
  readonly selectionRerankPool?: number;
  /** Shared default-off answer arm; pass through to AnswerContextOptions as well as retrieval. */
  readonly answerFromRecalledEvidence?: boolean;
  readonly episodicContext?: boolean;
  readonly preferenceIntent?: boolean;
  readonly contextKeys?: boolean;
  readonly queryCenteredWindow?: boolean;
  readonly recencyFromValidTime?: boolean;
  /** Explicit bounded candidate union arm; omitted keeps existing labels and the product default. */
  readonly boundedQueryVariants?: MemoryRetrievalPolicy["boundedQueryVariants"];
  /** Explicit conversation-fact validity arm (`--conversation-fact-validity`); omitted keeps the product default (auto) and existing labels. */
  readonly conversationFactValidity?: MemoryRetrievalPolicy["conversationFactValidity"];
  /** OVERRIDE for tie resolution (`--rank-resolution on|off`). Absent ⇒ `DEFAULT_MEMORY_RANK_RESOLUTION`. */
  readonly rankResolution?: boolean;
  /** OVERRIDE for the association channel (`--lexical-association on|off`). Absent ⇒ its default (off). */
  readonly lexicalAssociation?: boolean;
  /** `--association-anchors`. Inert unless the association channel is on. */
  readonly associationAnchors?: number;
  /** `--association-period`. Inert unless the association channel is on. */
  readonly associationPeriod?: number;
  /**
   * OVERRIDE for the embedding-leg interleave (`--leg-interleave on|off`). Absent ⇒
   * `DEFAULT_MEMORY_LEG_INTERLEAVE` (off). Inert without an embedder.
   */
  readonly legInterleave?: boolean;
  /** OVERRIDE for rank fusion (`--rank-fusion on|off|rrf|linear`). Absent ⇒ `DEFAULT_MEMORY_RANK_FUSION`. */
  readonly rankFusion?: boolean | MemoryRankFusionMethod;
  /** `--rank-fusion-ties`. Inert unless fusion is on. Absent ⇒ `DEFAULT_FUSION_TIES`. */
  readonly rankFusionTies?: MemoryRankFusionTies;
  /** `--retrieval-weight <field>=<n>`, the additive law's own coefficients and `minScore`. */
  readonly retrievalWeights?: Readonly<Partial<Record<RetrievalWeightField, number>>>;
  /** `--retrieval-weight kindBoosts.<kind>=<n>`. */
  readonly kindBoosts?: Readonly<Partial<Record<MemoryKind, number>>>;
  readonly judgeRuns: number;
  readonly contextK: number;
  readonly concurrency: number;
  /**
   * M3 (2026-07-28): also run a NO-MEMORY control arm for every answering lane.
   *
   * Retrieval has always had a chance floor and an oracle ceiling through the same code path. Answering
   * had neither, and that is exactly how a number that the memory layer barely moved was published as a
   * memory result. The control feeds the answerer the raw corpus order — the same budget, the same model,
   * the same judge, no ranking — so the reader can see what the layer is actually worth.
   */
  readonly answerControls?: boolean;
  /**
   * `--event-time off|annotate|phrase-only`: how the answer prompt resolves relative time phrases
   * ("yesterday") against each memory's timestamp. Absent is `DEFAULT_EVENT_TIME_RESOLUTION`, so the
   * default arm's prompts are byte-identical to the product's. Applied to the no-memory control too.
   */
  readonly eventTimeResolution?: "off" | "annotate" | "phrase-only";
  /** `--cited-recheck on|off`: a cited second look on refusals (`memory-cited-recheck.ts`). Absent is off. */
  readonly citedRecheck?: boolean;
  /**
   * `--store`: the store class every retrieval lane writes into and searches. Omitted is
   * `InMemoryMemoryStore`, the store every recorded number was measured on, and the report label stays
   * byte-identical; `sqlite-vector` measures `SqliteVectorMemoryStore` on an in-memory database with
   * the same retrieval options.
   */
  readonly store?: EvalStoreKind;
  readonly runId: string;
}

/** The `--store` values. */
export const EVAL_STORE_KINDS = ["memory", "sqlite-vector"] as const;
export type EvalStoreKind = (typeof EVAL_STORE_KINDS)[number];

/** Parse `--store`, refusing a store the harness cannot build. */
export function evalStoreKind(raw: string | undefined): EvalStoreKind | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const match = EVAL_STORE_KINDS.find((kind) => kind === raw);
  if (match === undefined) {
    throw new Error(`Unknown --store "${raw}". Expected one of: ${EVAL_STORE_KINDS.join(", ")}.`);
  }
  return match;
}

/** The class name a report's `System under test:` line carries for the store. */
const evalStoreLabel = (options: RunOptions): string =>
  options.store === "sqlite-vector" ? "SqliteVectorMemoryStore" : "InMemoryMemoryStore";

/**
 * Build the store one lane writes into, with the options `evalStoreOptions` resolves, and the call that
 * releases it. A SQLite store holds an open database handle, so every caller releases it after ranking.
 */
export async function createEvalStore(options: RunOptions): Promise<{ readonly store: MemoryStore; release(): Promise<void> }> {
  if (options.store === "sqlite-vector") {
    const store = await SqliteVectorMemoryStore.open(":memory:", evalStoreOptions(options));
    return { store, release: () => store.close() };
  }
  return { store: new InMemoryMemoryStore(evalStoreOptions(options)), release: async () => {} };
}

/**
 * The system-under-test label printed on every report, and it must never under-describe the run.
 *
 * An omitted `--strategy` used to mean "no law ran", so printing nothing was accurate. Since T2 it
 * means "the product default ran", and printing nothing would put an unlabelled auto-selected arm in
 * a report next to arms that name their law — the exact confusion that made the pre-program numbers
 * hard to compare. The default is READ FROM THE CONSTANT rather than spelled here, so a report can
 * never name a default the code no longer has.
 */
export const systemUnderTest = (options: RunOptions): string =>
  `omega ${evalStoreLabel(options)} mode=${options.retrievalMode} graph=${options.graph ? "on" : "off"}` +
  ` lexical=${describeEvalLexical(options)} embedder=${describeEvalEmbedder(options)}` +
  ` embeddingWeight=${describeOverride(options.embeddingWeight, DEFAULT_EMBEDDING_WEIGHT)}` +
  ` strategy=${options.strategy ?? `default(${DEFAULT_MEMORY_RETRIEVAL_STRATEGY})`}` +
  ` termSpecificity=${options.termSpecificity === true ? "on" : `default(${DEFAULT_MEMORY_TERM_SPECIFICITY ? "on" : "off"})`}` +
  ` join=${describeSwitch(options.joinCompletion, DEFAULT_MEMORY_JOIN_COMPLETION)}` +
  ` replyPromotion=${describeSwitch(options.replyPromotion, DEFAULT_MEMORY_REPLY_PROMOTION)}` +
  (options.replyPromotionRadius === undefined ? "" : ` replyPromotionRadius=${options.replyPromotionRadius}`) +
  ` gistRescue=${describeSwitch(options.gistRescue, DEFAULT_MEMORY_GIST_RESCUE)}` +
  ` gistAnchors=${describeOverride(options.gistAnchors, DEFAULT_MEMORY_GIST_ANCHORS)}` +
  ` gistCutoff=${describeOverride(options.gistCutoff, DEFAULT_MEMORY_GIST_CUTOFF)}` +
  ` gistMargin=${describeSwitch(options.gistMargin, DEFAULT_MEMORY_GIST_MARGIN)}` +
  ` answerTimeSelection=${describeSwitch(options.answerTimeSelection, DEFAULT_MEMORY_ANSWER_TIME_SELECTION)}` +
  (ownDataBoolean(options, "selectionNoPad") === true ? " selectionNoPad=on" : "") +
  ` selectionPool=${describeOverride(options.selectionPool, DEFAULT_MEMORY_SELECTION_POOL)}` +
  (options.selectionRerank === undefined ? "" : ` selectionRerank=${options.selectionRerank}`) +
  (options.selectionRerankPool === undefined ? "" : ` selectionRerankPool=${options.selectionRerankPool}`) +
  ` answerFromRecalledEvidence=${describeSwitch(ownDataBoolean(options, "answerFromRecalledEvidence"), false)}` +
  (options.boundedQueryVariants === undefined ? "" : ` boundedQueryVariants=${options.boundedQueryVariants}`) +
  (options.conversationFactValidity === undefined ? "" : ` conversationFactValidity=${options.conversationFactValidity}`) +
  (options.preferenceIntent === undefined ? "" : ` preferenceIntent=${options.preferenceIntent ? "on" : "off"}`) +
  (options.eventTimeResolution === undefined ? "" : ` eventTime=${options.eventTimeResolution}`) +
  (options.citedRecheck === true ? " citedRecheck=on" : "") +
  ` rankResolution=${describeSwitch(options.rankResolution, DEFAULT_MEMORY_RANK_RESOLUTION)}` +
  ` lexicalAssociation=${describeSwitch(options.lexicalAssociation, DEFAULT_MEMORY_LEXICAL_ASSOCIATION)}` +
  ` associationAnchors=${describeOverride(options.associationAnchors, DEFAULT_MEMORY_ASSOCIATION_ANCHORS)}` +
  ` associationPeriod=${describeOverride(options.associationPeriod, DEFAULT_MEMORY_ASSOCIATION_PERIOD)}` +
  ` rankFusion=${describeFusion(options.rankFusion)}` +
  ` rankFusionTies=${options.rankFusionTies ?? `default(${DEFAULT_FUSION_TIES})`}` +
  describeLegInterleave(options.legInterleave) +
  describeWeights(options);

/**
 * `legInterleave` is labelled only when the run set it. It is the one switch added after the label had
 * fingerprinted checkpoints (`shardFingerprint` hashes this label), and printing `default(off)` for an
 * omitted flag would orphan every checkpoint of a run that predates it, though its store is the same.
 * `on` and `off` still print, so an explicit arm is never mistaken for the default one.
 */
const describeLegInterleave = (value: boolean | undefined): string =>
  value === undefined ? "" : ` legInterleave=${value ? "on" : "off"}`;

/** An own DATA boolean, or undefined: accessors and inherited values (Object.prototype included) are never read. */
function ownDataBoolean(value: object, key: string): boolean | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") && typeof descriptor.value === "boolean" ? descriptor.value : undefined;
}

/**
 * How an ON/OFF arm switch is described: `on`, `off`, or `default(on|off)`.
 *
 * The three cases must be DISTINGUISHABLE on the report, not collapsed to two. `join=off` and
 * `join=default(off)` are the same store today and stop being the same store the moment the constant
 * moves, and this program has already published a table whose arm nobody could identify afterwards.
 */
const describeSwitch = (value: boolean | undefined, productDefault: boolean): string =>
  value === undefined ? `default(${productDefault ? "on" : "off"})` : value ? "on" : "off";

const describeOverride = (value: number | undefined, productDefault: number): string =>
  value === undefined ? `default(${productDefault})` : String(value);

const describeFusion = (value: boolean | MemoryRankFusionMethod | undefined): string => {
  if (value === undefined) {
    return `default(${DEFAULT_MEMORY_RANK_FUSION === false ? "off" : String(DEFAULT_MEMORY_RANK_FUSION)})`;
  }
  return value === true ? "rrf" : value === false ? "off" : value;
};

/** Only printed when an override was actually given, so the common label stays readable. */
function describeWeights(options: RunOptions): string {
  const parts = [
    ...Object.entries(options.retrievalWeights ?? {}).map(([field, value]) => `${field}=${String(value)}`),
    ...Object.entries(options.kindBoosts ?? {}).map(([kind, value]) => `kindBoosts.${kind}=${String(value)}`)
  ];
  return parts.length === 0 ? "" : ` weights[${parts.join(" ")}]`;
}

/**
 * THE RETRIEVAL POLICY FOR ONE ARM, STATED ONCE.
 *
 * Both places that build a query — `rankerFor` here and the held-out lane in `memory-eval-cli.ts` —
 * read this, for the same reason both read `evalStoreOptions`: two copies of "which laws are on" is
 * exactly how an arm measures a configuration different from the one its report names.
 *
 * IT WAS ALREADY WRONG. The held-out lane built `{ mode, ...strategy }` and nothing else, so
 * `--term-specificity` silently did nothing on that lane while the report label said `on`. Every
 * field added here reaches BOTH lanes by construction.
 *
 * Every optional field is spread conditionally so an omitted flag reaches the store as an ABSENT KEY.
 * `undefined` written into the object is a caller with an opinion as far as a future resolver is
 * concerned, and the harness's default arm must be byte-identically the query a shipping caller sends.
 */
export function evalRetrievalPolicy(options: RunOptions): MemoryRetrievalPolicy {
  return {
    mode: options.retrievalMode,
    ...(options.termSpecificity === true ? { termSpecificity: true } : {}),
    ...(options.strategy === undefined ? {} : { strategy: options.strategy }),
    ...(options.joinCompletion === undefined ? {} : { joinCompletion: options.joinCompletion }),
    ...(options.replyPromotion === undefined ? {} : { replyPromotion: options.replyPromotion }),
    ...(options.replyPromotionRadius === undefined ? {} : { replyPromotionRadius: options.replyPromotionRadius }),
    ...(options.gistRescue === undefined ? {} : { gistRescue: options.gistRescue }),
    ...(options.gistAnchors === undefined ? {} : { gistAnchors: options.gistAnchors }),
    ...(options.gistCutoff === undefined ? {} : { gistCutoff: options.gistCutoff }),
    ...(options.gistMargin === undefined ? {} : { gistMargin: options.gistMargin }),
    ...(options.answerTimeSelection === undefined ? {} : { answerTimeSelection: options.answerTimeSelection }),
    ...(ownDataBoolean(options, "selectionNoPad") === undefined ? {} : { selectionNoPad: ownDataBoolean(options, "selectionNoPad")! }),
    ...(options.selectionPool === undefined ? {} : { selectionPool: options.selectionPool }),
    ...(options.selectionRerank === undefined ? {} : { selectionRerank: options.selectionRerank }),
    ...(options.selectionRerankPool === undefined ? {} : { selectionRerankPool: options.selectionRerankPool }),
    ...(ownDataBoolean(options, "answerFromRecalledEvidence") === undefined ? {} : { answerFromRecalledEvidence: ownDataBoolean(options, "answerFromRecalledEvidence")! }),
    ...(options.episodicContext === undefined ? {} : { episodicContext: options.episodicContext }),
    ...(options.preferenceIntent === undefined ? {} : { preferenceIntent: options.preferenceIntent }),
    ...(options.contextKeys === undefined ? {} : { contextKeys: options.contextKeys }),
    ...(options.queryCenteredWindow === undefined ? {} : { queryCenteredWindow: options.queryCenteredWindow }),
    ...(options.recencyFromValidTime === undefined ? {} : { recencyFromValidTime: options.recencyFromValidTime }),
    ...(options.boundedQueryVariants === undefined ? {} : { boundedQueryVariants: options.boundedQueryVariants }),
    ...(options.conversationFactValidity === undefined ? {} : { conversationFactValidity: options.conversationFactValidity }),
    ...(options.rankResolution === undefined ? {} : { rankResolution: options.rankResolution }),
    ...(options.lexicalAssociation === undefined ? {} : { lexicalAssociation: options.lexicalAssociation }),
    ...(options.associationAnchors === undefined ? {} : { associationAnchors: options.associationAnchors }),
    ...(options.associationPeriod === undefined ? {} : { associationPeriod: options.associationPeriod }),
    ...(options.legInterleave === undefined ? {} : { legInterleave: options.legInterleave }),
    ...(options.rankFusion === undefined ? {} : { rankFusion: options.rankFusion }),
    ...(options.rankFusionTies === undefined ? {} : { rankFusionTies: options.rankFusionTies }),
    ...(options.budgetFirstRecall === undefined ? {} : { budgetFirstRecall: options.budgetFirstRecall }),
    ...(options.reasonOverMemories === undefined ? {} : { reasonOverMemories: options.reasonOverMemories }),
    ...(options.preferenceAnswerContract === undefined ? {} : { preferenceAnswerContract: options.preferenceAnswerContract }),
    ...(options.derivedNotes === undefined ? {} : { derivedNotes: options.derivedNotes }),
    ...(options.jointAnswerSupport === undefined ? {} : { jointAnswerSupport: options.jointAnswerSupport }),
    ...(options.preferenceProfile === undefined ? {} : { preferenceProfile: options.preferenceProfile }),
    ...(options.sessionGroupedContext === undefined ? {} : { sessionGroupedContext: options.sessionGroupedContext }),
    ...(options.recordTimes === undefined ? {} : { recordTimes: options.recordTimes }),
    ...(options.aggregateExpansion === undefined ? {} : { aggregateExpansion: options.aggregateExpansion }),
    ...(options.predicatePairRecall === undefined ? {} : { predicatePairRecall: options.predicatePairRecall }),
    ...(options.eventRangeExecute === undefined ? {} : { eventRangeExecute: options.eventRangeExecute }),
    ...(options.keywordStem === undefined ? {} : { keywordStem: options.keywordStem }),
    ...(options.queryMorphology === undefined ? {} : { queryMorphology: options.queryMorphology }),
    ...(options.replyQueryGate === undefined ? {} : { replyQueryGate: options.replyQueryGate }),
    ...(options.turnNeighbours === undefined ? {} : { turnNeighbours: options.turnNeighbours }),
    ...(options.sessionSummaries === undefined ? {} : { sessionSummaries: options.sessionSummaries }),
    ...(options.gistBlend === undefined ? {} : { gistBlend: options.gistBlend }),
    ...(options.factSourceFusion === undefined ? {} : { factSourceFusion: options.factSourceFusion }),
    ...(options.factAugmentedKey === undefined ? {} : { factAugmentedKey: options.factAugmentedKey }),
    ...(options.supersessionDemotion === undefined ? {} : { supersessionDemotion: options.supersessionDemotion }),
    ...(options.echoDemotion === undefined ? {} : { echoDemotion: options.echoDemotion }),
    ...(options.supersessionOrder === undefined ? {} : { supersessionOrder: options.supersessionOrder }),
    ...(options.retrievalWeights ?? {}),
    ...(options.kindBoosts === undefined ? {} : { kindBoosts: options.kindBoosts })
  };
}

/**
 * How the BM25 leg is described on the report.
 *
 * An omitted `--lexical` used to print `off` and BE off. It is now the product default, so printing
 * `off` over an arm that ran WITH the leg would be a report under-describing its own run — the exact
 * failure the embedder label was fixed for. The default is READ FROM THE CONSTANT rather than spelled
 * here, so a report can never name a default the code no longer has.
 */
export function describeEvalLexical(options: RunOptions): string {
  if (options.lexical === undefined) {
    return `default(${DEFAULT_MEMORY_LEXICAL_LEG ? "on" : "off"})`;
  }
  return options.lexical ? "on" : "off";
}

/**
 * How the embedding leg is described on the report, resolved rather than echoed.
 *
 * An omitted `--embedder` used to print `off` and BE off. It is now the product default, so printing
 * the flag back would name an arm nobody ran: on a credentialled process the default is a real Vertex
 * embedder and on a bare one it is nothing. Both cases must be legible from the report alone, so the
 * label carries what actually resolved — `default(vertex-embedder:text-embedding-004)` or
 * `default(none)` — never merely `default`.
 */
export function describeEvalEmbedder(options: RunOptions): string {
  if (options.embedder !== undefined) {
    const resolved = resolveEvalEmbedderOnce(options.embedder);
    return resolved === null || resolved === undefined ? "off" : (resolved.id ?? options.embedder);
  }
  // The default arm's embedder does NOT come from this file — it comes from the process registry the
  // store consults. Asking our own `--embedder` resolver would answer `undefined` and print
  // `default(none)` over a run whose every vector came from a live model, which is a report
  // under-describing its own arm: the exact failure this label exists to prevent.
  return `default(${resolveDefaultMemoryEmbedder()?.id ?? "none"})`;
}

/**
 * `--lexical`'s parser MOVED to `memory-eval-flags.ts` and is re-exported here so every existing
 * import keeps working.
 *
 * The docstring it carried made the argument that finished the move: *"two copies of a flag parser is
 * how one CLI ends up measuring a configuration the other cannot express."* That was true of
 * `strategyFlag`, which both CLIs carried a copy of, and it was true of the whole ARM: neither CLI
 * could set `joinCompletion`, so a −0.2005 regression had no switch in the harness that measures it.
 * Both CLIs now parse the arm through `armFlags`, once.
 */
export { lexicalFlag } from "./memory-eval-flags.js";

export async function loadJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

/** Live-embedder fail-soft counter. A non-zero count means the arm ran on lexical fallback vectors. */
export const evalEmbedderFallbacks: EvalEmbedderFallbacks = { count: 0, reasons: [] };

/**
 * One embedder per PROCESS, not one per dataset.
 *
 * `rankerFor` builds a store per dataset — 500 of them on LongMemEval `s` — and a fresh live embedder
 * per store would mint 500 token sources and 500 empty caches, re-embedding every repeated text. The
 * memo also makes `describeEvalEmbedder` free: the label reads the same instance the stores got, so
 * the report cannot name an embedder the run did not use.
 */
let embedderMemo: { readonly key: string; readonly value: MemoryEmbedder | null | undefined } | undefined;
function resolveEvalEmbedderOnce(name: string | undefined): MemoryEmbedder | null | undefined {
  const key = name ?? "\u0000default";
  if (embedderMemo?.key !== key) {
    embedderMemo = { key, value: resolveEvalEmbedder(name, evalEmbedderFallbacks) };
  }
  return embedderMemo.value;
}

/**
 * The store configuration for one arm, stated ONCE.
 *
 * Both lanes that build a store — the dataset lane here and the held-out lane in the CLI — read this
 * function, because two copies of "which legs are on" is precisely how an arm ends up measuring a
 * configuration different from the one its report names.
 *
 * `embedder` is passed through with its THREE meanings intact: an embedder (a named arm), `null`
 * (`--embedder off`, explicitly disabling any process default) and absent (the product default). The
 * third case must reach the store as an ABSENT key, not as `undefined` written into the object, so
 * the harness's default arm is byte-identically the store a shipping caller constructs.
 */
export function evalStoreOptions(options: RunOptions): NonNullable<ConstructorParameters<typeof InMemoryMemoryStore>[0]> {
  const embedder = options.embedder === undefined ? undefined : resolveEvalEmbedderOnce(options.embedder);
  return {
    ...(options.graph ? { graph: true as const } : {}),
    // THREE meanings, exactly as `embedder` has three: `true` (a named arm), `false` (`--lexical off`,
    // explicitly disabling the default) and absent (the product default). The third must reach the
    // store as an ABSENT KEY — writing `lexical: undefined` would still be a caller with an opinion
    // as far as a future resolver is concerned, and the harness's default arm has to be byte-identically
    // the store a shipping caller constructs.
    ...(options.lexical === undefined ? {} : { lexical: options.lexical }),
    ...(embedder !== undefined ? { embedder } : {}),
    // Same tri-state, same reason: `DEFAULT_EMBEDDING_WEIGHT` is applied INSIDE the store
    // (`options.weight ?? DEFAULT_EMBEDDING_WEIGHT`), so an absent key is the product's own weight and
    // an explicit key is an arm. Reachable from the CLI so §4.1's column stops requiring a second
    // worktree with an edited constant to reproduce.
    ...(options.embeddingWeight === undefined ? {} : { embeddingWeight: options.embeddingWeight })
  };
}

/** Build a store for one dataset, ingest it through the real write path, return a ranker over it. */
export async function rankerFor(dataset: MemoryEvalDataset, options: RunOptions) {
  const { store, release } = await createEvalStore(options);
  const workspaceId = `eval-${dataset.corpusScopeKey ?? dataset.split}`;
  const ingest = await ingestCorpus(store, dataset.corpus, {
    scope: "workspace",
    workspaceId,
    runId: options.runId
  });
  return {
    store,
    ingest,
    release,
    ranker: memoryStoreRanker(store, {
      label: systemUnderTest(options),
      query: {
        scopes: ["workspace" as const],
        workspaceId,
        retrieval: evalRetrievalPolicy(options)
      },
      ...(options.contextK === undefined ? {} : { headLimit: options.contextK })
    })
  };
}

/**
 * The three arms of a retrieval lane, as raw per-question results.
 *
 * EXPORTED so the resumable runner (`memory-eval-resume.ts`) can checkpoint them per shard and build
 * the merged report through the SAME `metricsFor` below. A second copy of the metric assembly is
 * exactly how a sharded run and a whole run stop being the same measurement.
 */
export interface Lanes {
  readonly sut: RetrievalQuestionResult[];
  readonly chance: RetrievalQuestionResult[];
  readonly ceiling: RetrievalQuestionResult[];
}

/** Assemble one lane's metric rows. Exported for the resumable runner; see {@link Lanes}. */
export function metricsFor(lanes: Lanes, cutoffs: readonly number[], granularity: "turn" | "session"): ReportMetric[] {
  const metrics: ReportMetric[] = [];
  for (const k of cutoffs) {
    const sut = aggregate(lanes.sut, granularity, k, "recallAll");
    if (sut.n === 0) {
      continue;
    }
    metrics.push({
      name: `recall_all@${k}`,
      value: sut.value,
      n: sut.n,
      byType: aggregateByType(lanes.sut, granularity, k, "recallAll")
    });
    // Both headline recall metrics carry their partition, not just one. `recall_all` had it and
    // `recall_any` did not, which meant a subgroup could move the wrong way under `recall_any` with
    // nothing in the report able to say so. `buildReport` now requires any breakdown present to sum
    // to its own headline, so these rows are checked rather than merely printed.
    const any = aggregate(lanes.sut, granularity, k, "recallAny");
    metrics.push({
      name: `recall_any@${k}`,
      value: any.value,
      n: any.n,
      byType: aggregateByType(lanes.sut, granularity, k, "recallAny")
    });
    const ndcg = aggregate(lanes.sut, granularity, k, "ndcgAny");
    metrics.push({ name: `ndcg_any@${k}`, value: ndcg.value, n: ndcg.n });
    const chance = aggregate(lanes.chance, granularity, k, "recallAll");
    metrics.push({ name: `[control] seeded-shuffle recall_all@${k}`, value: chance.value, n: chance.n });
    const ceiling = aggregate(lanes.ceiling, granularity, k, "recallAll");
    metrics.push({ name: `[ceiling] oracle recall_all@${k}`, value: ceiling.value, n: ceiling.n });
  }
  // The strategy-attribution rows. Emitted for EVERY run, including runs with strategies off, because
  // the partition is a pure function of the question text — that is what lets a before/after say which
  // law moved the number rather than only that it moved.
  for (const k of cutoffs) {
    const byStrategy = aggregateByStrategy(lanes.sut, granularity, k, "recallAll");
    if (byStrategy.length > 0) {
      metrics.push({
        name: `recall_all@${k} by selected strategy`,
        value: aggregate(lanes.sut, granularity, k, "recallAll").value,
        n: aggregate(lanes.sut, granularity, k, "recallAll").n,
        byType: byStrategy
      });
    }
  }
  const maxK = Math.max(...cutoffs);
  const mrr = aggregate(lanes.sut, granularity, maxK, "reciprocalRank");
  if (mrr.n > 0) {
    metrics.push({ name: `[ours, not upstream] MRR@${maxK}`, value: mrr.value, n: mrr.n });
  }
  return metrics;
}

/**
 * The upstream-compatible variant of `recall_all@k`, and the reason it differs from ours.
 *
 * MEASURED on LongMemEval: 51 of the 470 non-abstention questions produce ZERO evidence corpus ids
 * under upstream's own construction — every user turn in their answer session carries
 * `has_answer: false`, so `process_item_flat_index` renames "answer" to "noans" and
 * `correct_docs = [id for id in corpus_ids if "answer" in id]` comes back empty.
 *
 * Upstream then scores those questions with `recall_all = float(all([])) = 1.0` — vacuously true —
 * while `recall_any = float(any([])) = 0.0` and nDCG returns 0 because the ideal DCG is 0. Only
 * `_abs` ids are dropped by `print_retrieval_metrics.py`, so those 51 stay in the denominator and
 * contribute a free 1.0 each to the headline retrieval number.
 *
 * This harness EXCLUDES them from its own primary number, because a question with no findable
 * evidence cannot measure a retriever. Both numbers are reported: ours is the honest one, and the
 * upstream-compatible one is the only one that can be set beside a published LongMemEval figure.
 */
export function upstreamCompatibleMetrics(
  metrics: readonly ReportMetric[],
  vacuousCount: number
): readonly ReportMetric[] {
  if (vacuousCount <= 0) {
    return [];
  }
  const out: ReportMetric[] = [];
  for (const metric of metrics) {
    const match = /^recall_all@(\d+)$/.exec(metric.name);
    if (match === null) {
      continue;
    }
    const denominator = metric.n + vacuousCount;
    out.push({
      name: `[upstream-compatible] recall_all@${match[1]} (+${vacuousCount} vacuous-true)`,
      value: (metric.value * metric.n + vacuousCount) / denominator,
      n: denominator
    });
  }
  return out;
}

export interface RetrievalLaneMeta {
  readonly benchmarkId: string;
  readonly split: string;
  readonly source: string;
  readonly notes: readonly string[];
  readonly officialGrader: boolean;
  readonly sessionRollup: boolean;
}

/**
 * The grader provenance row for a retrieval lane, stated ONCE.
 *
 * EXTRACTED from the `buildReport` call below so the sharded/resumable runner
 * (`memory-eval-resume.ts`) puts the IDENTICAL provenance on its report. A second copy of a grader
 * claim is how a report ends up naming a grader the run did not use — and this particular claim has
 * already been wrong once (see the M6 downgrade below), so a divergent copy would be a downgrade
 * silently un-applied.
 */
export function retrievalGrader(officialGrader: boolean): BuildReportInput["grader"] {
  return officialGrader
    ? {
        // M6 (2026-07-28) — DOWNGRADED, with the reason on the row.
        //
        // The LoCoMo token-F1 port is labelled a substitute.
        // Its checked-in tests use synthetic inputs and hand-derived expectations.
        // That suite guards scoring behavior rather than testing corpus-wide parity.
        //
        // LongMemEval retrieval metrics have five hand-computed unit tests against
        // the rules in eval_utils.py. Hand-computed cases cannot detect a shared
        // misreading of the source, so the retrieval port is labelled a substitute.
        // The label matters for the retrieval numbers in §2 of the baseline.
        //
        // To verify parity, compare against outputs from upstream eval_utils.py
        // using invented inputs suitable for a checked-in differential test.
        kind: "labelled-substitute",
        name: "LongMemEval retrieval metrics, ported from eval_utils.py (NOT differentially tested)",
        source: "longmemeval/src/retrieval/eval_utils.py + run_retrieval.py:process_item_flat_index",
        deviations: [
          "Ported by reading the upstream Python, not pinned to its output. The port is covered by " +
            "five hand-computed unit tests, which cannot detect a shared misreading. Until a golden " +
            "vector generated by RUNNING eval_utils.py is committed, these numbers are our " +
            "implementation of LongMemEval's definitions rather than LongMemEval's own scorer.",
          "Corpus construction follows run_retrieval.py:process_item_flat_index (user turns only, " +
            "1-based all-turn ids, answer/noans rename) and is covered by the same caveat."
        ]
      }
    : {
        kind: "labelled-substitute",
        name: "turn-level retrieval metrics over LoCoMo evidence labels",
        source: "omega/packages/core/src/harness-os/memory-eval/metrics.ts",
        deviations: [
          "LoCoMo publishes NO retrieval task and no corpus construction. These numbers are not " +
            "comparable to any published LoCoMo figure. The metric definitions are LongMemEval's."
        ]
      };
}

export interface RetrievalLaneOutcome {
  readonly report: BenchmarkReport;
  /** Evidence IDs for the answering lane: the selected no-pad head, otherwise the full ranking. */
  readonly rankings: Map<string, readonly string[]>;
  readonly datasetsByQuestion: Map<string, MemoryEvalDataset>;
}

/** Retrieval lane over a set of datasets that share a benchmark id. */
export async function runRetrievalLane(
  datasets: readonly MemoryEvalDataset[],
  options: RunOptions,
  meta: RetrievalLaneMeta
): Promise<RetrievalLaneOutcome> {
  const startedAt = new Date().toISOString();
  const lanes: Lanes = { sut: [], chance: [], ceiling: [] };
  const rankings = new Map<string, readonly string[]>();
  const datasetsByQuestion = new Map<string, MemoryEvalDataset>();
  const skipReasons = new Map<string, number>();
  let available = 0;
  let lostWrites = 0;

  for (const dataset of datasets) {
    available += dataset.questions.length;
    const { ranker, ingest, release } = await rankerFor(dataset, options);
    lostWrites += ingest.lost.length;
    const runOpts = { cutoffs: options.cutoffs, sessionRollup: meta.sessionRollup };
    const sut = await runRetrieval(ranker, dataset, runOpts);
    await release();
    const chance = await runRetrieval(shuffleRanker(20260728), dataset, runOpts);
    const ceiling = await runRetrieval(oracleRanker(), dataset, runOpts);
    lanes.sut.push(...sut.results);
    lanes.chance.push(...chance.results);
    lanes.ceiling.push(...ceiling.results);
    for (const ranking of sut.rankings) {
      rankings.set(ranking.questionId, Object.hasOwn(ranking, "answerIds") ? ranking.answerIds! : ranking.rankedIds);
      datasetsByQuestion.set(ranking.questionId, dataset);
    }
    for (const skip of sut.skipped) {
      skipReasons.set(skip.reason, (skipReasons.get(skip.reason) ?? 0) + 1);
    }
  }

  const scored = lanes.sut.filter((entry) => entry.granularity === "turn").length;
  const notes = [...meta.notes];
  if (lostWrites > 0) {
    notes.push(`WARNING: ${lostWrites} corpus items were accepted by put() but were not readable back.`);
  }
  const primaryMetrics = metricsFor(lanes, options.cutoffs, "turn");
  const vacuous = skipReasons.get("no usable evidence labels in source data") ?? 0;
  const upstreamVariant = meta.officialGrader ? upstreamCompatibleMetrics(primaryMetrics, vacuous) : [];
  if (upstreamVariant.length > 0) {
    notes.push(
      `${vacuous} non-abstention questions produce ZERO evidence corpus ids under upstream's own ` +
        "construction. Upstream keeps them in the denominator and scores each recall_all = " +
        "float(all([])) = 1.0, vacuously true. Our primary number excludes them; the " +
        "[upstream-compatible] rows add them back at 1.0 so the figure can sit beside a published one."
    );
  }
  return {
    rankings,
    datasetsByQuestion,
    report: buildReport({
      benchmarkId: meta.benchmarkId,
      split: meta.split,
      source: meta.source,
      granularity: datasets[0]?.granularity ?? "turn",
      systemUnderTest: systemUnderTest(options),
      grader: retrievalGrader(meta.officialGrader),
      denominator: {
        scored,
        available,
        exclusions: [...skipReasons.entries()].map(([reason, count]) => ({ reason, count }))
      },
      metrics: [...primaryMetrics, ...upstreamVariant],
      startedAt,
      finishedAt: new Date().toISOString(),
      notes
    })
  };
}

/** Load whatever is present on disk. A missing dataset throws; it is never faked. */
export async function loadBenchmarks(
  options: RunOptions,
  which: { readonly locomo: boolean; readonly longmemeval: boolean; readonly longMemEvalSplit: string }
): Promise<{
  readonly locomo: readonly MemoryEvalDataset[];
  readonly longmemeval: readonly MemoryEvalDataset[];
  readonly sources: Readonly<Record<string, string>>;
}> {
  const sources: Record<string, string> = {};
  let locomo: readonly MemoryEvalDataset[] = [];
  let longmemeval: readonly MemoryEvalDataset[] = [];

  if (which.locomo) {
    const file = path.join(options.datasetRoot, "locomo", "data", "locomo10.json");
    sources.locomo = file;
    locomo = buildLocomoDatasets(await loadJson(file), { source: file });
  }
  if (which.longmemeval) {
    const file = path.join(options.datasetRoot, "longmemeval", "data", `longmemeval_${which.longMemEvalSplit}.json`);
    sources.longmemeval = file;
    longmemeval = buildLongMemEvalDatasets(await loadJson(file), {
      source: file,
      split: which.longMemEvalSplit,
      granularity: "turn"
    });
  }
  return { locomo, longmemeval, sources };
}

/**
 * Trim to at most `limit` questions in total, STRATIFIED BY QUESTION TYPE.
 *
 * Two failure modes this avoids, both of which produce a number that reads like a benchmark result
 * and is not one:
 *
 *   1. A prefix (`questions.slice(0, limit)`) draws every sampled LoCoMo question from the first
 *      conversation. A subsample of one conversation is a report about that conversation.
 *   2. A plain round-robin across DATASETS is not enough for LongMemEval, where every question is
 *      its own dataset and the source file is grouped by question type — round-robin then degenerates
 *      to file order and the whole sample lands in one type. Measured: the first 30 questions of
 *      `longmemeval_oracle.json` are all `temporal-reasoning`.
 *
 * So the walk is: round-robin across TYPES, and within a type round-robin across the DATASETS that
 * hold it, then by depth. The sample is spread over both axes that matter, and neither axis can
 * silently collapse the other. Both spreads are asserted by tests.
 */
export function limitDatasets(
  datasets: readonly MemoryEvalDataset[],
  limit: number | undefined
): readonly MemoryEvalDataset[] {
  if (limit === undefined) {
    return datasets;
  }
  // type -> datasetIndex -> that dataset's questions of that type, in order.
  const buckets = new Map<string, Map<number, MemoryEvalDataset["questions"][number][]>>();
  datasets.forEach((dataset, datasetIndex) => {
    for (const question of dataset.questions) {
      const byDataset = buckets.get(question.questionType) ?? new Map<number, typeof dataset.questions[number][]>();
      const list = byDataset.get(datasetIndex) ?? [];
      list.push(question);
      byDataset.set(datasetIndex, list);
      buckets.set(question.questionType, byDataset);
    }
  });
  const types = [...buckets.keys()].sort();
  /** Per type: which dataset to draw from next, and how deep into each we already are. */
  const typeCursor = new Map<string, { datasetPos: number; depth: Map<number, number> }>(
    types.map((type) => [type, { datasetPos: 0, depth: new Map<number, number>() }])
  );
  const perDataset = datasets.map<MemoryEvalDataset["questions"][number][]>(() => []);
  let total = 0;
  let progressed = true;
  while (total < limit && progressed) {
    progressed = false;
    for (const type of types) {
      if (total >= limit) {
        break;
      }
      const byDataset = buckets.get(type);
      const cursor = typeCursor.get(type);
      if (byDataset === undefined || cursor === undefined) {
        continue;
      }
      const datasetIndices = [...byDataset.keys()].sort((a, b) => a - b);
      // Walk the datasets holding this type until one still has an unused question.
      for (let attempt = 0; attempt < datasetIndices.length; attempt += 1) {
        const datasetIndex = datasetIndices[(cursor.datasetPos + attempt) % datasetIndices.length] as number;
        const depth = cursor.depth.get(datasetIndex) ?? 0;
        const question = byDataset.get(datasetIndex)?.[depth];
        if (question === undefined) {
          continue;
        }
        cursor.depth.set(datasetIndex, depth + 1);
        cursor.datasetPos = (cursor.datasetPos + attempt + 1) % datasetIndices.length;
        (perDataset[datasetIndex] as MemoryEvalDataset["questions"][number][]).push(question);
        total += 1;
        progressed = true;
        break;
      }
    }
  }
  return datasets
    .map((dataset, index) => ({ ...dataset, questions: perDataset[index] ?? [] }))
    .filter((dataset) => dataset.questions.length > 0);
}
