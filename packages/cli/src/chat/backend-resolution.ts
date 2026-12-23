import {
  createProviderFromModel,
  EchoModelProvider,
  parseModelRef,
  resolveOneKeyGateway,
  resolveVertexCredentialsPath,
  VERTEX_CREDENTIAL_ENV_KEYS,
  type ModelProvider,
} from "@omega/core";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { resolveModelSelection } from "../providers/resolve-selection.js";
import { catalogBackedRegistry } from "../providers/catalog-registry.js";
import { CONNECT_VENDORS, VENDOR_PROFILES, defaultModelForVendor, isCodexBackend, resolveConnectBackend, vendorEnvApiKey } from "../connect/backend.js";
import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import { isCodexSupportedModel } from "../connect/codex-models.js";
import { catalogModelIdsForVendor } from "../connect/models-dev.js";
import { isUnusedClaudeToken, type ConnectVendor } from "../connect/store.js";
import { profileConnectStore } from "./profiles.js";
import {
  chatProviderBackendId,
  chatProviderVendor,
} from "./provider-catalog.js";
import { resolveCustomProviderBackend } from "./custom-providers.js";
import { createGatewayChatProvider, resolveGatewayModelId } from "./gateway-billed-cost.js";
import { gatewayCompletionsBaseUrl, loadGatewayAuth } from "../gateway-auth-store.js";
import {
  CLAUDE_CODE_BACKEND,
  resolveClaudeCodeChatBackend,
} from "./claude-code-backend.js";
import {
  resolveVertexChatBackend,
  vertexCredentialPresent,
} from "./vertex-backend.js";
import { resolveVertexServiceAccount } from "../connect/vertex-service-account.js";
import type { ChatConfig } from "./config.js";
import type { ChatCommandIo } from "./types.js";
import { hasFlag, valueAfter } from "./utils.js";

export type ChatBackendResolution =
  | {
      readonly ok: true;
      readonly provider: ModelProvider;
      readonly model?: string; /** The backend chosen when none was named and the provider carries no route that names it. */ readonly impliedBackend?: string;
      /** Set when NO backend was requested anywhere (flag/config) and chat fell back to the offline echo provider. */
      readonly keylessFallback?: true;
    }
  | { readonly ok: false; readonly message: string };

/**
 * The one-line notice that leads every reply from the IMPLICIT keyless echo fallback, so a brand-new
 * user's first message is never silently parroted back ("Echo: hi") with no explanation. `/login`
 * dispatches on both surfaces (TUI auth overlay + line-mode auth surface). An EXPLICIT echo backend
 * (`--backend echo` or `backend: "echo"` in config) stays byte-identical — tests and harnesses
 * depend on the bare `Echo: <text>` contract.
 *
 * Used when NO vendor credential is stored or set. When one is stored (e.g. right after `omega login groq
 * --api-key` printed "Backend ready: groq"), {@link storedCredentialFallbackNotice} replaces it: echo is still
 * the default until `--backend` is passed, and "no model is connected" would contradict what login just said.
 * A vendor's API key in the environment is named the same way ({@link envKeyFallbackNotice}, audit FR-05).
 */
export const KEYLESS_FALLBACK_NOTICE =
  "Offline echo only — no AI model is connected yet. Type /login to connect one (about a minute).";

/** The implicit-fallback notice when a `vendor` credential IS stored but no `--backend` was given. */
function storedCredentialFallbackNotice(vendor: ConnectVendor): string {
  return `Using offline echo (no --backend given). Found a stored ${vendor} credential: run \`omega chat --backend ${vendor}\` to use it.`;
}

/**
 * The implicit-fallback notice when a vendor's API-key variable is set but no `--backend` was given. It names the
 * variable, never its value. Without it the reply said "No AI model is connected yet" while the setup recap had
 * just found the key (audit FR-05).
 */
export function envKeyFallbackNotice(vendor: ConnectVendor, envVarName?: string): string {
  const varName = envVarName ?? VENDOR_PROFILES[vendor].apiKeyEnv;
  return `Using offline echo (no --backend given). Found ${varName} in the environment: run \`omega chat --backend ${vendor}\` to use it.`;
}

/** The first vendor (in catalog order) whose API-key variable is set; local servers (no key needed) are skipped. */
export function firstEnvKeyVendor(env: NodeJS.ProcessEnv): ConnectVendor | undefined {
  return CONNECT_VENDORS.find((vendor) =>
    VENDOR_PROFILES[vendor].keyless !== true && vendorEnvApiKey(vendor, env) !== undefined);
}

/**
 * The refusal for script launches (a prompt argument or `--json`), which must not return an echo a script can mistake
 * for model output: they fail before the prompt is sent and leave this guidance on stderr.
 */
export const KEYLESS_FALLBACK_SCRIPT_NOTICE =
  "No model is connected, so this non-interactive run was not sent. Connect one with `omega login <vendor> --api-key`, then run `omega chat --backend <vendor>`.";

/** The refusal for `--model <id>` when no backend is named or configured, so the model has nowhere to run. */
export function formatModelWithoutBackendMessage(model: string, env?: NodeJS.ProcessEnv): string {
  return addedProviderModelMessage(model, env) ?? (
    `--model ${model} names no backend, and none is configured. ` +
    `Pass --model <vendor>:${model} (for example --model openai:gpt-4o-mini), or --backend <vendor> --model ${model}.`
  );
}

/**
 * The first vendor (in catalog order) with a credential in the active profile's Connect store, or
 * `undefined`. Read-only; an unreadable store (loose permissions, bad JSON) counts as none, so the
 * notice can only ever fall back to the generic one — it never fails the start.
 */
async function firstStoredVendor(env: NodeJS.ProcessEnv): Promise<ConnectVendor | undefined> {
  try {
    const config = await profileConnectStore(env).load();
    return CONNECT_VENDORS.find((vendor) => {
      const cred = config.credentials[vendor];
      return cred !== undefined && !isUnusedClaudeToken(vendor, cred.authMode);
    });
  } catch {
    return undefined;
  }
}

/** The refusal for the gateway backend (`--backend gateway`, or OMEGA_CHAT_LIVE with no backend) when no endpoint is set. */
const GATEWAY_BASE_URL_MISSING =
  "The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL (and OMEGA_MODEL, " +
  "OMEGA_MODEL_API_KEY), or choose another backend with --backend.";

/**
 * Providers that PROXY other vendors' models rather than serving a fixed set of their own.
 *
 * For these the catalog is advisory, never a gate. OpenRouter fronts hundreds of models and adds
 * them continuously; any pinned models.dev snapshot lags reality by construction. Measured: the
 * snapshot in `~/.omega/models-dev.json` carries 353 openrouter entries and still misses live
 * `:free` variants, so a strict check rejected model ids that route perfectly well. A wrong id here
 * costs one honest upstream 404 from the proxy; a false rejection makes real models unreachable and
 * is the worse failure. Keep this list to genuine proxies — a fixed-catalog vendor belongs nowhere
 * near it, because for those the catalog check is what turns a typo into a legible error.
 */
const PASSTHROUGH_PROVIDERS: ReadonlySet<string> = new Set(["openrouter"]);

function isPassthroughProvider(providerId: string): boolean {
  return PASSTHROUGH_PROVIDERS.has(providerId.trim().toLowerCase());
}

/** The unstuck line for a `--model` / catalog miss. Shared by resolution, TUI startup, and slash copy. */
export const UNKNOWN_MODEL_FIX =
  "Fix: drop --model, type /model to pick one, or run `omega models` to see the catalog.";

/** True when a resolution/startup message is a catalog miss, not a missing credential. */
export function isUnknownModelResolutionMessage(message: string): boolean {
  return /unknown model\s|"[^"]+" for provider "|unknown model provider:/iu.test(message);
}

/**
 * The `Unknown model "…" for provider "…"` clause, when present, with a shorthand's ` (the shorthand "…" names it)`.
 * Used to lift a catalog miss out of the startup-auth-failure dump so the operator is not told to `/login` for a typo.
 */
export function extractUnknownModelLine(message: string): string | undefined {
  const match = message.match(/Unknown model "[^"]+" for provider "[^"]+"(?: \(the shorthand "[^"]+" names it\))?/u);
  if (match !== null) {
    return match[0];
  }
  const provider = message.match(/unknown model provider:\s+\S+/iu);
  return provider?.[0];
}

export function formatUnknownModelMessage(requestedModel: string, providerId: string): string {
  return `Unknown model "${requestedModel}" for provider "${providerId}". ${UNKNOWN_MODEL_FIX}`;
}

/**
 * The one-line disclosure for the IMPLICIT Vertex house default (no backend named, a Vertex credential
 * variable set). Names the variable — never its value, which may be inline key JSON — the project that
 * is billed (GOOGLE_CLOUD_PROJECT when set, else the key's own project_id, exactly as
 * `resolveVertexChatBackend` chooses), and `--backend echo` to stay offline.
 */
function vertexHouseDefaultNotice(env: NodeJS.ProcessEnv, model: string): string {
  const sourceEnv = VERTEX_CREDENTIAL_ENV_KEYS.find((name) => env[name]?.trim()) ?? VERTEX_CREDENTIAL_ENV_KEYS[0];
  const key = resolveVertexServiceAccount(resolveVertexCredentialsPath(env) ?? "");
  const project = env.GOOGLE_CLOUD_PROJECT?.trim() || (key.ok ? key.projectId : undefined) || "unknown";
  return (
    `omega: no --backend given, so chat is using Vertex AI (${model}) because ${sourceEnv} is set; ` +
    `this bills Google Cloud project "${project}". Pass --backend echo to stay offline.`
  );
}

/** Write a one-line notice to stderr (keeps `--json` stdout clean). Never throws into resolution. */
function writeStderrNotice(line: string): void {
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    // A closed stderr must not fail backend resolution.
  }
}

/** Wrap the echo provider so implicit-fallback replies lead with a one-line notice (default: not connected). */
function keylessFallbackEchoProvider(notice: string = KEYLESS_FALLBACK_NOTICE): ModelProvider {
  const inner = new EchoModelProvider();
  return {
    id: inner.id,
    supports: inner.supports,
    async generate(request) {
      const response = await inner.generate(request);
      return { ...response, content: `${notice}\n${response.content}` };
    },
  };
}

/** Map OMEGA_GATEWAY_URL onto AGENTCC_BASE_URL when AGENTCC_BASE_URL is unset so one-key routing honors both. */
function withOneKeyGatewayUrl(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env["AGENTCC_BASE_URL"]?.trim()) return env;
  const gwUrl = env["OMEGA_GATEWAY_URL"]?.trim();
  if (!gwUrl) return env;
  return { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(gwUrl) };
}

type ChatModelStallTimeoutOptions = Readonly<Pick<ChatConfig, "firstByteTimeoutMs" | "streamIdleTimeoutMs">>;

function modelStallTimeoutOptions(config: ChatConfig | undefined): ChatModelStallTimeoutOptions {
  return {
    ...(config?.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: config.firstByteTimeoutMs } : {}),
    ...(config?.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: config.streamIdleTimeoutMs } : {})
  };
}

function tryCreateOneKeyGatewayProvider(
  modelSpec: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch | undefined,
  providerOptions: ChatModelStallTimeoutOptions & ModelRetryOption = {}
): ModelProvider | undefined {
  const oneKeyEnv = withOneKeyGatewayUrl(env);
  if (!resolveOneKeyGateway(oneKeyEnv).configured) return undefined;
  try {
    return createProviderFromModel(modelSpec, {
      env: oneKeyEnv,
      ...providerOptions,
      ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {})
    });
  } catch {
    return undefined;
  }
}

export async function resolveChatBackend(
  io: ChatCommandIo,
  launchArgs: readonly string[],
  options?: { readonly config?: ChatConfig; readonly keylessScriptRefusal?: boolean },
): Promise<ChatBackendResolution> {
  if (io.provider !== undefined) {
    return { ok: true, provider: io.provider };
  }

  const stallOptions = modelStallTimeoutOptions(options?.config), args = addedProviderModelArgs(launchArgs, io.env ?? process.env);
  const backend = valueAfter(args, "--backend");
  const rawRequestedModel = valueAfter(args, "--model");
  const autoModelRequested = rawRequestedModel?.trim().toLowerCase() === "auto";
  const requestedModel = autoModelRequested ? undefined : rawRequestedModel;

  // Explicit `futureagi:<catalogue-id>` model spec routes through the Future AGI one-key gateway.
  if (backend === undefined && requestedModel !== undefined && /^futureagi:/iu.test(requestedModel.trim())) {
    const env = io.env ?? process.env;
    const oneKeyEnv = withOneKeyGatewayUrl(env);
    const oneKey = resolveOneKeyGateway(oneKeyEnv);
    if (oneKey.configured) {
      const spec = requestedModel.trim();
      const modelId = spec.slice("futureagi:".length);
      const provider = createProviderFromModel(spec, {
        env: oneKeyEnv,
        ...stallOptions, ...modelRetryOption(resolveExplicitMaxRetries(args), env),
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
      });
      return { ok: true, provider, model: modelId, impliedBackend: "gateway" };
    }
  }

  // When logged in to Future AGI AI Gateway (`~/.omega/auth.json`) and no explicit `--backend`
  // flag overrode it, automatically route through the AI Gateway (including provider-prefixed
  // Gateway model ids such as `anthropic/claude-opus-4-5` or `openai/gpt-5-mini`).
  if (backend === undefined) {
    const env = io.env ?? process.env;
    const storedGateway = loadGatewayAuth(env);
    if (storedGateway !== undefined) {
      const effectiveEnv: NodeJS.ProcessEnv = {
        ...env,
        OMEGA_MODEL_BASE_URL: gatewayCompletionsBaseUrl(storedGateway.gatewayUrl),
        OMEGA_MODEL_API_KEY: storedGateway.accessToken,
        OMEGA_MODEL: requestedModel?.trim() || storedGateway.defaultModel || env.OMEGA_MODEL?.trim() || "openai/gpt-5-mini"
      };
      const model = resolveGatewayModelId(effectiveEnv, requestedModel);
      const maxRetries = resolveExplicitMaxRetries(args);
      const gatewayContextWindow = options?.config?.gateway?.contextWindow;
      return { ok: true, provider: createGatewayChatProvider(effectiveEnv, model, { maxRetries, ...stallOptions, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}), ...(gatewayContextWindow !== undefined ? { contextWindow: gatewayContextWindow } : {}) }), model };
    }
  }

  // CANONICAL SELECTION: `--model <provider>/[<endpoint>/]<model>` names a route outright and is
  // resolved through the registry + the multi-account credential store, so the returned provider
  // carries its resolved capabilities. A BARE `--model <id>` is untouched: it keeps resolving
  // against `--backend` exactly as it always has, which is the overwhelmingly common case.
  const canonical =
    requestedModel !== undefined
      ? await resolveCanonicalModelSelection(requestedModel, io, backend, stallOptions, resolveExplicitMaxRetries(args))
      : undefined;
  if (canonical !== undefined) {
    return canonical;
  }

  const vendor = chatProviderVendor(backend);
  if (vendor !== undefined) {
    // W3-14 — resolve the model credential from the ACTIVE profile's isolated store. For the default
    // profile this is the base connect store (unchanged); for a named tenant it is that tenant's own
    // `connect.json`, so one profile's run can never pick up another profile's key.
    const resolution = await resolveConnectBackend({
      vendor,
      store: profileConnectStore(io.env ?? process.env),
      ...(requestedModel !== undefined ? { model: requestedModel } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}), totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env), ...stallOptions,
    });
    if (resolution.ok && requestedModel !== undefined) {
      // A bare `--model <id>` typo silently ran on the provider's default model — refuse legibly
      // when the catalog knows this provider's model set (unknown-provider catalogs skip: a custom
      // or self-hosted endpoint can serve names we have never heard of). Checks the id Connect runs, a
      // shorthand resolved (`fable` is claude-fable-5-1), bare or prefixed (`openai/gpt-5-nano`).
      const backed = await catalogBackedRegistry({ env: io.env ?? process.env });
      const registry = backed.registry;
      const providerId = registry.providerId(vendor);
      const registryIds = providerId !== undefined ? registry.listModelIds(providerId) : [];
      // The registry alone is builtin-only on a fresh install (no models.dev cache yet), which for
      // openai is 13 ids. When the registry knows the provider, also accept every id `omega models`
      // lists from the bundled snapshot. A provider the registry knows nothing about stays unvalidated.
      const known = registryIds.length > 0 ? [...registryIds, ...catalogModelIdsForVendor(vendor)] : registryIds;
      // The ChatGPT-account Codex backend serves slugs models.dev never lists (`gpt-6-luna`), so
      // on that backend its own model list decides, not the catalog.
      const codexModel =
        isCodexBackend(vendor, resolution.authMode) && isCodexSupportedModel(resolution.model, io.env ?? process.env);
      // Only a fetched catalog may refuse: with no cache the registry is the small builtin list, which
      // is not the vendor's model set, and gating on it refused models the vendor still serves
      // (gpt-4o-mini, gemini-2.5-flash).
      if (
        !codexModel &&
        backed.source === "catalog" &&
        known.length > 0 &&
        !isPassthroughProvider(providerId ?? vendor) &&
        !known.some((id) => id === resolution.model || id.endsWith(`/${resolution.model}`))
      ) {
        return {
          ok: false,
          message: catalogMissMessage(requestedModel, resolution.model, providerId ?? vendor)
        };
      }
    }
    if (!resolution.ok) {
      // One-key gateway fallback (AGENTCC_API_KEY): when the vendor has no credential of its own,
      // build the provider via @omega/core's one-key gateway route (exact SDK parity).
      const env = io.env ?? process.env;
      const effectiveModel = canonicalizeModelAlias(
        vendor,
        requestedModel ?? (env[VENDOR_PROFILES[vendor].modelEnv]?.trim() || defaultModelForVendor(vendor))
      );
      const oneKeyProvider = tryCreateOneKeyGatewayProvider(`${vendor}:${effectiveModel}`, env, io.fetch, { ...stallOptions, ...modelRetryOption(resolveExplicitMaxRetries(args), env) });
      if (oneKeyProvider !== undefined) {
        return { ok: true, provider: oneKeyProvider, model: effectiveModel };
      }
      return { ok: false, message: resolution.reason };
    }
    return { ok: true, provider: resolution.provider, model: resolution.model };
  }

  // THE HOUSE MODEL IS THE DEFAULT WHEN ITS CREDENTIAL IS SITTING RIGHT THERE.
  //
  // Measured on a cold start with a valid service account and nothing else configured: Omega answered
  // "can't chat yet: no working openai sign-in or API key was found. Fix: run `omega setup`" — telling a
  // new user to go configure a DIFFERENT vendor while the credential for this deployment's own model was
  // already in the environment. Omega is a Gemini house; vertex is a first-class chat backend now; and a
  // present, readable service account is the least ambiguous signal of intent there is.
  //
  // Deliberately narrow. It applies ONLY when nobody named a backend — an explicit `--backend`, a stored
  // `chat.config.json` backend (which reaches here as an argument), or a canonical `--model provider/...`
  // all still win outright. So this changes what happens when the product would otherwise have failed,
  // and nothing else.
  //
  // It is never SILENT: the route bills the operator's Google Cloud project, and GOOGLE_APPLICATION_CREDENTIALS
  // is often set globally for unrelated tools. So a one-line notice goes to stderr naming the credential
  // variable, the billed project, and `--backend echo` as the offline escape hatch (see vertexHouseDefaultNotice).
  const houseFallback = backend === undefined && vertexCredentialPresent(io.env ?? process.env);
  if (houseFallback) {
    const resolution = await resolveVertexChatBackend({
      env: io.env ?? process.env, totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env), ...stallOptions,
      ...(requestedModel !== undefined ? { model: requestedModel } : {}),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
    });
    // A credential that is present but unreadable falls THROUGH to the ordinary path rather than failing
    // the start: the operator gets the normal remediation for whatever they actually configured.
    if (resolution.ok) {
      writeStderrNotice(vertexHouseDefaultNotice(io.env ?? process.env, resolution.model));
      return { ok: true, provider: resolution.provider, model: resolution.model, impliedBackend: "vertex" };
    }
  }

  const backendId = chatProviderBackendId(backend);
  if (backendId === "gateway" || liveGatewayRequested(io.env, backend)) {
    const gatewayEnv = io.env ?? process.env;
    const storedGateway = !gatewayEnv.OMEGA_MODEL_BASE_URL?.trim() ? loadGatewayAuth(gatewayEnv) : undefined;
    const oneKeyEnv = withOneKeyGatewayUrl(gatewayEnv);
    const oneKey = !gatewayEnv.OMEGA_MODEL_BASE_URL?.trim() && storedGateway === undefined
      ? resolveOneKeyGateway(oneKeyEnv)
      : undefined;
    if (!gatewayEnv.OMEGA_MODEL_BASE_URL?.trim() && storedGateway === undefined && !oneKey?.configured) {
      return { ok: false, message: GATEWAY_BASE_URL_MISSING };
    }
    const normalizedRequestedModel = requestedModel?.trim().replace(/^futureagi:/iu, "");
    const effectiveEnv: NodeJS.ProcessEnv =
      storedGateway !== undefined
        ? {
            ...gatewayEnv,
            OMEGA_MODEL_BASE_URL: gatewayCompletionsBaseUrl(storedGateway.gatewayUrl),
            OMEGA_MODEL_API_KEY: storedGateway.accessToken,
            ...(storedGateway.defaultModel !== undefined && !gatewayEnv.OMEGA_MODEL?.trim()
              ? { OMEGA_MODEL: storedGateway.defaultModel }
              : {})
          }
        : oneKey?.configured && oneKey.baseUrl !== undefined
          ? {
              ...gatewayEnv,
              OMEGA_MODEL_BASE_URL: oneKey.baseUrl,
              OMEGA_MODEL_API_KEY: gatewayEnv["AGENTCC_API_KEY"]!.trim(),
              ...(!gatewayEnv.OMEGA_MODEL?.trim() && !normalizedRequestedModel
                ? { OMEGA_MODEL: "openai/gpt-5-mini" }
                : {})
            }
          : gatewayEnv;
    // `--model` and OMEGA_MODEL go through the one resolver, so both send the same id, and the header shows it.
    const model = resolveGatewayModelId(effectiveEnv, normalizedRequestedModel);
    const maxRetries = resolveExplicitMaxRetries(args);
    const gatewayContextWindow = options?.config?.gateway?.contextWindow;
    return {
      ok: true,
      provider: createGatewayChatProvider(effectiveEnv, model, {
        maxRetries,
        ...stallOptions,
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        ...(gatewayContextWindow !== undefined ? { contextWindow: gatewayContextWindow } : {})
      }),
      model
    }; // priced at what the gateway billed, not by name
  }
  if (backendId === "vertex") {
    const resolution = await resolveVertexChatBackend({
      env: io.env ?? process.env, totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env), ...stallOptions,
      ...(requestedModel !== undefined ? { model: requestedModel } : {}),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
    });
    return resolution.ok
      ? { ok: true, provider: resolution.provider, model: resolution.model }
      : { ok: false, message: resolution.reason };
  }
  if (backendId === CLAUDE_CODE_BACKEND) {
    const resolution = await resolveClaudeCodeChatBackend({
      env: io.env ?? process.env,
      cwd: io.workspace ?? process.cwd(),
      totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env),
      ...(requestedModel !== undefined ? { model: requestedModel } : {})
    });
    return resolution.ok
      ? { ok: true, provider: resolution.provider, model: resolution.model }
      : { ok: false, message: resolution.reason };
  }
  if (backendId === "echo") {
    // `backend` is only undefined when neither the CLI flag nor project config named a backend —
    // the silent keyless fallback. A bare echo model alias is also an explicit offline choice.
    const explicitEchoModel = requestedModel !== undefined && chatProviderBackendId(requestedModel, "") === "echo";
    if (backend === undefined && !explicitEchoModel) {
      if (autoModelRequested) {
        const stored = await firstStoredVendor(io.env ?? process.env);
        const envKey = stored === undefined ? firstEnvKeyVendor(io.env ?? process.env) : undefined;
        const autoVendor = stored ?? envKey;
        if (autoVendor !== undefined) {
          const autoResolution = await resolveConnectBackend({
            vendor: autoVendor,
            store: profileConnectStore(io.env ?? process.env),
            ...(io.env !== undefined ? { env: io.env } : {}),
            totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env),
            ...stallOptions,
          });
          if (autoResolution.ok) {
            return { ok: true, provider: autoResolution.provider, model: autoResolution.model };
          }
          return {
            ok: false,
            message: `--model auto could not use configured vendor "${autoVendor}": ${autoResolution.reason}`
          };
        }
        return {
          ok: false,
          message: addedProviderAutoMessage(io.env ?? process.env) ?? "--model auto requires a configured vendor, and none is connected. Run `omega login <vendor> --api-key` (or set a provider API key env var), or omit --model to use the offline echo fallback."
        };
      }
      // A model the operator NAMED never runs on echo: with no backend to send it to, `--model gpt-4o-mini`
      // answered "Echo: …" and exited 0, so a script could not tell it had not reached a model.
      if (requestedModel !== undefined && chatProviderBackendId(requestedModel, "") !== "echo") {
        return { ok: false, message: formatModelWithoutBackendMessage(requestedModel, io.env ?? process.env) };
      }
      const stored = await firstStoredVendor(io.env ?? process.env);
      const envKey = stored === undefined ? firstEnvKeyVendor(io.env ?? process.env) : undefined;
      const envKeyVar = envKey !== undefined ? vendorEnvApiKey(envKey, io.env ?? process.env)?.envVar : undefined;
      const refusal = keylessScriptRefusal(io, args, options?.keylessScriptRefusal, requestedModel, stored ?? envKey, stored === undefined ? addedProviderHint("", io.env ?? process.env) : undefined);
      if (refusal !== undefined) return { ok: false, message: refusal };
      const notice =
        stored !== undefined
          ? storedCredentialFallbackNotice(stored)
          : addedProviderEchoNotice(io.env ?? process.env) ?? (envKey !== undefined
            ? envKeyFallbackNotice(envKey, envKeyVar)
            : KEYLESS_FALLBACK_NOTICE);
      return { ok: true, provider: keylessFallbackEchoProvider(notice), keylessFallback: true };
    }
    return { ok: true, provider: new EchoModelProvider() };
  }

  const custom = await resolveCustomProviderBackend({
    vendor: backendId,
    ...(requestedModel !== undefined ? { model: requestedModel } : {}),
    ...(io.env !== undefined ? { env: io.env } : {}), totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env), ...stallOptions,
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
  });
  if (custom.ok) return { ok: true, provider: custom.provider, model: custom.model };
  // Bedrock is @omega/core's own route, built as `omega run` builds it; a custom provider named bedrock wins above.
  // No `model`: the provider registers as `bedrock:<id>`, so a caller that names the agent's model takes `provider.id`.
  // An entry of that name in models.json that is not in use never takes the route out of service; one line says so.
  const unusedEntry = backendId === "bedrock" && overlayBackendUnavailable(backendId, io.env ?? process.env) === custom.reason;
  if (backendId === "bedrock" && (unusedEntry || custom.reason.startsWith("unknown custom provider:"))) {
    if (unusedEntry) (io.stderr ?? process.stderr).write(`omega: ${custom.reason}. Using the built-in bedrock instead.\n`);
    if (!requestedModel) return { ok: false, message: "--backend bedrock needs a model: pass --model <id>, such as amazon.nova-lite-v1:0." };
    const maxRetries = resolveExplicitMaxRetries(args);
    const core = coreRouteProvider(backendId, requestedModel, io.env ?? process.env, { ...stallOptions, maxRetries, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}) });
    return "provider" in core ? { ok: true, provider: core.provider } : { ok: false, message: core.reason };
  }
  return { ok: false, message: custom.reason };
}

/**
 * Resolve `--model <provider>/[<endpoint>/]<model>` through the registry and the local
 * multi-account credential store.
 *
 * Returns `undefined` — not a failure — when the string is a bare model id, so the caller falls
 * through to today's `--backend`-driven path with byte-identical behaviour. A string that DOES name
 * a provider but cannot be satisfied returns a legible failure rather than silently running on
 * something the user did not choose.
 */
async function resolveCanonicalModelSelection(
  requestedModel: string,
  io: ChatCommandIo,
  backend: string | undefined,
  stallOptions: ChatModelStallTimeoutOptions, maxRetries: number | undefined,
): Promise<ChatBackendResolution | undefined> {
  const env = io.env ?? process.env;
  // Catalog-backed when a models.dev cache exists, builtin-only otherwise. Never blocks on network.
  const registry = (await catalogBackedRegistry({ env })).registry;
  const parsed = parseModelRef(requestedModel, {
    providerIds: (candidate) => registry.providerId(candidate),
    endpointIds: (providerId) => registry.endpointIds(providerId),
  });
  if (parsed.kind === "bare") {
    return undefined;
  }
  if (parsed.kind === "error") {
    return { ok: false, message: parsed.message };
  }
  // AN EXPLICIT `--backend` IS THE ONLY VENDOR WE MAY CONTACT.
  //
  // Measured before this guard existed: `--backend deepseek --model anthropic/claude-3-5-sonnet-20241022`
  // sent the prompt to api.anthropic.com, and `--backend openrouter --model openai/gpt-4o-mini` demanded
  // an OpenAI key. The canonical parser claimed the route from a slash in the MODEL string and silently
  // discarded the backend the operator actually named. That is a data-routing defect: `--backend` says
  // where the user's text is allowed to go, so substituting a different vendor breaks a promise the flag
  // makes, and the operator is never told.
  //
  // When the backend and the model's vendor prefix disagree, fall THROUGH to the `--backend` path with
  // the full model string intact. That is exactly right for passthrough providers, whose model ids are
  // natively `vendor/model` (`openrouter` + `openai/gpt-4o-mini` is a real, valid OpenRouter route), and
  // it turns the deepseek/anthropic case into an honest model-not-found FROM DEEPSEEK instead of a live
  // call to a vendor nobody selected. With no `--backend`, canonical resolution is untouched.
  if (parsed.kind === "ref" && backend !== undefined) {
    const requestedVendor = chatProviderVendor(backend) ?? backend;
    const backendProviderId = registry.providerId(requestedVendor.toLowerCase()) ?? requestedVendor.toLowerCase();
    if (backendProviderId !== parsed.ref.providerId) {
      return undefined;
    }
  }
  const resolution = await resolveModelSelection({
    selection: { ref: parsed.ref },
    registry,
    store: new OmegaProviderStore({ env }),
    env,
    ...stallOptions,
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
  });
  if (!resolution.ok) {
    const oneKeyProvider = resolution.code === "endpoint_not_configured" ? undefined : tryCreateOneKeyGatewayProvider(
      `${parsed.ref.providerId}:${parsed.ref.modelId}`,
      env,
      io.fetch,
      { ...stallOptions, ...modelRetryOption(maxRetries, env) }
    );
    if (oneKeyProvider !== undefined) {
      return {
        ok: true,
        provider: oneKeyProvider,
        model: parsed.ref.modelId, impliedBackend: parsed.ref.providerId
      };
    }
    return { ok: false, message: `${resolution.code}: ${resolution.message}` };
  }
  return {
    ok: true,
    provider: resolution.provider,
    model: resolution.route.ref.modelId,
  };
}

function liveGatewayRequested(env: NodeJS.ProcessEnv | undefined, backend: string | undefined): boolean {
  if (backend?.trim()) {
    return false;
  }
  return Boolean(env?.OMEGA_CHAT_LIVE ?? process.env.OMEGA_CHAT_LIVE);
}

/**
 * True for the gateway's refusal: OMEGA_CHAT_LIVE (or `--backend gateway`) chose it and OMEGA_MODEL_BASE_URL is unset.
 * A start that fails with it names the gateway, never the echo placeholder that stands in while nothing resolved.
 */
export function isGatewayEndpointMissing(message: string): boolean {
  return message === GATEWAY_BASE_URL_MISSING;
}

/**
 * The `--model` catalog refusal. A name the shorthand table does not list is refused as typed, with
 * {@link formatUnknownModelMessage}. A shorthand is checked as the id it names, so its refusal names that id and
 * the shorthand typed (`--backend anthropic --model fable` with a catalog that lacks claude-fable-5-1).
 */
function catalogMissMessage(typed: string, checked: string, providerId: string): string {
  return checked === typed
    ? formatUnknownModelMessage(typed, providerId)
    : `Unknown model "${checked}" for provider "${providerId}" (the shorthand "${typed}" names it). ${UNKNOWN_MODEL_FIX}`;
}

/**
 * The refusal for an implicit echo on a script launch, or `undefined` to keep the labelled echo. A prompt argument
 * (one-shot) and `--json` output are read by scripts, so an echo there must never pass for model output. `refuse` is
 * set only by the line-mode chat entry (`resolveChatCommandStartup`); the TUI and other commands never set it. Piped
 * input without `--json` keeps the labelled echo so keyless slash commands still run. Explicit `--backend echo` and
 * `--model echo` stay deliberate offline requests.
 */
function keylessScriptRefusal(
  io: ChatCommandIo,
  args: readonly string[],
  refuse: boolean | undefined,
  requestedModel: string | undefined,
  configuredVendor: ConnectVendor | undefined, addedHint?: string,
): string | undefined {
  if (refuse !== true || requestedModel !== undefined) return undefined;
  if (io.oneShot !== true && !hasFlag(args, "--json")) return undefined;
  return addedHint !== undefined ? `No backend was selected, so this non-interactive run was not sent. ${addedHint}` : configuredVendor === undefined
    ? KEYLESS_FALLBACK_SCRIPT_NOTICE
    : `No backend was selected, so this non-interactive run was not sent. Run \`omega chat --backend ${configuredVendor}\` to use the configured credential.`;
}

/** True for the implicit-echo refusal used by one-shot and JSON launches. */
export function isKeylessFallbackRefusal(message: string): boolean {
  return message.startsWith("No model is connected, so this non-interactive run was not sent.")
    || message.startsWith("No backend was selected, so this non-interactive run was not sent.");
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { clientModelTotalTimeoutMs } from "../model-total-timeout.js";
import { modelRetryOption, resolveExplicitMaxRetries, type ModelRetryOption } from "./retry-policy.js";
import { coreRouteProvider } from "../run-spec-file.js";
import { overlayBackendUnavailable } from "../connect/model-registry-providers.js";
import { addedProviderChoices, addedProviderHint, addedProviderModelArgs } from "./added-provider-model.js";

/** {@link formatModelWithoutBackendMessage} for someone who added a provider: it is named, with the flags that use it. */
function addedProviderModelMessage(model: string, env: NodeJS.ProcessEnv | undefined): string | undefined {
  const choices = env !== undefined ? addedProviderChoices(model, env) : undefined;
  if (choices === undefined) return undefined;
  const have = choices.listsModel ? `Listed by: ${choices.ids.join(", ")}.` : `Providers you added: ${choices.ids.join(", ")}.`;
  return `--model ${model} names no backend, and none is selected. ${have} Pass --backend ${choices.ids[0]} --model ${model}.`;
}

/** The refusal for `--model auto` when the only providers are ones the user added. */
function addedProviderAutoMessage(env: NodeJS.ProcessEnv): string | undefined {
  const hint = addedProviderHint(" --model auto", env);
  return hint !== undefined ? `--model auto names no backend, and none is selected. ${hint}` : undefined;
}

/** The offline echo's notice when a provider was added and no backend was given. */
function addedProviderEchoNotice(env: NodeJS.ProcessEnv): string | undefined {
  const hint = addedProviderHint("", env);
  return hint !== undefined ? `Using offline echo (no --backend given). ${hint}` : undefined;
}
