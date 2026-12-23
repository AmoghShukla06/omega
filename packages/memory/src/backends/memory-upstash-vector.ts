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
 * UPSTASH VECTOR: the first SaaS-only backend in the tranche — mem0's own provider docstring names
 * `'upstash_vector'` beside `'qdrant'` and `'chroma'` (`mem0/vector_stores/configs.py`), so it is
 * the third store their zero-config users are pointed at, and there is NO daemon to run: the only
 * real endpoint is `https://<index>.upstash.io` behind a bearer token.
 *
 * ## The same law, the same bar, one weaker evidence class — stated, not smuggled
 *
 * Structure is deliberately `QdrantMemoryStore`'s: `search` loads every record, admits, resolves
 * the four legs and calls the identical `searchMemoryRecords` — the backend serves candidates and
 * vectors and NEVER ranks. **Store strings, not structures** transfers whole: the record and the
 * exact float64 vector ride in metadata as JSON **strings** the service cannot renumber or re-key;
 * the native (service-quantised) vector exists solely so `"ann"` mode has an index to ask.
 *
 * What does NOT transfer is the evidence class. The other drivers run the conformance kit against
 * a REAL daemon in a `.docker.test.ts` twin; a SaaS service cannot be started by a test runner, so
 * here the kit runs against an in-file FAKE transport that enforces the documented wire semantics
 * (dimension check on upsert, cursor pagination, arbitrary range order). That proves the DRIVER —
 * seq restore, placeholder minting, string round-trips, the client-side clamps — and it proves
 * nothing about the service. The verdict is therefore **KIT-PASS(FAKE)**, never conflated with a
 * daemon-proven PASS; `memory-upstash-vector.live.test.ts` is the credentialed wire smoke and it
 * SKIPS visibly (named skip, never silent green) when `UPSTASH_VECTOR_REST_URL` /
 * `UPSTASH_VECTOR_REST_TOKEN` are absent.
 *
 * ## Wire facts this driver is written against (docs read 2026-08-08)
 *
 *  - One index, fixed `dimension`, learned from `GET /info` (`{ result: { dimension } }`); every
 *    dense upsert must carry a vector of exactly that width or the service answers 422. Records
 *    are not vectors, so record rows carry a constant PLACEHOLDER `[1, 0, …]` — an honest cost of
 *    renting an index that refuses vector-less rows. (Cosine also refuses the zero vector, hence
 *    the leading 1.)
 *  - Namespaces (`/upsert/{ns}`, `/range/{ns}`, …) play the role Qdrant's collections play:
 *    `{prefix}_records` and `{prefix}_vectors`, prefix defaulting to `omega_memory`.
 *  - Ids are free strings, so `mem_<uuid>` passes through UNFOLDED — no point-id hash, nothing to
 *    fold, and the id in metadata is the same id on the row.
 *  - `/range` pages with a cursor that starts at `"0"` and ends at `""`; its order is the index's
 *    own, i.e. noise — a `seq` field in metadata restores the insertion order the scorer's
 *    tie-breaking observes, re-learned at `open` exactly as the Qdrant driver does.
 *  - Writes are EVENTUALLY consistent (`pendingVectorCount` exists for a reason): a put may not be
 *    visible to the very next range. The live smoke polls; this driver does not hide it.
 *
 * ## Honest limits
 *
 *  - `search` loads every record, exactly as pgvector/qdrant do and for the same measured reason.
 *  - Single-writer, like Qdrant's driver: two processes interleave `seq`.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`.
 *  - `"ann"` asks `/query` (service-side, quantised, NOT byte-identical by construction) and only
 *    when the query embedding's width matches the index; anything else falls back to the exact
 *    range scan rather than asking a mismatched index to guess.
 */

/** Upstash answers `{ result, … }` or a non-2xx `{ error, status }`; the client returns the parsed
 * body and the driver reads `result`. Injectable so the unit tests can record every request and the
 * conformance kit can stand up a fake service. */
export interface UpstashVectorHttpClient {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for the default HTTP transport of the Upstash Vector store. */
export interface UpstashVectorFetchClientOptions {
  /** The index REST URL, for example `https://<name>-<region>.upstash.io`. Required: there is no default. */
  readonly url: string;
  /** The index REST token, sent as `Authorization: Bearer …`. Without it, the service rejects requests with 401. */
  readonly token?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: plain `fetch`, no SDK — the hand-rolled wire client the tranche rules
 * demand, and one fewer dependency to audit and version. */
export function createUpstashVectorFetchClient(options: UpstashVectorFetchClientOptions): UpstashVectorHttpClient {
  const base = ownField(options, "url")?.replace(/\/+$/, "") ?? ""; // own options only
  if (base.length === 0) {
    throw new Error("upstash-vector: a REST url is required (the UPSTASH_VECTOR_REST_URL value from the console)");
  }
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(ownField(options, "token") !== undefined ? { authorization: `Bearer ${ownField(options, "token")}` } : {})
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
        throw new Error(`upstash-vector ${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      return parsed;
    }
  };
}

/** Upstash transport, namespace prefix, fallback vector dimension, and exact/ANN retrieval settings. */
export interface UpstashVectorStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Supply either this or `upstash`; with neither, `open` throws. */
  readonly client?: UpstashVectorHttpClient;
  /** Options for the default fetch client. Ignored when {@link client} is supplied. */
  readonly upstash?: UpstashVectorFetchClientOptions;
  /**
   * Namespace prefix: the store uses the namespaces `<prefix>_records` and `<prefix>_vectors`, so two tenants
   * can share an index without sharing namespaces.
   *
   * @default "omega_memory"
   */
  readonly namespacePrefix?: string;
  /**
   * Fallback index width, used only when `GET /info` reports no dimension (for example a sparse index). The
   * dimension the service reports always wins, because it is the width the service enforces. With neither,
   * `open` throws.
   */
  readonly vectorDimensions?: number;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks the index's `/query` for the
   * `annLimit` nearest candidates instead; records outside them get no embedding score, so rankings can differ
   * from `exact`. `ann` runs only when the query embedding has the index's dimension, and falls back to an
   * exact scan otherwise.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact" | "ann";
  /**
   * How many candidates `/query` returns in `ann` mode. Ignored in `exact` mode.
   *
   * @default 64
   */
  readonly annLimit?: number;
}

/** Records per upsert request — same bound, same reason as the other drivers' write chunks. */
const WRITE_CHUNK = 200;
const RANGE_PAGE = 256;

interface UpstashRow {
  readonly id?: unknown;
  readonly metadata?: Record<string, unknown>;
}

/** Upstash Vector store using separate record/vector namespaces, with exact retrieval by default and optional ANN. */
export class UpstashVectorMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "upstash-vector";

  private readonly client: UpstashVectorHttpClient;
  private readonly recordsNamespace: string;
  private readonly vectorsNamespace: string;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  private readonly fallbackDimensions?: number;
  private dimension = 0;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: UpstashVectorHttpClient, private readonly options: UpstashVectorStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    const prefix = ownField(options, "namespacePrefix") ?? "omega_memory";
    this.recordsNamespace = `${prefix}_records`;
    this.vectorsNamespace = `${prefix}_vectors`;
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    if (options.vectorDimensions !== undefined) {
      this.fallbackDimensions = options.vectorDimensions;
    }
    // The same four resolvers, in the same order, as every other backend on this seam.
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

  /** Open a store: learn the index dimension from `/info` (the width the service enforces on every
   * upsert), then re-learn the seq map from the records namespace. */
  static async open(options: UpstashVectorStoreOptions = {}): Promise<UpstashVectorMemoryStore> {
    if (ownField(options, "client") === undefined && ownField(options, "upstash") === undefined) {
      throw new Error("upstash-vector: pass either a client or upstash: { url, token }");
    }
    const client = ownField(options, "client") ?? createUpstashVectorFetchClient(ownField(options, "upstash")!);
    const store = new UpstashVectorMemoryStore(client, options);
    await store.learnDimension();
    await store.learnSequence();
    return store;
  }

  private async learnDimension(): Promise<void> {
    const info = (await this.client.request("GET", "/info")) as { result?: { dimension?: unknown } };
    const reported = info?.result?.dimension;
    const dimension = typeof reported === "number" && reported > 0 ? reported : this.fallbackDimensions;
    if (dimension === undefined || dimension <= 0) {
      throw new Error(
        "upstash-vector: /info reported no dimension and no vectorDimensions fallback was given — " +
          "a dense index enforces its width on every upsert, so a store that does not know it cannot write"
      );
    }
    this.dimension = dimension;
  }

  /** The constant vector a record row carries, because a dense index refuses vector-less rows and
   * cosine refuses the zero vector. Never scored, never read back. */
  private placeholderVector(): number[] {
    const vector = new Array<number>(this.dimension).fill(0);
    vector[0] = 1;
    return vector;
  }

  private async learnSequence(): Promise<void> {
    for (const row of await this.rangeAll(this.recordsNamespace)) {
      const metadata = row.metadata ?? {};
      const id = typeof metadata.id === "string" ? metadata.id : undefined;
      const seq = typeof metadata.seq === "number" ? metadata.seq : undefined;
      if (id !== undefined && seq !== undefined) {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  /** Page through a namespace. The cursor starts at `"0"` and the service signals the end with
   * `""` — both facts off the range endpoint's documentation, exercised by the fake and the smoke. */
  private async rangeAll(namespace: string): Promise<UpstashRow[]> {
    const rows: UpstashRow[] = [];
    let cursor = "0";
    for (;;) {
      const response = (await this.client.request("POST", `/range/${namespace}`, {
        cursor,
        limit: RANGE_PAGE,
        includeVectors: false,
        includeMetadata: true
      })) as { result?: { nextCursor?: unknown; vectors?: UpstashRow[] } };
      rows.push(...(response?.result?.vectors ?? []));
      const next = response?.result?.nextCursor;
      if (typeof next !== "string" || next.length === 0 || next === cursor) {
        return rows;
      }
      cursor = next;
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

  /** Persist a record EXACTLY as given — what makes the conformance diff a byte diff. The record is
   * a JSON STRING in metadata: a structured metadata object is the jsonb key-reorder trap wearing
   * SaaS clothes, and a string round-trips or it does not. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    // A replaced record keeps its seq; a new one is next — replacement must not reorder the corpus.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.request("POST", `/upsert/${this.recordsNamespace}`, [
      {
        id: record.id,
        vector: this.placeholderVector(),
        metadata: { id: record.id, scope: record.scope, seq, record: JSON.stringify(record) }
      }
    ]);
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
    const known = this.seqById.has(id);
    const response = (await this.client.request("DELETE", `/delete/${this.recordsNamespace}`, { ids: [id] })) as {
      result?: { deleted?: unknown };
    };
    await this.client.request("DELETE", `/delete/${this.vectorsNamespace}`, { ids: [id] });
    this.seqById.delete(id);
    const deleted = response?.result?.deleted;
    // The service's own count is the truth when it answers in shape; the seq map covers a transport
    // whose answer this driver does not recognise.
    return typeof deleted === "number" ? deleted > 0 : known;
  }

  /** The identical retrieval law, over records that happen to live in Upstash — line for line the
   * shape of the other drivers' `search`, which is the whole claim of the seam. */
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
    for (const row of await this.rangeAll(this.recordsNamespace)) {
      const metadata = row.metadata ?? {};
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
    // Range order is the index's own — noise. `seq` restores the insertion order the scorer's
    // tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist. Explicit,
   * chunked, degraded-refusing — the same contract as the other drivers' `indexVectors`, including
   * the `embedder_id` space rule: a row from another embedder is MISSING, and upsert REPLACES it.
   * The native vector is the real embedding ONLY when its width matches the index (that is what
   * `"ann"` queries); any other width rides the placeholder, and scores read `exact` either way. */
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
        id: record.id,
        vector: result.vector.length === this.dimension ? result.vector : this.placeholderVector(),
        metadata: {
          id: record.id,
          embedder_id: this.embedder.id ?? "unknown",
          exact: JSON.stringify(result.vector)
        }
      });
    }
    for (let start = 0; start < points.length; start += WRITE_CHUNK) {
      await this.client.request("POST", `/upsert/${this.vectorsNamespace}`, points.slice(start, start + WRITE_CHUNK));
    }
    return points.length;
  }

  private async storedVectorIds(): Promise<Set<string>> {
    const space = this.embedder?.id ?? "unknown";
    const ids = new Set<string>();
    for (const row of await this.rangeAll(this.vectorsNamespace)) {
      const metadata = row.metadata ?? {};
      if (metadata.embedder_id === space && typeof metadata.id === "string") {
        ids.add(metadata.id);
      }
    }
    return ids;
  }

  /** Serve the embedding leg from Upstash. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector — every decline a fallback, none an error. The admitted-id and
   * embedder-space clamps are applied IN THE DRIVER on the way out: the range endpoint has no id
   * push-down, and a store whose index predates the current embedder serves NO vectors rather than
   * wrong ones. */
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
    let rows: UpstashRow[];
    // `ann` only when the index can actually answer this embedder: the widths must match, and the
    // space must survive the filter grammar's single quotes. Everything else is the exact scan.
    if (this.mode === "ann" && queryEmbedding.length === this.dimension && !space.includes("'")) {
      const response = (await this.client.request("POST", `/query/${this.vectorsNamespace}`, {
        vector: queryEmbedding,
        topK: this.annLimit,
        includeMetadata: true,
        includeVectors: false,
        filter: `embedder_id = '${space}'`
      })) as { result?: UpstashRow[] };
      rows = response?.result ?? [];
    } else {
      rows = await this.rangeAll(this.vectorsNamespace);
    }
    const admitted = new Set(request.recordIds);
    const matches: { id: string; vector: number[] }[] = [];
    for (const row of rows) {
      const metadata = row.metadata ?? {};
      if (metadata.embedder_id !== space || typeof metadata.id !== "string" || !admitted.has(metadata.id)) {
        continue;
      }
      if (typeof metadata.exact !== "string") {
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

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "../internal/own-fields.js";
import { sameHostFetch } from "../same-host-fetch.js";
