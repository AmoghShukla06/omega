import { createHash } from "node:crypto";
import { declareMemoryStoreWriteGate } from "../internal/declare-store-write-gate.js";

import { signAwsRequestV4, type AwsCredentials } from "./aws-sigv4.js";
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
 * AMAZON S3 VECTORS — records and vectors in the `s3vectors` data plane. SaaS only: there is no
 * daemon to `docker run`, so this driver's kit verdict is `KIT-PASS(FAKE)`, proven against the
 * in-process emulator in `memory-s3-vectors-fake.ts` and NEVER conflated with a daemon-proven PASS.
 * The live smoke (`memory-s3-vectors.live.test.ts`) is the only bed that would touch AWS, and it
 * skips visibly without credentials.
 *
 * Wire contract transcribed from the published API reference:
 * https://docs.aws.amazon.com/AmazonS3/latest/API/API_S3VectorBuckets_PutVectors.html (and the
 * sibling QueryVectors / GetVectors / ListVectors / DeleteVectors / GetIndex pages), with limits
 * from https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-vectors-limitations.html and the
 * filterable/non-filterable rules from
 * https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-vectors-metadata-filtering.html
 *
 * ## The one design decision this backend forces, and why it is `open`'s business
 *
 * S3 Vectors splits metadata in two. **Filterable metadata is capped at 2 KB per vector** and
 * **total metadata at 40 KB**; a key becomes non-filterable only by being named in
 * `metadataConfiguration.nonFilterableMetadataKeys` AT INDEX CREATION, and that choice
 * "can't be changed to filterable later". The record JSON and the exact float64 vector are exactly
 * the "large text chunks that would exceed the filterable metadata size limits" the documentation
 * tells you to put there — so `record` and `exact` MUST be non-filterable, and an index provisioned
 * without them is not a mistake this driver can repair at write time. `open` therefore reads
 * `GetIndex` and REFUSES an index whose `nonFilterableMetadataKeys` omits them, rather than
 * discovering it as a 400 on the first record big enough to matter.
 *
 * ## The same law, the same bar
 *
 * `search` loads every record, admits, resolves the legs and calls the identical
 * `searchMemoryRecords` — the backend serves candidates and vectors and NEVER ranks. The record
 * rides as a JSON **string** in non-filterable metadata; the exact float64 vector rides as a JSON
 * **string** beside the native `float32` values, which exist solely to carry the ANN index.
 *
 * ## What is S3-Vectors-specific
 *
 *  - **Two indexes, not two namespaces**: `{prefix}-records` and `{prefix}-vectors`. There is no
 *    namespace concept, and a driver that created indexes would be a provisioning tool wearing a
 *    store's clothes (`memory-pinecone.ts`'s stance, for the same billing reason).
 *  - **Every vector needs `data`**: like Pinecone there is no payload-only shape, so records carry
 *    a constant unit placeholder of the records index's dimension. Unit-first rather than zeros
 *    because the documentation rejects all-zero vectors on a cosine index.
 *  - Vector keys are `s3VectorsVectorKey(embedderId, recordId)` — a 16-hex digest of the embedder
 *    space, `:`, then the record id — so "which records are embedded in THIS space" is a key-prefix
 *    test that needs no metadata read (and therefore no `s3vectors:GetVectors` grant on the list).
 *  - **Distance is `euclidean` or `cosine` only** and is a property of the index, never of a query.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - **The SigV4 signing name `s3vectors` is INFERRED, not quoted.** The user guide states that
 *    "S3 Vectors uses a different service namespace than Amazon S3: the `s3vectors` namespace" and
 *    the endpoints are `s3vectors.<region>.api.aws` with a SigV4 column, but no page states the
 *    signing string itself. It is configurable ({@link S3VectorsFetchClientOptions.signingService})
 *    precisely because it is inferred.
 *  - `x-amz-content-sha256` is SENT. The specification names it as required for Amazon S3 and says
 *    nothing about this namespace; sending and signing an extra `x-amz-*` header is always safe
 *    under SigV4 because the server recomputes from `SignedHeaders`.
 *  - A record whose metadata exceeds 40 KB is REJECTED by the service (documented `400`) and the
 *    error propagates loudly — never truncated.
 *  - Insertion order is a `seq` metadata field assigned by THIS process and re-learned at `open`;
 *    single-writer is the supported deployment.
 *  - No operation log, no blocks, no snapshots: `MemoryStore` + `MemoryVectorSource`.
 */

/** The injectable transport. One call = one data-plane operation; every S3 Vectors operation is
 * `POST /<OperationName>` with a JSON body. Injectable so a deployment brings its own credential
 * chain or proxy, so unit tests can record every request, and so the conformance kit can run
 * against the in-process fake (`memory-s3-vectors-fake.ts`). */
export interface S3VectorsTransport {
  request(operation: string, body: unknown): Promise<unknown>;
  close?(): Promise<void>;
}

/**
 * Options for the default HTTP transport of the Amazon S3 Vectors store, which signs every request with AWS
 * Signature Version 4.
 */
export interface S3VectorsFetchClientOptions {
  /**
   * AWS region of the vector bucket, for example `us-east-1`. It is part of the default host and of the
   * signature.
   */
  readonly region: string;
  /** AWS credentials (access key id, secret, optional session token) that sign every request with SigV4. */
  readonly credentials: AwsCredentials;
  /** Overrides the host. When omitted, the host is `https://s3vectors.<region>.api.aws`. */
  readonly endpoint?: string;
  /**
   * The SigV4 service name. AWS documents `s3vectors` as the service namespace but does not state the signing
   * name, so it is configurable.
   *
   * @default "s3vectors"
   */
  readonly signingService?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The default transport: `fetch` plus this package's own SigV4 signer, no AWS SDK. */
export function createS3VectorsFetchClient(options: S3VectorsFetchClientOptions): S3VectorsTransport {
  const endpoint = (ownField(options, "endpoint") ?? `https://s3vectors.${ownField(options, "region")}.api.aws`).replace(/\/$/, "");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  return {
    async request(operation: string, body: unknown): Promise<unknown> {
      const url = `${endpoint}/${operation}`;
      // The signed bytes and the sent bytes must be the SAME string — a re-serialized body has a
      // different hash and the signature dies.
      const payload = JSON.stringify(body ?? {});
      const signed = signAwsRequestV4({
        method: "POST",
        url,
        headers: { "content-type": "application/json" },
        body: payload,
        region: options.region,
        service: ownField(options, "signingService") ?? "s3vectors",
        credentials: options.credentials,
        contentSha256Header: true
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
        throw new Error(`s3vectors ${operation} -> ${response.status}: ${text.slice(0, 300)}`);
      }
      return parsed;
    }
  };
}

/** Transport, required vector bucket, existing index configuration, and exact/ANN embedding retrieval controls. */
export interface S3VectorsStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Supply either this or `s3Vectors`; with neither, `open` throws. */
  readonly client?: S3VectorsTransport;
  /** Options for the default fetch client. Ignored when {@link client} is supplied. */
  readonly s3Vectors?: S3VectorsFetchClientOptions;
  /** The vector bucket that holds both indexes. Required: there is no default bucket. */
  readonly vectorBucketName: string;
  /**
   * Index-name prefix: the store uses the indexes `<prefix>-records` and `<prefix>-vectors`, which must exist
   * before `open`. AWS allows index names of 3 to 63 characters.
   *
   * @default "omega-memory"
   */
  readonly indexPrefix?: string;
  /**
   * Expected dimension of the vectors index. Optional, because `open` reads it with `GetIndex`; when set,
   * `open` checks it and throws on a mismatch.
   */
  readonly vectorDimensions?: number;
  /**
   * How the embedding leg picks candidates. `exact` reads the stored vector of every record the query may see
   * and scores them all, so results match `InMemoryMemoryStore`. `ann` asks `QueryVectors` for the `annLimit`
   * nearest candidates instead; records outside them get no embedding score, so rankings can differ from
   * `exact`. `ann` runs only when the query embedding has the index's dimension, and falls back to an exact
   * scan otherwise.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact" | "ann";
  /**
   * How many candidates `QueryVectors` returns in `ann` mode (its `topK`). AWS caps `topK` at 10,000. Ignored
   * in `exact` mode.
   *
   * @default 64
   */
  readonly annLimit?: number;
}

/** Documented cap: 500 vectors per PutVectors and per DeleteVectors. */
const WRITE_CHUNK = 500;
/** Documented cap: 100 keys per GetVectors. */
const GET_CHUNK = 100;
/** Documented cap: 1,000 vectors per ListVectors page. */
const LIST_PAGE = 1_000;
/** The metadata keys that MUST be non-filterable, because a record or a vector blows the 2 KB
 * filterable budget on its first real row. */
export const S3_VECTORS_RECORD_BLOB_KEY = "record";
/** Metadata key for the exact vector payload; this key must be configured as non-filterable. */
export const S3_VECTORS_EXACT_BLOB_KEY = "exact";

/** The vectors-index key for one record in one embedder space: 16 hex chars of
 * `sha256(embedderId)`, `:`, the record id. Deterministic, ASCII, far under the documented
 * 1,024-byte key cap, and prefix-testable per space without reading metadata. */
export function s3VectorsVectorKey(embedderId: string, recordId: string): string {
  return `${createHash("sha256").update(embedderId).digest("hex").slice(0, 16)}:${recordId}`;
}

interface S3VectorsOutputVector {
  readonly key?: unknown;
  readonly data?: { float32?: unknown };
  readonly metadata?: Record<string, unknown>;
  readonly distance?: unknown;
}

interface S3VectorsIndexDescription {
  readonly dimension: number;
  readonly nonFilterableMetadataKeys: readonly string[];
}

/** Memory stored in S3 Vectors record/vector indexes with shared ranking and exact or ANN embedding candidates. */
export class S3VectorsMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "s3-vectors";

  private readonly client: S3VectorsTransport;
  private readonly bucket: string;
  private readonly recordsIndex: string;
  private readonly vectorsIndex: string;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  private readonly configuredDimensions: number | undefined;
  /** Learned at `open` from `GetIndex`; every upsert must match. */
  private recordsDimension = 0;
  private vectorsDimension = 0;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: S3VectorsTransport, private readonly options: S3VectorsStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.bucket = options.vectorBucketName;
    const prefix = ownField(options, "indexPrefix") ?? "omega-memory";
    this.recordsIndex = `${prefix}-records`;
    this.vectorsIndex = `${prefix}-vectors`;
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    this.configuredDimensions = options.vectorDimensions;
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

  /** Open against EXISTING indexes: `GetIndex` on both is the reachability check, the dimension
   * source, and the non-filterable-key audit in one pass. Never creates an index — provisioning is
   * the control plane's job, the account owner's bill, and (for the metadata split) irreversible. */
  static async open(options: S3VectorsStoreOptions): Promise<S3VectorsMemoryStore> {
    const client =
      ownField(options, "client") ?? (ownField(options, "s3Vectors") !== undefined ? createS3VectorsFetchClient(ownField(options, "s3Vectors")!) : undefined);
    if (client === undefined) {
      throw new Error("s3vectors: supply either `client` (a transport) or `s3Vectors` ({ region, credentials }) — there is no localhost S3 Vectors");
    }
    if (options.vectorBucketName === undefined || options.vectorBucketName.length === 0) {
      throw new Error("s3vectors: vectorBucketName is required — there is no default vector bucket");
    }
    const store = new S3VectorsMemoryStore(client, options);
    const records = await store.describeIndex(store.recordsIndex, S3_VECTORS_RECORD_BLOB_KEY);
    const vectors = await store.describeIndex(store.vectorsIndex, S3_VECTORS_EXACT_BLOB_KEY);
    store.recordsDimension = records.dimension;
    store.vectorsDimension = vectors.dimension;
    if (store.configuredDimensions !== undefined && store.configuredDimensions !== vectors.dimension) {
      throw new Error(
        `s3vectors: configured vectorDimensions ${store.configuredDimensions} contradicts index ${store.vectorsIndex}'s actual dimension ${vectors.dimension}`
      );
    }
    await store.learnSequence();
    return store;
  }

  /** `GetIndex`, plus the audit that cannot be deferred: a blob key that is FILTERABLE is capped at
   * 2 KB by the service and cannot be made non-filterable after creation, so an index provisioned
   * without it is refused here rather than at the first record big enough to matter. */
  private async describeIndex(indexName: string, blobKey: string): Promise<S3VectorsIndexDescription> {
    const response = (await this.client.request("GetIndex", { vectorBucketName: this.bucket, indexName })) as {
      index?: { dimension?: unknown; metadataConfiguration?: { nonFilterableMetadataKeys?: unknown } };
    };
    const index = response?.index;
    if (index === undefined || typeof index.dimension !== "number" || index.dimension <= 0) {
      throw new Error(`s3vectors: GetIndex reported no dimension for ${indexName} — the index must exist and be created before this store opens`);
    }
    const nonFilterable = Array.isArray(index.metadataConfiguration?.nonFilterableMetadataKeys)
      ? (index.metadataConfiguration.nonFilterableMetadataKeys as unknown[]).filter((key): key is string => typeof key === "string")
      : [];
    if (!nonFilterable.includes(blobKey)) {
      throw new Error(
        `s3vectors: index ${indexName} must be created with "${blobKey}" in metadataConfiguration.nonFilterableMetadataKeys — ` +
          `filterable metadata is capped at 2KB per vector and the setting cannot be changed after creation (found: ${JSON.stringify(nonFilterable)})`
      );
    }
    return { dimension: index.dimension, nonFilterableMetadataKeys: nonFilterable };
  }

  /** The constant vector every RECORD upsert carries, because `data` is required on every vector.
   * Unit basis rather than zeros: the service rejects all-zero vectors on a cosine index. */
  private placeholder(dimension: number): number[] {
    const values = new Array<number>(dimension).fill(0);
    values[0] = 1;
    return values;
  }

  private async learnSequence(): Promise<void> {
    for (const vector of await this.listAll(this.recordsIndex, true)) {
      const metadata = vector.metadata ?? {};
      const id = typeof metadata.id === "string" ? metadata.id : undefined;
      const seq = typeof metadata.seq === "number" ? metadata.seq : undefined;
      if (id !== undefined && seq !== undefined) {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  /** Every vector in an index, via `ListVectors` pagination. */
  private async listAll(indexName: string, returnMetadata: boolean): Promise<S3VectorsOutputVector[]> {
    const out: S3VectorsOutputVector[] = [];
    let token: string | undefined;
    for (;;) {
      const response = (await this.client.request("ListVectors", {
        vectorBucketName: this.bucket,
        indexName,
        maxResults: LIST_PAGE,
        returnData: false,
        returnMetadata,
        ...(token !== undefined ? { nextToken: token } : {})
      })) as { vectors?: S3VectorsOutputVector[]; nextToken?: unknown };
      out.push(...(response?.vectors ?? []));
      const next = response?.nextToken;
      if (typeof next !== "string" || next.length === 0) {
        return out;
      }
      token = next;
    }
  }

  private async getByKeys(indexName: string, keys: readonly string[]): Promise<S3VectorsOutputVector[]> {
    const out: S3VectorsOutputVector[] = [];
    for (let start = 0; start < keys.length; start += GET_CHUNK) {
      const response = (await this.client.request("GetVectors", {
        vectorBucketName: this.bucket,
        indexName,
        keys: keys.slice(start, start + GET_CHUNK),
        returnData: false,
        returnMetadata: true
      })) as { vectors?: S3VectorsOutputVector[] };
      out.push(...(response?.vectors ?? []));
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

  /** Persist a record EXACTLY as given. A record whose metadata exceeds the service's 40 KB cap is
   * REJECTED by the service and the error propagates loudly — never truncated. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.request("PutVectors", {
      vectorBucketName: this.bucket,
      indexName: this.recordsIndex,
      vectors: [
        {
          key: record.id,
          // No payload-only shape exists: the placeholder carries the index's dimension and is
          // never read. The record itself is a STRING in NON-filterable metadata.
          data: { float32: this.placeholder(this.recordsDimension) },
          metadata: { id: record.id, scope: record.scope, seq, [S3_VECTORS_RECORD_BLOB_KEY]: JSON.stringify(record) }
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
    await this.client.request("DeleteVectors", { vectorBucketName: this.bucket, indexName: this.recordsIndex, keys: [id] });
    if (this.embedder !== undefined) {
      await this.client.request("DeleteVectors", {
        vectorBucketName: this.bucket,
        indexName: this.vectorsIndex,
        keys: [s3VectorsVectorKey(this.embedder.id ?? "unknown", id)]
      });
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in S3 Vectors. */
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
    for (const vector of await this.listAll(this.recordsIndex, true)) {
      const metadata = vector.metadata ?? {};
      const blob = metadata[S3_VECTORS_RECORD_BLOB_KEY];
      if (typeof blob !== "string" || typeof metadata.seq !== "number") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(blob);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id === "string" && typeof record.content === "string" && typeof ownField(record, "scope") === "string") {
        rows.push({ seq: metadata.seq, record: record as MemoryRecord });
      }
    }
    // `ListVectors` returns keys in the service's own order — noise. `seq` restores the insertion
    // order the scorer's tie-breaking observes.
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist. The space test
   * is a KEY-PREFIX test, so it needs no metadata read and therefore no `s3vectors:GetVectors`
   * grant on the listing path. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const space = this.embedder.id ?? "unknown";
    const prefix = `${createHash("sha256").update(space).digest("hex").slice(0, 16)}:`;
    const records = await this.loadAll();
    const known = new Set(
      (await this.listAll(this.vectorsIndex, false))
        .map((vector) => (typeof vector.key === "string" ? vector.key : ""))
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
    );
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(this.embedder, missing.map((record) => memoryRecordEmbeddingText(record)), "document");
    const vectors: Record<string, unknown>[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; persisting one would pin
      // a transient outage into every future cosine, durably.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      vectors.push({
        key: s3VectorsVectorKey(space, record.id),
        // The native float32 values are never scored; they are the ANN index and nothing else, so
        // they carry the real vector ONLY when it fits the index's dimension. `exact` is the score
        // input, as a string so nothing can renumber it.
        data: { float32: result.vector.length === this.vectorsDimension ? result.vector : this.placeholder(this.vectorsDimension) },
        metadata: { id: record.id, embedder_id: space, [S3_VECTORS_EXACT_BLOB_KEY]: JSON.stringify(result.vector) }
      });
    }
    for (let start = 0; start < vectors.length; start += WRITE_CHUNK) {
      await this.client.request("PutVectors", {
        vectorBucketName: this.bucket,
        indexName: this.vectorsIndex,
        vectors: vectors.slice(start, start + WRITE_CHUNK)
      });
    }
    return vectors.length;
  }

  /** Serve the embedding leg from S3 Vectors. Declines (⇒ in-process fallback) without an embedder,
   * an admitted set, or a query vector. The admitted-id pushdown is the GET itself: only admitted
   * keys are ever requested, in this embedder's space, with `embedder_id` re-checked from metadata
   * as defense in depth. */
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
    let fetched: S3VectorsOutputVector[];
    if (this.mode === "ann" && queryEmbedding.length === this.vectorsDimension) {
      const response = (await this.client.request("QueryVectors", {
        vectorBucketName: this.bucket,
        indexName: this.vectorsIndex,
        queryVector: { float32: queryEmbedding },
        topK: this.annLimit,
        filter: { $and: [{ embedder_id: { $eq: space } }, { id: { $in: [...request.recordIds] } }] },
        returnMetadata: true,
        returnDistance: true
      })) as { vectors?: S3VectorsOutputVector[] };
      fetched = response?.vectors ?? [];
    } else {
      fetched = await this.getByKeys(this.vectorsIndex, request.recordIds.map((id) => s3VectorsVectorKey(space, id)));
    }
    const matches: { id: string; vector: number[] }[] = [];
    for (const entry of fetched) {
      const metadata = entry.metadata ?? {};
      const blob = metadata[S3_VECTORS_EXACT_BLOB_KEY];
      if (typeof metadata.id !== "string" || typeof blob !== "string" || metadata.embedder_id !== space) {
        continue;
      }
      let vector: unknown;
      try {
        vector = JSON.parse(blob);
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

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
import { sameHostFetch } from "../same-host-fetch.js";
