/**
 * watsonx-chat.ts — a provider for IBM watsonx.ai chat and the `watsonx:<model_id>` route.
 *
 * watsonx.ai's chat messages, tools, tool calls, choices, stream chunks and usage have Chat Completions
 * shapes, so this provider wraps {@link ChatCompletionsCompatibleProvider} rather than re-implement
 * them. What differs is applied in one place, the transport this file hands that provider:
 *
 *  - the URL: `<baseUrl>/ml/v1/text/chat?version=<v>`, and `/ml/v1/text/chat_stream?version=<v>` for a
 *    streaming call, which watsonx selects by path instead of a `stream` field;
 *  - the body: `model` renamed `model_id`, `project_id` (or `space_id`) added, `tool_choice`
 *    renamed `tool_choice_option`, and `stream` / `stream_options` removed;
 *  - the credential: an IBM Cloud IAM access token minted from the API key (`watsonx-iam.ts`), minted
 *    again once when watsonx answers 401.
 *
 * Endpoint, version and fields as IBM's own watsonx.ai provider for the Vercel AI SDK sends them
 * (watsonx-ai-provider 2.0.0). Composition, not inheritance: the provider adds only a transport, so it
 * keeps the Chat Completions provider's behaviour whole and exposes only what a provider needs.
 *
 * @remarks Security: the API key lives only in the IAM token source's closure and in a non-enumerable
 * field, so `JSON.stringify` and `util.inspect` of the provider never show it.
 */
import { maskModelRequestForProvider as maskModelRequestSecrets } from "./provider-secret-mask.js"; import { ChatCompletionsCompatibleProvider, withHiddenSecretFields } from "./models.js";
import { globalModelFetch } from "./model-http-fetch.js";
import { modelServerEndpoints } from "./trace-context/active-embedding-recorder.js";
import { modelCallDeadlineOptions, type ModelCallDeadlineOptions } from "./model-call-deadline.js";
import { createIbmIamTokenSource, type IbmIamTokenSource } from "./watsonx-iam.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

export { IBM_CLOUD_IAM_TOKEN_URL } from "./watsonx-iam.js";

/** The Dallas region; set `baseUrl` (or `WATSONX_AI_URL`) for another, such as `https://eu-de.ml.cloud.ibm.com`. */
export const WATSONX_DEFAULT_BASE_URL = "https://us-south.ml.cloud.ibm.com";
/** The `version` query parameter sent when `apiVersion` is absent. */
export const WATSONX_DEFAULT_API_VERSION = "2026-04-20";
/** The variable the `watsonx:` route reads the IBM Cloud API key from. */
export const WATSONX_API_KEY_ENV = "WATSONX_AI_APIKEY";
/** The variable the `watsonx:` route reads the project id from. */
export const WATSONX_PROJECT_ID_ENV = "WATSONX_AI_PROJECT_ID";
/** The variable the `watsonx:` route reads the regional URL from. */
export const WATSONX_URL_ENV = "WATSONX_AI_URL";

export interface WatsonxChatProviderOptions {
  /** The watsonx.ai model id, such as `"ibm/granite-4-h-small"`, sent as `model_id`. */
  readonly model: string;
  /** The provider id that agents name in `model`. When absent, `watsonx:<model>`. */
  readonly id?: string;
  /** An IBM Cloud API key, exchanged for an IAM access token before the first call. Set this or `token`. */
  readonly apiKey?: string;
  /**
   * Returns the bearer token, called before every request, in place of the IAM exchange (for example a
   * token your own code refreshes). Set this or `apiKey`.
   */
  readonly token?: () => string | Promise<string>;
  /** The project the calls are billed to, sent as `project_id`. Set this or `spaceId`. */
  readonly projectId?: string;
  /** A deployment space, sent as `space_id`, in place of a project. */
  readonly spaceId?: string;
  /**
   * The regional API root; requests go to `<baseUrl>/ml/v1/text/chat`.
   *
   * @default "https://us-south.ml.cloud.ibm.com"
   */
  readonly baseUrl?: string;
  /**
   * The `version` query parameter, a date.
   *
   * @default "2026-04-20"
   */
  readonly apiVersion?: string;
  /**
   * Where the API key is exchanged for an access token.
   *
   * @default "https://iam.cloud.ibm.com/identity/token"
   */
  readonly iamTokenUrl?: string;
  /** Sent as `reasoning_effort` (`"low"`, `"medium"`, `"high"`). A request's own `reasoningEffort` wins. */
  readonly reasoningEffort?: string;
  /** Extra HTTP headers sent on every request. They override the provider's own headers of the same name. */
  readonly defaultHeaders?: Record<string, string>;
  /**
   * The idle limit of one call, in milliseconds: the call is aborted when the service has sent nothing for this long
   * (no response headers yet, or no new part of the answer); an answer that keeps arriving is never cut. A value of 0
   * or less turns it off. The IAM token exchange is a
   * separate request, aborted after this long in all (0 or less: never).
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
   * The `fetch` implementation for the IAM exchange and the model calls. When absent, the global `fetch` as it
   * is at build time, sent through the undici global dispatcher with no 300 s limit (`globalModelFetch()`).
   */
  readonly fetch?: typeof fetch;
}

/**
 * A provider for one watsonx.ai chat model: text and images, tool calls, streaming and usage.
 * {@link createWatsonxChatProvider} and the `watsonx:<model_id>` route build one.
 */
export class WatsonxChatProvider implements ModelProvider {
  readonly billingSource = "caller" as const;
  /** Text and images, as the Chat Completions shapes carry them. */
  readonly supports: ChatCompletionsCompatibleProvider["supports"];
  /** `true`: an output cap is sent as `max_tokens`. */
  readonly honorsMaxOutputTokens = true;
  /** `paid`: a USD spend budget needs a price for the model. */
  readonly billing = "paid" as const;
  /** Input-token estimator a hard spend budget uses before each call; it counts the fields the transport adds. */
  readonly hardBudget: { estimateInputTokens(request: ModelRequest): number };
  private readonly inner: ChatCompletionsCompatibleProvider;
  private readonly options: WatsonxChatProviderOptions;

  constructor(options: WatsonxChatProviderOptions) {
    this.options = withHiddenSecretFields(options, ["apiKey"]);
    const id = options.id ?? `watsonx:${options.model}`;
    if (options.apiKey === undefined && options.token === undefined) {
      throw new Error(`${id} needs an IBM Cloud API key (apiKey) or a token function (token).`);
    }
    if (options.projectId === undefined && options.spaceId === undefined) {
      throw new Error(`${id} needs a project id (projectId) or a deployment space id (spaceId).`);
    }
    const fetchImpl = options.fetch ?? globalModelFetch();
    const iam = options.token === undefined && options.apiKey !== undefined
      ? createIbmIamTokenSource({
          apiKey: options.apiKey,
          providerId: id,
          fetch: fetchImpl,
          ...(options.iamTokenUrl !== undefined ? { tokenUrl: options.iamTokenUrl } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
        })
      : undefined;
    const scope: JsonObject = options.projectId !== undefined ? { project_id: options.projectId } : { space_id: options.spaceId! };
    const userToken = options.token;
    this.inner = new ChatCompletionsCompatibleProvider({
      id,
      model: options.model,
      baseUrl: `${(options.baseUrl ?? WATSONX_DEFAULT_BASE_URL).replace(/\/+$/, "")}/ml/v1/text`,
      token: userToken ?? (() => iam!.get()),
      fetch: markKeepsToHost(watsonxTransport(keepModelFetchOnHost(fetchImpl), options.apiVersion ?? WATSONX_DEFAULT_API_VERSION, scope, iam)),
      ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.defaultHeaders !== undefined ? { defaultHeaders: options.defaultHeaders } : {}),
      ...modelCallDeadlineOptions(options)
    });
    modelServerEndpoints.set(this, modelServerEndpoints.get(this.inner));
    this.supports = this.inner.supports;
    // The inner estimate serializes the body before the transport renames `model` and `tool_choice`
    // and adds the project or space, so those bytes are added here to keep it an upper bound.
    const added = new TextEncoder().encode(JSON.stringify(scope)).byteLength + "_id".length + "_option".length;
    this.hardBudget = { estimateInputTokens: (request: ModelRequest) => this.inner.hardBudget.estimateInputTokens(request) + added };
  }

  /** The `id` given in the options, or `watsonx:<model>`. */
  get id(): string {
    return this.inner.id;
  }

  /** Posts one non-streaming request. Throws with watsonx's status and body on a non-2xx response. */
  generate(unmaskedRequest: ModelRequest): Promise<ModelResponse> { const request = maskModelRequestSecrets(unmaskedRequest);
    return this.inner.generate(request);
  }

  /** Posts one streaming request and yields text deltas, tool calls and a final event with usage. */
  stream(unmaskedRequest: ModelRequest): AsyncIterable<ModelStreamEvent> { const request = maskModelRequestSecrets(unmaskedRequest);
    return this.inner.stream(request);
  }
}

/** Build a provider for one watsonx.ai chat model. */
export function createWatsonxChatProvider(options: WatsonxChatProviderOptions): WatsonxChatProvider {
  return new WatsonxChatProvider(options);
}

/**
 * The `watsonx:<model_id>` route of `createProviderFromModel`: the API key from `apiKey` or
 * `WATSONX_AI_APIKEY`, the project from `WATSONX_AI_PROJECT_ID` and the region from `WATSONX_AI_URL`
 * (Dallas when unset). A missing key or project throws when the provider is built.
 */
export function createWatsonxProviderFromModelSpec(
  modelSpec: string,
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly apiKey?: string; readonly fetch?: typeof fetch } & ModelCallDeadlineOptions
): WatsonxChatProvider {
  // WATSONX_APIKEY and WATSONX_URL are the names langchain-ibm reads; they are tried after Omega's own.
  // WATSONX_TOKEN (a ready bearer token in langchain-ibm) is not read: this route mints its token from the API key.
  const apiKey = options.apiKey ?? env[WATSONX_API_KEY_ENV] ?? env.WATSONX_APIKEY;
  if (apiKey === undefined || apiKey.trim() === "") {
    throw new Error(`${modelSpec} needs an IBM Cloud API key: set ${WATSONX_API_KEY_ENV}, or build the provider with createWatsonxChatProvider.`);
  }
  const projectId = env[WATSONX_PROJECT_ID_ENV];
  if (projectId === undefined || projectId.trim() === "") {
    throw new Error(`${modelSpec} needs a project: set ${WATSONX_PROJECT_ID_ENV}, or build the provider with createWatsonxChatProvider.`);
  }
  const baseUrl = env[WATSONX_URL_ENV] ?? env.WATSONX_URL;
  return new WatsonxChatProvider({
    id: modelSpec,
    model,
    apiKey,
    projectId,
    ...(baseUrl !== undefined && baseUrl.trim() !== "" ? { baseUrl } : {}),
    ...modelCallDeadlineOptions(options),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
  });
}

/**
 * The transport the wrapped provider posts through: the watsonx path and `version`, the body fields,
 * and one retry with a fresh IAM token after a 401.
 */
function watsonxTransport(base: typeof fetch, apiVersion: string, scope: JsonObject, iam: IbmIamTokenSource | undefined): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const serialized = typeof init?.body === "string" ? init.body : undefined;
    const parsed = serialized !== undefined ? (JSON.parse(serialized) as Record<string, unknown>) : {};
    const streaming = parsed.stream === true;
    const target = (input instanceof Request ? input.url : String(input)).replace(/\/chat\/completions$/, streaming ? "/chat_stream" : "/chat");
    const url = `${target}${target.includes("?") ? "&" : "?"}version=${encodeURIComponent(apiVersion)}`;
    const body = serialized !== undefined ? JSON.stringify(watsonxBody(parsed, scope)) : init?.body;
    const headers = new Headers(init?.headers);
    const send = () => base(url, { ...init, headers, ...(body !== undefined && body !== null ? { body } : {}) });
    const response = await send();
    if (response.status !== 401 || iam === undefined) return response;
    await response.body?.cancel().catch(() => undefined);
    iam.invalidate();
    headers.set("authorization", `Bearer ${await iam.get(init?.signal ?? undefined)}`);
    return send();
  }) as typeof fetch;
}

/** A Chat Completions body as watsonx.ai takes it. */
function watsonxBody(chat: Record<string, unknown>, scope: JsonObject): Record<string, unknown> {
  const { model, stream: _stream, stream_options: _streamOptions, tool_choice: toolChoice, ...rest } = chat;
  return {
    model_id: model,
    ...scope,
    ...rest,
    ...(typeof toolChoice === "string" ? { tool_choice_option: toolChoice } : toolChoice !== undefined ? { tool_choice: toolChoice } : {})
  };
}

// The dispatch-snapshot masking import is grouped with the value imports above.
// Provider masking imports are kept with the other value imports above.
import { keepModelFetchOnHost } from "./model-no-send.js";
import { markKeepsToHost } from "./same-host-fetch.js";
