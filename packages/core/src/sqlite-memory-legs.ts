import {
  admittedMemoryRecords,
  searchAdmittedMemory,
  type MemoryStoreWriteGateOption,
  type MemoryStoreWriteGateOptions
} from "@omega/memory/stores";
import {
  resolveMemoryLexicalSearchOptions,
  resolveStoreLexicalRecall,
  resolveStoreSelector,
  type MemoryLexicalRecall,
  type MemoryLexicalRecallOptions,
  type MemorySelector
} from "@omega/memory/machinery";
import type { MemoryStore, MemoryTenancyOptions } from "@omega/memory/stores";
import type { SqliteStoreOptions } from "./sqlite.js";
import type { MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

/**
 * Options for `SqliteMemoryStore.open`: the SQLite options, the write gate `put` runs (`writeGate`, as on every record store),
 * the two retrieval options this store reads, and the `tenancy` every store takes. It has no embedder, so it has no
 * embedding, graph or gist leg; use `SqliteVectorMemoryStore` for those.
 */
export interface SqliteMemoryStoreOptions extends SqliteStoreOptions, MemoryTenancyOptions, MemoryStoreWriteGateOptions {
  /**
   * Turns on the BM25 leg, as on the other stores: `true` for the standard Okapi parameters, an options
   * object to tune them, `false` or `null` for off. Omitted takes the product default, which is off.
   */
  readonly lexical?: boolean | MemoryLexicalRecallOptions | null;
  /**
   * The answer-time selector, called only by a search that sets `retrieval.answerTimeSelection: true`.
   * Omitted takes the process default selector, when one is installed; `null` turns selection off.
   */
  readonly selector?: MemorySelector | null;
  /**
   * The most rows one search ranks from each of its three candidate lists (see the Stores page): the best BM25 matches of the query text, the most recently updated rows and the most
   * important rows, among the rows the scope, identity and kind filters admit. A search whose filters admit no more
   * than this many rows reads them all, so its ranking is the unbounded ranking. A positive integer; `null` turns the
   * bound off. Omitted takes the default, 2000. At most 4 x this limit + 1 rows are read in all. Read as own data only.
   */
  readonly recallCandidateLimit?: number | null;
}

/** The candidate bound a store opened without `recallCandidateLimit` uses. */
export const DEFAULT_SQLITE_RECALL_CANDIDATE_LIMIT = 2000;

/** The legs one `SqliteMemoryStore` resolved when it was opened, and the write gate its `put` runs. */
export interface SqliteMemoryLegs {
  readonly lexical?: MemoryLexicalRecall;
  readonly selector?: MemorySelector;
  /** `selector: null` at open: a per-search selector must not override it. */
  readonly selectionOff?: true;
  readonly writeGate?: MemoryStoreWriteGateOption;
  /** The resolved candidate bound; `Infinity` is unbounded. */
  readonly candidateLimit?: number;
}

/** Resolve the options into the store's legs, each through the same resolver the other stores use. */
export function sqliteMemoryLegs(options: SqliteMemoryStoreOptions): SqliteMemoryLegs {
  const limitOption = Object.getOwnPropertyDescriptor(options, "recallCandidateLimit");
  const given: unknown = limitOption !== undefined && Object.hasOwn(limitOption, "value") ? limitOption.value : undefined;
  const candidateLimit = given === null ? Infinity
    : typeof given === "number" && Number.isInteger(given) && given > 0 ? given : DEFAULT_SQLITE_RECALL_CANDIDATE_LIMIT;
  const lexical = resolveStoreLexicalRecall(options.lexical);
  const selector = resolveStoreSelector(options.selector); const seqOption = Object.getOwnPropertyDescriptor(options, "ingestSeq"), ingestSeq = seqOption !== undefined && Object.hasOwn(seqOption, "value") && seqOption.value === true;
  return {
    candidateLimit, ...(ingestSeq ? { ingestSeq: true as const } : {}),
    ...(lexical !== undefined ? { lexical } : {}),
    ...(selector !== undefined ? { selector } : {}),
    ...(options.selector === null ? { selectionOff: true as const } : {}),
    ...(options.writeGate !== undefined ? { writeGate: options.writeGate } : {})
  };
}

/** Rank the rows one search loaded, with the store's legs, through the law every store shares. */
export async function searchSqliteMemory(
  rows: MemoryRecord[],
  query: MemoryQuery,
  legs: SqliteMemoryLegs,
  selection?: Parameters<MemoryStore["search"]>[1],
  reload?: () => Promise<readonly MemoryRecord[]>
): Promise<MemorySearchResult[]> {
  const admitted = admittedMemoryRecords(rows, query);
  const lexical = resolveMemoryLexicalSearchOptions(legs.lexical, query, rows, admitted);
  return searchAdmittedMemory(rows, admitted, query, {
    lexical, selector: legs.selectionOff ? undefined : legs.selector,
    selection: legs.selectionOff ? undefined : selection, reload
  });
}

// ---- the opt-in ingest sequence, declared at the end so that no line above moves ----

export interface SqliteMemoryStoreOptions {
  /**
   * Opt-in monotonic ingest sequence stamping on `put()` (`metadata.ingestSeq`, 1-based positive
   * safe integer). Own data `true` only (no getter calls). Default `false` leaves stored records
   * and snapshot fingerprints byte-identical.
   * @default false
   */
  readonly ingestSeq?: boolean;
}

export interface SqliteMemoryLegs {
  /** Opt-in monotonic `metadata.ingestSeq` stamping on `put()`. */
  readonly ingestSeq?: true;
}
