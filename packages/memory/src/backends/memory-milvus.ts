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
 * MILVUS, OVER ITS RESTful API v2: records and vectors in the vector database both rival memory
 * frameworks name.
 *
 * Milvus is on cognee's supported list AND on mem0's, and it is the backend this program CUT twice
 * (`BACKENDS-2026-08-07.md`, `BACKENDS-TRANCHE2-2026-08-08.md` §3) rather than fake. It is built
 * here on the REST surface — `POST /v2/vectordb/...` on the standalone server — precisely so that no
 * gRPC/protobuf dependency enters this package: the transport is the same injectable `fetch` every
 * other driver in this family takes. mem0's own Milvus test is mock-only, so a daemon-proven row
 * here is evidence neither framework has.
 *
 * ## The same law, the same bar
 *
 * `search` loads every record, admits, resolves the four legs and calls the identical
 * `searchMemoryRecords`. The backend serves candidates and vectors and NEVER ranks. Held to the
 * identical bar by the identical suite (`memory-store-conformance.ts`), and the `store strings, not
 * structures` rule is unchanged: the record and the exact float64 vector each ride in a `VarChar`,
 * because Milvus's native vector is float32 and would silently renumber a float64 score input.
 *
 * ## Five properties of THIS server, each probed against a live daemon BEFORE the driver asserted it
 *
 * (The rule that caught Qdrant's 400 on a missing `vector` field. Every one of these was measured
 * against `milvusdb/milvus:v2.5.14` on arm64, not read from documentation.)
 *
 *  1. **A collection MUST contain a vector field** — a records-only schema is refused outright with
 *     `code 1100, "schema does not contain vector field"`. Qdrant accepts a payload-only collection;
 *     Milvus does not. Both collections here therefore carry {@link PLACEHOLDER_VECTOR}, a 2-dim
 *     field that exists ONLY to satisfy that rule and is never read, never scored, and never
 *     searched. It is documented rather than hidden because a dimension nobody uses is exactly the
 *     kind of decoration that later gets mistaken for an ANN path.
 *  2. **`indexParams` passed to `collections/create` does not necessarily produce an index.** The
 *     create returned success and the subsequent load failed with `code 700, "index not found"`. The
 *     index is therefore created EXPLICITLY through `/indexes/create`, and the failure mode is named
 *     here because "create said OK" is precisely how it hides.
 *  3. **A collection is not queryable until it is LOADED.** Before `/collections/load` every query
 *     fails with `code 101, "collection not loaded"`. Load is asynchronous, so {@link ensureLoaded}
 *     polls `get_load_state` for `LoadStateLoaded` rather than assuming the call that returned means
 *     the state that follows.
 *  4. **Reads lag writes unless consistency is demanded.** Every query this driver issues carries
 *     `consistencyLevel: "Strong"` — the Elasticsearch `refresh=true` lesson in Milvus clothes. A
 *     store whose reads lag its own writes cannot survive an equivalence bar, and would fail it
 *     intermittently, which is worse than failing it outright.
 *  5. **`offset + limit` is capped at 16384** (`code 65535` beyond it), and query results carry no
 *     cursor and no ordering guarantee. Paging by offset is therefore not merely bounded but
 *     UNSOUND. {@link loadAll} pages by disjoint `seq` WINDOWS instead, after discovering an upper
 *     bound by exponential probe — total coverage that does not depend on the server ordering
 *     anything. Elasticsearch's `search_after` had to solve the same problem; Milvus gives no such
 *     tool, so the ordering the driver needs is one the driver itself wrote.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - **No ANN mode.** Milvus HAS an ANN index and this driver deliberately does not use it: the
 *    byte-identical arm needs the stored float64 vectors and nothing else, so an ANN path would be a
 *    second, non-byte-identical mode whose rank-delta this lane did not measure. Declaring a mode
 *    nobody measured is the decoration `describe()` exists to prevent; the placeholder-vector field
 *    is where a future ANN arm would attach.
 *  - **`VarChar` is capped at {@link VARCHAR_MAX} characters**, which bounds BOTH a record's JSON and
 *    a serialised vector. At 65535 that is roughly a 3,000-dimension float64 vector; a wider
 *    embedder needs a different column strategy, and this store would rather refuse loudly than
 *    truncate a score input silently.
 *  - `search` loads every record, exactly as pgvector's and Qdrant's do, for the same measured
 *    reason: a scope-filtered load deletes the intermediate nodes multi-hop traversal routes through.
 *  - Insertion order is carried by a `seq` field assigned by THIS process and re-learned at `open`;
 *    single-writer is the supported deployment, as with every driver in this family.
 */

/** Milvus answers HTTP 200 for application errors and puts the verdict in `code`. */
export interface MilvusHttpClient {
  request(path: string, body: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for the default HTTP transport of `MilvusMemoryStore`. */
export interface MilvusFetchClientOptions {
  /**
   * Base URL of the server.
   *
   * @default "http://127.0.0.1:19530"
   */
  readonly url?: string;
  /** A token for Milvus or Zilliz Cloud authentication, sent as `Authorization: Bearer …` when set. */
  readonly token?: string;
  /** Ignored: the client sends no database name, so every request goes to the server's default database. */
  readonly database?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: plain `fetch`, no SDK and no gRPC — one fewer dependency to audit. */
export function createMilvusFetchClient(options: MilvusFetchClientOptions = {}): MilvusHttpClient {
  const base = (ownField(options, "url") ?? "http://127.0.0.1:19530").replace(/\/$/, ""); // own options only
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(path: string, body: unknown): Promise<unknown> {
      const response = await doFetch(`${base}/v2/vectordb${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(ownField(options, "token") !== undefined ? { authorization: `Bearer ${ownField(options, "token")}` } : {})
        },
        body: JSON.stringify(body ?? {})
      });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      if (!response.ok) {
        throw new Error(`milvus POST ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      // A non-zero `code` on an HTTP 200 is the shape that turns "the write failed" into "the write
      // happened" for any driver that only checks the status line.
      const code = (parsed as { code?: unknown } | undefined)?.code;
      if (typeof code === "number" && code !== 0) {
        const message = (parsed as { message?: unknown }).message;
        throw new Error(`milvus POST ${path} -> code ${code}: ${typeof message === "string" ? message : "(no message)"}`);
      }
      return parsed;
    }
  };
}

/** Embedding settings, Milvus transport, collection prefix, and collection-load timeout in milliseconds. */
export interface MilvusStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit to build a fetch client from {@link milvus}. */
  readonly client?: MilvusHttpClient;
  /**
   * Options for the default fetch client. Ignored when {@link client} is supplied.
   *
   * @default {}
   */
  readonly milvus?: MilvusFetchClientOptions;
  /**
   * Collection prefix: the store uses `<prefix>_records` and `<prefix>_vectors`, so two tenants can share a
   * server without sharing collections.
   *
   * @default "omega_memory"
   */
  readonly collectionPrefix?: string;
  /**
   * How long `open` waits for a collection to finish loading, in milliseconds, before it throws. Loading can be
   * slow on a busy or small server.
   *
   * @default 120000
   */
  readonly loadTimeoutMs?: number;
}

/** Milvus's own ceiling for a `VarChar` field. */
export const VARCHAR_MAX = 65535;
/** The 2-dim field that exists only because Milvus refuses a collection without a vector. Never
 * read, never scored. Non-zero so a COSINE index cannot reject it. */
const PLACEHOLDER_VECTOR = [1, 0];
const PLACEHOLDER_DIM = 2;
/** Rows per write request — same bound, same reason as pgvector's `VECTOR_WRITE_CHUNK`. */
const WRITE_CHUNK = 200;
/** Rows per `seq` window. Must stay under Milvus's 16384 `offset + limit` ceiling. */
const READ_WINDOW = 4096;

interface MilvusRow {
  readonly [field: string]: unknown;
}

function rowsOf(response: unknown): MilvusRow[] {
  const data = (response as { data?: unknown } | undefined)?.data;
  return Array.isArray(data) ? (data as MilvusRow[]) : [];
}

/** `Int64` may arrive as a number or, for large values, as a string. Both are accepted. */
function readSeq(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    return Number(value);
  }
  return undefined;
}

/** Milvus-backed record/vector collections using shared memory admission and ranking over loaded records. */
export class MilvusMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "milvus";

  private readonly client: MilvusHttpClient;
  private readonly recordsCollection: string;
  private readonly vectorsCollection: string;
  private readonly loadTimeoutMs: number;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: MilvusHttpClient, private readonly options: MilvusStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    const prefix = ownField(options, "collectionPrefix") ?? "omega_memory";
    this.recordsCollection = `${prefix}_records`;
    this.vectorsCollection = `${prefix}_vectors`;
    this.loadTimeoutMs = options.loadTimeoutMs ?? 120_000;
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

  /** Open a store, creating/indexing/loading both collections if absent, and learn the seq map. */
  static async open(options: MilvusStoreOptions = {}): Promise<MilvusMemoryStore> {
    const client = ownField(options, "client") ?? createMilvusFetchClient(ownField(options, "milvus") ?? {});
    const store = new MilvusMemoryStore(client, options);
    await store.ensureCollection(store.recordsCollection, [
      { fieldName: "scope", dataType: "VarChar", elementTypeParams: { max_length: 256 } },
      { fieldName: "seq", dataType: "Int64" },
      { fieldName: "record", dataType: "VarChar", elementTypeParams: { max_length: VARCHAR_MAX } }
    ]);
    await store.ensureCollection(store.vectorsCollection, [
      { fieldName: "embedder_id", dataType: "VarChar", elementTypeParams: { max_length: 256 } },
      { fieldName: "seq", dataType: "Int64" },
      { fieldName: "exact", dataType: "VarChar", elementTypeParams: { max_length: VARCHAR_MAX } }
    ]);
    await store.learnSequence();
    return store;
  }

  /** Create, index and load one collection. All three steps are separate on purpose: create alone
   * leaves a collection that cannot be loaded, and load alone leaves one that cannot be queried. */
  private async ensureCollection(name: string, fields: readonly Record<string, unknown>[]): Promise<void> {
    const existing = (await this.client.request("/collections/list", {})) as { data?: unknown };
    const known = Array.isArray(existing?.data) ? (existing.data as unknown[]) : [];
    if (!known.includes(name)) {
      await this.client.request("/collections/create", {
        collectionName: name,
        schema: {
          autoID: false,
          fields: [
            { fieldName: "id", dataType: "VarChar", isPrimary: true, elementTypeParams: { max_length: 512 } },
            ...fields,
            { fieldName: "vector", dataType: "FloatVector", elementTypeParams: { dim: PLACEHOLDER_DIM } }
          ]
        }
      });
      // Explicit, because the `indexParams`-at-create path was measured NOT to leave an index behind.
      await this.client.request("/indexes/create", {
        collectionName: name,
        indexParams: [{ fieldName: "vector", indexName: "vector_idx", metricType: "COSINE", indexType: "AUTOINDEX" }]
      });
    }
    await this.ensureLoaded(name);
  }

  /** Load is asynchronous: the call returning is not the collection being ready. */
  private async ensureLoaded(name: string): Promise<void> {
    const state = async (): Promise<string> => {
      const response = (await this.client.request("/collections/get_load_state", { collectionName: name })) as {
        data?: { loadState?: unknown };
      };
      return typeof response?.data?.loadState === "string" ? response.data.loadState : "";
    };
    if ((await state()) === "LoadStateLoaded") {
      return;
    }
    await this.client.request("/collections/load", { collectionName: name });
    const deadline = Date.now() + this.loadTimeoutMs;
    for (;;) {
      if ((await state()) === "LoadStateLoaded") {
        return;
      }
      if (Date.now() > deadline) {
        throw new Error(`milvus collection ${name} did not reach LoadStateLoaded within ${this.loadTimeoutMs}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  private async learnSequence(): Promise<void> {
    for (const row of await this.scanBySeq(this.recordsCollection, ["id", "seq"])) {
      const id = typeof row.id === "string" ? row.id : undefined;
      const seq = readSeq(row.seq);
      if (id !== undefined && seq !== undefined) {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  private async query(collection: string, filter: string, outputFields: readonly string[], limit: number): Promise<MilvusRow[]> {
    return rowsOf(
      await this.client.request("/entities/query", {
        collectionName: collection,
        filter,
        outputFields: [...outputFields],
        limit,
        // Read-after-write, demanded rather than hoped for. See the module header.
        consistencyLevel: "Strong"
      })
    );
  }

  /**
   * Read a whole collection by disjoint `seq` windows.
   *
   * Offset paging is unsound here (no ordering guarantee) and bounded anyway (16384). Windows over a
   * column THIS driver assigns are neither: every row has exactly one `seq`, so the windows tile the
   * space with no overlap and no gap. The upper bound is found by exponential probe rather than
   * assumed from `nextSeq`, because at `open` the process has not learned anything yet.
   */
  private async scanBySeq(collection: string, outputFields: readonly string[]): Promise<MilvusRow[]> {
    let bound = READ_WINDOW;
    for (;;) {
      const beyond = await this.query(collection, `seq >= ${bound}`, ["id"], 1);
      if (beyond.length === 0) {
        break;
      }
      bound *= 2;
      // A pathological `seq` cannot spin this forever: `seq` is assigned densely from 1 by this
      // process, so the probe terminates in log2(count) steps.
      if (bound > Number.MAX_SAFE_INTEGER / 2) {
        throw new Error(`milvus ${collection}: seq bound probe exceeded the safe-integer range`);
      }
    }
    const rows: MilvusRow[] = [];
    for (let low = 0; low < bound; low += READ_WINDOW) {
      rows.push(...(await this.query(collection, `seq >= ${low} and seq < ${low + READ_WINDOW}`, outputFields, READ_WINDOW)));
    }
    return rows;
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> {
    return {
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

  /** Persist a record EXACTLY as given — the migration/replication half of the contract, and what
   * makes the conformance diff a byte diff. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    const serialised = JSON.stringify(record);
    if (serialised.length > VARCHAR_MAX) {
      throw new Error(`milvus: record ${record.id} serialises to ${serialised.length} chars, over the VarChar ceiling ${VARCHAR_MAX}`);
    }
    // `upsert`, not `insert`: replacing a record must keep one row, and Milvus's insert would leave
    // the primary key duplicated in a growing segment.
    await this.client.request("/entities/upsert", {
      collectionName: this.recordsCollection,
      data: [{ id: record.id, scope: record.scope, seq, record: serialised, vector: PLACEHOLDER_VECTOR }]
    });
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
    for (const collection of [this.recordsCollection, this.vectorsCollection]) {
      await this.client.request("/entities/delete", { collectionName: collection, filter: `id in [${JSON.stringify(id)}]` });
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Milvus. */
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
    const rows = await this.scanBySeq(this.recordsCollection, ["id", "seq", "record"]);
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
    // Milvus returns rows in no defined order; `seq` restores the insertion order the scorer's
    // tie-breaking observes.
    parsed.sort((a, b) => a.seq - b.seq);
    return parsed.map((row) => row.record);
  }

  /** Embed every record that has no stored vector IN THIS EMBEDDER'S SPACE, and persist. */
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
      const exact = JSON.stringify(result.vector);
      if (exact.length > VARCHAR_MAX) {
        throw new Error(`milvus: vector for ${record.id} serialises to ${exact.length} chars, over the VarChar ceiling ${VARCHAR_MAX}`);
      }
      rows.push({
        id: record.id,
        embedder_id: this.embedder.id ?? "unknown",
        seq: this.seqById.get(record.id) ?? 0,
        exact,
        vector: PLACEHOLDER_VECTOR
      });
    }
    for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
      await this.client.request("/entities/upsert", {
        collectionName: this.vectorsCollection,
        data: rows.slice(start, start + WRITE_CHUNK)
      });
    }
    return rows.length;
  }

  private async storedVectorIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const row of await this.scanBySeq(this.vectorsCollection, ["id", "embedder_id"])) {
      if (typeof row.id === "string" && row.embedder_id === (this.embedder?.id ?? "unknown")) {
        ids.add(row.id);
      }
    }
    return ids;
  }

  /** Serve the embedding leg from Milvus. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector — every decline a fallback, none an error. The admitted-id
   * filter is pushed down, and the `embedder_id` filter sits beside it: a store whose index predates
   * the current embedder serves NO vectors rather than wrong ones. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const embedderId = JSON.stringify(this.embedder.id ?? "unknown");
    const matches: { id: string; vector: number[] }[] = [];
    for (let start = 0; start < request.recordIds.length; start += WRITE_CHUNK) {
      const ids = request.recordIds.slice(start, start + WRITE_CHUNK).map((id) => JSON.stringify(id));
      const rows = await this.query(
        this.vectorsCollection,
        `embedder_id == ${embedderId} and id in [${ids.join(",")}]`,
        ["id", "exact"],
        ids.length
      );
      for (const row of rows) {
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

  /** Drop this store's two collections. The kit builds a fresh store per arm and a server that
   * reuses yesterday's collection is measuring yesterday's corpus. */
  async dropCollections(): Promise<void> {
    for (const collection of [this.recordsCollection, this.vectorsCollection]) {
      await this.client.request("/collections/drop", { collectionName: collection });
    }
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "../internal/own-fields.js";
import { sameHostFetch } from "../same-host-fetch.js";
