// Model resolution for the harness agent — one concern: model spec string → ModelProvider.
//
// Specs (case-insensitive vendor):
//   "echo"                      → core's EchoModelProvider (offline: unit tests + pipeline smoke runs)
//   "vertex:<model>" (DEFAULT)  → native Vertex Gemini streaming provider, service account from the
//                                 same env chain the server daemon uses (OMEGA_VERTEX_CREDS →
//                                 OMEGA_VERTEX_SA → GOOGLE_APPLICATION_CREDENTIALS), project from
//                                 OMEGA_VERTEX_PROJECT → the SA file's project_id.
//   "vertex-maas:<publisher>/<model>" → an open model Vertex serves as a model-as-a-service endpoint
//                                 (e.g. vertex-maas:zai-org/glm-5-maas), through Vertex's OpenAI-compatible
//                                 `endpoints/openapi` chat completions, with the same service account and project.
//   "<vendor>:<model>"          → any vendor core's createProviderFromModel knows: openai, anthropic/
//                                 claude, azure (+ AZURE_OPENAI_ENDPOINT), google/gemini, groq,
//                                 openrouter, xai/grok, deepseek, mistral, cohere, sap-ai-core,
//                                 watsonx, and each models.dev catalog id core routes. Key from env,
//                                 or `apiKey`.
//
// FAIL-CLOSED for every vendor, not just Vertex: a spec whose credentials cannot be resolved throws a
// clear `ProviderResolutionError` naming the env var(s) to set (watsonx: a project id too), BEFORE any
// model call is attempted. The one exception: a catalog route to a server on this machine (`lmstudio:`,
// …) needs no key.
//
// The returned provider's `id` ALWAYS equals the spec string (vertex's default id is
// `vertex:<model>`, echo's is "echo", createProviderFromModel's id is the spec), so
// `AgentSpec.model = spec` routes to it with zero extra registry configuration.

import { readFileSync, existsSync } from "node:fs";
import {
  EchoModelProvider, NATIVE_PROTOCOL_VENDOR_INFO,
  createProviderFromModel, findModelsDevProvider, modelsDevApiKey, modelsDevBaseUrl, modelsDevRoute, registryVendorRoute,
  createRetryingModelProvider, createVertexGeminiStreamingProvider, modelRetryEnabled, withRefusedRetry,
  ChatCompletionsCompatibleProvider, createServiceAccountTokenSource, defaultModelFetch,
  type ModelProvider
} from "@omega/core";

/** The house default (Gemini-only policy): every real run uses this unless overridden. */
export const DEFAULT_MODEL_SPEC = "vertex:gemini-3.5-flash";

/** Env chain for the Vertex service-account file — union of the server daemon's and the CLI's chains. */
const VERTEX_CREDS_ENV_CHAIN = ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"] as const;
const VERTEX_PROJECT_ENV_CHAIN = ["OMEGA_VERTEX_PROJECT", "GOOGLE_CLOUD_PROJECT"] as const;
const VERTEX_LOCATION_ENV = "GOOGLE_CLOUD_LOCATION";

/**
 * The vendors `createProviderFromModel` (core) routes by hand, mirrored here for the `models` listing
 * and the pre-flight key check; core's `isHandRoutedModelVendor` names the same set, and a test holds
 * the two together. The native-protocol vendors come from core's `NATIVE_PROTOCOL_VENDOR_INFO`. Every
 * other vendor core knows comes from its models.dev catalog snapshot and is checked from core's own
 * route data instead (`assertCatalogVendorReady`, at the end of this file). A vendor neither knows goes
 * straight to core, which throws `Unknown model vendor` (or, for a catalog provider core has no route
 * for, says why).
 */
export interface ModelVendorInfo {
  /** Canonical vendor key (what shows in `models` output; aliases route to the same info). */
  readonly vendor: string;
  /** Env var read for the API key. */
  readonly apiKeyEnv: string;
  /** A real, working example spec for this vendor. */
  readonly example: string;
  /** Every variable needed, as groups with one of each set (`[["COHERE_API_KEY", "CO_API_KEY"]]`); `apiKey` stands in for the first group. Absent: `[[apiKeyEnv]]`. */
  readonly requiredEnv?: readonly (readonly string[])[];
}

const KNOWN_MODEL_VENDORS: readonly ModelVendorInfo[] = [
  { vendor: "openai", apiKeyEnv: "OPENAI_API_KEY", example: "openai:gpt-4o-mini" },
  { vendor: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", example: "anthropic:claude-sonnet-4-6" },
  { vendor: "google", apiKeyEnv: "GEMINI_API_KEY", example: "google:gemini-3.5-flash", requiredEnv: [["GEMINI_API_KEY", "GOOGLE_API_KEY"]] },
  { vendor: "groq", apiKeyEnv: "GROQ_API_KEY", example: "groq:openai/gpt-oss-120b" },
  { vendor: "openrouter", apiKeyEnv: "OPENROUTER_API_KEY", example: "openrouter:meta-llama/llama-3.3-70b-instruct" },
  { vendor: "xai", apiKeyEnv: "XAI_API_KEY", example: "xai:grok-4.3" },
  { vendor: "deepseek", apiKeyEnv: "DEEPSEEK_API_KEY", example: "deepseek:deepseek-flash" },
  { vendor: "mistral", apiKeyEnv: "MISTRAL_API_KEY", example: "mistral:mistral-large-latest" },
  {
    vendor: "azure",
    apiKeyEnv: "AZURE_OPENAI_API_KEY",
    example: "azure:my-gpt-4o",
    requiredEnv: [["AZURE_OPENAI_API_KEY"], ["AZURE_OPENAI_ENDPOINT"]]
  },
  ...NATIVE_PROTOCOL_VENDOR_INFO.map((info) => ({
    vendor: info.vendor,
    apiKeyEnv: info.requiredEnv[0]?.[0] ?? "(none)",
    example: nativeVendorExample(info.vendor),
    requiredEnv: info.requiredEnv
  }))
];

/** Vendor aliases → their canonical entry above (mirrors core's `claude`→anthropic, `grok`→xai, `gemini`→google). */
const VENDOR_ALIASES: Readonly<Record<string, string>> = { claude: "anthropic", grok: "xai", gemini: "google" };

function findVendorInfo(vendor: string): ModelVendorInfo | undefined {
  const canonical = VENDOR_ALIASES[vendor] ?? vendor;
  return KNOWN_MODEL_VENDORS.find((entry) => entry.vendor === canonical);
}

export interface ResolveProviderOptions {
  /** Environment to read creds/project/API keys from. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Reasoning effort forwarded to the Vertex provider. Default "low" (the server's latency-tuned choice). */
  readonly reasoningEffort?: string;
  /** Explicit API key, overriding the vendor's env var — for any non-Vertex vendor spec. */
  readonly apiKey?: string;
  /** Injected fetch (tests / a caller's own HTTP stack). */
  readonly fetch?: typeof fetch;
  /**
   * The idle limit of each model call, in milliseconds: the call fails when the vendor has sent nothing (no response
   * headers, no new part of the answer) for this long; an answer that keeps arriving is never cut. 0 or less turns it
   * off. When absent: none on `vertex:` and `vertex-maas:` (a reasoning model thinks for minutes; with no `fetch`,
   * Omega's transport still ends a call silent for 15 minutes), and 300,000 ms on every other route.
   */
  readonly timeoutMs?: number;
  /** The wall-clock limit of each model call, in milliseconds, its answer included. When absent: `OMEGA_MODEL_TOTAL_TIMEOUT_MS`, else 600,000 ms (10 minutes), and none on `vertex-maas:`; 0 or less turns it off. */
  readonly totalTimeoutMs?: number;
}

/** `{ timeoutMs, totalTimeoutMs }`: `timeoutMs` as given (left out when absent), `totalTimeoutMs` with the client default. */
function deadlineOptions(options: ResolveProviderOptions): { timeoutMs?: number; totalTimeoutMs?: number } {
  return {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    totalTimeoutMs: clientModelTotalTimeoutMs(options.totalTimeoutMs, options.env ?? process.env)
  };
}

/** Thrown when a real-model spec cannot be satisfied — the caller must fail the run, not fake it. */
export class ProviderResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderResolutionError";
  }
}

interface VertexServiceAccountFile {
  readonly client_email: string;
  readonly private_key: string;
  readonly token_uri?: string;
  readonly project_id?: string;
}

function resolveVertexCredsPath(env: NodeJS.ProcessEnv): string {
  for (const name of VERTEX_CREDS_ENV_CHAIN) {
    const value = env[name];
    if (value !== undefined && value.length > 0) {
      if (!existsSync(value)) {
        throw new ProviderResolutionError(`${name} points to a missing file: ${value}`);
      }
      return value;
    }
  }
  throw new ProviderResolutionError(
    `No Vertex service-account file configured (set one of ${VERTEX_CREDS_ENV_CHAIN.join(" / ")}), ` +
      `or run with --model echo for an offline pipeline run.`
  );
}

function loadServiceAccount(path: string): VertexServiceAccountFile {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<VertexServiceAccountFile>;
  if (typeof parsed.client_email !== "string" || typeof parsed.private_key !== "string") {
    throw new ProviderResolutionError(`Service-account file at ${path} lacks client_email/private_key.`);
  }
  return parsed as VertexServiceAccountFile;
}

function createVertexProvider(spec: string, rawModel: string, options: ResolveProviderOptions): ModelProvider {
  const env = options.env ?? process.env;
  // A regional provider's id ends in `@<region>`, so the region must be in the spec for id == spec.
  const at = rawModel.lastIndexOf("@");
  const modelName = at > 0 ? rawModel.slice(0, at) : rawModel;
  const suffix = at > 0 ? rawModel.slice(at + 1).trim() : "";
  const envLocation = env[VERTEX_LOCATION_ENV]?.trim() ?? "";
  if (at > 0 && suffix.length === 0) {
    throw new ProviderResolutionError(`Model spec "${spec}" ends in '@' with no region; write vertex:<model>@<region> or drop the '@'.`);
  }
  if (suffix.length === 0 && envLocation.length > 0 && envLocation !== "global") {
    throw new ProviderResolutionError(
      `Model spec "${spec}" would use ${VERTEX_LOCATION_ENV}=${envLocation}, whose provider id is "${spec}@${envLocation}", not the spec; write "${spec}@${envLocation}" or unset ${VERTEX_LOCATION_ENV}.`
    );
  }
  const credsPath = resolveVertexCredsPath(env);
  const sa = loadServiceAccount(credsPath);
  const project = VERTEX_PROJECT_ENV_CHAIN.map((name) => env[name]).find((v) => v !== undefined && v.length > 0) ?? sa.project_id;
  if (project === undefined || project.length === 0) {
    throw new ProviderResolutionError(
      `No Vertex project resolvable (set ${VERTEX_PROJECT_ENV_CHAIN.join(" / ")}, or use an SA file carrying project_id).`
    );
  }
  const provider = createVertexGeminiStreamingProvider({
    serviceAccount: {
      client_email: sa.client_email,
      private_key: sa.private_key,
      ...(sa.token_uri !== undefined ? { token_uri: sa.token_uri } : {})
    },
    project,
    location: suffix.length > 0 ? suffix : "global",
    model: modelName,
    reasoningEffort: options.reasoningEffort ?? "low",
    ...deadlineOptions(options)
  });
  // The default retry createProviderFromModel gives every vendor route: a refused request (a 429 that is not a spent
  // quota) is sent again with backoff. Without it a run on the default model ended at its first rate limit.
  // OMEGA_MODEL_RETRY=off turns it off, as it does for the vendor routes.
  return modelRetryEnabled(env.OMEGA_MODEL_RETRY, true) ? createRetryingModelProvider(provider, withRefusedRetry({ totalRetryBudgetMs: 600_000, jitter: "full", resendStreamCutBeforeOutput: true, resendGatewayErrorStatus: true, connectionBackoff: {} })) : provider;
}

/**
 * An open model on Vertex model-as-a-service (MaaS), such as `vertex-maas:zai-org/glm-5-maas`: Vertex's
 * OpenAI-compatible chat completions at `.../locations/<location>/endpoints/openapi`, authenticated with the same
 * service account and project as `vertex:`. A region goes in the spec (`...@us-central1`), so the id equals the spec.
 * Model calls use core's defaultModelFetch, as `vertex:` does: Omega's own transport (createModelHttpFetch) on the
 * undici global dispatcher, so a long silent call (a reasoning model thinks first) is not cut at 300 s, unless
 * `globalThis.fetch` is a test's marked stand-in (`@omega/core/testing`, `markTestFetch`); an application's tracing
 * wrapper is not used. They get the same refused-request retry as `vertex:`.
 */
function createVertexMaasProvider(spec: string, rawModel: string, options: ResolveProviderOptions): ModelProvider {
  const env = options.env ?? process.env;
  const at = rawModel.lastIndexOf("@");
  const modelName = at > 0 ? rawModel.slice(0, at) : rawModel;
  const location = at > 0 ? rawModel.slice(at + 1).trim() : "global";
  if (location.length === 0) {
    throw new ProviderResolutionError(`Model spec "${spec}" ends in '@' with no region; write vertex-maas:<publisher>/<model>@<region> or drop the '@'.`);
  }
  // As for vertex:, a region set in the environment must be in the spec, so the provider id says where calls go.
  const envLocation = env[VERTEX_LOCATION_ENV]?.trim() ?? "";
  if (at <= 0 && envLocation.length > 0 && envLocation !== "global") {
    throw new ProviderResolutionError(
      `Model spec "${spec}" would use ${VERTEX_LOCATION_ENV}=${envLocation}, whose provider id is "${spec}@${envLocation}", not the spec; write "${spec}@${envLocation}" or unset ${VERTEX_LOCATION_ENV}.`
    );
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(modelName)) {
    throw new ProviderResolutionError(`Model spec "${spec}" needs a <publisher>/<model> id, e.g. vertex-maas:zai-org/glm-5-maas.`);
  }
  const sa = loadServiceAccount(resolveVertexCredsPath(env));
  const project = VERTEX_PROJECT_ENV_CHAIN.map((name) => env[name]).find((v) => v !== undefined && v.length > 0) ?? sa.project_id;
  if (project === undefined || project.length === 0) {
    throw new ProviderResolutionError(
      `No Vertex project resolvable (set ${VERTEX_PROJECT_ENV_CHAIN.join(" / ")}, or use an SA file carrying project_id).`
    );
  }
  const host = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
  const provider = new ChatCompletionsCompatibleProvider({
    id: spec,
    model: modelName,
    baseUrl: `https://${host}/v1/projects/${project}/locations/${location}/endpoints/openapi`,
    token: createServiceAccountTokenSource(
      { client_email: sa.client_email, private_key: sa.private_key, ...(sa.token_uri !== undefined ? { token_uri: sa.token_uri } : {}) },
      options.fetch !== undefined ? { fetch: options.fetch } : {}
    ),
    fetch: options.fetch ?? defaultModelFetch(),
    // No idle limit unless the caller sets one (the provider's default is 300 s): as on vertex:, a call ends when the
    // model stops or when createModelHttpFetch hears nothing for 15 minutes, so a long reasoning call is not cut at 300 s.
    timeoutMs: options.timeoutMs ?? 0,
    ...(options.totalTimeoutMs !== undefined || !Number.isNaN(Number((env.OMEGA_MODEL_TOTAL_TIMEOUT_MS ?? "").trim() || Number.NaN)) ? { totalTimeoutMs: clientModelTotalTimeoutMs(options.totalTimeoutMs, env) } : {}),
    ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
    // Z.ai's GLM models reason between tool calls (models.dev: interleaved, field reasoning_content) and get that
    // reasoning back on the next request, as OpenCode sends it. Other publishers' models are left as they were.
    ...(modelName.startsWith("zai-org/") ? { replayReasoningContent: true } : {})
  });
  return modelRetryEnabled(env.OMEGA_MODEL_RETRY, true) ? createRetryingModelProvider(provider, withRefusedRetry({ totalRetryBudgetMs: 600_000, jitter: "full", resendStreamCutBeforeOutput: true, resendGatewayErrorStatus: true, connectionBackoff: {} })) : provider;
}

/**
 * Resolve a model spec to a provider whose `id` equals the spec (so `AgentSpec.model = spec` routes).
 * Fail-closed on unresolvable real models; only "echo" ever runs without credentials. Vendor matching
 * is case-insensitive (`OpenAI:gpt-4o-mini` and `openai:gpt-4o-mini` are the same spec).
 */
export function resolveModelProvider(spec: string = DEFAULT_MODEL_SPEC, options: ResolveProviderOptions = {}): ModelProvider {
  if (spec.toLowerCase() === "echo") return new EchoModelProvider();
  const colon = spec.indexOf(":");
  if (colon <= 0 || colon === spec.length - 1) {
    throw new ProviderResolutionError(`Model spec must be "echo" or "vendor:model" — got "${spec}". Run \`agent-harness models\` to see supported vendors.`);
  }
  const vendor = spec.slice(0, colon).toLowerCase();
  const modelName = spec.slice(colon + 1);
  if (vendor === "vertex") return createVertexProvider(spec, modelName, options);
  if (vendor === "vertex-maas") return createVertexMaasProvider(spec, modelName, options);

  const env = options.env ?? process.env;
  const info = findVendorInfo(vendor);
  const missing = info !== undefined ? missingEnv(info, env, options.apiKey !== undefined) : [];
  if (info !== undefined && missing.length > 0) {
    const keyMissing = options.apiKey === undefined && !(info.requiredEnv?.[0] ?? [info.apiKeyEnv]).some((name) => isSet(env, name));
    throw new ProviderResolutionError(
      `Model spec "${spec}" needs ${describeEnv(missing)} set${keyMissing ? " (or pass an explicit API key)" : ""}. ` +
        `Run \`agent-harness models\` to see every vendor's required env var.`
    );
  }
  // Not hand-routed: a models.dev catalog vendor gets the same pre-flight check from core's route data.
  // `ollama:` is a local server that needs no key (core reads OLLAMA_HOST / OLLAMA_API_KEY itself).
  if (info === undefined && vendor !== "ollama") assertCatalogVendorReady(spec, vendor, env, options.apiKey !== undefined);
  return createProviderFromModel(spec, {
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    env,
    retry: modelRetryEnabled(env.OMEGA_MODEL_RETRY, true) ? { totalRetryBudgetMs: 600_000, jitter: "full", resendStreamCutBeforeOutput: true, resendGatewayErrorStatus: true, connectionBackoff: {} } : false,
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...deadlineOptions(options)
  });
}

export interface ModelVendorStatus extends ModelVendorInfo {
  /** True when a key/credential is currently resolvable from the given env (or an explicit apiKey). */
  readonly ready: boolean;
  /** Human-readable status detail (which env var is set/missing, or the Vertex creds chain result). */
  readonly detail: string;
}

/** List every model spec family this harness supports, with live readiness against the given env. */
export function listModelVendors(env: NodeJS.ProcessEnv = process.env): readonly ModelVendorStatus[] {
  const echo: ModelVendorStatus = { vendor: "echo", apiKeyEnv: "(none)", example: "echo", ready: true, detail: "always available (offline)" };
  const vertex: ModelVendorStatus = (() => {
    try {
      loadServiceAccount(resolveVertexCredsPath(env));
      return { vendor: "vertex", apiKeyEnv: VERTEX_CREDS_ENV_CHAIN.join(" / "), example: DEFAULT_MODEL_SPEC, ready: true, detail: "service-account file found and parses" };
    } catch (error) {
      return {
        vendor: "vertex",
        apiKeyEnv: VERTEX_CREDS_ENV_CHAIN.join(" / "),
        example: DEFAULT_MODEL_SPEC,
        ready: false,
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  })();
  const vendors: ModelVendorStatus[] = KNOWN_MODEL_VENDORS.map((info) => {
    const missing = missingEnv(info, env, false);
    const groups = info.requiredEnv ?? [[info.apiKeyEnv]];
    const setNames = groups.map((group) => group.find((name) => isSet(env, name))).filter((name) => name !== undefined);
    return {
      ...info,
      ready: missing.length === 0,
      detail: missing.length === 0 ? `${setNames.join(" and ")} ${setNames.length > 1 ? "are" : "is"} set` : `set ${describeEnv(missing)} to enable`
    };
  });
  const vertexMaas: ModelVendorStatus = {
    ...vertex,
    vendor: "vertex-maas",
    example: "vertex-maas:zai-org/glm-5-maas",
    detail: vertex.ready ? `${vertex.detail} (the same service account as vertex)` : vertex.detail
  };
  return [echo, vertex, vertexMaas, ...vendors];
}

/**
 * The pre-flight check for a vendor core routes from its models.dev catalog snapshot: throws
 * `ProviderResolutionError` naming each unset base-URL variable, then, with no explicit API key,
 * naming the key variables when none is set. A route whose base URL is on this machine (`lmstudio:`
 * and other local servers) needs no key. A vendor the catalog lacks or core refuses is left to core,
 * which throws its own error.
 */
function assertCatalogVendorReady(spec: string, vendor: string, env: NodeJS.ProcessEnv, hasExplicitKey: boolean): void {
  // Omega's own provider table names more prefixes than the catalog: Connect names (`together`, `glm`) alias a
  // catalog id, and vendors the catalog lacks (`sambanova`) carry their own URL and key variables.
  const registry = findModelsDevProvider(vendor) === undefined ? registryVendorRoute(vendor) : undefined;
  if (registry?.kind === "direct") {
    const unset = registry.urlEnv.filter((name) => (env[name] ?? "").trim() === "");
    if (unset.length > 0) throw new ProviderResolutionError(`Model spec "${spec}" needs ${unset.join(" and ")} set: its base URL is ${registry.baseUrl}.`);
    if (hasExplicitKey || registry.keyEnv.length === 0 || registry.keyEnv.some((name) => isSet(env, name))) return;
    throw new ProviderResolutionError(`Model spec "${spec}" needs ${registry.keyEnv.join(" or ")} set (or pass an explicit API key): ${registry.label} is an Omega provider-table vendor, and these are its key variables.`);
  }
  const entry = findModelsDevProvider(registry?.kind === "catalog" ? registry.catalogId : vendor);
  const route = entry === undefined ? undefined : modelsDevRoute(entry);
  if (route === undefined || !route.ok) return;
  const missing = route.urlEnv.filter((name) => (env[name] ?? "") === "");
  if (missing.length > 0) {
    throw new ProviderResolutionError(`Model spec "${spec}" needs ${missing.join(" and ")} set: its base URL is ${route.baseUrl}.`);
  }
  if (hasExplicitKey || route.keyEnv.length === 0 || modelsDevApiKey(route, env) !== undefined) return;
  if (isLoopbackUrl(modelsDevBaseUrl(route, env, spec))) return;
  throw new ProviderResolutionError(
    `Model spec "${spec}" needs ${route.keyEnv.join(" or ")} set (or pass an explicit API key): ` +
      `${route.provider.name} is a models.dev catalog provider, and these are its key variables.`
  );
}

function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

/** Example specs for the native-protocol vendors; one core adds later gets `<vendor>:<model>`. */
function nativeVendorExample(vendor: string): string {
  const examples: Readonly<Record<string, string>> = {
    cohere: "cohere:command-a-03-2025",
    "sap-ai-core": "sap-ai-core:anthropic--claude-4.5-sonnet",
    watsonx: "watsonx:ibm/granite-4-h-small",
    "vertex-anthropic": "vertex-anthropic:claude-haiku-4-5"
  };
  return examples[vendor] ?? `${vendor}:<model>`;
}

function isSet(env: NodeJS.ProcessEnv, name: string): boolean {
  return env[name] !== undefined && env[name]!.length > 0;
}

/** The groups of `info`'s required variables with none set; an explicit `apiKey` satisfies the first group. */
function missingEnv(info: ModelVendorInfo, env: NodeJS.ProcessEnv, hasApiKey: boolean): readonly (readonly string[])[] {
  const groups = info.requiredEnv ?? [[info.apiKeyEnv]];
  return groups.filter((group, index) => !(index === 0 && hasApiKey) && !group.some((name) => isSet(env, name)));
}

/** `A or B and C`: one variable of each group. */
function describeEnv(groups: readonly (readonly string[])[]): string {
  return groups.map((group) => group.join(" or ")).join(" and ");
}

/** What a vendor needs set, for listings: `apiKeyEnv`, or every required group (`WATSONX_AI_APIKEY and WATSONX_AI_PROJECT_ID`). */
export function modelVendorEnvLabel(info: ModelVendorInfo): string {
  return info.requiredEnv !== undefined ? describeEnv(info.requiredEnv) : info.apiKeyEnv;
}

/**
 * The `totalTimeoutMs` the harness passes to a provider it builds: the caller's value, else `OMEGA_MODEL_TOTAL_TIMEOUT_MS`
 * in `env`, else 600,000 ms (10 minutes). 0 or less turns the limit off.
 */
function clientModelTotalTimeoutMs(explicit: number | undefined, env: NodeJS.ProcessEnv): number {
  if (typeof explicit === "number" && !Number.isNaN(explicit)) return explicit;
  const raw = env.OMEGA_MODEL_TOTAL_TIMEOUT_MS?.trim();
  const fromEnv = raw === undefined || raw === "" ? undefined : Number(raw);
  return fromEnv !== undefined && !Number.isNaN(fromEnv) ? fromEnv : 600_000;
}
