/**
 * Multimodal retrieval: search images and text in one embedding space, and answer with the retrieved images.
 *
 * - {@link createVertexMultimodalEmbedder} embeds images and text with the Vertex AI multimodal embeddings API.
 *   It fails closed: it has no lexical fallback vector, because a fallback vector is not in the image space.
 * - {@link createMultimodalIndex} keeps images in process memory next to the caller's text {@link VectorStore}
 *   and retrieves both for a text query, or images for an image query.
 * - {@link createMultimodalQueryEngine} sends the retrieved text and images to a model and cites them.
 *
 * Failures are {@link MultimodalRetrievalError}s whose messages carry no query, id, image bytes or vendor body.
 */
import { isEmbeddingSendRefusal, sendEmbeddingRequest, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { createId } from "./id.js";
import { imageDimensionsFromBase64, responsesImageTokenUpperBound } from "./image-token-bound.js";
import { toolResultMediaPlaceholder } from "./model-provider-media.js";
import { ownField } from "./own-fields.js";
import { embeddingField, observeEmbeddingRequest } from "./trace-context/active-embedding-recorder.js";
import type { ContentPart, ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "./types.js";
import type { Doc, VectorStore } from "./vector-store.js";

/** Why a multimodal retrieval call failed. */
export type MultimodalRetrievalErrorCode =
  /** An option, image, text or query is malformed. */
  | "invalid_option"
  /** An image or the image index is over a limit in {@link MULTIMODAL_LIMITS}. */
  | "too_large"
  /** The embedder failed or returned a vector that is not usable. */
  | "embed_failed"
  /** The model call failed or was declined. */
  | "model_failed"
  /** The caller's signal aborted the call. */
  | "aborted";

const MESSAGES: Record<MultimodalRetrievalErrorCode, string> = {
  invalid_option: "an option, image, text or query is invalid",
  too_large: "an image or the image index is over its limit",
  embed_failed: "embedding failed",
  model_failed: "the model call failed",
  aborted: "the call was aborted"
};

/** A typed failure. The message is fixed text per code; it holds no query, id, image bytes or vendor body. */
export class MultimodalRetrievalError extends Error {
  override readonly name = "MultimodalRetrievalError";
  /** What went wrong. */
  readonly code: MultimodalRetrievalErrorCode;

  constructor(code: MultimodalRetrievalErrorCode) {
    super(`multimodal retrieval: ${MESSAGES[code]}`);
    this.code = code;
  }
}

/** Hard limits of this module. */
export const MULTIMODAL_LIMITS = Object.freeze({
  /** The largest image, in bytes (the Vertex API limit). */
  maxImageBytes: 20 * 1024 * 1024,
  /** The most images one index holds. */
  maxIndexedImages: 10_000,
  /** The most text documents one retrieval returns. */
  maxK: 100,
  /** The most images one retrieval returns. */
  maxImageK: 32,
  /** The most images one query-engine request carries. */
  maxAnswerImages: 8
});

/** The image media types the embedder and index accept. */
export const MULTIMODAL_IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg"] as const;

/** An image given as bytes. */
export interface MultimodalImage {
  readonly bytes: Uint8Array;
  readonly mediaType: "image/png" | "image/jpeg";
}

/** Embeds images and text into one vector space. */
export interface MultimodalEmbedder {
  /** Names the space; vectors from embedders with different ids are not comparable. */
  readonly id: string;
  /** The length of every vector. */
  readonly dimensions: number;
  /** One vector per image, in order. */
  embedImages(images: readonly MultimodalImage[], call?: EmbedCallOptions): Promise<number[][]>;
  /** One vector per text, in order. */
  embedTexts(texts: readonly string[], call?: EmbedCallOptions): Promise<number[][]>;
  /** Same as embedTexts, so `new InMemoryVectorStore({ embedder })` indexes text in the shared space. */
  embedBatch(texts: readonly string[]): Promise<number[][]>;
}

const VERTEX_DIMENSIONS = [128, 256, 512, 1408] as const;

/** Options for {@link createVertexMultimodalEmbedder}. Only own properties are read. */
export interface VertexMultimodalEmbedderOptions {
  /** Returns a Google Cloud access token, called before each request. */
  readonly getToken: () => Promise<string> | string;
  /** The Google Cloud project id the calls are billed to. */
  readonly project: string;
  /** @default "multimodalembedding@001" */
  readonly model?: string;
  /** The Vertex AI region. @default "us-central1" */
  readonly location?: string;
  /** The API version in the predict URL. @default "v1" */
  readonly apiVersion?: string;
  /** The vector length: 128, 256, 512 or 1408. Any other value is a TypeError. @default 1408 */
  readonly dimensions?: 128 | 256 | 512 | 1408;
  /** The `fetch` implementation. @default the global `fetch` */
  readonly fetch?: typeof fetch;
  /** Milliseconds before a request is aborted; 0 waits for as long as the network does. @default 30000 */
  readonly timeoutMs?: number;
}

function fail(code: MultimodalRetrievalErrorCode): never {
  throw new MultimodalRetrievalError(code);
}

function isObject(value: unknown): value is object {
  return value !== null && typeof value === "object";
}

function ownData(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function isMediaType(value: unknown): value is MultimodalImage["mediaType"] {
  return typeof value === "string" && (MULTIMODAL_IMAGE_MEDIA_TYPES as readonly string[]).includes(value);
}

/** Reads and checks one image; `invalid_option` for a malformed one, `too_large` over the byte limit. */
function readImage(value: unknown): MultimodalImage {
  if (!isObject(value)) return fail("invalid_option");
  const bytes = ownData(value, "bytes"), mediaType = ownData(value, "mediaType");
  if (!(bytes instanceof Uint8Array) || !isMediaType(mediaType)) return fail("invalid_option");
  if (bytes.byteLength > MULTIMODAL_LIMITS.maxImageBytes) return fail("too_large");
  return { bytes, mediaType };
}

function readItems(value: unknown): unknown[] {
  if (!Array.isArray(value)) return fail("invalid_option");
  return Array.from({ length: value.length }, (_, index) => {
    if (!Object.hasOwn(value, index)) return fail("invalid_option");
    return (value as unknown[])[index];
  });
}

function readText(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) return fail("invalid_option");
  return value;
}

/**
 * A Vertex AI multimodal embedder (`multimodalembedding@001`): images and text share one space.
 *
 * Each input is one request, sent in order. Every input is checked before the first request. The embedder
 * fails closed: a failed status, malformed JSON, a missing or wrong-length embedding or a non-finite value
 * rejects with `embed_failed`, and no lexical fallback vector is made. An embedding send refusal propagates
 * unchanged. Text past 32 tokens is shortened by the API. Each request is one embedding span in an active run.
 */
export function createVertexMultimodalEmbedder(options: VertexMultimodalEmbedderOptions): MultimodalEmbedder {
  if (!isObject(options)) throw new TypeError("options must be an object");
  const getToken = ownField(options, "getToken"), project = ownField(options, "project");
  if (typeof getToken !== "function") throw new TypeError("getToken must be a function");
  if (typeof project !== "string" || project === "") throw new TypeError("project must be a nonempty string");
  const model = ownField(options, "model") ?? "multimodalembedding@001";
  const location = ownField(options, "location") ?? "us-central1";
  const apiVersion = ownField(options, "apiVersion") ?? "v1";
  const dimensions = ownField(options, "dimensions") ?? 1408;
  const fetchOption = ownField(options, "fetch");
  const timeoutMs = ownField(options, "timeoutMs") ?? 30_000;
  if (typeof model !== "string" || model === "") throw new TypeError("model must be a nonempty string");
  if (typeof location !== "string" || location === "") throw new TypeError("location must be a nonempty string");
  if (location !== "global" && (location.length > 63 || !/^[a-z0-9-]+$/.test(location))) throw new TypeError("location must be \"global\" or a region name such as \"us-central1\"");
  if (typeof apiVersion !== "string" || apiVersion === "") throw new TypeError("apiVersion must be a nonempty string");
  if (typeof dimensions !== "number" || !(VERTEX_DIMENSIONS as readonly number[]).includes(dimensions)) {
    throw new TypeError("dimensions must be 128, 256, 512 or 1408");
  }
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("fetch must be a function");
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError("timeoutMs must be a nonnegative number");
  const fetchImpl = (fetchOption ?? fetch) as typeof fetch;
  const host = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
  const url = `https://${host}/${apiVersion}/${vertexPath(project, location)}/publishers/google/models/${model}:predict`;

  type Instance = { text: string } | { image: { bytesBase64Encoded: string; mimeType: string } };

  async function request(instance: Instance, field: "imageEmbedding" | "textEmbedding", call?: EmbedCallOptions): Promise<number[]> {
    const observation = observeEmbeddingRequest("vertex", model, 1, call);
    try {
      const vector = await send(instance, field, observation.call);
      await observation.finish(undefined, false);
      return vector;
    } catch (error) {
      if (isEmbeddingSendRefusal(error)) throw error;
      await observation.finish(undefined, true);
      throw error instanceof MultimodalRetrievalError ? error : withRedirectReason(new MultimodalRetrievalError("embed_failed"), error);
    }
  }

  async function send(instance: Instance, field: "imageEmbedding" | "textEmbedding", call?: EmbedCallOptions): Promise<number[]> {
    const token = await (getToken as () => Promise<string> | string)();
    const response = await sendEmbeddingRequest(fetchImpl, call, url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ instances: [instance], parameters: { dimension: dimensions } }),
      ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {})
    });
    if (!response.ok) return fail("embed_failed");
    const body: unknown = await response.json();
    const prediction = embeddingField(embeddingField(body, "predictions"), "0");
    const values = embeddingField(prediction, field);
    if (!Array.isArray(values) || values.length !== dimensions) return fail("embed_failed");
    const vector: number[] = [];
    for (let i = 0; i < values.length; i += 1) {
      const value = embeddingField(values, String(i));
      if (typeof value !== "number" || !Number.isFinite(value)) return fail("embed_failed");
      vector.push(value);
    }
    return vector;
  }

  async function embedImages(images: readonly MultimodalImage[], call?: EmbedCallOptions): Promise<number[][]> {
    const checked = readItems(images).map(readImage);
    const vectors: number[][] = [];
    for (const image of checked) {
      const bytesBase64Encoded = Buffer.from(image.bytes).toString("base64");
      vectors.push(await request({ image: { bytesBase64Encoded, mimeType: image.mediaType } }, "imageEmbedding", call));
    }
    return vectors;
  }

  async function embedTexts(texts: readonly string[], call?: EmbedCallOptions): Promise<number[][]> {
    const checked = readItems(texts).map(readText);
    const vectors: number[][] = [];
    for (const text of checked) vectors.push(await request({ text }, "textEmbedding", call));
    return vectors;
  }

  return { id: `vertex-multimodal-embedder:${model}@${dimensions}`, dimensions, embedImages, embedTexts, embedBatch: (texts) => embedTexts(texts) };
}

/** An image given to {@link MultimodalIndex.addImages}. */
export interface MultimodalImageInput extends MultimodalImage {
  /** Stable id; `createId("image")` when absent. An existing id is replaced. */
  readonly id?: string;
  /** Application metadata, stored and returned as a detached copy (it must support structuredClone). */
  readonly metadata?: Record<string, unknown>;
}

/** Options of {@link MultimodalIndex.retrieve}. */
export interface MultimodalRetrieveOptions {
  /** Text documents to return: an integer from 0 to {@link MULTIMODAL_LIMITS}.maxK. @default 4 */
  readonly k?: number;
  /** Images to return: an integer from 0 to {@link MULTIMODAL_LIMITS}.maxImageK. @default 4 */
  readonly imageK?: number;
  /** Cancels the retrieval. */
  readonly signal?: AbortSignal;
}

/** One retrieved image, a detached copy. */
export interface MultimodalImageHit {
  readonly id: string;
  readonly mediaType: "image/png" | "image/jpeg";
  readonly bytes: Uint8Array;
  readonly metadata: Record<string, unknown>;
  /** Cosine similarity to the query. */
  readonly score: number;
}

/** What {@link MultimodalIndex.retrieve} returns, ordered by score descending, then insertion order. */
export interface MultimodalRetrieval {
  readonly texts: { doc: Doc; score: number }[];
  readonly images: MultimodalImageHit[];
}

/** Images next to a text vector store, searched in one embedding space. */
export interface MultimodalIndex {
  /** Embeds all images before storing any; resolves to their ids in input order. */
  addImages(items: readonly MultimodalImageInput[]): Promise<string[]>;
  /** Removes the images with these ids; unknown ids are ignored. */
  deleteImages(ids: readonly string[]): Promise<void>;
  /**
   * Retrieves for a text query (text documents from the text store, images by text-to-image cosine) or for an
   * image query (images by image-to-image cosine). An image query returns no text documents: a VectorStore takes
   * string queries only.
   */
  retrieve(query: string | { readonly image: MultimodalImage }, options?: MultimodalRetrieveOptions): Promise<MultimodalRetrieval>;
}

type StoredImage = { id: string; mediaType: MultimodalImage["mediaType"]; bytes: Uint8Array; metadata: Record<string, unknown>; vector: number[] };

// Matches vector-store.ts: scale before squaring so very large or small finite coordinates neither overflow nor underflow.
function normalized(value: unknown, dimensions: number): number[] {
  if (!Array.isArray(value) || value.length !== dimensions) return fail("embed_failed");
  let scale = 0;
  const vector: number[] = [];
  for (let i = 0; i < dimensions; i += 1) {
    const coordinate = embeddingField(value, String(i));
    if (typeof coordinate !== "number" || !Number.isFinite(coordinate)) return fail("embed_failed");
    scale = Math.max(scale, Math.abs(coordinate));
    vector.push(coordinate);
  }
  if (scale === 0) return vector;
  let squaredNorm = 0;
  for (let i = 0; i < vector.length; i += 1) {
    vector[i] = vector[i]! / scale;
    squaredNorm += vector[i]! * vector[i]!;
  }
  const norm = Math.sqrt(squaredNorm);
  return vector.map((coordinate) => coordinate / norm);
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i]! * b[i]!;
  return Math.max(-1, Math.min(1, dot));
}

function limit(value: unknown, max: number, defaultValue: number): number {
  const chosen = value === undefined ? defaultValue : value;
  if (typeof chosen !== "number" || !Number.isSafeInteger(chosen) || chosen < 0 || chosen > max) return fail("invalid_option");
  return chosen;
}

function readSignal(value: unknown): AbortSignal | undefined {
  if (value !== undefined && !(value instanceof AbortSignal)) return fail("invalid_option");
  return value;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) fail("aborted");
}

/** Embedder failures other than refusals and typed errors become `embed_failed`; an abort wins. */
async function embedding<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  throwIfAborted(signal);
  let result: T;
  try {
    result = await run();
  } catch (error) {
    throwIfAborted(signal);
    if (isEmbeddingSendRefusal(error) || error instanceof MultimodalRetrievalError) throw error;
    throw new MultimodalRetrievalError("embed_failed");
  }
  throwIfAborted(signal);
  return result;
}

function detached(image: StoredImage, score: number): MultimodalImageHit {
  return { id: image.id, mediaType: image.mediaType, bytes: new Uint8Array(image.bytes), metadata: structuredClone(image.metadata), score };
}

/**
 * Images in process memory next to an optional text {@link VectorStore}. The image index is not checkpointed:
 * a restart loses it, so index the images again. Ties keep insertion order; a replaced id keeps its place.
 * Inputs and results are detached copies. At most {@link MULTIMODAL_LIMITS}.maxIndexedImages images are held.
 * Text must be embedded by the same space as the images, for example `new InMemoryVectorStore({ embedder })`.
 */
export function createMultimodalIndex(options: { embedder: MultimodalEmbedder; textStore?: VectorStore }): MultimodalIndex {
  if (!isObject(options)) return fail("invalid_option");
  const embedder = ownField(options, "embedder"), textStore = ownField(options, "textStore");
  if (!isObject(embedder)) return fail("invalid_option");
  const embedImages = ownField(embedder, "embedImages"), embedTexts = ownField(embedder, "embedTexts");
  const declared = ownField(embedder, "dimensions");
  if (typeof embedImages !== "function" || typeof embedTexts !== "function") return fail("invalid_option");
  if (typeof declared !== "number" || !Number.isSafeInteger(declared) || declared <= 0) return fail("invalid_option");
  const dimensions: number = declared;
  if (textStore !== undefined && (!isObject(textStore) || typeof ownField(textStore, "similaritySearchWithScore") !== "function")) return fail("invalid_option");
  const store = textStore as VectorStore | undefined;
  const images = new Map<string, StoredImage>();

  const embedImageVectors = (batch: readonly MultimodalImage[], signal?: AbortSignal) =>
    embedding(signal, () => (embedImages as MultimodalEmbedder["embedImages"]).call(embedder, batch));
  const embedTextVectors = (batch: readonly string[], signal?: AbortSignal) =>
    embedding(signal, () => (embedTexts as MultimodalEmbedder["embedTexts"]).call(embedder, batch));

  async function addImages(items: readonly MultimodalImageInput[]): Promise<string[]> {
    const inputs = readItems(items);
    const prepared = inputs.map((input) => {
      const image = readImage(input);
      const object = input as object;
      const suppliedId = ownData(object, "id");
      if (suppliedId !== undefined && (typeof suppliedId !== "string" || suppliedId === "")) return fail("invalid_option");
      const metadata = ownData(object, "metadata");
      if (metadata !== undefined && (!isObject(metadata) || Array.isArray(metadata))) return fail("invalid_option");
      let copy: Record<string, unknown>;
      try { copy = structuredClone(metadata ?? {}) as Record<string, unknown>; } catch { return fail("invalid_option"); }
      return { id: suppliedId ?? createId("image"), mediaType: image.mediaType, bytes: new Uint8Array(image.bytes), metadata: copy };
    });
    if (prepared.length === 0) return [];
    const added = new Set(prepared.map((image) => image.id));
    const fresh = (): number => [...added].filter((id) => !images.has(id)).length;
    if (images.size + fresh() > MULTIMODAL_LIMITS.maxIndexedImages) return fail("too_large");
    const raw = await embedImageVectors(prepared.map(({ bytes, mediaType }) => ({ bytes, mediaType })));
    const vectors = readItems(raw);
    if (vectors.length !== prepared.length) return fail("embed_failed");
    const normalizedVectors = vectors.map((vector) => normalized(vector, dimensions));
    if (images.size + fresh() > MULTIMODAL_LIMITS.maxIndexedImages) return fail("too_large");
    prepared.forEach((image, index) => images.set(image.id, { ...image, vector: normalizedVectors[index]! }));
    return prepared.map((image) => image.id);
  }

  async function deleteImages(ids: readonly string[]): Promise<void> {
    const checked = readItems(ids).map((id) => (typeof id === "string" && id !== "" ? id : fail("invalid_option")));
    for (const id of checked) images.delete(id);
  }

  async function retrieve(query: string | { readonly image: MultimodalImage }, retrieveOptions: MultimodalRetrieveOptions = {}): Promise<MultimodalRetrieval> {
    if (!isObject(retrieveOptions)) return fail("invalid_option");
    const k = limit(ownData(retrieveOptions, "k"), MULTIMODAL_LIMITS.maxK, 4);
    const imageK = limit(ownData(retrieveOptions, "imageK"), MULTIMODAL_LIMITS.maxImageK, 4);
    const signal = readSignal(ownData(retrieveOptions, "signal"));
    let text: string | undefined, image: MultimodalImage | undefined;
    if (typeof query === "string") text = query;
    else if (isObject(query)) image = readImage(ownData(query, "image"));
    else return fail("invalid_option");
    throwIfAborted(signal);

    const candidates = Array.from(images.values());
    const texts: MultimodalRetrieval["texts"] = [];
    if (text !== undefined && store !== undefined && k > 0) {
      const found = await store.similaritySearchWithScore(text, k);
      throwIfAborted(signal);
      for (const [doc, score] of found) texts.push({ doc: structuredClone(doc), score });
    }
    const hits: MultimodalImageHit[] = [];
    if (imageK > 0 && candidates.length > 0) {
      const [raw] = text !== undefined ? await embedTextVectors([text], signal) : await embedImageVectors([image!], signal);
      const vector = normalized(raw, dimensions);
      const ranked = candidates.map((candidate, order) => ({ candidate, order, score: cosine(candidate.vector, vector) }))
        .sort((a, b) => b.score - a.score || a.order - b.order).slice(0, imageK);
      for (const { candidate, score } of ranked) hits.push(detached(candidate, score));
    }
    throwIfAborted(signal);
    return { texts, images: hits };
  }

  return { addImages, deleteImages, retrieve };
}

/** Options for {@link createMultimodalQueryEngine}. Only own properties are read. */
export interface MultimodalQueryEngineOptions {
  /** Retrieves the text and the images. */
  readonly index: MultimodalIndex;
  /** The model that answers. It needs `"image"` in `supports` to receive image bytes. */
  readonly provider: ModelProvider;
  /** Model name in the request. @default the provider's id */
  readonly model?: string;
  /** Text documents to retrieve: an integer from 0 to {@link MULTIMODAL_LIMITS}.maxK. @default 4 */
  readonly k?: number;
  /** Images to retrieve: an integer from 0 to {@link MULTIMODAL_LIMITS}.maxImageK. @default 4 */
  readonly imageK?: number;
  /**
   * Upper bound on the input tokens of the images sent, by `responsesImageTokenUpperBound`; an image whose
   * bytes cannot be read costs `RESPONSES_IMAGE_TOKEN_CEILING`. @default 100000
   */
  readonly maxImageTokens?: number;
  /** Instructions placed first in the message. */
  readonly systemPrompt?: string;
  /** Cancels every query of this engine. */
  readonly signal?: AbortSignal;
}

/** The answer and where it came from. */
export interface MultimodalAnswer {
  readonly answer: string;
  readonly sources: {
    /** Labels `text 1`, `text 2`, ... in rank order. */
    readonly texts: { label: string; id?: string; score: number }[];
    /** Every retrieved image in rank order; `sent` is false for one the model did not receive as an image. */
    readonly images: { label: string; id: string; score: number; sent: boolean }[];
  };
  readonly usage: ModelUsage;
}

/** Answers questions with retrieved text and images. */
export interface MultimodalQueryEngine {
  query(question: string, call?: { readonly signal?: AbortSignal }): Promise<MultimodalAnswer>;
}

const USAGE_FIELDS = [
  "inputTokens", "outputTokens", "reasoningTokens", "totalTokens", "cacheReadInputTokens", "cacheWriteInputTokens", "cacheWrite1hInputTokens", "providerReportedCost", "costUsd"
] as const;

/**
 * Retrieves, sends one user message (text documents, then each image as a `[image N]` label and an image part,
 * then the question) in a direct model call with no run trace, and returns the answer with its sources.
 * Images go in rank order, at most {@link MULTIMODAL_LIMITS}.maxAnswerImages, while their token bound fits
 * `maxImageTokens`. A provider without `"image"` in `supports` gets a text placeholder for each image.
 */
export function createMultimodalQueryEngine(options: MultimodalQueryEngineOptions): MultimodalQueryEngine {
  if (!isObject(options)) return fail("invalid_option");
  const index = ownField(options, "index"), provider = ownField(options, "provider");
  if (!isObject(index) || typeof ownField(index, "retrieve") !== "function") return fail("invalid_option");
  if (!isObject(provider)) return fail("invalid_option");
  const generate = ownField(provider, "generate"), providerId = ownField(provider, "id");
  if (typeof generate !== "function" || typeof providerId !== "string") return fail("invalid_option");
  const model = ownField(options, "model") ?? providerId;
  if (typeof model !== "string" || model.trim() === "") return fail("invalid_option");
  const k = limit(ownField(options, "k"), MULTIMODAL_LIMITS.maxK, 4);
  const imageK = limit(ownField(options, "imageK"), MULTIMODAL_LIMITS.maxImageK, 4);
  const maxImageTokens = ownField(options, "maxImageTokens") ?? 100_000;
  if (typeof maxImageTokens !== "number" || !Number.isSafeInteger(maxImageTokens) || maxImageTokens < 0) return fail("invalid_option");
  const systemPrompt = ownField(options, "systemPrompt");
  if (systemPrompt !== undefined && typeof systemPrompt !== "string") return fail("invalid_option");
  const engineSignal = readSignal(ownField(options, "signal"));
  const supports = ownField(provider, "supports");
  const acceptsImages = Array.isArray(supports) && supports.includes("image");

  async function query(question: string, call: { readonly signal?: AbortSignal } = {}): Promise<MultimodalAnswer> {
    if (typeof question !== "string" || question.trim() === "" || !isObject(call)) return fail("invalid_option");
    const callSignal = readSignal(ownData(call, "signal"));
    const signals = [engineSignal, callSignal].filter((signal): signal is AbortSignal => signal !== undefined);
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    throwIfAborted(signal);

    const retrieved = await (index as MultimodalIndex).retrieve(question, { k, imageK, ...(signal === undefined ? {} : { signal }) });
    throwIfAborted(signal);

    // Only the first maxAnswerImages can be sent, so only those are encoded.
    const encoded = retrieved.images.slice(0, MULTIMODAL_LIMITS.maxAnswerImages).map((image) => Buffer.from(image.bytes).toString("base64"));
    // Images in rank order that fit the count and token budget.
    const withinBudget = firstOverBudget(encoded, maxImageTokens);
    const sent = retrieved.images.map((_, i) => i < withinBudget && acceptsImages);

    const parts: ContentPart[] = [];
    if (systemPrompt !== undefined && systemPrompt !== "") parts.push({ type: "text", text: systemPrompt });
    retrieved.texts.forEach(({ doc }, i) => parts.push({ type: "text", text: `[text ${i + 1}]\n${doc.pageContent}` }));
    // A text-only provider sees a placeholder in each chosen image's place.
    const chosen = encoded.map((_, i) => i).filter((i) => i < withinBudget);
    for (const i of chosen) {
      const hit = retrieved.images[i]!;
      parts.push({ type: "text", text: `[image ${i + 1}]` });
      const part: ContentPart = { type: "image", mimeType: hit.mediaType, data: encoded[i]! };
      parts.push(acceptsImages ? part : { type: "text", text: toolResultMediaPlaceholder(part, "the model does not accept images") });
    }
    parts.push({ type: "text", text: `Question: ${question}\nCite the sources you use as [text N] or [image N].` });

    const request: ModelRequest = {
      agent: { id: "omega-multimodal-query-engine", name: "Multimodal query engine", instructions: "", model },
      messages: [{ role: "user", content: parts }],
      tools: [],
      modalities: acceptsImages ? ["text", "image"] : ["text"],
      ...(signal === undefined ? {} : { signal })
    };
    let response: ModelResponse;
    try {
      response = await (generate as ModelProvider["generate"]).call(provider, request);
    } catch {
      throwIfAborted(signal);
      return fail("model_failed");
    }
    throwIfAborted(signal);
    if (!isObject(response)) return fail("model_failed");
    const decline = Object.getOwnPropertyDescriptor(response, "decline")?.value as unknown;
    if (decline !== undefined && decline !== null) return fail("model_failed");
    const answer = textOf(Object.getOwnPropertyDescriptor(response, "content")?.value);
    const usage: Record<string, number> = {};
    const reported = Object.getOwnPropertyDescriptor(response, "usage")?.value as unknown;
    if (isObject(reported)) {
      for (const field of USAGE_FIELDS) {
        const value = Object.getOwnPropertyDescriptor(reported, field)?.value as unknown;
        if (typeof value === "number" && Number.isFinite(value)) usage[field] = value;
      }
    }
    return {
      answer,
      sources: {
        texts: retrieved.texts.map(({ doc, score }, i) => ({ label: `text ${i + 1}`, ...(doc.id === undefined ? {} : { id: doc.id }), score })),
        images: retrieved.images.map((hit, i) => ({ label: `image ${i + 1}`, id: hit.id, score: hit.score, sent: sent[i]! }))
      },
      usage: usage as ModelUsage
    };
  }

  return { query };
}

/** The index of the first image that does not fit the count or token budget, or the image count. */
function firstOverBudget(encoded: readonly string[], maxImageTokens: number): number {
  let spent = 0;
  for (let i = 0; i < encoded.length; i += 1) {
    const cost = responsesImageTokenUpperBound(imageDimensionsFromBase64(encoded[i]!));
    if (i >= MULTIMODAL_LIMITS.maxAnswerImages || spent + cost > maxImageTokens) return i;
    spent += cost;
  }
  return encoded.length;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return fail("model_failed");
  let text = "";
  for (const part of content as unknown[]) {
    if (!isObject(part)) return fail("model_failed");
    const type = Object.getOwnPropertyDescriptor(part, "type")?.value as unknown;
    if (type !== "text") continue;
    const value = Object.getOwnPropertyDescriptor(part, "text")?.value as unknown;
    if (typeof value !== "string") return fail("model_failed");
    text += value;
  }
  return text;
}
// At the end so that no line above it moves (the docs cite this file by line number).
import { vertexPath } from "./path-segment.js";
import { withRedirectReason } from "./same-host-fetch.js";
