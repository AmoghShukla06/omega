// The samples' model: defaults to `vertex:gemini-3.5-flash` when Google Vertex credentials are present, and
// automatically selects a matching standard vendor model when any standard vendor API key is set in the environment
// (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY` / `GEMINI_API_KEY`, `OPENROUTER_API_KEY`,
// `FUTUREAGI_API_KEY` / `AGENTCC_API_KEY` / `OMEGA_API_KEY`), or an explicit `OMEGA_SAMPLE_MODEL` / `OMEGA_MODEL`
// override. The samples never fall back to a fake model (STUDIO-10X OD-6). The real provider is built on the first
// call, reading the environment then, so the project loads and Studio starts with no key at all; a call with no
// credentials fails with one sentence naming the variables to set. A key that arrives later (set in the environment
// Studio's worker reads, as Add a model does) is used by the next call: the provider built is kept only while the
// credential it was built from is the one the environment names (never caching a refused key across replacements).

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import {
  createProviderFromModel, resolveVertexCredentialsPath, VERTEX_CREDENTIAL_ENV_KEYS,
  type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent
} from "@omega/core";

/** The logical model id every sample agent is declared with. */
export const HOUSE_MODEL = "vertex:gemini-3.5-flash";

/** Standard vendor models automatically selected when no Vertex credentials are configured. */
export const SAMPLE_VENDOR_MODELS = [
  { provider: "anthropic", model: "anthropic:claude-sonnet-4-5", envKeys: ["ANTHROPIC_API_KEY"] },
  { provider: "openai", model: "openai:gpt-4o-mini", envKeys: ["OPENAI_API_KEY"] },
  { provider: "google", model: "google:gemini-3.5-flash-lite", envKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  { provider: "openrouter", model: "openrouter:openai/gpt-4o-mini", envKeys: ["OPENROUTER_API_KEY"] },
  { provider: "futureagi", model: "openai:gpt-4o-mini", envKeys: ["AGENTCC_API_KEY", "FUTUREAGI_API_KEY", "OMEGA_API_KEY"] }
] as const;

/** Provider ids accepted by `houseModel()` in addition to Vertex (read by Studio's model-need check). */
export const SAMPLE_FALLBACK_PROVIDERS: readonly string[] = SAMPLE_VENDOR_MODELS.map((entry) => entry.provider);

/** The modalities the Vertex Gemini provider accepts (core `vertex-gemini-stream.ts`). */
const VERTEX_GEMINI_SUPPORTS = ["text", "image", "file", "audio"] as const;

interface ResolvedHouseTarget {
  readonly spec: string;
  readonly credential: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
}

function digestValue(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeGatewayEnv(env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string | undefined>> {
  const key = nonEmpty(env.AGENTCC_API_KEY) ?? nonEmpty(env.FUTUREAGI_API_KEY) ?? nonEmpty(env.OMEGA_API_KEY);
  const url = nonEmpty(env.AGENTCC_BASE_URL) ?? nonEmpty(env.OMEGA_GATEWAY_URL) ?? nonEmpty(env.FUTUREAGI_GATEWAY_URL);
  if (key === undefined && url === undefined) return env;
  return {
    ...env,
    ...(nonEmpty(env.AGENTCC_API_KEY) === undefined && key !== undefined ? { AGENTCC_API_KEY: key } : {}),
    ...(nonEmpty(env.AGENTCC_BASE_URL) === undefined && url !== undefined ? { AGENTCC_BASE_URL: url } : {})
  };
}

function vertexFingerprint(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const file = resolveVertexCredentialsPath(env);
  if (file === undefined) return undefined;
  let stamp = "unreadable";
  try { const stat = statSync(file); stamp = `${stat.size}:${stat.mtimeMs}`; } catch { /* the build says why */ }
  return [file, stamp, env.GOOGLE_CLOUD_PROJECT?.trim() ?? "", env.GOOGLE_CLOUD_LOCATION?.trim() ?? ""].join("\u0000");
}

/**
 * Resolves the effective `vendor:model` spec, effective env, and value-free credential fingerprint from `env`.
 * Priority: explicit `OMEGA_SAMPLE_MODEL` / `OMEGA_MODEL` override -> Vertex credentials -> standard vendor API keys
 * (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`, `OPENROUTER_API_KEY`,
 * `AGENTCC_API_KEY` / `FUTUREAGI_API_KEY` / `OMEGA_API_KEY`). Undefined when no credentials are set.
 */
export function resolveHouseModelTarget(
  env: Readonly<Record<string, string | undefined>>,
  defaultModel: string = HOUSE_MODEL
): ResolvedHouseTarget | undefined {
  const override = nonEmpty(env.OMEGA_SAMPLE_MODEL) ?? nonEmpty(env.OMEGA_MODEL);
  if (override !== undefined) {
    const effectiveEnv = normalizeGatewayEnv(env);
    const vertex = override.toLowerCase().startsWith("vertex:") ? vertexFingerprint(effectiveEnv) ?? "" : "";
    const parts = [
      "override",
      override,
      vertex,
      ...["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY",
        "AGENTCC_API_KEY", "FUTUREAGI_API_KEY", "OMEGA_API_KEY", "AGENTCC_BASE_URL", "OMEGA_GATEWAY_URL",
        "FUTUREAGI_GATEWAY_URL"]
        .map((key) => { const v = nonEmpty(effectiveEnv[key]); return v === undefined ? "" : `${key}=${digestValue(v)}`; })
    ];
    return { spec: override, credential: parts.join("\u0000"), env: effectiveEnv };
  }
  const vertex = vertexFingerprint(env);
  if (vertex !== undefined) {
    return { spec: defaultModel, credential: vertex, env };
  }
  for (const candidate of SAMPLE_VENDOR_MODELS) {
    for (const keyName of candidate.envKeys) {
      const value = nonEmpty(env[keyName]);
      if (value === undefined) continue;
      const effectiveEnv = candidate.provider === "futureagi" ? normalizeGatewayEnv(env) : env;
      const gatewayUrl = candidate.provider === "futureagi"
        ? (nonEmpty(effectiveEnv.AGENTCC_BASE_URL) ?? "")
        : "";
      return {
        spec: candidate.model,
        credential: ["vendor", candidate.provider, candidate.model, keyName, digestValue(value), gatewayUrl].join("\u0000"),
        env: effectiveEnv
      };
    }
  }
  return undefined;
}

/**
 * A provider with the house model's id that builds the real provider on its first call from whichever credentials
 * are configured in `env` (Vertex, Anthropic, OpenAI, Google/Gemini, OpenRouter, Future AGI, or `OMEGA_SAMPLE_MODEL`).
 * `env` is read at call time (default `process.env`); `build` is core's `createProviderFromModel` unless a test passes its own.
 */
export function houseModel(options: {
  readonly model?: string;
  readonly env?: () => Readonly<Record<string, string | undefined>>;
  readonly build?: (model: string, env: Readonly<Record<string, string | undefined>>) => ModelProvider;
} = {}): ModelProvider & { readonly studioFallbackProviders: readonly string[] } {
  const model = options.model ?? HOUSE_MODEL;
  const readEnv = options.env ?? (() => process.env);
  const build = options.build ?? ((spec, env) => createProviderFromModel(spec, { env: { ...env } }));
  let built: { readonly provider: ModelProvider; readonly credential: string } | undefined;
  const real = (): ModelProvider => {
    const env = readEnv();
    const target = resolveHouseModelTarget(env, model);
    if (target === undefined) throw new Error(missingCredentials(model));
    if (built !== undefined && built.credential === target.credential) return built.provider;
    built = undefined;
    const provider = build(target.spec, target.env);
    built = { provider, credential: target.credential };
    return provider;
  };
  return {
    id: model,
    supports: VERTEX_GEMINI_SUPPORTS,
    studioFallbackProviders: SAMPLE_FALLBACK_PROVIDERS,
    generate: (request: ModelRequest): Promise<ModelResponse> => {
      try { return real().generate(request); } catch (error) { return Promise.reject(error); }
    },
    // Delegate streaming to the resolved provider when supported; fall back cleanly to generate() otherwise.
    stream: (request: ModelRequest): AsyncIterable<ModelStreamEvent> => ({
      async *[Symbol.asyncIterator]() {
        const provider = real();
        if (typeof provider.stream === "function") {
          yield* provider.stream(request);
          return;
        }
        const response = await provider.generate(request);
        yield { kind: "model.stream.started" };
        if (response.content) yield { kind: "model.stream.delta", content: response.content };
        yield { kind: "model.stream.completed", content: response.content };
      }
    })
  };
}

/**
 * Which credential a call would use, as one value-free string: for Vertex, the key file path, size/mtime, project and
 * location; for API-key vendors or an `OMEGA_SAMPLE_MODEL` override, the resolved spec, variable name, and a SHA-256
 * digest of the key value. Undefined when no credential is set. Never returns raw secret values or file contents.
 */
export function credentialInUse(env: Readonly<Record<string, string | undefined>>): string | undefined {
  return resolveHouseModelTarget(env)?.credential;
}

/** The one sentence a call says when no credential is set (names only, never a value). */
export function missingCredentials(model: string): string {
  return `${model} needs model credentials, and none were found: set ANTHROPIC_API_KEY, OPENAI_API_KEY, ` +
    "GOOGLE_API_KEY (or GEMINI_API_KEY), OPENROUTER_API_KEY, FUTUREAGI_API_KEY, or Google Vertex credentials " +
    `(${VERTEX_CREDENTIAL_ENV_KEYS.join(" or ")} to a service-account key file), then run it again.`;
}
