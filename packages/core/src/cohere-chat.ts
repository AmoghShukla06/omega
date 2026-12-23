/**
 * cohere-chat.ts — a native provider for Cohere's v2 Chat API and the `cohere:<model>` route.
 *
 * Cohere's API is not OpenAI-compatible, so this file maps Omega's request onto it directly:
 *
 *  - request : `POST <baseUrl>/v2/chat`, `Authorization: Bearer <key>`; `messages` with roles `system`,
 *              `user`, `assistant` and `tool`; an assistant turn that called tools is replayed as
 *              `tool_plan` (its text) plus `tool_calls` (arguments as a JSON string); a tool result
 *              is `{ role: "tool", tool_call_id, content }`. `tool_choice` is `REQUIRED` or `NONE`
 *              (Cohere has no `auto`: it is the default when the field is absent).
 *  - response: `message.content` blocks of type `text` and `thinking`, `message.tool_plan`,
 *              `message.tool_calls`, `finish_reason` and `usage` (`tokens` and `billed_units`).
 *  - stream  : server-sent events typed `content-delta`, `tool-plan-delta`, `tool-call-start`,
 *              `tool-call-delta`, `message-end` and the rest (see `cohere-chat-stream.ts`).
 *
 * The tool plan is the turn's visible text (what the model says before it calls a tool, as Anthropic's
 * text before a `tool_use`), so it lands in `content` and is replayed as `tool_plan`. Thinking blocks are
 * kept out of `content`; a stream yields them as `model.stream.reasoning` events.
 *
 * Wire facts from https://docs.cohere.com/reference/chat and /reference/chat-stream (2026-10-02).
 *
 * @remarks Security: the API key is kept in a non-enumerable field, so `JSON.stringify` and
 * `util.inspect` of the provider never show it.
 */
import { declareToolWireAliasRoute } from "./tool-wire-aliases.js";
import { withToolWireNotices } from "./tool-wire-aliases.js";
import { maskModelRequestForProvider as maskModelRequestSecrets, composeProviderText, providerContentText } from "./provider-secret-mask.js"; import { DEFAULT_MODEL_REQUEST_TIMEOUT_MS, projectModelRequestForProviderToolResultMedia, readServerSentEventData, withHiddenSecretFields } from "./models.js";
import { cohereResponseFormatField } from "./structured-output-native.js";
import { globalModelFetch } from "./model-http-fetch.js";
import { modelServerEndpoints, parseGenAiServerEndpoint } from "./trace-context/active-embedding-recorder.js";
import { rejectNamedToolChoice } from "./named-tool-choice.js";
import { modelCall, modelCallDeadlineOptions, type ModelCall, type ModelCallDeadlineOptions } from "./model-call-deadline.js";
import { ModelStreamInterruptedError } from "./model-stream-integrity.js"; import { isLocalModelBaseUrl } from "./model-stream-stall.js";
import { toolResultMessageToSafeText } from "./model-provider-media.js";
import { estimateSerializedInputTokensUpperBound } from "./spend-budget.js";
import { CohereChatStreamState, cohereResponse } from "./cohere-chat-stream.js";
import {
  isJsonObject,
  mergeHeaders,
  nativeFramingAllowance,
  nativeHttpError,
  nativeOutputTokenCap,
  nativeToolNames,
  nativeToolAliasRules,
  sentToolName,
  type NativeToolNames
} from "./native-provider-support.js";
import type { ContentPart, JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

/** Cohere's API root; requests go to `<baseUrl>/v2/chat`. */
export const COHERE_DEFAULT_BASE_URL = "https://api.cohere.com";
/** The variable the `cohere:` route reads the key from first. */
export const COHERE_API_KEY_ENV = "COHERE_API_KEY";
/** The variable Cohere's own SDKs read the key from; the `cohere:` route reads it second. */
export const COHERE_SDK_API_KEY_ENV = "CO_API_KEY";

/** Cohere's `thinking` setting for reasoning models. */
export interface CohereThinking {
  /** `"enabled"` lets a reasoning model think before it answers; `"disabled"` turns thinking off. */
  readonly type: "enabled" | "disabled";
  /** The most tokens thinking may use, sent as `token_budget`. When absent, Cohere's default. */
  readonly tokenBudget?: number;
}

export interface CohereChatProviderOptions {
  /** The model name sent as the request's `model`, such as `"command-a-03-2025"`. */
  readonly model: string;
  /** The provider id that agents name in `model`. When absent, `cohere:<model>`. */
  readonly id?: string;
  /** The API key, sent as `Authorization: Bearer <apiKey>`. `token` wins when both are set. */
  readonly apiKey?: string;
  /** Returns the bearer token, called before every request; it takes precedence over `apiKey`. */
  readonly token?: () => string | Promise<string>;
  /**
   * The API root; requests go to `<baseUrl>/v2/chat`. Set it for a private deployment or a proxy.
   *
   * @default "https://api.cohere.com"
   */
  readonly baseUrl?: string;
  /**
   * Sent as `thinking` on every request, for Cohere's reasoning models. When absent, the field is not
   * sent and the model uses its default. A request with `reasoningEffort: ""` is sent
   * `{ type: "disabled" }` instead, when this option is set.
   */
  readonly thinking?: CohereThinking;
  /**
   * Native structured output, sent as `response_format` on every request: `{ type: "json_object" }`,
   * optionally with a `json_schema`. It wins over `nativeStructuredOutput`. When absent, the field is not
   * sent unless `nativeStructuredOutput` is `true`.
   */
  readonly responseFormat?: JsonObject;
  /**
   * When `true`, a request that carries an output schema (an agent with `output`, or `runJson`) sends it as
   * `response_format: { type: "json_object", json_schema }`, unless `responseFormat` is set. A schema whose
   * root is not an object is not sent, and neither is the schema on a request that carries tools, since
   * Cohere does not take `response_format` with `tools`; those turns keep the prompt contract. When absent
   * or `false`, nothing is sent for the schema.
   */
  readonly nativeStructuredOutput?: boolean;
  /** Extra HTTP headers sent on every request. They override the provider's own headers of the same name. */
  readonly defaultHeaders?: Record<string, string>;
  /**
   * The idle limit of one call, in milliseconds: the call is aborted when Cohere has sent nothing for this long (no
   * response headers yet, or no new part of the answer); an answer that keeps arriving is never cut. A value of 0 or
   * less turns it off.
   *
   * @default 300000
   */
  readonly timeoutMs?: number;
  /**
   * The wall-clock limit of one call, in milliseconds, its answer included: the call is aborted once it has run
   * this long. When absent, or 0 or less, there is none.
   */
  readonly totalTimeoutMs?: number;
  /**
   * The `fetch` implementation to call Cohere with, captured when the provider is built. When absent, the global
   * `fetch` as it is then, sent through the undici global dispatcher with no 300 s limit (`globalModelFetch()`). You can pass `trackModelFetch(myFetch)`; each request is tracked once.
   */
  readonly fetch?: typeof fetch;
}

/**
 * A provider for Cohere's v2 Chat API: text and images, tool calls, streaming, usage, thinking and,
 * with `responseFormat`, Cohere's JSON mode. {@link createCohereChatProvider} and the `cohere:<model>`
 * route build one.
 */
export class CohereChatProvider implements ModelProvider {
  readonly billingSource = "caller" as const;
  /** Text and images (`image_url` blocks, for a model that accepts them). */
  readonly supports = ["text", "image"] as const;
  /** `true`: `maxOutputTokens` is sent as `max_tokens`. */
  readonly honorsMaxOutputTokens = true;
  /** `paid`: a USD spend budget needs a price for the model. */
  readonly billing = "paid" as const;
  /** Input-token estimator a hard spend budget uses before each call. */
  readonly hardBudget: { estimateInputTokens(request: ModelRequest): number };
  private readonly options: CohereChatProviderOptions;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CohereChatProviderOptions) {
    if (options.nativeStructuredOutput !== undefined && options.nativeStructuredOutput !== true && options.nativeStructuredOutput !== false) {
      throw new TypeError("CohereChatProvider: nativeStructuredOutput must be true or false.");
    }
    this.options = withHiddenSecretFields(options, ["apiKey"]);
    declareToolWireAliasRoute(this, "cohere", nativeToolAliasRules);
    modelServerEndpoints.set(this, parseGenAiServerEndpoint(this.baseUrl()));
    this.fetchImpl = keepModelFetchOnHost(options.fetch ?? globalModelFetch());
    this.hardBudget = {
      estimateInputTokens: (request: ModelRequest) =>
        estimateSerializedInputTokensUpperBound(this.body(request, true, nativeToolNames(request.tools, `cohere:${this.id}`)), nativeFramingAllowance(request))
    };
  }

  /** The `id` given in the options, or `cohere:<model>`. */
  get id(): string {
    return this.options.id ?? `cohere:${this.options.model}`;
  }

  /** Posts one non-streaming request. Throws with Cohere's status and body on a non-2xx response. */
  async generate(unmaskedRequest: ModelRequest): Promise<ModelResponse> { const request = maskModelRequestSecrets(unmaskedRequest);
    const providerRequest = projectModelRequestForProviderToolResultMedia(this, request);
    const names = nativeToolNames(providerRequest.tools, `cohere:${this.id}`, true);
    const response = await this.post(providerRequest, false, names, modelCall(this.fetchImpl, providerRequest.signal, this.options, DEFAULT_MODEL_REQUEST_TIMEOUT_MS));
    return cohereResponse((await response.json()) as JsonObject, names, this.id);
  }

  /** Posts one streaming request and yields text, plan and thinking deltas, tool calls and a final event with usage. */
  async *stream(unmaskedRequest: ModelRequest): AsyncIterable<ModelStreamEvent> { const request = maskModelRequestSecrets(unmaskedRequest);
    const providerRequest = projectModelRequestForProviderToolResultMedia(this, request);
    const names = nativeToolNames(providerRequest.tools, `cohere:${this.id}`, true);
    const call = modelCall(this.fetchImpl, providerRequest.signal, this.options, DEFAULT_MODEL_REQUEST_TIMEOUT_MS, { providerId: this.id, local: isLocalModelBaseUrl(this.baseUrl()) });
    const signal = call.signal;
    const response = await this.post(providerRequest, true, names, call);
    if (!response.body) throw new Error(`Model provider ${this.id} did not return a stream body.`);
    const state = new CohereChatStreamState(names);
    const metadata = { providerId: this.id, api: "cohere.v2.chat" };
    for await (const data of readServerSentEventData(response.body, signal)) {
      if (data === "[DONE]") break;
      const chunk = JSON.parse(data) as unknown;
      if (!isJsonObject(chunk)) throw new Error("Expected each Cohere stream event to be a JSON object.");
      yield { kind: "model.stream.raw", raw: chunk, metadata };
      yield* state.accept(chunk);
    }
    // Cohere ends every answer, failed ones included, with `message-end`; end of stream before it is a cut answer.
    if (!state.ended) throw new ModelStreamInterruptedError(this.id, "cohere.v2.chat", "message-end");
    const completed = state.response(this.id);
    for (const toolCall of completed.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall, metadata };
    yield { kind: "model.stream.completed", response: completed, metadata };
  }

  /** The own baseUrl option or the default: an inherited one never picks the host, so server.address is the host dialled. */
  private baseUrl(): string {
    return (Object.hasOwn(this.options, "baseUrl") ? this.options.baseUrl : undefined) ?? COHERE_DEFAULT_BASE_URL;
  }

  private async post(request: ModelRequest, stream: boolean, names: NativeToolNames, call: ModelCall): Promise<Response> {
    const body = this.body(request, stream, names);
    const token = this.options.token !== undefined ? await this.options.token() : this.options.apiKey;
    const headers = mergeHeaders(
      {
        "content-type": "application/json",
        ...(stream ? { accept: "text/event-stream" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      this.options.defaultHeaders
    );
    const response = await call.fetch(`${this.baseUrl().replace(/\/+$/, "")}/v2/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(call.signal !== undefined ? { signal: call.signal } : {})
    });
    if (!response.ok) throw await nativeHttpError(this.id, response);
    return response;
  }

  private body(request: ModelRequest, stream: boolean, names: NativeToolNames): JsonObject {
    request = withToolWireNotices(request, names.forward);
    rejectNamedToolChoice(request, this.id);
    const tools = request.tools ?? [];
    if (request.toolChoice === "required" && tools.length === 0) {
      throw new Error(`Model provider ${this.id} cannot honor toolChoice "required" without a declared tool.`);
    }
    const toolChoice = tools.length > 0 && request.toolChoice === "required"
      ? "REQUIRED"
      : tools.length > 0 && request.toolChoice === "none" ? "NONE" : undefined;
    const thinking = this.thinkingField(request);
    return {
      model: this.options.model,
      messages: request.messages.map((message) => cohereMessage(message, names)),
      ...(tools.length > 0
        ? {
            tools: tools.map((tool) => ({
              type: "function",
              function: { name: sentToolName(names, tool.name), description: tool.description, parameters: tool.inputSchema }
            }))
          }
        : {}),
      ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxOutputTokens !== undefined ? { max_tokens: nativeOutputTokenCap(request.maxOutputTokens, this.id) } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(this.options.responseFormat !== undefined
        ? { response_format: this.options.responseFormat }
        : cohereResponseFormatField(request, this.options.nativeStructuredOutput)),
      stream
    };
  }

  private thinkingField(request: ModelRequest): JsonObject | undefined {
    const configured = this.options.thinking;
    if (configured === undefined) return undefined;
    if (request.reasoningEffort === "") return { type: "disabled" };
    return { type: configured.type, ...(configured.tokenBudget !== undefined ? { token_budget: configured.tokenBudget } : {}) };
  }
}

/** Build a provider for one Cohere chat model. */
export function createCohereChatProvider(options: CohereChatProviderOptions): CohereChatProvider {
  return new CohereChatProvider(options);
}

/**
 * The `cohere:<model>` route of `createProviderFromModel`: the key from `apiKey`, else `COHERE_API_KEY`,
 * else `CO_API_KEY`. The provider id is `modelSpec`.
 */
export function createCohereProviderFromModelSpec(
  modelSpec: string,
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly apiKey?: string; readonly fetch?: typeof fetch; readonly nativeStructuredOutput?: boolean } & ModelCallDeadlineOptions
): CohereChatProvider {
  const apiKey = options.apiKey ?? env[COHERE_API_KEY_ENV] ?? env[COHERE_SDK_API_KEY_ENV];
  return new CohereChatProvider({
    id: modelSpec,
    model,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(options.nativeStructuredOutput !== undefined ? { nativeStructuredOutput: options.nativeStructuredOutput } : {}),
    ...modelCallDeadlineOptions(options),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
  });
}

/** One Omega message as a Cohere v2 message. */
function cohereMessage(message: Message, names: NativeToolNames): JsonObject {
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId ?? message.name ?? "tool", content: toolResultMessageToSafeText(message) };
  }
  if (message.role === "assistant" && message.toolCalls !== undefined && message.toolCalls.length > 0) {
    const plan = textOf(message);
    return {
      role: "assistant",
      ...(plan !== "" ? { tool_plan: plan } : {}),
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: sentToolName(names, call.name), arguments: JSON.stringify(call.arguments ?? {}) }
      }))
    };
  }
  const role = message.role === "developer" ? "system" : message.role;
  if (typeof message.content === "string" || role !== "user") return { role, content: textOf(message) };
  return { role, content: message.content.map(cohereContentBlock) };
}

function cohereContentBlock(part: ContentPart): JsonValue {
  if (part.type === "text") return { type: "text", text: part.text };
  refuseProviderFileReference("Cohere chat", part);
  if (part.type === "image") {
    return {
      type: "image_url",
      image_url: {
        url: part.url ?? `data:${part.mimeType ?? "image/png"};base64,${part.data ?? ""}`,
        ...(part.imageDetail === "low" || part.imageDetail === "high" || part.imageDetail === "auto" ? { detail: part.imageDetail } : {})
      }
    };
  }
  if (part.type === "event") return { type: "text", text: composeProviderText(part, [providerContentText(part)]) };
  // File, audio and video have no Cohere block; the runtime refuses them before a call, and a direct
  // caller gets a bounded placeholder, never the bytes.
  return { type: "text", text: toolResultMessageToSafeText({ role: "user", content: [part] }) };
}

/** The text of a message: its string, or its text and event parts joined by newlines. */
function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return composeProviderText(message, message.content
    .filter((part) => part.type === "text" || part.type === "event").map(providerContentText)
    .filter((piece) => piece.text !== "")
    , "\n");
}

// The dispatch-snapshot masking import is grouped with the value imports above.
// Provider masking imports are kept with the other value imports above.

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { refuseProviderFileReference } from "./provider-file-reference.js";
import { keepModelFetchOnHost } from "./model-no-send.js";
