import { existsSync, renameSync, rmSync } from "node:fs"; import { PinnedStoreFile } from "../pinned-store-file.js"; import type { HeldStoreDirectory } from "../store-file-write.js";
import { declareMemoryStoreWriteGate } from "../internal/declare-store-write-gate.js";
import {
  admittedMemoryRecords, memoryCallerMayDeleteId, memoryCallerList, memoryCallerQuery, memoryCallerRecord, memoryAdministratorRecord, memoryOperationActor, memoryVectorSearchRequest, resolveMemoryTenancy, type MemoryTenancy,
  createMemoryRecord,
  resolveMemoryRetrievalPlan,
  MemoryGistCache,
  searchAdmittedMemory,
  type MemoryConnectorDescriptor,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryStoreMutationOptions, type MemoryDeleteOptions, type MemoryListOptions
} from "../stores/memory.js";
import { embedTextsBatched, memoryRecordEmbeddingText, type MemoryEmbedder } from "../embedding.js";
import { resolveStoreEmbedder } from "../memory-embedding-default.js";
import { createMemoryGraphRecall, resolveMemoryGraphSearchOptions, type MemoryGraphRecall } from "../memory-graph-recall.js";
import { resolveMemoryLexicalSearchOptions, type MemoryLexicalRecall } from "../memory-lexical-recall.js";
import { resolveStoreLexicalRecall } from "../memory-lexical-default.js";
import { resolveStoreSelector } from "../memory-selection-default.js";
import type { MemorySelector } from "../memory-selection.js";
import {
  loadMemoryStoreOptionalDependency,
  optionalDependencyNamespace,
  requireOptionalExport,
  type MemoryStoreOptionalDependency,
  type MemoryStoreOptionalModuleLoader
} from "../memory-optional-dependency.js";
import {
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

/**
 * KUZU, EMBEDDED — cognee's default GRAPH store, run in-process against a file-based database.
 *
 * Second store in the OPTIONAL-DEP class (`memory-optional-dependency.ts`): the `kuzu` npm package
 * is an OPTIONAL peer dependency, loaded by dynamic import at `open`, and its absence throws a named
 * error carrying the exact install line rather than falling back to another backend.
 *
 * ## Local, and why the name says so
 *
 * A concurrent lane owns **Kuzu-remote** — the Kuzu server over its wire — and would naturally call
 * its driver `memory-kuzu.ts`/`KuzuMemoryStore`. This one is the EMBEDDED path: no server, no port,
 * a directory on disk. The suffixed name was claimed
 * before either existed, so the
 * unsuffixed name stays free for the remote driver and the two cannot collide.
 *
 * ## Kuzu is a graph database, and this driver deliberately does not use it as one
 *
 * The temptation with a graph engine is to push the association graph — the multi-hop leg — down
 * into Cypher. That is refused here, and the reason is the rule the whole program is built on:
 * **the ranking law lives above the backend.** The graph leg is `createMemoryGraphRecall`, measured
 * once, identical for every store; a Cypher reimplementation would be a SECOND law that has to be
 * proven equal to the first, and the kit's `legs-alive-graph` arm would no longer be measuring what
 * it measures for the other backends. So Kuzu is used as what it also is — a durable, typed,
 * transactional local store — and the graph leg stays where it is measured. `relationGraph` in the
 * descriptor therefore reports the recall leg's availability, not Kuzu's own capability.
 *
 * ## Same rule as every other driver: store strings, not structures
 *
 * The record rides as the exact `JSON.stringify(record)` bytes in a `STRING` property and is never
 * rebuilt from typed properties. The exact float64 vector rides the same way. Verified against the
 * engine before this driver asserted it: a 17-significant-digit float (`0.12345678901234568`), a
 * non-ASCII `é` and a nested object each round-trip byte-for-byte through a Kuzu `STRING` property.
 *
 * ## Schema — two node tables, one injectable prefix (default `Omega`)
 *
 *  - `{Prefix}Record(id STRING PRIMARY KEY, seq INT64, document STRING)`
 *  - `{Prefix}Vector(k STRING PRIMARY KEY, space STRING, id STRING, exact STRING)` — `k` is the
 *    injective `(space, id)` key; `space` is the stale-vector guard, so a vector embedded by another
 *    model is never served for this one.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - Exact-only retrieval; no ANN mode is advertised (Kuzu's vector index is the `retrievalMode`
 *    seam if one is ever wanted, declared non-byte-identical like every other ANN mode here).
 *  - `seq` is learned at `open` and maintained in this process — single-writer, like the
 *    Qdrant/Chroma/Redis/Weaviate/Lance drivers.
 *  - `search` loads every record, exactly as every other driver here does and for the same measured
 *    reason: a scope-filtered load deletes the intermediate nodes multi-hop traversal routes through.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`.
 */

export const KUZU_OPTIONAL_DEPENDENCY: MemoryStoreOptionalDependency = {
  store: "KuzuLocalMemoryStore",
  packageName: "kuzu",
  certifiedVersion: "0.11.3"
};

/** The slice of the Kuzu surface this driver uses, restated structurally so the store takes an
 * INJECTABLE connection and nothing here depends on the package's types at build time. */
export interface KuzuLocalConnection {
  query(statement: string): Promise<KuzuLocalQueryResult>;
  prepare(statement: string): Promise<unknown>;
  execute(prepared: unknown, params: Record<string, unknown>): Promise<KuzuLocalQueryResult>;
  /** The real package's `close` is async; the store awaits whatever this returns. */
  close?(): void | Promise<void>;
}

/** Kuzu result exposing asynchronous row collection and optional native-result cleanup. */
export interface KuzuLocalQueryResult {
  getAll(): Promise<Record<string, unknown>[]>;
  /** Free the native result. The store calls it on every result as soon as it has read it. */
  close?(): void;
}

/** Read a result's rows, then free it. A `kuzu` 0.11.3 result left to the garbage collector can be
 * finalized after the database it came from, and that crashed the process with SIGSEGV: measured on
 * 2026-10-06 by replaying this store's statements on the bare package, 12 of 12 runs crashed with the
 * results left open and 0 of 9 with each result closed. */
async function readAndClose(pending: Promise<KuzuLocalQueryResult>): Promise<Record<string, unknown>[]> {
  const result = await pending;
  try {
    return await result.getAll();
  } finally {
    result.close?.();
  }
}

/** Embedded Kuzu connection/database injection, table naming, resource limits and shared recall options. */
export interface KuzuLocalStoreOptions extends MemoryStoreEmbeddingOptions {
  /**
   * An open Kuzu connection to use. When omitted, the store opens one from `database`, or opens the database at
   * the path given to `open`.
   */
  readonly connection?: KuzuLocalConnection;
  /**
   * An open Kuzu database. The store takes its connection from it, and you can take further connections from
   * the same database, for example to inspect what the store wrote. Ignored when `connection` is given.
   */
  readonly database?: KuzuLocalDatabaseHandle;
  /**
   * Node-table prefix: the store uses the tables `<prefix>Record` and `<prefix>Vector`. It is written into
   * queries as an identifier, so it must match `[A-Za-z_][A-Za-z0-9_]*`, or `open` throws.
   *
   * @default "Omega"
   */
  readonly tablePrefix?: string;
  /**
   * A function that returns the `kuzu` module, used instead of importing it. Use it when your application
   * resolves modules its own way.
   */
  readonly loadModule?: MemoryStoreOptionalModuleLoader;
  /**
   * Buffer-manager size in bytes. When omitted, the store passes 0, which Kuzu reads as "choose from physical
   * memory", not as zero bytes. Ignored when `connection` or `database` is given.
   *
   * @default 0
   */
  readonly bufferPoolSize?: number;
  /**
   * Maximum database size in bytes. When omitted, the store passes 0 and Kuzu reserves its default 8 TiB of
   * virtual address space (not memory). In an environment that limits address space, such as some test runners
   * or containers, opening then fails with `Mmap for size … failed`; set a smaller size to fix it. Ignored when
   * `connection` or `database` is given.
   *
   * @default 0
   */
  readonly maxDatabaseSize?: number;
  /**
   * Rebuild the database files after every delete so the erased content does not stay in them. Kuzu keeps
   * freed pages (neither a checkpoint nor a DROP clears them), so the only way to remove the bytes is to
   * copy the surviving rows into a fresh database and replace the old files. That costs a copy of the whole
   * store per delete. Applies only to a database the store opened from a path; with an injected
   * `connection` or `database` nothing can be rebuilt, and the store reports `physicalErasureResidual()`.
   *
   * @default true
   */
  readonly scrubOnDelete?: boolean;
}

const CHUNK = 200;
const KUZU_SIDE_SUFFIXES = [".wal", ".shadow"] as const;

function removeKuzuFiles(held: HeldStoreDirectory, name: string): void {
  for (const file of [name, ...KUZU_SIDE_SUFFIXES.map((suffix) => name + suffix)]) {
    rmSync(held.entry(file), { recursive: true, force: true });
  }
}

/** Return the prefix unchanged if it matches `[A-Za-z_][A-Za-z0-9_]*`; otherwise throw. */
export function kuzuLocalTablePrefix(prefix: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
    throw new Error(`kuzu table prefix ${JSON.stringify(prefix)} must match [A-Za-z_][A-Za-z0-9_]* — it is an identifier, not a parameter`);
  }
  return prefix;
}

/** The `(space, id)` compound key as ONE injective string — percent-encoded halves around a literal
 * `|`, so the separator cannot be forged from either half. Same construction and same reason as
 * `elasticVectorDocId` and `lanceDbVectorKey`. */
export function kuzuLocalVectorKey(space: string, recordId: string): string {
  return `${encodeURIComponent(space)}|${encodeURIComponent(recordId)}`;
}

/** An open Kuzu database, which can hand out more than one connection to itself.
 *
 * This exists because of a measured property of the engine, not for symmetry. Kuzu is EMBEDDED, so
 * the database object plays the role a server plays for pgvector or Elasticsearch. A second
 * `Database` on the same directory is therefore NOT the analogue of a second `psql` client — it is
 * closer to a second server over the same files, and measurement showed it behaves like one: a
 * write through a second `Database` handle was NOT visible to an already-open first handle (the
 * conformance kit's `F-stored-perturb` arm stayed green, which is the arm going blind). A second
 * CONNECTION on the same database is the correct analogue, and it is what the out-of-band
 * falsifier uses. */
export interface KuzuLocalDatabaseHandle {
  /** Open another connection to this same database. */
  connect(): KuzuLocalConnection;
  /** Close the database, after its connections. A store closes the database it opened itself in its own
   * `close()`, so the native database is released then rather than whenever the garbage collector reaches it;
   * one you pass as `database` stays yours to close. */
  close?(): Promise<void>;
}

/** Open a real Kuzu database. The import is dynamic and happens only here, so importing this module
 * costs nothing on a runtime where the package is absent. */
export async function openKuzuLocalDatabase(
  databasePath: string,
  options: {
    readonly loadModule?: MemoryStoreOptionalModuleLoader;
    readonly bufferPoolSize?: number;
    readonly maxDatabaseSize?: number;
  } = {}
): Promise<KuzuLocalDatabaseHandle> {
  const loaded = await loadMemoryStoreOptionalDependency(KUZU_OPTIONAL_DEPENDENCY, options.loadModule);
  const namespace = optionalDependencyNamespace(loaded);
  // `(path, bufferManagerSize, enableCompression, readOnly, maxDBSize)`. Zero means "engine
  // default" for both sizes, which is what omitting the options must keep meaning.
  const Database = requireOptionalExport<
    new (path: string, bufferManagerSize?: number, enableCompression?: boolean, readOnly?: boolean, maxDBSize?: number) => { close?(): unknown }
  >(KUZU_OPTIONAL_DEPENDENCY, namespace, "Database");
  const Connection = requireOptionalExport<new (database: unknown) => KuzuLocalConnection>(KUZU_OPTIONAL_DEPENDENCY, namespace, "Connection");
  const database = new Database(databasePath, options.bufferPoolSize ?? 0, true, false, options.maxDatabaseSize ?? 0);
  return {
    connect: () => new Connection(database),
    close: async () => {
      await database.close?.();
    }
  };
}

/** Open a real Kuzu connection against a local database directory. */
export async function openKuzuLocalConnection(
  databasePath: string,
  options: {
    readonly loadModule?: MemoryStoreOptionalModuleLoader;
    readonly bufferPoolSize?: number;
    readonly maxDatabaseSize?: number;
  } = {}
): Promise<KuzuLocalConnection> {
  return (await openKuzuLocalDatabase(databasePath, options)).connect();
}

/** Memory store backed by embedded Kuzu record/vector node tables, with configurable recall legs. */
export class KuzuLocalMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "kuzu-local";

  private connection: KuzuLocalConnection;
  private readonly prefix: string;
  /** The database this store opened itself, closed with it; undefined when the caller passed one in. */
  private ownedDatabase: KuzuLocalDatabaseHandle | undefined;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  private nextSeq = 1;
  private readonly file: PinnedStoreFile | undefined; // the database this store opened by path: rebuilt only in the directory it was opened in
  private readonly openOptions: KuzuLocalStoreOptions;
  private residue = false;

  private constructor(
    file: PinnedStoreFile | undefined,
    connection: KuzuLocalConnection,
    private readonly options: KuzuLocalStoreOptions,
    ownedDatabase: KuzuLocalDatabaseHandle | undefined,
    readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.file = file;
    this.openOptions = options;
    this.connection = connection;
    this.prefix = kuzuLocalTablePrefix(ownField(options, "tablePrefix") ?? "Omega");
    this.ownedDatabase = ownedDatabase;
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

  /** Open the store. Throws {@link MemoryStoreOptionalDependencyError} — named, with the install
   * line — when `kuzu` is absent, and never falls back to another backend. */
  static async open(databasePath: string, options: KuzuLocalStoreOptions = {}): Promise<KuzuLocalMemoryStore> {
    const tenancy = resolveMemoryTenancy(options.tenancy), injected = ownField(options, "connection") ?? ownField(options, "database")?.connect(); // tenancy first
    let ownedDatabase: KuzuLocalDatabaseHandle | undefined;
    let connection = injected; const file = injected !== undefined || databasePath === "" || databasePath === ":memory:" ? undefined : new PinnedStoreFile(kuzuFilePath(databasePath)); // those two names are an in-memory database
    if (connection === undefined) {
      // A crash between the rebuild and its rename leaves the finished copy beside a missing database.
      if (file !== undefined && !existsSync(file.path) && existsSync(`${file.path}.rebuild`)) {
        const held = file.directory.hold("write"); try { renameSync(held.entry(`${file.name}.rebuild`), held.entry(file.name)); } finally { held.closeSync(); }
      }
      ownedDatabase = await openKuzuLocalDatabase(file?.path ?? databasePath, {
        ...(options.loadModule !== undefined ? { loadModule: options.loadModule } : {}),
        ...(options.bufferPoolSize !== undefined ? { bufferPoolSize: options.bufferPoolSize } : {}),
        ...(options.maxDatabaseSize !== undefined ? { maxDatabaseSize: options.maxDatabaseSize } : {})
      });
      connection = ownedDatabase.connect();
    }
    try { file?.directory.refuseMovedSync(); // the engine opens by path
      const store = new KuzuLocalMemoryStore(file, connection, options, ownedDatabase, tenancy);
      await store.ensureSchema();
      await store.learnSeq();
      return store;
    } catch (error) {
      // A refused prefix or a failed schema step must not strand the database this call opened.
      if (ownedDatabase !== undefined) {
        await connection.close?.();
        await ownedDatabase.close?.();
      }
      throw error;
    }
  }

  private recordTable(): string {
    return `${this.prefix}Record`;
  }

  private vectorTable(): string {
    return `${this.prefix}Vector`;
  }

  private async ensureSchema(): Promise<void> {
    await readAndClose(
      this.connection.query(`CREATE NODE TABLE IF NOT EXISTS ${this.recordTable()}(id STRING, seq INT64, document STRING, PRIMARY KEY(id))`)
    );
    await readAndClose(
      this.connection.query(
        `CREATE NODE TABLE IF NOT EXISTS ${this.vectorTable()}(k STRING, space STRING, id STRING, exact STRING, PRIMARY KEY(k))`
      )
    );
  }

  /** Re-learn the insertion counter from what is already stored, so a REOPENED store continues the
   * order rather than restarting it. */
  private async learnSeq(): Promise<void> {
    const rows = await readAndClose(this.connection.query(`MATCH (r:${this.recordTable()}) RETURN max(r.seq) AS m`));
    const max = Number(rows[0]?.["m"] ?? 0);
    this.nextSeq = (Number.isFinite(max) ? max : 0) + 1;
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" } {
    return {
      retrievalMode: "exact",
      capabilities: {
        backend: "vector",
        keywordSearch: true,
        vectorSearch: true,
        // These report the RECALL LEG's availability, not Kuzu's own graph capability — see the
        // module header on why the association graph is deliberately not pushed into Cypher.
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

  private async run(statement: string, params: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const prepared = await this.connection.prepare(statement);
    return readAndClose(this.connection.execute(prepared, params));
  }

  async put(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">, _opts?: MemoryStoreMutationOptions): Promise<MemoryRecord> {
    memoryOperationActor(_opts == null ? undefined : ownField(_opts, "actor"), "put"); return this.putExact(createMemoryRecord(memoryCallerRecord(record, this.tenancy), this.options)); // S4c round 3: the options' own actor (P-POLL B2), its ids through the one boundary; multi-tenant: a record naming no orgId is refused first
  }

  /** Persist a record EXACTLY as given: one STRING property Kuzu round-trips byte-for-byte, never
   * parsed and re-serialized between here and `loadAll`. `MERGE` keeps a REPLACED record's position
   * and gives a new one the next slot. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    await this.run(
      `MERGE (r:${this.recordTable()} {id: $id}) ON CREATE SET r.seq = $seq, r.document = $document ON MATCH SET r.document = $document`,
      { id: record.id, seq: this.nextSeq, document: JSON.stringify(record) }
    );
    // Only consume the slot when the MERGE actually created a node; a replace keeps its position.
    const rows = await this.run(`MATCH (r:${this.recordTable()} {id: $id}) RETURN r.seq AS seq`, { id: record.id });
    if (Number(rows[0]?.["seq"] ?? 0) === this.nextSeq) {
      this.nextSeq += 1;
    }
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
    const before = await this.run(`MATCH (r:${this.recordTable()} {id: $id}) RETURN count(r) AS n`, { id });
    await this.run(`MATCH (r:${this.recordTable()} {id: $id}) DELETE r`, { id });
    // EVERY space, not only the current embedder's: a stale vector left behind would be served
    // without re-embedding if the id were re-put under that other embedder.
    await this.run(`MATCH (v:${this.vectorTable()}) WHERE v.id = $id DELETE v`, { id });
    const existed = Number(before[0]?.["n"] ?? 0) > 0;
    if (existed) {
      await this.scrub();
    }
    return existed;
  }

  /** True when a delete may have left the erased bytes in the database files. See `scrubOnDelete`. */
  physicalErasureResidual(): boolean {
    return this.residue;
  }

  /** Kuzu keeps freed pages and old overflow pages after DELETE, a checkpoint and DROP TABLE alike
   * (measured), so erasure rebuilds: copy the surviving rows into a fresh database next to the old one,
   * close both, remove the old files and move the new ones into place, then reopen. */
  private async scrub(): Promise<void> {
    const file = this.file; if (this.openOptions.scrubOnDelete === false || this.ownedDatabase === undefined || file === undefined) { // an in-memory database has no file to rebuild
      this.residue = true;
      return;
    }
    // The rebuild copies this store's two tables only. A database that holds anything else (another
    // store's prefix, a user table) would lose it, so leave such a database alone and report the residue.
    const own = new Set([this.recordTable(), this.vectorTable()]);
    const tables = await readAndClose(this.connection.query("CALL show_tables() RETURN *"));
    if (tables.some((row) => !own.has(String(row["name"])))) {
      this.residue = true;
      return;
    }
    const fresh = `${file.path}.rebuild`, freshName = `${file.name}.rebuild`;
    this.inDirectory(file, (held) => removeKuzuFiles(held, freshName));
    const opts = {
      ...(this.openOptions.loadModule !== undefined ? { loadModule: this.openOptions.loadModule } : {}),
      ...(this.openOptions.bufferPoolSize !== undefined ? { bufferPoolSize: this.openOptions.bufferPoolSize } : {}),
      ...(this.openOptions.maxDatabaseSize !== undefined ? { maxDatabaseSize: this.openOptions.maxDatabaseSize } : {})
    };
    const rebuilt = await openKuzuLocalDatabase(fresh, opts);
    const target = rebuilt.connect();
    try { file.directory.refuseMovedSync(); // the engine opens by path: no row is copied into another directory
      const exec = async (statement: string, params: Record<string, unknown> = {}) => {
        const prepared = await target.prepare(statement);
        return readAndClose(target.execute(prepared, params));
      };
      await readAndClose(target.query(`CREATE NODE TABLE ${this.recordTable()}(id STRING, seq INT64, document STRING, PRIMARY KEY(id))`));
      await readAndClose(target.query(`CREATE NODE TABLE ${this.vectorTable()}(k STRING, space STRING, id STRING, exact STRING, PRIMARY KEY(k))`));
      const records = await this.run(`MATCH (r:${this.recordTable()}) RETURN r.id AS id, r.seq AS seq, r.document AS document`, {});
      for (const row of records) {
        await exec(`CREATE (:${this.recordTable()} {id: $id, seq: $seq, document: $document})`, row);
      }
      const vectors = await this.run(`MATCH (v:${this.vectorTable()}) RETURN v.k AS k, v.space AS space, v.id AS id, v.exact AS exact`, {});
      for (const row of vectors) {
        await exec(`CREATE (:${this.vectorTable()} {k: $k, space: $space, id: $id, exact: $exact})`, row);
      }
    } catch (error) {
      await target.close?.();
      await rebuilt.close?.();
      this.residue = true;
      try { this.inDirectory(file, (held) => removeKuzuFiles(held, freshName)); } catch { /* the error below says why */ }
      throw error;
    }
    await target.close?.();
    await rebuilt.close?.();
    const replaced = this.hold(file); try { await this.connection.close?.(); // the directory is checked and held before the old database is given up
    await this.ownedDatabase.close?.();
    // rename(2) replaces the old file in one step, so a crash leaves the old or the new database at the
    // path, never none. Side files go after: the closed fresh database has none, the old ones are stale.
    renameSync(replaced.entry(freshName), replaced.entry(file.name));
    for (const suffix of KUZU_SIDE_SUFFIXES) {
      if (existsSync(replaced.entry(freshName + suffix))) {
        renameSync(replaced.entry(freshName + suffix), replaced.entry(file.name + suffix));
      } else {
        rmSync(replaced.entry(file.name + suffix), { force: true });
      }
    } } catch (error) { this.residue = true; throw replaced.namedByPath(error); } finally { replaced.closeSync(); }
    try { file.directory.refuseMovedSync();
      this.ownedDatabase = await openKuzuLocalDatabase(file.path, opts);
      this.connection = this.ownedDatabase.connect(); file.directory.refuseMovedSync();
    } catch (error) {
      this.residue = true;
      throw error;
    }
  }

  /** The identical retrieval law, over records that happen to live in Kuzu. */
  async search(given: MemoryQuery, selection?: { readonly selector?: MemorySelector; readonly pickLimit?: number }): Promise<MemorySearchResult[]> {
    const query = memoryCallerQuery(given, this.tenancy), records = await this.loadAll(); // multi-tenant: the query is checked first
    const admitted = admittedMemoryRecords(records, query);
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
    const rows = await readAndClose(
      this.connection.query(
        `MATCH (r:${this.recordTable()}) RETURN r.id AS id, r.seq AS seq, r.document AS document ORDER BY r.seq ASC, r.id ASC`
      )
    );
    const records: MemoryRecord[] = [];
    for (const row of rows) {
      const document = row["document"];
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
    const space = this.space();
    const known = new Set<string>();
    for (const row of await this.run(`MATCH (v:${this.vectorTable()}) WHERE v.space = $space RETURN v.id AS id`, { space })) {
      const id = row["id"];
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
    let count = 0;
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      await this.run(
        `MERGE (v:${this.vectorTable()} {k: $k}) ON CREATE SET v.space = $space, v.id = $id, v.exact = $exact ON MATCH SET v.exact = $exact`,
        { k: kuzuLocalVectorKey(space, record.id), space, id: record.id, exact: JSON.stringify(result.vector) }
      );
      count += 1;
    }
    return count;
  }

  /** Serve the embedding leg from Kuzu. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector. The admitted-id clamp is pushed down as a bound `IN` parameter
   * and the embedder space is an `AND` term — a row from another model cannot be returned. */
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
      const rows = await this.run(
        `MATCH (v:${this.vectorTable()}) WHERE v.space = $space AND v.id IN $ids RETURN v.id AS id, v.exact AS exact`,
        { space, ids }
      );
      for (const row of rows) {
        const id = row["id"];
        const exact = row["exact"];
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
    // An INJECTED connection, or one drawn from an injected database, belongs to the caller. When the store
    // opened the database itself it closes both, connection first; every result was already closed as read.
    if (this.ownedDatabase !== undefined) {
      await this.connection.close?.();
      await this.ownedDatabase.close?.();
    }
  }

  /** Hold the database's directory; when it was replaced the rebuild stops before the old database is given up, and the deleted bytes stay (`physicalErasureResidual`). */
  private hold(file: PinnedStoreFile): HeldStoreDirectory {
    try { return file.directory.hold("write"); } catch (error) { this.residue = true; throw error; }
  }
  private inDirectory(file: PinnedStoreFile, run: (held: HeldStoreDirectory) => void): void {
    const held = this.hold(file);
    try { run(held); } catch (error) { throw held.namedByPath(error); } finally { held.closeSync(); }
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
/** The file the engine opens for `databasePath`: it puts the home directory in place of a leading `~` (also in `~name`), and so must whoever resolves the path first. */
function kuzuFilePath(databasePath: string): string {
  if (!databasePath.startsWith("~")) return databasePath;
  return `${process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] ?? ""}${databasePath.slice(1)}`;
}
