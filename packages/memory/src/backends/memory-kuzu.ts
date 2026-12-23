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
import { declareMemoryStoreWriteGate } from "../internal/declare-store-write-gate.js";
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
 * KUZU, OVER ITS HTTP SERVER: records and vectors in an embedded graph database driven remotely.
 *
 * Kuzu is cognee's DEFAULT graph store, which is why it is in this program at all. The row it buys
 * here is deliberately the REMOTE one: `kuzudb/api-server`, the official server image (the `kuzudb`
 * Docker Hub org, `0.11.2`, arm64+amd64, pushed 2025-10-10 — verified to exist as a published
 * artifact before a line of this file was written, because "there is no official remote artifact"
 * would itself have been the row). Kuzu-LOCAL, the in-process native library, is a different
 * subject with a different failure surface and is not this module.
 *
 * The server's whole API was read out of the image rather than out of documentation
 * (`/home/node/app/index.js` and `explorer/src/server/`): `GET /` returns
 * `{status, version, storageVersion, mode}`, and `POST /cypher` takes `{query, params}` and answers
 * `{rows, dataTypes, isSchemaChanged, isMultiStatement}`, or a 400 carrying `{error}`.
 *
 * ## The same law, the same bar
 *
 * Structurally this is `QdrantMemoryStore` again, and that repetition is the point of the seam:
 * `search` loads every record, admits, resolves the four legs and calls the identical
 * `searchMemoryRecords`. The backend serves candidates and vectors and NEVER ranks. It is held to
 * the identical bar by the identical suite (`memory-store-conformance.ts`).
 *
 * `store strings, not structures` applies unchanged: the record and the exact float64 vector each
 * ride in a `STRING` column. Verified against the live server that such a string round-trips
 * byte-for-byte — `0.12345678901234568`, a non-ASCII `é`, an escaped quote and an embedded newline
 * all came back intact.
 *
 * ## Three properties of THIS server, each measured against it before being asserted
 *
 *  - **An empty LIST parameter WEDGES the server, permanently.** `{"ids": []}` bound to a
 *    `WHERE n.id IN $ids` prepared statement never returns: the HTTP request hangs, every later
 *    request on that process hangs too, the container stays `running` and the log prints nothing.
 *    Reproduced from a clean start in isolation (a non-empty list on the identical statement answers
 *    normally), so it is a property of the server rather than of a poisoned database. This is why
 *    {@link KuzuMemoryStore.vectorSearch} refuses an empty admitted set BEFORE building a query, and
 *    why no code path in this file can emit a `[]` parameter. It is the sharper cousin of Qdrant's
 *    400 on a missing `vector` field: a driver written from the docs would have hit it mid-run and
 *    read it as an infrastructure stall.
 *  - **Table names cannot be parameterised**, so the collection-prefix equivalent is interpolated —
 *    and therefore {@link assertKuzuIdentifier} refuses anything that is not `[A-Za-z_][A-Za-z0-9_]*`
 *    at construction. Every VALUE travels as a prepared-statement parameter; nothing else is ever
 *    interpolated into Cypher.
 *  - **`INT64` comes back as a JSON number** here (measured), but the server stringifies BigInt
 *    through its own `int128Replacer`, so {@link readSeq} accepts number-or-numeric-string. Trusting
 *    only the observed shape would leave a driver that breaks on a corpus large enough to leave the
 *    safe-integer range.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - **No ANN mode, and no pretence of one.** Kuzu's vector index is an extension the API server
 *    does not expose, so this store serves the embedding leg from stored exact vectors only. There
 *    is no `retrievalMode` knob because there is no second mode to select — a knob that can only
 *    take one value is the decoration `describe()` exists to prevent.
 *  - `search` loads every record, exactly as pgvector's and Qdrant's do, for the same measured
 *    reason: a scope-filtered load deletes the intermediate nodes multi-hop traversal routes through.
 *  - Insertion order is carried by a `seq` column assigned by THIS process and re-learned at `open`;
 *    single-writer is the supported deployment, as with every driver in this family that is not
 *    backed by a server-side sequence.
 *  - Records are nodes. No edges are written: this store owes the retrieval contract, and the
 *    association graph is computed above the backend by `createMemoryGraphRecall`. Modelling
 *    memories as a Kuzu graph is a different product and would move the ranking law into the
 *    backend, which is the one thing this seam exists to forbid.
 *  - `backend: "external"` rather than `"vector"`: this server has no vector index, and declaring
 *    one would advertise a surface it cannot serve.
 */

/** One `POST /cypher` round trip. Injectable so a deployment brings its own auth/transport and so
 * the unit tests can record every request without a daemon. */
export interface KuzuHttpClient {
  cypher(query: string, params?: Record<string, unknown>): Promise<KuzuCypherResult>;
  close?(): Promise<void>;
}

/** The server's answer, narrowed to what this driver reads. */
export interface KuzuCypherResult {
  readonly rows: readonly Record<string, unknown>[];
}

/** Options for the default HTTP transport of `KuzuMemoryStore`, which talks to a Kuzu API server. */
export interface KuzuFetchClientOptions {
  /**
   * Base URL of the Kuzu API server.
   *
   * @default "http://127.0.0.1:8000"
   */
  readonly url?: string;
  /** The complete `Authorization` header value, sent when set. When omitted, requests carry no credentials. */
  readonly authorization?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: plain `fetch`, no SDK — one fewer dependency to audit and version. */
export function createKuzuFetchClient(options: KuzuFetchClientOptions = {}): KuzuHttpClient {
  const base = (ownField(options, "url") ?? "http://127.0.0.1:8000").replace(/\/$/, "");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async cypher(query: string, params?: Record<string, unknown>): Promise<KuzuCypherResult> {
      const response = await doFetch(`${base}/cypher`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(ownField(options, "authorization") !== undefined ? { authorization: ownField(options, "authorization")! } : {})
        },
        body: JSON.stringify(params === undefined ? { query } : { query, params })
      });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      if (!response.ok) {
        const message = (parsed as { error?: unknown } | undefined)?.error;
        throw new Error(`kuzu POST /cypher -> ${response.status}: ${typeof message === "string" ? message : text.slice(0, 300)}`);
      }
      const rows = (parsed as { rows?: unknown } | undefined)?.rows;
      return { rows: Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [] };
    }
  };
}

/** Kuzu transport, validated table-name prefix, and shared embedding/retrieval configuration. */
export interface KuzuStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit to build a fetch client from {@link kuzu}. */
  readonly client?: KuzuHttpClient;
  /**
   * Options for the default fetch client. Ignored when {@link client} is supplied.
   *
   * @default {}
   */
  readonly kuzu?: KuzuFetchClientOptions;
  /**
   * Table-name prefix, so two tenants can share a server without sharing tables. It is written into DDL, so it
   * must match `[A-Za-z_][A-Za-z0-9_]*`, or `open` throws.
   *
   * @default "omega_memory"
   */
  readonly tablePrefix?: string;
}

/** Rows per write statement, and per read page. */
const WRITE_CHUNK = 200;
const READ_PAGE = 1000;

/**
 * Table names cannot be prepared-statement parameters, so a prefix reaches Cypher by interpolation
 * and is the ONE place this driver builds a query from a caller's string. It is therefore refused
 * unless it is a bare identifier — the check is here rather than at the call site so that no future
 * caller can route around it.
 */
export function assertKuzuIdentifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`kuzu table prefix must match [A-Za-z_][A-Za-z0-9_]*, got ${JSON.stringify(name)}`);
  }
  return name;
}

/** `INT64` arrives as a number today and as a numeric string whenever the server's BigInt replacer
 * fires. Both are accepted; anything else is not a sequence and the row is dropped by the caller. */
function readSeq(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    return Number(value);
  }
  return undefined;
}

/** Kuzu HTTP/Cypher-backed store with separate record/vector node tables and locally scored exact vectors. */
export class KuzuMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "kuzu";

  private readonly client: KuzuHttpClient;
  private readonly recordsTable: string;
  private readonly vectorsTable: string;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: KuzuHttpClient, private readonly options: KuzuStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    const prefix = assertKuzuIdentifier(ownField(options, "tablePrefix") ?? "omega_memory");
    this.recordsTable = `${prefix}_records`;
    this.vectorsTable = `${prefix}_vectors`;
    // The same four resolvers, in the same order, as `InMemoryMemoryStore` and `QdrantMemoryStore`.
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

  /** Open a store, creating both node tables if absent, and learn the existing seq map. */
  static async open(options: KuzuStoreOptions = {}): Promise<KuzuMemoryStore> {
    const client = ownField(options, "client") ?? createKuzuFetchClient(ownField(options, "kuzu") ?? {});
    const store = new KuzuMemoryStore(client, options);
    await store.setupTables();
    await store.learnSequence();
    return store;
  }

  private async setupTables(): Promise<void> {
    await this.client.cypher(
      `CREATE NODE TABLE IF NOT EXISTS ${this.recordsTable}(id STRING, scope STRING, seq INT64, record STRING, PRIMARY KEY (id))`
    );
    await this.client.cypher(
      `CREATE NODE TABLE IF NOT EXISTS ${this.vectorsTable}(id STRING, embedder_id STRING, exact STRING, PRIMARY KEY (id))`
    );
  }

  private async learnSequence(): Promise<void> {
    for (const row of await this.readPaged(this.recordsTable, "n.id AS id, n.seq AS seq")) {
      const id = typeof row.id === "string" ? row.id : undefined;
      const seq = readSeq(row.seq);
      if (id !== undefined && seq !== undefined) {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  /**
   * Read a whole table in deterministic pages. `ORDER BY n.seq` makes the paging total rather than
   * merely bounded: the server hands back no cursor, and paging an UNORDERED result would silently
   * skip rows. Skip/limit are interpolated because they are integers this module computes; no
   * caller string reaches Cypher here.
   */
  private async readPaged(table: string, projection: string): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    for (let skip = 0; ; skip += READ_PAGE) {
      const page = await this.client.cypher(
        `MATCH (n:${table}) RETURN ${projection} ORDER BY n.seq SKIP ${skip} LIMIT ${READ_PAGE}`
      );
      rows.push(...page.rows);
      if (page.rows.length < READ_PAGE) {
        return rows;
      }
    }
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> {
    return {
      capabilities: {
        backend: "external",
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

  /** Persist a record EXACTLY as given — the migration/replication half of the contract, and what
   * makes the conformance diff a byte diff. Same contract as `QdrantMemoryStore.putExact`. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    // A replaced record keeps its seq (pgvector's `ON CONFLICT` keeps its bigserial); a new one is next.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.cypher(
      `MERGE (n:${this.recordsTable} {id: $id}) SET n.scope = $scope, n.seq = $seq, n.record = $record`,
      { id: record.id, scope: record.scope, seq, record: JSON.stringify(record) }
    );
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
    const existed = this.seqById.has(id) || (await this.loadAll()).some((record) => record.id === id);
    await this.client.cypher(`MATCH (n:${this.recordsTable} {id: $id}) DELETE n`, { id });
    await this.client.cypher(`MATCH (n:${this.vectorsTable} {id: $id}) DELETE n`, { id });
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Kuzu — line for line the
   * shape of `QdrantMemoryStore.search`, which is the whole claim of the seam. */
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
    const rows = await this.readPaged(this.recordsTable, "n.id AS id, n.seq AS seq, n.record AS record");
    const parsed: { seq: number; record: MemoryRecord }[] = [];
    for (const row of rows) {
      const seq = readSeq(row.seq);
      if (typeof row.record !== "string" || seq === undefined) {
        continue;
      }
      let candidate: unknown;
      try {
        candidate = JSON.parse(row.record);
      } catch {
        continue;
      }
      const record = candidate as Partial<MemoryRecord>;
      if (typeof record.id === "string" && typeof record.content === "string" && typeof ownField(record, "scope") === "string") {
        parsed.push({ seq, record: record as MemoryRecord });
      }
    }
    // `ORDER BY n.seq` already returns insertion order; the sort keeps that true if a future page
    // path stops guaranteeing it, and costs nothing at these sizes.
    parsed.sort((a, b) => a.seq - b.seq);
    return parsed.map((row) => row.record);
  }

  /** Embed every record that has no stored vector IN THIS EMBEDDER'S SPACE, and persist. Explicit,
   * chunked, degraded-refusing — the same contract as `QdrantMemoryStore.indexVectors`, including
   * the `embedder_id` space rule: a row from another embedder is MISSING, and the write REPLACES it. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const known = await this.storedVectorIds();
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(
      this.embedder,
      missing.map((record) => memoryRecordEmbeddingText(record)),
      "document"
    );
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; persisting one would pin
      // a transient outage into every future cosine, durably.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      rows.push({
        id: record.id,
        embedder_id: this.embedder.id ?? "unknown",
        // The exact float64 vector as a STRING, so nothing between here and the disk can renumber it.
        exact: JSON.stringify(result.vector)
      });
    }
    for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
      const chunk = rows.slice(start, start + WRITE_CHUNK);
      // Guarded by the loop bound: `chunk` is never empty, and an empty LIST parameter wedges this
      // server permanently (module header).
      await this.client.cypher(
        `UNWIND $rows AS row MERGE (n:${this.vectorsTable} {id: row.id}) SET n.embedder_id = row.embedder_id, n.exact = row.exact`,
        { rows: chunk }
      );
    }
    return rows.length;
  }

  private async storedVectorIds(): Promise<Set<string>> {
    const rows = await this.client.cypher(
      `MATCH (n:${this.vectorsTable}) WHERE n.embedder_id = $eid RETURN n.id AS id`,
      { eid: this.embedder?.id ?? "unknown" }
    );
    const ids = new Set<string>();
    for (const row of rows.rows) {
      if (typeof row.id === "string") {
        ids.add(row.id);
      }
    }
    return ids;
  }

  /** Serve the embedding leg from Kuzu. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector — every decline a fallback, none an error. The admitted-id
   * filter is pushed down, and the `embedder_id` filter sits beside it: a store whose index predates
   * the current embedder serves NO vectors rather than wrong ones.
   *
   * The empty-`recordIds` guard is load-bearing beyond politeness: binding `[]` to `$ids` hangs this
   * server for good (module header), so the decline MUST happen before the query is built. */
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
    for (let start = 0; start < request.recordIds.length; start += WRITE_CHUNK) {
      const ids = request.recordIds.slice(start, start + WRITE_CHUNK);
      const page = await this.client.cypher(
        `MATCH (n:${this.vectorsTable}) WHERE n.embedder_id = $eid AND n.id IN $ids RETURN n.id AS id, n.exact AS exact`,
        { eid: this.embedder.id ?? "unknown", ids: [...ids] }
      );
      for (const row of page.rows) {
        if (typeof row.id !== "string" || typeof row.exact !== "string") {
          continue;
        }
        let vector: unknown;
        try {
          vector = JSON.parse(row.exact);
        } catch {
          continue;
        }
        if (Array.isArray(vector) && vector.every((value) => typeof value === "number")) {
          matches.push({ id: row.id, vector });
        }
      }
    }
    return {
      queryEmbedding,
      matches,
      ...(this.embedder.id !== undefined ? { embedderId: this.embedder.id } : {})
    };
  }

  /** Drop this store's two tables. The kit builds a fresh store per arm and a server that keeps
   * yesterday's tables is measuring yesterday's corpus. */
  async dropTables(): Promise<void> {
    await this.client.cypher(`DROP TABLE IF EXISTS ${this.recordsTable}`);
    await this.client.cypher(`DROP TABLE IF EXISTS ${this.vectorsTable}`);
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
import { sameHostFetch } from "../same-host-fetch.js";
