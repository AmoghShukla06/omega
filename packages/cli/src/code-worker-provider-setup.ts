import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  EchoModelProvider, LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS, codexResponsesTransportFlags,
  openAiApiSupportsOriginalImageDetail,
  type ModelProvider,
  type ModelRequest
} from "@omega/core";
import { loadEnvFile } from "./cli-env.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createCodexHttpSessionFallbackFetch } from "./connect/backend.js";
import { refreshTokens, type OAuthTokenResult } from "./connect/oauth-flow.js";
import { CONNECT_OAUTH_PROVIDERS } from "./connect/providers.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";
import { resolveTerminalBenchReleasePolicy } from "./terminal-bench-release-policy.js";
import { codeWorkerMissingKeyEnvMessage } from "./code-worker-refusal-names.js";
import { codeWorkerKnownProvider } from "./code-worker-provider-names.js";
export interface VerifiedCodeWorkerReleaseProviderRoute {
  readonly backend: "openai";
  readonly provider: "openai";
  readonly providerId: "gpt-5.6-terra";
  readonly model: "gpt-5.6-terra";
  readonly reasoningEffort: "xhigh";
  readonly authMode: "oauth";
  readonly oauthAccountBinding: string;
}

const VERIFIED_RELEASE_ROUTES = new WeakMap<ModelProvider, VerifiedCodeWorkerReleaseProviderRoute>();

function registerVerifiedCodeWorkerReleaseProvider(
  provider: ModelProvider,
  oauthAccountId: string,
): ModelProvider {
  const accountId = oauthAccountId.trim();
  if (accountId.length === 0) {
    throw new Error("Terminal-Bench release OAuth provider requires a non-empty account binding.");
  }
  VERIFIED_RELEASE_ROUTES.set(provider, Object.freeze({
    backend: "openai",
    provider: "openai",
    providerId: "gpt-5.6-terra",
    model: "gpt-5.6-terra",
    reasoningEffort: "xhigh",
    authMode: "oauth",
    oauthAccountBinding: `sha256:${createHash("sha256").update(accountId).digest("hex")}`,
  }));
  return provider;
}

/** Read-only lookup; only the real OAuth constructor in this module can populate the WeakMap. */
export function verifiedCodeWorkerReleaseProviderRoute(
  provider: ModelProvider,
): VerifiedCodeWorkerReleaseProviderRoute | undefined {
  return VERIFIED_RELEASE_ROUTES.get(provider);
}

export interface CodeWorkerProviderSetupIo {
  readonly fetch?: typeof fetch;
  /** Injectable fresh transport for deterministic Codex OAuth session-recovery tests. */
  readonly http1Fetch?: typeof fetch;
  /** Existing permission-hardened credential store; rotations require its atomic binding compare-and-set. */
  readonly connectStore?: Pick<OmegaConnectStore, "compareAndSetOAuthCredential">;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Terminal-Bench release turns must use the transport whose native lifecycle can prove that no
 * request bytes were dispatched. A pooled fetch rejection before response headers is otherwise
 * ambiguous for a non-idempotent Responses POST and must remain fail-closed.
 */
export function shouldForceCodexHttp1ForCodeWorker(
  env: NodeJS.ProcessEnv,
  releaseGate: boolean
): boolean {
  return releaseGate || env.OMEGA_CODEX_FORCE_HTTP1 === "1";
}

export async function codeWorkerProviderFromArgs(
  args: readonly string[],
  io: CodeWorkerProviderSetupIo
): Promise<ModelProvider> {
  const hostReleasePolicy = resolveTerminalBenchReleasePolicy(process.env);
  if (hostReleasePolicy.releaseGate && (
    io.fetch !== undefined ||
    io.http1Fetch !== undefined ||
    io.connectStore !== undefined ||
    args.includes("--env-file") ||
    (io.env !== undefined && !sameProviderProcessEnvironment(io.env, process.env))
  )) {
    throw new Error(
      "Terminal-Bench release provider rejects caller-injected environment, transport, store, or env file."
    );
  }
  const env = {
    ...(io.env ?? process.env),
    ...(await loadEnvFile(valueAfter(args, "--env-file")))
  };
  const requestedReleasePolicy = resolveTerminalBenchReleasePolicy(env);
  if (requestedReleasePolicy.releaseGate && !hostReleasePolicy.releaseGate) {
    throw new Error("Terminal-Bench release provider authority must come from the host process environment.");
  }
  const releasePolicy = hostReleasePolicy;
  if (releasePolicy.releaseGate && args.includes("--llm-call-timeout-ms")) {
    throw new Error("Terminal-Bench release mode prohibits --llm-call-timeout-ms; its provider deadline is disabled by the validated gate.");
  }
  const providerFlag = codeWorkerKnownProvider(args); // an unknown or missing name never runs as OpenAI
  const selectedModel = valueAfter(args, "--model") ?? env.OMEGA_CODE_WORKER_MODEL ?? env.OPENAI_MODEL ?? "gpt-4o-mini";
  const openAiAuthMode = valueAfter(args, "--auth-mode") ?? env.OMEGA_CODE_WORKER_AUTH_MODE ?? "apiKey";
  const reasoningEffort = valueAfter(args, "--reasoning-effort") ?? env.OMEGA_CODE_WORKER_REASONING_EFFORT;
  if (releasePolicy.releaseGate) {
    if (
      hasFlag(args, "--echo") ||
      (providerFlag !== undefined && providerFlag !== "openai")
    ) {
      throw new Error("Terminal-Bench release mode requires the OpenAI provider; echo, Anthropic, and compatible-provider routes are prohibited.");
    }
    if (selectedModel !== "gpt-5.6-terra") {
      throw new Error("Terminal-Bench release mode requires model gpt-5.6-terra.");
    }
    if (reasoningEffort !== "xhigh") {
      throw new Error("Terminal-Bench release mode requires reasoning effort xhigh.");
    }
    if (openAiAuthMode !== "oauth") {
      throw new Error("Terminal-Bench release mode requires explicit OpenAI OAuth authentication; API-key fallback is prohibited.");
    }
    const conflictingRouteFlag = [
      "--base-url",
      "--api-key",
      "--api-key-env",
      "--token-file",
      "--allow-missing-api-key"
    ].find((flag) => args.includes(flag));
    if (conflictingRouteFlag !== undefined) {
      throw new Error(`Terminal-Bench release mode prohibits ${conflictingRouteFlag}; the OpenAI OAuth route is gate-owned.`);
    }
  }
  // Standard interactive paths retain the hard per-model-call timeout. The validated
  // Terminal-Bench child process is the sole exception; a bare gate flag is not sufficient.
  const llmTimeoutRaw = valueAfter(args, "--llm-call-timeout-ms") ?? env.OMEGA_TB_LLM_CALL_TIMEOUT_MS ?? env.OMEGA_CODE_WORKER_LLM_TIMEOUT_MS;
  const llmCallTimeoutMs = releasePolicy.releaseGate
    ? undefined
    : (() => { const n = Number(llmTimeoutRaw); return Number.isFinite(n) && n > 0 ? n : LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS; })();
  // Max OUTPUT tokens per model call (--max-tokens / OMEGA_CODE_WORKER_MAX_TOKENS). The Anthropic provider
  // otherwise caps at 4096; raising it lets opus emit long code/results without truncation. undefined ⇒ provider default.
  const maxOutputTokens = (() => { const n = Number(valueAfter(args, "--max-tokens") ?? env.OMEGA_CODE_WORKER_MAX_TOKENS); return Number.isFinite(n) && n > 0 ? n : undefined; })();
  // Anthropic beta header(s), e.g. "context-1m-2025-08-07" to unlock the 1M context window on supporting models.
  const anthropicBeta = valueAfter(args, "--anthropic-beta") ?? env.OMEGA_CODE_WORKER_ANTHROPIC_BETA;
  // Opus-4.8 extended thinking: map --reasoning-effort → adaptive thinking effort. Opus-4.8 accepts the FULL
  // ladder low|medium|high|xhigh|max (verified against /v1/messages — all 200), so pass the value THROUGH (no
  // clamp). WITHOUT this the Anthropic provider received NO thinkingEffort → opus ran with extended thinking OFF
  // (the flag only reached the OpenAI path below). Empty ⇒ provider default (no extended thinking).
  const anthropicThinkingEffort = (() => {
    const e = valueAfter(args, "--reasoning-effort") ?? env.OMEGA_CODE_WORKER_REASONING_EFFORT;
    return e === undefined || e === "" ? undefined : e;
  })();
  if (providerFlag === "echo" || hasFlag(args, "--echo")) {
    return new EchoModelProvider();
  }
  if (providerFlag === "anthropic") {
    // Native Anthropic Messages API — Anthropic's /v1/messages is not OpenAI-compatible, so the
    // code-worker (and the Terminal-Bench bridge that drives it) needs the dedicated provider.
    const anthropicId = valueAfter(args, "--provider-id") ?? "omega-code-worker-model";
    const anthropicModel = valueAfter(args, "--model") ?? env.OMEGA_CODE_WORKER_MODEL ?? "claude-sonnet-4-6"; requirePermittedModel(env, anthropicModel, "anthropic");
    const anthropicAuthMode = valueAfter(args, "--auth-mode") ?? env.OMEGA_CODE_WORKER_AUTH_MODE ?? "apiKey";
    const rawAnthropicBaseUrl = valueAfter(args, "--base-url") ?? env.OMEGA_CODE_WORKER_BASE_URL ?? env.ANTHROPIC_BASE_URL;
    const anthropicBaseUrl = rawAnthropicBaseUrl?.trim()
      ? rawAnthropicBaseUrl.trim().replace(/\/+$/u, "").replace(/\/v1(?:\/messages)?$/iu, "")
      : undefined;
    // No Claude subscription token is ever sent: Anthropic does not permit third-party tools to
    // route requests through consumer Claude plan credentials. A Claude subscription runs through
    // the unmodified local Claude Code CLI (`--provider claude-code` or `omega chat --backend claude-code`).
    if (anthropicAuthMode === "oauth") {
      throw new Error(
        "--provider anthropic --auth-mode oauth is not available: Omega does not send Claude subscription tokens. " +
          "Use --provider claude-code (or `omega chat --backend claude-code`) to run your installed Claude Code with " +
          "its own sign-in, or --auth-mode apiKey with ANTHROPIC_API_KEY (`omega login claude` gets a key from the Anthropic Console)."
      );
    }
    const explicitAnthropicKeyEnv = valueAfter(args, "--api-key-env");
    const anthropicKeyEnv = explicitAnthropicKeyEnv ?? "ANTHROPIC_API_KEY";
    const anthropicKey = valueAfter(args, "--api-key")
      ?? (explicitAnthropicKeyEnv !== undefined
        ? env[explicitAnthropicKeyEnv]
        : (env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || undefined));
    if (anthropicKey === undefined && !hasFlag(args, "--allow-missing-api-key")) {
      throw new Error(codeWorkerMissingKeyEnvMessage(anthropicKeyEnv));
    }
    return new AnthropicMessagesProvider({
      id: anthropicId,
      model: anthropicModel,
      authMode: "apiKey",
      token: () => anthropicKey ?? "",
      // FULL CAPABILITY for opus on the apiKey path: lift the 4096 output cap + enable extended thinking.
      // Both were previously missing here (only the oauth path set maxTokens; neither set thinkingEffort).
      ...(maxOutputTokens !== undefined ? { maxTokens: maxOutputTokens } : {}),
      ...(anthropicThinkingEffort ? { thinkingEffort: anthropicThinkingEffort } : {}),
      // --anthropic-beta / OMEGA_CODE_WORKER_ANTHROPIC_BETA: only the removed OAuth path sent it.
      ...(anthropicBeta ? { defaultHeaders: { "anthropic-beta": anthropicBeta } } : {}),
      // Strong TB agent enables Anthropic prompt caching (set by the bridge) — caches
      // the static system-prompt + tool-schema prefix across turns. Off by default.
      ...(process.env["OMEGA_TB_ANTHROPIC_PROMPT_CACHING"] === "1" ? { promptCaching: true } : {}),
      ...(anthropicBaseUrl !== undefined ? { baseUrl: anthropicBaseUrl } : {}),
      ...(llmCallTimeoutMs !== undefined ? { timeoutMs: llmCallTimeoutMs } : {}), totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env, llmCallTimeoutMs),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
    });
  }
  const id = valueAfter(args, "--provider-id") ?? "omega-code-worker-model";
  const model = selectedModel; requirePermittedModel(env, model, "openai");
  const baseUrl = valueAfter(args, "--base-url") ?? env.OMEGA_CODE_WORKER_BASE_URL ?? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
  const apiKeyEnv = valueAfter(args, "--api-key-env") ?? "OPENAI_API_KEY";
  const apiKey = valueAfter(args, "--api-key") ?? env[apiKeyEnv];
  const openAiOAuthToken = env.OMEGA_CODE_WORKER_OAUTH_TOKEN ?? env.OMEGA_TB_OAUTH_TOKEN;
  const openAiOAuthAccountId = env.OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID ?? env.OMEGA_TB_OAUTH_ACCOUNT_ID;
  const openAiOAuthRefresh = env.OMEGA_CODE_WORKER_OAUTH_REFRESH ?? env.OMEGA_TB_OAUTH_REFRESH;
  if (openAiAuthMode === "oauth") {
    if (openAiOAuthToken === undefined || openAiOAuthToken.length === 0) {
      throw new Error("OpenAI OAuth mode requires OMEGA_CODE_WORKER_OAUTH_TOKEN.");
    }
    if (openAiOAuthAccountId === undefined || openAiOAuthAccountId.trim().length === 0) {
      throw new Error("OpenAI OAuth mode requires OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID.");
    }
  } else if (apiKey === undefined && baseUrl.includes("api.openai.com") && !hasFlag(args, "--allow-missing-api-key")) {
    throw new Error(codeWorkerMissingKeyEnvMessage(apiKeyEnv));
  }
  // Reasoning effort for reasoning-capable OpenAI-compatible models (e.g. gpt-5.5 "xhigh"). Sent as
  // `reasoning_effort`; OpenRouter forwards it upstream. Absent ⇒ the model's default reasoning.
  // Dynamic credential file: when set, the bearer is re-read from this file on EVERY request, so a background
  // refresher (e.g. re-minting a ~1h Vertex/GCP access token) keeps long runs alive instead of 401-ing mid-run.
  const tokenFile = valueAfter(args, "--token-file") ?? env.OMEGA_CODE_WORKER_TOKEN_FILE ?? env.OMEGA_TB_VERTEX_TOKEN_FILE;
  // OpenAI Responses API path. The newest OpenAI models (gpt-5.5+) REJECT function tools + reasoning
  // on /chat/completions ("...not supported... Please use /v1/responses instead"), so agentic runs on
  // those models must go through /responses. Explicit Responses flags always select it; direct OpenAI
  // gpt-5.5/gpt-5.6 variants select it automatically so they never silently fall back to chat-completions.
  // The dedicated provider replays assistant tool calls as `function_call` items (multi-turn safe) and
  // sends `reasoning: { effort }`.
  if (openAiAuthMode === "oauth") {
    // ChatGPT/Codex OAuth tokens are not valid against api.openai.com. Mirror the proven Connect
    // provider contract exactly: account-bound private Codex Responses endpoint, no server storage,
    // and forced SSE because this endpoint rejects non-streaming generate() requests.
    let oauthToken = openAiOAuthToken!;
    let oauthRefresh = openAiOAuthRefresh?.trim() ? openAiOAuthRefresh : undefined;
    const oauthAccountId = openAiOAuthAccountId!.trim();
    const oauthProvider = CONNECT_OAUTH_PROVIDERS.openai!;
    const oauthFetch = io.fetch ?? fetch;
    const forceCodexHttp1 = shouldForceCodexHttp1ForCodeWorker(env, releasePolicy.releaseGate);
    const connectStore = io.connectStore ?? new OmegaConnectStore({ env });
    let refreshInFlight: {
      readonly promise: Promise<boolean>;
      readonly controller: AbortController;
      waiters: number;
    } | undefined;
    const transportFetch = createCodexHttpSessionFallbackFetch({
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
      ...(io.http1Fetch !== undefined ? { http1Fetch: io.http1Fetch } : {}),
      ...(forceCodexHttp1 ? { forceHttp1: true } : {})
    });
    const persistRotation = async (
      token: OAuthTokenResult,
      usedAccessToken: string,
      usedRefreshToken: string
    ): Promise<void> => {
      try {
        // Never emulate compare-and-set with a load followed by set: a concurrent login or rotation
        // could land between those operations. Stores without the atomic operation simply do not persist.
        await connectStore.compareAndSetOAuthCredential("openai", {
          accessToken: new RedactedSecret(usedAccessToken, "openai-oauth"),
          refreshToken: new RedactedSecret(usedRefreshToken, "openai-refresh"),
          accountId: oauthAccountId
        }, (stored) => ({
          vendor: "openai",
          authMode: "oauth",
          secret: token.accessToken,
          refreshToken: token.refreshToken !== undefined && token.refreshToken.reveal().length > 0
            ? token.refreshToken
            : new RedactedSecret(usedRefreshToken, "openai-refresh"),
          ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
          ...(stored.source !== undefined ? { source: stored.source } : {}),
          meta: { ...(stored.meta ?? {}), chatgptAccountId: oauthAccountId }
        }));
      } catch {
        // Rotation remains usable in this process when the secure store is absent or unavailable.
      }
    };
    const performRefresh = async (signal: AbortSignal | undefined): Promise<boolean> => {
      const usedRefreshToken = oauthRefresh;
      const usedAccessToken = oauthToken;
      if (usedRefreshToken === undefined) return false;
      try {
        const token = await refreshTokens({
          provider: oauthProvider,
          refreshToken: usedRefreshToken,
          fetch: oauthFetch,
          now: () => Date.now(),
          ...(signal !== undefined ? { signal } : {})
        });
        const nextAccessToken = token.accessToken.reveal();
        if (
          nextAccessToken.trim().length === 0 ||
          (token.accountId !== undefined && token.accountId.trim() !== oauthAccountId)
        ) {
          return false;
        }
        const rotatedRefresh = token.refreshToken?.reveal();
        oauthToken = nextAccessToken;
        if (rotatedRefresh !== undefined && rotatedRefresh.length > 0) {
          oauthRefresh = rotatedRefresh;
        }
        await persistRotation(token, usedAccessToken, usedRefreshToken);
        return true;
      } catch (error) {
        if (isAbortFailure(error, signal)) throw abortReason(signal, error);
        return false;
      }
    };
    const refreshAfterUnauthorized = async (
      failedAccessToken: string,
      signal: AbortSignal | undefined
    ): Promise<boolean> => {
      if (oauthToken !== failedAccessToken) return true;
      let operation = refreshInFlight;
      if (operation?.controller.signal.aborted) {
        if (refreshInFlight === operation) refreshInFlight = undefined;
        operation = undefined;
      }
      if (operation === undefined) {
        const controller = new AbortController();
        let created!: NonNullable<typeof refreshInFlight>;
        const promise = performRefresh(controller.signal).finally(() => {
          if (refreshInFlight === created) refreshInFlight = undefined;
        });
        created = { promise, controller, waiters: 0 };
        refreshInFlight = created;
        operation = created;
      }
      operation.waiters += 1;
      try {
        return await awaitWithAbortSignal(operation.promise, signal);
      } finally {
        operation.waiters -= 1;
        if (
          operation.waiters === 0 &&
          refreshInFlight === operation &&
          !operation.controller.signal.aborted
        ) {
          operation.controller.abort(new DOMException("No OAuth refresh callers remain.", "AbortError"));
        }
      }
    };
    const withOAuthHeaders = (init: RequestInit | undefined, token: string): RequestInit => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${token}`);
      headers.set("chatgpt-account-id", oauthAccountId);
      return { ...(init ?? {}), headers };
    };
    const fetchWithOAuthHeaders = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (signal?.aborted) throw abortReason(signal);
      const attemptedAccessToken = oauthToken;
      let response = await transportFetch(input, withOAuthHeaders(init, attemptedAccessToken));
      if (
        response.status === 401 &&
        oauthRefresh !== undefined &&
        await refreshAfterUnauthorized(attemptedAccessToken, signal)
      ) {
        await response.body?.cancel().catch(() => undefined);
        response = await transportFetch(input, withOAuthHeaders(init, oauthToken));
      }
      return response;
    }) as typeof fetch;
    const provider = new StructuredResponsesProvider({
      id,
      model,
      baseUrl: "https://chatgpt.com/backend-api/codex",
      // The provider keeps constructor options as enumerable state. A fixed placeholder prevents
      // OAuth material from entering that state; fetchWithOAuthHeaders replaces it only at egress.
      apiKey: "omega-managed-oauth",
      // DERIVED from the model registry, from the same function `connect/backend.ts` calls, so this
      // site can no longer drift from that one. It drifted before: this construction was missing
      // `supportsTemperature: false`, so every code-worker turn that set a temperature took the 400
      // that the other site had already fixed.
      ...codexResponsesTransportFlags(model),
      defaultHeaders: {
        originator: "codex_cli_rs",
        "OpenAI-Beta": "responses=experimental"
      },
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(llmCallTimeoutMs !== undefined ? { timeoutMs: llmCallTimeoutMs } : {}), totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env, llmCallTimeoutMs),
      fetch: fetchWithOAuthHeaders
    });
    return releasePolicy.releaseGate
      ? registerVerifiedCodeWorkerReleaseProvider(provider, oauthAccountId)
      : provider;
  }
  const directOpenAi = baseUrl.includes("api.openai.com") || providerFlag === "openai" || providerFlag === "codex" || providerFlag === "openai-responses";
  const publicOpenAiResponses = (() => {
    try {
      const endpoint = new URL(baseUrl);
      return endpoint.protocol === "https:" && endpoint.hostname === "api.openai.com";
    } catch {
      return false;
    }
  })();
  const requiresResponsesApi = /^gpt-5\.(?:5|6)(?:[-.]|$)/i.test(model);
  if (hasFlag(args, "--responses-api") || providerFlag === "openai-responses" || (directOpenAi && requiresResponsesApi)) {
    return new StructuredResponsesProvider({
      id,
      model,
      baseUrl,
      supportsOriginalImageDetail:
        publicOpenAiResponses && openAiApiSupportsOriginalImageDetail(model),
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(llmCallTimeoutMs !== undefined ? { timeoutMs: llmCallTimeoutMs } : {}), totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env, llmCallTimeoutMs),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
    });
  }
  return withOutputTokenCeiling(new ChatCompletionsCompatibleProvider({
    id,
    model,
    baseUrl,
    // Prefer the refreshed token-file (re-read per request); fall back to a static apiKey.
    ...(tokenFile ? { token: () => readFileSync(tokenFile, "utf8").trim() } : (apiKey !== undefined ? { apiKey } : {})),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(llmCallTimeoutMs !== undefined ? { timeoutMs: llmCallTimeoutMs } : {}), totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env, llmCallTimeoutMs),
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
  }), maxOutputTokens);
}

/**
 * `--max-tokens` on the Chat Completions route. That provider sends `max_tokens` only when a request sets
 * `maxOutputTokens`, and without it a vendor reserves the model's own maximum (OpenRouter: 16384, refused
 * with 402 on a key with little credit). Each request gets the smaller of its own cap and the ceiling.
 */
function withOutputTokenCeiling(provider: ChatCompletionsCompatibleProvider, ceiling: number | undefined): ModelProvider {
  if (ceiling === undefined) return provider;
  const capped = (request: ModelRequest): ModelRequest => ({
    ...request,
    maxOutputTokens: Math.min(request.maxOutputTokens ?? ceiling, ceiling)
  });
  // A layer over the provider, not a copy: every other member (id, supports, billing, capabilities) stays its own.
  return Object.create(provider, {
    generate: { value: (request: ModelRequest) => provider.generate(capped(request)), enumerable: true },
    ...(typeof provider.stream === "function"
      ? { stream: { value: (request: ModelRequest) => provider.stream!(capped(request)), enumerable: true } }
      : {})
  }) as ModelProvider;
}

function sameProviderProcessEnvironment(left: NodeJS.ProcessEnv, right: NodeJS.ProcessEnv): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function isAbortFailure(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) return true;
  if (typeof error !== "object" || error === null) return false;
  try {
    return (error as { name?: unknown }).name === "AbortError";
  } catch {
    return false;
  }
}

function abortReason(signal: AbortSignal | undefined, fallback?: unknown): unknown {
  if (signal?.aborted === true && signal.reason !== undefined) return signal.reason;
  if (fallback !== undefined) return fallback;
  return new DOMException("The operation was aborted.", "AbortError");
}

function awaitWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { clientModelTotalTimeoutMs } from "./model-total-timeout.js";
import { requirePermittedModel } from "./model-policy.js";
