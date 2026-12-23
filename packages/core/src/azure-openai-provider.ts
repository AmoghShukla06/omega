/**
 * azure-openai-provider.ts — the native Azure OpenAI chat provider and the `azure:<deployment>` route.
 *
 * The request body, tool-name mapping, image parts, streaming and usage are exactly those of the
 * Chat Completions provider in `models.ts`, which this provider wraps rather than re-implements.
 * What Azure needs on top is applied in one place, the transport this file hands that provider:
 *
 *  - the URL: `<endpoint>/openai/deployments/<deployment>/chat/completions?api-version=<version>`,
 *    or `<endpoint>/openai/v1/chat/completions` on the v1 API (see `azure-openai-endpoint.ts`);
 *  - the credential: an `api-key` header, or an Entra ID `Authorization: Bearer` token;
 *  - two body fields: `response_format` when the caller asked for native structured output, and the
 *    output cap renamed from `max_tokens` to `max_completion_tokens`, the field Azure's reasoning
 *    models require (every current Azure chat model accepts it).
 *
 * NO VALUE IMPORT OF `models.ts`. `models.ts` imports this file for the `azure:` route, so the Chat
 * Completions class arrives as a constructor argument instead (`createAzureOpenAIProvider` in
 * `azure-openai.ts` passes it). That keeps the module graph acyclic (`module-cycles.test.ts`), and
 * it is why the provider wraps the class rather than extending it.
 *
 * @remarks Security: the API key lives only in the transport's closure. No field of the provider
 * holds it, so `JSON.stringify` and `util.inspect` of the provider never show it.
 */

import { maskModelRequestForProvider as maskModelRequestSecrets } from "./provider-secret-mask.js"; import type { ChatCompletionsCompatibleOptions, ChatCompletionsCompatibleProvider } from "./models.js";
import { globalModelFetch } from "./model-http-fetch.js";
import { modelServerEndpoints } from "./trace-context/active-embedding-recorder.js";
import { modelCallDeadlineOptions, type ModelCallDeadlineOptions } from "./model-call-deadline.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";
import {
  azureOpenAIAuthHeaders,
  resolveAzureOpenAIEndpoint,
  withAzureApiVersion,
  type AzureOpenAIApi,
  type AzureOpenAIAuth,
  type AzureOpenAIEndpointOptions
} from "./azure-openai-endpoint.js";

/** The variable the `azure:` route reads the endpoint from. */
export const AZURE_OPENAI_ENDPOINT_ENV = "AZURE_OPENAI_ENDPOINT";
/** The variable the `azure:` route reads the API key from. */
export const AZURE_OPENAI_API_KEY_ENV = "AZURE_OPENAI_API_KEY";
/** The variable the `azure:` route reads the `api-version` from. */
export const AZURE_OPENAI_API_VERSION_ENV = "AZURE_OPENAI_API_VERSION";

export interface AzureOpenAIProviderOptions extends AzureOpenAIEndpointOptions, AzureOpenAIAuth {
  /** The provider id that agents name in `model`. When absent, `azure:<deployment>`. */
  readonly id?: string;
  /**
   * Native structured output, sent as the request's `response_format` on every call of this provider:
   * `{ type: "json_schema", json_schema: { name, schema, strict: true } }` constrains the answer to a
   * schema, `{ type: "json_object" }` to any JSON object. It wins over `nativeStructuredOutput`. When absent,
   * the field is not sent unless `nativeStructuredOutput` is `true`.
   */
  readonly responseFormat?: JsonObject;
  /**
   * When `true`, a request that carries an output schema (an agent with `output`, or `runJson`) sends it as
   * `response_format: { type: "json_schema", json_schema }`, in strict mode when the schema allows it, unless
   * `responseFormat` is set. A schema whose root is not an object is not sent. When absent or `false`,
   * nothing is sent for the schema.
   */
  readonly nativeStructuredOutput?: boolean;
  /**
   * The body field an output cap is sent in. Azure's reasoning models accept only
   * `max_completion_tokens`; set `"max_tokens"` for an older `api-version` that does not know it.
   *
   * @default "max_completion_tokens"
   */
  readonly maxTokensField?: "max_completion_tokens" | "max_tokens";
  /** Sent as `reasoning_effort` (for example `"low"` or `"high"`). A request's own `reasoningEffort` wins. */
  readonly reasoningEffort?: string;
  /**
   * The `stream_options` body field on streaming requests. When absent, `{ include_usage: true }`;
   * `null` leaves the field out, for an `api-version` that rejects it.
   */
  readonly streamOptions?: JsonObject | null;
  /**
   * Extra HTTP headers sent on every request. They override the provider's own headers of the same
   * name. An `Authorization` or `api-key` header among them replaces the credential: neither `apiKey`
   * nor `token` is then sent, and `token` is not called.
   */
  readonly defaultHeaders?: Record<string, string>;
  /**
   * The idle limit of one call, in milliseconds: the call is aborted when the service has sent nothing for this long
   * (no response headers yet, or no new part of the answer); an answer that keeps arriving is never cut. A value of 0
   * or less turns it off.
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
   * The `fetch` implementation to call Azure with, captured when the provider is built. When absent, the global
   * `fetch` as it is then, sent through the undici global dispatcher with no 300 s limit (`globalModelFetch()`). You can pass `trackModelFetch(myFetch)`; each request is tracked once.
   */
  readonly fetch?: typeof fetch;
}

/**
 * The Chat Completions provider class the Azure provider wraps: `ChatCompletionsCompatibleProvider`.
 * Internal: `@omega/core` does not export it.
 */
export type ChatCompletionsProviderClass = new (options: ChatCompletionsCompatibleOptions) => ChatCompletionsCompatibleProvider;

interface AzureBodySettings {
  readonly responseFormat: JsonObject | undefined;
  readonly maxTokensField: "max_completion_tokens" | "max_tokens";
}

/**
 * A provider for one Azure OpenAI chat deployment. Text and images, tool calls, streaming, usage,
 * content-filter declines and, with `responseFormat`, native structured output.
 * `createAzureOpenAIProvider` and the `azure:<deployment>` route build one.
 */
export class AzureOpenAIProvider implements ModelProvider {
  readonly billingSource = "caller" as const;
  /** Text and images, as the Chat Completions wire carries them. */
  readonly supports: ChatCompletionsCompatibleProvider["supports"];
  /** `true`: an output cap is sent as `max_completion_tokens` (or `max_tokens`). */
  readonly honorsMaxOutputTokens = true;
  /** `paid`: a USD spend budget needs a price for the deployment. */
  readonly billing = "paid" as const;
  /** Input-token estimator a hard spend budget uses before each call; it counts `response_format` too. */
  readonly hardBudget: { estimateInputTokens(request: ModelRequest): number };
  /** The API the endpoint resolved to: `"deployments"` or `"v1"`. */
  readonly api: AzureOpenAIApi;
  /** The deployment name this provider calls. */
  readonly deployment: string;
  private readonly inner: ChatCompletionsCompatibleProvider;

  /**
   * Not for direct use: build one with `createAzureOpenAIProvider`, which passes `chatProvider`.
   * Throws for an endpoint or deployment it cannot use (see `resolveAzureOpenAIEndpoint`).
   *
   * @internal
   */
  constructor(options: AzureOpenAIProviderOptions, chatProvider: ChatCompletionsProviderClass) {
    if (options.nativeStructuredOutput !== undefined && options.nativeStructuredOutput !== true && options.nativeStructuredOutput !== false) {
      throw new TypeError("createAzureOpenAIProvider: nativeStructuredOutput must be true or false.");
    }
    this.deployment = options.deployment.trim();
    const id = options.id ?? `azure:${this.deployment}`;
    const endpoint = resolveAzureOpenAIEndpoint(options, id);
    this.api = endpoint.api;
    const body: AzureBodySettings = {
      responseFormat: options.responseFormat,
      maxTokensField: options.maxTokensField ?? "max_completion_tokens"
    };
    const auth: AzureOpenAIAuth = {
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options.token !== undefined ? { token: options.token } : {})
    };
    this.inner = new chatProvider({
      id,
      model: this.deployment,
      baseUrl: endpoint.baseUrl,
      ...(options.nativeStructuredOutput !== undefined ? { nativeStructuredOutput: options.nativeStructuredOutput } : {}),
      fetch: markKeepsToHost(azureTransport(keepModelFetchOnHost(options.fetch ?? globalModelFetch()), endpoint.apiVersion, auth, body)),
      ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.streamOptions !== undefined ? { streamOptions: options.streamOptions } : {}),
      ...(options.defaultHeaders !== undefined ? { defaultHeaders: options.defaultHeaders } : {}),
      ...modelCallDeadlineOptions(options)
    });
    modelServerEndpoints.set(this, modelServerEndpoints.get(this.inner));
    this.supports = this.inner.supports;
    const formatBytes = body.responseFormat !== undefined
      ? utf8Bytes(JSON.stringify({ response_format: body.responseFormat }))
      : 0;
    this.hardBudget = {
      estimateInputTokens: (request: ModelRequest) => {
        // The inner estimate serializes the body before this transport adds `response_format` and
        // renames the cap field, so both are added here to keep the estimate an upper bound.
        const renamed = request.maxOutputTokens !== undefined && body.maxTokensField === "max_completion_tokens"
          ? "max_completion_tokens".length
          : 0;
        return this.inner.hardBudget.estimateInputTokens(request) + formatBytes + renamed;
      }
    };
  }

  /** The `id` given in the options, or `azure:<deployment>`. */
  get id(): string {
    return this.inner.id;
  }

  /** Posts one non-streaming request. Throws with Azure's status and body on a non-2xx response. */
  generate(unmaskedRequest: ModelRequest): Promise<ModelResponse> { const request = maskModelRequestSecrets(unmaskedRequest);
    return this.inner.generate(request);
  }

  /** Posts one streaming request and yields text deltas, tool calls and a final event with usage. */
  stream(unmaskedRequest: ModelRequest): AsyncIterable<ModelStreamEvent> { const request = maskModelRequestSecrets(unmaskedRequest);
    return this.inner.stream(request);
  }
}

/**
 * The `azure:<deployment>` route of `createProviderFromModel`: the endpoint from
 * `AZURE_OPENAI_ENDPOINT` (required), the key from `apiKey` or `AZURE_OPENAI_API_KEY`, and the
 * `api-version` from `AZURE_OPENAI_API_VERSION`. The provider id is `modelSpec`.
 */
export function createAzureOpenAIProviderFromModelSpec(
  modelSpec: string,
  deployment: string,
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly apiKey?: string; readonly fetch?: typeof fetch; readonly nativeStructuredOutput?: boolean } & ModelCallDeadlineOptions,
  chatProvider: ChatCompletionsProviderClass
): AzureOpenAIProvider {
  const endpoint = env[AZURE_OPENAI_ENDPOINT_ENV];
  if (endpoint === undefined || endpoint.trim().length === 0) {
    throw new Error(
      `${modelSpec} needs an endpoint: set ${AZURE_OPENAI_ENDPOINT_ENV} to your resource URL, such as https://<resource>.openai.azure.com, or build the provider with createAzureOpenAIProvider.`
    );
  }
  const apiKey = options.apiKey ?? env[AZURE_OPENAI_API_KEY_ENV];
  const apiVersion = env[AZURE_OPENAI_API_VERSION_ENV];
  return new AzureOpenAIProvider({
    id: modelSpec,
    endpoint,
    deployment,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(apiVersion !== undefined && apiVersion.length > 0 ? { apiVersion } : {}),
    ...(options.nativeStructuredOutput !== undefined ? { nativeStructuredOutput: options.nativeStructuredOutput } : {}),
    ...modelCallDeadlineOptions(options),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
  }, chatProvider);
}

/**
 * The transport the wrapped provider posts through: it adds the `api-version` query, the credential
 * (unless `defaultHeaders` already set an `authorization` or `api-key` header) and Azure's body
 * fields, then calls `base`.
 */
function azureTransport(
  base: typeof fetch,
  apiVersion: string | undefined,
  auth: AzureOpenAIAuth,
  body: AzureBodySettings
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = withAzureApiVersion(input instanceof Request ? input.url : String(input), apiVersion);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    // The wrapped provider holds no credential, so either header here came from `defaultHeaders`.
    if (headers.authorization === undefined && headers["api-key"] === undefined) {
      Object.assign(headers, await azureOpenAIAuthHeaders(auth));
    }
    const payload = typeof init?.body === "string" ? azureChatBody(init.body, body) : init?.body;
    return base(url, { ...init, headers, ...(payload !== undefined ? { body: payload } : {}) });
  }) as typeof fetch;
}

/** The serialized Chat Completions body with Azure's fields applied. */
function azureChatBody(serialized: string, settings: AzureBodySettings): string {
  if (settings.responseFormat === undefined && settings.maxTokensField === "max_tokens") return serialized;
  const parsed = JSON.parse(serialized) as Record<string, unknown>;
  if (settings.maxTokensField === "max_completion_tokens" && parsed.max_tokens !== undefined) {
    parsed.max_completion_tokens = parsed.max_tokens;
    delete parsed.max_tokens;
  }
  if (settings.responseFormat !== undefined) parsed.response_format = settings.responseFormat;
  return JSON.stringify(parsed);
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

// The dispatch-snapshot masking import is grouped with the value imports above.
// Provider masking imports are kept with the other value imports above.
import { keepModelFetchOnHost } from "./model-no-send.js";
import { markKeepsToHost } from "./same-host-fetch.js";
