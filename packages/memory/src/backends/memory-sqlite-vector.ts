import {
  admittedMemoryRecords, memoryCallerMayDeleteId, memoryCallerList, memoryCallerQuery, memoryCallerRecord, memoryAdministratorRecord, memoryOperationActor, memoryCallId, memoryVectorSearchRequest, resolveMemoryTenancy, type MemoryTenancy,
  createMemoryRecord,
  resolveMemoryRetrievalPlan,
  MemoryGistCache,
  searchAdmittedMemory,
  type MemoryConnectorDescriptor,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryStoreMutationOptions, type MemoryDeleteOptions, type MemoryListOptions
} from "../stores/memory.js";
import { declareMemoryStoreWriteGate } from "../internal/declare-store-write-gate.js";
import { MemoryRecallPoolIndex, resolveMemoryRecallCandidateLimit, type MemoryRecallPoolStats } from "../stores/recall-pool.js";
import { embedTextsBatched, memoryRecordEmbeddingText, type MemoryEmbedder } from "../embedding.js";
import { resolveStoreEmbedder } from "../memory-embedding-default.js";
import { createMemoryGraphRecall, resolveMemoryGraphSearchOptions, type MemoryGraphRecall } from "../memory-graph-recall.js";
import { resolveMemoryLexicalSearchOptions, type MemoryLexicalRecall } from "../memory-lexical-recall.js";
import { resolveStoreLexicalRecall } from "../memory-lexical-default.js";
import { resolveStoreSelector } from "../memory-selection-default.js";
import type { MemorySelector } from "../memory-selection.js";
import {
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

/**
 * THE EMBEDDED BACKEND WITH ALL FOUR LEGS — SQLite, but conformant at the full bar.
 *
 * `SqliteMemoryStore` (`sqlite.ts`) is a `MemoryConnector` with blocks, links and an operation log,
 * and it holds the kit's `PASS-BASE-ONLY` verdict for one honest reason: it exposes NO way to
 * accept an embedder, a graph or a lexical leg, so equivalence there can only ever be measured with
 * every leg off. That verdict is a truthful statement about a weaker store — and it left the
 * program with exactly one backend that was not a full `PASS`.
 *
 * This module closes that, without reshaping a 3,000-line shared file: a SECOND, narrow SQLite
 * store whose only job is the memory-retrieval contract, holding the same law as the five external
 * drivers. Same rule as all of them — **store strings, not structures**: the record rides as the
 * exact `JSON.stringify(record)` bytes in a `TEXT` column and is never rebuilt from typed columns
 * (that rebuild is precisely what the kit caught in `SqliteMemoryStore` on 2026-08-07: scores
 * identical, bytes different, because `memoryFromRow` re-keyed the record); the exact float64
 * vector rides as a JSON string SQLite's numeric affinity cannot touch.
 *
 * ## Why this is NOT called "sqlite-vec"
 *
 * The obvious name would borrow the `sqlite-vec` extension. It is deliberately not used, and the
 * reason is the same rule that governs every driver here: **the ranking law lives above the
 * backend.** In `exact` mode the law needs the stored float64 vectors and nothing else, so an ANN
 * index buys nothing a byte-identical arm can use — and a loadable extension would be the first
 * hard dependency this seam has ever taken (it also needs `node:sqlite`'s `loadExtension`, Node 23+,
 * where the rest of this file runs on 22.13+). The ANN seam is `retrievalMode`, which this store
 * declares `"exact"` and only `"exact"`: when an ANN arm is added it goes through `sqlite-vec` at
 * that seam, declared non-byte-identical like every other ANN mode, and the default stays exact.
 *
 * ## Schema (one injectable table prefix, default `omega_memory`)
 *
 *  - `{prefix}_records(id TEXT PRIMARY KEY, seq INTEGER, document TEXT)` — `document` is the record
 *    verbatim. `seq` is the insertion order the scorer's tie-breaking observes, and unlike the
 *    Qdrant/Chroma/Redis/Weaviate drivers (where it is a number THIS process assigns and re-learns
 *    at `open`, i.e. single-writer) it is computed by the database itself inside the insert. This
 *    store therefore has pgvector's multi-writer ordering property without pgvector's server.
 *  - `{prefix}_vectors(space TEXT, id TEXT, exact TEXT, PRIMARY KEY(space, id))` — one row per
 *    (embedder space, record). The space column is the stale-vector guard the other drivers spell
 *    with a filter or a key: a vector embedded by another model is never served for this one.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - `search` loads every record, exactly as the five external drivers do and for the same measured
 *    reason: a scope-filtered load deletes the intermediate nodes multi-hop traversal routes through.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`: blocks, links and
 *    the operation log stay with `SqliteMemoryStore`, which is the store that has them.
 *  - Exact-only retrieval, declared in the type (see above).
 */

/** The database handle this store needs — the same three methods `sqlite.ts` uses, restated here so
 * the store takes an INJECTABLE handle (a recording fake, a pooled connection, a different SQLite
 * binding) exactly as the external drivers take an injectable transport. */
export interface SqliteVectorDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteVectorStatement;
  close(): void;
}

/** Synchronous SQLite statement interface for execution, one-row reads and all-row reads. */
export interface SqliteVectorStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/** Shared recall options plus SQLite handle injection, table prefix and lock-wait timeout in milliseconds. */
export interface SqliteVectorStoreOptions extends MemoryStoreEmbeddingOptions {
  /** An open database handle to use. When omitted, the store opens the file given to `open` with `node:sqlite`. */
  readonly database?: SqliteVectorDatabase;
  /**
   * Table prefix, so two tenants can share a file without sharing tables. It is used as an identifier, so it
   * must match `[A-Za-z_][A-Za-z0-9_]*`, or `open` throws.
   *
   * @default "omega_memory"
   */
  readonly tablePrefix?: string;
  /**
   * How long a statement waits for a locked database, in milliseconds, when the store opens the file itself.
   * Ignored when `database` is supplied.
   *
   * @default 5000
   */
  readonly timeoutMs?: number;
}

/** Rows per statement — the same bound, same reason as the other drivers' WRITE_CHUNK, and well
 * under SQLite's default 32,766 bound parameters. */
const CHUNK = 200;

/** Validate a table prefix as the SQL IDENTIFIER it is. Nothing here is ever interpolated into SQL
 * except this, and it is refused rather than escaped. */
export function sqliteVectorTablePrefix(prefix: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
    throw new Error(`sqlite table prefix ${JSON.stringify(prefix)} must match [A-Za-z_][A-Za-z0-9_]* — it is an identifier, not a parameter`);
  }
  return prefix;
}

/** Open a `node:sqlite` handle with this program's settings (WAL, defensive, busy timeout). The
 * import is dynamic and happens only here, so importing this module costs nothing on a runtime
 * without `node:sqlite`. */
export async function openSqliteVectorDatabase(databasePath: string, options: { readonly timeoutMs?: number } = {}): Promise<SqliteVectorDatabase> {
  const moduleName = "node:sqlite";
  let sqlite: { readonly DatabaseSync: new (path: string, opts?: { timeout?: number; defensive?: boolean }) => SqliteVectorDatabase };
  try {
    sqlite = (await import(moduleName)) as never;
  } catch (error) {
    throw new Error(
      `SqliteVectorMemoryStore requires Node's node:sqlite module (Node 22.13+). Cause: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const db = new sqlite.DatabaseSync(databasePath, { timeout: options.timeoutMs ?? 5_000, defensive: true });
  // Deleted rows must not linger in freed pages, or an erasure would only unlink the record.
  db.exec("PRAGMA secure_delete = ON;");
  if (databasePath !== ":memory:") {
    // WAL is what lets the conformance kit's stored-vector falsifier corrupt a row through a SECOND
    // connection while this one is open — the out-of-band arm the bar demands.
    switchToWal(db, "memory-vector", options.timeoutMs ?? 5_000);
  }
  return db;
}

/** SQLite-backed record and vector store with optional embedding, graph, lexical and selector recall legs. */
export class SqliteVectorMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "sqlite-vector";

  private readonly db: SqliteVectorDatabase;
  private readonly prefix: string;
  private readonly ownsDatabase: boolean;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  // The bounded candidate pool. A side field, never persisted. `loadAll` parses fresh records on every call, so
  // `search` re-syncs the token index against what it just read: an erased row leaves the index with the next search.
  private readonly recallPool = new MemoryRecallPoolIndex();
  private readonly recallCandidateLimit: number;
  private lastPool: MemoryRecallPoolStats | undefined; private walResidual = false;

  /** How many records the last search admitted and how many it scored (equal unless the candidate bound applied). */
  lastRecallPool(): MemoryRecallPoolStats | undefined {
    return this.lastPool;
  }

  private constructor(db: SqliteVectorDatabase, private readonly options: SqliteVectorStoreOptions, ownsDatabase: boolean, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.db = db;
    this.recallCandidateLimit = resolveMemoryRecallCandidateLimit(options);
    this.prefix = sqliteVectorTablePrefix(ownField(options, "tablePrefix") ?? "omega_memory");
    this.ownsDatabase = ownsDatabase;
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
    const lexicalRecall = resolveStoreLexicalRecall(options.lexical);
    if (lexicalRecall !== undefined) {
      this.lexicalRecall = lexicalRecall;
    }
    const selector = resolveStoreSelector(options.selector); this.selectionOff = options.selector === null;
    if (selector !== undefined) {
      this.selector = selector;
    }
  }

  static async open(databasePath: string, options: SqliteVectorStoreOptions = {}): Promise<SqliteVectorMemoryStore> {
    const injected = ownField(options, "database"), tenancy = resolveMemoryTenancy(options.tenancy); // checked before the file is opened
    const db =
      injected ??
      (await openSqliteVectorDatabase(databasePath, options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}));
    const store = new SqliteVectorMemoryStore(db, options, injected === undefined, tenancy);
    store.ensureSchema();
    return store;
  }

  private ensureSchema(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${this.prefix}_records (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, document TEXT NOT NULL);` +
        `CREATE TABLE IF NOT EXISTS ${this.prefix}_vectors (space TEXT NOT NULL, id TEXT NOT NULL, exact TEXT NOT NULL, PRIMARY KEY (space, id));` +
        `CREATE INDEX IF NOT EXISTS ${this.prefix}_records_seq ON ${this.prefix}_records (seq);`
    );
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" } {
    return {
      // Exact-only, stated in the type: no ANN mode exists to advertise. See the module header.
      retrievalMode: "exact",
      capabilities: {
        backend: "vector",
        keywordSearch: true,
        vectorSearch: true,
        entityLinking: this.graphRecall !== undefined,
        relationGraph: this.graphRecall !== undefined,
        sharedBlocks: false,
        operationLog: false,
        versionedSnapshots: false,
        restorableSnapshots: false,
        transactions: false
      }
    };
  }

  async put(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">, _opts?: MemoryStoreMutationOptions): Promise<MemoryRecord> {
    memoryOperationActor(_opts == null ? undefined : ownField(_opts, "actor"), "put"); return this.putExact(createMemoryRecord(memoryCallerRecord(record, this.tenancy), this.options)); // S4c round 3: the options' own actor (P-POLL B2), its ids through the one boundary; multi-tenant: a record naming no orgId is refused first
  }

  /** Persist a record EXACTLY as given. The record is one `TEXT` value SQLite round-trips
   * byte-for-byte; it is never parsed and re-serialized between here and `loadAll`. The `seq`
   * expression keeps a REPLACED record's position and gives a new one the next slot, computed by
   * the database rather than by this process. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    this.db
      .prepare(
        `INSERT INTO ${this.prefix}_records (id, seq, document) VALUES (?, COALESCE((SELECT seq FROM ${this.prefix}_records WHERE id = ?), (SELECT COALESCE(MAX(seq), 0) + 1 FROM ${this.prefix}_records)), ?) ` +
          `ON CONFLICT(id) DO UPDATE SET document = excluded.document`
      )
      .run(record.id, record.id, JSON.stringify(record));
    return record;
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    // memoryCallerList reads the options once and, in a multi-tenant store, refuses a call with no identity before loadAll().
    return memoryCallerList(options, async () => (await this.loadAll()).filter((record) => scope === undefined || record.scope === scope), this.tenancy, scope);
  }

  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    if (!(await memoryCallerMayDeleteId(id, opts, () => this.loadAll(), this.tenancy))) {
      return false;
    }
    const before = this.db.prepare(`SELECT COUNT(*) AS n FROM ${this.prefix}_records WHERE id = ?`).get(id) as { n?: number } | undefined;
    // A delete must remove the TEXT from the file, not only the row: secure_delete zeroes the freed
    // cells, and the WAL checkpoint below drops the older page images that still hold the record.
    this.db.exec("PRAGMA secure_delete = ON;");
    this.db.prepare(`DELETE FROM ${this.prefix}_records WHERE id = ?`).run(id);
    // EVERY space, not only the current embedder's: a stale vector left behind would be served
    // without re-embedding if the id were re-put under that other embedder — the exact class the
    // F-stored-perturb falsifier exists to catch.
    this.db.prepare(`DELETE FROM ${this.prefix}_vectors WHERE id = ?`).run(id);
    // Empty the WAL so the pre-delete pages do not outlive the erasure (no-op outside WAL mode, e.g. ":memory:").
    // C3: a reader (another connection mid-read) can block the checkpoint. The store retries it for a bounded wait and,
    // when the WAL still holds frames after that, reports a physical erasure residual
    // (physicalErasureResidual) so the receipt does not certify the erase;
    // the row itself is already gone.
    this.walResidual = !checkpointSqliteVectorWal(this.db);
    return Number(before?.n ?? 0) > 0;
  }

  /**
   * This store has NO operation log: the only copy of a record's content is the `_records` row (and its
   * vectors), which `delete` removes and `secure_delete` zeroes in the file. There is therefore no audit
   * entry to scrub, and the count is truthfully 0. Declaring this lets `verifiablyDeleteMemory` issue an
   * audit-clean receipt for this store instead of reporting residual for a log that does not exist.
   */
  async redactMemoryOperations(memoryId: string): Promise<number> {
    memoryCallId(memoryId, "redactMemoryOperations", "memoryId"); return 0; // S4c round 2: the id through the one boundary, so it never answers for an id it could not hold
  }

  /** The identical retrieval law, over records that happen to live in SQLite — the same body as the
   * pgvector, Qdrant, Chroma, Redis and Weaviate drivers, which is the seam's whole claim. */
  async search(given: MemoryQuery, selection?: { readonly selector?: MemorySelector; readonly pickLimit?: number }): Promise<MemorySearchResult[]> {
    const query = memoryCallerQuery(given, this.tenancy), everyRecord = await this.loadAll(); // multi-tenant: the query is checked first
    const everyAdmitted = admittedMemoryRecords(everyRecord, query);
    const pooled = this.recallPool.pool(everyAdmitted, query.text, this.recallCandidateLimit, new Map(everyRecord.map((record) => [record.id, record])));
    const records = pooled ?? everyRecord, admitted = pooled ?? everyAdmitted; // beyond the limit, only the bounded pool is scored
    this.lastPool = { admitted: everyAdmitted.length, scored: admitted.length };
    const embedding = await resolveMemoryVectorSearchOptions(this, query, admitted, this.embeddingWeight);
    const plan = resolveMemoryRetrievalPlan(query);
    const graph = await resolveMemoryGraphSearchOptions(this.graphRecall, query, records, admitted, {
      ...(plan?.graphDepth !== undefined ? { depth: plan.graphDepth } : {}),
      ...(plan?.graphWeight !== undefined ? { weight: plan.graphWeight } : {})
    });
    const lexical = resolveMemoryLexicalSearchOptions(this.lexicalRecall, query, records, admitted);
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
    const rows = this.db.prepare(`SELECT document FROM ${this.prefix}_records ORDER BY seq ASC, id ASC`).all();
    const records: MemoryRecord[] = [];
    for (const row of rows) {
      const document = (row as { document?: unknown }).document;
      if (typeof document !== "string") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(document);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id === "string" && typeof record.content === "string" && typeof ownField(record, "scope") === "string") {
        records.push(record as MemoryRecord);
      }
    }
    return records;
  }

  private space(): string {
    return this.embedder?.id ?? "unknown";
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist — explicit,
   * chunked, degraded-refusing. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const known = new Set<string>();
    for (const row of this.db.prepare(`SELECT id FROM ${this.prefix}_vectors WHERE space = ?`).all(this.space())) {
      const id = (row as { id?: unknown }).id;
      if (typeof id === "string") {
        known.add(id);
      }
    }
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(
      this.embedder,
      missing.map((record) => memoryRecordEmbeddingText(record)),
      "document"
    );
    const insert = this.db.prepare(
      `INSERT INTO ${this.prefix}_vectors (space, id, exact) VALUES (?, ?, ?) ON CONFLICT(space, id) DO UPDATE SET exact = excluded.exact`
    );
    const space = this.space();
    let count = 0;
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      insert.run(space, record.id, JSON.stringify(result.vector));
      count += 1;
    }
    return count;
  }

  /** Serve the embedding leg from SQLite. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector. The admitted-id clamp is pushed down as the `IN` list, and the
   * embedder space is a WHERE term — a row from another model cannot be returned. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const matches: { id: string; vector: number[] }[] = [];
    const space = this.space();
    for (let start = 0; start < request.recordIds.length; start += CHUNK) {
      const ids = request.recordIds.slice(start, start + CHUNK);
      const placeholders = ids.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT id, exact FROM ${this.prefix}_vectors WHERE space = ? AND id IN (${placeholders})`)
        .all(space, ...ids);
      for (const row of rows) {
        const id = (row as { id?: unknown }).id;
        const exact = (row as { exact?: unknown }).exact;
        if (typeof id !== "string" || typeof exact !== "string") {
          continue;
        }
        let vector: unknown;
        try {
          vector = JSON.parse(exact);
        } catch {
          continue;
        }
        if (Array.isArray(vector) && vector.every((component) => typeof component === "number")) {
          matches.push({ id, vector });
        }
      }
    }
    return {
      queryEmbedding,
      matches,
      ...(this.embedder.id !== undefined ? { embedderId: this.embedder.id } : {})
    };
  }

  async close(): Promise<void> {
    // An INJECTED handle belongs to the caller; closing it here would shut a connection this store
    // does not own out from under them.
    if (this.ownsDatabase) {
      this.db.close();
    }
  }

  /** Whether the last delete left page images in the WAL that a blocked checkpoint could not fold (C3). */
  physicalErasureResidual(): boolean {
    return this.walResidual;
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";

/**
 * C3: fold the WAL into the main file and empty it, retrying a checkpoint a reader blocks with a short backoff for up to `waitMs`
 * (the busy timeout is lifted for the attempts, so the wait stays bounded). True when the checkpoint completed: not busy, and every
 * frame of the log checkpointed (an in-memory database answers -1 for both).
 */
function checkpointSqliteVectorWal(db: SqliteVectorDatabase, waitMs = 2_000): boolean {
  const timeout = Number((db.prepare("PRAGMA busy_timeout;").get() as { timeout?: unknown } | undefined)?.timeout ?? 0);
  const pause = new Int32Array(new SharedArrayBuffer(4)), deadline = performance.now() + waitMs;
  db.exec("PRAGMA busy_timeout = 0;");
  try {
    for (let delay = 10; ; delay = Math.min(delay * 2, 200)) {
      try {
        const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get() as { busy?: unknown; log?: unknown; checkpointed?: unknown } | undefined;
        if (row !== undefined && Number(row.busy) === 0 && Number(row.log) === Number(row.checkpointed)) return true;
      } catch {
        // a locked database: retried below, and reported as a residual when the wait runs out
      }
      if (performance.now() >= deadline) return false;
      Atomics.wait(pause, 0, 0, delay);
    }
  } finally {
    db.exec(`PRAGMA busy_timeout = ${Number.isFinite(timeout) && timeout >= 0 ? Math.trunc(timeout) : 0};`);
  }
}

// Imported last (imports are hoisted): docs and pins name lines of this file by number.
import { switchToWal } from "../internal/sqlite-wal.js";
