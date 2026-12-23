import path from "node:path";
import {
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  carryModelProviderDefaults,
  createOpenAIAdaptiveProvider,
  createProviderFromModel, createVertexGeminiProvider,
  modelProviderDeclaration,
  normalizeOpenAIBaseUrl,
  resolveVertexCredentialsPath,
  VERTEX_CREDENTIAL_ENV_KEYS,
  type ModelProvider,
  type ModelRequest
} from "@omega/core";
import { resolveVertexServiceAccount } from "./connect/vertex-service-account.js";
import { cliUnknownProviderError as cliUnknownProviderErrorFor, type UnknownProviderNameError } from "./provider-name-refusal.js";

/**
 * The `--provider` kinds that `createProvider` (cli-main.ts) did not build itself: Vertex AI with a
 * service account, and the API-key vendors `createProviderFromModel` already routes. Before this, the
 * one-shot commands (`omega worker`, `omega eval`, `omega run`, ...) took only echo, chat-completions
 * and anthropic, while `omega chat` reached every vendor.
 *
 * Nothing here makes a network call: Vertex fetches its token on the first request, not at build time.
 */
export const CLI_VENDOR_PROVIDER_KINDS = [
  "openai", "gemini", "google", "groq", "openrouter", "xai", "grok", "deepseek", "mistral",
  "together", "togetherai", "fireworks", "fireworks-ai", "cohere", "bedrock", "azure"
] as const;
/** `--provider` spellings whose `vendor:model` prefix in @omega/core is another word. */
const CORE_PREFIX: Readonly<Record<string, string>> = { together: "togetherai", fireworks: "fireworks-ai" };
/** The key variables a vendor added here needs, so a missing key refuses at start instead of sending the call unauthenticated. */
const KEY_VARIABLES: Readonly<Record<string, readonly string[]>> = {
  together: ["TOGETHER_API_KEY"], togetherai: ["TOGETHER_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"], "fireworks-ai": ["FIREWORKS_API_KEY"],
  cohere: ["COHERE_API_KEY", "CO_API_KEY"],
  azure: ["AZURE_OPENAI_API_KEY"]
};
export const DEFAULT_CLI_VERTEX_MODEL = "gemini-3.5-flash";

export interface CliProviderSetup {
  readonly id: string;
  readonly provider: ModelProvider;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined;
}

/**
 * The same provider under another id, so `--provider-id` can match a spec's `model` as it does for
 * chat-completions. An explicit wrapper, like the core ones: every call runs on the original instance
 * (so a provider with `#private` state works), and what it declares about itself is forwarded. The
 * provider's own messages and stream events still name its original id.
 */
export function withProviderId(provider: ModelProvider, id: string | undefined): CliProviderSetup {
  if (id === undefined || id === provider.id) return { id: provider.id, provider };
  return { id, provider: wrapProvider(provider, id, (request) => request) };
}

/** `--max-output-tokens`: a whole number from 1 up, or the reason it is not one. */
export function parseMaxOutputTokens(value: string | undefined): { readonly ok: true; readonly tokens?: number } | { readonly ok: false; readonly message: string } {
  if (value === undefined) return { ok: true };
  if (!/^[1-9][0-9]{0,8}$/u.test(value.trim())) {
    return { ok: false, message: `--max-output-tokens needs a whole number of tokens from 1 up, not ${JSON.stringify(value)}.` };
  }
  return { ok: true, tokens: Number(value.trim()) };
}

/**
 * The provider with every call's `maxOutputTokens` held at or below `cap`. A free-tier vendor limits
 * output tokens per minute (Groq: 1000), and Omega's default per-call output reserve is larger, so
 * without a cap such an account can never make a call. A request that asks for less keeps its ask.
 */
export function withMaxOutputTokens(provider: ModelProvider, cap: number): ModelProvider {
  return wrapProvider(provider, provider.id, (request) => ({
    ...request,
    maxOutputTokens: Math.min(request.maxOutputTokens ?? cap, cap)
  }));
}

function wrapProvider(provider: ModelProvider, id: string, mapRequest: (request: ModelRequest) => ModelRequest): ModelProvider {
  const stream = provider.stream?.bind(provider);
  const renamed: ModelProvider = {
    id,
    get supports() { return provider.supports; },
    get toolResultMedia() { return provider.toolResultMedia; },
    ...(provider.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: provider.honorsMaxOutputTokens } : {}),
    ...(provider.hardBudget !== undefined ? { hardBudget: provider.hardBudget } : {}),
    ...modelProviderDeclaration(provider),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    ...(provider.smokeContract !== undefined ? { smokeContract: provider.smokeContract } : {}),
    ...(provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING] !== undefined
      ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING] }
      : {}),
    generate: (request) => provider.generate(mapRequest(request)),
    ...(stream !== undefined ? { stream: (request) => stream(mapRequest(request)) } : {})
  };
  // The output cap and the id change no provider default, so the wrapper reports the defaults of the provider it wraps.
  carryModelProviderDefaults(provider, renamed);
  return linkWrappedProviderForDetection(renamed, provider); // durable-run retry detection reads the wrapped provider
}

/** A key file path relative to the working directory, made absolute; inline JSON and absolute paths pass through. */
function serviceAccountSource(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith("{") || path.isAbsolute(trimmed) ? value : path.resolve(trimmed);
}

function vertexProvider(args: readonly string[], env: Readonly<Record<string, string | undefined>>): CliProviderSetup {
  const keySource = valueAfter(args, "--service-account") ?? resolveVertexCredentialsPath(env);
  if (keySource === undefined || keySource.trim() === "") {
    throw new Error(`Missing a service account for the vertex provider: pass --service-account <key.json> or set one of ${VERTEX_CREDENTIAL_ENV_KEYS.join(", ")}.`);
  }
  const key = resolveVertexServiceAccount(serviceAccountSource(keySource));
  if (!key.ok) {
    throw new Error(`The vertex provider's service account ${key.reason}`);
  }
  const project = valueAfter(args, "--project") ?? env.GOOGLE_CLOUD_PROJECT?.trim() ?? key.projectId;
  if (project === undefined || project === "") {
    throw new Error("Missing a Google Cloud project for the vertex provider: pass --project or set GOOGLE_CLOUD_PROJECT (the key has no project_id).");
  }
  const location = valueAfter(args, "--location") ?? (env.GOOGLE_CLOUD_LOCATION?.trim() || "global");
  const model = valueAfter(args, "--model") ?? env.OMEGA_MODEL ?? DEFAULT_CLI_VERTEX_MODEL; requirePermittedModel(env, model, "vertex");
  return withProviderId(createVertexGeminiProvider({ serviceAccount: key.serviceAccount, project, location, model, totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env) }), valueAfter(args, "--provider-id"));
}

function vendorProvider(
  kind: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>
): CliProviderSetup {
  const model = valueAfter(args, "--model") ?? env.OMEGA_MODEL;
  if (!model) {
    throw new Error(`Missing --model or OMEGA_MODEL for the ${kind} provider.`);
  } requirePermittedModel(env, model, kind);
  const apiKeyEnv = valueAfter(args, "--api-key-env");
  const apiKey = apiKeyEnv !== undefined ? env[apiKeyEnv] : undefined;
  if (apiKeyEnv !== undefined && !apiKey) {
    throw new Error(`Missing ${environmentVariableNameForMessage(apiKeyEnv)} for the ${kind} provider.`);
  }
  const keyVariables = KEY_VARIABLES[kind];
  if (keyVariables !== undefined && apiKeyEnv === undefined && !keyVariables.some((name) => (env[name] ?? "").trim() !== "")) {
    throw new Error(`Missing ${keyVariables.join(" or ")} for the ${kind} provider.`);
  }
  const customOpenAiBaseUrl = kind === "openai" ? env.OPENAI_BASE_URL?.trim() : undefined;
  if (customOpenAiBaseUrl && customOpenAiBaseUrl.length > 0) {
    const resolvedKey = apiKey ?? env.OPENAI_API_KEY?.trim();
    if (!resolvedKey) {
      throw new Error("Missing OPENAI_API_KEY for the openai provider.");
    }
    const provider = createOpenAIAdaptiveProvider({
      id: `openai:${model}`,
      model,
      baseUrl: normalizeOpenAIBaseUrl(customOpenAiBaseUrl),
      apiKey: resolvedKey,
      env: { ...env },
      totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env)
    });
    return withProviderId(provider, valueAfter(args, "--provider-id"));
  }
  const provider = createProviderFromModel(`${CORE_PREFIX[kind] ?? kind}:${model}`, {
    env: { ...env },
    ...(apiKey !== undefined ? { apiKey } : {}), retry: modelRetryEnabled(env.OMEGA_MODEL_RETRY, true) ? { resendStreamCutBeforeOutput: true, resendGatewayErrorStatus: true, connectionBackoff: {} } : false, totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env)
  });
  return withProviderId(provider, valueAfter(args, "--provider-id"));
}

/** Build the provider for `kind`, or `undefined` when `kind` is not one of these. */
export function createCliModelProvider(
  kind: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>
): CliProviderSetup | undefined {
  if (kind === "vertex") return vertexProvider(args, env);
  if ((CLI_VENDOR_PROVIDER_KINDS as readonly string[]).includes(kind)) return vendorProvider(kind, args, env);
  return undefined;
}

/**
 * The refusal (exit code 2, through `runMain`) of a `--provider` kind `createProvider` does not build: it names the
 * closest kinds and lists them all, and nothing is run.
 */
export function cliUnknownProviderError(kind: string): UnknownProviderNameError {
  return cliUnknownProviderErrorFor(kind, CLI_VENDOR_PROVIDER_KINDS);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage } from "./environment-variable-name.js";
import { linkWrappedProviderForDetection } from "@omega/core";
import { modelRetryEnabled } from "@omega/core";
import { clientModelTotalTimeoutMs } from "./model-total-timeout.js";
import { requirePermittedModel } from "./model-policy.js";
