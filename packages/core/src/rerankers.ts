import { COHERE_DEFAULT_BASE_URL } from "./cohere-chat.js";
import type { DocumentCompressor, RetrieverDocument } from "./compression-retriever.js";
import { nativeRequestSignal, untilAborted } from "./native-provider-support.js";
import { ownCopy, ownField, setOwn } from "./own-fields.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

interface Limit {
  /** Maximum documents returned, in relevance order. Defaults to 3; zero skips the scorer. */
  readonly topN?: number;
}

/** Options for a compressor backed by a local or remote cross-document scorer. */
export interface RerankCompressorOptions extends Limit {
  /** Return one finite score per document in input order. Higher scores are more relevant. */
  readonly score: (query: string, docs: RetrieverDocument[]) => Promise<number[]>;
  /** Inclusive minimum score, applied before the result limit. */
  readonly minScore?: number;
}

/** Settings for the Cohere v2 rerank endpoint. */
export interface CohereRerankerOptions extends Limit {
  /** Credential sent only in the request's Authorization header. */
  readonly apiKey: string;
  /** Cohere rerank model; defaults to `rerank-v3.5`. */
  readonly model?: string;
  /** API root without a query or fragment; defaults to the standard Cohere endpoint. */
  readonly baseUrl?: string;
  /** HTTP transport; defaults to global fetch. Its receiver is preserved when supplied as a method. */
  readonly fetch?: typeof fetch;
  /** Cancel outstanding and future requests from this compressor. */
  readonly signal?: AbortSignal;
  /** Per-request deadline in milliseconds (at most 2³¹−1). Defaults to 30 seconds; zero disables it. */
  readonly timeoutMs?: number;
}

/** Options for tool-free listwise ranking with a model provider. */
export interface LlmListwiseRerankerOptions extends Limit {
  /** Provider asked to rank all candidate documents in one request. */
  readonly provider: ModelProvider;
  /** Model placed on the request; defaults to the provider id. */
  readonly model?: string;
  /** Cancel the model request rather than falling back to the original order. */
  readonly signal?: AbortSignal;
  /** Report malformed output or a failed call. Reporter failures do not prevent fallback. */
  readonly onError?: (error: unknown) => void | Promise<void>;
}

// Data and configuration fields must belong to the record. Only dependency methods use class lookup.
function field<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
function field(value: unknown, key: PropertyKey): unknown;
function field(value: unknown, key: PropertyKey): unknown {
  return value != null && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function limit(options: Limit): number {
  const n = field(options, "topN") ?? 3;
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("topN must be a nonnegative safe integer");
  return n;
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
    // Read enumerable getters only once, but still accept non-enumerable standard fields.
    const standard = <K extends keyof RetrieverDocument>(key: K) => Object.hasOwn(copy, key) ? copy[key] : field(doc, key);
    const id = standard("id"), pageContent = standard("pageContent"), metadata = standard("metadata");
    if (typeof pageContent !== "string" || (id !== undefined && typeof id !== "string")) throw new TypeError("Invalid rerank document");
    if (metadata !== undefined && (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))) throw new TypeError("Invalid document metadata");
    return { ...copy, ...(id === undefined ? {} : { id }), pageContent, metadata: { ...ownCopy(metadata) } };
  });
}

/** Rank by descending score with stable ties. Returned documents and metadata are shallow copies. */
export function createRerankCompressor(options: RerankCompressorOptions): DocumentCompressor {
  const n = limit(options), min = field(options, "minScore"), score = field(options, "score");
  if (typeof score !== "function") throw new TypeError("Expected a scoring function");
  if (min !== undefined && !Number.isFinite(min)) throw new RangeError("minScore must be finite");
  return { async compress(input, query) {
    const docs = copies(input);
    if (!docs.length || !n) return [];
    const scores = items(await Reflect.apply(score, options, [query, copies(docs)]));
    if (scores.length !== docs.length) throw new TypeError("Score count must equal document count");
    return scores.map((value, index) => {
      if (!Number.isFinite(value)) throw new TypeError("Expected a finite relevance score");
      return { value, index };
    }).filter(({ value }) => min === undefined || value >= min)
      .sort((a, b) => b.value - a.value || a.index - b.index).slice(0, n)
      .map(({ value, index }) => ({ ...docs[index]!, metadata: { ...docs[index]!.metadata, relevanceScore: value } }));
  } };
}

/** A Cohere transport or response failure; no URL, body, credential, or underlying cause is retained. */
export class CohereRerankError extends Error {
  /** HTTP status for an unsuccessful response, when available. */
  readonly status?: number;
  /** Construct a payload-free failure from an optional numeric HTTP status. */
  constructor(status?: number) {
    super(typeof status === "number" ? `Cohere rerank failed (HTTP ${status})` : "Cohere rerank request failed");
    this.name = "CohereRerankError";
    if (typeof status === "number") setOwn(this, "status", status);
  }
}

function cancelled(): DOMException {
  return new DOMException("Rerank cancelled", "AbortError");
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelled();
}

function isProviderAbort(error: unknown): boolean {
  try {
    return error != null && (ownField(error, "name") === "AbortError" || ownField(error, "code") === "ABORT_ERR");
  } catch {
    // Error metadata supplied by the provider may itself be unreadable.
    return false;
  }
}

// Attach the abort race before a dependency runs, even if that dependency aborts synchronously.
function cancellable<T>(work: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  return untilAborted(Promise.resolve().then(() => { signal?.throwIfAborted(); return work(); }), signal);
}

function takeIndex(value: unknown, count: number, seen: Set<number>): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value >= count || seen.has(value)) throw new TypeError("Invalid document ranking");
  seen.add(value);
  return value;
}

/** Rank document text with Cohere, retaining local IDs and metadata rather than trusting returned documents. */
export function createCohereReranker(options: CohereRerankerOptions): DocumentCompressor {
  const n = limit(options), apiKey = field(options, "apiKey"), signal = field(options, "signal");
  if (typeof apiKey !== "string" || !apiKey.trim()) throw new TypeError("Expected a nonempty Cohere API key");
  const model = field(options, "model") ?? "rerank-v3.5";
  const base = (field(options, "baseUrl") ?? COHERE_DEFAULT_BASE_URL).trim();
  if (/[?#]/.test(base)) throw new TypeError("Cohere API root must not contain a query or fragment");
  const url = base.replace(/\/+$/, "") + "/v2/rerank";
  const timeout = field(options, "timeoutMs") ?? 30_000;
  if (!Number.isInteger(timeout) || timeout < 0 || timeout > 2 ** 31 - 1) throw new RangeError("timeoutMs is outside the supported timer range");
  const customFetch = ownField(options, "fetch"), send = customFetch ?? globalThis.fetch, onHost = sameHostFetch(((to, init) => Reflect.apply(send, customFetch ? options : globalThis, [to, init])) as typeof fetch);
  return { async compress(input, query) {
    checkCancellation(signal);
    let docs: RetrieverDocument[];
    try { docs = copies(input); }
    catch { checkCancellation(signal); throw new CohereRerankError(); }
    checkCancellation(signal);
    const count = Math.min(n, docs.length);
    if (!count) return [];
    const requestSignal = nativeRequestSignal(signal, timeout);
    let failureStatus: number | undefined;
    const request = async () => {
      const response = await onHost(url, {
        method: "POST", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model, query, documents: docs.map(doc => doc.pageContent), top_n: count }),
        ...(requestSignal === undefined ? {} : { signal: requestSignal })
      });
      requestSignal?.throwIfAborted();
      if (!ownField(response, "ok")) {
        const status = ownField(response, "status");
        if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) failureStatus = status;
        // Release the connection without reading sensitive error text or waiting for a streaming body.
        const body = ownField(response, "body");
        if (body) {
          const cancel = ownField(body, "cancel");
          if (typeof cancel === "function") void Reflect.apply(cancel, body, []).catch(() => {});
        }
        throw new CohereRerankError(failureStatus);
      }
      const read = ownField(response, "json");
      if (typeof read !== "function") throw new TypeError("Missing response reader");
      const rows = field(await Reflect.apply(read, response, []), "results");
      if (!Array.isArray(rows)) throw new TypeError("Missing rerank results");
      const seen = new Set<number>();
      return items<unknown>(rows).map(row => {
        const index = takeIndex(field(row, "index"), docs.length, seen), value = field(row, "relevance_score");
        if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError("Invalid relevance score");
        const doc = docs[index]!;
        return { ...doc, metadata: { ...doc.metadata, relevanceScore: value } };
      }).slice(0, count);
    };
    try {
      return await cancellable(request, requestSignal);
    } catch (error) {
      checkCancellation(signal);
      if (requestSignal?.aborted) throw new DOMException("Rerank timed out", "TimeoutError");
      throw withRedirectReason(new CohereRerankError(failureStatus), error);
    }
  } };
}

function responseText(response: ModelResponse): string {
  const content = field(response, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw new TypeError("Expected model text");
  return items(content).map(part => {
    const text = field(part, "text");
    if (field(part, "type") !== "text" || typeof text !== "string") throw new TypeError("Expected model text");
    return text;
  }).join("");
}

/** Ask for a full permutation of zero-based indices. Invalid rankings fall back without dropping or inventing documents. */
export function createLlmListwiseReranker(options: LlmListwiseRerankerOptions): DocumentCompressor {
  const n = limit(options), provider = field(options, "provider"), signal = field(options, "signal"), onError = field(options, "onError");
  if (!provider) throw new TypeError("Expected a reranking model provider");
  const generate = ownField(provider, "generate"), model = field(options, "model") ?? ownField(provider, "id");
  if (typeof generate !== "function" || typeof model !== "string") throw new TypeError("Expected a model and provider.generate");
  const instructions = "Rank the supplied documents by relevance to the query. Return only a JSON array containing each zero-based document index exactly once, best first.";
  return { async compress(input, query) {
    checkCancellation(signal);
    const docs = copies(input);
    checkCancellation(signal);
    if (!docs.length || !n) return [];
    const request: ModelRequest = {
      agent: { id: "listwise-reranker", name: "Listwise reranker", model, instructions }, tools: [], modalities: ["text"],
      messages: [{ role: "system", content: instructions }, { role: "user", content: JSON.stringify({ query, documents: docs.map(d => d.pageContent) }) }],
      ...(signal ? { signal } : {})
    };
    try {
      const response = await cancellable(() => Reflect.apply(generate, provider, [request]), signal);
      checkCancellation(signal);
      const ranking: unknown = JSON.parse(responseText(response));
      if (!Array.isArray(ranking) || ranking.length !== docs.length) throw new TypeError("Expected one rank per document");
      const seen = new Set<number>();
      const result = items<unknown>(ranking).map(index => docs[takeIndex(index, docs.length, seen)]!).slice(0, n);
      checkCancellation(signal);
      return result;
    } catch (error) {
      checkCancellation(signal);
      if (isProviderAbort(error)) throw cancelled();
      if (onError) {
        try { await cancellable(() => Reflect.apply(onError, options, [new Error("Invalid or unavailable model ranking")]), signal); }
        catch { /* Reporting must not replace the fallback result. */ }
      }
      checkCancellation(signal);
      return docs.slice(0, n);
    }
  } };
}
import { sameHostFetch, withRedirectReason } from "./same-host-fetch.js";
