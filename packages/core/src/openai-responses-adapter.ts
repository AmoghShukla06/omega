/**
 * openai-responses-adapter.ts — CLTH v3.5 Native OpenAI `/v1/responses` + Sticky `prompt_cache_key`
 * Adaptive Transport (`OMEGA_OPENAI_API_MODE=responses|chat|auto`).
 *
 * General autonomous-agent transport layer:
 *   - Routes OpenAI-family reasoning/coding models (`gpt-6*`, `gpt-5*`, `codex*`) natively to
 *     `<baseUrl>/responses` in `auto` mode (or unconditionally in `responses` mode) while keeping
 *     other models on `<baseUrl>/chat/completions` (or unconditionally in `chat` mode).
 *   - Pins a deterministic sticky `prompt_cache_key` (`omega-sess-<id>`) across every turn of a
 *     trajectory and keeps system/developer instructions & turn hints in-place (`keepsTurnHints`,
 *     `cacheSystemInInput`) so provider KV prefix caches hit 90–99% on turns 2..N.
 *   - Transparently falls back to `/chat/completions` on HTTP 404/405 ONLY in `auto` mode (latching
 *     for the instance lifetime); fails fast on 404/405 when `OMEGA_OPENAI_API_MODE=responses`.
 */

import { randomUUID } from "node:crypto";
import {
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  type ChatCompletionsCompatibleOptions,
  type StructuredResponsesOptions
} from "./models.js";
import type { ModelLimits } from "./model-registry/capabilities.js";
import { declareRequestServiceTier, modelRequestServiceTier } from "./model-request-reasoning.js"; import { ownField } from "./own-fields.js";
import type {
  JsonObject,
  Modality,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent
} from "./types.js";

export type OpenAIApiMode = "responses" | "chat" | "auto";

export const OPENAI_API_MODE_ENV = "OMEGA_OPENAI_API_MODE";
export const OPENAI_PROMPT_CACHE_KEY_ENV = "OMEGA_PROMPT_CACHE_KEY";

const DEFAULT_STICKY_CACHE_KEY_PREFIX = "omega-sess-";
const MAX_PROMPT_CACHE_KEY_CHARS = 64;

/** Parse `OMEGA_OPENAI_API_MODE` (`responses` | `chat` | `auto`), defaulting cleanly to `"auto"`. */
export function resolveOpenAIApiMode(
  env: Readonly<Record<string, string | undefined>> = {}
): OpenAIApiMode {
  const raw = env[OPENAI_API_MODE_ENV]?.trim().toLowerCase();
  if (raw === "responses" || raw === "response") return "responses";
  if (raw === "chat" || raw === "chat_completions" || raw === "chat-completions") return "chat";
  return "auto";
}

/**
 * Strip an optional vendor/namespace prefix (e.g. `openai/gpt-6.2-astra` -> `gpt-6.2-astra`) and
 * return true when the model is an OpenAI Responses-preferred family (`gpt-6*`, `gpt-5*`, `codex*`).
 */
export function isResponsesPreferredModel(model: string): boolean {
  const trimmed = model.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  const slashIdx = trimmed.lastIndexOf("/");
  const colonIdx = trimmed.lastIndexOf(":");
  const sepIdx = Math.max(slashIdx, colonIdx);
  const bare = sepIdx >= 0 ? trimmed.slice(sepIdx + 1) : trimmed;
  return bare.startsWith("gpt-6") || bare.startsWith("gpt-5") || bare.startsWith("codex");
}

/**
 * Normalize an OpenAI-compatible base URL so appending `/responses` or `/chat/completions` yields
 * a clean endpoint URL (handles trailing slashes or callers that already appended an endpoint path).
 */
export function normalizeOpenAIBaseUrl(baseUrl: string): string {
  let normalized = baseUrl.trim().replace(/\/+$/u, "");
  if (normalized.endsWith("/chat/completions")) {
    normalized = normalized.slice(0, -"/chat/completions".length);
  } else if (normalized.endsWith("/responses")) {
    normalized = normalized.slice(0, -"/responses".length);
  }
  return normalized.replace(/\/+$/u, "");
}

/** Derive `<baseUrl>/responses` cleanly from any OpenAI-compatible base URL. */
export function deriveResponsesEndpointUrl(baseUrl: string): string {
  return `${normalizeOpenAIBaseUrl(baseUrl)}/responses`;
}

/**
 * Derive a deterministic, provider-safe sticky `prompt_cache_key` (`omega-sess-<id>`) from a
 * session or trajectory identifier so every turn of a multi-hour run hits the same KV prefix.
 */
export function deriveStickyPromptCacheKey(sessionOrTrajectoryId: string): string {
  const trimmed = sessionOrTrajectoryId.trim();
  const sanitized = trimmed
    .replace(/[^A-Za-z0-9._:-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  const core = sanitized.length > 0 ? sanitized : "default";
  if (core.startsWith(DEFAULT_STICKY_CACHE_KEY_PREFIX)) {
    return core.slice(0, MAX_PROMPT_CACHE_KEY_CHARS);
  }
  return `${DEFAULT_STICKY_CACHE_KEY_PREFIX}${core}`.slice(0, MAX_PROMPT_CACHE_KEY_CHARS);
}

/** Extract an HTTP status code from a provider error (own properties only). */
export function extractHttpErrorStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") return undefined;
  for (const key of ["status", "statusCode", "httpStatus"]) {
    const val = ownField(error, key);
    if (typeof val === "number" && Number.isInteger(val) && val >= 100 && val <= 599) {
      return val;
    }
  }
  const cause = ownField(error, "cause");
  if (cause !== undefined && cause !== error) {
    return extractHttpErrorStatus(cause);
  }
  return undefined;
}

/** True when a Responses endpoint returned HTTP 404/405 indicating `/responses` is unsupported. */
export function isResponsesEndpointUnsupportedError(error: unknown): boolean {
  const status = extractHttpErrorStatus(error);
  return status === 404 || status === 405;
}

export interface OpenAIAdaptiveProviderOptions {
  readonly id: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly token?: () => string | Promise<string>;
  readonly defaultHeaders?: Record<string, string>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly apiMode?: OpenAIApiMode;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Deterministic sticky `prompt_cache_key` (e.g., `omega-sess-<sessionId>`). */
  readonly promptCacheKey?: string;
  /** Default output token ceiling (honored as `max_output_tokens` / `defaultMaxOutputTokens`). */
  readonly defaultMaxOutputTokens?: number;
  readonly maxOutputTokens?: number;
  /** Default reasoning effort (`low` | `medium` | `high` | `xhigh`). */
  readonly reasoningEffort?: string;
  /** Responses `store` field; defaults to `false` for stateless prefix-cached trajectories. */
  readonly store?: boolean;
  /** Keep system/developer messages inside `input` for maximal `/v1/responses` KV prefix caching. Defaults to `true`. */
  readonly cacheSystemInInput?: boolean;
  /**
   * When `true`, declares `keepsTurnHints = true` on both `/v1/responses` and `/v1/chat/completions`
   * so mid-trajectory turn hints stay append-only. Defaults to `true` on `/v1/responses` and `false`
   * on `/v1/chat/completions`; set `false` to opt out on both.
   */
  readonly keepsTurnHints?: boolean;
  /** Chat Completions compatibility options forwarded on chat transport or `auto` fallback. */
  readonly replayReasoningRecentTurns?: number;
  readonly thoughtSignatureFallback?: boolean;
  readonly supportsTemperature?: boolean;
  readonly outputTokenParameter?: "max_tokens" | "max_completion_tokens" | "max_output_tokens";
  readonly supportsToolChoice?: boolean;
  readonly supportsToolChoiceNone?: boolean;
  readonly reasoningField?: "reasoning_effort" | "reasoning" | "none";
  readonly parallelToolCalls?: boolean;
  readonly strictTools?: boolean | null;
  readonly metadata?: JsonObject;
  /** Optional route token limits forwarded to both Responses and Chat Completions transports. */
  readonly limits?: ModelLimits;
}

/**
 * Adaptive OpenAI transport implementing `ModelProvider`:
 *   - Uses native `/v1/responses` (`StructuredResponsesProvider`) with sticky `prompt_cache_key`,
 *     prefix-immutable `input`, and SSE `: keep-alive` resilience when configured or auto-selected.
 *   - Uses `/v1/chat/completions` (`ChatCompletionsCompatibleProvider`) otherwise, or as a
 *     transparent latched fallback when `apiMode === "auto"` encounters HTTP `404`/`405`.
 */
export class OpenAIResponsesAdaptiveProvider implements ModelProvider {
  readonly id: string;
  readonly requestModel: string;
  readonly apiMode: OpenAIApiMode;
  readonly stickyPromptCacheKey: string;
  readonly honorsMaxOutputTokens = true;
  readonly billing = "paid" as const;
  readonly billingSource = "caller" as const;
  readonly limits?: ModelLimits;

  private readonly normalizedBaseUrl: string;
  private readonly responsesProvider: StructuredResponsesProvider;
  private readonly chatProvider: ChatCompletionsCompatibleProvider;
  private readonly preferResponses: boolean;
  private fellBackToChat = false;

  constructor(options: OpenAIAdaptiveProviderOptions) {
    this.id = options.id;
    this.requestModel = options.model;
    this.normalizedBaseUrl = normalizeOpenAIBaseUrl(options.baseUrl);
    this.apiMode = options.apiMode ?? resolveOpenAIApiMode(options.env);
    this.preferResponses =
      this.apiMode === "responses" ||
      (this.apiMode === "auto" && isResponsesPreferredModel(options.model));
    if (options.limits !== undefined) {
      this.limits = options.limits;
    }

    const envKey = options.env?.[OPENAI_PROMPT_CACHE_KEY_ENV]?.trim();
    const explicitKey = options.promptCacheKey?.trim();
    this.stickyPromptCacheKey = deriveStickyPromptCacheKey(
      explicitKey && explicitKey.length > 0
        ? explicitKey
        : envKey && envKey.length > 0
          ? envKey
          : randomUUID()
    );

    const outputCap = options.maxOutputTokens ?? options.defaultMaxOutputTokens;
    const responsesOptions: StructuredResponsesOptions = {
      id: options.id,
      model: options.model,
      baseUrl: this.normalizedBaseUrl,
      ...(options.limits !== undefined ? { limits: options.limits } : {}),
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options.token !== undefined ? { token: options.token } : {}),
      ...(options.defaultHeaders !== undefined ? { defaultHeaders: options.defaultHeaders } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
      ...(outputCap !== undefined ? { maxOutputTokens: outputCap } : {}),
      ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.supportsTemperature !== undefined ? { supportsTemperature: options.supportsTemperature } : {}),
      ...(options.outputTokenParameter !== undefined ? { outputTokenParameter: options.outputTokenParameter } : {}),
      ...(options.supportsToolChoice !== undefined ? { supportsToolChoice: options.supportsToolChoice } : {}),
      ...(options.supportsToolChoiceNone !== undefined ? { supportsToolChoiceNone: options.supportsToolChoiceNone } : {}),
      ...(options.reasoningField !== undefined ? { reasoningField: options.reasoningField } : {}),
      ...(options.parallelToolCalls !== undefined ? { parallelToolCalls: options.parallelToolCalls } : {}),
      ...(options.strictTools !== undefined ? { strictTools: options.strictTools } : {}),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      store: options.store ?? false,
      reasoningModel: isResponsesPreferredModel(options.model),
      keepsTurnHints: options.keepsTurnHints !== false,
      cacheSystemInInput: options.cacheSystemInInput !== false,
      defaultPromptCacheKey: this.stickyPromptCacheKey
    };

    const chatOptions: ChatCompletionsCompatibleOptions = {
      id: options.id,
      model: options.model,
      baseUrl: this.normalizedBaseUrl,
      ...(options.limits !== undefined ? { limits: options.limits } : {}),
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options.token !== undefined ? { token: options.token } : {}),
      ...(options.defaultHeaders !== undefined ? { defaultHeaders: options.defaultHeaders } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
      ...(options.defaultMaxOutputTokens !== undefined ? { defaultMaxOutputTokens: options.defaultMaxOutputTokens } : {}),
      ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.replayReasoningRecentTurns !== undefined ? { replayReasoningRecentTurns: options.replayReasoningRecentTurns } : {}),
      ...(options.thoughtSignatureFallback !== undefined ? { thoughtSignatureFallback: options.thoughtSignatureFallback } : {}),
      ...(options.supportsTemperature !== undefined ? { supportsTemperature: options.supportsTemperature } : {}),
      ...(options.outputTokenParameter !== undefined ? { outputTokenParameter: options.outputTokenParameter } : {}),
      ...(options.supportsToolChoice !== undefined ? { supportsToolChoice: options.supportsToolChoice } : {}),
      ...(options.supportsToolChoiceNone !== undefined ? { supportsToolChoiceNone: options.supportsToolChoiceNone } : {}),
      ...(options.reasoningField !== undefined ? { reasoningField: options.reasoningField } : {}),
      ...(options.strictTools !== undefined ? { strictTools: options.strictTools } : {}),
      ...(options.parallelToolCalls !== undefined ? { parallelToolCalls: options.parallelToolCalls } : {}),
      ...(options.keepsTurnHints !== undefined ? { keepsTurnHints: options.keepsTurnHints } : {})
    };

    this.responsesProvider = new StructuredResponsesProvider(responsesOptions);
    this.chatProvider = new ChatCompletionsCompatibleProvider(chatOptions);
    declareRequestServiceTier(this, (request) => this.activeTransport === "responses" ? modelRequestServiceTier(this.responsesProvider, request) : undefined);

    if (options.keepsTurnHints === true || (options.keepsTurnHints !== false && this.preferResponses)) {
      Object.defineProperty(this, "keepsTurnHints", { value: true, enumerable: true, configurable: true });
    }
  }

  /** Currently active transport (`"responses"` or `"chat"`). */
  get activeTransport(): "responses" | "chat" {
    return this.preferResponses && !this.fellBackToChat ? "responses" : "chat";
  }

  /** Whether `auto` mode transparently fell back to `/chat/completions` after a 404/405. */
  get didFallbackToChat(): boolean {
    return this.fellBackToChat;
  }

  get supports(): readonly Modality[] {
    return this.activeProvider().supports;
  }

  get toolResultMedia(): readonly Modality[] {
    return this.activeProvider().toolResultMedia ?? [];
  }

  get hardBudget(): NonNullable<ModelProvider["hardBudget"]> {
    return this.activeProvider().hardBudget;
  }

  private activeProvider(): StructuredResponsesProvider | ChatCompletionsCompatibleProvider {
    return this.activeTransport === "responses" ? this.responsesProvider : this.chatProvider;
  }

  private withStickyPromptCache(request: ModelRequest): ModelRequest {
    const existingCache = Object.hasOwn(request, "promptCache") ? ownField(request, "promptCache") : undefined;
    const existingKey =
      existingCache !== null && typeof existingCache === "object" && !Array.isArray(existingCache)
        ? ownField(existingCache, "key")
        : undefined;
    if (typeof existingKey === "string" && existingKey.trim().length > 0) {
      return request;
    }
    const agent = Object.hasOwn(request, "agent") ? ownField(request, "agent") : undefined;
    if (agent !== null && typeof agent === "object" && ownField(agent, "promptCaching") === false) {
      return request;
    }
    return {
      ...request,
      promptCache: {
        ...(existingCache !== null && typeof existingCache === "object" && !Array.isArray(existingCache)
          ? (existingCache as NonNullable<ModelRequest["promptCache"]>)
          : {}),
        key: this.stickyPromptCacheKey
      }
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const tagged = this.withStickyPromptCache(request);
    if (this.activeTransport === "chat") {
      return this.chatProvider.generate(tagged);
    }
    try {
      return await this.responsesProvider.generate(tagged);
    } catch (error) {
      if (this.apiMode === "auto" && isResponsesEndpointUnsupportedError(error)) {
        this.fellBackToChat = true;
        return this.chatProvider.generate(tagged);
      }
      throw error;
    }
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const tagged = this.withStickyPromptCache(request);
    if (this.activeTransport === "chat") {
      yield* this.chatProvider.stream(tagged);
      return;
    }
    let yieldedAny = false;
    try {
      for await (const event of this.responsesProvider.stream(tagged)) {
        yieldedAny = true;
        yield event;
      }
    } catch (error) {
      if (!yieldedAny && this.apiMode === "auto" && isResponsesEndpointUnsupportedError(error)) {
        this.fellBackToChat = true;
        yield* this.chatProvider.stream(tagged);
        return;
      }
      throw error;
    }
  }
}

export function createOpenAIAdaptiveProvider(
  options: OpenAIAdaptiveProviderOptions
): OpenAIResponsesAdaptiveProvider {
  return new OpenAIResponsesAdaptiveProvider(options);
}
