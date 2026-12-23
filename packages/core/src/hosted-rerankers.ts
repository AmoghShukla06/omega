import type { DocumentCompressor, RetrieverDocument } from "./compression-retriever.js";
import { nativeRequestSignal, untilAborted } from "./native-provider-support.js";
import { ownCopy, ownField, setOwn } from "./own-fields.js";

/** Hosted rerank vendors supported by this module. */
export type HostedRerankProvider = "voyage" | "jina" | "pinecone";

/**
 * Why a hosted rerank call failed.
 * - `invalid_input`: the documents could not be sent (unreadable, or more than the vendor accepts in one request).
 * - `http_error`: the vendor answered with an unsuccessful status.
 * - `request_failed`: the request could not be completed.
 * - `invalid_response`: the answer was not a valid ranking of the supplied documents.
 */
export type HostedRerankErrorCode = "invalid_input" | "http_error" | "request_failed" | "invalid_response";

/** A hosted rerank failure; carries the vendor, a code and an HTTP status, never a URL, body, query, document, key or cause. */
export class HostedRerankError extends Error {
  /** Vendor that was called. */
  declare readonly provider: HostedRerankProvider;
  /** Failure category. */
  declare readonly code: HostedRerankErrorCode;
  /** HTTP status for an unsuccessful response, when available. */
  readonly status?: number;
  /** Construct a payload-free failure. */
  constructor(provider: HostedRerankProvider, code: HostedRerankErrorCode, status?: number) {
    super(typeof status === "number" ? `${provider} rerank failed (${code}, HTTP ${status})` : `${provider} rerank failed (${code})`);
    this.name = "HostedRerankError";
    setOwn(this, "provider", provider);
    setOwn(this, "code", code);
    if (typeof status === "number") setOwn(this, "status", status);
  }
}

interface CommonOptions {
  /** Credential sent only in the request's authentication header. */
  readonly apiKey: string;
  /** Rerank model. Each factory documents its default. */
  readonly model?: string;
  /** API root without a query, fragment or credentials. Must be https, or http for a loopback host. */
  readonly baseUrl?: string;
  /** Maximum documents returned, in relevance order. Defaults to 3; zero skips the request. */
  readonly topN?: number;
  /** HTTP transport; defaults to global fetch. Its receiver is preserved when supplied as a method. */
  readonly fetch?: typeof fetch;
  /** Cancel outstanding and future requests from this compressor. */
  readonly signal?: AbortSignal;
  /** Per-request deadline in milliseconds (at most 2³¹−1). Defaults to 30 seconds; zero disables it. */
  readonly timeoutMs?: number;
}

/**
 * Settings for the Voyage AI rerank endpoint (https://docs.voyageai.com/reference/reranker-api).
 * Sends `Authorization: Bearer <apiKey>`; at most 1,000 documents per request; default model `rerank-2.5`.
 */
export interface VoyageRerankerOptions extends CommonOptions {}

/**
 * Settings for the Jina AI rerank endpoint (https://api.jina.ai/redoc, https://jina.ai/reranker/).
 * Sends `Authorization: Bearer <apiKey>`; at most 2,048 documents per request; default model `jina-reranker-v2-base-multilingual`.
 */
export interface JinaRerankerOptions extends CommonOptions {}

/**
 * Settings for the Pinecone Inference rerank endpoint (https://docs.pinecone.io/reference/api/2025-10/inference/rerank).
 * Sends `Api-Key: <apiKey>` and `X-Pinecone-Api-Version`; at most 100 documents per request (the limit of the default
 * model `bge-reranker-v2-m3`).
 */
export interface PineconeRerankerOptions extends CommonOptions {
  /** Pinecone API version header; defaults to `2025-10`. */
  readonly apiVersion?: string;
}

interface Spec {
  readonly provider: HostedRerankProvider;
  readonly defaultBase: string;
  readonly path: string;
  readonly defaultModel: string;
  readonly maxDocuments: number;
  /** Request headers (without content-type) for the given key. */
  readonly headers: (apiKey: string) => Record<string, string>;
  readonly body: (model: string, query: string, texts: string[], count: number) => Record<string, unknown>;
  /** Name of the response array and of the score field within each row. */
  readonly rows: string;
  readonly score: string;
}

// Own-property reads only: inherited configuration is never trusted.
function field(value: unknown, key: PropertyKey): unknown {
  return value != null && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function items<T>(array: readonly T[]): T[] {
  if (!Array.isArray(array)) throw new TypeError("Expected an array");
  const result: T[] = [];
  for (let i = 0; i < array.length; ++i) {
    if (!Object.hasOwn(array, i)) throw new TypeError("Expected a dense array");
    result.push(ownField(array, i) as T);
  }
  return result;
}

function copies(input: RetrieverDocument[]): RetrieverDocument[] {
  return items(input).map(doc => {
    const copy = ownCopy(doc);
    const standard = <K extends keyof RetrieverDocument>(key: K) => Object.hasOwn(copy, key) ? copy[key] : field(doc, key) as RetrieverDocument[K] | undefined;
    const id = standard("id"), pageContent = standard("pageContent"), metadata = standard("metadata");
    if (typeof pageContent !== "string" || (id !== undefined && typeof id !== "string")) throw new TypeError("Invalid rerank document");
    if (metadata !== undefined && (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))) throw new TypeError("Invalid document metadata");
    return { ...copy, ...(id === undefined ? {} : { id }), pageContent, metadata: { ...ownCopy(metadata) } };
  });
}

function cancelled(): DOMException {
  return new DOMException("Rerank cancelled", "AbortError");
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelled();
}

function cancellable<T>(work: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  return untilAborted(Promise.resolve().then(() => { signal?.throwIfAborted(); return work(); }), signal);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function endpoint(spec: Spec, requested: unknown): string {
  const base = typeof requested === "string" ? requested.trim() : requested === undefined ? spec.defaultBase : undefined;
  if (base === undefined) throw new TypeError(`${spec.provider} baseUrl must be a string`);
  if (base.length > 2048) throw new TypeError(`${spec.provider} baseUrl is too long`);
  let url: URL;
  try { url = new URL(base); } catch { throw new TypeError(`${spec.provider} baseUrl must be an absolute URL`); }
  if (url.search || url.hash || base.includes("?") || base.includes("#")) throw new TypeError(`${spec.provider} baseUrl must not contain a query or fragment`);
  if (url.username || url.password) throw new TypeError(`${spec.provider} baseUrl must not contain credentials`);
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) throw new TypeError(`${spec.provider} baseUrl must use https (http is allowed only for loopback)`);
  return url.origin + url.pathname.replace(/\/+$/, "") + spec.path;
}

function build(spec: Spec, options: CommonOptions & { readonly apiVersion?: string }, extraHeaders: (options: object) => Record<string, string> = () => ({})): DocumentCompressor {
  const provider = spec.provider;
  const topN = field(options, "topN") ?? 3, apiKey = field(options, "apiKey"), signal = field(options, "signal") as AbortSignal | undefined;
  if (typeof topN !== "number" || !Number.isSafeInteger(topN) || topN < 0) throw new RangeError("topN must be a nonnegative safe integer");
  if (typeof apiKey !== "string" || !apiKey.trim()) throw new TypeError(`Expected a nonempty ${provider} API key`);
  const model = field(options, "model") ?? spec.defaultModel;
  if (typeof model !== "string" || !model.trim()) throw new TypeError(`Expected a nonempty ${provider} model`);
  const url = endpoint(spec, field(options, "baseUrl"));
  const timeout = field(options, "timeoutMs") ?? 30_000;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 0 || timeout > 2 ** 31 - 1) throw new RangeError("timeoutMs is outside the supported timer range");
  const extra = extraHeaders(options);
  const customFetch = ownField(options, "fetch") as typeof fetch | undefined, send = customFetch ?? globalThis.fetch, onHost = sameHostFetch(((to, init) => Reflect.apply(send, customFetch ? options : globalThis, [to, init])) as typeof fetch);
  if (typeof send !== "function") throw new TypeError("Expected a fetch function");
  return { async compress(input, query) {
    checkCancellation(signal);
    let docs: RetrieverDocument[];
    try { docs = copies(input); }
    catch { checkCancellation(signal); throw new HostedRerankError(provider, "invalid_input"); }
    checkCancellation(signal);
    const count = Math.min(topN, docs.length);
    if (!count) return [];
    if (docs.length > spec.maxDocuments) throw new HostedRerankError(provider, "invalid_input");
    const requestSignal = nativeRequestSignal(signal, timeout);
    let failure: HostedRerankError | undefined;
    const request = async () => {
      const response = await onHost(url, {
        method: "POST", headers: { ...spec.headers(apiKey), ...extra, "content-type": "application/json" },
        body: JSON.stringify(spec.body(model, query, docs.map(doc => doc.pageContent), count)),
        ...(requestSignal === undefined ? {} : { signal: requestSignal })
      });
      requestSignal?.throwIfAborted();
      if (!ownField(response, "ok")) {
        const status = ownField(response, "status");
        failure = new HostedRerankError(provider, "http_error", typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined);
        // Release the connection without reading sensitive error text or waiting for a streaming body.
        const body = ownField(response, "body");
        if (body) {
          const cancel = ownField(body, "cancel");
          if (typeof cancel === "function") void Reflect.apply(cancel, body, []).catch(() => {});
        }
        throw failure;
      }
      failure = new HostedRerankError(provider, "invalid_response");
      const read = ownField(response, "json");
      if (typeof read !== "function") throw new TypeError("Missing response reader");
      const rows = field(await Reflect.apply(read, response, []), spec.rows);
      if (!Array.isArray(rows)) throw new TypeError("Missing rerank results");
      const seen = new Set<number>();
      const ranked = items<unknown>(rows).map(row => {
        const index = field(row, "index"), value = field(row, spec.score);
        if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= docs.length || seen.has(index)) throw new TypeError("Invalid document ranking");
        seen.add(index);
        if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError("Invalid relevance score");
        return { index, value };
      });
      // Do not trust the vendor's order: sort by score, keeping the vendor's order for ties.
      return ranked.map((row, position) => ({ ...row, position }))
        .sort((a, b) => b.value - a.value || a.position - b.position).slice(0, count)
        .map(({ index, value }) => ({ ...docs[index]!, metadata: { ...docs[index]!.metadata, relevanceScore: value } }));
    };
    try {
      return await cancellable(request, requestSignal);
    } catch (error) {
      checkCancellation(signal);
      if (requestSignal?.aborted) throw new DOMException("Rerank timed out", "TimeoutError");
      throw failure ?? withRedirectReason(new HostedRerankError(provider, "request_failed"), error);
    }
  } };
}

const bearer = (apiKey: string): Record<string, string> => ({ authorization: `Bearer ${apiKey}` });

/** Rank document text with Voyage AI, keeping local IDs and metadata. At most 1,000 documents per request. */
export function createVoyageReranker(options: VoyageRerankerOptions): DocumentCompressor {
  return build({
    provider: "voyage", defaultBase: "https://api.voyageai.com", path: "/v1/rerank", defaultModel: "rerank-2.5", maxDocuments: 1000,
    headers: bearer, rows: "data", score: "relevance_score",
    body: (model, query, documents, count) => ({ model, query, documents, top_k: count })
  }, options);
}

/** Rank document text with Jina AI, keeping local IDs and metadata. At most 2,048 documents per request. */
export function createJinaReranker(options: JinaRerankerOptions): DocumentCompressor {
  return build({
    provider: "jina", defaultBase: "https://api.jina.ai", path: "/v1/rerank", defaultModel: "jina-reranker-v2-base-multilingual", maxDocuments: 2048,
    headers: bearer, rows: "results", score: "relevance_score",
    body: (model, query, documents, count) => ({ model, query, documents, top_n: count, return_documents: false })
  }, options);
}

/** Rank document text with Pinecone Inference, keeping local IDs and metadata. At most 100 documents per request. */
export function createPineconeReranker(options: PineconeRerankerOptions): DocumentCompressor {
  return build({
    provider: "pinecone", defaultBase: "https://api.pinecone.io", path: "/rerank", defaultModel: "bge-reranker-v2-m3", maxDocuments: 100,
    headers: apiKey => ({ "api-key": apiKey }), rows: "data", score: "score",
    body: (model, query, documents, count) => ({ model, query, documents: documents.map(text => ({ text })), top_n: count, return_documents: false })
  }, options, opts => {
    const version = field(opts, "apiVersion") ?? "2025-10";
    if (typeof version !== "string" || !/^\d{4}-\d{2}$/.test(version.slice(0, 16)) || version.length !== 7) throw new TypeError("apiVersion must look like 2025-10");
    return { "x-pinecone-api-version": version };
  });
}
import { sameHostFetch, withRedirectReason } from "./same-host-fetch.js";
