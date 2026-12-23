/**
 * sap-ai-core-chat.ts — a provider for the SAP AI Core orchestration service (v2) and the
 * `sap-ai-core:<model>` route.
 *
 * Inside its envelope, the orchestration service speaks Chat Completions: the messages, tools, tool
 * calls, choices, stream chunks and usage have OpenAI's shapes. So this provider wraps
 * {@link ChatCompletionsCompatibleProvider}, as the watsonx.ai provider does, and its transport moves the
 * Chat Completions body into the envelope and takes the answer back out of it:
 *
 *  - request : `POST <AI_API_URL>/v2/inference/deployments/<id>/v2/completion` with the
 *              `AI-Resource-Group` header and `{ config: { modules: { prompt_templating: { prompt?,
 *              model: { name, version?, params } } }, stream? }, messages_history?, placeholder_values? }`.
 *              `temperature`, `max_completion_tokens`, `tool_choice`, `reasoning_effort` and
 *              `stream_options` go in `model.params`; a stream is `config.stream.enabled`.
 *  - templating: messages in `prompt.template` are rendered as templates, so a `{{?name}}` in them is a
 *              placeholder. Without tools or a response format there is no `prompt`, and every message
 *              goes in `messages_history`, which is not rendered. Tools and a response format live only
 *              in `prompt`, whose template needs one message: the conversation's last message goes
 *              there, its text moved into `placeholder_values` (`{{?omega_text_0}}`, ...), so the text
 *              reaches the model as it was written.
 *  - response: `{ request_id, intermediate_results, final_result }`; `final_result` is a chat
 *              completion. A stream is server-sent events with the same envelope per chunk, chunks
 *              with only `intermediate_results`, a final `[DONE]`, and `{ error }` for a failure.
 *
 * Wire facts from the Orchestration v2 OpenAPI spec (0.110.12) and the request builder of
 * `@sap-ai-sdk/orchestration` 2.16.0, read 2026-10-03.
 *
 * @remarks Security: the service key is kept in a non-enumerable field and in the token source's
 * closure, so `JSON.stringify` and `util.inspect` of the provider never show its secret.
 */
import { maskModelRequestForProvider as maskModelRequestSecrets } from "./provider-secret-mask.js"; import { ChatCompletionsCompatibleProvider, readServerSentEventData, withHiddenSecretFields } from "./models.js";
import { globalModelFetch } from "./model-http-fetch.js";
import { modelServerEndpoints } from "./trace-context/active-embedding-recorder.js";
import { capDefaultModelOutputAllowance } from "./default-output-allowance.js";
import { modelCallDeadlineOptions, type ModelCallDeadlineOptions } from "./model-call-deadline.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { streamErrorStatus } from "./model-stream-integrity.js";
import {
  createSapAiCoreTokenSource,
  createSapOrchestrationDeploymentLookup,
  parseSapAiCoreServiceKey,
  type SapAiCoreServiceKey
} from "./sap-ai-core-auth.js";
import { isJsonObject, type CachedAccessToken } from "./native-provider-support.js";
import type { JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

export type { SapAiCoreServiceKey } from "./sap-ai-core-auth.js";

/** The variable the `sap-ai-core:` route reads the service key's JSON from. */
export const SAP_AI_CORE_SERVICE_KEY_ENV = "AICORE_SERVICE_KEY";
/** The variable the `sap-ai-core:` route reads the resource group from. */
export const SAP_AI_CORE_RESOURCE_GROUP_ENV = "AICORE_RESOURCE_GROUP";
/** The resource group used when none is given. */
export const SAP_AI_CORE_DEFAULT_RESOURCE_GROUP = "default";

export interface SapAiCoreChatProviderOptions {
  /**
   * The model name as the orchestration service knows it, such as `"anthropic--claude-4.5-sonnet"` or
   * `"amazon--nova-pro"`, sent as `model.name`.
   */
  readonly model: string;
  /** The provider id that agents name in `model`. When absent, `sap-ai-core:<model>`. */
  readonly id?: string;
  /**
   * The service key of an SAP AI Core instance: its JSON text, as `AICORE_SERVICE_KEY` holds it, or the
   * parsed object. Its client id and secret are exchanged for an OAuth token at `<url>/oauth/token`, and
   * its `serviceurls.AI_API_URL` is the API root. Set this, or `token` with `apiUrl`.
   */
  readonly serviceKey?: string | SapAiCoreServiceKey;
  /**
   * Returns the bearer token, called before every request, in place of the client-credentials exchange
   * (for example for a service key with certificate credentials). It takes precedence over
   * `serviceKey`, which is then not read, and it needs `apiUrl`.
   */
  readonly token?: () => string | Promise<string>;
  /** The AI API root, such as `"https://api.ai.prod.eu-central-1.aws.ml.hana.ondemand.com"`. When absent, the service key's `serviceurls.AI_API_URL`. */
  readonly apiUrl?: string;
  /**
   * The resource group, sent as the `AI-Resource-Group` header.
   *
   * @default "default"
   */
  readonly resourceGroup?: string;
  /** The orchestration deployment to call. When absent, the first RUNNING deployment of the `orchestration` scenario in the resource group, looked up once. */
  readonly deploymentId?: string;
  /** The model version, sent as `model.version`. When absent, the service's default (`"latest"`). */
  readonly modelVersion?: string;
  /**
   * Other model parameters, sent in `model.params` (for example `{ top_p: 0.9 }`). The request's
   * temperature, output cap, tool choice and reasoning effort take precedence.
   */
  readonly modelParams?: JsonObject;
  /**
   * Structured output, sent as `prompt.response_format` on every request: `{ type: "json_object" }` or
   * `{ type: "json_schema", json_schema: { ... } }`. When absent, the field is not sent.
   */
  readonly responseFormat?: JsonObject;
  /** Extra HTTP headers sent on every request. They override the provider's own headers of the same name. */
  readonly defaultHeaders?: Record<string, string>;
  /**
   * The idle limit of one call, in milliseconds: the call is aborted when the service has sent nothing for this long
   * (no response headers yet, or no new part of the answer); an answer that keeps arriving is never cut. A value of 0
   * or less turns it off. The token exchange and the
   * deployment lookup are separate requests, each aborted after this long in all (0 or less: never).
   *
   * @default 300000
   */
  readonly timeoutMs?: number;
  /**
   * The wall-clock limit of one model call, in milliseconds, its answer included: the call is aborted once it has
   * run this long. When absent, or 0 or less, there is none.
   */
  readonly totalTimeoutMs?: number;
  /**
   * The `fetch` implementation for the token exchange, the lookup and the model calls. When absent, the global
   * `fetch` as it is at build time, sent through the undici global dispatcher with no 300 s limit (`globalModelFetch()`).
   */
  readonly fetch?: typeof fetch;
}

/** How the envelope is built: the model and what this provider adds to every request. */
interface EnvelopeSettings {
  readonly model: string;
  readonly modelVersion: string | undefined;
  readonly modelParams: JsonObject | undefined;
  readonly responseFormat: JsonObject | undefined;
}

/**
 * A provider for one model through the SAP AI Core orchestration service: text and images, tool calls,
 * streaming and usage. {@link createSapAiCoreChatProvider} and the `sap-ai-core:<model>` route build one.
 */
export class SapAiCoreChatProvider implements ModelProvider {
  readonly billingSource = "caller" as const;
  /** Text and images, as the Chat Completions shapes carry them. */
  readonly supports: ChatCompletionsCompatibleProvider["supports"];
  /** `true`: an output cap is sent as `max_completion_tokens`. */
  readonly honorsMaxOutputTokens = true;
  /** `paid`: a USD spend budget needs a price for the model. */
  readonly billing = "paid" as const;
  /** Input-token estimator a hard spend budget uses before each call; it counts the envelope the transport adds. */
  readonly hardBudget: { estimateInputTokens(request: ModelRequest): number };
  private readonly inner: ChatCompletionsCompatibleProvider;
  private readonly options: SapAiCoreChatProviderOptions;
  private readonly configuredOutputCap: number | undefined;

  constructor(options: SapAiCoreChatProviderOptions) {
    this.options = withHiddenSecretFields(options, ["serviceKey"]);
    const id = options.id ?? `sap-ai-core:${options.model}`;
    if (options.serviceKey === undefined && options.token === undefined) {
      throw new Error(`${id} needs an SAP AI Core service key (serviceKey) or a token function (token).`);
    }
    // A token function replaces the service key entirely, so it needs the API root from `apiUrl`.
    const serviceKey = options.token === undefined ? parseSapAiCoreServiceKey(options.serviceKey!, id) : undefined;
    const rawApiUrl = options.apiUrl ?? serviceKey?.serviceurls.AI_API_URL;
    if (rawApiUrl === undefined) throw new Error(`${id} needs the AI API URL (apiUrl) when it is given a token function.`);
    const apiUrl = rawApiUrl.replace(/\/+$/, "");
    const fetchImpl = options.fetch ?? globalModelFetch();
    const oauth = serviceKey !== undefined
      ? createSapAiCoreTokenSource({ serviceKey, providerId: id, fetch: fetchImpl, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) })
      : undefined;
    const bearer = options.token ?? (() => oauth!.get());
    const resourceGroup = options.resourceGroup ?? SAP_AI_CORE_DEFAULT_RESOURCE_GROUP;
    const deploymentId = options.deploymentId;
    const deployment = deploymentId !== undefined
      ? async () => deploymentId
      : createSapOrchestrationDeploymentLookup({
          apiUrl,
          resourceGroup,
          bearer,
          ...(oauth !== undefined ? { oauth } : {}),
          providerId: id,
          fetch: fetchImpl,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
        });
    const settings: EnvelopeSettings = {
      model: options.model,
      modelVersion: options.modelVersion,
      modelParams: options.modelParams,
      responseFormat: options.responseFormat
    };
    const configuredCaps = [settings.modelParams?.max_completion_tokens, settings.modelParams?.max_tokens]
      .filter((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0);
    this.configuredOutputCap = configuredCaps.length > 0 ? Math.min(...configuredCaps) : undefined;
    this.inner = new ChatCompletionsCompatibleProvider({
      id,
      model: options.model,
      baseUrl: apiUrl,
      token: bearer,
      fetch: markKeepsToHost(sapTransport({ base: keepModelFetchOnHost(fetchImpl), apiUrl, deployment, oauth, settings, providerId: id })),
      defaultHeaders: { "ai-resource-group": resourceGroup, ...(options.defaultHeaders ?? {}) },
      ...modelCallDeadlineOptions(options)
    });
    modelServerEndpoints.set(this, modelServerEndpoints.get(this.inner));
    this.supports = this.inner.supports;
    // The inner estimate serializes the Chat Completions body; the envelope adds its keys, the model
    // version and params, the response format, and a placeholder name per text part it moves.
    const envelope = 256 + utf8Length(JSON.stringify([options.modelVersion ?? "", options.modelParams ?? {}, options.responseFormat ?? {}]));
    this.hardBudget = {
      estimateInputTokens: (request: ModelRequest) =>
        this.inner.hardBudget.estimateInputTokens(request) + envelope + 64 * textPartCount(request.messages.at(-1))
    };
  }

  /** The `id` given in the options, or `sap-ai-core:<model>`. */
  get id(): string {
    return this.inner.id;
  }

  /** Posts one non-streaming request. Throws with the service's status and body on a non-2xx response. */
  generate(unmaskedRequest: ModelRequest): Promise<ModelResponse> {
    const request = maskModelRequestSecrets(capDefaultModelOutputAllowance(unmaskedRequest, this.configuredOutputCap));
    return this.inner.generate(request);
  }

  /** Posts one streaming request and yields text deltas, tool calls and a final event with usage. */
  stream(unmaskedRequest: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const request = maskModelRequestSecrets(capDefaultModelOutputAllowance(unmaskedRequest, this.configuredOutputCap));
    return this.inner.stream(request);
  }
}

/** Build a provider for one model through the SAP AI Core orchestration service. */
export function createSapAiCoreChatProvider(options: SapAiCoreChatProviderOptions): SapAiCoreChatProvider {
  return new SapAiCoreChatProvider(options);
}

/**
 * The `sap-ai-core:<model>` route of `createProviderFromModel`: the service key's JSON from `apiKey` or
 * `AICORE_SERVICE_KEY`, the resource group from `AICORE_RESOURCE_GROUP` (`default` when unset). A
 * missing key throws when the provider is built.
 */
export function createSapAiCoreProviderFromModelSpec(
  modelSpec: string,
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly apiKey?: string; readonly fetch?: typeof fetch } & ModelCallDeadlineOptions
): SapAiCoreChatProvider {
  const serviceKey = options.apiKey ?? env[SAP_AI_CORE_SERVICE_KEY_ENV];
  if (serviceKey === undefined || serviceKey.trim() === "") {
    throw new Error(
      `${modelSpec} needs an SAP AI Core service key: set ${SAP_AI_CORE_SERVICE_KEY_ENV} to the key's JSON, or build the provider with createSapAiCoreChatProvider.`
    );
  }
  const resourceGroup = env[SAP_AI_CORE_RESOURCE_GROUP_ENV];
  return new SapAiCoreChatProvider({
    id: modelSpec,
    model,
    serviceKey,
    ...(resourceGroup !== undefined && resourceGroup.trim() !== "" ? { resourceGroup } : {}),
    ...modelCallDeadlineOptions(options),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
  });
}

/**
 * The transport the wrapped provider posts through: the deployment's completion URL, the envelope, one
 * retry with a fresh OAuth token after a 401, and the answer taken out of `final_result`.
 */
function sapTransport(transport: {
  readonly base: typeof fetch;
  readonly apiUrl: string;
  readonly deployment: (signal?: AbortSignal) => Promise<string>;
  readonly oauth: CachedAccessToken | undefined;
  readonly settings: EnvelopeSettings;
  readonly providerId: string;
}): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const chat = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
    const streaming = chat.stream === true;
    const signal = init?.signal ?? undefined;
    const deploymentId = await transport.deployment(signal);
    const url = `${transport.apiUrl}/v2/inference/deployments/${pathSegment(deploymentId, "SAP AI Core deployment id")}/v2/completion`;
    const body = JSON.stringify(sapCompletionBody(chat, transport.settings));
    const headers = new Headers(init?.headers);
    // The lookup may have replaced the token the wrapped provider read before it: send the current one.
    if (transport.oauth !== undefined) headers.set("authorization", `Bearer ${await transport.oauth.get(signal)}`);
    const send = () => transport.base(url, { ...init, headers, body });
    let response = await send();
    if (response.status === 401 && transport.oauth !== undefined) {
      await response.body?.cancel().catch(() => undefined);
      transport.oauth.invalidate();
      headers.set("authorization", `Bearer ${await transport.oauth.get(signal)}`);
      response = await send();
    }
    if (!response.ok) return response;
    return streaming ? unwrapStream(response, transport.providerId, signal) : unwrapCompletion(response, transport.providerId);
  }) as typeof fetch;
}

/** A Chat Completions body as the orchestration service's completion request. */
function sapCompletionBody(chat: Record<string, unknown>, settings: EnvelopeSettings): JsonObject {
  const params: JsonObject = {
    ...(settings.modelParams ?? {}),
    ...(chat.temperature !== undefined ? { temperature: chat.temperature as JsonValue } : {}),
    ...(chat.max_tokens !== undefined ? { max_completion_tokens: chat.max_tokens as JsonValue } : {}),
    ...(chat.tool_choice !== undefined ? { tool_choice: chat.tool_choice as JsonValue } : {}),
    ...(chat.parallel_tool_calls !== undefined ? { parallel_tool_calls: chat.parallel_tool_calls as JsonValue } : {}),
    ...(chat.reasoning_effort !== undefined ? { reasoning_effort: chat.reasoning_effort as JsonValue } : {}),
    ...(chat.stream === true && chat.stream_options !== undefined ? { stream_options: chat.stream_options as JsonValue } : {})
  };
  const messages = (Array.isArray(chat.messages) ? chat.messages : []).filter(isJsonObject).map(sapMessage);
  const tools = Array.isArray(chat.tools) && chat.tools.length > 0 ? (chat.tools as JsonValue[]) : undefined;
  const templated = (tools !== undefined || settings.responseFormat !== undefined) && messages.length > 0;
  const placeholders: Record<string, string> = {};
  const history = templated ? messages.slice(0, -1) : messages;
  const prompt: JsonObject | undefined = templated
    ? {
        template: [templateMessage(messages.at(-1)!, placeholders)],
        ...(tools !== undefined ? { tools } : {}),
        ...(settings.responseFormat !== undefined ? { response_format: settings.responseFormat } : {})
      }
    : undefined;
  const model: JsonObject = {
    name: settings.model,
    ...(settings.modelVersion !== undefined ? { version: settings.modelVersion } : {}),
    ...(Object.keys(params).length > 0 ? { params } : {})
  };
  return {
    config: {
      modules: { prompt_templating: { ...(prompt !== undefined ? { prompt } : {}), model } },
      ...(chat.stream === true ? { stream: { enabled: true } } : {})
    },
    ...(Object.keys(placeholders).length > 0 ? { placeholder_values: placeholders } : {}),
    ...(history.length > 0 ? { messages_history: history } : {})
  };
}

/** An assistant turn that only called tools carries no `content`: the service takes no text as an omitted field. */
function sapMessage(message: JsonObject): JsonObject {
  if (message.role !== "assistant" || message.content !== "" || !Array.isArray(message.tool_calls)) return message;
  const { content: _content, ...rest } = message;
  return rest;
}

/** The message with each text replaced by a placeholder whose value, in `placeholders`, is that text. */
function templateMessage(message: JsonObject, placeholders: Record<string, string>): JsonObject {
  const put = (text: string): string => {
    const name = `omega_text_${Object.keys(placeholders).length}`;
    placeholders[name] = text;
    return `{{?${name}}}`;
  };
  const content = message.content;
  if (typeof content === "string") return content === "" ? message : { ...message, content: put(content) };
  if (!Array.isArray(content)) return message;
  return {
    ...message,
    content: content.map((part) => isJsonObject(part) && part.type === "text" && typeof part.text === "string" && part.text !== ""
      ? { ...part, text: put(part.text) }
      : part)
  };
}

/** The chat completion in `final_result`, with the service's `request_id`. */
async function unwrapCompletion(response: Response, providerId: string): Promise<Response> {
  const raw = (await response.json()) as unknown;
  if (!isJsonObject(raw) || !isJsonObject(raw.final_result)) {
    throw new Error(`Model provider ${providerId} got an SAP AI Core answer with no final_result.`);
  }
  return new Response(JSON.stringify(withRequestId(raw.final_result, raw.request_id)), {
    status: response.status,
    headers: { "content-type": "application/json" }
  });
}

/**
 * The stream's `final_result` chunks as Chat Completions server-sent events; an `{ error }` event fails the stream
 * with the status its `code` names. The service's `[DONE]` is passed on only when the service sent it: a stream that
 * ends without it or a `finish_reason` is a cut answer, and the wrapped provider refuses it.
 */
function unwrapStream(response: Response, providerId: string, signal: AbortSignal | undefined): Response {
  if (!response.body) return response;
  const events = readServerSentEventData(response.body, signal)[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const next = await events.next();
        if (next.done || next.value === "[DONE]") {
          if (!next.done) {
            await events.return?.();
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          }
          controller.close();
          return;
        }
        const chunk = JSON.parse(next.value) as unknown;
        if (!isJsonObject(chunk)) throw new Error(`Model provider ${providerId} got an SAP AI Core stream event that is not a JSON object.`);
        if (chunk.error !== undefined) {
          await events.return?.();
          const first = Array.isArray(chunk.error) ? chunk.error[0] : chunk.error;
          throw new ModelProviderHttpError(`Model provider ${providerId} failed: ${sapErrorText(chunk.error)}`, isJsonObject(first) ? streamErrorStatus(first) : 500);
        }
        if (!isJsonObject(chunk.final_result)) continue;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(withRequestId(chunk.final_result, chunk.request_id))}\n\n`));
        return;
      }
    },
    async cancel() {
      await events.return?.();
    }
  });
  return new Response(body, { status: response.status, headers: { "content-type": "text/event-stream" } });
}

/** `SAP AI Core <code> <message> (<location>)` for the first error of an error event. */
function sapErrorText(error: JsonValue): string {
  const first = Array.isArray(error) ? error[0] : error;
  if (!isJsonObject(first)) return `SAP AI Core ${JSON.stringify(error)}`;
  const code = typeof first.code === "number" || typeof first.code === "string" ? `${first.code} ` : "";
  const message = typeof first.message === "string" ? first.message : JSON.stringify(first);
  const location = typeof first.location === "string" && first.location !== "" ? ` (${first.location})` : "";
  return `SAP AI Core ${code}${message}${location}`;
}

function withRequestId(result: JsonObject, requestId: JsonValue | undefined): JsonObject {
  return typeof requestId === "string" ? { ...result, request_id: requestId } : result;
}

function textPartCount(message: Message | undefined): number {
  if (message === undefined) return 0;
  return typeof message.content === "string" ? 1 : message.content.length;
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

// The dispatch-snapshot masking import is grouped with the value imports above.
// Provider masking imports are kept with the other value imports above.

// At the end so that no line above it moves (the docs cite this file by line number).
import { pathSegment } from "./path-segment.js";
import { keepModelFetchOnHost } from "./model-no-send.js";
import { markKeepsToHost } from "./same-host-fetch.js";
