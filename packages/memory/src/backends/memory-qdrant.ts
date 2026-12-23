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
 * THE SECOND EXTERNAL MEMORY BACKEND: records and vectors in Qdrant, chosen because it is what the
 * field actually runs — it is mem0's DEFAULT vector store (`mem0/vector_stores/configs.py:9`,
 * `provider: str = Field(default="qdrant")`), which makes it the backend every zero-config mem0
 * user is on whether they chose it or not.
 *
 * ## The same law, the same bar, one new failure class
 *
 * This driver repeats `PgVectorMemoryStore`'s structure deliberately: `search` loads every record,
 * admits, resolves the four legs and calls the identical `searchMemoryRecords` — the backend serves
 * candidates and vectors and NEVER ranks. It is held to the identical bar by the identical suite
 * (`memory-store-conformance.ts`): byte-identical to `InMemoryMemoryStore`, falsifiers shown red,
 * cross-tenant sweep with a firing canary.
 *
 * The lessons pgvector paid for transfer as ONE rule here: **store strings, not structures.**
 *
 *  - Qdrant's native vector is float32 — the same precision trap as pgvector's `vector` column, one
 *    company over. The exact float64 vector therefore rides in the payload as a JSON **string**
 *    (`exact`), and the native vector exists solely to carry the ANN index for `"ann"` mode.
 *  - The record itself rides as a JSON **string** too. A structured payload is the `jsonb` trap
 *    wearing REST clothes: any server-side normalisation of key order would break byte-identity
 *    invisibly. A string round-trips or it does not; it cannot be "semantically equal".
 *  - Qdrant point ids must be UUIDs or unsigned ints — our `mem_<uuid>` ids are neither. The point
 *    id is therefore `sha256(record.id)` folded into UUID shape, and the REAL id lives in the
 *    payload. Nothing outside this module ever sees a point id.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - `search` loads every record, exactly as pgvector's does and for the same measured reason: a
 *    scope-filtered load deletes the intermediate nodes multi-hop traversal routes through.
 *  - Insertion order (which the scorer's tie-breaking observes) is carried by a `seq` field in the
 *    payload, assigned by THIS process and re-learned from the collection at `open`. Two processes
 *    writing the same collection concurrently can interleave seq — single-writer is the supported
 *    deployment, and pgvector (whose `bigserial` the database owns) is the backend for anyone who
 *    needs more.
 *  - No operation log, no blocks, no snapshots: `MemoryStore` + `MemoryVectorSource`, deliberately
 *    NOT a `MemoryConnector`, for the reason `memory-pgvector.ts` states.
 */

/** Qdrant answers `{ result, status, time }`; the client returns the whole body and the driver
 * reads `result`. Injectable so a deployment brings its own auth/transport and so the unit tests
 * can record every request. */
export interface QdrantHttpClient {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for `createQdrantFetchClient`, the default HTTP transport of `QdrantMemoryStore`. */
export interface QdrantFetchClientOptions {
  /**
   * Base URL of the server.
   *
   * @default "http://127.0.0.1:6333"
   */
  readonly url?: string;
  /**
   * An API key, sent as the `api-key` header when set, as Qdrant Cloud expects. When omitted, requests carry no
   * credentials.
   */
  readonly apiKey?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: plain `fetch`, no SDK — one fewer dependency to audit and version. */
export function createQdrantFetchClient(options: QdrantFetchClientOptions = {}): QdrantHttpClient {
  const base = (ownField(options, "url") ?? "http://127.0.0.1:6333").replace(/\/$/, "");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(ownField(options, "apiKey") !== undefined ? { "api-key": ownField(options, "apiKey")! } : {})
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
        throw new Error(`qdrant ${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      return parsed;
    }
  };
}

/** Qdrant transport, collection prefix, vector dimensions, and exact/ANN embedding retrieval controls. */
export interface QdrantStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit to build a fetch client from {@link qdrant}. */
  readonly client?: QdrantHttpClient;
  /**
   * Options for the default fetch client. Ignored when {@link client} is supplied.
   *
   * @default {}
   */
  readonly qdrant?: QdrantFetchClientOptions;
  /**
   * Collection prefix: the store uses `<prefix>_records` and `<prefix>_vectors`, so two tenants can share a
   * server without sharing collections.
   *
   * @default "omega_memory"
   */
  readonly collectionPrefix?: string;
  /**
   * Embedding width. When set, `open` creates the vectors collection with a fixed-width cosine vector, which
   * `ann` mode needs. Without it, `ann` mode runs exact scans while `describe()` still reports `ann`. Set it
   * before the vectors collection is first created: `open` creates collections only when they are missing.
   */
  readonly vectorDimensions?: number;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks Qdrant's HNSW index for the
   * `annLimit` nearest candidates instead; records outside them get no embedding score, so rankings can differ
   * from `exact`. `ann` needs `vectorDimensions`.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact" | "ann";
  /**
   * How many candidates the HNSW index returns in `ann` mode. Ignored in `exact` mode.
   *
   * @default 64
   */
  readonly annLimit?: number;
}

/** Records per upsert request — same bound, same reason as pgvector's `VECTOR_WRITE_CHUNK`. */
const WRITE_CHUNK = 200;
const SCROLL_PAGE = 256;

/** Fold an arbitrary record id into the UUID shape Qdrant demands. Deterministic, collision-safe at
 * sha256 strength, and never surfaced: the payload carries the real id. */
export function qdrantPointId(recordId: string): string {
  const hex = createHash("sha256").update(recordId).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

interface QdrantPoint {
  readonly id?: unknown;
  readonly payload?: Record<string, unknown>;
}

/** Qdrant-backed record/vector collections with shared ranking and configurable exact or ANN embedding candidates. */
export class QdrantMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "qdrant";

  private readonly client: QdrantHttpClient;
  private readonly recordsCollection: string;
  private readonly vectorsCollection: string;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  private readonly dimensions?: number;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: QdrantHttpClient, private readonly options: QdrantStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    const prefix = ownField(options, "collectionPrefix") ?? "omega_memory";
    this.recordsCollection = `${prefix}_records`;
    this.vectorsCollection = `${prefix}_vectors`;
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    if (options.vectorDimensions !== undefined) {
      this.dimensions = options.vectorDimensions;
    }
    // The same four resolvers, in the same order, as `InMemoryMemoryStore` and `PgVectorMemoryStore`.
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

  /** Open a store, creating both collections if absent, and learn the existing seq map. */
  static async open(options: QdrantStoreOptions = {}): Promise<QdrantMemoryStore> {
    const client = ownField(options, "client") ?? createQdrantFetchClient(ownField(options, "qdrant") ?? {});
    const store = new QdrantMemoryStore(client, options);
    await store.setupCollections();
    await store.learnSequence();
    return store;
  }

  private async setupCollections(): Promise<void> {
    // Records are payload-only points: `vectors: {}` is Qdrant's declared shape for a collection
    // with no vector — asking for a dummy width instead would advertise a vector surface that
    // cannot serve one, the exact decoration `describe()` exists to prevent.
    await this.ensureCollection(this.recordsCollection, {});
    // The vector collection carries a real (float32) vector ONLY when a width is known, and that
    // vector exists to be an ANN index. Scores never read it; they read `exact`.
    await this.ensureCollection(
      this.vectorsCollection,
      this.dimensions !== undefined ? { size: this.dimensions, distance: "Cosine" } : {}
    );
  }

  private async ensureCollection(name: string, vectors: Record<string, unknown>): Promise<void> {
    const existing = (await this.client.request("GET", `/collections/${name}/exists`)) as {
      result?: { exists?: boolean };
    };
    if (existing?.result?.exists === true) {
      return;
    }
    await this.client.request("PUT", `/collections/${name}`, { vectors });
  }

  private async learnSequence(): Promise<void> {
    for (const point of await this.scrollAll(this.recordsCollection)) {
      const payload = point.payload ?? {};
      const id = typeof payload.id === "string" ? payload.id : undefined;
      const seq = typeof payload.seq === "number" ? payload.seq : undefined;
      if (id !== undefined && seq !== undefined) {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  private async scrollAll(collection: string, filter?: unknown): Promise<QdrantPoint[]> {
    const points: QdrantPoint[] = [];
    let offset: unknown = undefined;
    for (;;) {
      const body: Record<string, unknown> = {
        limit: SCROLL_PAGE,
        with_payload: true,
        with_vector: false,
        ...(filter !== undefined ? { filter } : {}),
        ...(offset !== undefined ? { offset } : {})
      };
      const response = (await this.client.request("POST", `/collections/${collection}/points/scroll`, body)) as {
        result?: { points?: QdrantPoint[]; next_page_offset?: unknown };
      };
      points.push(...(response?.result?.points ?? []));
      offset = response?.result?.next_page_offset;
      if (offset === undefined || offset === null) {
        return points;
      }
    }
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
   * makes the conformance diff a byte diff. Same contract as `PgVectorMemoryStore.putExact`. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    // A replaced record keeps its seq (pgvector's `ON CONFLICT` keeps its bigserial); a new one is next.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.request("PUT", `/collections/${this.recordsCollection}/points?wait=true`, {
      points: [
        {
          id: qdrantPointId(record.id),
          // `vector: {}` is the empty NAMED-vector map — the shape a payload-only collection
          // demands. Omitting the field entirely is a 400 (`missing field \`vector\``), verified
          // against a live 1.15.1 rather than assumed from the docs.
          vector: {},
          payload: { id: record.id, scope: record.scope, seq, record: JSON.stringify(record) }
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
    await this.client.request("POST", `/collections/${this.recordsCollection}/points/delete?wait=true`, {
      points: [qdrantPointId(id)]
    });
    await this.client.request("POST", `/collections/${this.vectorsCollection}/points/delete?wait=true`, {
      points: [qdrantPointId(id)]
    });
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Qdrant — line for line the
   * shape of `PgVectorMemoryStore.search`, which is the whole claim of the seam. */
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
    const points = await this.scrollAll(this.recordsCollection);
    const rows: { seq: number; record: MemoryRecord }[] = [];
    for (const point of points) {
      const payload = point.payload ?? {};
      if (typeof payload.record !== "string" || typeof payload.seq !== "number") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload.record);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id === "string" && typeof record.content === "string" && typeof ownField(record, "scope") === "string") {
        rows.push({ seq: payload.seq, record: record as MemoryRecord });
      }
    }
    // Scroll returns point-id order, which is a hash of the record id — i.e. noise. `seq` restores
    // the insertion order the scorer's tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record that has no stored vector IN THIS EMBEDDER'S SPACE, and persist. Explicit,
   * chunked, degraded-refusing — the same contract as `PgVectorMemoryStore.indexVectors`, including
   * the `embedder_id` space rule: a row from another embedder is MISSING, and upsert REPLACES it. */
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
    const points: Record<string, unknown>[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; persisting one would pin
      // a transient outage into every future cosine, durably.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      points.push({
        id: qdrantPointId(record.id),
        // The native vector goes in ONLY when the collection was built with a width; it is float32
        // and never scored. `exact` is the score input, as a string so nothing can renumber it.
        // Without a width the collection is payload-only and takes the empty named-vector map.
        vector: this.dimensions !== undefined ? result.vector : {},
        payload: {
          id: record.id,
          embedder_id: this.embedder.id ?? "unknown",
          exact: JSON.stringify(result.vector)
        }
      });
    }
    for (let start = 0; start < points.length; start += WRITE_CHUNK) {
      await this.client.request("PUT", `/collections/${this.vectorsCollection}/points?wait=true`, {
        points: points.slice(start, start + WRITE_CHUNK)
      });
    }
    return points.length;
  }

  private spaceFilterMust(): Record<string, unknown>[] {
    return [{ key: "embedder_id", match: { value: this.embedder?.id ?? "unknown" } }];
  }

  private async storedVectorIds(): Promise<Set<string>> {
    const points = await this.scrollAll(this.vectorsCollection, { must: this.spaceFilterMust() });
    const ids = new Set<string>();
    for (const point of points) {
      const id = point.payload?.id;
      if (typeof id === "string") {
        ids.add(id);
      }
    }
    return ids;
  }

  /** Serve the embedding leg from Qdrant. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector — every decline a fallback, none an error. The admitted-id
   * filter is pushed down (`has_id`), and the `embedder_id` filter sits beside it: a store whose
   * index predates the current embedder serves NO vectors rather than wrong ones. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const filter = {
      must: [...this.spaceFilterMust(), { has_id: request.recordIds.map((id) => qdrantPointId(id)) }]
    };
    let points: QdrantPoint[];
    if (this.mode === "ann" && this.dimensions !== undefined) {
      const response = (await this.client.request("POST", `/collections/${this.vectorsCollection}/points/search`, {
        vector: queryEmbedding,
        limit: this.annLimit,
        filter,
        with_payload: true,
        with_vector: false
      })) as { result?: QdrantPoint[] };
      points = response?.result ?? [];
    } else {
      points = await this.scrollAll(this.vectorsCollection, filter);
    }
    const matches: { id: string; vector: number[] }[] = [];
    for (const point of points) {
      const payload = point.payload ?? {};
      if (typeof payload.id !== "string" || typeof payload.exact !== "string") {
        continue;
      }
      let vector: unknown;
      try {
        vector = JSON.parse(payload.exact);
      } catch {
        continue;
      }
      if (Array.isArray(vector) && vector.every((v) => typeof v === "number")) {
        matches.push({ id: payload.id, vector });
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
