import { signAwsRequestV4, type AwsCredentials } from "./aws-sigv4.js";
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
 * AMAZON NEPTUNE ANALYTICS — records and vectors in the analytics graph's data plane, with the
 * service's OWN vector index behind `neptune.algo.vectors.*`. SaaS only, so this driver's kit
 * verdict is `KIT-PASS(FAKE)`, proven against `memory-neptune-analytics-fake.ts` and NEVER
 * conflated with a daemon-proven PASS; the live smoke skips visibly without credentials.
 *
 * Wire contract transcribed from the published documentation:
 * https://docs.aws.amazon.com/neptune-analytics/latest/apiref/API_ExecuteQuery.html,
 * https://docs.aws.amazon.com/neptune-analytics/latest/userguide/gettingStarted-accessing.html,
 * https://docs.aws.amazon.com/neptune-analytics/latest/userguide/vectors.topK.byEmbedding.html,
 * https://docs.aws.amazon.com/neptune-analytics/latest/userguide/vectors-upsert.html,
 * https://docs.aws.amazon.com/neptune-analytics/latest/userguide/vector-index.html
 *
 * ## Why this is a SEPARATE driver from `memory-neptune.ts`, not a flag on it
 *
 * Everything about the wire is different, mostly in the opposite direction:
 *
 *  | | Neptune Database | Neptune Analytics |
 *  |---|---|---|
 *  | path | `POST /openCypher` | `POST /queries` |
 *  | body | form-urlencoded | `application/json` |
 *  | `parameters` | a JSON **string** in a form field | a real nested JSON **object** |
 *  | SigV4 service | `neptune-db` | `neptune-graph` |
 *  | graph selection | the cluster endpoint | graph-prefixed host **and** a `graphIdentifier` header |
 *  | vector search | none — no index exists | `neptune.algo.vectors.*` |
 *
 * ## The vector story, and the two constraints that shape it
 *
 * `exact` mode is the byte-identical arm and works exactly as it does everywhere else: the exact
 * float64 vector is a JSON **string** property, fetched by admitted id and scored in-process. The
 * service's own index is used ONLY in `ann` mode, for candidate SELECTION, after which the exact
 * strings do the scoring — so the two constraints below cost the byte-identical arm nothing:
 *
 *  - **One embedding per node, at a graph-fixed dimension.** A graph carries a single vector index
 *    whose dimension is chosen at graph creation and cannot change, so a native embedding can
 *    represent only ONE embedder space. Multi-space correctness therefore lives entirely in the
 *    `exact` string properties, which are per-space by node property; the native embedding is a
 *    disposable index.
 *  - **The dimension is not readable from the data plane.** It is a `CreateGraph`/CloudFormation
 *    property, so `ann` mode REQUIRES {@link NeptuneAnalyticsStoreOptions.vectorDimensions} to be
 *    stated and refuses to open without it, rather than guessing and writing embeddings the graph
 *    will reject.
 *
 * `topK.byEmbedding` scores by SQUARED EUCLIDEAN distance, which is irrelevant here because the
 * score is never read — only the returned node set is. `ann` mode is declared non-byte-identical
 * regardless, like every ANN mode in this package.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - **`graphIdentifier` is documented two contradictory ways**: the API reference shows it on a
 *    header line while listing it under URI request parameters, and the user guide's `awscurl`
 *    example puts the graph id in the HOST prefix and sends no such header (with a form-encoded
 *    body, not JSON). This driver models the API-reference shape — graph-prefixed host, the header
 *    present AND signed, JSON body — and says so instead of picking one silently.
 *  - **No `vertexFilter` is emitted.** The procedure documents one, but its exact JSON grammar was
 *    not confirmable from the published pages, so this driver over-fetches candidates and filters
 *    on `partition`/`embedderId` in the driver rather than encoding an unverified filter shape.
 *    The admitted-set clamp above the store is unaffected either way.
 *  - **Vector updates are documented as NOT ACID** — non-atomic, non-isolated, and durable even if
 *    the surrounding query later fails. The driver follows the documented mitigation: an idempotent
 *    `MATCH`-then-`upsert`, never `CREATE`-then-`upsert`, and never chained with other mutations.
 */

/** The injectable transport: one `ExecuteQuery`. Injectable so a deployment brings its own
 * credential chain or VPC proxy, so unit tests can record every statement, and so the conformance
 * kit can run against the in-process fake (`memory-neptune-analytics-fake.ts`). */
export interface NeptuneAnalyticsTransport {
  executeQuery(query: string, parameters?: Record<string, unknown>): Promise<{ results?: unknown[] }>;
  close?(): Promise<void>;
}

/**
 * Options for the default HTTP transport of the Neptune Analytics store, which signs every request with AWS
 * Signature Version 4.
 */
export interface NeptuneAnalyticsFetchClientOptions {
  /**
   * The graph id, for example `g-0123456789`. It is sent both as the host prefix and as a signed
   * `graphIdentifier` header, the request shape the Neptune Analytics API reference shows.
   */
  readonly graphIdentifier: string;
  /** AWS region of the graph, e.g. `us-east-1`. Part of the default host and of the SigV4 signature. */
  readonly region: string;
  /** AWS credentials (access key id, secret, optional session token) that sign every request with SigV4. */
  readonly credentials: AwsCredentials;
  /**
   * Overrides the host. When omitted, the host is
   * `https://<graphIdentifier>.<region>.neptune-graph.amazonaws.com`.
   */
  readonly endpoint?: string;
  /**
   * The SigV4 service name.
   *
   * @default "neptune-graph"
   */
  readonly signingService?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: `fetch` plus this package's own SigV4 signer, no AWS SDK. */
export function createNeptuneAnalyticsFetchClient(options: NeptuneAnalyticsFetchClientOptions): NeptuneAnalyticsTransport {
  const endpoint = (ownField(options, "endpoint") ?? `https://${ownField(options, "graphIdentifier")}.${ownField(options, "region")}.neptune-graph.amazonaws.com`).replace(/\/$/, "");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async executeQuery(query: string, parameters?: Record<string, unknown>): Promise<{ results?: unknown[] }> {
      const url = `${endpoint}/queries`;
      // The wire field is `query` (SDKs expose it as `queryString`), the language is the literal
      // `OPEN_CYPHER`, and `parameters` is a REAL nested object here — the opposite of Neptune
      // Database's JSON-string-in-a-form-field.
      const payload = JSON.stringify({
        query,
        language: "OPEN_CYPHER",
        ...(parameters !== undefined ? { parameters } : {})
      });
      const headers = { "content-type": "application/json", graphIdentifier: options.graphIdentifier };
      const signed = signAwsRequestV4({
        method: "POST",
        url,
        headers,
        body: payload,
        region: options.region,
        service: ownField(options, "signingService") ?? "neptune-graph",
        credentials: options.credentials,
        // Not an `x-amz-*` header, so it is signed only because it is named here. Signing a header
        // the service does not require is always safe; sending one it DOES require unsigned is not.
        extraSignedHeaders: ["graphIdentifier"]
      });
      const response = await doFetch(url, { method: "POST", headers: signed.headers, body: payload });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      if (!response.ok) {
        throw new Error(`neptune-analytics ExecuteQuery -> ${response.status}: ${text.slice(0, 300)}`);
      }
      const envelope = parsed as { results?: unknown } | undefined;
      if (envelope === undefined || !Array.isArray(envelope.results)) {
        throw new Error(`neptune-analytics ExecuteQuery -> 200 without a results array: ${text.slice(0, 300)}`);
      }
      return envelope as { results: unknown[] };
    }
  };
}

/**
 * EVERY statement this driver can send. openCypher cannot parameterize a label, so nothing
 * caller-controlled is ever interpolated. The fake implements exactly these and rejects anything
 * else, which is what lets it emulate an analytics graph without being one.
 */
export const NEPTUNE_ANALYTICS_STATEMENTS = {
  ping: "RETURN 1 AS ok",
  upsertRecord:
    "MERGE (n:OmegaMemoryRecord {partition: $partition, id: $id}) " +
    "SET n.seq = coalesce(n.seq, $seq), n.scope = $scope, n.record = $record " +
    "RETURN n.seq AS seq",
  loadRecords: "MATCH (n:OmegaMemoryRecord {partition: $partition}) RETURN n.id AS id, n.seq AS seq, n.record AS record",
  deleteRecord: "MATCH (n:OmegaMemoryRecord {partition: $partition, id: $id}) DETACH DELETE n",
  upsertVectors:
    "UNWIND $rows AS row " +
    "MERGE (v:OmegaMemoryVector {partition: $partition, embedderId: $embedderId, id: row.id}) " +
    "SET v.exact = row.exact",
  /** The documented mitigation for non-ACID vector writes: MATCH the node that already exists, then
   * upsert its embedding, never CREATE-then-upsert and never chained with other mutations. */
  upsertNativeVectors:
    "UNWIND $rows AS row " +
    "MATCH (v:OmegaMemoryVector {partition: $partition, embedderId: $embedderId, id: row.id}) " +
    "CALL neptune.algo.vectors.upsert(v, row.embedding) YIELD success " +
    "RETURN count(success) AS upserted",
  knownVectors: "MATCH (v:OmegaMemoryVector {partition: $partition, embedderId: $embedderId}) RETURN v.id AS id",
  fetchVectors:
    "MATCH (v:OmegaMemoryVector {partition: $partition, embedderId: $embedderId}) " +
    "WHERE v.id IN $ids RETURN v.id AS id, v.exact AS exact",
  /** The dotted, CURRENT procedure name — `topKByEmbedding` is the deprecated spelling. The
   * procedure may not be prefixed with `MATCH` or `WITH`, which is why this statement starts with
   * `CALL`. No `vertexFilter` is emitted; see the module header. */
  topKByEmbedding:
    "CALL neptune.algo.vectors.topK.byEmbedding({embedding: $embedding, topK: $topK}) " +
    "YIELD node, score " +
    "RETURN node.partition AS partition, node.embedderId AS embedderId, node.id AS id, node.exact AS exact",
  deleteVector: "MATCH (v:OmegaMemoryVector {partition: $partition, embedderId: $embedderId, id: $id}) DETACH DELETE v"
} as const;

/** Analytics transport, partition, and vector retrieval settings; ANN requires a configured vector dimension. */
export interface NeptuneAnalyticsStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Supply either this or `neptuneAnalytics`; with neither, `open` throws. */
  readonly client?: NeptuneAnalyticsTransport;
  /** Options for the default fetch client. Ignored when {@link client} is supplied. */
  readonly neptuneAnalytics?: NeptuneAnalyticsFetchClientOptions;
  /**
   * Tenant partition. It is stored as a node property, because a label cannot be a query parameter, so two
   * tenants can share a graph without seeing each other's records.
   *
   * @default "omega_memory"
   */
  readonly partition?: string;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks the graph's vector index for the
   * `annLimit` nearest candidates instead; records outside them get no embedding score, so rankings can differ
   * from `exact`. `ann` needs `vectorDimensions`, and runs only when the query embedding has that width; other
   * queries fall back to an exact scan.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact" | "ann";
  /**
   * The graph's vector-index dimension, fixed when the graph was created (1 to 65,535). Required in `ann` mode,
   * where `open` throws without it, because the data plane cannot read it. Only embeddings of this width are
   * written to the vector index.
   */
  readonly vectorDimensions?: number;
  /**
   * How many candidates the vector index returns in `ann` mode. Ignored in `exact` mode.
   *
   * @default 64
   */
  readonly annLimit?: number;
}

const WRITE_CHUNK = 100;

interface AnalyticsRow {
  readonly [alias: string]: unknown;
}

/** Neptune Analytics record/vector store partitioned by node property, with exact retrieval and optional ANN. */
export class NeptuneAnalyticsMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "neptune-analytics";

  private readonly client: NeptuneAnalyticsTransport;
  private readonly partition: string;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  private readonly dimension: number | undefined;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: NeptuneAnalyticsTransport, private readonly options: NeptuneAnalyticsStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.partition = ownField(options, "partition") ?? "omega_memory";
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    this.dimension = options.vectorDimensions;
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

  /** Open against an EXISTING graph: one trivial statement is the reachability check, then learn
   * the seq map. The vector index cannot be created here — it exists only from graph creation. */
  static async open(options: NeptuneAnalyticsStoreOptions = {}): Promise<NeptuneAnalyticsMemoryStore> {
    const client =
      ownField(options, "client") ?? (ownField(options, "neptuneAnalytics") !== undefined ? createNeptuneAnalyticsFetchClient(ownField(options, "neptuneAnalytics")!) : undefined);
    if (client === undefined) {
      throw new Error("neptune-analytics: supply either `client` (a transport) or `neptuneAnalytics` ({ graphIdentifier, region, credentials }) — there is no localhost Neptune Analytics");
    }
    if (options.retrievalMode === "ann" && (options.vectorDimensions === undefined || options.vectorDimensions <= 0)) {
      throw new Error(
        "neptune-analytics: ann mode needs vectorDimensions — a graph's vector-index dimension is fixed at graph creation and is not readable from the data plane, so it must be stated rather than guessed"
      );
    }
    const store = new NeptuneAnalyticsMemoryStore(client, options);
    await client.executeQuery(NEPTUNE_ANALYTICS_STATEMENTS.ping);
    await store.learnSequence();
    return store;
  }

  private async rows(query: string, parameters?: Record<string, unknown>): Promise<AnalyticsRow[]> {
    const response = await this.client.executeQuery(query, parameters);
    return (response?.results ?? []) as AnalyticsRow[];
  }

  private async learnSequence(): Promise<void> {
    for (const row of await this.rows(NEPTUNE_ANALYTICS_STATEMENTS.loadRecords, { partition: this.partition })) {
      if (typeof row.id === "string" && typeof row.seq === "number") {
        this.seqById.set(row.id, row.seq);
        this.nextSeq = Math.max(this.nextSeq, row.seq + 1);
      }
    }
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" | "ann" } {
    return {
      retrievalMode: this.mode,
      capabilities: {
        // See `memory-neptune.ts`: `MemoryConnectorBackend` has no `graph` member, and widening a
        // union in the shared `stores/memory.ts` is not this lane's call.
        backend: "external",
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

  /** Persist a record EXACTLY as given, as a JSON string property. `coalesce(n.seq, $seq)` keeps a
   * replaced record's position in the GRAPH rather than in this process. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const proposed = this.seqById.get(record.id) ?? this.nextSeq;
    const [row] = await this.rows(NEPTUNE_ANALYTICS_STATEMENTS.upsertRecord, {
      partition: this.partition,
      id: record.id,
      seq: proposed,
      scope: record.scope,
      record: JSON.stringify(record)
    });
    const seq = typeof row?.seq === "number" ? row.seq : proposed;
    this.seqById.set(record.id, seq);
    this.nextSeq = Math.max(this.nextSeq, seq + 1);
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
    await this.rows(NEPTUNE_ANALYTICS_STATEMENTS.deleteRecord, { partition: this.partition, id });
    if (this.embedder !== undefined) {
      await this.rows(NEPTUNE_ANALYTICS_STATEMENTS.deleteVector, {
        partition: this.partition,
        embedderId: this.embedder.id ?? "unknown",
        id
      });
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in an analytics graph. */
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
    for (const row of await this.rows(NEPTUNE_ANALYTICS_STATEMENTS.loadRecords, { partition: this.partition })) {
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
    // The statement carries no ORDER BY: a graph returns matches in its own order.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record that has no stored vector IN THIS EMBEDDER'S SPACE, and persist. The exact
   * string is ALWAYS written; the graph's native embedding is written only in `ann` mode and only
   * when this embedder's width matches the graph's fixed dimension, because a graph carries exactly
   * one index and one embedding per node. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const space = this.embedder.id ?? "unknown";
    const records = await this.loadAll();
    const known = new Set(
      (await this.rows(NEPTUNE_ANALYTICS_STATEMENTS.knownVectors, { partition: this.partition, embedderId: space }))
        .map((row) => (typeof row.id === "string" ? row.id : ""))
        .filter((id) => id.length > 0)
    );
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(this.embedder, missing.map((record) => memoryRecordEmbeddingText(record)), "document");
    const rows: { id: string; exact: string; embedding: number[] }[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; persisting one would pin
      // a transient outage into every future cosine, durably.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      rows.push({ id: record.id, exact: JSON.stringify(result.vector), embedding: result.vector });
    }
    const nativeWanted = this.mode === "ann" && this.dimension !== undefined;
    for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
      const chunk = rows.slice(start, start + WRITE_CHUNK);
      await this.rows(NEPTUNE_ANALYTICS_STATEMENTS.upsertVectors, {
        partition: this.partition,
        embedderId: space,
        rows: chunk.map((row) => ({ id: row.id, exact: row.exact }))
      });
      // A SEPARATE statement, never chained onto the property write: vector upserts are documented
      // as non-atomic and non-isolated, so mixing them into another mutation is exactly what the
      // documentation warns against.
      const native = chunk.filter((row) => row.embedding.length === this.dimension);
      if (nativeWanted && native.length > 0) {
        await this.rows(NEPTUNE_ANALYTICS_STATEMENTS.upsertNativeVectors, {
          partition: this.partition,
          embedderId: space,
          rows: native.map((row) => ({ id: row.id, embedding: row.embedding }))
        });
      }
    }
    return rows.length;
  }

  /** Serve the embedding leg. `exact` fetches by admitted id; `ann` asks the graph's own index for
   * candidates and then reads the SAME exact strings, so the scoring input is identical either way
   * and only the candidate set differs. */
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
    let rows: AnalyticsRow[];
    if (this.mode === "ann" && queryEmbedding.length === this.dimension) {
      const admitted = new Set(request.recordIds);
      // No `vertexFilter` is emitted (see the module header), so the partition, the embedder space
      // and the admitted set are all re-checked here. Over-fetching then filtering is the honest
      // cost of not encoding an unverified filter grammar.
      rows = (
        await this.rows(NEPTUNE_ANALYTICS_STATEMENTS.topKByEmbedding, { embedding: queryEmbedding, topK: this.annLimit })
      ).filter((row) => row.partition === this.partition && row.embedderId === space && typeof row.id === "string" && admitted.has(row.id));
    } else {
      rows = await this.rows(NEPTUNE_ANALYTICS_STATEMENTS.fetchVectors, {
        partition: this.partition,
        embedderId: space,
        ids: [...request.recordIds]
      });
    }
    const matches: { id: string; vector: number[] }[] = [];
    for (const row of rows) {
      if (typeof row.id !== "string" || typeof row.exact !== "string") {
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
