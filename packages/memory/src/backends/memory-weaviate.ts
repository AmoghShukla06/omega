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
 * THE FIFTH EXTERNAL MEMORY BACKEND: records and vectors in Weaviate (REST v1 + GraphQL), on
 * mem0's list (`mem0/vector_stores/weaviate.py`) and one of the two largest self-hostable vector
 * databases by field share beside Milvus.
 *
 * Same law, same bar, same rule as the other four drivers: **store strings, not structures.** The
 * record and the exact float64 vector each ride in a `text` property — verified live on 1.27.1
 * that a text property round-trips byte-identically (`0.12345678901234568` and `1e-9` came back
 * intact). Weaviate's native per-object vector is float32 and exists solely to carry the HNSW
 * index for `"ann"` mode; scores never read it.
 *
 * Differences from the Qdrant/Chroma drivers, stated because each is a place a porter could drift:
 *
 *  - Weaviate class names must match `[A-Z][A-Za-z0-9_]*` and the server silently CAPITALIZES a
 *    lowercase first letter — a driver that sent `kit_x` and later looked up `kit_x` would be
 *    talking about a class the server renamed to `Kit_x`. The driver therefore normalizes the
 *    prefix itself (first letter uppercased, all other characters validated, never transformed)
 *    so the name it holds is the name the server holds.
 *  - Object ids must be UUIDs, so record ids are folded through sha256 into UUID shape (the
 *    Qdrant rule); the real id lives in the `recordId` property. A vector object's id folds the
 *    embedder space in beside the record id, giving one vector object per (space, record).
 *  - Writes go through `POST /batch/objects`, which UPSERTS (verified live: same id, new
 *    properties, replaced) — `PUT /objects/{class}/{id}` refuses with "field 'id' is immutable".
 *  - Reads go through GraphQL `Get` with an explicit `limit` and `sort` — the default limit is
 *    small and the default order is the server's to choose, so every paginated read here sorts by
 *    `recordId` to make pagination deterministic.
 *
 * Honest limits: identical to the other drivers' — `search` loads every record (the measured
 * multi-hop reason), insertion order is a `seq` property this process assigns and re-learns at
 * `open` (single-writer), and this is deliberately a `MemoryStore` + `MemoryVectorSource`, not a
 * `MemoryConnector`.
 */

/** Paths are relative to `/v1`. Injectable for auth, pooling, and recording fakes. */
export interface WeaviateHttpClient {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for `createWeaviateFetchClient`, the default HTTP transport of `WeaviateMemoryStore`. */
export interface WeaviateFetchClientOptions {
  /**
   * Base URL of the server.
   *
   * @default "http://127.0.0.1:8080"
   */
  readonly url?: string;
  /**
   * An API key, sent as `Authorization: Bearer …` when set, as Weaviate Cloud expects. When omitted, requests
   * carry no credentials.
   */
  readonly apiKey?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/**
 * Creates a JSON client for Weaviate v1, optionally sending an own apiKey as bearer auth.
 * HTTP failures include up to 300 response characters without redaction; empty or invalid success JSON returns undefined.
 */
export function createWeaviateFetchClient(options: WeaviateFetchClientOptions = {}): WeaviateHttpClient {
  const base = `${(ownField(options, "url") ?? "http://127.0.0.1:8080").replace(/\/$/, "")}/v1`;
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(ownField(options, "apiKey") !== undefined ? { authorization: `Bearer ${ownField(options, "apiKey")}` } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`weaviate ${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      try {
        return text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        return undefined;
      }
    }
  };
}

/** Weaviate transport, class prefix, embedding configuration, and exact/ANN candidate-selection settings. */
export interface WeaviateStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit to build a fetch client from {@link weaviate}. */
  readonly client?: WeaviateHttpClient;
  /**
   * Options for the default fetch client. Ignored when {@link client} is supplied.
   *
   * @default {}
   */
  readonly weaviate?: WeaviateFetchClientOptions;
  /**
   * Class-name prefix: the store uses the classes `<Prefix>Records` and `<Prefix>Vectors`. The first letter is
   * uppercased, as Weaviate would do on its own, and every character must be `[A-Za-z0-9_]`, or `open` throws.
   *
   * @default "OmegaMemory"
   */
  readonly classPrefix?: string;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks Weaviate's HNSW index for the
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
const READ_PAGE = 200;

/** Fold an arbitrary string into the UUID shape Weaviate demands. Deterministic, collision-safe at
 * sha256 strength, and never surfaced: the `recordId` property carries the real id. */
export function weaviateObjectId(key: string): string {
  const hex = createHash("sha256").update(key).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Normalize a class prefix the way the server would, and refuse what it would refuse — a silent
 * server-side rename is exactly the kind of drift a driver must not let happen behind its back. */
export function weaviateClassPrefix(prefix: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(prefix)) {
    throw new Error(
      `weaviate class prefix ${JSON.stringify(prefix)} must match [A-Za-z][A-Za-z0-9_]* — the server would reject or rename it`
    );
  }
  return `${(prefix[0] ?? "").toUpperCase()}${prefix.slice(1)}`;
}

/** A GraphQL string literal. JSON string escaping is a superset of what GraphQL needs. */
function gqlString(value: string): string {
  return JSON.stringify(value);
}

interface GraphQlRow {
  readonly recordId?: unknown;
  readonly document?: unknown;
  readonly seq?: unknown;
  readonly exact?: unknown;
  readonly embedderId?: unknown;
}

/** Weaviate-backed record and vector store using separate classes, with exact retrieval by default and optional ANN. */
export class WeaviateMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "weaviate";

  private readonly client: WeaviateHttpClient;
  private readonly recordsClass: string;
  private readonly vectorsClass: string;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: WeaviateHttpClient, private readonly options: WeaviateStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    const prefix = weaviateClassPrefix(ownField(options, "classPrefix") ?? "OmegaMemory");
    this.recordsClass = `${prefix}Records`;
    this.vectorsClass = `${prefix}Vectors`;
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

  static async open(options: WeaviateStoreOptions = {}): Promise<WeaviateMemoryStore> {
    const client = ownField(options, "client") ?? createWeaviateFetchClient(ownField(options, "weaviate") ?? {});
    const store = new WeaviateMemoryStore(client, options);
    await store.ensureClass(store.recordsClass, [
      { name: "recordId", dataType: ["text"] },
      { name: "document", dataType: ["text"] },
      { name: "seq", dataType: ["int"] }
    ]);
    await store.ensureClass(store.vectorsClass, [
      { name: "recordId", dataType: ["text"] },
      { name: "exact", dataType: ["text"] },
      { name: "embedderId", dataType: ["text"] }
    ]);
    await store.learnSequence();
    return store;
  }

  private async ensureClass(name: string, properties: readonly Record<string, unknown>[]): Promise<void> {
    try {
      await this.client.request("GET", `/schema/${name}`);
      return; // present
    } catch {
      /* absent (404) or transient — fall through to create, which settles the question */
    }
    try {
      await this.client.request("POST", "/schema", { class: name, vectorizer: "none", properties });
    } catch (error) {
      // A racing second `open` loses the create; the class existing is the success condition.
      if (!String(error).includes("already exists")) {
        throw error;
      }
    }
  }

  /** One page of a GraphQL `Get`, sorted by `recordId` so pagination is deterministic — the
   * server's default order is its own to choose and its default limit is small. */
  private async getPage(className: string, fields: string, where: string | undefined, limit: number, offset: number): Promise<GraphQlRow[]> {
    const args = [`limit: ${limit}`, `offset: ${offset}`, `sort: [{path: ["recordId"], order: asc}]`, ...(where !== undefined ? [`where: ${where}`] : [])];
    const query = `{ Get { ${className}(${args.join(", ")}) { ${fields} } } }`;
    const response = (await this.client.request("POST", "/graphql", { query })) as {
      data?: { Get?: Record<string, GraphQlRow[] | null> };
      errors?: readonly { message?: string }[];
    };
    if (response?.errors !== undefined && response.errors.length > 0) {
      throw new Error(`weaviate graphql: ${response.errors.map((entry) => entry.message).join("; ").slice(0, 300)}`);
    }
    return response?.data?.Get?.[className] ?? [];
  }

  private async getAll(className: string, fields: string, where?: string): Promise<GraphQlRow[]> {
    const rows: GraphQlRow[] = [];
    for (let offset = 0; ; offset += READ_PAGE) {
      const page = await this.getPage(className, fields, where, READ_PAGE, offset);
      rows.push(...page);
      if (page.length < READ_PAGE) {
        return rows;
      }
    }
  }

  private async learnSequence(): Promise<void> {
    for (const row of await this.getAll(this.recordsClass, "recordId seq")) {
      if (typeof row.recordId === "string" && typeof row.seq === "number") {
        this.seqById.set(row.recordId, row.seq);
        this.nextSeq = Math.max(this.nextSeq, row.seq + 1);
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

  /** Persist a record EXACTLY as given — the record is the `document` text property, a string
   * Weaviate round-trips verbatim. Batch insert UPSERTS on the folded object id. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.request("POST", "/batch/objects", {
      objects: [
        {
          class: this.recordsClass,
          id: weaviateObjectId(record.id),
          properties: { recordId: record.id, document: JSON.stringify(record), seq }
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
    try {
      await this.client.request("DELETE", `/objects/${this.recordsClass}/${weaviateObjectId(id)}`);
    } catch {
      /* absent object: deletion is idempotent */
    }
    // Every space's vector object for this record: the query returns (recordId, embedderId), and
    // the object id is derivable from exactly that pair — no space registry needed.
    const vectors = await this.getAll(this.vectorsClass, "recordId embedderId", `{path: ["recordId"], operator: Equal, valueText: ${gqlString(id)}}`);
    for (const row of vectors) {
      if (typeof row.recordId === "string" && typeof row.embedderId === "string") {
        try {
          await this.client.request("DELETE", `/objects/${this.vectorsClass}/${weaviateObjectId(`${row.embedderId}\u0000${row.recordId}`)}`);
        } catch {
          /* already gone */
        }
      }
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Weaviate — the same body as
   * the other four drivers, which is the seam's whole claim. */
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
    for (const row of await this.getAll(this.recordsClass, "document seq")) {
      if (typeof row.document !== "string" || typeof row.seq !== "number") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.document);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id === "string" && typeof record.content === "string" && typeof ownField(record, "scope") === "string") {
        rows.push({ seq: row.seq, record: record as MemoryRecord });
      }
    }
    // The read is sorted by recordId for pagination; `seq` restores the insertion order the
    // scorer's tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  private spaceWhere(): string {
    return `{path: ["embedderId"], operator: Equal, valueText: ${gqlString(this.embedder?.id ?? "unknown")}}`;
  }

  private async storedVectorIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const row of await this.getAll(this.vectorsClass, "recordId", this.spaceWhere())) {
      if (typeof row.recordId === "string") {
        ids.add(row.recordId);
      }
    }
    return ids;
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist — explicit,
   * chunked, degraded-refusing, with batch upsert REPLACING a row rather than discarding the new
   * vector. The native float32 vector carries the ANN index; `exact` is the score input. */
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
    const space = this.embedder.id ?? "unknown";
    const objects: Record<string, unknown>[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      objects.push({
        class: this.vectorsClass,
        id: weaviateObjectId(`${space}\u0000${record.id}`),
        // Native = float32, the ANN index; never the score input.
        vector: result.vector,
        // The score input: exact float64, as a string nothing can renumber.
        properties: { recordId: record.id, exact: JSON.stringify(result.vector), embedderId: space }
      });
    }
    for (let start = 0; start < objects.length; start += WRITE_CHUNK) {
      await this.client.request("POST", "/batch/objects", { objects: objects.slice(start, start + WRITE_CHUNK) });
    }
    return objects.length;
  }

  /** Serve the embedding leg from Weaviate. Declines (⇒ in-process fallback) without an embedder,
   * an admitted set, or a query vector. The admitted ids and the embedder space are both pushed
   * down as a GraphQL `And(Equal, ContainsAny)` filter — verified live on 1.27.1. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const rows: GraphQlRow[] = [];
    if (this.mode === "ann") {
      // ANN candidates from the float32 index, still clamped to the admitted ids and the space.
      const where = `{operator: And, operands: [${this.spaceWhere()}, {path: ["recordId"], operator: ContainsAny, valueText: [${request.recordIds.map(gqlString).join(", ")}]}]}`;
      const query = `{ Get { ${this.vectorsClass}(limit: ${this.annLimit}, nearVector: {vector: [${queryEmbedding.join(", ")}]}, where: ${where}) { recordId exact } } }`;
      const response = (await this.client.request("POST", "/graphql", { query })) as {
        data?: { Get?: Record<string, GraphQlRow[] | null> };
      };
      rows.push(...(response?.data?.Get?.[this.vectorsClass] ?? []));
    } else {
      for (let start = 0; start < request.recordIds.length; start += WRITE_CHUNK) {
        const ids = request.recordIds.slice(start, start + WRITE_CHUNK);
        const where = `{operator: And, operands: [${this.spaceWhere()}, {path: ["recordId"], operator: ContainsAny, valueText: [${ids.map(gqlString).join(", ")}]}]}`;
        rows.push(...(await this.getPage(this.vectorsClass, "recordId exact", where, ids.length, 0)));
      }
    }
    const matches: { id: string; vector: number[] }[] = [];
    for (const row of rows) {
      if (typeof row.recordId !== "string" || typeof row.exact !== "string") {
        continue;
      }
      let vector: unknown;
      try {
        vector = JSON.parse(row.exact);
      } catch {
        continue;
      }
      if (Array.isArray(vector) && vector.every((component) => typeof component === "number")) {
        matches.push({ id: row.recordId, vector });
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
