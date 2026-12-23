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
 * DATABRICKS VECTOR SEARCH — records and vectors in two DIRECT ACCESS indexes on one Vector Search
 * endpoint. SaaS only: there is no daemon to `docker run`, so the kit verdict is `KIT-PASS(FAKE)`,
 * proven against `memory-databricks-vector-search-fake.ts` and NEVER conflated with a daemon-proven
 * PASS. The live smoke skips visibly without a workspace token.
 *
 * Wire contract transcribed from Databricks' published OpenAPI reference:
 * https://docs.databricks.com/api/workspace/vectorsearchindexes (index CRUD, upsert-data,
 * delete-data, query, scan) and https://docs.databricks.com/api/workspace/vectorsearchendpoints
 *
 * ## Three wire facts that decide this driver's shape
 *
 *  - **`inputs_json` is a JSON *string*, not an array.** Rows are serialized, then that string is
 *    the value of one field. A driver that sends an array is sending the wrong type.
 *  - **`delete-data` is a `DELETE` with REPEATED QUERY PARAMETERS**, not a POST with a body:
 *    `DELETE .../delete-data?primary_keys=a&primary_keys=b`. (The repeated-parameter serialization
 *    is the OpenAPI default for an unannotated array; the reference does not state it in prose, so
 *    it is flagged rather than asserted, and the keys are chunked to keep the URL short.)
 *  - **`scan` returns protobuf-style `Value` unions**, not bare JSON:
 *    `{"key":"id","value":{"string_value":"…"}}`, with `number_value`, `bool_value`,
 *    `list_value` and a recursive `struct_value`. A vector column round-trips as a `list_value` of
 *    `number_value`s. {@link decodeDatabricksValue} is the whole of that decoding.
 *
 * ## Columns are located by NAME, never by position
 *
 * A `query` response is a `manifest` of column descriptors plus a `result.data_array` of positional
 * rows. Databricks' own example unpacks a `score` that was never requested, appended after the
 * requested columns — and the reference does not say whether the manifest lists it. Reading by
 * manifest name rather than by index makes that ambiguity unable to corrupt a record: an extra
 * trailing column is simply a column this driver does not ask about.
 *
 * ## There is no fetch-by-primary-key, so `exact` mode SCANS
 *
 * The data plane exposes `scan` (paged, ordered by primary key) and `query` (vector/text ranked),
 * and nothing that fetches a known key set. `filters_json` documents equality (`{"id": 5}`) and
 * range forms; a SET-membership form was not confirmable, so this driver emits none rather than an
 * unverified filter, and `exact` mode pages the vectors index and filters in-driver. That is a real
 * cost, stated: it is the same order as the record scan `search` already performs.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - Every write goes through the documented **10 MB bulk-upsert request limit**; rows are chunked.
 *    The 100 KB row cap is documented for DELTA SYNC indexes only and is NOT assumed here.
 *  - Insertion order is a `seq` column assigned by THIS process and re-learned at `open`.
 *  - This driver never creates an index: a create carries an endpoint, a schema and an embedding
 *    spec, which is provisioning, not storage.
 */

/** The injectable transport. Injectable so a deployment brings its own OAuth/PAT refresh or proxy,
 * so unit tests can record every request, and so the conformance kit can run against the fake. */
export interface DatabricksVectorSearchTransport {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for `createDatabricksVectorSearchFetchClient`, the default HTTP transport of the Databricks store. */
export interface DatabricksVectorSearchFetchClientOptions {
  /** The workspace URL, e.g. `https://dbc-abcd1234-5678.cloud.databricks.com`. */
  readonly workspaceUrl: string;
  /** A personal access token, or an OAuth or service-principal token, sent as `Authorization: Bearer`. */
  readonly token: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: plain `fetch`, no SDK. */
export function createDatabricksVectorSearchFetchClient(options: DatabricksVectorSearchFetchClientOptions): DatabricksVectorSearchTransport {
  const base = options.workspaceUrl.replace(/\/$/, "");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${options.token}` },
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
        throw new Error(`databricks ${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      return parsed;
    }
  };
}

/** Transport, existing three-part index names, and embedding retrieval controls; exact retrieval is the default. */
export interface DatabricksVectorSearchStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Supply either this or `databricks`; with neither, `open` throws. */
  readonly client?: DatabricksVectorSearchTransport;
  /** Options for the default fetch client. Ignored when `client` is supplied. */
  readonly databricks?: DatabricksVectorSearchFetchClientOptions;
  /**
   * Full three-part name (`catalog.schema.index`) of the existing Direct Vector Access index that holds the
   * records, for example `main.omega.memory_records`. `open` throws on any other shape.
   */
  readonly recordsIndex: string;
  /**
   * Full three-part name (`catalog.schema.index`) of the existing Direct Vector Access index that holds the
   * embeddings, for example `main.omega.memory_vectors`. `open` throws on any other shape.
   */
  readonly vectorsIndex: string;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks the vectors index for the
   * `annLimit` nearest candidates instead; records outside them get no embedding score, so rankings can differ
   * from `exact`. `ann` runs only when the query embedding has the index's dimension, and falls back to an
   * exact scan otherwise.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact" | "ann";
  /**
   * How many candidates the index returns in `ann` mode. Ignored in `exact` mode.
   *
   * @default 64
   */
  readonly annLimit?: number;
}

/** Rows per upsert. The documented bulk cap is a 10 MB request; 100 keeps every request small. */
const WRITE_CHUNK = 100;
/** Primary keys per delete-data call — bounded to keep the query string well under URL limits. */
const DELETE_CHUNK = 50;
/** Rows per `scan` page. */
const SCAN_PAGE = 500;

/** The column names this driver writes. Direct-access indexes are user-provisioned, so these are
 * part of the contract a deployment has to satisfy and are exported to be quotable. */
export const DATABRICKS_RECORD_COLUMNS = ["id", "seq", "scope", "record"] as const;
/** Column names required by the vectors Direct Vector Access index: identity, record, embedder, and exact vector payload. */
export const DATABRICKS_VECTOR_COLUMNS = ["id", "record_id", "embedder_id", "exact"] as const;

/** The vectors-index primary key for one record in one embedder space. */
export function databricksVectorId(embedderId: string, recordId: string): string {
  return `${createHash("sha256").update(embedderId).digest("hex").slice(0, 16)}:${recordId}`;
}

/**
 * Decode one protobuf-style `Value` from a `scan` response. The union members are `string_value`,
 * `number_value`, `bool_value`, `list_value` (`{values: [...]}`) and a recursive `struct_value`
 * (`{fields: [{key, value}]}`). A bare JSON value is passed through, so a service that ever
 * simplifies the shape does not break the driver.
 */
export function decodeDatabricksValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const union = value as Record<string, unknown>;
  if ("string_value" in union) return union.string_value;
  if ("number_value" in union) return union.number_value;
  if ("bool_value" in union) return union.bool_value;
  if ("null_value" in union) return null;
  if ("list_value" in union) {
    const values = (union.list_value as { values?: unknown[] } | undefined)?.values ?? [];
    return values.map((entry) => decodeDatabricksValue(entry));
  }
  if ("struct_value" in union) {
    return decodeDatabricksFields((union.struct_value as { fields?: unknown[] } | undefined)?.fields);
  }
  return value;
}

/** Decode a `fields: [{key, value}]` list into a plain object. */
export function decodeDatabricksFields(fields: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of (fields as { key?: unknown; value?: unknown }[] | undefined) ?? []) {
    if (typeof field.key === "string") {
      setOwn(out, field.key, decodeDatabricksValue(field.value)); // no inherited setter swallows a field
    }
  }
  return out;
}

/** Databricks Direct Vector Access-backed memory with shared ranking and exact or ANN embedding candidates. */
export class DatabricksVectorSearchMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "databricks-vector-search";

  private readonly client: DatabricksVectorSearchTransport;
  private readonly recordsIndex: string;
  private readonly vectorsIndex: string;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  private recordsVectorColumn = "";
  private recordsDimension = 0;
  private vectorsVectorColumn = "";
  private vectorsDimension = 0;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: DatabricksVectorSearchTransport, private readonly options: DatabricksVectorSearchStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.recordsIndex = options.recordsIndex;
    this.vectorsIndex = options.vectorsIndex;
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    // The same four resolvers, in the same order, as `InMemoryMemoryStore` and every sibling.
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

  /** Open against EXISTING direct-access indexes: `GET index` on both is the reachability check and
   * the source of each index's embedding column and width. */
  static async open(options: DatabricksVectorSearchStoreOptions): Promise<DatabricksVectorSearchMemoryStore> {
    const client =
      ownField(options, "client") ?? (ownField(options, "databricks") !== undefined ? createDatabricksVectorSearchFetchClient(ownField(options, "databricks")!) : undefined);
    if (client === undefined) {
      throw new Error("databricks: supply either `client` (a transport) or `databricks` ({ workspaceUrl, token }) — there is no localhost Databricks");
    }
    for (const [label, name] of [
      ["recordsIndex", options.recordsIndex],
      ["vectorsIndex", options.vectorsIndex]
    ] as const) {
      if (name === undefined || !/^[^.]+\.[^.]+\.[^.]+$/.test(name)) {
        throw new Error(`databricks: ${label} must be a full three-part index name (catalog.schema.index), received ${JSON.stringify(name)}`);
      }
    }
    const store = new DatabricksVectorSearchMemoryStore(client, options);
    const records = await store.describeIndex(store.recordsIndex);
    const vectors = await store.describeIndex(store.vectorsIndex);
    store.recordsVectorColumn = records.column;
    store.recordsDimension = records.dimension;
    store.vectorsVectorColumn = vectors.column;
    store.vectorsDimension = vectors.dimension;
    await store.learnSequence();
    return store;
  }

  private async describeIndex(indexName: string): Promise<{ column: string; dimension: number }> {
    const response = (await this.client.request("GET", `/api/2.0/vector-search/indexes/${encodeURIComponent(indexName)}`)) as {
      index_type?: unknown;
      direct_access_index_spec?: { embedding_vector_columns?: { name?: unknown; embedding_dimension?: unknown }[] };
    };
    if (response?.index_type !== undefined && response.index_type !== "DIRECT_ACCESS") {
      throw new Error(
        `databricks: index ${indexName} is ${String(response.index_type)}; this driver writes rows directly and needs a DIRECT_ACCESS index (a DELTA_SYNC index is fed by its source table)`
      );
    }
    const column = response?.direct_access_index_spec?.embedding_vector_columns?.[0];
    if (column === undefined || typeof column.name !== "string" || typeof column.embedding_dimension !== "number") {
      throw new Error(`databricks: index ${indexName} declares no embedding_vector_columns — it must exist and declare one before this store opens`);
    }
    return { column: column.name, dimension: column.embedding_dimension };
  }

  /** The constant vector every RECORD row carries: a direct-access index declares an embedding
   * column, so every row must supply one. Unit-first rather than zeros. */
  private placeholder(dimension: number): number[] {
    const values = new Array<number>(dimension).fill(0);
    values[0] = 1;
    return values;
  }

  private async learnSequence(): Promise<void> {
    for (const row of await this.scanAll(this.recordsIndex)) {
      const id = typeof row.id === "string" ? row.id : undefined;
      const seq = typeof row.seq === "number" ? row.seq : undefined;
      if (id !== undefined && seq !== undefined) {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  /** Every row in an index, via `scan`'s exclusive `last_primary_key` pagination, with the
   * protobuf-style `Value` unions decoded. */
  private async scanAll(indexName: string): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    let last: string | undefined;
    for (;;) {
      const response = (await this.client.request("POST", `/api/2.0/vector-search/indexes/${encodeURIComponent(indexName)}/scan`, {
        num_results: SCAN_PAGE,
        ...(last !== undefined ? { last_primary_key: last } : {})
      })) as { data?: { fields?: unknown }[]; last_primary_key?: unknown };
      const page = (response?.data ?? []).map((entry) => decodeDatabricksFields(entry.fields));
      out.push(...page);
      const next = response?.last_primary_key;
      if (page.length < SCAN_PAGE || typeof next !== "string" || next.length === 0) {
        return out;
      }
      last = next;
    }
  }

  private async upsert(indexName: string, rows: readonly Record<string, unknown>[]): Promise<void> {
    for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
      await this.client.request("POST", `/api/2.0/vector-search/indexes/${encodeURIComponent(indexName)}/upsert-data`, {
        // A JSON STRING, not an array — the field's documented type.
        inputs_json: JSON.stringify(rows.slice(start, start + WRITE_CHUNK))
      });
    }
  }

  private async deleteData(indexName: string, keys: readonly string[]): Promise<void> {
    for (let start = 0; start < keys.length; start += DELETE_CHUNK) {
      const params = new URLSearchParams();
      for (const key of keys.slice(start, start + DELETE_CHUNK)) {
        params.append("primary_keys", key);
      }
      // A DELETE with repeated query parameters — not a POST with a body.
      await this.client.request("DELETE", `/api/2.0/vector-search/indexes/${encodeURIComponent(indexName)}/delete-data?${params.toString()}`);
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

  /** Persist a record EXACTLY as given, as a JSON string in a `string` column. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.upsert(this.recordsIndex, [
      {
        id: record.id,
        seq,
        scope: record.scope,
        record: JSON.stringify(record),
        [this.recordsVectorColumn]: this.placeholder(this.recordsDimension)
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
    const existed = this.seqById.has(id) || (await this.loadAll()).some((record) => record.id === id);
    await this.deleteData(this.recordsIndex, [id]);
    if (this.embedder !== undefined) {
      await this.deleteData(this.vectorsIndex, [databricksVectorId(this.embedder.id ?? "unknown", id)]);
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in a Databricks index. */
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
    for (const row of await this.scanAll(this.recordsIndex)) {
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
    // `scan` walks in PRIMARY-KEY order, which is not insertion order; `seq` restores it.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record that has no stored vector IN THIS EMBEDDER'S SPACE, and persist. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const space = this.embedder.id ?? "unknown";
    const prefix = `${createHash("sha256").update(space).digest("hex").slice(0, 16)}:`;
    const records = await this.loadAll();
    const known = new Set(
      (await this.scanAll(this.vectorsIndex))
        .map((row) => (typeof row.id === "string" ? row.id : ""))
        .filter((id) => id.startsWith(prefix))
        .map((id) => id.slice(prefix.length))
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
        id: databricksVectorId(space, record.id),
        record_id: record.id,
        embedder_id: space,
        // The exact float64 vector as a STRING, so nothing in the column pipeline can renumber it.
        exact: JSON.stringify(result.vector),
        [this.vectorsVectorColumn]:
          result.vector.length === this.vectorsDimension ? result.vector : this.placeholder(this.vectorsDimension)
      });
    }
    await this.upsert(this.vectorsIndex, rows);
    return rows.length;
  }

  /** Serve the embedding leg. `exact` pages the vectors index (there is no fetch-by-key on this
   * data plane — see the module header); `ann` asks the index to rank and then reads the SAME exact
   * strings, so only the candidate set differs. Both re-check space and admitted set here. */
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
    let rows: Record<string, unknown>[];
    if (this.mode === "ann" && queryEmbedding.length === this.vectorsDimension) {
      const response = (await this.client.request("POST", `/api/2.0/vector-search/indexes/${encodeURIComponent(this.vectorsIndex)}/query`, {
        columns: [...DATABRICKS_VECTOR_COLUMNS],
        query_vector: queryEmbedding,
        num_results: this.annLimit,
        query_type: "ANN"
      })) as { manifest?: { columns?: { name?: unknown }[] }; result?: { data_array?: unknown[][] } };
      // Columns are located by NAME. Databricks' own example shows a `score` appended beyond the
      // requested columns; reading by position would shift every field by one when it appears.
      const names = (response?.manifest?.columns ?? []).map((column) => (typeof column.name === "string" ? column.name : ""));
      rows = (response?.result?.data_array ?? []).map((cells) => {
        const row: Record<string, unknown> = {};
        for (let i = 0; i < names.length; i += 1) {
          if (names[i] !== "") {
            row[names[i]!] = cells[i];
          }
        }
        return row;
      });
    } else {
      rows = await this.scanAll(this.vectorsIndex);
    }
    const admitted = new Set(request.recordIds);
    const matches: { id: string; vector: number[] }[] = [];
    for (const row of rows) {
      if (typeof row.record_id !== "string" || typeof row.exact !== "string" || row.embedder_id !== space || !admitted.has(row.record_id)) {
        continue;
      }
      let vector: unknown;
      try {
        vector = JSON.parse(row.exact);
      } catch {
        continue;
      }
      if (Array.isArray(vector) && vector.every((v) => typeof v === "number")) {
        matches.push({ id: row.record_id, vector });
      }
    }
    // `scan` and `query` return their own orders; the seam's contract is a set, but a stable order
    // keeps the transcript comparable across arms.
    matches.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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
import { ownField, setOwn } from "../internal/own-fields.js";
import { sameHostFetch } from "../same-host-fetch.js";
