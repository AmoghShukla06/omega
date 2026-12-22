/**
 * bedrock-embedder.ts — semantic text embeddings from Amazon Titan Text Embeddings and Cohere Embed on Bedrock.
 *
 * Cohere Embed (`cohere.embed-english-v3`, `cohere.embed-multilingual-v3`, `cohere.embed-v4:0`) is
 * asymmetric and takes up to 96 texts per call: body `{ texts, input_type }`, answer `{ embeddings }`.
 *
 * Implements the memory layer's `MemoryEmbedder` port, like `createVertexEmbedder`, against InvokeModel:
 *   POST https://bedrock-runtime.<region>.amazonaws.com/model/<model id>/invoke
 *   body { inputText, dimensions? }   resp { embedding: number[], inputTextTokenCount }
 * Titan takes one text per request, so a chunk of `maxBatch` texts is that many requests at once.
 *
 * Authentication is the Bedrock chat provider's (`bedrock-provider.ts`): a Bedrock API key as a bearer
 * token, or a SigV4 signature (`aws-sigv4.ts`, service `bedrock`) from the standard AWS credentials
 * (`aws-credentials.ts`). The region and the credentials are read on the first request. A failed read
 * of either is tried again on the next request, and a 401/403 answer makes it read the credentials again.
 *
 * It keeps the Vertex embedder's invariants through `fail-soft-embedder.ts`: a failed request becomes
 * lexical fallback vectors marked `degraded`, an empty text is never sent, and a vector of the wrong
 * length is a failure. Titan's text models are symmetric, so the `MemoryEmbeddingKind` a caller passes
 * is ignored and the cache is keyed by text alone.
 */

import type { AwsCredentials } from "@omega/memory/backends";
import { resolveAwsCredentials, resolveAwsRegion, type AwsCredentialProvider } from "./aws-credentials.js";
import { signAwsRequest } from "./aws-sigv4.js";
import type { MemoryEmbeddingKind } from "@omega/memory/machinery";
import { checkEmbeddingDimensions, createFailSoftEmbedder, embeddingTimeout } from "./fail-soft-embedder.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";
import { activeEmbeddingRecorder, embeddingField, observeEmbeddingRequest } from "./trace-context/active-embedding-recorder.js";

/** The model used when `model` is not set: Titan Text Embeddings V2. */
export const BEDROCK_EMBEDDING_DEFAULT_MODEL = "amazon.titan-embed-text-v2:0" as const;

const KNOWN_DIMENSIONS: Readonly<Record<string, number>> = {
  "amazon.titan-embed-text-v2:0": 1024,
  "amazon.titan-embed-text-v1": 1536,
  // Cohere Embed on Bedrock (https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-embed-v3.html and -v4.html).
  "cohere.embed-english-v3": 1024,
  "cohere.embed-multilingual-v3": 1024,
  "cohere.embed-v4:0": 1536,
  "cohere.embed-v4": 1536
};

/** Cohere Embed models take up to 96 texts and an `input_type` in one InvokeModel call. */
const COHERE_BATCH = 96;
/** A geography prefix (`us.`, `eu.`, `apac.`) on an inference-profile id is allowed before `cohere.embed`. */
const GEO_PREFIX = /^[a-z]{2,6}\.(?=cohere\.embed)/;
const isCohere = (model: string): boolean => /^(?:[a-z]{2,6}\.)?cohere\.embed/.test(model);

/** The default vector length of a Titan or Cohere Embed model this embedder knows (a geography prefix is ignored), or `undefined`. */
export function bedrockEmbeddingDimensions(model: string): number | undefined {
  return KNOWN_DIMENSIONS[model.trim().replace(GEO_PREFIX, "")];
}

export interface BedrockEmbedderOptions {
  /**
   * The Titan text embedding or Cohere Embed model id (`cohere.embed-english-v3`, `cohere.embed-multilingual-v3`,
   * `cohere.embed-v4:0`, optionally with a geography prefix such as `us.`), sent in the URL path. It is part of the embedder's `id`.
   *
   * @default "amazon.titan-embed-text-v2:0"
   */
  readonly model?: string;
  /** The AWS region. When absent: `AWS_REGION`, `AWS_DEFAULT_REGION`, then the profile's `region`. */
  readonly region?: string;
  /**
   * Credentials to sign with: static keys, or a function called before every request (an AWS SDK
   * credential provider fits). When absent, a Bedrock API key, then the access-key variables, then the
   * shared profile files.
   */
  readonly credentials?: AwsCredentials | AwsCredentialProvider;
  /**
   * A Bedrock API key, sent as `authorization: Bearer` instead of a SigV4 signature. When absent and no
   * `credentials` or `profile` is given, `AWS_BEARER_TOKEN_BEDROCK` is used when it is set.
   */
  readonly apiKey?: string;
  /** The shared-config profile to sign with. When set, the access-key and API-key variables are not used. */
  readonly profile?: string;
  /**
   * Where the `AWS_*` variables are read.
   *
   * @default process.env
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Reads a shared config or credentials file, resolving `undefined` when it is missing. When absent, the file system. */
  readonly readFile?: (path: string) => Promise<string | undefined>;
  /**
   * The runtime endpoint, for a VPC endpoint or a proxy; requests go to `<endpoint>/model/<id>/invoke`.
   * When absent, `https://bedrock-runtime.<region>.amazonaws.com`.
   */
  readonly endpoint?: string;
  /**
   * The length of each vector. When absent, the known length of `model`; another model needs it, and
   * building the embedder throws without it. A returned vector of another length is treated as a
   * failure. For a Titan V2 model, a length other than 1024 is also sent as the request's `dimensions`
   * (V2 takes 256, 512 or 1024). For Cohere Embed v4 a length other than 1536 is sent as `output_dimension`
   * (256, 512, 1024 or 1536).
   */
  readonly dimensions?: number;
  /**
   * Titan: the most requests sent at once, one text each. Cohere Embed: the most texts in one call, capped at 96.
   *
   * @default 8
   */
  readonly maxBatch?: number;
  /**
   * How long one request may take, in milliseconds, before it is aborted and its texts fall back. A
   * value of 0 or less sets no deadline.
   *
   * @default 30000
   */
  readonly timeoutMs?: number;
  /** The `fetch` implementation to call Bedrock with, captured when the embedder is built. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** The signing clock. When absent, the current time. */
  readonly now?: () => Date;
  /**
   * Called with the reason when a request fails and fallback vectors are used instead; the failure
   * itself is not thrown. Use it to report that search is running on the lexical fallback.
   */
  readonly onFallback?: (reason: string) => void;
}

type BedrockAuth =
  | { readonly kind: "bearer"; readonly token: string }
  | { readonly kind: "sigv4"; readonly credentials: () => Promise<AwsCredentials> };

/**
 * Build a `MemoryEmbedder` backed by Titan Text Embeddings on Amazon Bedrock, with per-text caching and
 * fail-soft degradation to a deterministic lexical fallback. Its `id` is `bedrock-embedder:<model>@<length>`.
 * Throws only when it is built: for both `credentials` and `apiKey`, a `dimensions` that is not a
 * positive integer, or a model whose length is unknown and not given.
 */
export function createBedrockEmbedder(options: BedrockEmbedderOptions = {}): BatchMemoryEmbedder {
  const label = "bedrock embed";
  if (options.credentials !== undefined && options.apiKey !== undefined) {
    throw new Error("createBedrockEmbedder: pass either credentials or an apiKey, not both.");
  }
  const model = (options.model ?? BEDROCK_EMBEDDING_DEFAULT_MODEL).trim();
  const modelSegment = pathSegment(model, "createBedrockEmbedder: model");
  const known = bedrockEmbeddingDimensions(model);
  if (options.dimensions === undefined && known === undefined) {
    throw new RangeError(`createBedrockEmbedder: the vector length of "${model}" is not known; set dimensions to the length it returns.`);
  }
  const dimensions = checkEmbeddingDimensions("createBedrockEmbedder", options.dimensions ?? known);
  const cohere = isCohere(model);
  const sendDimensions = (model.includes("titan-embed-text-v2") || model.includes("cohere.embed-v4")) && dimensions !== known;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  // Keys stay in this closure: nothing on the returned object holds them.
  const { credentials, apiKey, profile } = options;
  const environment = {
    env: options.env ?? (typeof process !== "undefined" ? process.env : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(options.readFile !== undefined ? { readFile: options.readFile } : {})
  };
  let resolvedAuth: Promise<BedrockAuth> | undefined;
  let resolvedRegion: Promise<string> | undefined;

  /** Reads a value once; a failed read is retried on the next request. */
  function once<T>(current: Promise<T> | undefined, read: () => Promise<T>, keep: (value: Promise<T> | undefined) => void): Promise<T> {
    if (current !== undefined) return current;
    const pending = read();
    keep(pending);
    pending.catch(() => keep(undefined));
    return pending;
  }

  const region = (): Promise<string> =>
    once(resolvedRegion, async () => {
      const found = options.region ?? (await resolveAwsRegion(environment));
      if (found === undefined) throw new Error(`${label}: no AWS region: set AWS_REGION, pass region, or set region in the AWS profile.`);
      return found;
    }, (value) => (resolvedRegion = value));

  const auth = (): Promise<BedrockAuth> =>
    once(resolvedAuth, async () => {
      if (typeof credentials === "function") return { kind: "sigv4", credentials: async () => credentials() };
      if (credentials !== undefined) return { kind: "sigv4", credentials: async () => credentials };
      const bearer = apiKey ?? (profile === undefined ? environment.env.AWS_BEARER_TOKEN_BEDROCK : undefined);
      if (bearer !== undefined && bearer.trim().length > 0) return { kind: "bearer", token: bearer.trim() };
      try {
        const found = await resolveAwsCredentials(environment);
        return { kind: "sigv4", credentials: async () => found };
      } catch (error) {
        throw new Error(`${label}: ${(error as Error).message} A Bedrock API key in AWS_BEARER_TOKEN_BEDROCK also works.`);
      }
    }, (value) => (resolvedAuth = value));

  /** One InvokeModel call: signs `payload` and returns the parsed JSON answer. */
  async function invoke(payload: string, url: string, at: string, signer: BedrockAuth, call?: EmbedCallOptions): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (signer.kind === "bearer") {
      headers.authorization = `Bearer ${signer.token}`;
    } else {
      const signed = signAwsRequest(
        { method: "POST", url, headers, body: payload },
        { credentials: await signer.credentials(), region: at, service: "bedrock", date: now(), contentSha256Header: true }
      );
      Object.assign(headers, signed.headers);
    }
    const response = await sendEmbeddingRequest(fetchImpl, call, url, { method: "POST", headers, body: payload, ...embeddingTimeout(timeoutMs) });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) resolvedAuth = undefined;
      const type = (response.headers.get("x-amzn-errortype") ?? "").split(":")[0];
      const body = await response.text().catch(() => "");
      throw new Error(`${label} failed: ${response.status} ${type ? `${type} ` : ""}${body.slice(0, 200)}`);
    }
    return (await response.json()) as Record<string, unknown>;
  }

  async function embedOne(text: string, url: string, at: string, signer: BedrockAuth, call?: EmbedCallOptions): Promise<number[]> {
    const observation = observeEmbeddingRequest("bedrock", model, 1, call);
    try {
      const json = await invoke(JSON.stringify({ inputText: text, ...(sendDimensions ? { dimensions } : {}) }), url, at, signer, observation.call);
      const vector = embeddingField(json, "embedding");
      if (!Array.isArray(vector) || vector.length !== dimensions || !vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
        throw new Error(`${label}: the response has no valid embedding`);
      }
      await observation.finish(embeddingField(json, "inputTextTokenCount"), false);
      return vector as number[];
    } catch (error) { if (!isEmbeddingSendRefusal(error)) await observation.finish(undefined, true); throw error; }
  }

  /** Cohere Embed: all texts in one call; the answer is a list of vectors, or `{ float: [...] }` when typed. */
  async function embedCohere(texts: readonly string[], kind: MemoryEmbeddingKind | undefined, url: string, at: string, signer: BedrockAuth, call?: EmbedCallOptions): Promise<number[][]> {
    const payload = JSON.stringify({
      texts,
      input_type: kind === "document" ? "search_document" : "search_query",
      ...(sendDimensions ? { output_dimension: dimensions } : {})
    });
    const json = await invoke(payload, url, at, signer, call);
    const found = Array.isArray(json.embeddings) ? json.embeddings : (json.embeddings as { float?: unknown } | undefined)?.float;
    if (!Array.isArray(found)) throw new Error(`${label}: the response has no embeddings`);
    return found as number[][];
  }

  async function request(texts: readonly string[], kind: MemoryEmbeddingKind | undefined, call?: EmbedCallOptions): Promise<number[][]> {
    const at = await region();
    const base = (options.endpoint ?? `https://bedrock-runtime.${at}.amazonaws.com${at.startsWith("cn-") ? ".cn" : ""}`).replace(/\/+$/, "");
    const url = `${base}/model/${modelSegment}/invoke`;
    const signer = await auth();
    if (cohere) return embedCohere(texts, kind, url, at, signer, call);
    // In a run, let each in-flight completion record before an ordinary failure settles the chunk.
    return collectBedrockEmbeddings(texts.map((text) => embedOne(text, url, at, signer, call)), call ?? (activeEmbeddingRecorder() ? {} : undefined));
  }

  return createFailSoftEmbedder({
    id: `bedrock-embedder:${model}@${dimensions}`,
    dimensions,
    maxBatch: cohere ? Math.min(options.maxBatch ?? COHERE_BATCH, COHERE_BATCH) : (options.maxBatch ?? 8),
    asymmetric: cohere,
    label,
    request,
    onFallback: options.onFallback
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { sendEmbeddingRequest, isEmbeddingSendRefusal, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { pathSegment } from "./path-segment.js";

/** A fast provider failure must not hide a later refusal from another Titan invocation in the chunk. */
function collectBedrockEmbeddings(requests: readonly Promise<number[]>[], call: EmbedCallOptions | undefined): Promise<number[][]> {
  if (call === undefined) return Promise.all(requests); // Preserve the legacy fail-fast path without call options.
  let failure: { error: unknown } | undefined;
  return Promise.all(requests.map(request => request.catch(error => {
    if (isEmbeddingSendRefusal(error)) throw error; // Refuse immediately, even if another request is still pending.
    failure ??= { error }; // Defer ordinary fallback until every outstanding admission has been decided.
    return []; // This placeholder never escapes: the failure below wins over successful vectors.
  }))).then(vectors => {
    if (failure !== undefined) throw failure.error;
    return vectors;
  });
}
