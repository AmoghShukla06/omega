import { createMemoryGraphIndex } from "./graph/index.js";
import type { MemoryGraphIndex } from "./graph/index.js";
import { memoryRecordGraphSource } from "./graph/index.js"; import { memoryRecordIdTieBreak } from "./rank/tie-break.js";
import {
  DEFAULT_GRAPH_DEPTH,
  DEFAULT_GRAPH_MAX_ENTITY_SHARE,
  DEFAULT_GRAPH_MIN_ENTITY_SUPPORT,
  DEFAULT_GRAPH_WEIGHT,
  type MemoryGraphEventHit,
  type MemoryGraphExtractor,
  type MemoryGraphSpecificityPolicy
} from "./graph/index.js";
import type { JsonValue, MemoryQuery, MemoryRecord } from "./types.js";

/**
 * ASSOCIATIVE retrieval support for the runtime `MemoryStore` — the third representation.
 *
 * `stores/memory.ts` already ranks a record two ways: LEXICALLY (token/entity overlap with the query) and
 * SEMANTICALLY (`embedding.ts`, cosine against an injected embedder). Both are similarity
 * measures over ONE record at a time, so both share a blind spot: a memory that answers the query
 * only in combination with another memory is unreachable. Ask "what depends on the Vega cluster?"
 * and a store holding "Vega Cluster runs the nightly ETL job" and "the nightly ETL job feeds the
 * pricing model" returns the first and never the second — the joining fact lives in a DIFFERENT
 * record, and no embedding of either record recovers it.
 *
 * This module supplies the missing component by reusing the graph projection that already exists at
 * `harness-os/memory-graph` (entities, typed relations, order-independent entity resolution,
 * seed-and-expand traversal). It is the COMPOSITION, not a second graph: no extraction, traversal,
 * or scoring logic is reimplemented here.
 *
 * ## Shape
 *
 * Deliberately identical to `embedding.ts`: the store resolves an options bag once per
 * `search()` (the only async part), and the synchronous `searchMemoryRecords` scorer adds a weighted
 * component to the lexical score. Absent a graph, every path is byte-identical to what it was.
 *
 * ## Governance is inherited, never reimplemented
 *
 * The one rule that makes this safe to bolt onto a governed store:
 *
 *   **the graph is gated by the query's own admitted set, not by the store's contents.**
 *
 * `resolveMemoryGraphSearchOptions` takes the records that already passed the caller's scope/expiry
 * filter and builds the traversal's visibility gate from exactly those ids. Consequences, all of
 * which fall out of the existing `MemoryGraphVisibility` contract rather than new code here:
 *
 *  - A record outside the query's scopes cannot be returned — and, more importantly, cannot be
 *    TRAVERSED THROUGH, so it cannot act as a hidden bridge between two admitted records. Without
 *    this, a workspace-scoped memory from another project could silently re-rank this project's
 *    recall: a cross-scope influence leak with no cross-scope read.
 *  - A deleted or expired record stops contributing the moment it stops being admitted. Deletion is
 *    inherited from the store; the graph never implements its own.
 *  - The component can only ever RE-RANK the admitted set. It can never widen it.
 *
 * ## Selection: association contributes when it has something to say, and stands down otherwise
 *
 * MEASURED (LongMemEval `s`, n=419, one harness): with association applied to every query,
 * `recall_all@10` is 0.5346; with the whole leg switched off it is 0.5895. Turning off the component
 * we sell was worth 5.5 points, and the reason was mechanical rather than conceptual.
 *
 * The model-free extractor cannot distinguish a proper noun from a capitalized sentence-initial
 * function word, so a chat corpus projects entities like `quoted:and` (mentioned by 158 of 273
 * memories in its haystack), `proper:can` (105 of 243) and `proper:how` (84 of 246). A question
 * beginning "How did I…" seeded `proper:how`, every memory mentioning it scored a full-strength
 * hop-0 hit, and the component ADDED a constant (weight 4) to a third of the corpus. That does not
 * re-rank a candidate set — it quantizes it. Across the first 40 non-abstention questions the MEDIAN
 * haystack had 96.1% of its memories receiving some graph term, so the fine-grained lexical ordering
 * survived only as a tie-break INSIDE a coarse step function, and a direct answer the extractor had
 * attached no query entity to fell below every coincidence.
 *
 * The fix is not a smaller weight; a smaller constant on a third of the corpus is the same defect
 * quieter. It is a SELECTION rule, `MemoryGraphSpecificityPolicy`, applied inside the traversal: an
 * entity mentioned by more than a small share of the ADMITTED set is not a bridge, so it cannot
 * seed, cannot be traversed through, and cannot reach a memory. A query whose entities are all
 * common expands to nothing and this module returns `undefined`, which restores the lexical ranking
 * exactly. A query that names something rare still gets the full walk.
 *
 * MEASURED, same harness and same denominators, the selection rule ON and NOTHING else changed:
 * `recall_all@10` 0.6229 — 8.8 points above always-on association and 3.3 points above switching the
 * leg off. That is the whole of the recall result and none of the multi-hop one: the same arm still
 * scored 0/2 on the held-out graph-join items. Standing down where association is a coincidence does
 * not, by itself, make association WIN where it is real; that took the separate re-admission
 * correction in `memory.ts:combineWithGraphScore`, which is what moves graph-join 0/2 to 2/2.
 * Both halves, with their arms and denominators, are in `docs/memory/10-graph-selection.md`.
 *
 * ## Determinism
 *
 * The default extractor is model-free and pure, so graph-boosted recall stays reproducible. An LLM
 * extractor may be injected via {@link MemoryGraphRecallOptions.extractor}; that is a caller's
 * explicit trade of determinism for recall, never the default.
 */

/** Options threaded into the (still-synchronous) `searchMemoryRecords` scorer. */
export interface MemoryGraphSearchOptions {
  /**
   * Record id -> the traversal hit that reached it. Already intersected with the admitted set, so a
   * key that is not a live, in-scope record cannot appear.
   */
  readonly hits: ReadonlyMap<string, MemoryGraphEventHit>;
  /**
   * Weight on the graph proximity before it is added to the lexical score.
   *
   * @default 4
   */
  readonly weight?: number;
  /** Normalised entity names the query named that the index knows. Empty means no graph walk ran. */
  readonly seedEntities: readonly string[];
  /** Extractor identity, recorded in diagnostics so a ranking says how it was produced. */
  readonly extractorId?: string;
  /**
   * How many entities the query named that the specificity rule withheld as too common to carry an association.
   * It is copied into the result signals, so a ranking can tell "the graph found nothing" from "the graph found
   * only common entities and did not expand".
   */
  readonly withheldEntityCount?: number;
}

/** Construction options for the store-level graph index. */
export interface MemoryGraphRecallOptions {
  /**
   * The entity extractor. Defaults to the built-in extractor, which calls no model; a model-based extractor
   * trades reproducibility for recall.
   */
  readonly extractor?: MemoryGraphExtractor;
  /**
   * Weight on the graph proximity before it is added to the score.
   *
   * @default 4
   */
  readonly weight?: number;
  /**
   * How many hops the walk takes. Two is the first depth that links one record to another through a shared
   * entity.
   *
   * @default 2
   */
  readonly depth?: number;
  /**
   * When an entity is specific enough to carry an association. When omitted, the default
   * `MemoryGraphSpecificityPolicy` applies; `false` expands through every entity, which lets common entities
   * lift most records by the same amount.
   */
  readonly specificity?: MemoryGraphSpecificityPolicy | false;
}

/**
 * The store-side handle: an incrementally maintained projection plus the resolved-per-search config.
 *
 * Held in a side field by the store exactly like the embedding index — never serialized, so enabling
 * association leaves snapshot and consolidation fingerprints untouched.
 */
export interface MemoryGraphRecall {
  readonly index: MemoryGraphIndex;
  readonly weight: number | undefined;
  readonly depth: number | undefined;
  readonly specificity: MemoryGraphSpecificityPolicy | false | undefined;
}

/** Build the store-side handle. */
export function createMemoryGraphRecall(options: MemoryGraphRecallOptions = {}): MemoryGraphRecall {
  return {
    index: createMemoryGraphIndex(options.extractor !== undefined ? { extractor: options.extractor } : {}),
    weight: options.weight,
    depth: options.depth,
    specificity: options.specificity
  };
}

/**
 * Resolve the graph component for ONE search, or `undefined` when it cannot contribute.
 *
 * Returns `undefined` (preserving byte-identical behavior) when there is no graph, for literal exact
 * lookup, for an empty query, or when the query names nothing the index knows — the same
 * bail-out discipline `resolveMemoryEmbeddingSearchOptions` follows.
 *
 * @param recall    the store's projection handle, or `undefined` when association is off.
 * @param query     the search query. `retrieval.mode === "exact"` bypasses association entirely.
 * @param records   every record the store holds. Ingested into the projection (idempotent by id).
 * @param admitted  the records that passed the caller's scope/expiry filter. THE AUTHORITY GATE:
 *                  traversal may neither see nor pass through anything outside this set.
 * @param overrides OPTIONAL per-search traversal knobs from a named retrieval strategy (the
 *                  `relational` law walks one hop further and weights association higher). Strictly
 *                  RANKING knobs: `depth` changes how far the walk goes INSIDE the admitted set and
 *                  `weight` changes how much proximity counts. Neither can reach the visibility gate
 *                  built below, so no strategy can traverse a record the caller may not read.
 */
export async function resolveMemoryGraphSearchOptions(
  recall: MemoryGraphRecall | undefined,
  query: MemoryQuery,
  records: readonly MemoryRecord[],
  admitted: readonly MemoryRecord[],
  overrides?: { readonly depth?: number; readonly weight?: number }
): Promise<MemoryGraphSearchOptions | undefined> {
  if (recall === undefined || query.retrieval?.mode === "exact") {
    return undefined;
  }
  const text = query.text.trim();
  if (text.length === 0 || admitted.length === 0) {
    return undefined;
  }

  // Incremental: `ingest` is idempotent by source id, so handing it only the unseen records keeps a
  // search O(new text) rather than O(store). Records already projected are skipped.
  const unseen = records
    .filter((record) => !recall.index.has(record.id))
    .map((record) => memoryRecordGraphSource(record));
  if (unseen.length > 0) {
    await recall.index.ingest(unseen);
  }

  // The authority gate. Built from the ADMITTED ids, so scope, expiry and deletion all reach the
  // traversal without this module knowing what any of them are.
  const admittedIds = new Set(admitted.map((record) => record.id));
  const depth = overrides?.depth ?? recall.depth;
  const expansion = await recall.index.expand(text, {
    visibility: { isVisible: (id) => admittedIds.has(id) },
    tieBreak: memoryRecordIdTieBreak(admitted, memoryQueryTieBreakOptions(query)), // equal event scores: by what the records are, not their ids
    ...(depth !== undefined ? { depth } : {}),
    ...(recall.specificity !== undefined ? { specificity: recall.specificity } : {})
  });
  if (expansion.seedEntityIds.length === 0) {
    // THE STAND-DOWN. Either the query named nothing the index knows, or everything it named was too
    // common in the admitted set to be an association. The second case is the one that used to cost
    // recall: association contributed a flat bonus to a fifth of the corpus and the direct hit had to
    // out-score the pedestal to survive the top-k budget. Returning `undefined` restores the ranking
    // the lexical and semantic legs produced, byte for byte.
    return undefined;
  }

  // Intersect with the admitted set. The gate above already guarantees this, but the intersection is
  // kept as a hard structural backstop: a future traversal change cannot widen the candidate set
  // through this seam, because a non-admitted id has nowhere to land.
  const hits = new Map<string, MemoryGraphEventHit>();
  for (const hit of expansion.events) {
    if (admittedIds.has(hit.eventId)) {
      hits.set(hit.eventId, hit);
    }
  }
  if (hits.size === 0) {
    return undefined;
  }
  const weight = overrides?.weight ?? recall.weight;
  return {
    hits,
    seedEntities: expansion.queryEntities,
    extractorId: recall.index.summary().extractorId,
    ...(expansion.withheldEntityIds.length > 0 ? { withheldEntityCount: expansion.withheldEntityIds.length } : {}),
    ...(weight !== undefined ? { weight } : {})
  };
}

/**
 * Compute the association component for a single record.
 *
 * Returns the raw proximity in (0, 1] — 1 when the record itself mentions a seed entity — and the
 * weighted score to add to the lexical hybrid score.
 */
export function memoryGraphComponent(
  recordId: string,
  options: MemoryGraphSearchOptions
): { readonly proximity: number; readonly weighted: number; readonly hit?: MemoryGraphEventHit } {
  const hit = options.hits.get(recordId);
  if (hit === undefined) {
    return { proximity: 0, weighted: 0 };
  }
  const proximity = Math.max(0, hit.score);
  const weight = options.weight ?? DEFAULT_GRAPH_WEIGHT;
  return { proximity, weighted: proximity * weight, hit };
}

/** Diagnostics merged into `MemorySearchResult.signals` when association contributed. */
export function memoryGraphSignals(
  proximity: number,
  weighted: number,
  hit: MemoryGraphEventHit,
  options: MemoryGraphSearchOptions
): Record<string, JsonValue> {
  const signals: Record<string, JsonValue> = {
    graphProximity: Number(proximity.toFixed(6)),
    graphScore: Number(weighted.toFixed(6)),
    graphWeight: options.weight ?? DEFAULT_GRAPH_WEIGHT,
    // The two fields that make an associative hit auditable: how far away it was, and through what.
    graphHops: hit.hops,
    graphViaEntity: hit.viaEntityId,
    graphSeedEntities: [...options.seedEntities]
  };
  if (options.extractorId !== undefined) {
    signals.graphExtractorId = options.extractorId;
  }
  if (options.withheldEntityCount !== undefined) {
    signals.graphWithheldEntities = options.withheldEntityCount;
  }
  return signals;
}

/** A short human-readable phrase appended to a result reason when association contributed. */
export function memoryGraphReasonSuffix(hit: MemoryGraphEventHit): string {
  return hit.hops === 0
    ? ` Mentions "${entityLabel(hit.viaEntityId)}" from the query.`
    : ` Associated with the query ${hit.hops} hop${hit.hops === 1 ? "" : "s"} away via "${entityLabel(hit.viaEntityId)}".`;
}

/** `ent:<kind>:<name>` -> `<name>`, for a reason string a human reads. */
function entityLabel(entityId: string): string {
  const parts = entityId.split(":");
  return parts.length > 2 ? parts.slice(2).join(":") : entityId;
}

export { DEFAULT_GRAPH_DEPTH, DEFAULT_GRAPH_WEIGHT };

// the opt-in ingestSeq tie-break read from the query; imported at the end so that no line above moves (the docs cite this file by line).
import { memoryQueryTieBreakOptions } from "./rank/tie-break.js";
