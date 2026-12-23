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
 * TURBOPUFFER — records and vectors in the serverless object-storage-backed search database. SaaS
 * only: there is nothing to `docker run`, so this driver's kit verdict is `KIT-PASS(FAKE)`, proven
 * against the in-process emulator in `memory-turbopuffer-fake.ts` and NEVER conflated with a
 * daemon-proven PASS. The live smoke (`memory-turbopuffer.live.test.ts`) is the only bed that would
 * touch the real service, and it skips visibly without a key.
 *
 * Wire contract transcribed from the published documentation and the published OpenAPI spec:
 * https://turbopuffer.com/docs/write, https://turbopuffer.com/docs/query,
 * https://turbopuffer.com/docs/schema, https://turbopuffer.com/docs/export,
 * https://github.com/turbopuffer/turbopuffer-openapi
 *
 * ## The same law, the same bar
 *
 * `search` loads every record, admits, resolves the four legs and calls the identical
 * `searchMemoryRecords` — the backend serves candidates and vectors and NEVER ranks. "Store strings,
 * not structures" transfers whole: the record and the exact float64 vector each ride in a `string`
 * attribute declared `filterable: false`, which is the documented shape for a blob (turbopuffer's
 * own schema example names one `encrypted_blob`) and also earns the documented storage discount.
 *
 * ## What is turbopuffer-specific, and why the Pinecone tricks do NOT port
 *
 *  - **Ids are capped at 64 BYTES.** Pinecone's `"{16-hex space digest}:{recordId}"` vector id would
 *    spend a quarter of that budget on the prefix, so it is not used here. Vector rows keep the
 *    RECORD's id and the embedder space moves into the NAMESPACE name
 *    ({@link turbopufferVectorNamespace}), with `embedder_id` re-checked as an attribute for defense
 *    in depth. A record id over 64 bytes is REJECTED loudly at `put` rather than silently truncated.
 *  - **No placeholder vector.** Unlike Pinecone, turbopuffer has attribute-only documents, so the
 *    records namespace carries no vector at all — one fewer fiction on the wire.
 *  - **There is no fetch-by-id endpoint.** Reading by id and scanning the corpus are BOTH the query
 *    endpoint: `rank_by: ["id","asc"]` with an `Eq`/`In`/`Gt` filter, paged as the export guide
 *    documents. `loadAll` therefore pages with `["id","Gt", lastId]` until a short page arrives.
 *  - `distance_metric` is documented as required on every write and is sent on every write,
 *    including writes to the vectorless records namespace.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - **Read-after-write is best-effort, not guaranteed.** The published guarantees page says writes
 *    are durable and atomic once the call returns, that "most updates are visible immediately since
 *    queries usually hit the writing node", that over 99.8% of queries return consistent data — and
 *    that staleness can reach ~100 ms during scaling and up to an HOUR for a namespace with more
 *    than 128 MiB of outstanding writes. The emulator is immediately consistent, so the kit's
 *    byte-identity claim covers this driver's LOGIC and not the service's consistency model.
 *  - Insertion order (which the scorer's tie-breaking observes) is a `seq` attribute assigned by
 *    THIS process and re-learned at `open`; single-writer is the supported deployment.
 *  - No operation log, no blocks, no snapshots: `MemoryStore` + `MemoryVectorSource`, deliberately
 *    NOT a `MemoryConnector`, for the reason `memory-pgvector.ts` states.
 */

/** The injectable transport. `path` carries its own query string; bodies are JSON. Injectable so a
 * deployment brings its own auth/proxy, so the unit tests can record every request, and so the
 * conformance kit can run against the in-process fake (`memory-turbopuffer-fake.ts`). */
export interface TurbopufferTransport {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for the default HTTP transport of the turbopuffer store. */
export interface TurbopufferFetchClientOptions {
  /**
   * The regional base URL, `https://<region>.turbopuffer.com`, for example
   * `https://gcp-us-central1.turbopuffer.com`. Required: there is no default.
   */
  readonly baseUrl: string;
  /** Your turbopuffer API key, sent as `Authorization: Bearer <apiKey>`. */
  readonly apiKey: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: plain `fetch`, no SDK — one fewer dependency to audit and version. */
export function createTurbopufferFetchClient(options: TurbopufferFetchClientOptions): TurbopufferTransport {
  const base = options.baseUrl.replace(/\/$/, "");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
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
        throw new Error(`turbopuffer ${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      // The documented error envelope is `{"status":"error","error":"..."}`, which can accompany a
      // 2xx; a driver that trusts the status code alone would swallow it.
      const envelope = parsed as { status?: unknown; error?: unknown } | undefined;
      if (envelope != null && ownField(envelope, "status") === "error") {
        throw new Error(`turbopuffer ${method} ${path} -> error: ${String(envelope.error ?? "unknown")}`);
      }
      return parsed;
    }
  };
}

/** Transport, namespace prefix and exact/ANN candidate settings for turbopuffer, plus shared recall options. */
export interface TurbopufferStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Supply either this or `turbopuffer`; with neither, `open` throws. */
  readonly client?: TurbopufferTransport;
  /** Options for the default fetch client. Ignored when {@link client} is supplied. */
  readonly turbopuffer?: TurbopufferFetchClientOptions;
  /**
   * Namespace prefix: records go to `<prefix>_records` and vectors to one `<prefix>_vectors_<hash>` namespace
   * per embedder, so two tenants can share an organization without sharing namespaces. turbopuffer allows
   * namespace names matching `[A-Za-z0-9-_.]{1,128}`.
   *
   * @default "omega_memory"
   */
  readonly namespacePrefix?: string;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks turbopuffer's vector ranking for
   * the `annLimit` nearest candidates instead; records outside them get no embedding score, so rankings can
   * differ from `exact`.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact" | "ann";
  /**
   * How many candidates turbopuffer returns in `ann` mode (its `top_k`, capped at 10,000 by turbopuffer).
   * Ignored in `exact` mode.
   *
   * @default 64
   */
  readonly annLimit?: number;
}

/** Rows per write. The documented cap is a 512 MB request; 100 keeps every request small. */
const WRITE_CHUNK = 100;
/** Rows per page when scanning or fetching by id. The documented `top_k` cap is 10,000. */
const PAGE = 1_000;
/** The documented id cap: uint64, UUID, or a string of at most 64 BYTES. */
export const TURBOPUFFER_MAX_ID_BYTES = 64;
/** Documented values are `cosine_distance` and `euclidean_squared`; only `ann` mode reads it. */
const DISTANCE_METRIC = "cosine_distance";

/** The vectors namespace for ONE embedder space: the prefix, then 16 hex chars of
 * `sha256(embedderId)`. The space lives in the NAMESPACE rather than in the row id because ids are
 * capped at 64 bytes and a record id has first claim on that budget. */
export function turbopufferVectorNamespace(prefix: string, embedderId: string): string {
  return `${prefix}_vectors_${createHash("sha256").update(embedderId).digest("hex").slice(0, 16)}`;
}

interface TurbopufferRow {
  readonly id?: unknown;
  readonly [attribute: string]: unknown;
}

/** Memory store using a records namespace and per-embedder vector namespaces in turbopuffer. */
export class TurbopufferMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "turbopuffer";

  private readonly client: TurbopufferTransport;
  private readonly prefix: string;
  private readonly recordsNamespace: string;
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

  private constructor(client: TurbopufferTransport, private readonly options: TurbopufferStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.prefix = ownField(options, "namespacePrefix") ?? "omega_memory";
    this.recordsNamespace = `${this.prefix}_records`;
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    // The same four resolvers, in the same order, as `InMemoryMemoryStore` and `PineconeMemoryStore`.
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

  /** Open a store: probe reachability by listing namespaces (which does not require this store's
   * namespaces to exist — turbopuffer creates a namespace on first write) and learn the seq map. */
  static async open(options: TurbopufferStoreOptions = {}): Promise<TurbopufferMemoryStore> {
    const client =
      ownField(options, "client") ?? (ownField(options, "turbopuffer") !== undefined ? createTurbopufferFetchClient(ownField(options, "turbopuffer")!) : undefined);
    if (client === undefined) {
      throw new Error("turbopuffer: supply either `client` (a transport) or `turbopuffer` ({ baseUrl, apiKey }) — there is no localhost default");
    }
    const prefix = ownField(options, "namespacePrefix") ?? "omega_memory";
    if (!/^[A-Za-z0-9\-_.]{1,100}$/.test(prefix)) {
      throw new Error(`turbopuffer: namespacePrefix ${JSON.stringify(prefix)} is not a documented namespace name ([A-Za-z0-9-_.], 1..128 including this driver's suffixes)`);
    }
    const store = new TurbopufferMemoryStore(client, options);
    await client.request("GET", "/v1/namespaces");
    await store.learnSequence();
    return store;
  }

  private async learnSequence(): Promise<void> {
    for (const row of await this.scanNamespace(this.recordsNamespace)) {
      const id = typeof row.id === "string" ? row.id : undefined;
      const seq = typeof row.seq === "number" ? row.seq : undefined;
      if (id !== undefined && seq !== undefined) {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  /** Every row in a namespace. There is no export endpoint: the documented way to read a whole
   * namespace is to page the QUERY endpoint ordered by id, advancing an `id > last` filter. */
  private async scanNamespace(namespace: string): Promise<TurbopufferRow[]> {
    const rows: TurbopufferRow[] = [];
    let last: string | undefined;
    for (;;) {
      const response = (await this.client.request("POST", `/v2/namespaces/${namespace}/query`, {
        rank_by: ["id", "asc"],
        top_k: PAGE,
        include_attributes: true,
        ...(last !== undefined ? { filters: ["id", "Gt", last] } : {})
      })) as { rows?: TurbopufferRow[] };
      const page = response?.rows ?? [];
      rows.push(...page);
      const tail = page[page.length - 1]?.id;
      if (page.length < PAGE || typeof tail !== "string") {
        return rows;
      }
      last = tail;
    }
  }

  private async write(namespace: string, body: Record<string, unknown>): Promise<void> {
    await this.client.request("POST", `/v2/namespaces/${namespace}`, { distance_metric: DISTANCE_METRIC, ...body });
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
   * makes the conformance diff a byte diff. A record id over the documented 64-BYTE cap is rejected
   * here rather than by the service mid-batch, so the failure names the record. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const idBytes = Buffer.byteLength(record.id, "utf8");
    if (idBytes > TURBOPUFFER_MAX_ID_BYTES) {
      throw new Error(`turbopuffer: record id is ${idBytes} bytes, which exceeds the documented ${TURBOPUFFER_MAX_ID_BYTES}-byte id limit`);
    }
    // A replaced record keeps its seq; a new one is next.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.write(this.recordsNamespace, {
      // The record is a STRING in a `filterable: false` attribute — the documented blob shape, and
      // the reason a key reorder cannot happen on the way through.
      schema: { record: { type: "string", filterable: false } },
      upsert_rows: [{ id: record.id, seq, scope: record.scope, record: JSON.stringify(record) }]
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
    await this.write(this.recordsNamespace, { deletes: [id] });
    if (this.embedder !== undefined) {
      await this.write(turbopufferVectorNamespace(this.prefix, this.embedder.id ?? "unknown"), { deletes: [id] });
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in turbopuffer — line for line
   * the shape of `PineconeMemoryStore.search`, which is the whole claim of the seam. */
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
    for (const row of await this.scanNamespace(this.recordsNamespace)) {
      if (typeof row.record !== "string" || typeof row.seq !== "number") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.record);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id === "string" && typeof record.content === "string" && typeof ownField(record, "scope") === "string") {
        rows.push({ seq: row.seq, record: record as MemoryRecord });
      }
    }
    // The scan reads in ID order, which is the service's business and not insertion order; `seq`
    // restores the order the scorer's tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record that has no stored vector IN THIS EMBEDDER'S SPACE, and persist. Explicit,
   * chunked, degraded-refusing — the same contract as `PineconeMemoryStore.indexVectors`, including
   * the space rule: another embedder's rows live in another NAMESPACE, so they are simply not seen. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const space = this.embedder.id ?? "unknown";
    const namespace = turbopufferVectorNamespace(this.prefix, space);
    const records = await this.loadAll();
    const known = new Set(
      (await this.scanNamespace(namespace)).map((row) => (typeof row.id === "string" ? row.id : "")).filter((id) => id.length > 0)
    );
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(this.embedder, missing.map((record) => memoryRecordEmbeddingText(record)), "document");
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
        // The native vector carries the ANN index and nothing else. `exact` is the score input, as
        // a string so nothing can renumber it.
        vector: result.vector,
        embedder_id: space,
        exact: JSON.stringify(result.vector)
      });
    }
    for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
      await this.write(namespace, {
        schema: { exact: { type: "string", filterable: false } },
        upsert_rows: rows.slice(start, start + WRITE_CHUNK)
      });
    }
    return rows.length;
  }

  /** Serve the embedding leg from turbopuffer. Declines (⇒ in-process fallback) without an embedder,
   * an admitted set, or a query vector — every decline a fallback, none an error. The admitted-id
   * pushdown is the FILTER itself: only admitted ids are ever asked for, in this embedder's own
   * namespace, with `embedder_id` re-checked from the row as defense in depth. */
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
    const filters = ["And", [["id", "In", [...request.recordIds]], ["embedder_id", "Eq", space]]];
    const response = (await this.client.request("POST", `/v2/namespaces/${turbopufferVectorNamespace(this.prefix, space)}/query`, {
      rank_by: this.mode === "ann" ? ["vector", "ANN", queryEmbedding] : ["id", "asc"],
      top_k: this.mode === "ann" ? this.annLimit : Math.min(request.recordIds.length, 10_000),
      filters,
      include_attributes: true
    })) as { rows?: TurbopufferRow[] };
    const matches: { id: string; vector: number[] }[] = [];
    for (const row of response?.rows ?? []) {
      if (typeof row.id !== "string" || typeof row.exact !== "string" || row.embedder_id !== space) {
        continue;
      }
      let vector: unknown;
      try {
        vector = JSON.parse(row.exact);
      } catch {
        continue;
      }
      if (Array.isArray(vector) && vector.every((v) => typeof v === "number")) {
        matches.push({ id: row.id, vector });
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
