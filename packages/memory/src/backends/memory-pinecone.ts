import { createHash } from "node:crypto";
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
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

/**
 * THE FIRST SAAS-ONLY MEMORY BACKEND: records and vectors in Pinecone, the managed vector database
 * on mem0's list (`pinecone.py`) and the one with NO local daemon — there is nothing to
 * `docker run`, so the evidence class is different from every sibling driver and is named
 * everywhere the verdict is: the conformance kit runs against an injectable FAKE transport
 * (`memory-pinecone-fake.ts`) and proves DRIVER LOGIC, labelled `KIT-PASS(FAKE)`; the live smoke
 * (`memory-pinecone.live.test.ts`) is the only bed that touches the real service and SKIPS
 * VISIBLY without credentials. A fake-kit pass is never conflated with a daemon-proven PASS.
 *
 * ## The same law, the same bar
 *
 * The driver repeats `QdrantMemoryStore`'s structure deliberately: `search` loads every record,
 * admits, resolves the legs and calls the identical `searchMemoryRecords` — the backend serves
 * candidates and vectors and NEVER ranks. "Store strings, not structures" transfers whole:
 *
 *  - The record rides in vector metadata as a JSON **string** (`record`). Pinecone metadata is a
 *    flat map of strings/numbers/booleans/string-lists; a structured payload would be the `jsonb`
 *    key-reorder trap wearing SaaS clothes.
 *  - Pinecone's native vector is float32 server-side — the same precision trap as pgvector's
 *    `vector` column. The exact float64 vector rides in metadata as a JSON **string** (`exact`);
 *    the native vector exists solely to carry the ANN index for `"ann"` mode.
 *  - Pinecone has no payload-only shape: every upsert MUST carry a dense vector of the index's
 *    dimension. Records therefore carry a constant unit placeholder vector that nothing ever
 *    reads or scores.
 *
 * ## What is Pinecone-specific
 *
 *  - One index, two namespaces (`{prefix}_records`, `{prefix}_vectors`), because serverless
 *    indexes are created out-of-band (control plane, billing) and a driver that creates indexes
 *    would be a provisioning tool wearing a store's clothes. `open` learns the index dimension
 *    from `describe_index_stats` and refuses a configured width that contradicts it.
 *  - Vector-namespace ids are `pineconeVectorId(embedderId, recordId)` — a 16-hex digest of the
 *    embedder space, `:`, then the record id — so the per-space sweep is a `list?prefix=` call
 *    instead of a metadata scan. The REAL id lives in metadata, as everywhere else.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - **Eventual consistency.** Pinecone serverless is eventually consistent: an upsert is not
 *    guaranteed visible to the next `list`/`query`. The fake transport is immediately consistent
 *    (it proves driver logic, not the service's consistency model); the live smoke POLLS for
 *    visibility and says so. Single-process read-your-writes is therefore NOT guaranteed against
 *    the real service — a property of the service, printed here rather than found in production.
 *  - **Metadata is capped at 40 KB per vector** by the service. A record whose JSON exceeds that
 *    is REJECTED loudly at `put` — never truncated, never silently dropped.
 *  - `GET /vectors/list` is a SERVERLESS-index endpoint; pod-based indexes do not serve it, so
 *    this driver targets serverless indexes and says so instead of half-working elsewhere.
 *  - `search` loads every record, exactly as the qdrant driver does and for the same measured
 *    reason: a scope-filtered load deletes the intermediate nodes multi-hop traversal routes
 *    through.
 *  - Insertion order (which the scorer's tie-breaking observes) is a `seq` metadata field assigned
 *    by THIS process and re-learned at `open`; single-writer is the supported deployment.
 *  - No operation log, no blocks, no snapshots: `MemoryStore` + `MemoryVectorSource`, deliberately
 *    NOT a `MemoryConnector`, for the reason `memory-pgvector.ts` states.
 */

/** The injectable transport. `path` carries its own query string; bodies are JSON. Injectable so a
 * deployment brings its own auth/proxy, so the unit tests can record every request, and so the
 * conformance kit can run against the in-process fake (`memory-pinecone-fake.ts`). */
export interface PineconeTransport {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for `createPineconeFetchClient`, the default HTTP transport of the Pinecone store. */
export interface PineconeFetchClientOptions {
  /**
   * The index host, for example `https://my-index-abc123.svc.aped-4627-b74a.pinecone.io`, from the console or
   * `describe_index`. Required: each index has its own host, so there is no default.
   */
  readonly host: string;
  /** Your Pinecone API key, sent as the `Api-Key` header. */
  readonly apiKey: string;
  /**
   * Value of the `X-Pinecone-API-Version` header.
   *
   * @default "2025-01"
   */
  readonly apiVersion?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: plain `fetch`, no SDK — one fewer dependency to audit and version. */
export function createPineconeFetchClient(options: PineconeFetchClientOptions): PineconeTransport {
  const base = options.host.replace(/\/$/, "");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "api-key": options.apiKey,
          "x-pinecone-api-version": options.apiVersion ?? "2025-01"
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      if (!response.ok) {
        throw new Error(`pinecone ${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      return parsed;
    }
  };
}

/** Pinecone transport, namespace prefix, optional expected dimension, and exact/ANN retrieval settings. */
export interface PineconeStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Supply either this or `pinecone`; with neither, `open` throws. */
  readonly client?: PineconeTransport;
  /** Options for the default fetch client. Ignored when {@link client} is supplied. */
  readonly pinecone?: PineconeFetchClientOptions;
  /**
   * Namespace prefix: the store uses the namespaces `<prefix>_records` and `<prefix>_vectors`, so two tenants
   * can share an index without sharing namespaces.
   *
   * @default "omega_memory"
   */
  readonly namespacePrefix?: string;
  /**
   * Expected index dimension. Optional, because `open` reads the dimension from `describe_index_stats`; when
   * set, `open` checks it and throws on a mismatch instead of failing later on upserts.
   */
  readonly vectorDimensions?: number;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks Pinecone's `query` for the
   * `annLimit` nearest candidates instead; records outside them get no embedding score, so rankings can differ
   * from `exact`. `ann` runs only when the query embedding has the index's dimension, and falls back to an
   * exact scan otherwise.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact" | "ann";
  /**
   * How many candidates Pinecone's `query` returns in `ann` mode. Ignored in `exact` mode.
   *
   * @default 64
   */
  readonly annLimit?: number;
}

/** Vectors per upsert request — the service caps a request at 1,000 vectors / 2 MB; 100 keeps every
 * request small under the 40 KB-metadata worst case, same reason as pgvector's chunk. */
const WRITE_CHUNK = 100;
/** Serialized bytes per upsert request. The 2 MB cap is on the request body, and a wide embedder
 * (3,072 numbers a vector, kept twice: native and as the exact string) is ~100 KB a vector, so the
 * count cap alone let 40 Gemini vectors through as one 3 MB request and a 400. */
const WRITE_CHUNK_BYTES = 1_500_000;
/** Ids per fetch request — bounded to keep the GET query string well under URL limits. */
const FETCH_CHUNK = 100;
/** The service's documented maximum page for `list`. */
const LIST_PAGE = 100;

/** The vector-namespace id for one record in one embedder space: 16 hex chars of
 * `sha256(embedderId)`, `:`, the record id. Deterministic, ASCII, under the service's 512-char id
 * cap for any sane record id, and prefix-listable per space. Never surfaced: metadata carries the
 * real id. */
export function pineconeVectorId(embedderId: string, recordId: string): string {
  return `${createHash("sha256").update(embedderId).digest("hex").slice(0, 16)}:${recordId}`;
}

interface PineconeFetchedVector {
  readonly id?: unknown;
  readonly values?: unknown;
  readonly metadata?: Record<string, unknown>;
}

/** Pinecone record/vector store using separate namespaces and the index dimension discovered at open. */
export class PineconeMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "pinecone";

  private readonly client: PineconeTransport;
  private readonly recordsNamespace: string;
  private readonly vectorsNamespace: string;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  /** The INDEX dimension, learned at `open` — every upsert must match it. */
  private dimension = 0;
  private readonly configuredDimensions: number | undefined;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: PineconeTransport, private readonly options: PineconeStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    const prefix = ownField(options, "namespacePrefix") ?? "omega_memory";
    this.recordsNamespace = `${prefix}_records`;
    this.vectorsNamespace = `${prefix}_vectors`;
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    this.configuredDimensions = options.vectorDimensions;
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

  /** Open a store against an EXISTING serverless index: learn the index dimension (which doubles as
   * the reachability check) and the existing seq map. Never creates an index — provisioning is the
   * control plane's job and the account owner's bill. */
  static async open(options: PineconeStoreOptions = {}): Promise<PineconeMemoryStore> {
    const client =
      ownField(options, "client") ??
      (ownField(options, "pinecone") !== undefined
        ? createPineconeFetchClient(ownField(options, "pinecone")!)
        : undefined);
    if (client === undefined) {
      throw new Error("pinecone: supply either `client` (a transport) or `pinecone` ({ host, apiKey }) — there is no localhost default");
    }
    const store = new PineconeMemoryStore(client, options);
    await store.learnDimension();
    await store.learnSequence();
    return store;
  }

  private async learnDimension(): Promise<void> {
    const stats = (await this.client.request("POST", "/describe_index_stats", {})) as { dimension?: unknown };
    if (typeof stats?.dimension !== "number" || stats.dimension <= 0) {
      throw new Error("pinecone: describe_index_stats reported no dimension — only DENSE serverless indexes are supported");
    }
    this.dimension = stats.dimension;
    if (this.configuredDimensions !== undefined && this.configuredDimensions !== this.dimension) {
      throw new Error(
        `pinecone: configured vectorDimensions ${this.configuredDimensions} contradicts the index's actual dimension ${this.dimension}`
      );
    }
  }

  /** The constant vector every RECORD upsert carries, because Pinecone has no payload-only shape.
   * Unit basis rather than zeros: the service rejects all-zero dense vectors on cosine indexes. */
  private placeholderVector(): number[] {
    const values = new Array<number>(this.dimension).fill(0);
    values[0] = 1;
    return values;
  }

  private async learnSequence(): Promise<void> {
    for (const vector of await this.fetchAll(this.recordsNamespace)) {
      const metadata = vector.metadata ?? {};
      const id = typeof metadata.id === "string" ? metadata.id : undefined;
      const seq = typeof metadata.seq === "number" ? metadata.seq : undefined;
      if (id !== undefined && seq !== undefined) {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  /** Every id in a namespace, via the serverless `list` endpoint's pagination. */
  private async listIds(namespace: string, prefix?: string): Promise<string[]> {
    const ids: string[] = [];
    let token: string | undefined;
    for (;;) {
      const params = new URLSearchParams({ namespace, limit: String(LIST_PAGE) });
      if (prefix !== undefined) {
        params.set("prefix", prefix);
      }
      if (token !== undefined) {
        params.set("paginationToken", token);
      }
      const response = (await this.client.request("GET", `/vectors/list?${params.toString()}`)) as {
        vectors?: { id?: unknown }[];
        pagination?: { next?: unknown };
      };
      for (const entry of response?.vectors ?? []) {
        if (typeof entry.id === "string") {
          ids.push(entry.id);
        }
      }
      const next = response?.pagination?.next;
      if (typeof next !== "string" || next.length === 0) {
        return ids;
      }
      token = next;
    }
  }

  /** Fetch full vectors (metadata included) for the given ids, chunked. */
  private async fetchByIds(namespace: string, ids: readonly string[]): Promise<PineconeFetchedVector[]> {
    const out: PineconeFetchedVector[] = [];
    for (let start = 0; start < ids.length; start += FETCH_CHUNK) {
      const params = new URLSearchParams({ namespace });
      for (const id of ids.slice(start, start + FETCH_CHUNK)) {
        params.append("ids", id);
      }
      const response = (await this.client.request("GET", `/vectors/fetch?${params.toString()}`)) as {
        vectors?: Record<string, PineconeFetchedVector>;
      };
      out.push(...Object.values(response?.vectors ?? {}));
    }
    return out;
  }

  private async fetchAll(namespace: string, prefix?: string): Promise<PineconeFetchedVector[]> {
    const ids = await this.listIds(namespace, prefix);
    return ids.length === 0 ? [] : this.fetchByIds(namespace, ids);
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" | "ann" } {
    return {
      retrievalMode: this.mode,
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
   * makes the conformance diff a byte diff. Same contract as `QdrantMemoryStore.putExact`. A record
   * whose JSON exceeds the service's 40 KB metadata cap is REJECTED by the service and the error
   * propagates loudly — never truncated. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    // A replaced record keeps its seq (qdrant keeps its payload seq); a new one is next.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.request("POST", "/vectors/upsert", {
      namespace: this.recordsNamespace,
      vectors: [
        {
          id: record.id,
          // No payload-only shape exists: the placeholder carries the index's dimension and is
          // never read. The record itself is a STRING — see the module header.
          values: this.placeholderVector(),
          metadata: { id: record.id, scope: record.scope, seq, record: JSON.stringify(record) }
        }
      ]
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
    await this.client.request("POST", "/vectors/delete", { namespace: this.recordsNamespace, ids: [id] });
    if (this.embedder !== undefined) {
      await this.client.request("POST", "/vectors/delete", {
        namespace: this.vectorsNamespace,
        ids: [pineconeVectorId(this.embedder.id ?? "unknown", id)]
      });
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Pinecone — line for line the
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
    const rows: { seq: number; record: MemoryRecord }[] = [];
    for (const vector of await this.fetchAll(this.recordsNamespace)) {
      const metadata = vector.metadata ?? {};
      if (typeof metadata.record !== "string" || typeof metadata.seq !== "number") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(metadata.record);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id === "string" && typeof record.content === "string" && typeof ownField(record, "scope") === "string") {
        rows.push({ seq: metadata.seq, record: record as MemoryRecord });
      }
    }
    // `list` returns ids in the service's own (lexicographic) order — noise. `seq` restores the
    // insertion order the scorer's tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  private spacePrefix(): string {
    return `${createHash("sha256").update(this.embedder?.id ?? "unknown").digest("hex").slice(0, 16)}:`;
  }

  private async storedVectorRecordIds(): Promise<Set<string>> {
    const prefix = this.spacePrefix();
    const ids = await this.listIds(this.vectorsNamespace, prefix);
    return new Set(ids.map((id) => id.slice(prefix.length)));
  }

  /** Embed every record that has no stored vector IN THIS EMBEDDER'S SPACE, and persist. Explicit,
   * chunked, degraded-refusing — the same contract as `QdrantMemoryStore.indexVectors`, including
   * the space rule: a row from another embedder is MISSING (the id prefix keeps spaces apart), and
   * upsert REPLACES it. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const known = await this.storedVectorRecordIds();
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(
      this.embedder,
      missing.map((record) => memoryRecordEmbeddingText(record)),
      "document"
    );
    const space = this.embedder.id ?? "unknown";
    const vectors: Record<string, unknown>[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; persisting one would pin
      // a transient outage into every future cosine, durably.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      vectors.push({
        id: pineconeVectorId(space, record.id),
        // The native vector is float32 server-side and never scored; it is the ANN index and
        // nothing else, so it carries the real values ONLY when they fit the index's dimension.
        // `exact` is the score input, as a string so nothing can renumber it.
        values: result.vector.length === this.dimension ? result.vector : this.placeholderVector(),
        metadata: { id: record.id, embedder_id: space, exact: JSON.stringify(result.vector) }
      });
    }
    let batch: Record<string, unknown>[] = [];
    let batchBytes = 0;
    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      await this.client.request("POST", "/vectors/upsert", { namespace: this.vectorsNamespace, vectors: batch });
      batch = [];
      batchBytes = 0;
    };
    for (const vector of vectors) {
      const bytes = JSON.stringify(vector).length;
      if (batch.length > 0 && (batch.length >= WRITE_CHUNK || batchBytes + bytes > WRITE_CHUNK_BYTES)) await flush();
      batch.push(vector);
      batchBytes += bytes;
    }
    await flush();
    return vectors.length;
  }

  /** Serve the embedding leg from Pinecone. Declines (⇒ in-process fallback) without an embedder,
   * an admitted set, or a query vector — every decline a fallback, none an error. The admitted-id
   * pushdown is the FETCH itself: only admitted ids are ever requested, in this embedder's space
   * (the id prefix), with `embedder_id` re-checked from metadata as defense in depth. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const space = this.embedder.id ?? "unknown";
    let fetched: PineconeFetchedVector[];
    if (this.mode === "ann" && queryEmbedding.length === this.dimension) {
      const response = (await this.client.request("POST", "/query", {
        namespace: this.vectorsNamespace,
        vector: queryEmbedding,
        topK: this.annLimit,
        filter: { $and: [{ embedder_id: { $eq: space } }, { id: { $in: [...request.recordIds] } }] },
        includeMetadata: true,
        includeValues: false
      })) as { matches?: PineconeFetchedVector[] };
      fetched = response?.matches ?? [];
    } else {
      fetched = await this.fetchByIds(
        this.vectorsNamespace,
        request.recordIds.map((id) => pineconeVectorId(space, id))
      );
    }
    const matches: { id: string; vector: number[] }[] = [];
    for (const entry of fetched) {
      const metadata = entry.metadata ?? {};
      if (typeof metadata.id !== "string" || typeof metadata.exact !== "string" || metadata.embedder_id !== space) {
        continue;
      }
      let vector: unknown;
      try {
        vector = JSON.parse(metadata.exact);
      } catch {
        continue;
      }
      if (Array.isArray(vector) && vector.every((v) => typeof v === "number")) {
        matches.push({ id: metadata.id, vector });
      }
    }
    return {
      queryEmbedding,
      matches,
      ...(this.embedder.id !== undefined ? { embedderId: this.embedder.id } : {})
    };
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
import { sameHostFetch } from "../same-host-fetch.js";
