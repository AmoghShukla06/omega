import { randomUUID } from "node:crypto";
import type { MemoryEmbedder } from "@omega/memory/machinery";
import { canonicalJson, sha256Hex } from "./canonical-json.js";
import type { GatedMemoryEmbedder } from "./embedder-pre-send-gate.js";
import { preferGenerateForInternalCalls } from "./provider-generate-layer.js";
import { carryPhysicalRouteUncertainty, physicalProviderMap } from "./model-provider-physical-map.js";
import { abortable, copyRequestArrays, isolatedResponse } from "./model-response-cache.js";
import { holdsField, ownField } from "./own-fields.js";
import { linkWrappedProviderForDetection } from "./provider-detection-link.js";
import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type Message,
  type ModelProvider,
  type ModelProviderPhysicalMapper,
  type ModelRequest,
  type ModelResponse
} from "./types.js";

/** One stored answer found by {@link SemanticResponseCacheStore.search}. */
export interface SemanticResponseCacheHit {
  /** The entry id given to `add`. */
  readonly id: string;
  /** Cosine similarity between the searched vector and the entry's vector, at least `minScore`. */
  readonly score: number;
  /** The stored response. */
  readonly response: ModelResponse;
}

/** One answer to store: the embedding of the question it answered, and the response. */
export interface SemanticResponseCacheEntry {
  /** A unique id for this entry. */
  readonly id: string;
  /** The embedding of the question. */
  readonly vector: number[];
  /** The complete response to return for a similar question. */
  readonly response: ModelResponse;
}

/**
 * Storage for {@link withSemanticResponseCache}. Redis, Upstash or a vector database can implement it.
 * `partition` is an opaque digest: only entries added under the same partition may be returned, so a
 * store must filter by it (a key prefix, a metadata filter or a separate index). `search` returns at most
 * `k` entries whose cosine similarity is at least `minScore`, best first. A vector of another length is a
 * non-match, not an error.
 */
export interface SemanticResponseCacheStore {
  /** The nearest stored entries in `partition`, best first. */
  search(partition: string, vector: readonly number[], options: { readonly k: number; readonly minScore: number }): Promise<SemanticResponseCacheHit[]>;
  /** Store one entry in `partition`. */
  add(partition: string, entry: SemanticResponseCacheEntry): Promise<void>;
}

/** Capacity configuration for {@link InMemorySemanticResponseCache}. */
export interface InMemorySemanticResponseCacheOptions {
  /** Positive integer entry limit across all partitions; omission leaves the cache unbounded. */
  readonly maxEntries?: number;
}

interface StoredEntry { readonly vector: number[]; readonly response: ModelResponse }

function cosine(a: readonly number[], b: readonly number[]): number | undefined {
  if (a.length !== b.length || a.length === 0) return undefined;
  let dot = 0, normA = 0, normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index]! * b[index]!;
    normA += a[index]! * a[index]!;
    normB += b[index]! * b[index]!;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

/**
 * In-process semantic store: a linear cosine scan inside one partition, with least-recently-used eviction
 * across all partitions. A vector of another length never matches. Equal scores keep insertion order.
 * Responses are isolated on `add` and on read with the same rules as {@link InMemoryModelResponseCache}, so
 * they must be structured-cloneable.
 */
export class InMemorySemanticResponseCache implements SemanticResponseCacheStore {
  private readonly partitions = new Map<string, Map<string, StoredEntry>>();
  private readonly recency = new Map<string, { partition: string; id: string }>();
  private readonly maxEntries: number | undefined;

  /** Create an empty store, optionally bounded by a positive integer capacity. */
  constructor(options: InMemorySemanticResponseCacheOptions = {}) {
    const maxEntries = Object.hasOwn(options, "maxEntries") ? ownField(options, "maxEntries") : undefined;
    if (maxEntries !== undefined && (!Number.isInteger(maxEntries) || maxEntries <= 0)) {
      throw new RangeError("maxEntries must be a positive integer.");
    }
    this.maxEntries = maxEntries;
  }

  /** The best entries at or above `minScore`; each one returned is marked most recently used. */
  async search(partition: string, vector: readonly number[], options: { readonly k: number; readonly minScore: number }): Promise<SemanticResponseCacheHit[]> {
    const entries = this.partitions.get(partition);
    if (entries === undefined) return [];
    const found: { id: string; score: number; entry: StoredEntry }[] = [];
    for (const [id, entry] of entries) {
      const score = cosine(vector, entry.vector);
      if (score !== undefined && score >= options.minScore) found.push({ id, score, entry });
    }
    // Array.prototype.sort is stable, so equal scores keep insertion order.
    const best = found.sort((left, right) => right.score - left.score).slice(0, Math.max(0, options.k));
    const hits = best.map(({ id, score, entry }) => ({ id, score, response: isolatedResponse(entry.response) }));
    for (const { id } of best) {
      const slot = JSON.stringify([partition, id]);
      this.recency.delete(slot);
      this.recency.set(slot, { partition, id });
    }
    return hits;
  }

  /** Store an isolated copy and evict the least recently used entry if the store is full. */
  async add(partition: string, entry: SemanticResponseCacheEntry): Promise<void> {
    const response = isolatedResponse(entry.response);
    const vector = [...entry.vector];
    const entries = this.partitions.get(partition) ?? new Map<string, StoredEntry>();
    entries.delete(entry.id);
    entries.set(entry.id, { vector, response });
    this.partitions.set(partition, entries);
    const slot = JSON.stringify([partition, entry.id]);
    this.recency.delete(slot);
    this.recency.set(slot, { partition, id: entry.id });
    if (this.maxEntries !== undefined && this.recency.size > this.maxEntries) {
      const oldest = this.recency.entries().next();
      if (!oldest.done) {
        const [slot, { partition: owner, id }] = oldest.value;
        this.recency.delete(slot);
        const owned = this.partitions.get(owner);
        owned?.delete(id);
        if (owned?.size === 0) this.partitions.delete(owner);
      }
    }
  }
}

/** The step that failed in a {@link SemanticResponseCacheError}. */
export type SemanticResponseCacheErrorCode = "embed_failed" | "store_failed";

/** Raised instead of falling back to the provider when `failOpen` is false. It carries no prompt, vector or response text. */
export class SemanticResponseCacheError extends Error {
  /** `"embed_failed"` when the embedder failed, `"store_failed"` when the store failed. */
  readonly code: SemanticResponseCacheErrorCode;

  constructor(code: SemanticResponseCacheErrorCode) {
    super(code === "embed_failed" ? "Semantic response cache could not embed the prompt." : "Semantic response cache store failed.");
    this.name = "SemanticResponseCacheError";
    this.code = code;
  }
}

/** Policy for {@link withSemanticResponseCache}. */
export interface SemanticResponseCacheOptions {
  /** Embeds the prompt as a `"query"`. Required. */
  readonly embedder: GatedMemoryEmbedder | MemoryEmbedder;
  /**
   * Required application-controlled partition, such as a tenant or a corpus version. Entries of one namespace
   * are never returned for another. Use one namespace per tenant so one tenant's answers never reach another.
   */
  readonly namespace: string;
  /**
   * Required. Pick a scope: a function returning the tenant and end user (or the conversation) of a request, or
   * the literal `"shared"` only when no answer is personal. Without a per-user scope, users who share a
   * system prompt and history can receive each other's answers. A function's result is part of the partition key,
   * so one scope does not receive another scope's answers; it must be a non-empty string of at most 256 characters,
   * and if the function throws or returns anything else the request bypasses the cache and calls the provider.
   * The function runs on every request, so read the end user from per-request context: a value captured when the
   * wrapper is built puts every user in one scope. It runs again before a hit is used or a response is stored, and
   * a changed result bypasses the cache.
   * `"shared"` puts a fixed marker in the partition key instead, so every user of a namespace shares one cache.
   * Construction throws a `TypeError` for a missing scope, or one that is neither a function nor `"shared"`.
   */
  readonly scope: ((request: ModelRequest) => string) | "shared";
  /**
   * Minimum cosine similarity (above 0, at most 1) for a hit. @default 0.95
   * LangChain's `score_threshold` is a distance, so a cosine threshold of 0.95 is a distance of 0.05; Upstash's
   * `min_proximity` is a similarity and takes the same number. Higher means fewer, safer hits.
   */
  readonly threshold?: number;
  /**
   * The text that is embedded and compared. Default: the text parts of the last user message, joined with a
   * newline. The last user message is always the part of the request that may differ between a hit and its
   * entry, whatever this returns; every other field must be identical.
   */
  readonly promptText?: (request: ModelRequest) => string;
  /** Return false to bypass lookup and storage for a request. Streaming never calls it. */
  readonly shouldCache?: (request: ModelRequest) => boolean;
  /** Prompt text longer than this bypasses the cache. @default 8000 */
  readonly maxPromptChars?: number;
  /** Also store responses with tool calls, a decline or a handoff. Must be true or false when set. @default false */
  readonly cacheToolCalls?: boolean;
  /**
   * When false, an embedder or store failure rejects with {@link SemanticResponseCacheError}. By default
   * (true) the provider is called and nothing is stored. Any value other than true, false or undefined throws a
   * `TypeError` at construction. @default true
   */
  readonly failOpen?: boolean;
  /** Called after each lookup with the outcome only (never prompt or response text). A throwing callback is ignored. */
  readonly onLookup?: (info: { readonly hit: boolean; readonly score?: number }) => void;
}

const DEFAULT_THRESHOLD = 0.95;
const DEFAULT_MAX_PROMPT_CHARS = 8000;
const MAX_SCOPE_CHARS = 256;

function lastUserIndex(messages: readonly Message[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (ownField(messages[index]!, "role") === "user") return index;
  }
  return -1;
}

function defaultPromptText(request: ModelRequest): string {
  const messages = ownField(request, "messages");
  if (!Array.isArray(messages)) return "";
  const index = lastUserIndex(messages);
  if (index < 0) return "";
  const content = ownField(messages[index]!, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  // Walk the parts: no pattern runs over the text.
  for (const part of content) {
    if (ownField(part, "type") === "text") {
      const text = ownField(part, "text");
      if (typeof text === "string") texts.push(text);
    }
  }
  return texts.join("\n");
}

/** What `scope` contributes to the partition key: the function's string, or a marker no string can equal. */
type ScopeKey = string | { readonly shared: true };

/** The request as it is hashed: no signal, and the last user message's text blanked. */
function partitionKey(namespace: string, scope: ScopeKey, providerId: string, request: ModelRequest): string {
  const fields = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(request)) {
    if (key !== "signal") fields[key] = ownField(request, key);
  }
  const copy = copyRequestArrays(fields) as Record<string, unknown>;
  const messages = copy["messages"];
  if (Array.isArray(messages)) {
    const index = lastUserIndex(messages as Message[]);
    const message = index < 0 ? undefined : messages[index] as Record<string, unknown>;
    if (message !== undefined) {
      const content = message["content"];
      message["content"] = typeof content === "string" ? ""
        : Array.isArray(content) ? content.map((part: unknown) => part !== null && typeof part === "object"
          && (part as Record<string, unknown>)["type"] === "text" ? { ...(part as Record<string, unknown>), text: "" } : part)
          : content;
    }
  }
  return sha256Hex(canonicalJson({ namespace, scope, providerId, request: copy }));
}

function checkedVector(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const vector: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = Object.hasOwn(value, index) ? ownField(value, index) : undefined;
    if (typeof item !== "number" || !Number.isFinite(item)) return undefined;
    vector.push(item);
  }
  return vector;
}

function storable(response: ModelResponse, cacheToolCalls: boolean): boolean {
  if (cacheToolCalls) return true;
  const toolCalls = ownField(response, "toolCalls");
  return !(Array.isArray(toolCalls) && toolCalls.length > 0)
    && ownField(response, "decline") === undefined && ownField(response, "handoff") === undefined;
}

/**
 * Answer a request from a stored response to a similar question: embed the prompt, look up the nearest stored
 * prompt, and return its response when the cosine similarity reaches `threshold`; otherwise call the provider and
 * store the answer. Use it beside {@link withModelResponseCache} (exact match first, this one second).
 *
 * A hit is reused only when everything except the question is identical. The partition is the SHA-256 of the
 * canonical JSON of the namespace, the `scope` (a function's result, or a fixed marker for `"shared"`), the provider id and the whole request with its signal removed and the last user
 * message's text blanked, so a different model, system prompt, tool set, earlier turn or setting never hits.
 * Similarity search runs only inside one partition. Pick a `scope`, which is required: a function returning the tenant
 * and end user (or conversation), or `"shared"` only when no answer is personal. Without a per-user scope, users who share a system prompt and history can
 * receive each other's answers.
 *
 * Streaming is forwarded uncached. Every own provider declaration is carried over as in {@link withModelResponseCache},
 * and a physical map rebuilds beneath this wrapper. Only an own request signal is observed: cancellation during
 * embedding, lookup or generation rejects without storing. A request changed while an async step ran bypasses
 * storage. Concurrent misses are not coalesced. A hit is an isolated copy. By default an embedder or store failure
 * calls the provider and stores nothing; `failOpen: false` rejects with {@link SemanticResponseCacheError}.
 */
export function withSemanticResponseCache(
  provider: ModelProvider,
  cache: SemanticResponseCacheStore,
  options: SemanticResponseCacheOptions
): ModelProvider {
  const embedder = ownField(options, "embedder");
  const embedMethod = embedder === undefined || embedder === null ? undefined : ownField(embedder, "embed");
  const namespace = ownField(options, "namespace");
  if (typeof embedMethod !== "function") throw new TypeError("Semantic response cache requires an embedder with an embed method.");
  if (typeof namespace !== "string" || namespace.length === 0) throw new TypeError("Semantic response cache requires a non-empty namespace.");
  const thresholdOption = ownField(options, "threshold");
  const threshold = thresholdOption === undefined ? DEFAULT_THRESHOLD : thresholdOption;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new RangeError("threshold must be a finite number above 0 and at most 1.");
  }
  const maxPromptCharsOption = ownField(options, "maxPromptChars");
  const maxPromptChars = maxPromptCharsOption === undefined ? DEFAULT_MAX_PROMPT_CHARS : maxPromptCharsOption;
  if (typeof maxPromptChars !== "number" || !Number.isSafeInteger(maxPromptChars) || maxPromptChars <= 0) {
    throw new RangeError("maxPromptChars must be a positive integer.");
  }
  const promptText = ownField(options, "promptText") ?? defaultPromptText;
  const shouldCache = ownField(options, "shouldCache");
  const scopeOption = ownField(options, "scope");
  if (scopeOption !== "shared" && typeof scopeOption !== "function") {
    throw new TypeError("Semantic response cache requires scope: a function returning the tenant and end user, or \"shared\" when answers are not personal.");
  }
  const scopeOf = (request: ModelRequest): ScopeKey | null => {
    if (scopeOption === "shared") return { shared: true };
    try {
      const value: unknown = Reflect.apply(scopeOption, undefined, [request]);
      return typeof value === "string" && value.length > 0 && value.length <= MAX_SCOPE_CHARS ? value : null;
    } catch { return null; }
  };
  const booleanOption = (name: "cacheToolCalls" | "failOpen", fallback: boolean): boolean => {
    const value = ownField(options, name);
    if (value === undefined) return fallback;
    if (value !== true && value !== false) throw new TypeError(`withSemanticResponseCache: ${name} must be true or false.`);
    return value;
  };
  const cacheToolCalls = booleanOption("cacheToolCalls", false);
  const failOpen = booleanOption("failOpen", true);
  const onLookup = ownField(options, "onLookup");
  const id = ownField(provider, "id");
  const generateMethod = ownField(provider, "generate");
  if (typeof id !== "string" || typeof generateMethod !== "function") {
    throw new TypeError("Semantic response cache requires provider id and generate declarations.");
  }
  const generate = (request: ModelRequest): Promise<ModelResponse> => Reflect.apply(generateMethod, provider, [request]);
  const embed = (text: string): Promise<unknown> => Promise.resolve(Reflect.apply(embedMethod, embedder, [text, "query"]));
  const report = (info: { hit: boolean; score?: number }): void => {
    try { if (typeof onLookup === "function") onLookup(info); } catch { /* A caller's callback never breaks a model call. */ }
  };
  const hasPhysicalMap = ownField(provider, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP) !== undefined;
  const physicalMap = hasPhysicalMap ? physicalProviderMap(provider) : undefined;
  const stream = ownField(provider, "stream");
  const declared = {} as Record<string, unknown>;
  for (const key of ["capabilities", "limits", "route", "billingSource", "cacheWriteTtl", "holdsConversation", "honorsMaxOutputTokens", "hardBudget", "billing", "smokeContract"] as const) {
    const value = ownField(provider, key);
    if (value !== undefined) declared[key] = value;
  }
  const spendBinding = ownField(provider, OMEGA_MODEL_PROVIDER_SPEND_BINDING);
  // The scope is read again, so a scope that changed while an async step ran does not use or store under the old one.
  const unchanged = (request: ModelRequest, key: string, text: string): boolean => {
    const scope = scopeOf(request);
    if (scope === null) return false;
    try { return partitionKey(namespace, scope, id, request) === key && (promptText as (r: ModelRequest) => string)(request) === text; }
    catch { return false; }
  };
  const wrapped = {
    id,
    ...declared,
    ...(spendBinding !== undefined ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: spendBinding } : {}),
    ...(stream !== undefined ? { stream: (request: ModelRequest) => Reflect.apply(stream, provider, [request]) } : {}),
    ...(hasPhysicalMap ? { [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map: ModelProviderPhysicalMapper) => withSemanticResponseCache(
      physicalMap === undefined ? map(provider) : Reflect.apply(physicalMap, provider, [map]), cache, options
    ) } : {}),
    async generate(request) {
      const signal = Object.hasOwn(request, "signal") ? ownField(request, "signal") : undefined;
      signal?.throwIfAborted();
      if (typeof shouldCache === "function" && !shouldCache(request)) return abortable(() => generate(request), signal);
      const text = (promptText as (r: ModelRequest) => string)(request);
      if (typeof text !== "string" || text.length === 0 || text.length > maxPromptChars) return abortable(() => generate(request), signal);
      const scope = scopeOf(request);
      if (scope === null) return abortable(() => generate(request), signal);
      let key: string;
      try { key = partitionKey(namespace, scope, id, request); } catch { return abortable(() => generate(request), signal); }
      // A cache step failed: cancellation still rejects, the default calls the provider, and failOpen false reports the step.
      const failed = (code: SemanticResponseCacheErrorCode): Promise<ModelResponse> => {
        signal?.throwIfAborted();
        if (!failOpen) throw new SemanticResponseCacheError(code);
        return abortable(() => generate(request), signal);
      };
      let vector: number[] | undefined;
      try { vector = checkedVector(await abortable(() => embed(text), signal)); } catch { return failed("embed_failed"); }
      if (vector === undefined) return failed("embed_failed");
      let hits: SemanticResponseCacheHit[];
      try {
        hits = await abortable(() => cache.search(key, vector!, { k: 1, minScore: threshold }), signal);
        if (!Array.isArray(hits)) throw new TypeError("search must return an array");
      } catch { return failed("store_failed"); }
      // A caller can change the request while embedding or lookup is pending: do not use a stale hit or store under it.
      if (!unchanged(request, key, text)) return abortable(() => generate(request), signal);
      const best = hits[0];
      if (best !== undefined && typeof ownField(best, "score") === "number" && (ownField(best, "score") as number) >= threshold) {
        report({ hit: true, score: ownField(best, "score") as number });
        const response = isolatedResponse(ownField(best, "response") as ModelResponse);
        signal?.throwIfAborted();
        return response;
      }
      report({ hit: false });
      const response = await abortable(() => generate(request), signal);
      if (!unchanged(request, key, text) || !storable(response, cacheToolCalls)) return response;
      const stored = isolatedResponse(response);
      signal?.throwIfAborted();
      try {
        await abortable(() => cache.add(key, { id: randomUUID(), vector: vector!, response: stored }), signal);
      } catch {
        signal?.throwIfAborted();
        if (!failOpen) throw new SemanticResponseCacheError("store_failed");
      }
      return response;
    }
  } as ModelProvider;
  for (const key of ["supports", "toolResultMedia"] as const) {
    if (holdsField(provider, key)) Object.defineProperty(wrapped, key, {
      enumerable: true, configurable: true, get: () => ownField(provider, key)
    });
  }
  // Remote-effects detection reaches `provider` through the link: this layer exposes no physical map over a leaf.
  return linkWrappedProviderForDetection(preferGenerateForInternalCalls(carryPhysicalRouteUncertainty(provider, wrapped)), provider);
}
