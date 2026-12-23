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
 * THE FIRST SaaS-ONLY MEMORY BACKEND: records and vectors in Azure AI Search — on mem0's list
 * (`mem0/vector_stores/azure_ai_search.py`), and the first backend in this program with NO daemon a
 * measurement host can run. That changes what a row can honestly claim, so it is said here rather
 * than discovered: the conformance kit runs against an injectable FAIL-CLOSED fake of the REST
 * surface this driver uses (`memory-azure-ai-search-fake.ts`), which proves the DRIVER's logic —
 * request shapes, the OData filter grammar, tenancy through the seam — and the row is labelled
 * **KIT-PASS(FAKE)**, never conflated with a daemon-proven PASS. The live smoke
 * (`memory-azure-ai-search.live.test.ts`) runs the same driver against a real service when
 * `OMEGA_TEST_AZURE_SEARCH_ENDPOINT`/`OMEGA_TEST_AZURE_SEARCH_API_KEY` are set, and SKIPS visibly
 * when they are not.
 *
 * Same law, same bar, same rule as the other drivers: **store strings, not structures.** The record
 * rides as the exact `JSON.stringify(record)` bytes in a non-searchable `Edm.String` field, and the
 * exact float64 vector rides the same way. Azure's native vector field is `Collection(Edm.Single)`
 * — float32 — so a native vector field could not round-trip float64 and is deliberately not used:
 * `exact` is the only retrieval mode, and there is no `ann` option to misconfigure.
 *
 * ## The OData filter risk, answered by construction
 *
 * Azure filters are OData expressions (`$filter`), where a string literal travels inside single
 * quotes and escaping is the caller's problem. This driver never puts a RAW id anywhere near that
 * grammar: every value that reaches a filter is an {@link azureSearchKeyToken} — a fixed letter
 * followed by URL-safe base64 (the encoding the service's own naming rules recommend for document
 * keys), so the emitted charset is `[A-Za-z0-9_=-]` and contains no quote, comma, space or paren.
 * The only filter shapes ever emitted are `field eq 'token'`, `field gt 'token'`,
 * `search.in(field, 'token,token', ',')` and their `and`-conjunctions; `search.in` counts as ONE
 * clause against the service's filter-complexity limit, which is the documented pattern for long id
 * lists. The fake REFUSES anything outside this grammar, so a driver drift into unescaped literals
 * goes red in the kit rather than surviving until a hostile id reaches production.
 *
 * ## Index shape (one injectable prefix, default `omega-memory`)
 *
 *  - `{prefix}-records` — `id` (key, the record id as a token; sortable, so pagination below is
 *    deterministic), `document` (`Edm.String`) = the record verbatim, `seq` (`Edm.Int32`).
 *  - `{prefix}-vectors` — `id` (key) = {@link azureSearchVectorDocKey} (embedder space, record),
 *    `recordId` + `space` (filterable tokens; `space` is the stale-vector guard), `exact`
 *    (`Edm.String`) = the float64 vector as a JSON string.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - **No `refresh=true` exists here.** Elasticsearch let the driver force read-your-writes; Azure
 *    AI Search is near-real-time with NO refresh control, so on the REAL service a write may be
 *    invisible to the next search for a short, unbounded interval. The fake is strictly consistent
 *    — that delta is exactly what the (FAKE) label prices, and the live smoke POLLS for visibility
 *    instead of asserting it.
 *  - Deep paging: `skip` is capped at 100,000 by the service, whose own reference recommends
 *    "orderby on a totally-ordered key and filter with a range query instead" — which is what
 *    {@link AzureAISearchMemoryStore.scan} does (`orderby id asc` + `id gt 'last'`). Correctness
 *    needs only that the service's `orderby` and `gt` agree on ONE total order for the token
 *    charset, not any particular collation, because both sides of the keyset are served by the same
 *    service.
 *  - `search` loads every record, exactly as the other drivers do and for the same measured reason:
 *    a scope-filtered load deletes the intermediate nodes multi-hop traversal routes through.
 *  - Insertion order is a `seq` this process assigns and re-learns at `open` (single-writer), the
 *    same stance as Qdrant/Chroma/Redis/Weaviate/Elasticsearch.
 *  - Batch writes return 200 all-success or 207 with per-item failures; `fetch` treats 207 as `ok`,
 *    so the per-item `status` check in {@link AzureAISearchMemoryStore.batch} is the real guard.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason
 *    `memory-pgvector.ts` states.
 */

/** Paths are absolute from the service root and carry NO `api-version` — the transport appends it.
 * Injectable for auth, proxies, and the fail-closed fake the kit runs against. */
export interface AzureSearchHttpClient {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for the default HTTP transport of the Azure AI Search store. */
export interface AzureSearchFetchClientOptions {
  /** The service endpoint, `https://<service>.search.windows.net`. Required: there is no default. */
  readonly endpoint: string;
  /**
   * The service key, sent as the `api-key` header. Creating indexes and writing need an admin key; a query key
   * can only search.
   */
  readonly apiKey: string;
  /**
   * The REST API version sent with every request. Every feature the store uses is also served unchanged by
   * later stable versions, so you can pin your own.
   *
   * @default "2024-07-01"
   */
  readonly apiVersion?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/**
 * Creates a JSON fetch transport sending the API key and API version on each request.
 * HTTP errors include up to 300 response characters without redaction; empty or non-JSON success bodies yield undefined.
 */
export function createAzureSearchFetchClient(options: AzureSearchFetchClientOptions): AzureSearchHttpClient {
  const base = options.endpoint.replace(/\/$/, "");
  const version = options.apiVersion ?? "2024-07-01";
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      const url = `${base}${path}${path.includes("?") ? "&" : "?"}api-version=${encodeURIComponent(version)}`;
      const response = await doFetch(url, {
        method,
        headers: { "content-type": "application/json", "api-key": options.apiKey },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`azure-ai-search ${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      try {
        return text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        return undefined;
      }
    }
  };
}

/** Embedding and retrieval settings plus an Azure transport or fetch configuration and index prefix. */
export interface AzureAISearchStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Supply either this or `azure`; with neither, `open` throws. */
  readonly client?: AzureSearchHttpClient;
  /** Options for the default fetch client. Ignored when {@link client} is supplied. */
  readonly azure?: AzureSearchFetchClientOptions;
  /**
   * Index-name prefix: the store uses the indexes `<prefix>-records` and `<prefix>-vectors`. It is lowercased,
   * because index names are lowercase only, and must then be at most 120 characters of `[a-z0-9_-]`, start with
   * a letter or digit, and have no repeated or trailing `-` or `_`; otherwise `open` throws.
   *
   * @default "omega-memory"
   */
  readonly indexPrefix?: string;
}

const WRITE_CHUNK = 200;
const READ_PAGE = 200;

/** Normalize an index-name prefix the way the service demands, and refuse what it would refuse.
 * The documented rule for index names: 2–128 chars, lowercase letters/digits/dashes/underscores,
 * first character a letter or digit, NO consecutive dashes or underscores. Lowercasing here keeps
 * the name this driver holds equal to the name the service holds (the Weaviate/Elastic lesson);
 * everything else is validated so the failure names itself instead of surfacing as a remote 400.
 * The bound is 120 so `{prefix}-records`/`{prefix}-vectors` stay inside 128. */
export function azureSearchIndexPrefix(prefix: string): string {
  const lowered = prefix.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(lowered) || /[-_][-_]/.test(lowered) || /[-_]$/.test(lowered) || lowered.length > 120) {
    throw new Error(
      `azure-ai-search index prefix ${JSON.stringify(prefix)} must be ≤120 chars of [a-z0-9_-] once lowercased, start with a letter or digit, and contain no consecutive or trailing separators — the service would reject the index name`
    );
  }
  return lowered;
}

/** An arbitrary string as a legal Azure document key AND a legal quote-free OData literal: `k` +
 * URL-safe base64. The service's naming rules allow exactly `[A-Za-z0-9_=-]` in a document key with
 * the caveat that the FIRST character may not be an underscore — which raw base64url can produce —
 * so the fixed leading `k` buys legality and costs nothing. The same rules explicitly recommend
 * URL-safe base64 for keys carrying other symbols. Exported because the out-of-band falsifier and
 * the kit runner must be able to address a stored document WITHOUT going through the store. */
export function azureSearchKeyToken(raw: string): string {
  return `k${Buffer.from(raw, "utf8").toString("base64url")}`;
}

/** Decodes the base64url suffix of a k-prefixed key as UTF-8; rejects a missing prefix, not malformed base64url. */
export function azureSearchDecodeKeyToken(token: string): string {
  if (!token.startsWith("k")) {
    throw new Error(`azure-ai-search key token ${JSON.stringify(token)} does not start with "k"`);
  }
  return Buffer.from(token.slice(1), "base64url").toString("utf8");
}

/** The key of a vector document: one document per (embedder space, record). The separator is a
 * literal `=`, which unpadded base64url can never contain, so the pairing is INJECTIVE — the
 * Elasticsearch driver's percent-encoding argument, re-based onto the charset Azure keys allow
 * (`%` is not in it; `=` is). */
export function azureSearchVectorDocKey(space: string, recordId: string): string {
  return `${azureSearchKeyToken(space)}=${azureSearchKeyToken(recordId)}`;
}

interface SearchHit {
  readonly [field: string]: unknown;
}
interface SearchResponse {
  readonly value?: readonly SearchHit[];
  readonly "@odata.nextLink"?: unknown;
}
interface IndexingResponse {
  readonly value?: readonly { readonly key?: unknown; readonly status?: unknown; readonly errorMessage?: unknown; readonly statusCode?: unknown }[];
}

/** Azure AI Search-backed records and vectors, using shared memory admission and ranking over loaded records. */
export class AzureAISearchMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "azure-ai-search";

  private readonly client: AzureSearchHttpClient;
  private readonly recordsIndex: string;
  private readonly vectorsIndex: string;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: AzureSearchHttpClient, private readonly options: AzureAISearchStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    const prefix = azureSearchIndexPrefix(ownField(options, "indexPrefix") ?? "omega-memory");
    this.recordsIndex = `${prefix}-records`;
    this.vectorsIndex = `${prefix}-vectors`;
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

  static async open(options: AzureAISearchStoreOptions = {}): Promise<AzureAISearchMemoryStore> {
    const client = ownField(options, "client") ?? (ownField(options, "azure") !== undefined ? createAzureSearchFetchClient(ownField(options, "azure")!) : undefined);
    if (client === undefined) {
      throw new Error(
        "AzureAISearchMemoryStore needs a transport: pass `client` (an AzureSearchHttpClient, e.g. the conformance fake) or `azure` ({ endpoint, apiKey }) — a SaaS backend has no localhost default"
      );
    }
    const store = new AzureAISearchMemoryStore(client, options);
    await store.ensureIndex(store.recordsIndex, [
      { name: "id", type: "Edm.String", key: true, searchable: false, filterable: true, sortable: true, facetable: false, retrievable: true },
      { name: "document", type: "Edm.String", searchable: false, filterable: false, sortable: false, facetable: false, retrievable: true },
      { name: "seq", type: "Edm.Int32", searchable: false, filterable: false, sortable: false, facetable: false, retrievable: true }
    ]);
    await store.ensureIndex(store.vectorsIndex, [
      { name: "id", type: "Edm.String", key: true, searchable: false, filterable: true, sortable: true, facetable: false, retrievable: true },
      { name: "recordId", type: "Edm.String", searchable: false, filterable: true, sortable: false, facetable: false, retrievable: true },
      { name: "space", type: "Edm.String", searchable: false, filterable: true, sortable: false, facetable: false, retrievable: true },
      { name: "exact", type: "Edm.String", searchable: false, filterable: false, sortable: false, facetable: false, retrievable: true }
    ]);
    await store.learnSequence();
    return store;
  }

  /** `PUT /indexes('{name}')` creates or updates and is idempotent for an unchanged schema, so a
   * racing second `open` is harmless — no existence probe, no create/exists race. */
  private async ensureIndex(name: string, fields: readonly Record<string, unknown>[]): Promise<void> {
    await this.client.request("PUT", `/indexes('${name}')`, { name, fields });
  }

  /** One search page: match-all plus this driver's quote-free filter grammar, sorted by the key so
   * keyset pagination is deterministic. `skip` is never sent (see the module header). */
  private async page(index: string, select: readonly string[], filter: string | undefined, top: number): Promise<SearchResponse> {
    const body = {
      search: "*",
      orderby: "id asc",
      select: select.join(","),
      top,
      ...(filter !== undefined ? { filter } : {})
    };
    return ((await this.client.request("POST", `/indexes('${index}')/docs/search.post.search`, body)) ?? {}) as SearchResponse;
  }

  /** Read a whole result set with `orderby id asc` + `id gt 'last'` — the service's own documented
   * remedy for the 100k `skip` cap. The loop advances whenever a page yields rows, and stops when a
   * page comes back short WITHOUT a server-side continuation marker, so server-side truncation
   * below `top` (the `@odata.nextLink` case) cannot end a scan early. */
  private async scan(index: string, select: readonly string[], filter?: string): Promise<SearchHit[]> {
    const wanted = select.includes("id") ? select : ["id", ...select];
    const rows: SearchHit[] = [];
    let after: string | undefined;
    for (;;) {
      const pageFilter = [filter, after !== undefined ? `id gt '${after}'` : undefined]
        .filter((clause): clause is string => clause !== undefined)
        .join(" and ");
      const response = await this.page(index, wanted, pageFilter.length > 0 ? pageFilter : undefined, READ_PAGE);
      const value = response.value ?? [];
      rows.push(...value);
      const last = value[value.length - 1]?.id;
      if (value.length === 0 || typeof last !== "string") {
        return rows;
      }
      if (value.length < READ_PAGE && response["@odata.nextLink"] === undefined) {
        return rows;
      }
      after = last;
    }
  }

  /** `POST /indexes('{name}')/docs/search.index` in chunks. 200 means all items landed; 207 means
   * SOME failed and `fetch` still reports ok — the per-item `status` is the real signal, so a false
   * one is surfaced as the error it is instead of a silent partial write. */
  private async batch(index: string, actions: readonly Record<string, unknown>[]): Promise<void> {
    for (let start = 0; start < actions.length; start += WRITE_CHUNK) {
      const chunk = actions.slice(start, start + WRITE_CHUNK);
      const response = (await this.client.request("POST", `/indexes('${index}')/docs/search.index`, { value: chunk })) as IndexingResponse;
      const failed = (response?.value ?? []).find((item) => ownField(item, "status") !== true);
      if (failed !== undefined) {
        throw new Error(
          `azure-ai-search indexing failed for key ${JSON.stringify(failed.key)} (${String(failed.statusCode)}): ${String(failed.errorMessage)}`
        );
      }
    }
  }

  private async learnSequence(): Promise<void> {
    for (const hit of await this.scan(this.recordsIndex, ["id", "seq"])) {
      const token = hit.id;
      const seq = hit.seq;
      if (typeof token === "string" && typeof seq === "number") {
        this.seqById.set(azureSearchDecodeKeyToken(token), seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" } {
    return {
      retrievalMode: "exact",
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

  /** Persist a record EXACTLY as given — the record is the `document` field, one string the service
   * round-trips verbatim. `mergeOrUpload` UPSERTS on the key. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.batch(this.recordsIndex, [
      { "@search.action": "mergeOrUpload", id: azureSearchKeyToken(record.id), document: JSON.stringify(record), seq }
    ]);
    return record;
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    // memoryCallerList reads the options once and, in a multi-tenant store, refuses a call with no identity before loadAll().
    return memoryCallerList(options, async () => (await this.loadAll()).filter((record) => scope === undefined || record.scope === scope), this.tenancy, scope);
  }

  /** Delete the record and its vectors in EVERY embedder space, not only the current one: a stale
   * vector left behind would be served without re-embedding if the id were re-put under that other
   * embedder. `delete` actions on absent keys report success (statusCode 200), so existence comes
   * from this process's own sequence map — the single-writer stance the module header states. */
  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    if (!(await memoryCallerMayDeleteId(id, opts, () => this.loadAll(), this.tenancy))) {
      return false;
    }
    const existed = this.seqById.has(id);
    await this.batch(this.recordsIndex, [{ "@search.action": "delete", id: azureSearchKeyToken(id) }]);
    const vectorKeys: string[] = [];
    for (const hit of await this.scan(this.vectorsIndex, ["id"], `recordId eq '${azureSearchKeyToken(id)}'`)) {
      if (typeof hit.id === "string") {
        vectorKeys.push(hit.id);
      }
    }
    await this.batch(
      this.vectorsIndex,
      vectorKeys.map((key) => ({ "@search.action": "delete", id: key }))
    );
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Azure AI Search — the same
   * body as the other drivers, which is the seam's whole claim. */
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
    for (const hit of await this.scan(this.recordsIndex, ["id", "document", "seq"])) {
      const document = hit.document;
      const seq = hit.seq;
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
    // The scan is sorted by the key token for deterministic pagination; `seq` restores the
    // insertion order the scorer's tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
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
    const spaceToken = azureSearchKeyToken(this.space());
    const records = await this.loadAll();
    const known = new Set<string>();
    for (const hit of await this.scan(this.vectorsIndex, ["id", "recordId"], `space eq '${spaceToken}'`)) {
      if (typeof hit.recordId === "string") {
        known.add(azureSearchDecodeKeyToken(hit.recordId));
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
    const actions: Record<string, unknown>[] = [];
    let count = 0;
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      actions.push({
        "@search.action": "mergeOrUpload",
        id: azureSearchVectorDocKey(this.space(), record.id),
        recordId: azureSearchKeyToken(record.id),
        space: spaceToken,
        // The score input: exact float64, as a string nothing can renumber.
        exact: JSON.stringify(result.vector)
      });
      count += 1;
    }
    await this.batch(this.vectorsIndex, actions);
    return count;
  }

  /** Serve the embedding leg from Azure AI Search. Declines (⇒ in-process fallback) without an
   * embedder, an admitted set, or a query vector. The admitted ids and the embedder space are both
   * pushed down as the quote-free grammar the module header states; `search.in` is one clause
   * regardless of list length, chunked anyway to bound the literal. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const spaceToken = azureSearchKeyToken(this.space());
    const matches: { id: string; vector: number[] }[] = [];
    for (let start = 0; start < request.recordIds.length; start += WRITE_CHUNK) {
      const tokens = request.recordIds.slice(start, start + WRITE_CHUNK).map((id) => azureSearchKeyToken(id));
      const filter = `space eq '${spaceToken}' and search.in(recordId, '${tokens.join(",")}', ',')`;
      for (const hit of await this.scan(this.vectorsIndex, ["id", "recordId", "exact"], filter)) {
        const token = hit.recordId;
        const exact = hit.exact;
        if (typeof token !== "string" || typeof exact !== "string") {
          continue;
        }
        let vector: unknown;
        try {
          vector = JSON.parse(exact);
        } catch {
          continue;
        }
        if (Array.isArray(vector) && vector.every((component) => typeof component === "number")) {
          matches.push({ id: azureSearchDecodeKeyToken(token), vector });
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
    await this.client.close?.();
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
import { sameHostFetch } from "../same-host-fetch.js";
