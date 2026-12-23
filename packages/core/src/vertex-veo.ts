// Vertex AI Veo video-generation provider — the house VIDEO model, mirroring the Imagen provider's auth
// (service-account JWT-bearer token) but on Veo's LONG-RUNNING (async) predict flow. This is what makes the
// VIDEO deliverable produce a REAL mp4 instead of a storyboard, staying inside the Google house-model family.
//
// Veo is NOT synchronous — it is a two-call poll pattern on the regional aiplatform host:
//   1. START:  POST .../publishers/google/models/{model}:predictLongRunning
//              body { instances: [{ prompt }], parameters: { durationSeconds, aspectRatio, sampleCount } }
//              → { name: "projects/.../operations/{id}" }         (OMIT storageUri ⇒ inline base64 bytes)
//   2. POLL:   POST .../publishers/google/models/{model}:fetchPredictOperation
//              body { operationName: "<name>" }  → repeat until { done: true }
//              done ⇒ response.videos[0].bytesBase64Encoded (mp4) + mimeType
// Generation takes ~1–2 min (fast) up to several minutes, so the adapter polls with a bounded budget.

import { createServiceAccountTokenSource, type ServiceAccount } from "./vertex-auth.js";
import type { GeneratedMedia, VideoPort } from "./harness-os/deliverables/types.js";

export interface VertexVeoProviderOptions {
  readonly serviceAccount: ServiceAccount;
  readonly project: string;
  /** A Veo-serving REGION (e.g. "us-central1"). Veo is NOT served on "global". */
  readonly location: string;
  /** e.g. "veo-3.0-fast-generate-001" (GA, fast/cheaper) or "veo-3.0-generate-001" (GA, native audio). */
  readonly model: string;
  readonly apiVersion?: string;
  readonly fetch?: typeof fetch;
  /** Override the token source (tests). Default: mint from `serviceAccount`. */
  readonly tokenSource?: () => Promise<string>;
  /** Max wall-clock to wait for the video job before giving up (ms). Default 5 min. */
  readonly pollTimeoutMs?: number;
  /** Interval between poll calls (ms). Default 10s. */
  readonly pollIntervalMs?: number;
  /** Sleep hook (tests inject a no-op). Default a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Veo text-to-video accepts only a fixed set of clip lengths; snap an arbitrary request to the nearest one so a
 *  caller-chosen duration (e.g. an LLM picking "5s") never fails the whole job. */
const VEO_DURATIONS: readonly number[] = [4, 6, 8];
function snapDuration(seconds: number): number {
  let best = 8;
  for (const d of VEO_DURATIONS) {
    if (Math.abs(d - seconds) < Math.abs(best - seconds)) best = d;
  }
  return best;
}

interface VeoOperation {
  readonly name?: string;
  readonly done?: boolean;
  readonly error?: { readonly message?: string };
  readonly response?: {
    readonly videos?: readonly { readonly bytesBase64Encoded?: string; readonly gcsUri?: string; readonly mimeType?: string }[];
    readonly raiMediaFilteredCount?: number;
    readonly raiMediaFilteredReasons?: readonly string[];
  };
}

/** Build the Vertex Veo provider. Construction only — no network until `generateVideo` is called. */
export function createVertexVeoProvider(options: VertexVeoProviderOptions): VideoPort {
  const fetchImpl = sameHostFetch(options.fetch ?? fetch);
  const apiVersion = options.apiVersion ?? "v1";
  const token = guardVertexTokenSource(
    options.tokenSource ?? createServiceAccountTokenSource(options.serviceAccount, options.fetch !== undefined ? { fetch: options.fetch } : {}),
    options.tokenSource !== undefined ? "tokenSource" : "serviceAccount",
    "createVertexVeoProvider"
  );
  const sleep = options.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
  const pollTimeoutMs = options.pollTimeoutMs ?? 5 * 60_000;
  const pollIntervalMs = options.pollIntervalMs ?? 10_000;
  const host = `${options.location}-aiplatform.googleapis.com`;
  const base = `https://${host}/${apiVersion}/${vertexPath(options.project, options.location)}/publishers/google/models/${options.model}`;

  return {
    id: `vertex-veo:${options.model}`,
    async generateVideo(prompt: string, opts?: { durationSeconds?: number; aspectRatio?: string }): Promise<GeneratedMedia> {
      const accessToken = await token();
      const headers = { authorization: `Bearer ${accessToken}`, "content-type": "application/json" };

      // 1. START the long-running job. No storageUri ⇒ inline base64 bytes come back on the operation.
      const parameters: Record<string, unknown> = { sampleCount: 1 };
      if (opts?.durationSeconds !== undefined) parameters.durationSeconds = snapDuration(opts.durationSeconds);
      if (opts?.aspectRatio !== undefined) parameters.aspectRatio = opts.aspectRatio;
      const startRes = await fetchImpl(`${base}:predictLongRunning`, {
        method: "POST",
        headers,
        body: JSON.stringify({ instances: [{ prompt }], parameters })
      });
      if (!startRes.ok) {
        throw new Error(`vertex veo predictLongRunning failed: ${startRes.status} ${maskSentBearerTokens(await startRes.text())}`);
      }
      const started = (await startRes.json()) as { name?: string };
      const operationName = started.name;
      if (operationName === undefined) {
        throw new Error("vertex veo: predictLongRunning returned no operation name");
      }

      // 2. POLL fetchPredictOperation until done (bounded). Veo uses this dedicated method, not operations.get.
      const deadline = Date.now() + pollTimeoutMs;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        await sleep(pollIntervalMs);
        const pollRes = await fetchImpl(`${base}:fetchPredictOperation`, {
          method: "POST",
          headers,
          body: JSON.stringify({ operationName })
        });
        if (!pollRes.ok) {
          throw new Error(`vertex veo fetchPredictOperation failed: ${pollRes.status} ${maskSentBearerTokens(await pollRes.text())}`);
        }
        const op = (await pollRes.json()) as VeoOperation;
        if (op.error?.message !== undefined) {
          throw new Error(`vertex veo operation failed: ${maskSentBearerTokens(op.error.message)}`);
        }
        if (op.done === true) {
          const video = op.response?.videos?.[0];
          if (video?.bytesBase64Encoded !== undefined) {
            return { bytes: new Uint8Array(Buffer.from(video.bytesBase64Encoded, "base64")), mime: video.mimeType ?? "video/mp4" };
          }
          if ((op.response?.raiMediaFilteredCount ?? 0) > 0) {
            throw new Error(`vertex veo returned no video (safety filter: ${(op.response?.raiMediaFilteredReasons ?? []).join(", ") || "filtered"})`);
          }
          throw new Error("vertex veo operation done but returned no inline video bytes (storageUri path not used)");
        }
        if (Date.now() >= deadline) {
          throw new Error(`vertex veo timed out after ${pollTimeoutMs}ms waiting for operation ${operationName}`);
        }
      }
    }
  };
}
import { guardVertexTokenSource, maskSentBearerTokens } from "./vertex-token-guard.js";
import { vertexPath } from "./path-segment.js";
import { sameHostFetch } from "./same-host-fetch.js";
