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
 * AMAZON NEPTUNE DATABASE — records and vectors as nodes behind the cluster's openCypher endpoint.
 * SaaS only (a managed cluster inside a VPC; there is nothing to `docker run`), so this driver's
 * kit verdict is `KIT-PASS(FAKE)`, proven against the in-process emulator in
 * `memory-neptune-fake.ts` and NEVER conflated with a daemon-proven PASS. The live smoke
 * (`memory-neptune.live.test.ts`) is the only bed that would touch a real cluster and skips visibly
 * without credentials.
 *
 * Wire contract transcribed from the published documentation:
 * https://docs.aws.amazon.com/neptune/latest/userguide/access-graph-opencypher-queries.html and
 * https://docs.aws.amazon.com/neptune/latest/userguide/opencypher-parameterized-queries.html
 *
 * ## Two wire facts that shape this module, both counter to the obvious guess
 *
 *  - **There is no documented JSON request body.** The documented and recommended form is
 *    `POST /openCypher` with `application/x-www-form-urlencoded` carrying `query=` and
 *    `parameters=` — and `parameters` is a **JSON string inside a form field**, not a nested JSON
 *    object. (Neptune Analytics is the opposite; see `memory-neptune-analytics.ts`.)
 *  - **A 200 does not mean success.** Responses are chunked, and the documentation states Neptune
 *    returns HTTP 200 first and then appends an error into the body when a query fails mid-stream.
 *    The transport therefore treats a 200 whose body has no `results` array as a FAILURE. This is
 *    a property of the real service that no emulator can prove, so it is stated here rather than
 *    discovered in production.
 *
 * ## Why this is a store and not a graph connector
 *
 * Neptune is a graph database, and mem0 and cognee both list it on their graph-store side. This
 * driver deliberately does NOT re-implement entity extraction over it: the retrieval law, the
 * association graph and the lexical legs live above the backend and are identical for every store,
 * which is the whole claim of the seam. Neptune holds the records and the vectors; the four legs
 * are resolved the same way they are for Postgres, Redis or a file.
 *
 * ## No ANN mode, and that is a property of the product
 *
 * Neptune Database has NO native vector index — vector similarity is Neptune Analytics' feature.
 * So the exact float64 vector is stored as a JSON **string** property and served verbatim, and
 * `retrievalMode: "ann"` is REFUSED at `open` rather than silently degraded to a scan.
 *
 * ## Everything is parameterized, and the label is not a parameter
 *
 * openCypher cannot parameterize a label, so this driver never interpolates one: it uses two FIXED
 * labels (`OmegaMemoryRecord`, `OmegaMemoryVector`) and puts the tenant partition in a
 * `partition` PROPERTY, which is a parameter. Every statement this driver can send is in
 * {@link NEPTUNE_STATEMENTS} — eight of them, all constant strings — so no caller-controlled text
 * ever reaches the query.
 */

/** The injectable transport: one openCypher execution. Injectable so a deployment brings its own
 * credential chain, VPC proxy or IAM role, so unit tests can record every statement, and so the
 * conformance kit can run against the in-process fake (`memory-neptune-fake.ts`). */
export interface NeptuneTransport {
  openCypher(query: string, parameters?: Record<string, unknown>): Promise<{ results?: unknown[] }>;
  close?(): Promise<void>;
}

/**
 * Options for the default HTTP transport of the Neptune Database store, which signs every openCypher request
 * with AWS Signature Version 4.
 */
export interface NeptuneFetchClientOptions {
  /**
   * The cluster endpoint, for example `https://my-cluster.cluster-abc.us-east-1.neptune.amazonaws.com:8182`.
   * Include the port (8182 by default), because it is part of the signed `host` header.
   */
  readonly endpoint: string;
  /** AWS region of the cluster, e.g. `us-east-1`, used in the SigV4 signature. */
  readonly region: string;
  /** AWS credentials (access key id, secret, optional session token) that sign every request with SigV4. */
  readonly credentials: AwsCredentials;
  /**
   * The SigV4 service name.
   *
   * @default "neptune-db"
   */
  readonly signingService?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: `fetch` plus this package's own SigV4 signer, no AWS SDK. */
export function createNeptuneFetchClient(options: NeptuneFetchClientOptions): NeptuneTransport {
  const endpoint = options.endpoint.replace(/\/$/, "");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async openCypher(query: string, parameters?: Record<string, unknown>): Promise<{ results?: unknown[] }> {
      const url = `${endpoint}/openCypher`;
      // Form-urlencoded, with `parameters` as a JSON STRING inside a form field — the documented
      // shape, which is not the shape anyone guesses.
      const form = new URLSearchParams({ query });
      if (parameters !== undefined) {
        form.set("parameters", JSON.stringify(parameters));
      }
      const payload = form.toString();
      const signed = signAwsRequestV4({
        method: "POST",
        url,
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: payload,
        region: options.region,
        service: ownField(options, "signingService") ?? "neptune-db",
        credentials: options.credentials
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
        throw new Error(`neptune openCypher -> ${response.status}: ${text.slice(0, 300)}`);
      }
      // The documented mid-stream failure: 200 first, the error appended afterwards. A driver that
      // trusts the status code alone reads a failed query as an empty result set.
      const envelope = parsed as { results?: unknown } | undefined;
      if (envelope === undefined || !Array.isArray(envelope.results)) {
        throw new Error(`neptune openCypher -> 200 without a results array (the documented mid-stream failure): ${text.slice(0, 300)}`);
      }
      return envelope as { results: unknown[] };
    }
  };
}

/**
 * EVERY statement this driver can send. They are constants, and the only variation is the
 * parameters — openCypher cannot parameterize a label, so nothing caller-controlled is ever
 * interpolated into a query. The fake implements exactly these and rejects anything else, which is
 * what lets it emulate a graph database without being one.
 */
export const NEPTUNE_STATEMENTS = {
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
  knownVectors: "MATCH (v:OmegaMemoryVector {partition: $partition, embedderId: $embedderId}) RETURN v.id AS id",
  fetchVectors:
    "MATCH (v:OmegaMemoryVector {partition: $partition, embedderId: $embedderId}) " +
    "WHERE v.id IN $ids RETURN v.id AS id, v.exact AS exact",
  deleteVector: "MATCH (v:OmegaMemoryVector {partition: $partition, embedderId: $embedderId, id: $id}) DETACH DELETE v"
} as const;

/** Neptune transport, partition, and embedding settings; only exact retrieval is supported. */
export interface NeptuneStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit to build a fetch client from {@link neptune}. */
  readonly client?: NeptuneTransport;
  /** Options for the default fetch client. Ignored when {@link client} is supplied. */
  readonly neptune?: NeptuneFetchClientOptions;
  /**
   * Tenant partition. It is stored as a node property, because a label cannot be a query parameter, so two
   * tenants can share a cluster without seeing each other's records.
   *
   * @default "omega_memory"
   */
  readonly partition?: string;
  /**
   * Only `exact` is supported: the store reads the stored vector of every record the query may see and scores
   * them all. Neptune Database has no vector index, so `open` throws on `"ann"` instead of running a scan under
   * that name.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact";
}

/** Vector rows per `UNWIND` batch — bounded to keep a single statement's parameter payload small. */
const WRITE_CHUNK = 100;

interface NeptuneRow {
  readonly [alias: string]: unknown;
}

/** Neptune Database openCypher-backed memory with shared ranking and exact embedding scans, not ANN. */
export class NeptuneMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "neptune";

  private readonly client: NeptuneTransport;
  private readonly partition: string;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: NeptuneTransport, private readonly options: NeptuneStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.partition = ownField(options, "partition") ?? "omega_memory";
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

  /** Open against an EXISTING cluster: one trivial statement is the reachability check (and, under
   * IAM auth, the authorization check), then learn the seq map. */
  static async open(options: NeptuneStoreOptions = {}): Promise<NeptuneMemoryStore> {
    if (options.retrievalMode !== undefined && options.retrievalMode !== "exact") {
      throw new Error("neptune: Neptune Database has no vector index — only retrievalMode 'exact' exists here; Neptune Analytics is the ANN backend");
    }
    const client = ownField(options, "client") ?? (ownField(options, "neptune") !== undefined ? createNeptuneFetchClient(ownField(options, "neptune")!) : undefined);
    if (client === undefined) {
      throw new Error("neptune: supply either `client` (a transport) or `neptune` ({ endpoint, region, credentials }) — there is no localhost Neptune");
    }
    const store = new NeptuneMemoryStore(client, options);
    await client.openCypher(NEPTUNE_STATEMENTS.ping);
    await store.learnSequence();
    return store;
  }

  private async rows(query: string, parameters?: Record<string, unknown>): Promise<NeptuneRow[]> {
    const response = await this.client.openCypher(query, parameters);
    return (response?.results ?? []) as NeptuneRow[];
  }

  private async learnSequence(): Promise<void> {
    for (const row of await this.rows(NEPTUNE_STATEMENTS.loadRecords, { partition: this.partition })) {
      if (typeof row.id === "string" && typeof row.seq === "number") {
        this.seqById.set(row.id, row.seq);
        this.nextSeq = Math.max(this.nextSeq, row.seq + 1);
      }
    }
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" } {
    return {
      retrievalMode: "exact",
      capabilities: {
        // `MemoryConnectorBackend` has no `graph` member today, and widening a union in the shared
        // `stores/memory.ts` is not a SaaS lane's call while the graph-backends lane is landing Neo4j,
        // FalkorDB and Memgraph in that same file. `external` is the honest existing member for a
        // managed service outside the enumerated engines; a `graph` member, if that lane adds one,
        // is a one-word change here.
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
   * replaced record's original position in the GRAPH rather than in this process, so a second
   * writer cannot reorder the corpus by replacing a record. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const proposed = this.seqById.get(record.id) ?? this.nextSeq;
    const [row] = await this.rows(NEPTUNE_STATEMENTS.upsertRecord, {
      partition: this.partition,
      id: record.id,
      seq: proposed,
      scope: record.scope,
      // A string, not a map — a structured property is the jsonb key-reorder trap over a graph.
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
    await this.rows(NEPTUNE_STATEMENTS.deleteRecord, { partition: this.partition, id });
    if (this.embedder !== undefined) {
      await this.rows(NEPTUNE_STATEMENTS.deleteVector, {
        partition: this.partition,
        embedderId: this.embedder.id ?? "unknown",
        id
      });
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in a graph. */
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
    for (const row of await this.rows(NEPTUNE_STATEMENTS.loadRecords, { partition: this.partition })) {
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
    // The statement carries no ORDER BY: a graph returns matches in its own order, which is not
    // insertion order. `seq` restores the order the scorer's tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record that has no stored vector IN THIS EMBEDDER'S SPACE, and persist. The space
   * is a node property, so another embedder's vectors are simply not matched. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const space = this.embedder.id ?? "unknown";
    const records = await this.loadAll();
    const known = new Set(
      (await this.rows(NEPTUNE_STATEMENTS.knownVectors, { partition: this.partition, embedderId: space }))
        .map((row) => (typeof row.id === "string" ? row.id : ""))
        .filter((id) => id.length > 0)
    );
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(this.embedder, missing.map((record) => memoryRecordEmbeddingText(record)), "document");
    const rows: { id: string; exact: string }[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; persisting one would pin
      // a transient outage into every future cosine, durably.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      rows.push({ id: record.id, exact: JSON.stringify(result.vector) });
    }
    for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
      await this.rows(NEPTUNE_STATEMENTS.upsertVectors, {
        partition: this.partition,
        embedderId: space,
        rows: rows.slice(start, start + WRITE_CHUNK)
      });
    }
    return rows.length;
  }

  /** Serve the embedding leg from Neptune. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector. The admitted-id pushdown is the `WHERE v.id IN $ids` clause. */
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
    const matches: { id: string; vector: number[] }[] = [];
    for (const row of await this.rows(NEPTUNE_STATEMENTS.fetchVectors, {
      partition: this.partition,
      embedderId: space,
      ids: [...request.recordIds]
    })) {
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
