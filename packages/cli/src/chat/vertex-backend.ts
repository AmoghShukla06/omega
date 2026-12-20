import {
  builtinModelRegistry,
  createVertexGeminiStreamingProvider,
  resolveVertexCredentialsPath,
  VERTEX_CREDENTIAL_ENV_KEYS,
  type ModelProvider
} from "@omega/core";
import { resolveVertexServiceAccount, vertexCredentialValueLabel } from "../connect/vertex-service-account.js";
import { OmegaConnectStore } from "../connect/store.js";
import { resolveConnectBackend } from "../connect/backend.js";

/**
 * `--backend vertex` — the house model (`gemini-3.5-flash` on Google Vertex AI, service-account auth)
 * as a first-class chat backend.
 *
 * This is deliberately NOT a `ConnectVendor`/`VENDOR_PROFILES` entry: `providers/resolve-selection.ts`
 * and `providers/registry-vendor-parity.test.ts` already model Vertex as a SECOND endpoint on the
 * `google` provider (`transport: "vertex-gemini-stream"`), not a new vendor — `CONNECT_VENDORS` is
 * asserted NOT to contain "vertex". `resolveModelSelection` deliberately refuses to construct that
 * transport locally ("that binding lives on the server side"), because its generic account/env/key-
 * file credential model has no shape for a service-account key. Chat's `--backend` selection is a
 * simpler, older mechanism than that generic multi-account resolver, and IS the right place to bind a
 * service account directly — every other `--backend` here already constructs its provider in this same
 * process from local credential material (API keys), so doing the same for a service-account file is
 * consistent, not a new trust boundary.
 *
 * Reuses `@omega/core`'s `createVertexGeminiStreamingProvider` — the SAME native-streaming Vertex
 * client `model-resolver.ts` (harness) and the registry's `google/vertex` endpoint both name — so
 * there is exactly one place that talks to Vertex over the wire. Streaming (not the buffered
 * OpenAI-compat `createVertexGeminiProvider`) matches what the registry declares for this endpoint and
 * what an interactive chat session needs: real token-by-token deltas.
 */

const VERTEX_ENDPOINT = builtinModelRegistry().endpoint("google", "vertex");

/** The house default model — derived from the registry's `google/vertex` endpoint so the two cannot drift. */
export const VERTEX_DEFAULT_MODEL = VERTEX_ENDPOINT?.defaultModel ?? "gemini-3.5-flash";

/** The endpoint's declared model-override env var (shared with the harness's own model selection). */
export const VERTEX_MODEL_ENV = VERTEX_ENDPOINT?.modelEnv ?? "OMEGA_AGENT_LOOP_MODEL";

/** The documented Google Cloud convention: a path to a service-account JSON key file. */
export const VERTEX_CREDENTIALS_ENV = "GOOGLE_APPLICATION_CREDENTIALS";

/**
 * Legacy Omega override, after OMEGA_VERTEX_CREDS and before GOOGLE_APPLICATION_CREDENTIALS.
 * Credential lookups use core's shared resolver; this literal remains exported for existing callers.
 */
export const VERTEX_SA_OVERRIDE_ENV = "OMEGA_VERTEX_SA";

export type VertexChatBackendResolution =
  | { readonly ok: true; readonly provider: ModelProvider; readonly model: string }
  | { readonly ok: false; readonly reason: string };

export interface ResolveVertexChatBackendOptions {
  /** An explicit `--model`/config model; falls back to `VERTEX_MODEL_ENV`, then the house default. */
  readonly model?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch; /** The wall-clock limit of each model call (`totalTimeoutMs`); the chat passes its client default. */ readonly totalTimeoutMs?: number;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  /** The command the missing-credential message tells the user to retry. Default: `omega chat`. */
  readonly command?: string;
}

/** Resolve `--backend vertex` into a real, live provider — or a typed, actionable failure reason. */
export async function resolveVertexChatBackend(
  options: ResolveVertexChatBackendOptions
): Promise<VertexChatBackendResolution> {
  const env = options.env;
  const model = options.model?.trim() || env[VERTEX_MODEL_ENV]?.trim() || VERTEX_DEFAULT_MODEL;

  // `omega auth login --vertex --adc` stores the imported ADC token in Connect. Reuse that
  // credential here so the built-in `--backend vertex` route and the Connect route share refresh.
  try {
    const stored = await new OmegaConnectStore({ env }).load();
    if (stored.credentials.vertex?.authMode === "oauth") {
      const connected = await resolveConnectBackend({
        vendor: "vertex",
        model,
        env,
        store: new OmegaConnectStore({ env }),
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {})
      });
      if (connected.ok) return { ok: true, provider: connected.provider, model: connected.model };
    }
  } catch {
    // Fall through to the legacy service-account environment path.
  }

  const raw = resolveVertexCredentialsPath(env);
  if (raw === undefined) {
    return {
      ok: false,
      reason:
        `No Vertex service-account credential found. Set one of ${VERTEX_CREDENTIAL_ENV_KEYS.join(", ")} to the path of a Google ` +
        "Cloud service-account JSON key file (see `gcloud iam service-accounts keys create`), then retry " +
        `\`${options.command ?? "omega chat"} --backend vertex\`.`
    };
  }
  const parsed = resolveVertexServiceAccount(raw);
  if (!parsed.ok) {
    const sourceEnv = VERTEX_CREDENTIAL_ENV_KEYS.find((name) => env[name]?.trim());
    return { ok: false, reason: `${sourceEnv} is set to ${vertexCredentialValueLabel(raw)} but ${parsed.reason}` }; // inline key JSON is not echoed
  }
  const project = env.GOOGLE_CLOUD_PROJECT?.trim() || parsed.projectId;
  if (project === undefined || project.length === 0) {
    return {
      ok: false,
      reason:
        "Vertex needs a Google Cloud project. Set GOOGLE_CLOUD_PROJECT (the service-account key has no " +
        "project_id either)."
    };
  }
  const location = env.GOOGLE_CLOUD_LOCATION?.trim() || "global";
  const provider = createVertexGeminiStreamingProvider({
    serviceAccount: parsed.serviceAccount,
    project,
    location,
    model, ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
    ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
  });
  return { ok: true, provider, model };
}

/**
 * Is a Vertex service-account credential NAMED in the environment?
 *
 * Presence only — this deliberately does not read or validate the file. It answers "did somebody point
 * Omega at the house model's credential", which is the signal the startup default needs; whether the file
 * parses is `resolveVertexChatBackend`'s job, and its failure message is the one an operator should see.
 */
export function vertexCredentialPresent(env: NodeJS.ProcessEnv): boolean {
  return resolveVertexCredentialsPath(env) !== undefined;
}
