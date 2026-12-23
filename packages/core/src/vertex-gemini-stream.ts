/**
 * vertex-gemini-stream.ts — NATIVE Vertex Gemini streaming provider (real token-by-token deltas).
 *
 * The sibling of the OpenAI-compatible `openapi/chat/completions` path ({@link createVertexGeminiProvider}):
 * it hits Gemini's NATIVE `:streamGenerateContent?alt=sse` endpoint, which emits incremental
 * `candidates[].content.parts[].text` chunks as tokens are produced, and reads image, file (PDF) and audio parts
 * natively. (Measured 2026-10-09, gemini-3.5-flash: both endpoints now stream, first delta at about a quarter of
 * the run; `vertex-gemini-native.live.test.ts` times both.) Same SA auth (RS256 JWT), same host selection.
 *
 * The native wire shape differs from OpenAI-compat and is mapped here:
 *   - request : `contents[]` (role user|model, `parts[]`), `systemInstruction`, `tools[].functionDeclarations`,
 *               `toolConfig.functionCallingConfig`, `generationConfig` (temperature, `thinkingConfig.thinkingLevel`).
 *   - response: SSE chunks of `GenerateContentResponse` — text parts stream; a `functionCall` part carries the
 *               tool call; `thoughtSignature` rides on the part (Gemini 3.x thinking bookmark).
 *
 * PRESERVED from the compat provider (so the multi-turn tool loop still works with no 400):
 *   - thought_signature capture/replay — captured off `part.thoughtSignature`, stored on the ToolCall as
 *     `providerMetadata.google.thought_signature` (SAME shape the compat path uses, so checkpoints are
 *     interoperable across both providers) and replayed verbatim onto the replayed `functionCall` part.
 *   - the skip-validator sentinel for calls that never had a signature (parallel siblings / synthesized calls)
 *     when `thoughtSignatureFallback` is on (default).
 */

import { declareToolWireAliasRoute, toolWireNameMaps, withToolWireNotices, type AliasRules, type ToolWireNameMaps } from "./tool-wire-aliases.js";
import { composeProviderText, providerContentText, providerMessageText } from "./provider-secret-mask.js"; import { randomBytes } from "node:crypto";
import { modelProviderHttpError } from "./model-provider-http-error.js";
import { namedToolChoiceName } from "./named-tool-choice.js";
import type { ModelTokenCount } from "./model-token-count.js";
import { maskRequestWithReasoning, readRequestReasoning } from "./model-request-reasoning.js";
import { defaultModelFetch } from "./model-http-fetch.js";
import { keepModelFetchOnHost, singlePostModelFetch } from "./model-no-send.js";
import { modelServerEndpoints, parseGenAiServerEndpoint } from "./trace-context/active-embedding-recorder.js";
import { modelCall } from "./model-call-deadline.js";
import { ownField } from "./own-fields.js";
import { ModelStreamInterruptedError, streamErrorChunk } from "./model-stream-integrity.js";
import {
  normalizeModelUsage,
  projectModelRequestForProviderToolResultMedia,
  readServerSentEventData
} from "./models.js";
import { createServiceAccountTokenSource, vertexGeminiProviderId, type ServiceAccount } from "./vertex-auth.js";
import { estimateSerializedInputTokensUpperBound } from "./spend-budget.js";
import { VertexGeminiServerToolReport, withoutCodeExecutionText } from "./vertex-gemini-server-tools.js";
import { BUILTIN_MODELS } from "./model-registry/builtin-models.js";
import type { ModelLimits } from "./model-registry/capabilities.js";
import type {
  ContentPart,
  JsonObject,
  JsonValue,
  Message,
  ModelDecline,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelToolSchema,
  ModelUsage,
  ToolCall
} from "./types.js";

/**
 * Gemini `finishReason` values that mean the RESPONSE CONTENT was withheld/blocked outright — "the
 * content that was blocked is not returned" per Google's docs. Distinct from a model VOLUNTARILY
 * declining in ordinary prose, which finishes with plain `STOP` and is not representable here
 * without reading `content` (see `ModelDecline`'s doc comment for why that is out of scope).
 */
const GEMINI_CONTENT_BLOCKED_FINISH_REASONS = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "IMAGE_SAFETY"
]);

/** Prompt blocking has its own enum; unspecified or future unknown values are not classified. */
const GEMINI_CONTENT_BLOCKED_PROMPT_REASONS = new Set([
  "SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "OTHER", "IMAGE_SAFETY", "MODEL_ARMOR"
]);

/** Google's documented sentinel — tells Gemini to skip signature validation for a call that never had one. */
const SKIP_THOUGHT_SIGNATURE_SENTINEL = "skip_thought_signature_validator";

/**
 * Gemini's built-in tools, which run on Google's side. Each field is `true` to send the tool; `false` or absent
 * sends nothing.
 */
export interface VertexGeminiServerTools {
  /** Ground answers with Google Search (`googleSearch`). Google bills grounding outside the token price. */
  readonly googleSearch?: boolean;
  /** Let the model read URLs named in the prompt (`urlContext`). */
  readonly urlContext?: boolean;
  /** Let the model write and run Python in Google's sandbox (`codeExecution`). */
  readonly codeExecution?: boolean;
}

interface VertexGeminiStreamingProviderRouteOptions {
  /** The Google Cloud project id that Vertex AI calls are billed to. */
  readonly project: string;
  /** "global" (where Gemini 3.x lives) or a region like "us-central1". */
  readonly location: string;
  /** e.g. "gemini-3.5-flash". */
  readonly model: string;
  /**
   * The Vertex AI API version in the endpoint URL.
   *
   * @default "v1"
   */
  readonly apiVersion?: string;
  /**
   * The thinking level, such as `"low"` or `"high"`, sent upper-cased as `thinkingConfig.thinkingLevel`.
   *
   * `""` turns thinking off for every request, by sending `thinkingConfig: { thinkingBudget: 0 }`, as
   * `createVertexGeminiProvider`'s `reasoningEffort: ""` does. A request's own `reasoningEffort` still
   * wins: a named level thinks at that level, and `""` turns thinking off for that request only.
   *
   * @default "high"
   */
  readonly reasoningEffort?: string;
  /**
   * Provider alias. Global defaults to `vertex:${model}`; regional ids (including aliases) end in
   * `@location` so durable spend and circuit breakers retain the physical route. A conflicting suffix is refused.
   */
  readonly id?: string;
  /**
   * The idle limit of one call, in milliseconds: the call is aborted when Vertex has sent nothing for this long (no
   * response headers yet, or no new part of the answer); an answer that keeps arriving is never cut. When absent, or
   * 0 or less, the provider sets none, and with no `fetch` only Omega's transport ends a call silent for 15 minutes.
   */
  readonly timeoutMs?: number;
  /**
   * The wall-clock limit of one call, in milliseconds, its answer included: the call is aborted once it has run
   * this long. When absent, or 0 or less, there is none.
   */
  readonly totalTimeoutMs?: number;
  /**
   * The `fetch` implementation for model calls and token exchange. When absent, model calls use Omega's transport
   * (`createModelHttpFetch()`) through the undici global dispatcher: a silent response fails after 15 minutes, not
   * Node's 300 s, and connecting has the dispatcher's limit (10 s on Node's default). The token exchange uses the
   * global `fetch`. A `globalThis.fetch` that `@omega/core/testing` installed or `markTestFetch` marked is used
   * instead when the provider is built; any other replacement (a tracing wrapper) is not. You can pass `trackModelFetch(myFetch)`; each request is tracked once.
   */
  readonly fetch?: typeof fetch;
  /**
   * Gives each replayed function call that has no captured signature Google's placeholder signature,
   * so Gemini thinking models accept the turn. Real captured signatures are always replayed unchanged.
   *
   * @default true
   */
  readonly thoughtSignatureFallback?: boolean;
  /**
   * Overrides the route's token limits. When absent, they come from the built-in catalog for `model`;
   * a model the catalog does not know declares none.
   *
   * Set it only when a deployment's route is narrower than the catalog entry: budgets and compaction
   * treat a declared limit as the truth about the route.
   */
  readonly limits?: ModelLimits;
  /**
   * Gemini's built-in tools, which run on Google's side and are added after the function declarations. A tool
   * set to `true` is sent, even on a request that has no function tools; `false` or absent sends nothing.
   *
   * Results arrive on `response.metadata`, each key only when it has content: `citations` (`{ url, title }`),
   * `webSearchQueries`, `serverToolUse` (`{ googleSearchQueries, codeExecutionCalls }`, counts), `codeExecutionCalls`
   * (`{ outcome }` per code run) and `urlContext` (`{ url, status }`, copied from `retrievedUrl` and
   * `urlRetrievalStatus`). Code and its output stay out of `content` and out of the stream's raw events.
   *
   * Opt-in: Google bills Search grounding outside the token price and all three add input that no estimate
   * sees, so a hard spend budget refuses them. A malformed value throws a `TypeError` at construction.
   */
  readonly serverTools?: VertexGeminiServerTools;
}

/**
 * Credentials, as for {@link createVertexGeminiProvider}: a `serviceAccount` key (tokens are minted from
 * it) or a `tokenSource` that returns a bearer token per request (for example a refresher you own, or a
 * test double). At least one is required; when `tokenSource` is set it is used and `serviceAccount` is
 * not needed.
 */
export type VertexGeminiStreamingProviderOptions = VertexGeminiStreamingProviderRouteOptions & (
  | {
      /** A service-account key (`client_email`, `private_key`) that access tokens are minted from and cached until they expire. */
      readonly serviceAccount: ServiceAccount;
      /** Returns a bearer token for each request. When set, it is used and `serviceAccount` is not needed. */
      readonly tokenSource?: () => Promise<string>;
    }
  | {
      /** A service-account key (`client_email`, `private_key`) that access tokens are minted from and cached until they expire. */
      readonly serviceAccount?: ServiceAccount;
      /** Returns a bearer token for each request. When set, it is used and `serviceAccount` is not needed. */
      readonly tokenSource: () => Promise<string>;
    }
);

/**
 * A native Gemini provider on Vertex that STREAMS tokens. Implements both `generate()` (`:generateContent`)
 * and `stream()` (`:streamGenerateContent?alt=sse`); the runtime prefers `stream()` whenever streaming is on.
 * A request's `responseFormat` is forwarded as native JSON-schema output configuration on both paths.
 */
export function createVertexGeminiStreamingProvider(options: VertexGeminiStreamingProviderOptions): ModelProvider {
  if (options.tokenSource === undefined && options.serviceAccount === undefined) {
    throw new Error("createVertexGeminiStreamingProvider needs a serviceAccount or a tokenSource to authenticate with Vertex.");
  }
  return new VertexGeminiStreamingProvider(options);
}

class VertexGeminiStreamingProvider implements ModelProvider {
  readonly billingSource = "caller" as const;
  readonly id: string;
  /** Text, images, files (PDF) and audio: Gemini reads each natively, as `inlineData` or `fileData`. */
  readonly supports = ["text", "image", "file", "audio"] as const;
  readonly honorsMaxOutputTokens = true;
  readonly billing = "paid" as const;
  readonly hardBudget;
  /**
   * The route's registry-resolved numeric limits, DECLARED so consumers of a bare `ModelProvider` can ask
   * this route about itself. Absent, they cannot — which is the exact shape of the failure
   * `ModelProvider.capabilities` documents from 2026-07-24, and of GATE-EE-001 one layer down: with no
   * declared `outputTokens`, `spend-budget.ts` fell back to a flat 1,024-token per-call ceiling that a
   * thinking turn on this route exhausts before it can emit anything (measured: 980 reasoning tokens,
   * `finishReason: "MAX_TOKENS"`, no text and no tool call).
   *
   * Resolved from the built-in catalog for the model this provider was constructed for, so no number is
   * invented here; a model the catalog does not know declares nothing, and every consumer keeps its own
   * conservative default. An explicit `limits` option overrides, for a deployment whose route is narrower
   * than the catalog's entry.
   */
  readonly limits?: ModelLimits;
  private readonly fetchImpl: typeof fetch;
  private readonly token: () => Promise<string>;
  private readonly baseUrl: string;
  private readonly reasoningEffort: string;
  private readonly fallback: boolean;
  private readonly serverToolEntries: readonly JsonObject[];

  constructor(private readonly options: VertexGeminiStreamingProviderOptions) {
    this.id = vertexGeminiProviderId(options.model, options.location, options.id);
    declareToolWireAliasRoute(this, "vertex-gemini", geminiToolAliasRules);
    // Omega's transport on the global dispatcher, not Node's own fetch: that one fails any call whose first chunk takes
    // 300 s, and a long think plus one long function call sends nothing for that long. Only a global fetch marked as a
    // test's stand-in wins over it; a tracing wrapper does not, as before (model-http-fetch.ts, defaultModelFetch).
    this.fetchImpl = keepModelFetchOnHost(options.fetch ?? defaultModelFetch());
    this.token = guardVertexTokenSource(
      options.tokenSource ?? createServiceAccountTokenSource(options.serviceAccount!, options.fetch !== undefined ? { fetch: options.fetch } : {}),
      options.tokenSource !== undefined ? "tokenSource" : "serviceAccount", "createVertexGeminiStreamingProvider");
    const host = options.location === "global" ? "aiplatform.googleapis.com" : `${options.location}-aiplatform.googleapis.com`;
    const apiVersion = options.apiVersion ?? "v1";
    this.baseUrl = `https://${host}/${apiVersion}/${vertexPath(options.project, options.location)}/publishers/google/models/${options.model}`;
    modelServerEndpoints.set(this, parseGenAiServerEndpoint(this.baseUrl));
    this.reasoningEffort = options.reasoningEffort ?? "high";
    this.fallback = options.thoughtSignatureFallback ?? true;
    this.serverToolEntries = readVertexGeminiServerTools(options);
    const limits = options.limits ?? builtinLimitsForModel(options.model);
    if (limits !== undefined) {
      this.limits = limits;
    }
    this.hardBudget = {
      estimateInputTokens: (request: ModelRequest) => {
        if (this.serverToolEntries.length > 0) {
          throw new Error(`Hard budgets cannot price Vertex Gemini's server tools, since no price table holds the Google Search fee and URL context and code execution add input that is unknown before the call: turn off serverTools or remove the hard spend budget.`);
        }
        return estimateSerializedInputTokensUpperBound(
          this.nativeBody(request),
          nativeGeminiFramingAllowance(request)
        );
      }
    };
  }

  async generate(unmaskedRequest: ModelRequest): Promise<ModelResponse> { const request = maskRequestWithReasoning(unmaskedRequest);
    const providerRequest = projectModelRequestForProviderToolResultMedia(this, request);
    const call = modelCall(singlePostModelFetch(this.fetchImpl, this, unmaskedRequest, singlePostGenerate), providerRequest.signal, this.options);
    const names = geminiToolNameMaps(providerRequest.tools, this.id, true);
    const body = this.nativeBody(providerRequest, names);
    const response = await call.fetch(`${this.baseUrl}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(await this.authHeader()) },
      body: JSON.stringify(body),
      ...(call.signal !== undefined ? { signal: call.signal } : {})
    });
    if (!response.ok) {
      throw await modelProviderHttpError(this.id, response);
    }
    const raw = (await response.json()) as JsonObject;
    const state = new NativeGeminiStreamState(names.reverse);
    state.acceptChunk(raw);
    return state.toResponse();
  }

  async *stream(unmaskedRequest: ModelRequest): AsyncIterable<ModelStreamEvent> { const request = maskRequestWithReasoning(unmaskedRequest);
    const providerRequest = projectModelRequestForProviderToolResultMedia(this, request);
    const call = modelCall(singlePostModelFetch(this.fetchImpl, this, unmaskedRequest, singlePostStream), providerRequest.signal, this.options, undefined, { providerId: this.id });
    const signal = call.signal;
    const names = geminiToolNameMaps(providerRequest.tools, this.id, true);
    const body = this.nativeBody(providerRequest, names);
    const response = await call.fetch(`${this.baseUrl}:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", ...(await this.authHeader()) },
      body: JSON.stringify(body),
      ...(signal !== undefined ? { signal } : {})
    });
    if (!response.ok) {
      throw await modelProviderHttpError(this.id, response);
    }
    if (!response.body) {
      throw new Error(`Model provider ${this.id} did not return a stream body.`);
    }

    const state = new NativeGeminiStreamState(names.reverse);
    for await (const data of readServerSentEventData(response.body, signal, { providerId: this.id, api: "vertex.gemini.native", expected: "a candidate finishReason" })) {
      if (data === "[DONE]") {
        break;
      }
      const chunk = JSON.parse(data) as JsonObject;
      // Gemini fails mid-stream with an `{ error: { code, message, status } }` chunk and no candidates: an error with
      // the status in `code` (a 503 or a 429 is sent again when nothing had been shown), never the text so far.
      if (isObject(chunk) && isObject(chunk.error)) {
        throw streamErrorChunk(this.id, chunk, (text) => maskSentBearerTokens(maskKnownCredentialValues(text))); // a quoted bearer shows masked (vertex-token-guard.ts)
      }
      yield { kind: "model.stream.raw", raw: withoutCodeExecutionText(chunk), metadata: { providerId: this.id, api: "vertex.gemini.native" } };
      const { deltas, reasoning } = state.acceptChunk(chunk);
      for (const thought of reasoning) {
        yield { kind: "model.stream.reasoning", content: thought, metadata: { source: "vertex.gemini.native.reasoning", providerId: this.id } };
      }
      for (const delta of deltas) {
        yield { kind: "model.stream.delta", content: delta, metadata: { source: "vertex.gemini.native.delta", providerId: this.id } };
      }
    }

    // A whole answer ends with a candidate's `finishReason` (or, for a refused prompt, `promptFeedback.blockReason`).
    if (!state.finished) {
      throw new ModelStreamInterruptedError(this.id, "vertex.gemini.native", "a candidate finishReason");
    }
    const final = state.toResponse();
    for (const toolCall of final.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall, metadata: { providerId: this.id, api: "vertex.gemini.native" } };
    }
    yield {
      kind: "model.stream.completed",
      response: final,
      metadata: { providerId: this.id, api: "vertex.gemini.native", ...(final.usage ? { usage: final.usage as unknown as JsonValue } : {}) }
    };
  }

  /**
   * Counts the input tokens `request` would send, with one `:countTokens` call (no model call, no output, no spend
   * reservation). The body is the contents, system instruction and tool declarations `generate` builds for the same
   * request; the generation and tool configuration are left out, since they do not change the count. A non-2xx answer
   * throws a `ModelProviderHttpError`, without the request.
   * Source: https://cloud.google.com/vertex-ai/generative-ai/docs/reference/rest/v1/projects.locations.publishers.models/countTokens
   */
  async countTokens(unmaskedRequest: ModelRequest): Promise<ModelTokenCount> {
    const request = maskRequestWithReasoning(unmaskedRequest);
    const providerRequest = projectModelRequestForProviderToolResultMedia(this, request);
    const call = modelCall(this.fetchImpl, providerRequest.signal, this.options);
    const full = this.nativeBody(providerRequest);
    const body: JsonObject = {};
    for (const key of ["contents", "systemInstruction", "tools"] as const) if (full[key] !== undefined) body[key] = full[key];
    const response = await call.fetch(`${this.baseUrl}:countTokens`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(await this.authHeader()) },
      body: JSON.stringify(body),
      ...(call.signal !== undefined ? { signal: call.signal } : {})
    });
    if (!response.ok) {
      throw await modelProviderHttpError(this.id, response);
    }
    const raw: unknown = await response.json().catch(() => undefined);
    const total = isObject(raw) ? raw.totalTokens : undefined;
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) {
      throw new Error(`Model provider ${this.id} token count response had no totalTokens.`);
    }
    return { inputTokens: total };
  }

  private async authHeader(): Promise<Record<string, string>> {
    return { authorization: `Bearer ${await this.token()}` };
  }

  private nativeBody(request: ModelRequest, names = geminiToolNameMaps(request.tools, this.id)): JsonObject {
    request = withToolWireNotices(request, names.forward);
    const { systemInstruction, contents } = messagesToContents(request.messages, names.forward, this.fallback);
    const generationConfig: JsonObject = {};
    if (request.temperature !== undefined) {
      generationConfig.temperature = request.temperature;
    }
    if (request.maxOutputTokens !== undefined) {
      if (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0) {
        throw new RangeError("Vertex Gemini maxOutputTokens must be a positive safe integer.");
      }
      generationConfig.maxOutputTokens = request.maxOutputTokens;
    }
    if (request.responseFormat !== undefined) {
      // The native JSON Schema field differs from the OpenAPI-subset function declaration schema.
      // Keep constraints (including additionalProperties) intact and leave validation to Vertex and
      // the caller's output validator. Do not strip them with sanitizeGeminiSchema.
      // https://cloud.google.com/vertex-ai/generative-ai/docs/reference/rest/v1/GenerationConfig
      generationConfig.responseMimeType = "application/json";
      generationConfig.responseJsonSchema = structuredClone(request.responseFormat.schema);
    }
    // `reasoningEffort: ""` is the runtime's vendor-neutral "do not think on THIS request", and it used
    // to fall through to `undefined` here — which emits no `thinkingConfig` at all and leaves Gemini
    // thinking at its DEFAULT budget, inside the same `maxOutputTokens` the answer must fit in. A caller
    // asking for no thinking therefore got a thinking request, silently. Measured (WB-EE5-001): a
    // final-response turn spent 980 of its 1,024 output tokens and returned no visible content, twice.
    // `thinkingBudget: 0` is the native spelling that actually turns it off. An absent request effort
    // takes the provider's configured one, and a provider built with `reasoningEffort: ""` means the
    // same "no thinking" (as `createVertexGeminiProvider`'s does); a named level maps to `thinkingLevel`.
    const { reasoningEffort, thinkingBudget } = readRequestReasoning(request);
    const effort = reasoningEffort ?? this.reasoningEffort;
    generationConfig.thinkingConfig = reasoningEffort !== "" && thinkingBudget !== undefined ? { thinkingBudget } :
      effort === "" ? { thinkingBudget: 0 } : usesThinkingBudget(this.options.model) ? { thinkingBudget: thinkingBudgetFor(effort) } : { thinkingLevel: effort.toUpperCase() };
    const tools = (request.tools ?? []).map((tool) => tool);
    const named = namedToolChoiceName(request, this.id);
    const functionCallingMode = named !== undefined ? "ANY" : geminiFunctionCallingMode(request.toolChoice, tools.length, this.id);
    const wireTools: JsonObject[] = [
      ...(tools.length > 0
        ? [{
            functionDeclarations: tools.map((tool) => ({
              name: names.forward.get(tool.name) ?? sanitizeGeminiName(tool.name),
              description: tool.description,
              parameters: sanitizeGeminiSchema(tool.inputSchema)
            }))
          }]
        : []),
      ...this.serverToolEntries
    ];
    return {
      contents,
      ...(systemInstruction !== undefined ? { systemInstruction } : {}),
      ...(wireTools.length > 0 ? { tools: wireTools } : {}),
      ...(functionCallingMode !== undefined
        ? {
            toolConfig: {
              functionCallingConfig: {
                mode: functionCallingMode,
                ...(named !== undefined ? { allowedFunctionNames: [names.forward.get(named) ?? sanitizeGeminiName(named)] } : {})
              }
            }
          }
        : {}),
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {})
    };
  }
}

const GEMINI_SERVER_TOOL_WIRE = [
  ["googleSearch", "googleSearch"],
  ["urlContext", "urlContext"],
  ["codeExecution", "codeExecution"]
] as const;

/** Validate `serverTools` and return its wire `Tool` entries, fixed order, only those set to `true`. */
function readVertexGeminiServerTools(options: VertexGeminiStreamingProviderOptions): readonly JsonObject[] {
  const value = ownField(options, "serverTools");
  if (value === undefined) {
    return [];
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("createVertexGeminiStreamingProvider: serverTools takes only googleSearch, urlContext and codeExecution.");
  }
  const known = new Set<string>(GEMINI_SERVER_TOOL_WIRE.map(([name]) => name));
  for (const key of Object.keys(value)) {
    if (!known.has(key)) {
      throw new TypeError("createVertexGeminiStreamingProvider: serverTools takes only googleSearch, urlContext and codeExecution.");
    }
  }
  const entries: JsonObject[] = [];
  for (const [name, wire] of GEMINI_SERVER_TOOL_WIRE) {
    const flag = ownField(value, name);
    if (flag !== undefined && typeof flag !== "boolean") {
      throw new TypeError(`createVertexGeminiStreamingProvider: serverTools.${name} must be true or false.`);
    }
    if (flag === true) {
      entries.push({ [wire]: {} });
    }
  }
  return entries;
}

// Capture the audited methods, not a later replacement on the instance or prototype.
const { generate: singlePostGenerate, stream: singlePostStream } = VertexGeminiStreamingProvider.prototype;

/**
 * Accumulates native Gemini `GenerateContentResponse` chunks: text parts stream out as deltas, `functionCall`
 * parts become tool calls (carrying their `thoughtSignature`), the latest token-bearing `usageMetadata` wins.
 * `thought: true` parts (thinking summaries) are not surfaced as visible content.
 */
class NativeGeminiStreamState {
  private content = "";
  /** Every `thought: true` text, in order; reaches the response as typed `reasoning`, never the visible answer. */
  private thoughtText = "";
  private readonly toolCalls: ToolCall[] = [];
  private usage: ModelUsage | undefined;
  private finishReason: string | undefined;
  private blockReason: string | undefined;
  private modelVersion: string | undefined;
  private responseId: string | undefined;
  /** Keeps the outcome of each code run (`codeExecutionCalls`); sources and queries are read by `acceptGrounding`. */
  private readonly serverTools = new VertexGeminiServerToolReport();
  private readonly citations = new Map<string, { url: string; title: string | null }>();
  private readonly searchQueries = new Set<string>();
  private readonly urlContext = new Map<string, { url: string; status: string | null }>();
  private codeExecutionCalls = 0;

  constructor(private readonly toolNames: ReadonlyMap<string, string>) {}

  /** True once a candidate sent its `finishReason`, or the prompt was blocked (`promptFeedback.blockReason`). */
  get finished(): boolean {
    return this.finishReason !== undefined || this.blockReason !== undefined;
  }

  /** Fold one chunk in; returns visible text deltas AND reasoning deltas (thinking summaries) produced
   *  by it, in order. Reasoning is kept separate so it never leaks into the visible answer. */
  acceptChunk(chunk: JsonObject): { readonly deltas: string[]; readonly reasoning: string[] } {
    const deltas: string[] = [];
    const reasoning: string[] = [];
    if (typeof chunk.modelVersion === "string") {
      this.modelVersion = chunk.modelVersion;
    }
    if (typeof chunk.responseId === "string") {
      this.responseId = chunk.responseId;
    }
    const usage = usageFromMetadata(chunk.usageMetadata);
    if (usage !== undefined) {
      this.usage = usage;
    }
    if (isObject(chunk.promptFeedback) && typeof chunk.promptFeedback.blockReason === "string") {
      this.blockReason = chunk.promptFeedback.blockReason;
    }
    const candidates = Array.isArray(chunk.candidates) ? chunk.candidates : [];
    for (const candidate of candidates) {
      if (!isObject(candidate)) {
        continue;
      }
      if (typeof candidate.finishReason === "string") {
        this.finishReason = candidate.finishReason;
      }
      this.acceptGrounding(candidate);
      const candidateContent = isObject(candidate.content) ? candidate.content : undefined;
      const parts = Array.isArray(candidateContent?.parts) ? candidateContent.parts : [];
      for (const part of parts) {
        if (!isObject(part)) {
          continue;
        }
        this.serverTools.acceptPart(part);
        // Code Gemini wrote and ran on Google's side: counted, not shown as answer text or reasoning.
        if (isObject(ownField(part, "executableCode"))) {
          this.codeExecutionCalls += 1;
          continue;
        }
        if (isObject(ownField(part, "codeExecutionResult"))) {
          continue;
        }
        const signature = typeof part.thoughtSignature === "string" ? part.thoughtSignature : undefined;
        if (isObject(part.functionCall)) {
          const fc = part.functionCall;
          this.toolCalls.push({
            id: typeof part.id === "string" ? part.id : `call_${randomBytes(6).toString("hex")}`,
            name: typeof fc.name === "string" ? this.toolNames.get(fc.name) ?? fc.name : "",
            arguments: isObject(fc.args) ? fc.args : {},
            ...(signature !== undefined ? { providerMetadata: { google: { thought_signature: signature } } } : {})
          });
          continue;
        }
        // A thinking-summary part (`thought: true`) is surfaced on the reasoning channel, never as
        // visible answer content.
        if (typeof part.text === "string" && part.text.length > 0 && part.thought === true) {
          reasoning.push(part.text);
          this.thoughtText += part.text;
          continue;
        }
        // A visible text part.
        if (typeof part.text === "string" && part.text.length > 0) {
          this.content += part.text;
          deltas.push(part.text);
        }
      }
    }
    return { deltas, reasoning };
  }

  private acceptGrounding(candidate: JsonObject): void {
    const grounding = ownField(candidate, "groundingMetadata");
    if (isObject(grounding)) {
      const queries = ownField(grounding, "webSearchQueries");
      for (const query of Array.isArray(queries) ? queries : []) {
        if (typeof query === "string") {
          this.searchQueries.add(query);
        }
      }
      const chunks = ownField(grounding, "groundingChunks");
      for (const chunk of Array.isArray(chunks) ? chunks : []) {
        const web = isObject(chunk) ? ownField(chunk, "web") : undefined;
        const uri = isObject(web) ? ownField(web, "uri") : undefined;
        if (isObject(web) && typeof uri === "string") {
          const title = ownField(web, "title");
          const entry = { url: uri, title: typeof title === "string" ? title : null };
          this.citations.set(JSON.stringify(entry), entry);
        }
      }
    }
    const urlContext = ownField(candidate, "urlContextMetadata");
    if (isObject(urlContext)) {
      const items = ownField(urlContext, "urlMetadata");
      for (const item of Array.isArray(items) ? items : []) {
        const url = isObject(item) ? ownField(item, "retrievedUrl") : undefined;
        if (isObject(item) && typeof url === "string") {
          const status = ownField(item, "urlRetrievalStatus");
          const entry = { url, status: typeof status === "string" ? status : null };
          this.urlContext.set(JSON.stringify(entry), entry);
        }
      }
    }
  }

  private serverToolMetadata(): JsonObject | undefined {
    const metadata: JsonObject = {
      ...this.serverTools.metadata(),
      ...(this.citations.size > 0 ? { citations: [...this.citations.values()] } : {}),
      ...(this.searchQueries.size > 0 ? { webSearchQueries: [...this.searchQueries] } : {}),
      ...(this.searchQueries.size > 0 || this.codeExecutionCalls > 0
        ? { serverToolUse: {
            ...(this.searchQueries.size > 0 ? { googleSearchQueries: this.searchQueries.size } : {}),
            ...(this.codeExecutionCalls > 0 ? { codeExecutionCalls: this.codeExecutionCalls } : {})
          } }
        : {}),
      ...(this.urlContext.size > 0 ? { urlContext: [...this.urlContext.values()] } : {})
    };
    return Object.keys(metadata).length > 0 ? metadata : undefined;
  }

  toResponse(): ModelResponse {
    const named = this.toolCalls.filter((call) => call.name.length > 0);
    const decline: ModelDecline | undefined = this.finishReason !== undefined
      && GEMINI_CONTENT_BLOCKED_FINISH_REASONS.has(this.finishReason)
      ? { kind: "content_blocked", providerReason: this.finishReason }
      : this.blockReason !== undefined && GEMINI_CONTENT_BLOCKED_PROMPT_REASONS.has(this.blockReason)
        ? { kind: "content_blocked", providerReason: this.blockReason }
        : undefined;
    const metadata = this.serverToolMetadata();
    return {
      content: this.content,
      ...(named.length > 0 ? { toolCalls: named } : {}),
      ...(this.usage !== undefined ? { usage: this.usage } : {}),
      ...(decline !== undefined ? { decline } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(this.thoughtText.length > 0 ? { reasoning: [{ text: this.thoughtText }] } : {}),
      raw: {
        provider: "vertex-gemini-native",
        api: "vertex.gemini.native",
        ...(this.responseId !== undefined ? { id: this.responseId } : {}),
        ...(this.modelVersion !== undefined ? { model: this.modelVersion } : {}),
        ...(this.blockReason !== undefined ? { promptFeedback: { blockReason: this.blockReason } } : {}),
        ...(this.finishReason !== undefined ? { finishReason: this.finishReason } : {})
      }
    };
  }
}

/**
 * Map an Omega message list into native Gemini `systemInstruction` + `contents[]`.
 *
 * Only the LEADING system/developer messages (the agent's instructions) become `systemInstruction`. One that comes
 * later, such as a runtime organ's per-turn hint appended after the history, is sent where it stands, as a text
 * part of a user turn. Lifting it into `systemInstruction` moved it to the very front of the prompt, so every
 * hint that changed rewrote the prefix and Vertex's implicit cache missed the whole request: on LAB rollouts
 * (2026-10-18) the full profile, whose organs add such hints, got 0–15% of its input from cache against 50–85%
 * for the lean profile, which adds none.
 *
 * That text never joins a user turn of function responses; it opens a user turn of its own after them, where
 * Google's ADK puts its transient user content. Newer Vertex models (gemini-3.6 to 3.8-flash and Gemini 4,
 * reported 2026-10) refuse a turn with text after its function responses: 400 "Requests ending with a model
 * turn are not supported". Hints follow tool results on most turns, the budget warning and the finalization
 * instruction among them.
 */
function messagesToContents(
  messages: readonly Message[],
  forward: ReadonlyMap<string, string>,
  fallback: boolean
): { systemInstruction: JsonObject | undefined; contents: JsonValue[] } {
  const system: ReturnType<typeof providerMessageText>[] = [];
  const contents: JsonObject[] = [];
  // Only adjacent source user TEXT messages coalesce. Tool responses and late
  // system/developer notes retain their existing, separate boundary semantics.
  let textUserParts: JsonValue[] | undefined;
  for (const message of messages) {
    if (message.role !== "user") textUserParts = undefined;
    if (message.role === "system" || message.role === "developer") {
      if (contents.length === 0) {
        system.push(providerMessageText(message));
        continue;
      }
      const note = { text: messageToText(message) };
      const last = contents[contents.length - 1]!;
      // Into the open user turn (a prompt, or earlier notes), else a new one: never among function responses.
      const holdsFunctionResponses = Array.isArray(last.parts) && last.parts.some((p) => isObject(p) && "functionResponse" in p);
      if (last.role === "user" && Array.isArray(last.parts) && !holdsFunctionResponses) (last.parts as JsonValue[]).push(note);
      else contents.push({ role: "user", parts: [note] });
      continue;
    }
    if (message.role === "tool") {
      // Parallel tool results become multiple functionResponse parts in ONE user content (native alternation).
      const responsePart = {
        functionResponse: {
          name: forward.get(message.name ?? "") ?? sanitizeGeminiName(message.name ?? "tool"),
          response: { result: messageToText(message) }
        }
      };
      const last = contents[contents.length - 1];
      if (last !== undefined && last.role === "user" && Array.isArray(last.parts) && last.parts.every((p) => isObject(p) && "functionResponse" in p)) {
        (last.parts as JsonValue[]).push(responsePart);
      } else {
        contents.push({ role: "user", parts: [responsePart] });
      }
      continue;
    }
    if (message.role === "assistant") {
      const parts: JsonValue[] = [];
      const text = messageToText(message);
      if (text.length > 0) {
        parts.push({ text });
      }
      for (const call of message.toolCalls ?? []) {
        const signature = thoughtSignatureFrom(call.providerMetadata);
        const part: JsonObject = { functionCall: { name: forward.get(call.name) ?? sanitizeGeminiName(call.name), args: call.arguments ?? {} } };
        if (signature !== undefined) {
          part.thoughtSignature = signature;
        } else if (fallback) {
          part.thoughtSignature = SKIP_THOUGHT_SIGNATURE_SENTINEL;
        }
        parts.push(part);
      }
      contents.push({ role: "model", parts: parts.length > 0 ? parts : [{ text: "" }] });
      continue;
    }
    // FP2 hint(s) and the caller become ordered text parts in one user content.
    // Never cross a functionResponse-only content or a non-text user message;
    // do not invent a model turn to force alternation at those boundaries.
    const parts = partsFromContent(message.content);
    const textOnly = typeof message.content === "string"
      || (message.content.length > 0 && message.content.every((part) => part.type === "text"));
    if (textOnly && textUserParts !== undefined) {
      textUserParts.push(...parts);
    } else {
      contents.push({ role: "user", parts });
      textUserParts = textOnly ? parts : undefined;
    }
  }
  return {
    systemInstruction: system.length > 0 ? { parts: [{ text: composeProviderText(messages, system, "\n\n") }] } : undefined,
    contents
  };
}

/** Extract a captured thought signature from a ToolCall's providerMetadata (compat `google.thought_signature`). */
function thoughtSignatureFrom(metadata: JsonValue | undefined): string | undefined {
  if (!isObject(metadata)) {
    return undefined;
  }
  const google = isObject(metadata.google) ? metadata.google : undefined;
  if (google !== undefined && typeof google.thought_signature === "string") {
    return google.thought_signature;
  }
  // Tolerate a bare native shape too, so a signature captured either way round-trips.
  if (typeof metadata.thoughtSignature === "string") {
    return metadata.thoughtSignature;
  }
  return undefined;
}

/** Map Omega content (string or parts) into native Gemini parts (text / inlineData / fileData). */
function partsFromContent(content: string | ContentPart[]): JsonValue[] {
  if (typeof content === "string") {
    return [{ text: content }];
  }
  return content.map((part) => {
    if (part.type === "text") {
      return { text: part.text };
    }
    refuseProviderFileReference("Vertex Gemini", part);
    if (part.type === "image" || part.type === "file" || part.type === "audio") {
      if (part.url !== undefined && part.data === undefined) {
        return { fileData: { fileUri: part.url, ...(part.mimeType !== undefined ? { mimeType: part.mimeType } : {}) } };
      }
      const fallback = part.type === "image" ? "image/png" : part.type === "audio" ? "audio/wav" : "application/octet-stream";
      return { inlineData: { mimeType: part.mimeType ?? fallback, data: part.data ?? "" } };
    }
    return { text: contentPartToText(part) };
  });
}

function messageToText(message: Message): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  return composeProviderText(message, [providerMessageText(message)]);
}

function contentPartToText(part: ContentPart): string {
  if (part.type === "text") {
    return part.text;
  }
  if (part.type === "event") {
    return composeProviderText(part, [providerContentText(part)]);
  }
  return composeProviderText(part, [providerContentText(part)]);
}

/**
 * Native Gemini `usageMetadata` → Omega {@link ModelUsage} (only counts non-empty usage).
 *
 * `thoughtsTokenCount` is a REAL, BILLED third component: Gemini counts thinking tokens inside
 * `totalTokenCount` but NOT inside `candidatesTokenCount`. Dropping it made the components
 * under-sum the total, which downstream accounting correctly reads as a broken usage report.
 * It is carried as {@link ModelUsage.reasoningTokens} so the report reconciles honestly and
 * thinking tokens still reach spend and budget as generated output.
 */
function usageFromMetadata(value: unknown): ModelUsage | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  // The prompt Gemini built from server tool results (search, URL context) is billed as input but counted apart from
  // promptTokenCount; totalTokenCount holds it, so leaving it out made the components under-sum the total.
  const prompt = numberField(value.promptTokenCount);
  const toolUse = numberField(ownField(value, "toolUsePromptTokenCount"));
  const input = prompt === undefined && toolUse === undefined ? undefined : (prompt ?? 0) + (toolUse ?? 0);
  const output = numberField(value.candidatesTokenCount);
  const reasoning = numberField(value.thoughtsTokenCount);
  const total = numberField(value.totalTokenCount);
  // The part of the prompt Vertex served from its cache (implicit or explicit). It is a SUBSET of promptTokenCount, so
  // it is a breakdown of inputTokens billed at the cache rate, capped at the prompt count. Dropping it
  // priced cached input at the full input rate: on LAB rollouts (2026-10-18) 70-85% of the lean profile's input was cached.
  const cached = numberField(value.cachedContentTokenCount);
  const usage: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; totalTokens?: number; cacheReadInputTokens?: number } = {};
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  if (reasoning !== undefined) usage.reasoningTokens = reasoning;
  if (total !== undefined) usage.totalTokens = total;
  if (cached !== undefined && Math.min(cached, input ?? 0) > 0) usage.cacheReadInputTokens = Math.min(cached, input ?? 0);
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nativeGeminiFramingAllowance(request: ModelRequest): number {
  let parts = 0;
  let calls = 0;
  for (const message of request.messages) {
    parts += typeof message.content === "string" ? 1 : message.content.length;
    calls += message.toolCalls?.length ?? 0;
  }
  return 256 + request.messages.length * 32 + parts * 24 + calls * 48 + (request.tools?.length ?? 0) * 64;
}

function geminiFunctionCallingMode(
  toolChoice: ModelRequest["toolChoice"],
  toolCount: number,
  providerId: string
): "AUTO" | "NONE" | "ANY" | undefined {
  switch (toolChoice) {
    case undefined:
      return undefined;
    case "auto":
      return toolCount > 0 ? "AUTO" : undefined;
    case "none":
      return toolCount > 0 ? "NONE" : undefined;
    case "required":
      if (toolCount === 0) {
        throw new Error(
          `Model provider ${providerId} cannot honor toolChoice "required" without at least one declared tool.`
        );
      }
      return "ANY";
    default:
      throw new Error(`Model provider ${providerId} does not support toolChoice ${JSON.stringify(toolChoice)}.`);
  }
}

const geminiToolAliasRules: AliasRules = {
  sanitize: sanitizeGeminiName,
  suffix: (base, index) => {
    const suffix = `_${index}`;
    return base.slice(0, 64 - suffix.length) + suffix;
  }
};

/** Build collision-safe forward (original→gemini-legal) / reverse maps for tool names. */
function geminiToolNameMaps(tools: readonly ModelToolSchema[] | undefined, providerId: string, commit = false): ToolWireNameMaps {
  return toolWireNameMaps(`vertex-gemini:${providerId}`, tools, geminiToolAliasRules, commit);
}

/**
 * The built-in catalog's limits for one model id, or `undefined` when the catalog does not know it.
 *
 * Reading the catalog rather than hardcoding a number here keeps ONE place that states what a route can
 * produce: the entry a human reviews and dates. An unknown model resolves to `undefined`, never to a guess.
 */
function builtinLimitsForModel(model: string): ModelLimits | undefined {
  return BUILTIN_MODELS.find((descriptor) => descriptor.id === model)?.limits;
}

/** Gemini function names must match ^[a-zA-Z0-9_.-]{1,64}$ and start with a letter/underscore. */
function sanitizeGeminiName(name: string): string {
  let cleaned = name.replace(/[^a-zA-Z0-9_.-]/g, "_");
  if (cleaned.length === 0) {
    cleaned = "tool";
  }
  if (!/^[a-zA-Z_]/.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return cleaned.slice(0, 64);
}

/**
 * Gemini's function-declaration schema is OpenAPI-subset and rejects some JSON-Schema keywords
 * (`$schema`, `additionalProperties`, `$ref`, `const`, etc.). Strip the ones Vertex 400s on,
 * recursively. String constants have an exact representation in Gemini's supported subset, so
 * retain that model guidance as a singleton enum; boolean/numeric constants remain enforced by the
 * runtime's local schema validator and the tool implementation.
 */
function sanitizeGeminiSchema(schema: JsonObject): JsonObject {
  return stripSchemaKeywords(schema) as JsonObject;
}

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "$ref",
  "additionalProperties",
  "definitions",
  "$defs",
  "patternProperties",
  "const"
]);

function stripSchemaKeywords(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item) => stripSchemaKeywords(item));
  }
  if (isObject(value)) {
    const out: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      // `properties` is a name-keyed map, not itself a schema node. Preserve member names even
      // when one happens to equal an unsupported schema keyword (for example an argument literally
      // named `const`), then sanitize each member's schema independently.
      if (key === "properties" && isObject(item)) {
        out[key] = stripNamedSchemaMap(item);
        continue;
      }
      if (UNSUPPORTED_SCHEMA_KEYS.has(key)) {
        continue;
      }
      out[key] = stripSchemaKeywords(item);
    }
    if (typeof value.const === "string") {
      out.enum = [value.const];
    }
    return out;
  }
  return value;
}

function stripNamedSchemaMap(value: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [name, schema] of Object.entries(value)) {
    out[name] = stripSchemaKeywords(schema);
  }
  return out;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Gemini 2.x models take `thinkingBudget` and reject `thinkingLevel` (HTTP 400); Gemini 3 takes the level. */
function usesThinkingBudget(model: string): boolean {
  return /^gemini-2\./.test(model);
}

/** The Gemini 2.x budget for a named level: dynamic for high, a fixed budget for the lower ones. */
function thinkingBudgetFor(effort: string): number {
  switch (effort.toLowerCase()) {
    case "low":
    case "minimal":
      return 1024;
    case "medium":
      return 8192;
    default:
      return -1;
  }
}

// The dispatch-snapshot masking import is grouped with the value imports above.
// Provider masking imports are kept with the other value imports above.

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { refuseProviderFileReference } from "./provider-file-reference.js";

// Imported last so the cited lines above keep their numbers.
import { guardVertexTokenSource, maskSentBearerTokens } from "./vertex-token-guard.js";
import { maskKnownCredentialValues } from "./provider-secret-mask.js";
import { vertexPath } from "./path-segment.js";
