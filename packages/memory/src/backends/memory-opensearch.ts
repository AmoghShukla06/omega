import {
  ElasticMemoryStore,
  createElasticFetchClient,
  type ElasticHttpClient
} from "./memory-elastic.js";
import { declareMemoryStoreWriteGate } from "../internal/declare-store-write-gate.js";
import type {
  MemoryConnectorDescriptor,
  MemoryStore,
  MemoryStoreEmbeddingOptions,
  MemoryStoreMutationOptions, MemoryDeleteOptions, MemoryListOptions, MemoryTenancy
} from "../stores/memory.js";
import type { MemoryVectorSearchRequest, MemoryVectorSearchResponse, MemoryVectorSource } from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

/**
 * THE SEVENTH EXTERNAL MEMORY BACKEND: OpenSearch — the 2021 fork of Elasticsearch 7.10 that AWS
 * OpenSearch Service runs, and a SEPARATE entry on mem0's list (`mem0/vector_stores/opensearch.py`,
 * distinct from `elasticsearch.py`).
 *
 * ## What this module is, said plainly
 *
 * A DELEGATING driver, not a fork: every byte on the wire comes from `ElasticMemoryStore`'s `exact`
 * path, which uses only the ES 7.10-era REST surface OpenSearch inherited and still serves —
 * `PUT /{index}` with mappings, `_bulk` ndjson, `_search` with `sort`/`search_after`/`terms`/
 * `bool.filter`, `DELETE /{index}/_doc/{id}`, `_delete_by_query`. The Valkey precedent showed that
 * a compatible server can be counted through an unmodified driver; OpenSearch gets its own module
 * because, unlike Valkey, the deltas are real and each one is enforced here rather than discovered
 * in production:
 *
 *  - **Distribution check (the version delta).** `open` reads `GET /` FIRST and refuses any server
 *    whose `version.distribution` is not `"opensearch"` (ES has no such field; OpenSearch 1.x+
 *    always sends it). A driver named "opensearch" that silently ran against Elasticsearch — or an
 *    "elasticsearch" URL that was quietly OpenSearch — would make every version-specific claim in
 *    either module unfalsifiable.
 *  - **Auth surface (the auth delta).** HTTP Basic only, the scheme OpenSearch's security plugin
 *    actually accepts. Elastic Cloud's `Authorization: ApiKey …` header is NOT offered because
 *    OpenSearch rejects it; an options type that carried a dead `apiKey` field would be a knob that
 *    configures nothing, which this program treats as a defect (`OMEGA_AGENT_LOOP_ORGANS` taught
 *    that lesson).
 *  - **Exact-only (the honest refusal).** OpenSearch ANN is a `knn_vector` mapping plus a `knn`
 *    query clause — a genuinely different wire shape from ES 8's top-level `knn` search section, so
 *    the ES driver's `ann` mode does not port and is not offered. There is no `retrievalMode`
 *    option here at all: scores always come from the byte-identical `exact` strings, which is the
 *    arm every equivalence claim in this program rests on anyway.
 *
 * Index shape, sequence stance, `refresh=true` writes, `search_after` paging, stale-vector
 * deletion across embedder spaces: all inherited verbatim — `memory-elastic.ts` documents each.
 * `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason
 * `memory-pgvector.ts` states.
 *
 * The equivalence evidence lives in `memory-opensearch.docker.test.ts`: the conformance kit against
 * a REAL OpenSearch daemon, reachability-gated with an honest named skip.
 */

/** Options for `createOpenSearchFetchClient`, the default HTTP transport of `OpenSearchMemoryStore`. */
export interface OpenSearchFetchClientOptions {
  /** Base URL of the server.
   *
   * @default "http://127.0.0.1:9200" */
  readonly url?: string;
  /** User name for HTTP Basic authentication, such as the security plugin's `admin` user or any
   * internal user. Basic is sent only when `password` is set too; it is the only scheme offered,
   * because OpenSearch rejects the `ApiKey` header that Elasticsearch accepts. */
  readonly username?: string;
  /** Password for HTTP Basic authentication, used only when `username` is set too. */
  readonly password?: string;
  /** `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The same injectable-fetch transport as the ES driver, built WITHOUT the ES-only `apiKey` arm. */
export function createOpenSearchFetchClient(options: OpenSearchFetchClientOptions = {}): ElasticHttpClient {
  return createElasticFetchClient({
    ...(ownField(options, "url") !== undefined ? { url: ownField(options, "url")! } : {}),
    ...(ownField(options, "username") !== undefined ? { username: ownField(options, "username")! } : {}),
    ...(ownField(options, "password") !== undefined ? { password: ownField(options, "password")! } : {}),
    ...(ownField(options, "fetch") !== undefined ? { fetch: ownField(options, "fetch")! } : {})
  });
}

/** Read `GET /` and refuse anything that is not OpenSearch. Returns the server's version number so
 * the caller can report WHICH OpenSearch answered. Exported for the docker suite's own
 * which-server-answered assertion (the Valkey lesson: the claim rests on which server answered). */
export async function assertOpenSearchDistribution(client: ElasticHttpClient): Promise<string> {
  const root = (await client.request("GET", "/")) as
    | { version?: { distribution?: unknown; number?: unknown } }
    | undefined;
  const distribution = root?.version?.distribution;
  if (distribution !== "opensearch") {
    throw new Error(
      `expected an OpenSearch server (version.distribution === "opensearch") and got ${
        distribution === undefined ? "a server without a distribution field — Elasticsearch, most likely" : JSON.stringify(distribution)
      }; point OpenSearchMemoryStore at OpenSearch, or use ElasticMemoryStore for Elasticsearch`
    );
  }
  const number = root?.version?.number;
  return typeof number === "string" ? number : "unknown";
}

/**
 * Options for `OpenSearchMemoryStore.open`. The store supports exact retrieval only. `open` checks that the
 * server is OpenSearch, then creates two indices, `<indexPrefix>_records` and `<indexPrefix>_vectors`, each
 * with one shard and no replicas, unless they already exist; create them yourself first when you need other
 * settings.
 */
export interface OpenSearchStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit it to build a fetch client from `opensearch`. */
  readonly client?: ElasticHttpClient;
  /** Options for the default fetch client. Ignored when `client` is supplied. */
  readonly opensearch?: OpenSearchFetchClientOptions;
  /** Index prefix. It is validated and lowercased by the same rule as the Elasticsearch store, which
   * is also OpenSearch's rule for index names.
   *
   * @default "omega_memory" */
  readonly indexPrefix?: string;
}

/** OpenSearch-checked wrapper around ElasticMemoryStore, forcing exact retrieval when opened. */
export class OpenSearchMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "opensearch";
  /** The `version.number` the open-time distribution check read — e.g. `2.19.0-SNAPSHOT`. */
  readonly serverVersion: string;

  private constructor(
    private readonly inner: ElasticMemoryStore,
    serverVersion: string,
    readonly tenancy: MemoryTenancy = inner.tenancy) {
    this.serverVersion = serverVersion;
  }

  static async open(options: OpenSearchStoreOptions = {}): Promise<OpenSearchMemoryStore> {
    const client = ownField(options, "client") ?? createOpenSearchFetchClient(ownField(options, "opensearch") ?? {});
    // BEFORE any index is created: an index minted on the wrong server is a side effect the
    // refusal below could not undo.
    const serverVersion = await assertOpenSearchDistribution(client);
    const { client: _client, opensearch: _opensearch } = options;
    void _client;
    void _opensearch;
    const shared: MemoryStoreEmbeddingOptions = {};
    for (const key of Reflect.ownKeys(options)) {
      // This backend ignores the local-store envelope option, without ever reading it.
      if (key === "client" || key === "opensearch" || key === "sourceTimeEnvelope") continue;
      if (Object.getOwnPropertyDescriptor(options, key)?.enumerable !== true) continue;
      const data = Object.create(null) as PropertyDescriptor;
      data.value = Reflect.get(options, key);
      data.enumerable = true;
      data.writable = true;
      data.configurable = true;
      Object.defineProperty(shared, key, data);
    }
    const inner = await ElasticMemoryStore.open({ ...shared, client, retrievalMode: "exact" });
    const store = new OpenSearchMemoryStore(inner, serverVersion);
    const innerFindLive = (inner as unknown as Record<symbol, unknown>)[Symbol.for("omega.memory.findLive")];
    if (typeof innerFindLive === "function") {
      Object.defineProperty(
        store,
        Symbol.for("omega.memory.findLive"),
        Object.assign(Object.create(null), {
          value: (query: unknown) => (innerFindLive as (q: unknown) => Promise<MemoryRecord[]>).call(inner, query),
          configurable: true
        })
      );
    }
    declareMemoryStoreWriteGate(store, shared.writeGate);
    return store;
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" } {
    return { ...this.inner.describe(), retrievalMode: "exact" };
  }

  put(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">, opts?: MemoryStoreMutationOptions): Promise<MemoryRecord> {
    return this.inner.put(record, opts);
  }

  /** Verbatim replay — the surface `seedMemoryStoreExact` (and therefore the kit) requires. */
  putExact(record: MemoryRecord): Promise<MemoryRecord> {
    return this.inner.putExact(record);
  }

  list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    return this.inner.list(scope, options);
  }

  delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    return this.inner.delete(id, opts);
  }

  search(query: MemoryQuery): Promise<MemorySearchResult[]> {
    return this.inner.search(query);
  }

  indexVectors(): Promise<number> {
    return this.inner.indexVectors();
  }

  /** The embedding leg served from OpenSearch — delegated, because a wrapper that forgot this
   * method would silently demote the store from `MemoryVectorSource` and the CLAMP world with it. */
  vectorSearch(request: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> {
    return this.inner.vectorSearch(request);
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}
import { ownField } from "../internal/own-fields.js";
