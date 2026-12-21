import {
  admittedMemoryRecords, memoryCallId, memoryCallerMayDeleteId, memoryCallerList, memoryCallerQuery, memoryCallerRecord, memoryAdministratorRecord, memoryOperationActor, memoryVectorSearchRequest, resolveMemoryTenancy, type MemoryTenancy,
  createMemoryRecord,
  resolveMemoryRetrievalPlan,
  MemoryGistCache,
  searchAdmittedMemory,
  type MemoryConnectorDescriptor,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryStoreMutationOptions, type MemoryDeleteOptions, type MemoryListOptions
} from "../stores/memory.js";
import {
  applyBoundedLiveWindow,
  validateBoundedLivePageOptions,
  type MemoryBoundedLiveOrder
} from "../stores/bounded-find-live.js";
import { declareMemoryStoreWriteGate } from "../internal/declare-store-write-gate.js";
import { embedTextsBatched, memoryRecordEmbeddingText, type MemoryEmbedder } from "../embedding.js";
import { resolveStoreEmbedder } from "../memory-embedding-default.js";
import { createMemoryGraphRecall, resolveMemoryGraphSearchOptions, type MemoryGraphRecall } from "../memory-graph-recall.js";
import { resolveMemoryLexicalSearchOptions } from "../memory-lexical-recall.js";
import { resolveStoreLexicalRecall } from "../memory-lexical-default.js";
import { resolveStoreSelector } from "../memory-selection-default.js";
import type { MemorySelector } from "../memory-selection.js";
import { resolveMemoryVectorSearchOptions, type MemoryVectorSearchRequest, type MemoryVectorSearchResponse, type MemoryVectorSource } from "../memory-vector-capability.js";
import { createPsqlBridge, isSessionPerQueryClient, type PgVectorQueryClient, type PsqlBridgeOptions } from "./memory-pgvector-client.js";
import { pgVectorAdmissionFilter, pgVectorAdmissionPredicate, readPgVectorCandidates, writePgVectorTerms } from "./memory-pgvector-candidates.js";
import {
  pgVectorSupportsIterativeScan,
  readPgVectorExtensionVersion,
  // A scan-wrapped read; after one fails it sends ROLLBACK through the client, so a reused session stays usable.
  readWithPgVectorScanSettings,
  resolvePgVectorScanOptions,
  type PgVectorScanSettings
} from "./memory-pgvector-scan.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";
/**
 * THE FIRST EXTERNAL MEMORY BACKEND: records and their vectors in PostgreSQL, vectors served by pgvector.
 *
 * ## What this repairs, in the order it bites
 *
 * 1. **Vectors did not survive a restart.** The embedding leg held its vectors in a process-lifetime
 *    `Map`, so every process start re-embedded the corpus. Measured against real Vertex that is
 *    ~39.8 minutes per restart at 100k records and ~6.6 hours at 1M — per replica, per deploy. This
 *    store writes vectors to a table, so a restart costs one `SELECT`.
 * 2. **The one persistent backend we shipped lost three of four legs.** `SqliteMemoryStore` takes no
 *    embedder, so it has no embedding, graph or gist leg (since 2026-10-03 it takes the BM25 leg and
 *    a selector). A user who chose persistence lost the legs the system wins with. This store takes
 *    the identical {@link MemoryStoreEmbeddingOptions} the in-memory and file stores take, and ends
 *    its search in the ranking they run (`searchAdmittedMemory`), the gist leg and answer-time
 *    selection included.
 * 3. **`vectorSearch` was a decorative boolean.** It is now the presence of a real ANN table.
 *
 * ## Byte-identity, and the two things that would quietly destroy it
 *
 * The bar this store is held to is the one `SqliteMemoryStore` met: identical scores to
 * `InMemoryMemoryStore` on the same corpus, all four legs, multi-hop included. Choice (a) exists ONLY
 * to hold it and was measured going wrong first; (b) is the tenancy rule, and says where it bounds it:
 *
 * **(a) Scores are computed from `double precision[]`, never from the `vector` column.** pgvector's
 * `vector` type is float4. Round-tripping one JavaScript number through it is lossy —
 * `0.1234567890123456789` comes back `0.12345679` — so a cosine over `vector` disagrees with the
 * in-process cosine in the seventh significant digit, and the equivalence probe goes red. The exact
 * float64 vectors therefore live in `exact double precision[]`, and the `approx vector(n)` column
 * exists solely to be an ANN *index*. See {@link PgVectorRetrievalMode}.
 *
 * **(b) `search` loads only the rows the query may see.** The record read carries the query's scopes, the tenant
 * id each scope is keyed by, the organization and the kinds (`loadAdmissible`; in `ann` mode only candidates, see
 * `memory-pgvector-candidates.ts`), so another tenant's rows never leave the database; `admittedMemoryRecords`
 * still decides admission in process. BM25 statistics and the graph walk are computed over admitted records, so
 * the result matches the in-memory store over the same records. The BM25 index is built per search from the rows
 * that search read, so one tenant's search never adds or removes another tenant's postings. The graph index is
 * the store's own, kept across searches: it resolves entity names from every row any search of this store has
 * read, so on a SHARED table a name only another tenant wrote links this tenant's records once that tenant has
 * searched in the same process, and not before (an in-memory store holding every tenant's records links them
 * always). Scores and admission are unaffected; which records are associated can differ between processes.
 *
 * ## `embedder_id` IS A VERSION MARKER, and it used to be written and never read
 *
 * Every vector row has carried an `embedder_id` since the table was created, and until 2026-08-02
 * NOTHING read it: `storedVectorIds` selected every id and `vectorSearch` selected every admitted
 * row, both regardless of which embedder wrote them. So a deployment that changed its embedder — a
 * new model, a different dimensionality, or (the change that exposed this) a different `task_type`
 * scheme — kept serving the old vectors under the new query vector's cosine and ranked, confidently,
 * on comparisons between two spaces. `indexVectors` saw the rows as present and re-embedded nothing;
 * the store reported a warm index and returned scored results. **A mixed vector space produces no
 * error, no warning and no empty result — it produces a plausible wrong ranking**, which is why this
 * is a correctness defect on its own and not a consequence of the task-type work.
 *
 * Both reads now filter on the CURRENT embedder's id, which makes the column do the job its name
 * always claimed:
 *
 *  - `indexVectors` treats a row from another embedder as MISSING, so it re-embeds — the honest price
 *    of a space change, paid once, explicitly, at a moment the caller chose. `ON CONFLICT DO UPDATE`
 *    replaces the stale row rather than the `DO NOTHING` that would have discarded the new vector and
 *    returned a count of rows it did not write.
 *  - `vectorSearch` serves only rows in its own space. A store whose index has not been rebuilt gets
 *    no vector matches instead of wrong ones; the lexical, graph and BM25 legs are untouched, which
 *    is exactly the degradation the seam already documents for a backend that declines.
 *
 * An operator who cannot afford the re-embed keeps the old embedder id — for the Vertex adapter that
 * is `taskTypes: false`, which restores both the id and the request body byte-for-byte.
 *
 * ## What this store does NOT implement, stated rather than implied
 *
 * `MemoryStore` (put/search/list/delete) and {@link MemoryVectorSource}. It is deliberately NOT a
 * `MemoryConnector`: blocks, links, the operation log, projections and snapshots are seventeen further
 * methods that have nothing to do with the retrieval law, and implementing them badly to make an
 * `instanceof` check pass would be worse than not implementing them. `isMemoryConnector` returns
 * `false` for this store and that is the honest answer.
 */

/** How the store chooses which admitted records get a vector. */
export type PgVectorRetrievalMode =
  /**
   * Every admitted record's exact float64 vector, read from `exact double precision[]`. Results match
   * the in-process embedding leg. This is the default.
   */
  | "exact"
  /**
   * The top `annLimit` candidates get a vector (pgvector's HNSW index picks them once a query admits more
   * than `annMaxScanTuples` rows); the rest get none. A record outside the top `annLimit` scores as if it had
   * no embedding match, so rankings can differ from `exact`. `describe()` reports the mode.
   */
  | "ann";

/** PostgreSQL transport, table naming, vector dimensions and retrieval settings plus shared recall options. */
export interface PgVectorStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit it to run SQL through the `psql` command-line client, configured by `psql`. */
  readonly client?: PgVectorQueryClient;
  /**
   * Options for the `psql` command-line bridge that runs SQL when no `client` is supplied. Ignored when
   * `client` is supplied.
   */
  readonly psql?: PsqlBridgeOptions;
  /**
   * Table prefix: the store uses `<prefix>_records` and `<prefix>_vectors`, so two tenants can share a database
   * without sharing tables. The prefix is written into SQL as given and is not validated, so pass only a
   * trusted identifier.
   *
   * @default "omega_memory"
   */
  readonly tablePrefix?: string;
  /**
   * Embedding width. When set, `open` adds a fixed-width `vector` column and an HNSW index, which `ann` mode
   * needs. Without it, `ann` mode runs exact queries while `describe()` still reports `ann`. Set it before the
   * vectors table is first created: `open` creates tables only when they are missing.
   */
  readonly vectorDimensions?: number;
  /**
   * Which records a search reads and scores. `exact` reads and scores every record the query may see, so results
   * match `InMemoryMemoryStore`. `ann` reads candidates only: the `annLimit` nearest (by pgvector's HNSW index above
   * `annMaxScanTuples` admitted rows), scored with their vectors, the `annLimit` that share the most words with the
   * query, and records `indexVectors` has not indexed yet. Rankings can differ from `exact`. `ann` needs `vectorDimensions`.
   *
   * @default "exact"
   */
  readonly retrievalMode?: PgVectorRetrievalMode;
  /**
   * How many nearest candidates, and how many keyword candidates, an `ann`-mode search reads. Ignored in `exact` mode.
   *
   * @default 64
   */
  readonly annLimit?: number;
  /**
   * The most rows an `ann`-mode search compares with the query vector. A query that admits at most this many rows
   * gets its `annLimit` nearest by comparing every one of them, on any pgvector version. Above it the HNSW index
   * serves them, and on pgvector 0.8 or later this is also `hnsw.max_scan_tuples` for that statement's iterative
   * scan (`SET LOCAL`): the scan stops after visiting this many index tuples. Ignored in `exact` mode.
   *
   * @default 20000
   */
  readonly annMaxScanTuples?: number;
  /**
   * `hnsw.ef_search` for an `ann`-mode search through the HNSW index on pgvector before 0.8 (`SET LOCAL`, from 1 to
   * 1000): the index yields this many nearest rows of the whole table before the query's tenant filter, so a search
   * can get fewer than `annLimit` nearest candidates. When unset, it is 400, or `annLimit` up to 1000 when that is
   * larger; a value you set is used as given. Ignored on 0.8 or later and in `exact` mode.
   *
   * @default 400
   */
  readonly annEfSearch?: number;
}

/** Records per vector-write statement. See the chunking note in {@link PgVectorMemoryStore.indexVectors}. */
const VECTOR_WRITE_CHUNK = 200;

/** PostgreSQL/pgvector record and vector store with configurable embedding candidate retrieval. */
export class PgVectorMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "pgvector";

  private readonly client: PgVectorQueryClient;
  private readonly recordsTable: string;
  private readonly vectorsTable: string;
  private readonly mode: PgVectorRetrievalMode;
  private readonly annLimit: number;
  private readonly annScan: { readonly maxScanTuples: number; readonly efSearch: number };
  /** The `ann`-mode scan settings, from the `vector` extension's version read at `open`. */
  private scan?: PgVectorScanSettings;
  private readonly dimensions?: number;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();

  private constructor(client: PgVectorQueryClient, private readonly options: PgVectorStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    const prefix = ownField(options, "tablePrefix") ?? "omega_memory";
    this.recordsTable = `${prefix}_records`;
    this.vectorsTable = `${prefix}_vectors`;
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    this.annScan = resolvePgVectorScanOptions({
      annLimit: this.annLimit,
      ...(options.annMaxScanTuples !== undefined ? { annMaxScanTuples: options.annMaxScanTuples } : {}),
      ...(options.annEfSearch !== undefined ? { annEfSearch: options.annEfSearch } : {})
    });
    if (options.vectorDimensions !== undefined) {
      this.dimensions = options.vectorDimensions;
    }
    // The same four resolvers, in the same order, as `InMemoryMemoryStore`'s constructor. Omitted is
    // the process default and `null` is explicitly off, for every leg, because a persistent store that
    // read these options differently would be a different product wearing the same interface.
    const embedder = resolveStoreEmbedder(options.embedder);
    if (embedder !== undefined) {
      this.embedder = embedder;
    }
    if (options.embeddingWeight !== undefined) {
      this.embeddingWeight = options.embeddingWeight;
    }
    if (options.graph !== undefined && options.graph !== false) {
      this.graphRecall = createMemoryGraphRecall(options.graph === true ? {} : options.graph);
    }
    // The lexical (BM25) leg is resolved per search (see `search`): its index is built from the rows that search
    // read, so a search on a shared table never churns another tenant's postings.
    const selector = resolveStoreSelector(options.selector); this.selectionOff = options.selector === null;
    if (selector !== undefined) {
      this.selector = selector;
    }
  }

  /** Open a store, creating the schema if it is absent. */
  static async open(options: PgVectorStoreOptions = {}): Promise<PgVectorMemoryStore> {
    const client = ownField(options, "client") ?? createPsqlBridge(ownField(options, "psql") ?? {});
    const store = new PgVectorMemoryStore(client, options);
    await store.setupSchema();
    return store;
  }

  private async setupSchema(): Promise<void> {
    // `approx` is created ONLY when a width is known: an unconstrained `vector` column cannot carry an
    // HNSW index, so creating one would advertise ANN while serving a sequential scan.
    const approxColumn = this.dimensions !== undefined ? `, approx vector(${this.dimensions})` : "";
    // `record json`, NOT `jsonb`. `jsonb` normalises key order, so a record round-tripped through it
    // is semantically equal and textually different — invisible until something serializes the result,
    // which is precisely what the equivalence bar does. `seq` preserves INSERTION ORDER: a set-oriented
    // store has none of its own, and the in-memory store hands the scorer its records in insertion
    // order, so ordering by `id` would silently break ties differently.
    await this.client.query(`
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE TABLE IF NOT EXISTS ${this.recordsTable} (
        seq bigserial,
        id text PRIMARY KEY,
        scope text NOT NULL,
        record json NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${this.recordsTable}_scope ON ${this.recordsTable} (scope);
      ALTER TABLE ${this.recordsTable} ADD COLUMN IF NOT EXISTS terms text[];
      CREATE TABLE IF NOT EXISTS ${this.vectorsTable} (
        id text PRIMARY KEY,
        embedder_id text NOT NULL,
        exact double precision[] NOT NULL${approxColumn}
      );
    `);
    if (this.dimensions !== undefined) {
      await this.client.query(
        `CREATE INDEX IF NOT EXISTS ${this.vectorsTable}_hnsw ON ${this.vectorsTable} USING hnsw (approx vector_cosine_ops);
         CREATE INDEX IF NOT EXISTS ${this.recordsTable}_terms ON ${this.recordsTable} USING gin (terms);`
      );
    }
    if (this.readsCandidates()) {
      // The scan settings a filtered HNSW read may use depend on the server's pgvector (memory-pgvector-scan.ts).
      this.scan = {
        iterative: pgVectorSupportsIterativeScan(await readPgVectorExtensionVersion(this.client)),
        ...this.annScan, sessionPerQuery: isSessionPerQueryClient(this.client) // true only for per-statement psql subprocess bridge
      };
    }
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: PgVectorRetrievalMode } {
    return {
      retrievalMode: this.mode,
      capabilities: {
        backend: "postgres",
        keywordSearch: true,
        // The flag is now a FACT about the store: it is true when there is a vector table to serve
        // from, and it is checkable — `memoryConnectorServesVectorSearch` requires the method too.
        vectorSearch: true,
        entityLinking: this.graphRecall !== undefined,
        relationGraph: this.graphRecall !== undefined,
        sharedBlocks: false,
        operationLog: false,
        versionedSnapshots: false,
        restorableSnapshots: false,
        transactions: true
      }
    };
  }

  async put(
    record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
    _opts?: MemoryStoreMutationOptions
  ): Promise<MemoryRecord> {
    memoryOperationActor(_opts == null ? undefined : ownField(_opts, "actor"), "put"); const saved = createMemoryRecord(memoryCallerRecord(record, this.tenancy), this.options); // S4c round 3: the options' own actor (P-POLL B2), its ids through the one boundary; multi-tenant: a record naming no orgId is refused first
    await this.client.query(
      `INSERT INTO ${this.recordsTable} (id, scope, record)
       SELECT d->>'id', d->>'scope', d
       FROM (SELECT (:payload)::json AS d) s
       ON CONFLICT (id) DO UPDATE SET scope = EXCLUDED.scope, record = EXCLUDED.record, terms = NULL;`,
      saved
    );
    return saved;
  }

  /**
   * Persist a record EXACTLY as given, identity and timestamps included.
   *
   * `put` mints a fresh id and `createdAt`/`updatedAt` through `createMemoryRecord`, which is right for
   * new memories and wrong for the two jobs a persistent backend actually has to do: MIGRATION (moving
   * a corpus off `FileMemoryStore` or `SqliteMemoryStore` into Postgres) and REPLICATION. Re-minting
   * during a migration silently rewrites every id, breaking every link, block reference and citation
   * that pointed at the old one.
   *
   * It is a separate method rather than an id-preserving branch inside `put` because the two have
   * genuinely different contracts and a caller must choose: `put` says "this is a new memory", this
   * says "this record already exists and I am moving it". Hiding the second inside the first is how a
   * store ends up minting ids for records that had them.
   *
   * It is also what makes the equivalence probe a byte diff rather than a resemblance — the same
   * records, under the same ids, in both stores.
   */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    await this.client.query(
      `INSERT INTO ${this.recordsTable} (id, scope, record)
       SELECT d->>'id', d->>'scope', d
       FROM (SELECT (:payload)::json AS d) s
       ON CONFLICT (id) DO UPDATE SET scope = EXCLUDED.scope, record = EXCLUDED.record, terms = NULL;`,
      record
    );
    return record;
  }

  async [Symbol.for("omega.memory.findLive")](query: {
    readonly scope?: MemoryScope;
    readonly sessionId?: string;
    readonly content?: string;
    readonly hasSessionDigest?: boolean;
    readonly ids?: readonly string[];
    readonly identity?: MemoryListOptions["identity"];
    readonly allTenants?: boolean;
    readonly limit?: number;
    readonly offset?: number;
    readonly order?: MemoryBoundedLiveOrder;
  }): Promise<MemoryRecord[]> {
    const scope = Object.hasOwn(query, "scope") ? query.scope : undefined;
    const sessionId = Object.hasOwn(query, "sessionId") ? query.sessionId : undefined;
    // The session id and record ids through the one boundary before the service is reached (scope and identity: memoryCallerList).
    if (sessionId !== undefined) memoryCallId(sessionId, "findLive", "sessionId");
    if (Array.isArray(query.ids)) for (const id of query.ids) memoryCallId(id, "findLive", "record id");
    const page = validateBoundedLivePageOptions(query);
    const allTenants = Object.hasOwn(query, "allTenants") ? query.allTenants : undefined;
    // The identity's scope bindings (a superset of what memoryCallerList admits): only global rows and rows whose scope's
    // binding id the identity names, never every row. null when the identity names none, or one that is not a string.
    const identity: unknown = Object.hasOwn(query, "identity") ? query.identity : undefined;
    let bind: Record<string, string> | null = null;
    if (allTenants !== true && identity !== null && typeof identity === "object") {
      const ids: Record<string, string> = {};
      let usable = true;
      for (const [boundScope, field] of [["user", "ownerId"], ["workspace", "workspaceId"], ["org", "orgId"], ["agent", "agentId"], ["session", "sessionId"]] as const) {
        const id: unknown = Object.hasOwn(identity, field) ? (identity as Record<string, unknown>)[field] : undefined;
        if (id === undefined) continue;
        if (typeof id !== "string") { usable = false; break; }
        ids[boundScope] = id;
      }
      if (usable && Object.keys(ids).length > 0) bind = ids;
    }
    const load = async (): Promise<MemoryRecord[]> => {
      if (query.ids !== undefined && query.ids.length === 0) return [];
      const payload = {
        scope: scope ?? null,
        sessionId: sessionId ?? null,
        content: query.content ?? null,
        hasSessionDigest: query.hasSessionDigest === true,
        ids: query.ids ?? null,
        bind
      };
      return rowsToRecords(await this.client.query(
        `SELECT coalesce(json_agg(record ORDER BY seq), '[]'::json) AS out
         FROM (
           SELECT record, seq FROM ${this.recordsTable}
           WHERE (((:payload)::json)->>'scope' IS NULL OR scope = ((:payload)::json)->>'scope')
             AND (((:payload)::json)->>'sessionId' IS NULL OR record->>'sessionId' = ((:payload)::json)->>'sessionId' OR record->'metadata'->>'sessionId' = ((:payload)::json)->>'sessionId' OR record->'metadata'->'source'->>'sessionId' = ((:payload)::json)->>'sessionId')
             AND (((:payload)::json)->>'content' IS NULL OR record->>'content' = ((:payload)::json)->>'content')
             AND (NOT COALESCE((((:payload)::json)->>'hasSessionDigest')::boolean, false) OR record->'metadata'->'sessionDigest' IS NOT NULL)
             AND (json_typeof(((:payload)::json)->'ids') = 'null' OR id IN (SELECT json_array_elements_text(((:payload)::json)->'ids')))
             AND (json_typeof(((:payload)::json)->'bind') = 'null' OR scope = 'global'
               OR (scope = 'user' AND record->>'ownerId' = ((:payload)::json)->'bind'->>'user')
               OR (scope = 'workspace' AND record->>'workspaceId' = ((:payload)::json)->'bind'->>'workspace')
               OR (scope = 'org' AND record->>'orgId' = ((:payload)::json)->'bind'->>'org')
               OR (scope = 'agent' AND record->>'agentId' = ((:payload)::json)->'bind'->>'agent')
               OR (scope = 'session' AND record->>'sessionId' = ((:payload)::json)->'bind'->>'session'))
           ORDER BY seq
         ) sub;`,
        payload
      ));
    };
    const opts: MemoryListOptions = {
      ...(query.identity !== undefined ? { identity: query.identity } : {}),
      ...(allTenants !== undefined ? { allTenants } : {})
    };
    const listed = await memoryCallerList(opts, load, this.tenancy, scope);
    return applyBoundedLiveWindow(listed, page);
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    const load = async () => rowsToRecords(await this.client.query(
      `SELECT coalesce(json_agg(record ORDER BY seq), '[]'::json) AS out
       FROM ${this.recordsTable}
       WHERE json_typeof((:payload)::json) = 'null' OR scope = ((:payload)::json)->>0;`,
      scope === undefined ? null : [scope]
    ));
    return memoryCallerList(options, load, this.tenancy, scope); // the options read once; a multi-tenant store refuses no identity before the query
  }

  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    if (!(await memoryCallerMayDeleteId(id, opts, () => this.loadAll(), this.tenancy))) {
      return false;
    }
    const value = await this.client.query(
      `WITH removed AS (DELETE FROM ${this.recordsTable} WHERE id = ((:payload)::json)->>0 RETURNING id),
            unused AS (DELETE FROM ${this.vectorsTable} WHERE id = ((:payload)::json)->>0)
       SELECT coalesce(json_agg(id), '[]'::json) AS out FROM removed;`,
      [id]
    );
    return Array.isArray(value) && value.length > 0;
  }

  /**
   * The identical retrieval law the in-memory store runs, over records that happen to live in Postgres.
   *
   * Every line below has a counterpart in `InMemoryMemoryStore.search`, in the same order, with the
   * same arguments — the ONLY difference is where `records` came from and who computed the vectors.
   * That is the whole claim of this backend, and `memory-pgvector.test.ts` asserts it as a byte diff
   * against the in-memory store rather than as a resemblance.
   */
  async search(given: MemoryQuery, selection?: { readonly selector?: MemorySelector; readonly pickLimit?: number }): Promise<MemorySearchResult[]> {
    const query = memoryCallerQuery(given, this.tenancy), candidates = this.readsCandidates() ? await this.loadCandidates(query) : undefined; // multi-tenant: the query is checked first
    const records = candidates?.records ?? (await this.loadAdmissible(query));
    const admitted = admittedMemoryRecords(records, query);
    // This store IS its own vector source, so the delegation seam is what serves the embedding leg; in
    // `ann` mode the candidate read already carried the nearest vectors. The response is clamped back to
    // the admitted set inside `resolveMemoryVectorSearchOptions`.
    const embedding = await resolveMemoryVectorSearchOptions(candidates?.vectors ?? this, query, admitted, this.embeddingWeight);
    const plan = resolveMemoryRetrievalPlan(query);
    const graph = await resolveMemoryGraphSearchOptions(this.graphRecall, query, records, admitted, {
      ...(plan?.graphDepth !== undefined ? { depth: plan.graphDepth } : {}),
      ...(plan?.graphWeight !== undefined ? { weight: plan.graphWeight } : {})
    });
    // A fresh BM25 index over this search's rows: statistics come from the admitted set either way, and a
    // store-lifetime index would drop and re-add other tenants' postings on every search of a shared table.
    const lexical = resolveMemoryLexicalSearchOptions(resolveStoreLexicalRecall(this.options.lexical), query, records, admitted);
    return searchAdmittedMemory(records, admitted, query, {
      embedding,
      graph,
      lexical,
      embedder: this.embedder,
      gistCache: this.gistCache,
      selector: this.selectionOff ? undefined : this.selector, selection: this.selectionOff ? undefined : selection, reload: () => this.loadAll()
    });
  }

  private async loadAll(): Promise<MemoryRecord[]> {
    const value = await this.client.query(
      `SELECT coalesce(json_agg(record ORDER BY seq), '[]'::json) AS out FROM ${this.recordsTable};`
    );
    return rowsToRecords(value);
  }

  /**
   * Embed every record that has no stored vector, and PERSIST the vectors.
   *
   * This is the durability half of the backend. It is explicit rather than automatic on `put` because
   * embedding is the expensive operation in this system and a caller ingesting ten thousand records
   * must be able to pay for it once, in one batch, at a moment of its choosing.
   *
   * Returns how many records were embedded — the number a restart test asserts goes to zero.
   */
  async indexVectors(): Promise<number> {
    if (this.readsCandidates()) {
      // `ann` mode's keyword candidates: the terms of every row that has none yet. See `writePgVectorTerms`.
      await writePgVectorTerms(this.client, this.recordsTable);
    }
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    // Scoped to THIS embedder's space: a row written by another embedder is not a vector this store
    // may serve, so it is missing, and the re-embed below is the price of the space change.
    const known = await this.storedVectorIds();
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    // Records are DOCUMENTS. The query side is embedded in `vectorSearch`, and the two must not be
    // the same call: an asymmetric embedder puts them in different spaces on purpose.
    const embedded = await embedTextsBatched(
      this.embedder,
      missing.map((r) => memoryRecordEmbeddingText(r)),
      "document"
    );
    const payload: { id: string; vector: number[] }[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape. Persisting one would pin a
      // transient 401 into every future cosine, which is the same reason the in-process index refuses
      // to cache them — except here it would survive the process that suffered the outage.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      payload.push({ id: record.id, vector: result.vector });
    }
    if (payload.length === 0) {
      return 0;
    }
    const approx = this.dimensions !== undefined ? ", approx" : "";
    const approxValue = this.dimensions !== undefined ? ", (d->>'vector')::vector" : "";
    // `DO UPDATE`, not `DO NOTHING`. The primary key is the record id alone, so a record that already
    // has a vector FROM ANOTHER EMBEDDER conflicts here. `DO NOTHING` would silently discard the new
    // vector, leave the stale-space row in place forever, and still return a nonzero count — a store
    // that reports it re-indexed while serving the space it was asked to leave.
    const conflict =
      `ON CONFLICT (id) DO UPDATE SET embedder_id = EXCLUDED.embedder_id, exact = EXCLUDED.exact` +
      (this.dimensions !== undefined ? ", approx = EXCLUDED.approx" : "");
    // CHUNKED. One statement per `VECTOR_WRITE_CHUNK` records keeps a single SQL string bounded no
    // matter how large the corpus is: a vector is thousands of characters of decimal text, so an
    // unchunked write grows without limit and is the write path's real scaling risk.
    for (let start = 0; start < payload.length; start += VECTOR_WRITE_CHUNK) {
      await this.client.query(
        `INSERT INTO ${this.vectorsTable} (id, embedder_id, exact${approx})
         SELECT d->>'id', ${quoteText(this.embedder.id ?? "unknown")},
                ARRAY(SELECT (v)::double precision FROM json_array_elements_text(d->'vector') v)${approxValue}
         FROM json_array_elements((:payload)::json) d
         ${conflict};`,
        payload.slice(start, start + VECTOR_WRITE_CHUNK)
      );
    }
    return payload.length;
  }

  /**
   * The ids that already have a vector IN THIS EMBEDDER'S SPACE.
   *
   * The `embedder_id` filter is the whole point: without it a row written by a different embedder
   * counts as present, `indexVectors` re-embeds nothing, and every later cosine compares two spaces.
   * See the module header.
   */
  private async storedVectorIds(): Promise<Set<string>> {
    const value = await this.client.query(
      `SELECT coalesce(json_agg(id), '[]'::json) AS out FROM ${this.vectorsTable}
       WHERE embedder_id = ${quoteText(this.embedder?.id ?? "unknown")};`
    );
    return new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
  }

  /**
   * Serve the embedding leg from Postgres.
   *
   * The query is embedded in this process — the query vector must live in the SAME space as the stored
   * ones, and the only way to guarantee that is to use the same embedder that wrote them. Record
   * vectors are read, never recomputed; that is the restart cost this backend exists to remove.
   *
   * Declines with `undefined` — falling back to the in-process leg — when there is no embedder, when
   * nothing is admitted, or when the query embeds to nothing. Every decline is a fallback and none is
   * an error, exactly as the seam requires.
   */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    // The query is a QUERY. Stored records were embedded as documents by `indexVectors`; an
    // asymmetric embedder needs both sides declared or the pairing it was trained for never happens.
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    // `exact` reads the float64 column for every admitted id; `ann` lets HNSW choose. The id filter is
    // pushed down in BOTH: the seam clamps the response anyway, but a backend that over-fetches and
    // discards has already read another tenant's rows into this process's memory.
    // `AND embedder_id = ...` is the SPACE filter, and it sits beside the id filter for the same
    // reason: a row this store must not use is not made usable by being in the right tenant. A store
    // whose index predates the current embedder therefore serves NO vectors rather than wrong ones.
    const space = `AND embedder_id = ${quoteText(this.embedder.id ?? "unknown")}`;
    // In `ann` mode a request for at most `annMaxScanTuples` ids compares every one of them (`+ 0`: no index serves
    // that order); a larger one goes through the HNSW index with the scan settings for its own transaction.
    const scan = this.readsCandidates() && request.recordIds.length > this.annScan.maxScanTuples ? this.scan : undefined;
    const order = scan === undefined
      ? "ORDER BY (approx <=> (((:payload)::json)->>'q')::vector) + 0"
      : "ORDER BY approx <=> (((:payload)::json)->>'q')::vector";
    const sql =
      this.readsCandidates()
        ? `SELECT coalesce(json_agg(t), '[]'::json) AS out FROM (
             SELECT id, exact FROM ${this.vectorsTable}
             WHERE id = ANY(ARRAY(SELECT json_array_elements_text(((:payload)::json)->'ids')))
             ${space}
             ${order}
             LIMIT ${this.annLimit}
           ) t;`
        : `SELECT coalesce(json_agg(t), '[]'::json) AS out FROM (
             SELECT id, exact FROM ${this.vectorsTable}
             WHERE id = ANY(ARRAY(SELECT json_array_elements_text(((:payload)::json)->'ids')))
             ${space}
           ) t;`;
    const payload = { ids: [...request.recordIds], q: `[${queryEmbedding.join(",")}]` };
    // The matches are scored in process by their exact vectors, so the index order need not be strict.
    const value = scan === undefined
      ? await this.client.query(sql, payload)
      : await readWithPgVectorScanSettings(this.client, sql, payload, scan, { resorted: true });
    const matches: { id: string; vector: number[] }[] = [];
    for (const entry of Array.isArray(value) ? value : []) {
      const row = entry as { id?: unknown; exact?: unknown };
      if (typeof row.id !== "string" || !Array.isArray(row.exact)) {
        continue;
      }
      matches.push({ id: row.id, vector: row.exact.map((v) => Number(v)) });
    }
    return {
      queryEmbedding,
      matches,
      ...(this.embedder.id !== undefined ? { embedderId: this.embedder.id } : {})
    };
  }

  /**
   * Load only the rows a query may be admitted to see (`pgVectorAdmissionPredicate`): the query's scopes,
   * and in each scope the rows bound to the tenant id that scope is keyed by, inside the query's
   * organization, of the query's kinds. Another tenant's row never leaves the database. The predicate is a
   * superset of `admittedMemoryRecords`, which still decides admission over what comes back, so the search
   * returns what a whole-table load returned.
   */
  private async loadAdmissible(query: MemoryQuery): Promise<MemoryRecord[]> {
    // Validates the query exactly as admission does, before any SQL is sent.
    admittedMemoryRecords([], query);
    const value = await this.client.query(
      `SELECT coalesce(json_agg(record ORDER BY seq), '[]'::json) AS out
       FROM ${this.recordsTable} r, (SELECT (:payload)::json AS q) p
       WHERE ${pgVectorAdmissionPredicate("r", "p.q")};`,
      pgVectorAdmissionFilter(query)
    );
    return rowsToRecords(value);
  }

  /** `ann` mode with an HNSW column: a search reads candidates, not every admitted row. */
  private readsCandidates(): boolean {
    return this.mode === "ann" && this.dimensions !== undefined;
  }

  /**
   * The `ann`-mode read (`readPgVectorCandidates`): the admitted rows nearest the query vector, the
   * admitted rows sharing the most terms with the query, and the admitted rows with no terms yet, each leg
   * at most `annLimit`. The query is embedded once, and the nearest rows' exact vectors come back with them,
   * served to the embedding leg as `vectors` without a second statement.
   */
  private async loadCandidates(query: MemoryQuery): Promise<{ records: MemoryRecord[]; vectors: MemoryVectorSource }> {
    admittedMemoryRecords([], query);
    const embedder = this.embedder;
    const queryEmbedding = embedder === undefined
      ? []
      : ((await embedTextsBatched(embedder, [query.text], "query"))[0]?.vector ?? []);
    const candidates = await readPgVectorCandidates(
      this.client,
      {
        recordsTable: this.recordsTable,
        vectorsTable: this.vectorsTable,
        embedderId: embedder?.id ?? "unknown",
        dimensions: this.dimensions ?? 0,
        limit: this.annLimit,
        ...(this.scan !== undefined ? { scan: this.scan } : {})
      },
      query,
      queryEmbedding
    );
    const response: MemoryVectorSearchResponse | undefined = embedder === undefined || queryEmbedding.length === 0
      ? undefined
      : {
          queryEmbedding,
          matches: candidates.flatMap((candidate) => candidate.exact === undefined ? [] : [{ id: candidate.record.id, vector: candidate.exact }]),
          ...(embedder.id !== undefined ? { embedderId: embedder.id } : {})
        };
    return { records: candidates.map((candidate) => candidate.record), vectors: { id: this.id, vectorSearch: () => response } };
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}

function quoteText(value: string): string {
  return `'${value.split("'").join("''")}'`;
}

/**
 * Rehydrate records from the `json` column.
 *
 * The whole record is stored and read back as one JSON document rather than shredded into columns,
 * so a field added to `MemoryRecord` cannot be silently dropped by this backend — the failure mode
 * where a store round-trips a record that is quietly missing `orgId` is a tenancy bug, not a schema
 * inconvenience.
 */
function rowsToRecords(value: unknown): MemoryRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is MemoryRecord => {
    const record = entry as Partial<MemoryRecord> | null;
    return (
      record !== null &&
      typeof record === "object" &&
      typeof record.id === "string" &&
      typeof record.content === "string" &&
      typeof ownField(record, "scope") === "string"
    );
  });
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
