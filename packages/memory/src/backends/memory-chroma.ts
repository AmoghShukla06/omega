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
 * THE THIRD EXTERNAL MEMORY BACKEND: records and vectors in Chroma (v2 API), chosen because it is
 * the second store mem0's own configuration docstring reaches for (`'qdrant', 'chroma', …`,
 * `mem0/vector_stores/configs.py:8`) and the first community adapter cognee's docstring names.
 *
 * Same law, same bar, same rule as the Qdrant driver: **store strings, not structures.** The exact
 * float64 vector and the record itself ride in Chroma's `documents` field — a string Chroma
 * round-trips verbatim (verified live on 1.0.15: `0.12345678901234568` came back intact), where
 * `metadatas` values are typed and a structure would invite normalisation. Chroma's own embeddings
 * are float32 and exist solely to carry the ANN index for `"ann"` mode; scores never read them.
 *
 * Differences from Qdrant, stated because each one is a place a porter could drift:
 *
 *  - Chroma accepts arbitrary string ids, so record ids are used DIRECTLY — no hash mapping.
 *  - A collection's vector dimension is inferred from the first add, so `"ann"` mode needs no
 *    declared width. The records collection carries a constant dummy `[0]` embedding per row
 *    (Chroma requires one); it is never queried by vector.
 *  - Collections are addressed by server-assigned UUID, resolved once at `open` via
 *    `get_or_create` and cached.
 *
 * Honest limits: identical to the Qdrant driver's — `search` loads every record (the measured
 * multi-hop reason), insertion order is a `seq` this process assigns and re-learns at `open`
 * (single-writer; pgvector's `bigserial` is the answer past that), and this is deliberately a
 * `MemoryStore` + `MemoryVectorSource`, not a `MemoryConnector`.
 */

/** Paths are relative to `/api/v2/tenants/{tenant}/databases/{database}`. Injectable for auth,
 * pooling, and recording fakes. */
export interface ChromaHttpClient {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for the default HTTP transport of `ChromaMemoryStore`. */
export interface ChromaFetchClientOptions {
  /**
   * Base URL of the server.
   *
   * @default "http://127.0.0.1:8000"
   */
  readonly url?: string;
  /**
   * Chroma tenant the collections live in.
   *
   * @default "default_tenant"
   */
  readonly tenant?: string;
  /**
   * Chroma database inside the tenant.
   *
   * @default "default_database"
   */
  readonly database?: string;
  /** Sent as `Authorization: Bearer …` when set. When omitted, requests carry no credentials. */
  readonly authToken?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/**
 * Creates a JSON client for the Chroma v2 tenant/database API, optionally sending an own authToken as bearer auth.
 * HTTP failures include up to 300 response characters without redaction; empty or invalid success JSON returns undefined.
 */
export function createChromaFetchClient(options: ChromaFetchClientOptions = {}): ChromaHttpClient {
  const base = `${(ownField(options, "url") ?? "http://127.0.0.1:8000").replace(/\/$/, "")}/api/v2/tenants/${
    ownField(options, "tenant") ?? "default_tenant" // own options only: an inherited tenant or token is another tenant's
  }/databases/${ownField(options, "database") ?? "default_database"}`;
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(ownField(options, "authToken") !== undefined ? { authorization: `Bearer ${ownField(options, "authToken")}` } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`chroma ${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      try {
        return text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        return undefined;
      }
    }
  };
}

/** Chroma transport, collection prefix, embedding configuration, and exact/ANN candidate-selection settings. */
export interface ChromaStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit to build a fetch client from {@link chroma}. */
  readonly client?: ChromaHttpClient;
  /**
   * Options for the default fetch client. Ignored when {@link client} is supplied.
   *
   * @default {}
   */
  readonly chroma?: ChromaFetchClientOptions;
  /**
   * Collection prefix. The store uses two collections, `<prefix>_records` and `<prefix>_vectors`, so two
   * tenants can share a server without sharing collections.
   *
   * @default "omega_memory"
   */
  readonly collectionPrefix?: string;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks Chroma's HNSW index for the
   * `annLimit` nearest candidates instead; records outside them get no embedding score, so rankings can differ
   * from `exact`.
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

const WRITE_CHUNK = 200;
const GET_PAGE = 256;

interface ChromaGetResponse {
  readonly ids?: readonly string[];
  readonly documents?: readonly (string | null)[] | null;
  readonly metadatas?: readonly (Record<string, unknown> | null)[] | null;
}

/** Chroma-backed record and vector store using separate collections and exact retrieval by default; ANN is opt-in. */
export class ChromaMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "chroma";

  private readonly client: ChromaHttpClient;
  private readonly prefix: string;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** Server-assigned collection UUIDs, resolved at `open`. */
  private recordsId = "";
  private vectorsId = "";
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: ChromaHttpClient, private readonly options: ChromaStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.prefix = ownField(options, "collectionPrefix") ?? "omega_memory";
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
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

  static async open(options: ChromaStoreOptions = {}): Promise<ChromaMemoryStore> {
    const client = ownField(options, "client") ?? createChromaFetchClient(ownField(options, "chroma") ?? {});
    const store = new ChromaMemoryStore(client, options);
    store.recordsId = await store.ensureCollection(`${store.prefix}_records`);
    store.vectorsId = await store.ensureCollection(`${store.prefix}_vectors`);
    await store.learnSequence();
    return store;
  }

  private async ensureCollection(name: string): Promise<string> {
    const created = (await this.client.request("POST", "/collections", {
      name,
      get_or_create: true,
      // Cosine, to match what the in-process leg computes; Chroma's default is l2. The distance
      // only orders ANN candidates — scores always come from the exact float64 document — but an
      // ANN index in the wrong metric would hand back systematically wrong candidates.
      configuration: { hnsw: { space: "cosine" } }
    })) as { id?: unknown };
    if (typeof created?.id !== "string") {
      throw new Error(`chroma get_or_create for ${name} returned no collection id`);
    }
    return created.id;
  }

  private async getPage(collectionId: string, body: Record<string, unknown>): Promise<ChromaGetResponse> {
    return ((await this.client.request("POST", `/collections/${collectionId}/get`, body)) ?? {}) as ChromaGetResponse;
  }

  private async getAll(collectionId: string, include: readonly string[], where?: unknown): Promise<ChromaGetResponse[]> {
    const pages: ChromaGetResponse[] = [];
    for (let offset = 0; ; offset += GET_PAGE) {
      const page = await this.getPage(collectionId, {
        limit: GET_PAGE,
        offset,
        include,
        ...(where !== undefined ? { where } : {})
      });
      const count = page.ids?.length ?? 0;
      if (count > 0) {
        pages.push(page);
      }
      if (count < GET_PAGE) {
        return pages;
      }
    }
  }

  private async learnSequence(): Promise<void> {
    for (const page of await this.getAll(this.recordsId, ["metadatas"])) {
      const ids = page.ids ?? [];
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        const seq = page.metadatas?.[i]?.seq;
        if (typeof id === "string" && typeof seq === "number") {
          this.seqById.set(id, seq);
          this.nextSeq = Math.max(this.nextSeq, seq + 1);
        }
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

  /** Persist a record EXACTLY as given — the migration/replication half of the contract. The record
   * is the DOCUMENT (a string Chroma cannot renumber); the constant `[0]` embedding satisfies
   * Chroma's requirement that every row carry one and is never queried. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.request("POST", `/collections/${this.recordsId}/upsert`, {
      ids: [record.id],
      embeddings: [[0]],
      documents: [JSON.stringify(record)],
      metadatas: [{ seq, scope: record.scope }]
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
    await this.client.request("POST", `/collections/${this.recordsId}/delete`, { ids: [id] });
    await this.client.request("POST", `/collections/${this.vectorsId}/delete`, { ids: [id] });
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Chroma — the same body as the
   * pgvector and Qdrant drivers, which is the seam's whole claim. */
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
    for (const page of await this.getAll(this.recordsId, ["documents", "metadatas"])) {
      const ids = page.ids ?? [];
      for (let i = 0; i < ids.length; i += 1) {
        const document = page.documents?.[i];
        const seq = page.metadatas?.[i]?.seq;
        if (typeof document !== "string" || typeof seq !== "number") {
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
          rows.push({ seq, record: record as MemoryRecord });
        }
      }
    }
    // `get` order is the server's to choose; `seq` restores the insertion order the scorer's
    // tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist — explicit,
   * chunked, degraded-refusing, with `upsert` REPLACING a row from another embedder rather than
   * discarding the new vector. Same contract as the pgvector and Qdrant drivers. */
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
    const rows: { id: string; vector: number[] }[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      rows.push({ id: record.id, vector: result.vector });
    }
    for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
      const chunk = rows.slice(start, start + WRITE_CHUNK);
      await this.client.request("POST", `/collections/${this.vectorsId}/upsert`, {
        ids: chunk.map((row) => row.id),
        // Chroma stores these as float32 — the ANN index, never the score input.
        embeddings: chunk.map((row) => row.vector),
        // The score input: exact float64, as a string nothing can renumber.
        documents: chunk.map((row) => JSON.stringify(row.vector)),
        metadatas: chunk.map(() => ({ embedder_id: this.embedder?.id ?? "unknown" }))
      });
    }
    return rows.length;
  }

  private spaceWhere(): Record<string, unknown> {
    return { embedder_id: this.embedder?.id ?? "unknown" };
  }

  private async storedVectorIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const page of await this.getAll(this.vectorsId, ["metadatas"], this.spaceWhere())) {
      for (const id of page.ids ?? []) {
        if (typeof id === "string") {
          ids.add(id);
        }
      }
    }
    return ids;
  }

  /** Serve the embedding leg from Chroma. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector. The admitted ids and the `embedder_id` space filter are both
   * pushed down, on `get` in exact mode and on `query` in ann mode — verified live: both endpoints
   * accept `ids` and `where` together on 1.0.15. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    let ids: readonly string[];
    let documents: readonly (string | null)[];
    if (this.mode === "ann") {
      const response = ((await this.client.request("POST", `/collections/${this.vectorsId}/query`, {
        query_embeddings: [queryEmbedding],
        n_results: this.annLimit,
        ids: [...request.recordIds],
        where: this.spaceWhere(),
        include: ["documents"]
      })) ?? {}) as { ids?: readonly (readonly string[])[]; documents?: readonly (readonly (string | null)[])[] | null };
      ids = response.ids?.[0] ?? [];
      documents = response.documents?.[0] ?? [];
    } else {
      const page = await this.getPage(this.vectorsId, {
        ids: [...request.recordIds],
        where: this.spaceWhere(),
        include: ["documents"]
      });
      ids = page.ids ?? [];
      documents = page.documents ?? [];
    }
    const matches: { id: string; vector: number[] }[] = [];
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      const document = documents[i];
      if (typeof id !== "string" || typeof document !== "string") {
        continue;
      }
      let vector: unknown;
      try {
        vector = JSON.parse(document);
      } catch {
        continue;
      }
      if (Array.isArray(vector) && vector.every((v) => typeof v === "number")) {
        matches.push({ id, vector });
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

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "../internal/own-fields.js";
import { sameHostFetch } from "../same-host-fetch.js";
