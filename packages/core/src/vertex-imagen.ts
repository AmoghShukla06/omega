// Vertex AI Imagen image generation. It authenticates the way the Vertex Gemini provider does (a
// service-account JWT-bearer token, cached) and calls the Imagen `:predict` endpoint, which returns image
// bytes. The token source comes from `vertex-auth`; `fetch` and the token source can be injected, so tests
// run with no network.
//
// ENDPOINT (Imagen requires a REGION, not "global"):
//   POST https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}
//        /publishers/google/models/{model}:predict
//   body     { instances: [{ prompt }], parameters: { sampleCount, aspectRatio?, negativePrompt? } }
//   response { predictions: [{ bytesBase64Encoded, mimeType }] }

import { createServiceAccountTokenSource, type ServiceAccount } from "./vertex-auth.js";

/** Options for `createVertexImagenProvider`. */
export interface VertexImagenProviderOptions {
  /** The service-account key that mints the access token (unless `tokenSource` is given). */
  readonly serviceAccount: ServiceAccount;
  /** The Google Cloud project id the request is billed to. */
  readonly project: string;
  /** An Imagen-serving REGION (e.g. "us-central1"). Imagen is NOT served on "global". */
  readonly location: string;
  /** e.g. "imagen-4.0-generate-001" (quality) or "imagen-4.0-fast-generate-001" (fast). The imagen-3.0* family
   *  was discontinued 2026-06-30 — calling it returns a 404 that misreads as an access denial. */
  readonly model: string;
  /** The Vertex AI REST API version in the endpoint path. Default: `"v1"`. */
  readonly apiVersion?: string;
  /** The `fetch` used for the predict call and, when no `tokenSource` is given, the token exchange. Default: the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Override the token source (tests). Default: mint from `serviceAccount`. */
  readonly tokenSource?: () => Promise<string>;
}

/** One generated image: its raw bytes and media type (`image/png` when the service names none). */
export interface GeneratedImage {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

export interface ImageGenerateOptions {
  /** "1:1" | "9:16" | "16:9" | "3:4" | "4:3". Default the model's own default. */
  readonly aspectRatio?: string;
  /** Things to avoid in the image. */
  readonly negativePrompt?: string;
  /** How many images to return (the caller takes what it needs). Default 1. */
  readonly sampleCount?: number;
}

/** An image-generation service: a text prompt in, image bytes out. `createVertexImagenProvider` returns one. */
export interface ImageProvider {
  /** The provider's id; the Vertex Imagen provider uses `vertex-imagen:<model>`. */
  readonly id: string;
  /** Generate one or more images from a text prompt. Rejects with an `Error` on a non-2xx answer or when no image comes back. */
  generateImages(prompt: string, options?: ImageGenerateOptions): Promise<readonly GeneratedImage[]>;
}

/** Build the Vertex Imagen provider. Construction only — no network until `generateImages` is called. */
export function createVertexImagenProvider(options: VertexImagenProviderOptions): ImageProvider {
  const fetchImpl = sameHostFetch(options.fetch ?? fetch);
  const apiVersion = options.apiVersion ?? "v1";
  const token = guardVertexTokenSource(options.tokenSource ?? createServiceAccountTokenSource(options.serviceAccount, options.fetch !== undefined ? { fetch: options.fetch } : {}), options.tokenSource !== undefined ? "tokenSource" : "serviceAccount", "createVertexImagenProvider");
  // Imagen is served per region: a `location` of "global" gets a 404 from this endpoint.
  const host = `${options.location}-aiplatform.googleapis.com`;
  const url = `https://${host}/${apiVersion}/${vertexPath(options.project, options.location)}/publishers/google/models/${options.model}:predict`;

  return {
    id: `vertex-imagen:${options.model}`,
    async generateImages(prompt: string, opts?: ImageGenerateOptions): Promise<readonly GeneratedImage[]> {
      const accessToken = await token();
      const parameters: Record<string, unknown> = { sampleCount: opts?.sampleCount ?? 1 };
      if (opts?.aspectRatio !== undefined) parameters.aspectRatio = opts.aspectRatio;
      if (opts?.negativePrompt !== undefined) parameters.negativePrompt = opts.negativePrompt;
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ instances: [{ prompt }], parameters })
      });
      if (!res.ok) {
        throw new Error(`vertex imagen predict failed: ${res.status} ${maskSentBearerTokens(await res.text())}`);
      }
      const json = (await res.json()) as { predictions?: readonly { bytesBase64Encoded?: string; mimeType?: string }[] };
      const predictions = json.predictions ?? [];
      const images: GeneratedImage[] = [];
      for (const prediction of predictions) {
        if (prediction.bytesBase64Encoded === undefined) continue;
        images.push({ bytes: new Uint8Array(Buffer.from(prediction.bytesBase64Encoded, "base64")), mime: prediction.mimeType ?? "image/png" });
      }
      if (images.length === 0) {
        throw new Error("vertex imagen returned no images (safety filter or empty prediction)");
      }
      return images;
    }
  };
}
import { guardVertexTokenSource, maskSentBearerTokens } from "./vertex-token-guard.js";
import { vertexPath } from "./path-segment.js";
import { sameHostFetch } from "./same-host-fetch.js";
