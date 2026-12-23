import { createHash } from "node:crypto";
import { createId } from "./id.js";
import { ownJsonCopy } from "./own-fields.js";
import { compileFilterPredicate, toQdrantFilter, whereExpression, type QdrantFilter } from "./metadata-filters.js";
import type { Doc, MmrSearchOptions, VectorStore, VectorStoreFilter } from "./vector-store.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";
import { isWorkflowStateValue } from "./workflow-validation.js";

type Embedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
type Distance = "Cosine" | "Euclid" | "Dot";
type Operation = "initialize" | "add" | "delete" | "search";
type ErrorCode = "http_error" | "network_error" | "aborted" | "timeout" | "invalid_response" | "embedding_error";
type Candidate = { doc: Doc & { id: string }; score: number; vector: number[] };
type Condition = { key: string; match: { value: string | number | boolean } };

/** Configuration for one Qdrant collection reached over its REST API. */
export interface QdrantVectorStoreOptions {
  /** Base URL of the Qdrant REST API, such as `http://localhost:6333`; http or https, no query or fragment. */
  url: string;
  /** Sent only in the `api-key` header, never in a URL or an error. */
  apiKey?: string;
  /** Collection that holds this store's points. */
  collectionName: string;
  /** Batch embedder with an own embedBatch method and positive integral dimensions. */
  embedder: Embedder;
  /** Distance the collection is created with. Defaults to Cosine; public scores are always cosine similarities. */
  distance?: Distance;
  /** Lazily create the collection on first use, tolerating one that already exists; defaults to true. */
  createCollection?: boolean;
  /** Defaults to true: every search is exact (`params.exact`). `false` opts into approximate HNSW search. */
  exact?: boolean;
  /** HNSW beam width (`params.hnsw_ef`) for approximate search; a positive safe integer, ignored when exact. */
  hnswEf?: number;
  /**
   * Points per upsert request; a positive safe integer, defaults to 256. A larger batch is sent as
   * ordered requests, each atomic on its own: if one fails, earlier chunks stay written.
   */
  batchSize?: number;
  /** Fetch implementation, captured when the store is built. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Per-request timeout in milliseconds, at most 2147483647; defaults to 30000, and zero disables it. */
  timeoutMs?: number;
  /** Aborts every in-flight and later request of this store. */
  signal?: AbortSignal;
}

/** Payload-free failure: no URL, API key, request or response body, document or query text, or cause. */
export class QdrantVectorStoreError extends Error {
  /** Operation that failed. */
  readonly operation: Operation;
  /** Stable reason for the failure. */
  readonly code: ErrorCode;
  /** HTTP status of the failing response; undefined when no response arrived. */
  readonly status: number | undefined;

  /** Construct a redacted failure; a status outside 100-599 is not retained. */
  constructor(operation: Operation, status?: number, code: ErrorCode = status === undefined ? "network_error" : "http_error") {
    super(`Qdrant vector store ${operation} failed.`);
    this.name = "QdrantVectorStoreError";
    this.operation = operation;
    this.code = code;
    this.status = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  }
}

function record(x: unknown): x is Record<string, unknown> { return x !== null && typeof x === "object" && !Array.isArray(x); }
function own(value: unknown, key: PropertyKey): unknown {
  return value !== null && (typeof value === "object" || typeof value === "function") && Object.hasOwn(value, key)
    ? (value as Record<PropertyKey, unknown>)[key]
    : undefined;
}
function dense(array: unknown): unknown[] {
  if (!Array.isArray(array)) throw new TypeError("Expected an array");
  return Array.from({ length: array.length }, (_, i) => {
    if (!Object.hasOwn(array, i)) throw new TypeError("Expected a dense array");
    return array[i] as unknown;
  });
}
function count(n: unknown, label: string): number {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new TypeError(`${label} must be a nonnegative safe integer`);
  return n;
}
function id(value: unknown): string {
  if (typeof value !== "string" || !value.length) throw new TypeError("ids must be nonempty strings");
  return value;
}
function bool(value: unknown, fallback: boolean, label: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`${label} must be boolean`);
  return value;
}
// Scale first so finite inputs near either end of float64 keep their direction.
function unit(v: number[]): number[] {
  const scale = v.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
  if (!scale) return v;
  const scaled = v.map(x => x / scale), norm = Math.sqrt(scaled.reduce((s, x) => s + x * x, 0));
  return scaled.map(x => x / norm);
}
function coordinates(raw: unknown, dims: number): number[] {
  const v = dense(raw);
  if (v.length !== dims) throw new TypeError("Embedding dimensions do not match embedder.dimensions");
  return v.map(x => {
    if (typeof x !== "number" || !Number.isFinite(x)) throw new TypeError("Embedding coordinates must be finite numbers");
    return x;
  });
}
function clamp(v: number): number { return Math.min(1, Math.max(-1, v)) || 0; }
function cosine(a: number[], b: number[]): number { return clamp(a.reduce((s, x, i) => s + x * b[i]!, 0)); }
function metadata(raw: unknown): Record<string, unknown> {
  if (!record(raw)) throw new TypeError("document.metadata must be an object");
  try {
    const copy = structuredClone(raw);
    if (isWorkflowStateValue(copy)) return copy as Record<string, unknown>;
  } catch { /* Do not expose caller data in the error. */ }
  throw new TypeError("document.metadata must be a JSON object");
}

// RFC 9562 name-based UUID (version 5, SHA-1). The namespace is this store's own:
// uuidv5(NAMESPACE_URL, "https://omega.dev/ns/qdrant-vector-store").
const NAMESPACE_URL = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
function uuidv5(name: string, namespace: string): string {
  const bytes = createHash("sha1").update(Buffer.from(namespace.replaceAll("-", ""), "hex")).update(name, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const NAMESPACE = uuidv5("https://omega.dev/ns/qdrant-vector-store", NAMESPACE_URL);
/**
 * The Qdrant point id QdrantVectorStore uses for a document id: a deterministic UUIDv5 in the store's
 * own namespace. Distinct from @omega/memory's `qdrantPointId`, which ids memory records.
 */
export function qdrantDocumentPointId(documentId: string): string { return uuidv5(id(documentId), NAMESPACE); }

/** The largest page one search request asks for; larger k and fetchK values page with offset. */
const MAX_PAGE = 1024;
/** Every search excludes points without a docId payload: points this store did not write. */
const WRITTEN_BY_STORE = { is_empty: { key: "docId" } } as const;

type Filter = { predicate?: (doc: Doc) => boolean; must?: Condition[]; pushed?: QdrantFilter; impossible?: boolean };
// Qdrant's `match` also matches an element of an array value, and cannot express null or a
// non-integral number, so it only narrows the candidates: every hit is rechecked with ===.
function filterOf(filter: unknown): Filter {
  if (filter === undefined) return {};
  if (typeof filter === "function") return { predicate: doc => Boolean(Reflect.apply(filter, undefined, [structuredClone(doc)])) };
  if (!record(filter)) throw new TypeError("filter must be a plain object or function");
  const prototype: unknown = Object.getPrototypeOf(filter);
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError("filter must be a plain object or function");
  const expression = whereExpression(filter);
  if (expression !== undefined) {
    // Qdrant narrows; the predicate rechecks every hit, so a store that ignores part of it cannot widen results.
    const pushed = toQdrantFilter(expression);
    return { predicate: compileFilterPredicate(expression), ...(Object.keys(pushed).length ? { pushed } : {}) };
  }
  const fields = Object.keys(filter).map(key => [key, own(filter, key)] as const);
  const must: Condition[] = [];
  for (const [key, value] of fields) {
    // Stored metadata is detached JSON: it never strictly equals an object or a non-JSON primitive.
    if (!(value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))) return { impossible: true };
    if (value !== null && (typeof value !== "number" || Number.isSafeInteger(value)) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      must.push({ key: `metadata.${key}`, match: { value } });
    }
  }
  const predicate = (doc: Doc) => fields.every(([key, expected]) => Object.hasOwn(doc.metadata, key) && own(doc.metadata, key) === expected);
  return { predicate, must };
}

/**
 * Vector search in a Qdrant collection over its REST API. Each document becomes one point whose id
 * is a UUIDv5 of the document id ({@link qdrantDocumentPointId}); the payload holds `pageContent`, `metadata`
 * and the original `docId`. Metadata must round-trip as a JSON object.
 *
 * Searches are exact by default (`params.exact: true`); `exact: false` opts into HNSW, whose
 * ranking and pages are approximate. Public scores are cosine similarities in [-1, 1]: with Cosine
 * the score Qdrant returns, clamped; with Euclid or Dot the cosine of the query and the returned
 * point vectors (zero vectors score zero), while ranking stays Qdrant's. Ties keep Qdrant's order.
 *
 * Object filters are sent as a Qdrant `must` filter on `metadata.<key>` (for identifier keys with a
 * string, boolean or safe-integer value) and every hit is rechecked locally with strict own-field
 * equality. A `{ where }` expression is translated with `toQdrantFilter` into a nested filter and every
 * hit is rechecked with the same expression. Predicate filters run locally. Every search also excludes points with no `docId`
 * payload (`must_not` `is_empty`), and skips any other point this store could not have written,
 * such as one whose id is not the UUIDv5 of its `docId`, so a shared collection never fails a search.
 * A request asks for at most 1024 points; searches page with `offset` until k hits pass or Qdrant
 * runs out, and pages are separate reads, not a snapshot. Upserts go in ordered requests of
 * `batchSize` points, each atomic on its own. Embeddings and dimensions are validated before any
 * request. The caller owns the Qdrant deployment.
 */
export class QdrantVectorStore implements VectorStore {
  private readonly send: typeof fetch;
  private readonly embed: Embedder["embedBatch"];
  private readonly dims: number;
  private readonly base: string;
  private readonly distance: Distance;
  private readonly create: boolean;
  private readonly params: { exact: boolean; hnsw_ef?: number };
  // An ECMAScript private field: the API key never shows in util.inspect or JSON.stringify of the store.
  readonly #headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly batchSize: number;
  private readonly signal: AbortSignal | undefined;
  private initializing?: Promise<void> | undefined;

  /** Capture fetch and the embedder method and validate every option before any request. */
  constructor(options: QdrantVectorStoreOptions) {
    if (!record(options)) throw new TypeError("options must be an object");
    const embedder = own(options, "embedder");
    const embed = own(embedder, "embedBatch");
    if (typeof embed !== "function") throw new TypeError("embedder.embedBatch must be an own function");
    this.embed = (texts, kind) => Reflect.apply(embed, embedder, [texts, kind]);
    this.dims = count(own(embedder, "dimensions"), "dimensions");
    if (!this.dims) throw new TypeError("dimensions must be positive");
    const fetchOption = own(options, "fetch") ?? globalThis.fetch;
    if (typeof fetchOption !== "function") throw new TypeError("fetch must be a function");
    this.send = sameHostFetch(sendsAsIs(((input, init) => Reflect.apply(fetchOption, undefined, [input, init])) as typeof fetch, fetchOption));
    const url = own(options, "url");
    let parsed: URL;
    try { parsed = new URL(typeof url === "string" ? url : ""); } catch { throw new TypeError("url must be an absolute http or https URL"); }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.search || parsed.hash || parsed.username || parsed.password) {
      throw new TypeError("url must be an http or https URL without credentials, query or fragment");
    }
    const name = own(options, "collectionName");
    if (typeof name !== "string" || !name.length || name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(name) || /^\.+$/.test(name)) {
      throw new TypeError("collectionName must be a name of at most 255 characters, without slashes and not only dots");
    }
    this.base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}/collections/${encodeURIComponent(name)}`;
    const distance = own(options, "distance") ?? "Cosine";
    if (distance !== "Cosine" && distance !== "Euclid" && distance !== "Dot") throw new TypeError("distance must be Cosine, Euclid or Dot");
    this.distance = distance;
    this.create = bool(own(options, "createCollection"), true, "createCollection");
    const exact = bool(own(options, "exact"), true, "exact");
    const ef = own(options, "hnswEf");
    if (ef !== undefined && (count(ef, "hnswEf") === 0)) throw new TypeError("hnswEf must be positive");
    this.params = exact || ef === undefined ? { exact } : { exact, hnsw_ef: ef as number };
    const apiKey = own(options, "apiKey");
    if (apiKey !== undefined && (typeof apiKey !== "string" || !apiKey.length || /[\r\n]/.test(apiKey))) throw new TypeError("apiKey must be a nonempty single-line string");
    this.#headers = { "content-type": "application/json", ...(apiKey === undefined ? {} : { "api-key": apiKey }) };
    const timeout = own(options, "timeoutMs");
    this.timeoutMs = timeout === undefined ? 30_000 : count(timeout, "timeoutMs");
    // Node clamps a longer timer to 1 ms, which would abort every request at once.
    if (this.timeoutMs > 2_147_483_647) throw new TypeError("timeoutMs must be at most 2147483647");
    const batchSize = own(options, "batchSize");
    this.batchSize = batchSize === undefined ? 256 : count(batchSize, "batchSize");
    if (!this.batchSize) throw new TypeError("batchSize must be positive");
    const signal = own(options, "signal");
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError("signal must be an AbortSignal");
    this.signal = signal;
  }

  /** Send one JSON request; resolve to the parsed body, or undefined for a tolerated status. */
  private async request(operation: Operation, method: string, path: string, body: unknown, tolerate?: (status: number, json: unknown) => boolean): Promise<unknown> {
    const signals = [this.signal, this.timeoutMs > 0 ? AbortSignal.timeout(this.timeoutMs) : undefined].filter((s): s is AbortSignal => s !== undefined);
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    const reason = (): ErrorCode | undefined => this.signal?.aborted ? "aborted" : signal?.aborted ? "timeout" : undefined;
    const aborted = reason();
    if (aborted) throw new QdrantVectorStoreError(operation, undefined, aborted);
    let response: Response;
    try {
      response = await this.send(`${this.base}${path}`, { method, headers: { ...this.#headers }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
    } catch (error) {
      throw withRedirectReason(new QdrantVectorStoreError(operation, undefined, reason() ?? "network_error"), error);
    }
    let status: unknown, json: unknown;
    try {
      status = response.status;
      json = await response.json();
    } catch {
      const late = reason();
      if (late) throw new QdrantVectorStoreError(operation, undefined, late);
      json = undefined;
    }
    if (typeof status !== "number") throw new QdrantVectorStoreError(operation, undefined, "invalid_response");
    if (status >= 200 && status < 300) {
      if (json === undefined) throw new QdrantVectorStoreError(operation, status, "invalid_response");
      return json;
    }
    if (tolerate?.(status, json)) return undefined;
    throw new QdrantVectorStoreError(operation, status);
  }

  private async ready(): Promise<void> {
    if (!this.create) return;
    this.initializing ??= (async () => {
      await this.request("initialize", "PUT", "", { vectors: { size: this.dims, distance: this.distance } }, (status, json) => {
        if (status === 409) return true;
        const error = own(own(json, "status"), "error");
        return status === 400 && typeof error === "string" && /already exists/i.test(error);
      });
    })().catch((error: unknown) => { this.initializing = undefined; throw error; });
    await this.initializing;
  }

  private async vectors(texts: string[], kind: "document" | "query"): Promise<number[][]> {
    let raw: unknown;
    try { raw = await this.embed(texts, kind); }
    catch { throw new QdrantVectorStoreError(kind === "document" ? "add" : "search", undefined, "embedding_error"); }
    const batch = dense(raw);
    if (batch.length !== texts.length) throw new TypeError("embedding batch count does not match input count");
    return batch.map(v => coordinates(v, this.dims));
  }

  /**
   * Embed a batch and upsert it in ordered requests of at most batchSize points; explicit ids take
   * precedence, the last duplicate wins in its first position, and the ids keep input order.
   */
  async addDocuments(docs: Doc[], options: { ids?: string[] } = {}): Promise<string[]> {
    if (!record(options)) throw new TypeError("options must be an object");
    const inputs = dense(docs), supplied = own(options, "ids");
    const ids = supplied === undefined ? undefined : dense(supplied).map(id);
    if (ids && ids.length !== inputs.length) throw new TypeError("ids must match document count");
    const snapshots = inputs.map((doc, i) => {
      if (!record(doc)) throw new TypeError("document must be an object");
      const content = own(doc, "pageContent");
      if (typeof content !== "string") throw new TypeError("document.pageContent must be a string");
      const key = ids ? ids[i]! : own(doc, "id");
      return { key: key === undefined ? createId("doc") : id(key), content, metadata: metadata(own(doc, "metadata")) };
    });
    if (!snapshots.length) return [];
    const vectors = await this.vectors(snapshots.map(d => d.content), "document");
    const unique = new Map(snapshots.map((d, i) => [d.key, i]));
    const points = Array.from(unique.values(), i => {
      const d = snapshots[i]!;
      return { id: qdrantDocumentPointId(d.key), vector: this.distance === "Cosine" ? unit(vectors[i]!) : vectors[i]!, payload: { pageContent: d.content, metadata: ownJsonCopy(d.metadata), docId: d.key } };
    });
    await this.ready();
    for (let start = 0; start < points.length; start += this.batchSize) {
      await this.request("add", "PUT", "/points?wait=true", { points: points.slice(start, start + this.batchSize) });
    }
    return snapshots.map(d => d.key);
  }

  /** Delete these document ids; unknown ids are ignored and an empty request sends nothing. */
  async delete(ids: string[]): Promise<void> {
    const keys = dense(ids).map(id);
    if (!keys.length) return;
    await this.ready();
    await this.request("delete", "POST", "/points/delete?wait=true", { points: [...new Set(keys)].map(qdrantDocumentPointId) });
  }

  /** Return up to k documents (default four) in Qdrant's ranking. */
  async similaritySearch(query: string, k = 4, filter?: VectorStoreFilter): Promise<Doc[]> {
    return (await this.similaritySearchWithScore(query, k, filter)).map(([doc]) => doc);
  }

  /** Return detached documents with cosine similarity in [-1, 1], or zero for a zero vector. */
  async similaritySearchWithScore(query: string, k = 4, filter?: VectorStoreFilter): Promise<[Doc, number][]> {
    return (await this.rank(query, count(k, "k"), filter, false)).map(({ doc, score }) => [doc, score]);
  }

  /**
   * Fetch at most fetchK candidates (default 20) with their vectors; select the most relevant first,
   * then maximize lambda * relevance minus (1 - lambda) * maximum cosine to a selection. Ties keep Qdrant's order.
   */
  async maxMarginalRelevanceSearch(query: string, options: MmrSearchOptions): Promise<Doc[]> {
    if (!record(options)) throw new TypeError("options must be an object");
    const k = count(own(options, "k"), "k"), fetchK = count(own(options, "fetchK") ?? 20, "fetchK"), lambda = own(options, "lambda") ?? 0.5;
    if (typeof lambda !== "number" || !Number.isFinite(lambda) || lambda < 0 || lambda > 1) throw new TypeError("lambda must be a finite number in [0, 1]");
    const pool = await this.rank(query, k ? fetchK : 0, own(options, "filter"), true);
    if (!pool.length) return [];
    const first = pool.reduce((best, c, i) => c.score > pool[best]!.score ? i : best, 0);
    const selected = pool.splice(first, 1), redundancy = pool.map(() => -Infinity);
    while (selected.length < k && pool.length) {
      const latest = selected[selected.length - 1]!.vector;
      let best = 0, max = -Infinity;
      for (let i = 0; i < pool.length; i++) {
        redundancy[i] = Math.max(redundancy[i]!, cosine(pool[i]!.vector, latest));
        const value = lambda * pool[i]!.score - (1 - lambda) * redundancy[i]!;
        if (value > max) { best = i; max = value; }
      }
      selected.push(pool.splice(best, 1)[0]!); redundancy.splice(best, 1);
    }
    return selected.map(c => c.doc);
  }

  private async rank(query: string, limit: number, filter: unknown, withVectors: boolean): Promise<Candidate[]> {
    if (typeof query !== "string") throw new TypeError("query must be a string");
    const { predicate, must, pushed, impossible } = filterOf(filter);
    if (!limit || impossible) return [];
    const raw = (await this.vectors([query], "query"))[0]!, q = unit(raw);
    const vectors = withVectors || this.distance !== "Cosine";
    const pageSize = Math.min(MAX_PAGE, predicate ? (must?.length || pushed ? 1 : 4) * limit : limit);
    const where = { ...(must?.length ? { must } : pushed ? { must: [pushed] } : {}), must_not: [WRITTEN_BY_STORE] };
    await this.ready();
    const accepted: Candidate[] = [], seen = new Set<string>();
    for (let offset = 0; ; offset += pageSize) {
      const body = {
        vector: this.distance === "Cosine" ? q : raw, limit: pageSize, ...(offset ? { offset } : {}),
        filter: where, with_payload: true, with_vector: vectors, params: this.params
      };
      const { size, page } = this.decode(await this.request("search", "POST", "/points/search", body), q, vectors);
      if (size > pageSize) throw new QdrantVectorStoreError("search", undefined, "invalid_response");
      for (const candidate of page) {
        if (seen.has(candidate.doc.id)) continue;
        seen.add(candidate.doc.id);
        if (!predicate || predicate(candidate.doc)) accepted.push(candidate);
        if (accepted.length === limit) return accepted;
      }
      // A full page may hide more matches behind rejected or skipped points.
      if (size < pageSize) return accepted;
    }
  }

  // A point this store did not write (no docId, a foreign id, a malformed payload or vector) is
  // skipped rather than failing the search; only a malformed response envelope is an error.
  private decode(json: unknown, q: number[], vectors: boolean): { size: number; page: Candidate[] } {
    let points: unknown[];
    try { points = dense(own(json, "result")); } catch { throw new QdrantVectorStoreError("search", undefined, "invalid_response"); }
    const page: Candidate[] = [];
    for (const point of points) {
      try {
        const payload = own(point, "payload"), key = id(own(payload, "docId")), content = own(payload, "pageContent"), score = own(point, "score");
        if (own(point, "id") !== qdrantDocumentPointId(key) || typeof content !== "string" || typeof score !== "number" || !Number.isFinite(score)) throw new Error();
        const doc = { id: key, pageContent: content, metadata: metadata(own(payload, "metadata")) };
        const vector = vectors ? unit(coordinates(own(point, "vector"), this.dims)) : [];
        page.push({ doc, vector, score: this.distance === "Cosine" ? clamp(score) : cosine(q, vector) });
      } catch { /* Not one of this store's points. */ }
    }
    return { size: points.length, page };
  }
}
import { sameHostFetch, sendsAsIs, withRedirectReason } from "./same-host-fetch.js";
