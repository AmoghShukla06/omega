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
 * NEO4J AS A MEMORY BACKEND — the graph database both competitors' docs reach for first, and the
 * one cognee names as its default graph adapter.
 *
 * ## Why HTTP and not Bolt, when this lane HAS a Bolt client
 *
 * `memory-memgraph.ts` ships a hand-rolled Bolt client in the same tranche, so "we lacked a Bolt
 * client" is not the reason. The reason is that Neo4j serves an OFFICIALLY SUPPORTED data-plane
 * REST surface and Memgraph does not: the Query API at `POST /db/{database}/query/v2`, advertised
 * by the server's own discovery document (verified live — `GET /` on 5.26.29 returns
 * `"query":"http://…/db/{databaseName}/query/v2"`). Reaching a supported REST endpoint over
 * `fetch` beats reaching the same server through a client this repository maintains, because the
 * hand-rolled client is a liability that only pays for itself where there is no alternative. Where
 * there IS one — here — the alternative wins. That asymmetry is the whole decision, and it is why
 * the two graph drivers in this tranche use different transports on purpose rather than by
 * accident.
 *
 * The pre-5.23 transactional endpoint (`POST /db/{db}/tx/commit`) is a different request AND
 * response shape; this driver speaks the v2 Query API only and says so at `open` rather than
 * guessing, because a driver that silently falls back is a driver whose measured cell does not
 * name what it measured.
 *
 * Same law, same bar, same rule as every sibling driver: **store strings, not structures.** The
 * record is one node property holding the exact `JSON.stringify(record)` bytes; exact float64
 * vectors are node properties holding JSON strings nothing can renumber. Values travel as real
 * Cypher PARAMETERS in the request JSON — unlike FalkorDB, which has no out-of-band parameter
 * channel and forced that driver's base64url construction. Verified live that
 * `0.12345678901234568`, `1e-9` and `é café` round-trip byte-for-byte as parameters.
 * `search` loads every record, admits, resolves the four legs and calls the identical
 * `searchMemoryRecords` — the backend serves candidates and vectors and NEVER ranks. Neo4j's own
 * vector index is deliberately unused for the reason every sibling states: a float32 ANN index is
 * freight the byte-identical law cannot read.
 *
 * ## Graph shape
 *
 *  - `(:OmegaRecord {prefix, rid, rec, seq})` — `rec` the exact record JSON, `seq` the insertion
 *    sequence.
 *  - `(:OmegaVector {prefix, space, vec})-[:VECTOR_OF]->(:OmegaRecord)` — one vector node per
 *    embedder space, EDGED to its record, so `delete` cleans every space in one `DETACH DELETE`.
 *
 * ## Why tenancy is a PROPERTY and not a database or a label
 *
 * Neo4j Community serves exactly ONE database (`neo4j`); `CREATE DATABASE` is an Enterprise
 * feature. So per-store isolation cannot be per-database on the edition this is measured against.
 * It is also deliberately not a per-store LABEL: labels are Cypher IDENTIFIERS, so a store name
 * would have to be escaped into the query text, and this driver would own an escaping rule for
 * exactly the reason the FalkorDB driver refused to. A `prefix` PROPERTY is a bound parameter,
 * matched on every statement, and can be any string at all.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - `search` loads every record under the prefix, exactly as every sibling does and for the same
 *    measured reason: a scope-filtered load deletes the intermediate nodes multi-hop traversal
 *    routes through.
 *  - Insertion order is a `seq` this process assigns and re-learns at `open`, with the ORDER BY
 *    done by the database — single-writer, the Redis/Qdrant/Chroma stance.
 *  - Each statement is its own implicit transaction. The Query API's explicit-transaction
 *    endpoints exist and are NOT used: no operation here spans statements.
 *  - **Aura and Neo4j Desktop are this same driver**, with a `neo4j+s://`-equivalent HTTPS URL and
 *    credentials. They are declared rows, not measured ones — see the results page.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason
 *    `memory-pgvector.ts` states.
 */

/** One Cypher statement in, its rows out. Injectable for auth, pooling, and recording fakes. */
export interface Neo4jQueryClient {
  run(statement: string, parameters?: Readonly<Record<string, unknown>>): Promise<Neo4jRows>;
  close?(): Promise<void>;
}

/** The v2 Query API's answer, narrowed to what a store reads: column names and row values. */
export interface Neo4jRows {
  readonly fields: readonly string[];
  readonly values: readonly (readonly unknown[])[];
}

/** Options for the default transport of `Neo4jMemoryStore`, which calls the Neo4j Query API over HTTP. */
export interface Neo4jFetchClientOptions {
  /**
   * Base URL of the server's HTTP connector.
   *
   * @default "http://127.0.0.1:7474"
   */
  readonly url?: string;
  /**
   * The database to query. Neo4j Community Edition serves only `neo4j`.
   *
   * @default "neo4j"
   */
  readonly database?: string;
  /**
   * User name for HTTP Basic authentication, the scheme the Query API accepts. Neo4j Aura and Neo4j Desktop
   * differ only in `url` and these credentials.
   */
  readonly username?: string;
  /** Password for HTTP Basic, used only when `username` is set too. */
  readonly password?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/**
 * Creates a Neo4j v2 Query API client, using Basic auth only when both own credentials are supplied.
 * HTTP and JSON-parse errors include unredacted response snippets; missing result arrays default to empty arrays.
 */
export function createNeo4jQueryClient(options: Neo4jFetchClientOptions = {}): Neo4jQueryClient {
  const base = (ownField(options, "url") ?? "http://127.0.0.1:7474").replace(/\/$/, "");
  const database = ownField(options, "database") ?? "neo4j";
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (ownField(options, "username") !== undefined && ownField(options, "password") !== undefined) {
    headers.authorization = `Basic ${Buffer.from(`${ownField(options, "username")}:${ownField(options, "password")}`).toString("base64")}`;
  }
  const path = `/db/${pathSegment(database, "neo4j: the database name")}/query/v2`;
  return {
    async run(statement: string, parameters: Readonly<Record<string, unknown>> = {}): Promise<Neo4jRows> {
      const response = await doFetch(`${base}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ statement, parameters })
      });
      const text = await response.text();
      if (!response.ok) {
        // A 404 here is the ONE failure worth naming precisely: it means this server predates the
        // v2 Query API (pre-5.23), which is a different endpoint, not a transient error.
        const hint = response.status === 404 ? ` — no v2 Query API at ${path}; this driver requires Neo4j 5.23+` : "";
        throw new Error(`neo4j POST ${path} -> ${response.status}${hint}: ${text.slice(0, 300)}`);
      }
      let parsed: unknown;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : {};
      } catch {
        throw new Error(`neo4j POST ${path} -> unparseable body: ${text.slice(0, 200)}`);
      }
      const data = (parsed as { data?: { fields?: unknown; values?: unknown } }).data;
      const fields = Array.isArray(data?.fields) ? (data.fields as string[]) : [];
      const values = Array.isArray(data?.values) ? (data.values as unknown[][]) : [];
      return { fields, values };
    }
  };
}

/** Neo4j Query API transport, node partition prefix, and shared embedding/retrieval configuration. */
export interface Neo4jStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit it to call the Query API configured by `neo4j`. */
  readonly client?: Neo4jQueryClient;
  /**
   * Options for the default Query API transport. Ignored when `client` is supplied.
   *
   * @default {}
   */
  readonly neo4j?: Neo4jFetchClientOptions;
  /**
   * Tenancy prefix, stored as a node property so two tenants can share a database without seeing each other's
   * records. It is always sent as a query parameter, never written into the query text, so any string is safe.
   *
   * @default "omega_memory"
   */
  readonly keyPrefix?: string;
}

/** Ids per `IN` list — the same bound, same reason as the sibling drivers' WRITE_CHUNK. */
const CHUNK = 200;

/** Neo4j-backed record and vector store using parameterized partition keys and exact vector scoring. */
export class Neo4jMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "neo4j";

  private readonly client: Neo4jQueryClient;
  private readonly prefix: string;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: Neo4jQueryClient, private readonly options: Neo4jStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.prefix = ownField(options, "keyPrefix") ?? "omega_memory";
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

  static async open(options: Neo4jStoreOptions = {}): Promise<Neo4jMemoryStore> {
    const client = ownField(options, "client") ?? createNeo4jQueryClient(ownField(options, "neo4j") ?? {});
    const store = new Neo4jMemoryStore(client, options);
    // Composite index on the two properties every by-id statement matches. `IF NOT EXISTS` is the
    // server's own idempotence, so a second open is free.
    await client.run("CREATE INDEX omega_record_id IF NOT EXISTS FOR (r:OmegaRecord) ON (r.prefix, r.rid)");
    await client.run("CREATE INDEX omega_vector_space IF NOT EXISTS FOR (v:OmegaVector) ON (v.prefix, v.space)");
    await store.learnSequence();
    return store;
  }

  private space(): string {
    return this.embedder?.id ?? "unknown";
  }

  private async learnSequence(): Promise<void> {
    const rows = await this.client.run("MATCH (r:OmegaRecord {prefix:$prefix}) RETURN r.rid AS rid, r.seq AS seq", {
      prefix: this.prefix
    });
    for (const [rid, seq] of rows.values) {
      if (typeof rid !== "string" || typeof seq !== "number" || !Number.isFinite(seq)) {
        continue;
      }
      this.seqById.set(rid, seq);
      this.nextSeq = Math.max(this.nextSeq, seq + 1);
    }
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" } {
    return {
      // Exact-only, stated in the type: no ANN mode exists to advertise. See the module header.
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

  /** Persist a record EXACTLY as given — the migration/replication half of the contract. The
   * record is ONE property holding the exact JSON string; it is never parsed and re-serialized
   * between here and `loadAll`. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    // A replaced record keeps its seq; a new one is next — same rule as every sibling driver.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.run("MERGE (r:OmegaRecord {prefix:$prefix, rid:$rid}) SET r.rec=$rec, r.seq=$seq", {
      prefix: this.prefix,
      rid: record.id,
      rec: JSON.stringify(record),
      seq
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
    const existing = await this.client.run("MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) RETURN r.rid AS rid", {
      prefix: this.prefix,
      rid: id
    });
    // ONE statement cleans the record and its vectors in EVERY embedder space, because the edge
    // already says which vectors are the record's. A stale vector left in another space is what a
    // re-put of the same id under a different embedder would serve without re-embedding — the
    // exact class the F-stored-perturb falsifier exists to catch, closed here by the graph shape.
    await this.client.run(
      "MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) OPTIONAL MATCH (v:OmegaVector)-[:VECTOR_OF]->(r) DETACH DELETE v, r",
      { prefix: this.prefix, rid: id }
    );
    this.seqById.delete(id);
    return existing.values.length > 0;
  }

  /** The identical retrieval law, over records that happen to live in Neo4j — the same body as
   * every sibling driver, which is the seam's whole claim. */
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

  /** The insertion order is the DATABASE's — `ORDER BY r.seq`, with a never-sequenced record
   * sorting last exactly as the siblings' `Number.MAX_SAFE_INTEGER` fallback does. */
  private async loadAll(): Promise<MemoryRecord[]> {
    const rows = await this.client.run("MATCH (r:OmegaRecord {prefix:$prefix}) RETURN r.rec AS rec ORDER BY r.seq", {
      prefix: this.prefix
    });
    const out: MemoryRecord[] = [];
    for (const [value] of rows.values) {
      if (typeof value !== "string") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id !== "string" || typeof record.content !== "string" || typeof ownField(record, "scope") !== "string") {
        continue;
      }
      out.push(record as MemoryRecord);
    }
    return out;
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist — explicit,
   * degraded-refusing. The space rule is carried by the `space` property on the vector node;
   * another embedder's vector is a DIFFERENT node on the same record's edge. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const knownRows = await this.client.run(
      "MATCH (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r:OmegaRecord) RETURN r.rid AS rid",
      { prefix: this.prefix, space: this.space() }
    );
    const known = new Set<string>();
    for (const [rid] of knownRows.values) {
      if (typeof rid === "string") {
        known.add(rid);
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
    let count = 0;
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      await this.client.run(
        "MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) MERGE (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r) SET v.vec=$vec",
        { prefix: this.prefix, rid: record.id, space: this.space(), vec: JSON.stringify(result.vector) }
      );
      count += 1;
    }
    return count;
  }

  /** Serve the embedding leg from Neo4j. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector. The admitted-id filter is pushed down as a bound `IN` list —
   * only admitted ids are ever asked for, and only this embedder's space can answer. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const matches: { id: string; vector: number[] }[] = [];
    for (let start = 0; start < request.recordIds.length; start += CHUNK) {
      const ids = request.recordIds.slice(start, start + CHUNK);
      const rows = await this.client.run(
        "MATCH (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r:OmegaRecord) WHERE r.rid IN $ids RETURN r.rid AS rid, v.vec AS vec",
        { prefix: this.prefix, space: this.space(), ids }
      );
      for (const [rid, value] of rows.values) {
        if (typeof rid !== "string" || typeof value !== "string") {
          continue;
        }
        let vector: unknown;
        try {
          vector = JSON.parse(value);
        } catch {
          continue;
        }
        if (Array.isArray(vector) && vector.every((component) => typeof component === "number")) {
          matches.push({ id: rid, vector });
        }
      }
    }
    // Match order is the traversal's, not the request's; restore the admitted order so the leg's
    // output is deterministic across servers.
    const rank = new Map(request.recordIds.map((id, index) => [id, index]));
    matches.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
    return {
      queryEmbedding,
      matches,
      ...(this.embedder.id !== undefined ? { embedderId: this.embedder.id } : {})
    };
  }

  /** Remove every node this prefix owns — the complete teardown on a server whose Community
   * edition cannot give a store its own database. */
  async dropPrefix(): Promise<void> {
    await this.client.run(
      "MATCH (n) WHERE (n:OmegaRecord OR n:OmegaVector) AND n.prefix = $prefix DETACH DELETE n",
      { prefix: this.prefix }
    );
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}

/** Is this actually Neo4j, and does it serve the v2 Query API? The valkey lesson: an open HTTP
 * port proves nothing. The discovery document at `/` names the product, the version and the query
 * endpoint, so one unauthenticated GET settles all three. */
export async function neo4jQueryApiPresent(url: string, doFetch: typeof fetch = fetch): Promise<{ present: boolean; version?: string }> {
  try {
    const response = await doFetch(`${url.replace(/\/$/, "")}/`);
    if (!response.ok) {
      return { present: false };
    }
    const body = (await response.json()) as { neo4j_version?: unknown; query?: unknown };
    const version = typeof body.neo4j_version === "string" ? body.neo4j_version : undefined;
    const present = typeof body.query === "string" && body.query.includes("/query/v2");
    return version === undefined ? { present } : { present, version };
  } catch {
    return { present: false };
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
import { pathSegment } from "./path-segment.js";
import { sameHostFetch } from "../same-host-fetch.js";
