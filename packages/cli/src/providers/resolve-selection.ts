/**
 * The RESOLVER — layer 4, and the only component that touches the registry, a credential and a
 * selection at once. It is also the only place `resolveSecret()` may be called.
 *
 * What it does, in order:
 *   1. resolve the reference against the registry        → endpoint + effective capabilities + limits
 *   2. pick the credential: the account named by the selection; else a stored OAUTH account; else
 *      the env var; else `<omega home>/<provider>.key`; else a stored API-KEY account; else keyless
 *      (see the precedence note in `bindCredential` — runtime-set raw keys rank above a persisted
 *      copy that may have drifted stale)
 *   3. bind the credential as a CLOSURE (never a stored string; Azure's provider takes its key itself) and build the transport
 *   4. stamp the resolved capabilities onto the returned `ModelProvider`
 *
 * Step 4 is what makes the whole program worth anything: from here on, *any* consumer of a
 * `ModelProvider` can ask what the route supports, instead of the constructing code being the only
 * thing that knows and then forgetting.
 */
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  VERTEX_CREDENTIAL_ENV_KEYS,
  builtinModelRegistry,
  chatCompletionsTransportFlags,
  normalizeOpenAIBaseUrl,
  projectModelRequestForProviderToolResultMedia,
  requiredModalitiesForRequest,
  responsesTransportFlags,
  unsupportedModalities,
  vendorToolChoiceNoneOptions,
  withVendorToolChoiceNoneRecovery,
  type Modality, type ModelProvider,
  type ModelRequest,
  type ModelRegistry,
  type ModelSelection,
  type ResolvedRoute,
  type ResponsesTextVerbosity
} from "@omega/core";
import { codexModelVerbosity } from "../connect/codex-catalog.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { readProviderKeyFile } from "../connect/key-file.js";
import { isConnectVendor, isUnusedClaudeToken } from "../connect/store.js";
import { OLLAMA_LOCAL_BASE_URL, ollamaHostBaseUrl } from "../connect/ollama-host.js";
import { azureApiKeyProvider, azureOpenAIEndpoint, hasUnfilledPart, snowflakeBaseUrl } from "../connect/configured-endpoint.js";
import { anthropicBaseUrlFromEnv } from "../connect/vendor-metadata.js";
import { createCopilotOAuthFetch, type CopilotGitHubTokenSource } from "../connect/copilot-token-exchange.js";
import { createGitLabOAuthFetch } from "../connect/gitlab-token-exchange.js";
import { normalizeEnterpriseHost, resolveOAuthInferenceRoute } from "../connect/providers.js";
import { OmegaProviderStore } from "./provider-store.js";
import type { ProviderAccount, ProviderSecretMaterial } from "./account.js";
import { carryModelProviderDefaults, modelProviderDeclaration } from "@omega/core";

export type SelectionFailureCode =
  | "unknown_provider"
  | "unknown_endpoint"
  | "model_not_allowed"
  | "model_retired"
  | "no_credential"
  | "endpoint_not_configured"
  | "unsupported_transport";

export type SelectionResolution =
  | {
      readonly ok: true;
      readonly provider: ModelProvider;
      readonly route: ResolvedRoute;
      readonly account?: ProviderAccount;
      readonly credentialSource: "account" | "env" | "key-file" | "keyless";
    }
  | { readonly ok: false; readonly code: SelectionFailureCode; readonly message: string };

export interface ResolveSelectionOptions {
  readonly selection: ModelSelection;
  readonly registry?: ModelRegistry;
  readonly store?: OmegaProviderStore;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  /** Allow routing to a catalogued-deprecated model (an explicit user decision). */
  readonly allowDeprecated?: boolean;
}

/**
 * Resolve a user's model selection into a live, capability-aware provider.
 *
 * NOTE ON ERRORS: every message below names a provider, an endpoint or an env var. None of them can
 * name a credential — the only place a secret exists in this function is inside a closure that is
 * called at egress.
 */
export async function resolveModelSelection(
  options: ResolveSelectionOptions
): Promise<SelectionResolution> {
  const registry = options.registry ?? builtinModelRegistry();
  const env = options.env ?? process.env;
  const store = options.store ?? new OmegaProviderStore({ env });

  const routing = registry.resolveRoute({
    ref: options.selection.ref,
    ...(options.selection.capabilityOverrides !== undefined
      ? { userOverrides: options.selection.capabilityOverrides }
      : {}),
    ...(options.allowDeprecated !== undefined ? { allowDeprecated: options.allowDeprecated } : {})
  });
  if (!routing.ok) {
    return { ok: false, code: routing.code, message: routing.message };
  }
  const route = routing.route;

  const binding = await bindCredential({ route, selection: options.selection, store, env });
  if (!binding.ok) return binding;
  // F-L04-03: OAuth material on an Anthropic account came from a Claude subscription login (no other path
  // stores one), and Omega never sends it. Only an explicit `selection.accountId` reaches here with one
  // (default resolution filters on the endpoint's api-key-only `authMethods`); it is refused before any request.
  if (isUnusedClaudeToken(route.provider.id, binding.material.kind)) {
    return { ok: false, code: "no_credential", message: unusedClaudeAccountMessage(binding.account?.id) };
  }

  // Codex CLI parity on the ChatGPT-account backend: the same catalog verbosity connect/backend.ts sends.
  const verbosity = route.provider.id === "openai" && route.endpoint.id === "codex"
    ? codexModelVerbosity(route.ref.modelId, env)
    : undefined;
  if (route.provider.id === "azure" && binding.material.kind === "oauth") {
    return { ok: false, code: "unsupported_transport", message: azureSignInMessage(route.ref.modelId) };
  }
  const meta = binding.account?.meta;
  const effort = route.capabilities.reasoningEffort.value === "yes" ? options.selection.reasoningEffort : undefined;
  let addressed: ResolvedRoute;
  let azure: ModelProvider | undefined;
  try {
    addressed = withConfiguredAddress(route, env, meta);
    // Azure's own request, as `--backend azure` sends it: the deployment in the path, the key in `api-key`.
    if (route.provider.id === "azure" && binding.material.kind === "api-key") {
      azure = azureApiKeyProvider(route.ref.modelId, env, meta?.["resourceName"], { ...options, ...(effort !== undefined ? { reasoningEffort: effort } : {}) }, binding.material.secret.reveal());
    }
  } catch (error) {
    return { ok: false, code: "endpoint_not_configured", message: error instanceof Error ? error.message : String(error) };
  }
  const provider = azure ?? buildTransport({
    route: addressed,
    material: binding.material,
    env,
    ...(binding.account?.meta !== undefined ? { meta: binding.account.meta } : {}),
    ...(verbosity !== undefined ? { verbosity } : {}),
    ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
    ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.selection.reasoningEffort !== undefined
      ? { reasoningEffort: options.selection.reasoningEffort }
      : {})
  });
  if (provider === undefined) {
    return {
      ok: false,
      code: "unsupported_transport",
      message: isServiceAccountEndpoint(route)
        ? serviceAccountEndpointMessage(route)
        : `${route.provider.id}/${route.endpoint.id} uses the ${route.transport} transport, which the local CLI ` +
          `cannot construct from this credential. Pick another endpoint (see \`omega provider catalog ${route.provider.id}\`).`
    };
  }

  if (binding.account !== undefined) {
    // AWAITED, not fire-and-forget: an unawaited write outlives the call and can land after the
    // caller has torn its state down. `touch` already swallows its own failures, so awaiting it
    // cannot fail a model resolution — it only makes the write finish inside this call.
    await store.touch(binding.account.id);
  }

  return {
    ok: true,
    provider: withRouteIdentity(provider, route, binding.account?.id, binding.material.kind),
    route,
    ...(binding.account !== undefined ? { account: binding.account } : {}),
    credentialSource: binding.credentialSource
  };
}

/**
 * The API key {@link resolveModelSelection} binds for `selection`, for `omega provider check --live` alone: the same
 * route and the same credential order, so the key checked is the key a run with this selection sends. Only API-key
 * material is returned, as a closure (the key is read when the check sends it); OAuth, keyless and missing credentials
 * are `undefined`. Nothing is sent here.
 */
export async function boundApiKeyForLiveCheck(options: ResolveSelectionOptions): Promise<(() => string) | undefined> {
  const registry = options.registry ?? builtinModelRegistry();
  const env = options.env ?? process.env;
  const store = options.store ?? new OmegaProviderStore({ env });
  const routing = registry.resolveRoute({
    ref: options.selection.ref,
    ...(options.allowDeprecated !== undefined ? { allowDeprecated: options.allowDeprecated } : {})
  });
  if (!routing.ok) return undefined;
  const binding = await bindCredential({ route: routing.route, selection: options.selection, store, env });
  if (!binding.ok || binding.credentialSource === "keyless" || binding.material.kind !== "api-key") return undefined;
  const secret = binding.material.secret;
  return () => secret.reveal();
}

type BindResult =
  | {
      readonly ok: true;
      readonly material: ProviderSecretMaterial;
      readonly account?: ProviderAccount;
      readonly credentialSource: "account" | "env" | "key-file" | "keyless";
    }
  | { readonly ok: false; readonly code: "no_credential"; readonly message: string };

async function bindCredential(input: {
  readonly route: ResolvedRoute;
  readonly selection: ModelSelection;
  readonly store: OmegaProviderStore;
  readonly env: NodeJS.ProcessEnv;
}): Promise<BindResult> {
  const { route, selection, store, env } = input;
  const view = await store.list();

  // 1. The selection may name an account explicitly. If it does and it is missing, that is an error,
  //    NOT a silent fall-through to some other credential the user did not choose.
  if (selection.accountId !== undefined) {
    const account = view.accounts.find((candidate) => candidate.id === selection.accountId);
    if (account === undefined) {
      return {
        ok: false,
        code: "no_credential",
        message: `Selection names account "${selection.accountId}", which is not configured here. Run \`omega provider list\`.`
      };
    }
    const material = await store.resolveSecret(account.id);
    if (material === undefined) {
      return {
        ok: false,
        code: "no_credential",
        message: `Account "${account.id}" has no stored credential. Re-add it with \`omega provider add\`.`
      };
    }
    return { ok: true, material, account, credentialSource: "account" };
  }

  // 2. The provider's default account, preferring one pinned to this endpoint.
  //
  //    PRECEDENCE (live-audited defect, found in a 2026-08-05 live society audit,
  //    "Defect 0"): a DEAD connect.json apiKey — lifted here as a legacy account — shadowed a
  //    working `~/.omega/openrouter.key` and every chat turn 401'd "User not found". So a stored
  //    OAUTH account keeps top precedence (refresh tokens / account binding that env vars and key
  //    files cannot express), while a stored API KEY is interchangeable raw-key material and ranks
  //    BELOW the runtime-set sources in steps 3 and 4.
  const candidates = view.accounts.filter(
    (account) =>
      account.providerId === route.provider.id &&
      (account.endpointId === undefined || account.endpointId === route.endpoint.id) &&
      route.endpoint.authMethods.includes(account.authMethod)
  );
  const preferred =
    candidates.find((account) => account.id === view.defaults[route.provider.id]) ?? candidates[0];
  const preferredMaterial =
    preferred !== undefined ? await store.resolveSecret(preferred.id) : undefined;
  if (preferred !== undefined && preferredMaterial?.kind === "oauth") {
    return { ok: true, material: preferredMaterial, account: preferred, credentialSource: "account" };
  }

  // 3. The zero-setup env fallback, unchanged in spirit from `resolveConnectBackend`.
  const envVar = route.provider.authMethods.find((method) => method.envVar !== undefined)?.envVar;
  const envKey = (envVar !== undefined ? env[envVar]?.trim() : undefined)
    || (route.provider.id === "anthropic" ? env.ANTHROPIC_AUTH_TOKEN?.trim() : undefined);
  if (envKey) {
    return {
      ok: true,
      material: { kind: "api-key", secret: new RedactedSecret(envKey, `${route.provider.id}-env`) },
      credentialSource: "env"
    };
  }

  // 4. The zero-setup KEY FILE (`<store dir>/<provider>.key`, aliases included — see
  //    `connect/key-file.ts`). Read from the store's own dir so OMEGA_HOME / OMEGA_PROFILE scoping —
  //    and test isolation — match providers.json exactly.
  const fileKey = await readProviderKeyFile(store.dir, route.provider.id, route.provider.aliases);
  if (fileKey !== undefined) {
    return {
      ok: true,
      material: { kind: "api-key", secret: new RedactedSecret(fileKey, `${route.provider.id}-key-file`) },
      credentialSource: "key-file"
    };
  }

  // 5. The stored api-key account. Below env/key-file on purpose: a dead persisted key must not
  //    shadow the working runtime-set sources (the audited defect this order fixes).
  if (preferred !== undefined && preferredMaterial !== undefined) {
    return { ok: true, material: preferredMaterial, account: preferred, credentialSource: "account" };
  }

  // 6. A local keyless server needs no credential at all.
  if (route.provider.keyless === true) {
    return {
      ok: true,
      material: { kind: "api-key", secret: new RedactedSecret("local", `${route.provider.id}-local`) },
      credentialSource: "keyless"
    };
  }

  if (isServiceAccountEndpoint(route)) {
    return { ok: false, code: "no_credential", message: serviceAccountEndpointMessage(route) };
  }
  return {
    ok: false,
    code: "no_credential",
    message:
      `No ${route.provider.id} credential is configured here. ${isConnectVendor(route.provider.id) ? "Store" : "Add"} one with ` +
      (isConnectVendor(route.provider.id) ? `\`omega login ${route.provider.id} --api-key\`` : `\`omega provider add ${route.provider.id} --key-stdin\``) +
      (envVar !== undefined ? `, or set ${envVar}.` : ".")
  };
}

/** Why an Anthropic account holding an OAuth token is not used, and the two routes that work. */
function unusedClaudeAccountMessage(accountId: string | undefined): string {
  return (
    `${accountId !== undefined ? `Account "${accountId}"` : "The anthropic credential"} holds an OAuth token from a ` +
    "Claude subscription login, which Omega no longer sends: Anthropic does not permit third-party applications to route requests " +
    "through Claude plan credentials. Run `omega login claude` for an Anthropic API key (metered), or use your " +
    "Claude plan through Claude Code itself: `omega code-worker chat --provider claude-code`."
  );
}

/** The endpoint authenticates with a service account only (google/vertex), never an API key. */
function isServiceAccountEndpoint(route: ResolvedRoute): boolean {
  return route.endpoint.authMethods.includes("service-account") && !route.endpoint.authMethods.includes("api-key");
}

/**
 * google/vertex: this resolver never builds the `vertex-gemini-stream` transport, and the provider-wide
 * API-key env var (GEMINI_API_KEY) belongs to the `api` endpoint. The working CLI path is the chat's
 * Vertex backend, which uses core's shared credential env chain (chat/vertex-backend.ts).
 */
function serviceAccountEndpointMessage(route: ResolvedRoute): string {
  return (
    `${route.provider.id}/${route.endpoint.id} authenticates with a Google Cloud service account, not an API key, ` +
    `and this resolver does not build its ${route.transport} transport. Use \`omega chat --backend vertex\` with ` +
    `one of ${VERTEX_CREDENTIAL_ENV_KEYS.join(", ")} set to the service-account JSON key path ` +
    `(plus GOOGLE_CLOUD_PROJECT when the key has no project_id).`
  );
}

/** Why a stored Azure sign-in is not used here (its token comes from the Azure CLI, connect/backend.ts), and the form that uses it. */
function azureSignInMessage(deployment: string): string {
  return (
    "azure/api takes an Azure OpenAI API key here, and the azure account in use is an Azure CLI sign-in. " +
    `Use the sign-in with \`omega chat --backend azure --model ${deployment}\`.`
  );
}

/**
 * Resolve the bearer at egress. A closure cannot be serialized, which is the strongest form of I4. A
 * stored keyless account (`omega provider add ollama|lmstudio`, auth=none) binds an empty token, and the
 * chat-completions and responses transports send no `Authorization` header for an empty token.
 */
function bearer(material: ProviderSecretMaterial): (() => string) | undefined {
  switch (material.kind) {
    case "api-key":
      return () => material.secret.reveal();
    case "oauth":
      return () => material.access.reveal();
    case "none":
      return () => "";
    default:
      return undefined;
  }
}

/**
 * The GitHub token a stored Copilot OAuth account holds, for the Copilot token exchange. This resolver only reads
 * credentials (the Connect path owns refresh and its compare-and-set write), so it never refreshes the GitHub token.
 */
function storedGitHubTokenSource(material: Extract<ProviderSecretMaterial, { readonly kind: "oauth" }>): CopilotGitHubTokenSource {
  return {
    getToken: () => material.access.reveal(),
    ensureFresh: async () => undefined,
    refreshOnUnauthorized: async () => false
  };
}

/** The GitHub Enterprise Copilot chat origin, as the Connect route builds it (connect/backend.ts vendorBaseUrl). */
function copilotChatBaseUrl(enterpriseHost: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const raw = enterpriseHost?.trim() || env["GH_HOST"]?.trim();
  if (!raw) return undefined;
  try {
    const normalized = normalizeEnterpriseHost(raw);
    return normalized !== undefined ? `https://copilot-api.${normalized.host}` : undefined;
  } catch {
    // A malformed GH_HOST keeps the public Copilot endpoint, as the Connect route does.
    return undefined;
  }
}

function buildTransport(input: {
  readonly route: ResolvedRoute;
  readonly material: ProviderSecretMaterial;
  readonly env?: NodeJS.ProcessEnv;
  readonly meta?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly reasoningEffort?: string;
  readonly verbosity?: ResponsesTextVerbosity;
}): ModelProvider | undefined {
  const { route, material } = input;
  const env = input.env ?? process.env;
  const token = bearer(material);
  if (token === undefined) return undefined;
  const id = route.ref.modelId;
  const customOpenAiBase = route.provider.id === "openai" && route.endpoint.id === "api" && env.OPENAI_BASE_URL?.trim()
    ? normalizeOpenAIBaseUrl(env.OPENAI_BASE_URL)
    : undefined;
  const oauthRoute =
    material.kind === "oauth" && isConnectVendor(route.provider.id)
      ? resolveOAuthInferenceRoute(route.provider.id, env, input.meta)
      : undefined;
  const mergedDefaultHeaders =
    route.endpoint.defaultHeaders !== undefined || oauthRoute?.defaultHeaders !== undefined
      ? { ...(route.endpoint.defaultHeaders ?? {}), ...(oauthRoute?.defaultHeaders ?? {}) }
      : undefined;
  const common = {
    id,
    model: route.ref.modelId,
    baseUrl: customOpenAiBase ?? oauthRoute?.baseUrl ?? route.endpoint.baseUrl,
    token,
    ...(mergedDefaultHeaders !== undefined ? { defaultHeaders: mergedDefaultHeaders } : {}),
    ...(input.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: input.firstByteTimeoutMs } : {}),
    ...(input.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: input.streamIdleTimeoutMs } : {}),
    ...(input.fetch !== undefined ? { fetch: input.fetch } : {})
  };

  // The Copilot chat API refuses the GitHub OAuth token a Copilot login stores: it takes a short-lived Copilot API token
  // exchanged for it, as the Connect route sends (connect/backend.ts). The raw GitHub token only goes to the exchange.
  // The GitHub Enterprise host stored with a GitHub Copilot login.
  const enterpriseHost = input.meta?.["enterpriseHost"];
  const useCopilotExchange =
    route.provider.id === "github-copilot" && material.kind === "oauth" && route.transport === "chat-completions";
  const copilotBaseUrl = useCopilotExchange
    ? copilotChatBaseUrl(enterpriseHost, env) ?? common.baseUrl
    : common.baseUrl;
  const copilotExchangeFetch = useCopilotExchange
    ? createCopilotOAuthFetch({
        tokenManager: storedGitHubTokenSource(material),
        baseFetch: input.fetch ?? fetch,
        compatBaseUrl: copilotBaseUrl ?? "",
        enterpriseHost,
        env
      })
    : undefined;
  const useGitLabExchange = route.provider.id === "gitlab" && material.kind === "oauth" && route.transport === "chat-completions";
  const gitlabBaseUrl = useGitLabExchange ? common.baseUrl : common.baseUrl;
  const gitlabExchangeFetch = route.provider.id === "gitlab"
    ? createGitLabOAuthFetch({
        tokenManager: material.kind === "oauth"
          ? storedGitHubTokenSource(material)
          : {
              getToken: () => token(),
              ensureFresh: async () => undefined,
              refreshOnUnauthorized: async () => false
            },
        baseFetch: input.fetch ?? fetch,
        compatBaseUrl: gitlabBaseUrl ?? "",
        instanceUrl: input.meta?.gitlabInstanceUrl?.trim() || env["GITLAB_INSTANCE_URL"]?.trim() || "https://gitlab.com"
      })
    : undefined;

  const exchangeFetch = copilotExchangeFetch ?? gitlabExchangeFetch;
  switch (route.transport) {
    case "chat-completions":
      // The vendor's `toolChoice: "none"` handling, as on the core `vendor:model` route (Gemini as text, Groq's recovery).
      return withVendorToolChoiceNoneRecovery(route.provider.id, new ChatCompletionsCompatibleProvider({
        ...common,
        baseUrl: copilotBaseUrl,
        token: useCopilotExchange || useGitLabExchange ? () => "omega-managed-oauth" : common.token,
        ...(exchangeFetch !== undefined ? { fetch: exchangeFetch } : {}),
        ...chatCompletionsTransportFlags(route.capabilities),
        ...vendorToolChoiceNoneOptions(route.provider.id),
        ...(input.reasoningEffort !== undefined && route.capabilities.reasoningEffort.value === "yes"
          ? { reasoningEffort: input.reasoningEffort }
          : {})
      }));
    case "responses":
      return new StructuredResponsesProvider({
        ...common,
        // DERIVED, not restated. This is the line that makes the two Codex construction sites agree.
        ...responsesTransportFlags(route.capabilities, route.endpoint),
        ...(input.reasoningEffort !== undefined && route.capabilities.reasoningEffort.value === "yes"
          ? { reasoningEffort: input.reasoningEffort }
          : {}),
        ...(input.verbosity !== undefined ? { verbosity: input.verbosity } : {})
      });
    case "anthropic-messages": {
      const customAnthropicBase = route.provider.id === "anthropic" ? anthropicBaseUrlFromEnv(env) : undefined;
      const resolvedAnthropicBase = customAnthropicBase ?? (route.endpoint.baseUrl ? route.endpoint.baseUrl.replace(/\/+$/u, "").replace(/\/v1(?:\/messages)?$/iu, "") : undefined);
      return new AnthropicMessagesProvider({
        id,
        model: route.ref.modelId,
        authMode: material.kind === "oauth" ? "oauth" : "apiKey",
        token,
        ...(resolvedAnthropicBase !== undefined && resolvedAnthropicBase.length > 0 ? { baseUrl: resolvedAnthropicBase } : {}),
        ...(input.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: input.firstByteTimeoutMs } : {}),
        ...(input.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: input.streamIdleTimeoutMs } : {}),
        ...(input.fetch !== undefined ? { fetch: input.fetch } : {})
      });
    }
    default:
      // vertex-gemini-stream needs a service account + project + region; that binding lives on the
      // server side, and pretending otherwise here would be a lie about what is configured.
      return undefined;
  }
}

/**
 * Stamp the resolved capabilities, limits and route identity onto the provider. The delegate keeps
 * its own `generate`/`stream`; only the descriptive surface is replaced.
 */
export function withRouteIdentity(
  provider: ModelProvider,
  route: ResolvedRoute,
  accountId?: string,
  authMethod?: string
): ModelProvider {
  const generate = provider.generate.bind(provider);
  const stream = provider.stream?.bind(provider);
  // Transport classes describe what their wire format can carry in principle. A concrete route is
  // narrower: unknown is a hard-gate failure, never permission to send media to an unproven model.
  const routeProves = (modality: Modality): boolean => {
    switch (modality) {
      case "image": return route.capabilities.visionInput.value === "yes";
      case "audio": return route.capabilities.audioInput.value === "yes";
      case "video": return route.capabilities.videoInput.value === "yes";
      case "file": return route.capabilities.fileInput.value === "yes";
      // Text and event are not represented by media-input hard gates; retain only the transport's
      // own declaration for them.
      // A search result is text with a source, so it needs no media-input gate either.
      case "text":
      case "event":
      case "search_result":
        return true;
    }
  };
  const supports = Object.freeze(provider.supports.filter(routeProves));
  const toolResultMedia = provider.toolResultMedia === undefined
    ? undefined
    : provider.toolResultMedia.filter((modality) => routeProves(modality) && (modality === "search_result" || supports.includes(modality)));
  const admittedToolResultMedia = toolResultMedia !== undefined && toolResultMedia.length > 0
    ? Object.freeze(toolResultMedia)
    : undefined;
  const routeIdentity: ModelRouteIdentity = {
    providerId: route.ref.providerId,
    endpointId: route.ref.endpointId,
    modelId: route.ref.modelId,
    ...(accountId !== undefined ? { accountId } : {})
  };
  // A subscription login (a Claude subscription, a ChatGPT account) is billed by the account's plan, not per token.
  if (authMethod === "oauth") declareRouteBilling(routeIdentity, "plan");
  let wrapped: ModelProvider;
  const physicalRequest = (request: ModelRequest): ModelRequest => {
    const projected = projectModelRequestForProviderToolResultMedia(wrapped, request);
    const unsupported = unsupportedModalities(wrapped, requiredModalitiesForRequest(projected));
    if (unsupported.length > 0) {
      throw new Error(
        `Model provider ${wrapped.id} does not support required modalities: ${unsupported.join(", ")}.`
      );
    }
    return projected;
  };
  wrapped = {
    id: provider.id,
    supports,
    ...(admittedToolResultMedia !== undefined ? { toolResultMedia: admittedToolResultMedia } : {}),
    // This is an intersection too: the adapter must explicitly enforce the cap and the route must
    // not forbid it. An unknown registry claim cannot erase a concrete adapter guarantee, while the
    // Codex endpoint's observed `no` still wins.
    honorsMaxOutputTokens:
      provider.honorsMaxOutputTokens === true &&
      route.capabilities.honorsMaxOutputTokens.value !== "no",
    ...(provider.hardBudget !== undefined ? { hardBudget: provider.hardBudget } : {}),
    // The route's own self-description. See `model-provider-declaration.ts`: this is the field set whose
    // loss across wrappers kept GATE-EE-001's reservation fix off the wire on all 101 live attempts.
    ...modelProviderDeclaration(provider),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    capabilities: route.capabilities,
    limits: route.limits,
    route: routeIdentity,
    generate: async (request) => await generate(physicalRequest(request)),
    ...(stream !== undefined
      ? {
          async *stream(request) {
            yield* stream(physicalRequest(request));
          }
        }
      : {})
  };
  // The route stamp changes no provider default: `omega contract` and `model.requested` read the delegate's defaults.
  carryModelProviderDefaults(provider, wrapped);
  // Keep metadata arrays/objects immutable, while leaving the outer provider facade extensible so
  // downstream `Proxy` decorators (e.g. seller re-identification and reported-cost wrappers) never
  // trip ECMA-262 frozen-target `get` invariants at runtime.
  Object.freeze(routeIdentity);
  return wrapped;
}

type ModelRouteIdentity = NonNullable<ModelProvider["route"]>;

/**
 * How a route is billed when it is not billed per token at a vendor's list price, as `omega chat` prices a turn
 * (`chat/turn-cost.ts`, MA-N6-b, lead ruling 213 (d) and (e)):
 *
 * - `plan`: a subscription login. The ChatGPT-account (Codex) endpoint, by its endpoint, whatever model it
 *   carries, and every route a provider was built for with an OAuth credential (the Claude subscription login on
 *   Anthropic's `api` endpoint, which API keys share, so only the credential tells them apart). The account's plan
 *   pays for the calls; no per-token price applies.
 * - `gateway`: `--backend gateway`, priced at the cost the gateway reports for each call
 *   (`chat/gateway-billed-cost.ts`), never by a model name.
 */
export type ModelRouteBilling = "plan" | "gateway";

/**
 * Declared billings, keyed by the route object itself. Every wrapper forwards a provider's `route` by reference
 * (`modelProviderDeclaration` in `@omega/core`, the chat's reasoning-effort wrapper), so the declaration follows the
 * route through core's retry and deadline wrappers without a field `ModelRouteIdentity` does not have.
 */
const declaredRouteBillings = new WeakMap<ModelRouteIdentity, ModelRouteBilling>();

/** Declares how `route` is billed (see {@link ModelRouteBilling}). */
export function declareRouteBilling(route: ModelRouteIdentity, billing: ModelRouteBilling): void {
  declaredRouteBillings.set(route, billing);
}

/**
 * How `route` is billed, or `undefined` for a route billed per token (priced at its vendor's list price when the
 * list names the model). The Codex endpoint is `plan` by its endpoint id alone.
 */
export function routeBilling(route: ModelRouteIdentity | undefined): ModelRouteBilling | undefined {
  if (route === undefined) return undefined;
  if (route.providerId === "openai" && route.endpointId === "codex") return "plan";
  return declaredRouteBillings.get(route);
}

/**
 * The route at the address the user configured; throws, naming what to set, when there is none. Every credential this
 * resolver binds goes to this address, so a route whose catalog address still has a part to fill in (`{resource}`) never
 * gets as far as a request. A service-account route (google/vertex) passes: nothing is built for it, and its refusal says why.
 */
function withConfiguredAddress(route: ResolvedRoute, env: NodeJS.ProcessEnv, meta: Readonly<Record<string, string>> | undefined): ResolvedRoute {
  const at = (baseUrl: string): ResolvedRoute => ({ ...route, endpoint: { ...route.endpoint, baseUrl } });
  if (route.provider.id === "azure") return at(azureOpenAIEndpoint(env, meta?.["resourceName"]));
  if (route.provider.id === "snowflake-cortex") return at(snowflakeBaseUrl(route.endpoint.baseUrl, env, meta?.["snowflakeAccount"]));
  if (hasUnfilledPart(route.endpoint.baseUrl) && !isServiceAccountEndpoint(route)) {
    throw new Error(`The address of ${route.provider.id}/${route.endpoint.id}, ${route.endpoint.baseUrl}, has a part to fill in, and no setting fills it.`);
  }
  return withOllamaHost(route, env);
}

/**
 * The route with Ollama's address read from OLLAMA_HOST, as `--backend ollama` reads it (connect/ollama-host.ts), so
 * `--model ollama/<model>` reaches the same server. Only the built-in local address is replaced: an endpoint a user
 * configured elsewhere keeps its own.
 */
function withOllamaHost(route: ResolvedRoute, env: NodeJS.ProcessEnv): ResolvedRoute {
  const host = route.provider.id === "ollama" && route.endpoint.baseUrl === OLLAMA_LOCAL_BASE_URL ? ollamaHostBaseUrl(env) : undefined;
  return host === undefined ? route : { ...route, endpoint: { ...route.endpoint, baseUrl: host } };
}
