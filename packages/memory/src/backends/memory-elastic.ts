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
 * THE SIXTH EXTERNAL MEMORY BACKEND: records and vectors in Elasticsearch — the enterprise default,
 * and on mem0's list twice (`mem0/vector_stores/elasticsearch.py`, `.../opensearch.py`).
 *
 * Same law, same bar, same rule as the other five drivers: **store strings, not structures.** The
 * record rides as the exact `JSON.stringify(record)` bytes in a `text` field with `index: false`,
 * and the exact float64 vector rides the same way — verified live against 8.15.3 that `_source`
 * round-trips such a string byte-for-byte (`0.12345678901234568`, `1e-9` and a non-ASCII `é` all
 * came back intact). A `dense_vector` exists ONLY in `ann` mode and only to carry the HNSW index;
 * scores never read it.
 *
 * ## One driver, two servers — and what that does and does not claim
 *
 * Everything the `exact` (byte-identical) path uses is the ES 7.10-era REST surface OpenSearch
 * forked and still serves: `PUT /{index}` with mappings, `POST /{index}/_bulk` in ndjson,
 * `POST /{index}/_search` with `sort`/`search_after`/`terms`, `DELETE /{index}/_doc/{id}`,
 * `POST /{index}/_delete_by_query`. The `ann` path does NOT port: ES 8's top-level `knn` clause and
 * OpenSearch's `knn_vector`/`knn` query are different shapes, so `ann` here is Elasticsearch-only
 * and says so at `open`. A backend counts in this program only when the conformance kit has been
 * run against a REAL daemon of that server — see the tranche's page for which of the two was.
 *
 * ## Index shape (one injectable prefix, default `omega_memory`)
 *
 *  - `{prefix}_records` — `recordId` (`keyword`, so it is sortable and the pagination below is
 *    deterministic), `document` (`text`, `index: false`) = the record verbatim, `seq` (`integer`).
 *  - `{prefix}_vectors` — `recordId` (`keyword`), `embedderId` (`keyword`) = the stale-vector guard,
 *    `exact` (`text`, `index: false`) = the float64 vector as a JSON string, and in `ann` mode a
 *    `dense_vector` named `vec`.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - Every write carries `refresh=true`. Elasticsearch is near-real-time by default, meaning a
 *    document is invisible to search for up to a second after it is indexed; a driver that skipped
 *    this would produce a store whose own reads lag its own writes, which no equivalence bar can
 *    survive. The cost is write throughput, and it is the right trade for a memory store.
 *  - `search` loads every record, exactly as the other five drivers do and for the same measured
 *    reason: a scope-filtered load deletes the intermediate nodes multi-hop traversal routes through.
 *  - Insertion order is a `seq` this process assigns and re-learns at `open` (single-writer), the
 *    same stance as Qdrant/Chroma/Redis/Weaviate; pgvector's `bigserial` is the answer past that.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason
 *    `memory-pgvector.ts` states.
 */

/** Paths are absolute from the server root. Injectable for auth, pooling, and recording fakes. */
export interface ElasticHttpClient {
  /** `contentType` exists because `_bulk` demands `application/x-ndjson` and refuses JSON. */
  request(method: string, path: string, body?: unknown, contentType?: string): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for `createElasticFetchClient`, the default HTTP transport of `ElasticMemoryStore`. */
export interface ElasticFetchClientOptions {
  /**
   * Base URL of the server.
   *
   * @default "http://127.0.0.1:9200"
   */
  readonly url?: string;
  /**
   * An Elastic Cloud API key, sent as `Authorization: ApiKey …`. When set, it is used instead of `username` and
   * `password`.
   */
  readonly apiKey?: string;
  /**
   * User name for HTTP Basic authentication, such as the self-hosted `elastic` user. Basic is sent only when
   * `password` is set too and `apiKey` is not.
   */
  readonly username?: string;
  /** Password for HTTP Basic, used only when `username` is set too. */
  readonly password?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/**
 * Creates a JSON/NDJSON fetch transport; an API key takes precedence over a complete Basic-auth pair.
 * HTTP errors include up to 300 response characters without redaction; non-JSON success bodies yield undefined.
 */
export function createElasticFetchClient(options: ElasticFetchClientOptions = {}): ElasticHttpClient {
  const base = (ownField(options, "url") ?? "http://127.0.0.1:9200").replace(/\/$/, "");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  const auth: Record<string, string> = {};
  if (ownField(options, "apiKey") !== undefined) {
    auth.authorization = `ApiKey ${ownField(options, "apiKey")}`;
  } else if (ownField(options, "username") !== undefined && ownField(options, "password") !== undefined) {
    auth.authorization = `Basic ${Buffer.from(`${ownField(options, "username")}:${ownField(options, "password")}`).toString("base64")}`;
  }
  return {
    async request(method: string, path: string, body?: unknown, contentType?: string): Promise<unknown> {
      const type = contentType ?? "application/json";
      const payload = body === undefined ? undefined : type === "application/x-ndjson" ? String(body) : JSON.stringify(body);
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: { "content-type": type, ...auth },
        ...(payload !== undefined ? { body: payload } : {})
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`elasticsearch ${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      try {
        return text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        return undefined;
      }
    }
  };
}

/**
 * Options for `ElasticMemoryStore.open`. `open` creates two indices, `<indexPrefix>_records` and
 * `<indexPrefix>_vectors`, each with one shard and no replicas, unless they already exist; create them yourself
 * first when you need other settings.
 */
export interface ElasticStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit to build a fetch client from {@link elastic}. */
  readonly client?: ElasticHttpClient;
  /**
   * Options for the default fetch client. Ignored when {@link client} is supplied.
   *
   * @default {}
   */
  readonly elastic?: ElasticFetchClientOptions;
  /**
   * Index prefix. It is lowercased, because Elasticsearch rejects uppercase index names, and must then match
   * `[a-z0-9][a-z0-9_-]*`, or `open` throws.
   *
   * @default "omega_memory"
   */
  readonly indexPrefix?: string;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks Elasticsearch's `knn` search over a
   * `dense_vector` field for the `annLimit` nearest candidates instead; records outside them get no embedding
   * score, so rankings can differ from `exact`. `ann` needs `vectorDimensions` and works on Elasticsearch only,
   * not OpenSearch.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact" | "ann";
  /**
   * Embedding width for the `dense_vector` mapping. Required in `ann` mode, where `open` throws without it,
   * because the mapping fixes the width when the index is created. Ignored in `exact` mode.
   */
  readonly vectorDimensions?: number;
  /**
   * How many candidates the `knn` search returns in `ann` mode. Ignored in `exact` mode.
   *
   * @default 64
   */
  readonly annLimit?: number;
}

const WRITE_CHUNK = 200;
const READ_PAGE = 200;

interface Hit {
  readonly _id?: unknown;
  readonly _source?: { readonly recordId?: unknown; readonly document?: unknown; readonly seq?: unknown; readonly exact?: unknown };
  readonly sort?: readonly unknown[];
}

/** Normalize an index prefix the way the server demands, and refuse what it would refuse. ES
 * rejects an uppercase index name with a 400 rather than renaming it, so lowercasing here keeps the
 * name this driver holds equal to the name the server holds — the Weaviate lesson, arrived at from
 * the opposite direction. */
export function elasticIndexPrefix(prefix: string): string {
  const lowered = prefix.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(lowered)) {
    throw new Error(
      `elasticsearch index prefix ${JSON.stringify(prefix)} must match [a-z0-9][a-z0-9_-]* once lowercased — the server would reject it`
    );
  }
  return lowered;
}

/** The `_id` of a vector document: one document per (embedder space, record).
 *
 * The separator is a literal `|` around percent-encoded halves, which makes the pairing INJECTIVE —
 * `encodeURIComponent` escapes `|` to `%7C`, so the only unescaped `|` in the id is this one. The
 * obvious alternative (a literal `\u0000` separator, which the Weaviate driver can afford because it hashes
 * the result into a UUID) would put a NUL byte inside an id that travels through a URL path, a
 * proxy and a log line; this program treats a stray NUL as a defect, and one got into this very
 * file's first draft. Exported because the out-of-band falsifier and the kit runner must be able to
 * address a stored vector WITHOUT going through the store. */
export function elasticVectorDocId(space: string, recordId: string): string {
  return `${encodeURIComponent(space)}|${encodeURIComponent(recordId)}`;
}

/** Elasticsearch-backed memory with shared admission/ranking and exact or ANN embedding retrieval. */
export class ElasticMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "elasticsearch";

  private readonly client: ElasticHttpClient;
  private readonly recordsIndex: string;
  private readonly vectorsIndex: string;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  private readonly vectorDimensions?: number;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: ElasticHttpClient, private readonly options: ElasticStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    const prefix = elasticIndexPrefix(ownField(options, "indexPrefix") ?? "omega_memory");
    this.recordsIndex = `${prefix}_records`;
    this.vectorsIndex = `${prefix}_vectors`;
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    if (options.vectorDimensions !== undefined) {
      this.vectorDimensions = options.vectorDimensions;
    }
    if (this.mode === "ann" && this.vectorDimensions === undefined) {
      throw new Error("ElasticMemoryStore in `ann` mode needs `vectorDimensions`: a dense_vector mapping fixes the dimension at index creation");
    }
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

  static async open(options: ElasticStoreOptions = {}): Promise<ElasticMemoryStore> {
    const client = ownField(options, "client") ?? createElasticFetchClient(ownField(options, "elastic") ?? {});
    const store = new ElasticMemoryStore(client, options);
    await store.ensureIndex(store.recordsIndex, {
      recordId: { type: "keyword" },
      document: { type: "text", index: false },
      seq: { type: "integer" }
    });
    await store.ensureIndex(store.vectorsIndex, {
      recordId: { type: "keyword" },
      embedderId: { type: "keyword" },
      exact: { type: "text", index: false },
      ...(store.mode === "ann"
        ? { vec: { type: "dense_vector", dims: store.vectorDimensions, index: true, similarity: "cosine" } }
        : {})
    });
    await store.learnSequence();
    return store;
  }

  private async ensureIndex(name: string, properties: Record<string, unknown>): Promise<void> {
    try {
      await this.client.request("PUT", `/${name}`, {
        mappings: { properties },
        settings: { number_of_shards: 1, number_of_replicas: 0 }
      });
    } catch (error) {
      // A racing second `open` loses the create; the index existing IS the success condition.
      if (!String(error).includes("resource_already_exists_exception")) {
        throw error;
      }
    }
  }

  /** One `_search` page, sorted by `recordId` and paged with `search_after` rather than `from`:
   * deep `from` paging is bounded by `index.max_result_window` (10,000 by default) and a store must
   * not stop reading its own records at an arbitrary depth. */
  private async page(index: string, source: readonly string[], filter: unknown, after: readonly unknown[] | undefined, size: number): Promise<Hit[]> {
    const body = {
      size,
      _source: source,
      sort: [{ recordId: "asc" }],
      ...(filter !== undefined ? { query: filter } : {}),
      ...(after !== undefined ? { search_after: after } : {})
    };
    const response = (await this.client.request("POST", `/${index}/_search`, body)) as { hits?: { hits?: Hit[] } };
    return response?.hits?.hits ?? [];
  }

  private async scan(index: string, source: readonly string[], filter?: unknown): Promise<Hit[]> {
    const hits: Hit[] = [];
    let after: readonly unknown[] | undefined;
    for (;;) {
      const page = await this.page(index, source, filter, after, READ_PAGE);
      hits.push(...page);
      const last = page[page.length - 1];
      if (page.length < READ_PAGE || last?.sort === undefined) {
        return hits;
      }
      after = last.sort;
    }
  }

  private async learnSequence(): Promise<void> {
    for (const hit of await this.scan(this.recordsIndex, ["recordId", "seq"])) {
      const id = hit._source?.recordId;
      const seq = hit._source?.seq;
      if (typeof id === "string" && typeof seq === "number") {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  /** `_bulk` takes newline-delimited JSON and REFUSES `application/json`; every line, the last one
   * included, must end in `\n`. `refresh=true` is what makes a write visible to the next read. */
  private async bulk(index: string, lines: readonly unknown[]): Promise<void> {
    if (lines.length === 0) {
      return;
    }
    const ndjson = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
    const response = (await this.client.request("POST", `/${index}/_bulk?refresh=true`, ndjson, "application/x-ndjson")) as {
      errors?: boolean;
      items?: readonly Record<string, { error?: unknown }>[];
    };
    if (response?.errors === true) {
      const first = (response.items ?? []).map((item) => Object.values(item)[0]?.error).find((error) => error !== undefined);
      throw new Error(`elasticsearch _bulk reported errors: ${JSON.stringify(first).slice(0, 300)}`);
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

  /** Persist a record EXACTLY as given — the record is the `document` field, one string `_source`
   * round-trips verbatim. A `_bulk` `index` action UPSERTS on `_id`. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.bulk(this.recordsIndex, [
      { index: { _id: record.id } },
      { recordId: record.id, document: JSON.stringify(record), seq }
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
    // Built before the request's catch: an id the URL parser would drop must not delete the index itself.
    const documentPath = `/${this.recordsIndex}/_doc/${pathSegment(id, "elastic: a memory record id")}`;
    let existed = this.seqById.has(id);
    try {
      const response = (await this.client.request("DELETE", `${documentPath}?refresh=true`)) as {
        result?: unknown;
      };
      existed = existed || response?.result === "deleted";
    } catch {
      /* absent document: deletion is idempotent */
    }
    // EVERY embedder space, not only the current one: a stale vector left behind would be served
    // without re-embedding if the id were re-put under that other embedder.
    try {
      await this.client.request("POST", `/${this.vectorsIndex}/_delete_by_query?refresh=true`, { query: { term: { recordId: id } } });
    } catch {
      /* nothing indexed for this id */
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Elasticsearch — the same body
   * as the other five drivers, which is the seam's whole claim. */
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
    for (const hit of await this.scan(this.recordsIndex, ["document", "seq"])) {
      const document = hit._source?.document;
      const seq = hit._source?.seq;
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
    // The scan is sorted by recordId for deterministic pagination; `seq` restores the insertion
    // order the scorer's tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  private space(): string {
    return this.embedder?.id ?? "unknown";
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist — explicit,
   * chunked, degraded-refusing. The `dense_vector` is written only in `ann` mode, where it carries
   * the HNSW index; `exact` is always the score input. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const known = new Set<string>();
    for (const hit of await this.scan(this.vectorsIndex, ["recordId"], { term: { embedderId: this.space() } })) {
      const id = hit._source?.recordId;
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
    const space = this.space();
    const lines: unknown[] = [];
    let count = 0;
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      lines.push(
        { index: { _id: elasticVectorDocId(space, record.id) } },
        {
          recordId: record.id,
          embedderId: space,
          // The score input: exact float64, as a string nothing can renumber.
          exact: JSON.stringify(result.vector),
          ...(this.mode === "ann" ? { vec: result.vector } : {})
        }
      );
      count += 1;
    }
    for (let start = 0; start < lines.length; start += WRITE_CHUNK * 2) {
      await this.bulk(this.vectorsIndex, lines.slice(start, start + WRITE_CHUNK * 2));
    }
    return count;
  }

  /** Serve the embedding leg from Elasticsearch. Declines (⇒ in-process fallback) without an
   * embedder, an admitted set, or a query vector. The admitted ids and the embedder space are both
   * pushed down as a `bool.filter` — verified live on 8.15.3, for the plain path and the `knn`
   * path alike. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const space = this.space();
    const hits: Hit[] = [];
    if (this.mode === "ann") {
      const response = (await this.client.request("POST", `/${this.vectorsIndex}/_search`, {
        size: this.annLimit,
        _source: ["recordId", "exact"],
        knn: {
          field: "vec",
          query_vector: queryEmbedding,
          k: this.annLimit,
          num_candidates: Math.max(this.annLimit * 2, 64),
          filter: { bool: { filter: [{ term: { embedderId: space } }, { terms: { recordId: [...request.recordIds] } }] } }
        }
      })) as { hits?: { hits?: Hit[] } };
      hits.push(...(response?.hits?.hits ?? []));
    } else {
      for (let start = 0; start < request.recordIds.length; start += WRITE_CHUNK) {
        const ids = request.recordIds.slice(start, start + WRITE_CHUNK);
        hits.push(
          ...(await this.page(
            this.vectorsIndex,
            ["recordId", "exact"],
            { bool: { filter: [{ term: { embedderId: space } }, { terms: { recordId: [...ids] } }] } },
            undefined,
            ids.length
          ))
        );
      }
    }
    const matches: { id: string; vector: number[] }[] = [];
    for (const hit of hits) {
      const id = hit._source?.recordId;
      const exact = hit._source?.exact;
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
import { pathSegment } from "./path-segment.js";
import { sameHostFetch } from "../same-host-fetch.js";
