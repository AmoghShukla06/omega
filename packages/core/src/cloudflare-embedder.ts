/**
 * cloudflare-embedder.ts — semantic text embeddings from Cloudflare Workers AI.
 *
 * Implements the memory layer's `MemoryEmbedder` port against the REST API
 *   POST <baseUrl>/accounts/<accountId>/ai/run/<model>   Authorization: Bearer <api token>
 *   body { text: [...] }   resp { result: { shape, data: number[][] }, success, errors }
 * Endpoint, auth, body, response and the 768-number length of `@cf/baai/bge-base-en-v1.5` as Cloudflare
 * documents them: https://developers.cloudflare.com/api/resources/ai/methods/run/ and
 * https://developers.cloudflare.com/workers-ai/models/bge-base-en-v1.5/ . Lengths of the other models from
 * https://developers.cloudflare.com/workers-ai/models/bge-large-en-v1.5/ (1024) and
 * https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/ (384); pass `dimensions` for any other.
 * Cloudflare does not state a batch limit: `maxBatch` defaults to 50.
 *
 * Workers AI embedding models are symmetric: the kind is accepted and ignored.
 */

import { checkEmbeddingDimensions, createFailSoftEmbedder, embeddingHttpError, embeddingTimeout } from "./fail-soft-embedder.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

/** The model used when `model` is not set. */
export const CLOUDFLARE_EMBEDDING_DEFAULT_MODEL = "@cf/baai/bge-base-en-v1.5" as const;
/** The API root used when `baseUrl` is not set. */
export const CLOUDFLARE_EMBEDDING_DEFAULT_BASE_URL = "https://api.cloudflare.com/client/v4" as const;

const KNOWN_DIMENSIONS: Readonly<Record<string, number>> = {
  "@cf/baai/bge-base-en-v1.5": 768,
  "@cf/baai/bge-large-en-v1.5": 1024,
  "@cf/baai/bge-small-en-v1.5": 384
};

/** The vector length of a Workers AI embedding model this embedder knows, or `undefined`. */
export function cloudflareEmbeddingDimensions(model: string): number | undefined {
  return KNOWN_DIMENSIONS[model.trim()];
}

export interface CloudflareEmbedderOptions {
  /** A Cloudflare API token with Workers AI permission (`CLOUDFLARE_API_TOKEN`), sent as `Authorization: Bearer`. */
  readonly apiToken: string;
  /** The Cloudflare account id (`CLOUDFLARE_ACCOUNT_ID`), part of the URL path. */
  readonly accountId: string;
  /** The Workers AI model, part of the URL path. @default "@cf/baai/bge-base-en-v1.5" */
  readonly model?: string;
  /** The API root that `/accounts/<id>/ai/run/<model>` is appended to. @default "https://api.cloudflare.com/client/v4" */
  readonly baseUrl?: string;
  /** The length of each vector; required for a model other than the bge-base, bge-large and bge-small en-v1.5 ones. Workers AI cannot shorten vectors. */
  readonly dimensions?: number;
  /** The most texts sent in one request. @default 50 */
  readonly maxBatch?: number;
  /** How long one request may take, in milliseconds; 0 or less sets no deadline. @default 30000 */
  readonly timeoutMs?: number;
  /** The `fetch` implementation to call Cloudflare with. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Called with the reason when a request fails and fallback vectors are used instead. */
  readonly onFallback?: (reason: string) => void;
}

interface RunResponse {
  readonly success?: boolean;
  readonly errors?: ReadonlyArray<{ readonly code?: number; readonly message?: string }>;
  readonly result?: { readonly data?: unknown };
}

/**
 * Build a `MemoryEmbedder` backed by Cloudflare Workers AI. Its `id` is `cloudflare-embedder:<model>@<length>`.
 * Throws only when built: for an empty token or account id, a bad `dimensions`, or an unknown model without it.
 */
export function createCloudflareEmbedder(options: CloudflareEmbedderOptions): BatchMemoryEmbedder {
  const label = "cloudflare embed";
  const apiToken = (options.apiToken ?? "").trim();
  const accountId = (options.accountId ?? "").trim();
  if (apiToken.length === 0) throw new Error("createCloudflareEmbedder: apiToken must not be empty.");
  if (accountId.length === 0) throw new Error("createCloudflareEmbedder: accountId must not be empty.");
  const model = (options.model ?? CLOUDFLARE_EMBEDDING_DEFAULT_MODEL).trim();
  if (!model.split("/").every((part) => isPathSegment(part.replace(/%2e/giu, ".")))) {
    throw new TypeError(`createCloudflareEmbedder: no part of model may be empty, "." or "..": it is sent in the URL path.`);
  }
  const known = cloudflareEmbeddingDimensions(model);
  if (options.dimensions === undefined && known === undefined) {
    throw new RangeError(`createCloudflareEmbedder: the vector length of "${model}" is not known; set dimensions to the length it returns.`);
  }
  const dimensions = checkEmbeddingDimensions("createCloudflareEmbedder", options.dimensions ?? known);
  const base = (options.baseUrl ?? CLOUDFLARE_EMBEDDING_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  const url = `${base}/accounts/${pathSegment(accountId, "createCloudflareEmbedder: accountId")}/ai/run/${model}`;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl = options.fetch ?? fetch;

  async function request(texts: readonly string[], _kind: import("@omega/memory/machinery").MemoryEmbeddingKind | undefined, call?: EmbedCallOptions): Promise<number[][]> {
    const response = await sendEmbeddingRequest(fetchImpl, call, url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ text: texts }),
      ...embeddingTimeout(timeoutMs)
    });
    if (!response.ok) throw await embeddingHttpError(label, response);
    const json = (await response.json()) as RunResponse;
    if (json.success === false) {
      const why = (json.errors ?? []).map((error) => `${error.code ?? ""} ${error.message ?? ""}`.trim()).join("; ");
      throw new Error(`${label} failed: ${why || "success was false"}`);
    }
    const data = json.result?.data;
    return Array.isArray(data) ? (data as number[][]) : [];
  }

  return createFailSoftEmbedder({
    id: `cloudflare-embedder:${model}@${dimensions}`,
    dimensions,
    maxBatch: options.maxBatch ?? 50,
    asymmetric: false,
    label,
    request,
    onFallback: options.onFallback
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { sendEmbeddingRequest, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { isPathSegment, pathSegment } from "./path-segment.js";
