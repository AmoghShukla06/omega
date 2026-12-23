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
 * BAIDU VECTORDB (MOCHOW) — records and vectors in two tables of one Mochow database. SaaS only
 * (a managed BCE instance; the sibling drivers' "kit against a `docker run` daemon" evidence class
 * does not exist), so the kit verdict is `KIT-PASS(FAKE)`, proven against
 * `memory-mochow-fake.ts` and NEVER conflated with a daemon-proven PASS. The live smoke skips
 * visibly without credentials.
 *
 * Wire contract transcribed from the published data-plane documentation:
 * https://cloud.baidu.com/doc/VDB/s/als74z3nv (endpoint, auth, envelope),
 * https://cloud.baidu.com/doc/VDB/s/flrsob0zr (table),
 * https://cloud.baidu.com/doc/VDB/s/8lrsob128 (row),
 * https://cloud.baidu.com/doc/VDB/s/jlrsoaz81 (field types and caps)
 *
 * ## Two planes, two auth schemes — this driver uses the DATA plane
 *
 * Baidu VDB has a control plane (`vdb.<region>.baidubce.com`, instance lifecycle) authenticated
 * with full BCE request signing (`Authorization: bce-auth-v1/...`), and a DATA plane (the Mochow
 * API this driver speaks) authenticated with a far simpler bearer form:
 * `Authorization: Bearer account={account}&api_key={apiKey}`. No request signing is involved here.
 * Confusing the two is the obvious way to get this wrong, so it is named.
 *
 * ## FOUR row shapes on one API, and why that is a hazard worth encoding
 *
 * The documented row operations return records in four DIFFERENT shapes, and a client that assumes
 * one breaks on the others:
 *
 *  | operation | shape |
 *  |---|---|
 *  | `?query` (point lookup) | a single `row` OBJECT |
 *  | `?batchQuery` | FLAT `rows` |
 *  | `?search` (ANN) | `rows[].row`, with `distance`/`score` as siblings |
 *  | `?select` (scan) | FLAT `rows`, plus `isTruncated` and `nextMarker` |
 *
 * This driver uses `?upsert`, `?select`, `?batchQuery`, `?search` and `?delete`, so three of the
 * four shapes are on its hot path, and the emulator reproduces each distinctly.
 *
 * ## The same law, the same bar
 *
 * `search` loads every record, admits, resolves the legs and calls the identical
 * `searchMemoryRecords`. The record and the exact float64 vector each ride in a `STRING` field —
 * documented range `[0, 1048576]` bytes, which this driver enforces at `put` so an oversized record
 * names itself instead of failing mid-batch.
 *
 * ## Filters, and the one rule that keeps them safe
 *
 * Mochow filters are STRING EXPRESSIONS (`"id != '00000' AND age < 35"`), which is an injection
 * surface. The Azure AI Search driver's stance transfers verbatim: only a token that CANNOT contain
 * a quote ever reaches a filter literal. Here that token is `mochowSpaceDigest(embedderId)` — 16
 * lowercase hex characters — and the embedder id itself is re-checked from the returned row.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - **The documentation states the data plane is HTTP; HTTPS is "planned".** This driver takes a
 *    full base URL and does not force a scheme, so a deployment that has TLS can use it.
 *  - Reads request `readConsistency: "STRONG"`, because the documented default is `EVENTUAL` and a
 *    store whose reads lag its own writes cannot survive an equivalence bar.
 *  - Whether Mochow permits a table with NO vector field is not documented, so `open` READS the
 *    records table's schema and writes a unit placeholder only if a `FLOAT_VECTOR` field exists —
 *    correct either way, and no fiction on the wire when it is not needed.
 *  - The ANN `params` map carries only `ef` and `limit`; the documentation shows no `topk` key
 *    inside `params`, so none is invented.
 *  - Insertion order is a `seq` field assigned by THIS process and re-learned at `open`.
 */

/** The injectable transport. `path` carries its own action query string (`/v1/row?upsert`); bodies
 * are JSON. Injectable so a deployment brings its own auth/proxy, so unit tests can record every
 * request, and so the conformance kit can run against the in-process fake. */
export interface MochowTransport {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/** Options for `createMochowFetchClient`, the default HTTP transport of the Mochow store. */
export interface MochowFetchClientOptions {
  /**
   * The instance's data-plane base URL, for example `http://<instance>.vdb.<region>.baidubce.com`. Required:
   * there is no default.
   */
  readonly baseUrl: string;
  /** The account name, e.g. `root`. */
  readonly account: string;
  /** The account's API key, sent with `account` as `Authorization: Bearer account=…&api_key=…`. */
  readonly apiKey: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: plain `fetch`, no SDK — one fewer dependency to audit and version. */
export function createMochowFetchClient(options: MochowFetchClientOptions): MochowTransport {
  const base = options.baseUrl.replace(/\/$/, "");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json; charset=utf-8",
          // The DATA-plane form. The control plane's `bce-auth-v1/...` signing is a different API.
          authorization: `Bearer account=${options.account}&api_key=${options.apiKey}`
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
        throw new Error(`mochow ${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      // The envelope carries the real verdict: HTTP status first, then `code === 0`.
      const envelope = parsed as { code?: unknown; msg?: unknown } | undefined;
      if (envelope !== undefined && typeof envelope.code === "number" && envelope.code !== 0) {
        throw new Error(`mochow ${method} ${path} -> code ${envelope.code}: ${String(envelope.msg ?? "")}`);
      }
      return parsed;
    }
  };
}

/** Mochow transport, required database, existing table prefix and exact/ANN retrieval settings with shared recall options. */
export interface MochowStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit to build a fetch client from {@link mochow}. */
  readonly client?: MochowTransport;
  /** Options for the default fetch client. Ignored when {@link client} is supplied. */
  readonly mochow?: MochowFetchClientOptions;
  /** The Mochow database that holds both tables. Required: there is no default database. */
  readonly database: string;
  /**
   * Table-name prefix: the store uses `<prefix>_records` and `<prefix>_vectors`. Both tables must exist before
   * `open`, which throws otherwise.
   *
   * @default "omega_memory"
   */
  readonly tablePrefix?: string;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks Mochow's vector index for the
   * `annLimit` nearest candidates instead; records outside them get no embedding score, so rankings can differ
   * from `exact`. `ann` runs only when the query embedding has the vectors table's dimension, and falls back to
   * an exact scan otherwise.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact" | "ann";
  /**
   * How many candidates the vector index returns in `ann` mode. Ignored in `exact` mode.
   *
   * @default 64
   */
  readonly annLimit?: number;
  /**
   * HNSW `ef` for `ann` mode. Defaults to 100, the value the documentation's example shows.
   *
   * @default 100
   */
  readonly annEf?: number;
}

const WRITE_CHUNK = 100;
const SELECT_PAGE = 100;
const BATCH_QUERY_CHUNK = 100;
/** The documented `STRING` field range is `[0, 1048576]` bytes. */
export const MOCHOW_MAX_STRING_BYTES = 1_048_576;
/** The documented `FLOAT_VECTOR` dimension range. */
const MIN_VECTOR_DIMENSION = 2;
const MAX_VECTOR_DIMENSION = 4_096;

/** 16 lowercase hex characters of `sha256(embedderId)` — the ONLY value this driver ever puts in a
 * Mochow filter literal, because a hex string cannot contain a quote. */
export function mochowSpaceDigest(embedderId: string): string {
  return createHash("sha256").update(embedderId).digest("hex").slice(0, 16);
}

/** The vectors-table primary key for one record in one embedder space. */
export function mochowVectorRowId(embedderId: string, recordId: string): string {
  return `${mochowSpaceDigest(embedderId)}:${recordId}`;
}

interface MochowRow {
  readonly [field: string]: unknown;
}

interface MochowTableSchema {
  readonly vectorField: string | undefined;
  readonly vectorDimension: number | undefined;
}

/** Memory store backed by existing Mochow record/vector tables, supporting exact or ANN embedding candidates. */
export class MochowMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "mochow";

  private readonly client: MochowTransport;
  private readonly database: string;
  private readonly recordsTable: string;
  private readonly vectorsTable: string;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  private readonly annEf: number;
  private recordsSchema: MochowTableSchema = { vectorField: undefined, vectorDimension: undefined };
  private vectorsSchema: MochowTableSchema = { vectorField: undefined, vectorDimension: undefined };
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: MochowTransport, private readonly options: MochowStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.database = options.database;
    const prefix = ownField(options, "tablePrefix") ?? "omega_memory";
    this.recordsTable = `${prefix}_records`;
    this.vectorsTable = `${prefix}_vectors`;
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    this.annEf = options.annEf ?? 100;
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

  /** Open against EXISTING tables: `?desc` on both is the reachability check and the schema source.
   * Never creates a table — a create carries a partition count, a replication factor and an index
   * spec, which is provisioning, not storage. */
  static async open(options: MochowStoreOptions): Promise<MochowMemoryStore> {
    const client = ownField(options, "client") ?? (ownField(options, "mochow") !== undefined ? createMochowFetchClient(ownField(options, "mochow")!) : undefined);
    if (client === undefined) {
      throw new Error("mochow: supply either `client` (a transport) or `mochow` ({ baseUrl, account, apiKey }) — there is no localhost default");
    }
    if (options.database === undefined || options.database.length === 0) {
      throw new Error("mochow: database is required — this driver never creates one");
    }
    const store = new MochowMemoryStore(client, options);
    store.recordsSchema = await store.describeTable(store.recordsTable);
    store.vectorsSchema = await store.describeTable(store.vectorsTable);
    if (store.vectorsSchema.vectorField === undefined) {
      throw new Error(`mochow: table ${store.vectorsTable} has no FLOAT_VECTOR field — the vectors table must carry one`);
    }
    await store.learnSequence();
    return store;
  }

  /** `POST /v1/table?desc`, reduced to the two facts this driver needs: whether the table has a
   * `FLOAT_VECTOR` field at all, and how wide it is. */
  private async describeTable(table: string): Promise<MochowTableSchema> {
    const response = (await this.client.request("POST", "/v1/table?desc", { database: this.database, table })) as {
      table?: { schema?: { fields?: { fieldName?: unknown; fieldType?: unknown; dimension?: unknown }[] } };
    };
    const fields = response?.table?.schema?.fields;
    if (!Array.isArray(fields)) {
      throw new Error(`mochow: table ${table} did not describe a schema — it must exist before this store opens`);
    }
    const vector = fields.find((field) => field.fieldType === "FLOAT_VECTOR");
    if (vector === undefined) {
      return { vectorField: undefined, vectorDimension: undefined };
    }
    const dimension = typeof vector.dimension === "number" ? vector.dimension : undefined;
    if (dimension !== undefined && (dimension < MIN_VECTOR_DIMENSION || dimension > MAX_VECTOR_DIMENSION)) {
      throw new Error(`mochow: table ${table} declares a FLOAT_VECTOR dimension of ${dimension}, outside the documented range ${MIN_VECTOR_DIMENSION}..${MAX_VECTOR_DIMENSION}`);
    }
    return { vectorField: typeof vector.fieldName === "string" ? vector.fieldName : undefined, vectorDimension: dimension };
  }

  /** A unit-first placeholder, used ONLY when the records table actually has a vector field. */
  private placeholder(dimension: number): number[] {
    const values = new Array<number>(dimension).fill(0);
    values[0] = 1;
    return values;
  }

  private async learnSequence(): Promise<void> {
    for (const row of await this.selectAll(this.recordsTable)) {
      const id = typeof row.id === "string" ? row.id : undefined;
      const seq = typeof row.seq === "number" ? row.seq : undefined;
      if (id !== undefined && seq !== undefined) {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  /** Every row in a table, via `?select`'s documented marker pagination. The response is FLAT rows
   * plus `isTruncated`/`nextMarker` — one of the four shapes this API returns. */
  private async selectAll(table: string): Promise<MochowRow[]> {
    const out: MochowRow[] = [];
    let marker: Record<string, unknown> | undefined;
    for (;;) {
      const response = (await this.client.request("POST", "/v1/row?select", {
        database: this.database,
        table,
        limit: SELECT_PAGE,
        readConsistency: "STRONG",
        ...(marker !== undefined ? { marker } : {})
      })) as { rows?: MochowRow[]; isTruncated?: unknown; nextMarker?: Record<string, unknown> };
      out.push(...(response?.rows ?? []));
      if (response?.isTruncated !== true || response.nextMarker === undefined) {
        return out;
      }
      marker = response.nextMarker;
    }
  }

  /** `?batchQuery` — FLAT rows, a different shape from `?search`'s nested `rows[].row`. */
  private async batchQuery(table: string, ids: readonly string[]): Promise<MochowRow[]> {
    const out: MochowRow[] = [];
    for (let start = 0; start < ids.length; start += BATCH_QUERY_CHUNK) {
      const response = (await this.client.request("POST", "/v1/row?batchQuery", {
        database: this.database,
        table,
        keys: ids.slice(start, start + BATCH_QUERY_CHUNK).map((id) => ({ primaryKey: { id } })),
        retrieveVector: false,
        readConsistency: "STRONG"
      })) as { rows?: MochowRow[] };
      out.push(...(response?.rows ?? []));
    }
    return out;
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

  /** Persist a record EXACTLY as given. A record whose JSON exceeds the documented 1 MiB `STRING`
   * range is rejected HERE, naming the record, rather than by the server mid-batch. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const json = JSON.stringify(record);
    const bytes = Buffer.byteLength(json, "utf8");
    if (bytes > MOCHOW_MAX_STRING_BYTES) {
      throw new Error(`mochow: record ${record.id} serializes to ${bytes} bytes, which exceeds the documented STRING limit of ${MOCHOW_MAX_STRING_BYTES} bytes`);
    }
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    // Rows are FLAT objects; a float vector is a bare JSON array. The placeholder exists only when
    // the table actually declares a vector field.
    const row: Record<string, unknown> = { id: record.id, seq, scope: record.scope, record: json };
    if (this.recordsSchema.vectorField !== undefined && this.recordsSchema.vectorDimension !== undefined) {
      row[this.recordsSchema.vectorField] = this.placeholder(this.recordsSchema.vectorDimension);
    }
    await this.client.request("POST", "/v1/row?upsert", { database: this.database, table: this.recordsTable, rows: [row] });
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
    await this.client.request("POST", "/v1/row?delete", { database: this.database, table: this.recordsTable, primaryKey: { id } });
    if (this.embedder !== undefined) {
      await this.client.request("POST", "/v1/row?delete", {
        database: this.database,
        table: this.vectorsTable,
        primaryKey: { id: mochowVectorRowId(this.embedder.id ?? "unknown", id) }
      });
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Mochow. */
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
    for (const row of await this.selectAll(this.recordsTable)) {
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
    // `?select` walks the table in the service's own key order — noise. `seq` restores insertion
    // order, which the scorer's tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record that has no stored vector IN THIS EMBEDDER'S SPACE, and persist. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const space = this.embedder.id ?? "unknown";
    const digest = mochowSpaceDigest(space);
    const records = await this.loadAll();
    const known = new Set(
      (await this.selectAll(this.vectorsTable))
        .map((row) => (typeof row.id === "string" ? row.id : ""))
        .filter((id) => id.startsWith(`${digest}:`))
        .map((id) => id.slice(digest.length + 1))
    );
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(this.embedder, missing.map((record) => memoryRecordEmbeddingText(record)), "document");
    const dimension = this.vectorsSchema.vectorDimension;
    const vectorField = this.vectorsSchema.vectorField!;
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
      if (Buffer.byteLength(exact, "utf8") > MOCHOW_MAX_STRING_BYTES) {
        throw new Error(`mochow: the exact vector for ${record.id} exceeds the documented STRING limit of ${MOCHOW_MAX_STRING_BYTES} bytes`);
      }
      rows.push({
        id: mochowVectorRowId(space, record.id),
        recordId: record.id,
        // Only this 16-hex digest ever reaches a filter literal; the readable id is re-checked from
        // the row instead of being trusted through a string expression.
        space: digest,
        embedderId: space,
        exact,
        // The native vector is the ANN index and nothing else, so it carries the real values only
        // when they fit the table's declared width.
        [vectorField]: dimension !== undefined && result.vector.length === dimension ? result.vector : this.placeholder(dimension ?? result.vector.length)
      });
    }
    for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
      await this.client.request("POST", "/v1/row?upsert", {
        database: this.database,
        table: this.vectorsTable,
        rows: rows.slice(start, start + WRITE_CHUNK)
      });
    }
    return rows.length;
  }

  /** Serve the embedding leg from Mochow. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector. In `exact` mode the admitted-id pushdown is the `?batchQuery`
   * key list; in `ann` mode it is the digest filter plus a re-check here. */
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
    let rows: MochowRow[];
    if (this.mode === "ann" && queryEmbedding.length === this.vectorsSchema.vectorDimension) {
      const response = (await this.client.request("POST", "/v1/row?search", {
        database: this.database,
        table: this.vectorsTable,
        anns: {
          vectorField: this.vectorsSchema.vectorField,
          vectorFloats: queryEmbedding,
          // Only `ef` and `limit` are documented inside `params`; no `topk` key is invented.
          params: { ef: this.annEf, limit: this.annLimit },
          // A 16-hex digest cannot carry a quote, which is the whole reason this is the only value
          // allowed into a Mochow filter expression.
          filter: `space = '${mochowSpaceDigest(space)}'`
        },
        retrieveVector: false,
        readConsistency: "STRONG"
      })) as { rows?: { row?: MochowRow }[] };
      // `?search` nests each record under `row`, beside `distance`/`score` — NOT the flat shape the
      // other read operations return.
      rows = (response?.rows ?? []).map((entry) => entry.row ?? {});
    } else {
      rows = await this.batchQuery(this.vectorsTable, request.recordIds.map((id) => mochowVectorRowId(space, id)));
    }
    const admitted = new Set(request.recordIds);
    const matches: { id: string; vector: number[] }[] = [];
    for (const row of rows) {
      if (typeof row.recordId !== "string" || typeof row.exact !== "string" || row.embedderId !== space || !admitted.has(row.recordId)) {
        continue;
      }
      let vector: unknown;
      try {
        vector = JSON.parse(row.exact);
      } catch {
        continue;
      }
      if (Array.isArray(vector) && vector.every((v) => typeof v === "number")) {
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
