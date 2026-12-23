/**
 * bedrock-provider.ts — a native Amazon Bedrock provider on the Converse and ConverseStream APIs.
 *
 * Requests go to `https://bedrock-runtime.<region>.amazonaws.com/model/<model id>/converse` (or
 * `/converse-stream`), signed with SigV4 by `aws-sigv4.ts` (service `bedrock`) from the standard
 * AWS credentials (`aws-credentials.ts`), or sent with a Bedrock API key as a bearer token. Streams
 * arrive in AWS event-stream framing (`aws-event-stream.ts`). No AWS SDK is needed.
 *
 * `createProviderFromModel("bedrock:<model id>")` builds one; the model id may be a foundation model
 * (`anthropic.claude-…`, `meta.llama…`, `mistral.…`, `amazon.nova-…`), a cross-region inference
 * profile (`us.anthropic.claude-…`) or an ARN.
 */

import { maskModelRequestForProvider as maskModelRequestSecrets } from "./provider-secret-mask.js"; import { modelProviderHttpError } from "./model-provider-http-error.js";
import { globalModelFetch } from "./model-http-fetch.js";
import { modelServerEndpoints, parseGenAiServerEndpoint } from "./trace-context/active-embedding-recorder.js";
import { modelCall, modelCallDeadlineOptions, type ModelCall, type ModelCallDeadlineOptions } from "./model-call-deadline.js";
import { ModelStreamInterruptedError } from "./model-stream-integrity.js"; import { isLocalModelBaseUrl } from "./model-stream-stall.js";
import { readAwsEventStream } from "./aws-event-stream.js";
import { resolveAwsCredentials, resolveAwsRegion, type AwsCredentialProvider } from "./aws-credentials.js";
import type { AwsCredentials } from "@omega/memory/backends";
import { signAwsRequest } from "./aws-sigv4.js";
import { BedrockConverseAnswer, BedrockThinkingOnlyError, withThinkingOnlyNudge } from "./bedrock-converse-answer.js";
import { bedrockGuardrailConfig, checkBedrockGuardrail, type BedrockGuardrailOptions } from "./bedrock-guardrail.js";
import { declareToolWireAliasRoute } from "./tool-wire-aliases.js";
import { bedrockConverseBody, bedrockToolAliasRules, bedrockModelTraits, bedrockPromptCacheOneHour, bedrockPromptCacheSupport, bedrockToolNameMaps, type BedrockModelTraits } from "./bedrock-converse.js";
import { projectModelRequestForProviderToolResultMedia } from "./model-provider-media.js";
import { nativeFramingAllowance } from "./provider-framing.js";
import { estimateSerializedInputTokensUpperBound } from "./spend-budget.js";
import type { JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

/** Same as `DEFAULT_MODEL_REQUEST_TIMEOUT_MS` in `models.ts` (a test keeps them equal). */
const DEFAULT_TIMEOUT_MS = 300_000;
const API = "bedrock.converse";
/** Calls made for one turn while Nova answers with only its thinking (about one turn in three on a tool-heavy agent). */
const THINKING_ONLY_ATTEMPTS = 3;

export interface BedrockProviderOptions {
  /**
   * The Bedrock model to call: a model id (`anthropic.claude-sonnet-4-5-20250929-v1:0`), a
   * cross-region inference profile id (`us.anthropic.claude-…`) or an ARN. Sent in the URL path.
   */
  readonly model: string;
  /**
   * The provider id that agents name in `model`.
   *
   * @default `bedrock:${model}`
   */
  readonly id?: string;
  /** The AWS region. When absent: `AWS_REGION`, `AWS_DEFAULT_REGION`, then the profile's `region`. */
  readonly region?: string;
  /**
   * Credentials to sign with: static keys, or a function called before every request (an AWS SDK
   * credential provider such as `fromNodeProviderChain()` fits). When absent, a Bedrock API key, then
   * the access-key variables, then the shared profile files.
   */
  readonly credentials?: AwsCredentials | AwsCredentialProvider;
  /**
   * A Bedrock API key, sent as `authorization: Bearer` instead of a SigV4 signature. When absent and
   * no `credentials` or `profile` is given, `AWS_BEARER_TOKEN_BEDROCK` is used when it is set.
   */
  readonly apiKey?: string;
  /** The shared-config profile to sign with. When set, the access-key and API-key variables are not used. */
  readonly profile?: string;
  /**
   * Where the `AWS_*` variables are read.
   *
   * @default process.env
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Reads a shared config or credentials file, resolving `undefined` when it is missing. When absent, the file system. */
  readonly readFile?: (path: string) => Promise<string | undefined>;
  /**
   * The runtime endpoint, for a VPC endpoint or a proxy; requests go to `<endpoint>/model/<id>/converse`.
   *
   * @default `https://bedrock-runtime.${region}.amazonaws.com`
   */
  readonly endpoint?: string;
  /** The `inferenceConfig.maxTokens` sent when the request sets no smaller cap. When absent, the model's default. */
  readonly maxTokens?: number;
  /** Model-specific fields sent as `additionalModelRequestFields`, such as Claude's `thinking` or `top_k`. */
  readonly additionalModelRequestFields?: JsonObject;
  /**
   * An Amazon Bedrock Guardrail sent as Converse's `guardrailConfig`. A block declines the answer as `content_blocked`; an
   * anonymized answer is returned masked when `trace` is `enabled`, and every intervention is a block when it is `disabled`.
   * The trace stays out of events and errors. When absent, none is sent.
   */
  readonly guardrail?: BedrockGuardrailOptions;
  /**
   * Whether tool turns stream through ConverseStream. When `false`, a streamed request that offers
   * tools is answered by Converse and emitted in one piece. When absent, `false` for Meta Llama and
   * Mistral model ids and `true` for every other id.
   */
  readonly streamingToolUse?: boolean;
  /**
   * The idle limit of one call, in milliseconds: the call is aborted when Bedrock has sent nothing for this long (no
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
   * The `fetch` implementation to call Bedrock with. When absent, `globalModelFetch()`: the global `fetch` as it is
   * when the provider is built, sent through the undici global dispatcher with no 300 s limit on a silent response. You can pass `trackModelFetch(myFetch)`; each request is tracked once.
   */
  readonly fetch?: typeof fetch;
  /**
   * Bedrock prompt caching: `cachePoint` blocks after the system prompt, after the last tool and at the end of
   * the newest message, on the Claude models and Amazon Nova models that take them (Nova takes no point on tools
   * or on a message holding tool results). When absent, a request that holds an assistant turn or offers tools is
   * marked, so a single tool-less call does not pay for a cache write, except on an application inference profile
   * ARN, whose model is not known and which is marked only for `true`. `true` marks every request, and `false`
   * none. A model with no Bedrock prompt caching is sent no point. An agent opts out with `promptCaching: false`
   * on its spec, and `request.promptCache.breakpoints` replace this default (`[]` sends none). Any value other
   * than `true` or `false` throws a TypeError. Cache reads and writes show in the reported usage.
   */
  readonly promptCaching?: boolean;
  /**
   * How long a cache point keeps its entry: `"5m"` (Bedrock's default) or `"1h"`, which costs more per cache
   * write and is available on the Claude models from Opus, Sonnet and Haiku 4.5 on. Unset or `"5m"` sends no `ttl`.
   * Any other value, or `"1h"` on a Nova model or an older Claude model, throws a TypeError. A spend budget prices one-hour writes at the price's
   * `cacheWrite1hPerMillionUsd`, or twice its input rate when unset.
   */
  readonly promptCacheTtl?: "5m" | "1h";
  /** The signing clock. When absent, the current time. */
  readonly now?: () => Date;
}

type BedrockAuth =
  | { readonly kind: "bearer"; readonly token: string }
  | { readonly kind: "sigv4"; readonly credentials: () => Promise<AwsCredentials> };

/** Builds a {@link BedrockConverseProvider}. Credentials and region are read on the first request. */
export function createBedrockProvider(options: BedrockProviderOptions): BedrockConverseProvider {
  return new BedrockConverseProvider(options);
}

/**
 * Amazon Bedrock through the Converse API: text, images and documents in, text and tool calls out,
 * streaming through ConverseStream.
 *
 * @remarks Security: `apiKey` and static `credentials` are kept out of `JSON.stringify` and
 * `util.inspect` output of the provider.
 */
export class BedrockConverseProvider implements ModelProvider {
  readonly billingSource = "caller" as const;
  readonly id: string;
  /** Text, images (bytes or `s3://`) and documents. */
  readonly supports = ["text", "image", "file"] as const;
  /** Images returned by tools are passed to the model inside the tool result. */
  readonly toolResultMedia = ["image"] as const;
  /** `true`: `maxOutputTokens` is sent as `inferenceConfig.maxTokens`. */
  readonly honorsMaxOutputTokens = true;
  readonly billing = "paid" as const;
  readonly hardBudget;
  /** The model family read from the model id, and what Converse supports for it. */
  readonly traits: BedrockModelTraits;
  /** The `promptCacheTtl` this provider writes cache entries with, if set, else `"5m"` on a Claude model or inference profile ARN; a hard spend budget reserves for it. */
  readonly cacheWriteTtl?: "5m" | "1h";
  private readonly promptCacheSupport: ReturnType<typeof bedrockPromptCacheSupport>;
  private readonly options: BedrockProviderOptions;
  private guardrail: BedrockGuardrailOptions | undefined;
  private readonly fetchImpl: typeof fetch;
  // ES private fields: unlike TypeScript `private`, they are invisible to JSON.stringify and util.inspect,
  // so the resolved key or credentials cannot leak from a provider that has made a call.
  #resolvedAuth: Promise<BedrockAuth> | undefined;
  #resolvedRegion: Promise<string> | undefined;

  constructor(options: BedrockProviderOptions) {
    if (options.model.trim().length === 0) throw new Error("A Bedrock provider needs a model id.");
    if (options.credentials !== undefined && options.apiKey !== undefined) {
      throw new Error("Pass a Bedrock provider either credentials or an apiKey, not both.");
    }
    const cacheTtl: unknown = Object.hasOwn(options, "promptCacheTtl") ? options.promptCacheTtl : undefined;
    if (cacheTtl !== undefined && cacheTtl !== "5m" && cacheTtl !== "1h") {
      throw new TypeError(`Model provider ${options.id ?? `bedrock:${options.model}`} promptCacheTtl must be "5m" or "1h" when set.`);
    }
    if (cacheTtl !== undefined) this.cacheWriteTtl = cacheTtl; else if (["claude", "unknown"].includes(bedrockPromptCacheSupport(options.model))) this.cacheWriteTtl = "5m";
    this.options = hideSecrets(options);
    if (Object.hasOwn(options, "guardrail") && options.guardrail !== undefined) this.guardrail = checkBedrockGuardrail(options.guardrail);
    // Only an explicit endpoint or region is known before model.requested: the request resolves environment and
    // profile regions lazily on its first call, so a construction-time guess could name the wrong host. Omit instead.
    // send() reads the same own endpoint, so an inherited one never picks the host.
    const endpoint = Object.hasOwn(this.options, "endpoint") ? this.options.endpoint : undefined;
    const region = Object.hasOwn(this.options, "region") ? this.options.region?.trim() : undefined;
    modelServerEndpoints.set(this, parseGenAiServerEndpoint(endpoint ?? (typeof region === "string" && region.length > 0 && region.length <= 63
      ? `https://bedrock-runtime.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}` : undefined)));
    this.id = options.id ?? `bedrock:${options.model}`;
    declareToolWireAliasRoute(this, "bedrock", bedrockToolAliasRules);
    this.fetchImpl = keepModelFetchOnHost(options.fetch ?? globalModelFetch());
    this.traits = bedrockModelTraits(options.model);
    this.promptCacheSupport = bedrockPromptCacheSupport(options.model);
    const caching: unknown = Object.hasOwn(this.options, "promptCaching") ? this.options.promptCaching : undefined;
    if (caching !== undefined && caching !== true && caching !== false) {
      throw new TypeError("createBedrockProvider: promptCaching must be true or false.");
    } declareKeepsTurnHints(this, this.promptCacheSupport === "claude" && caching !== false);
    if (cacheTtl === "1h" && (this.promptCacheSupport === "nova" || (this.promptCacheSupport === "claude" && !bedrockPromptCacheOneHour(options.model)))) {
      throw new TypeError(`Model provider ${this.id} promptCacheTtl "1h" is not available on this model: it caches for five minutes.`);
    }
    this.hardBudget = {
      estimateInputTokens: (request: ModelRequest) =>
        estimateSerializedInputTokensUpperBound(this.body(request, false), framingAllowance(request)) +
        (request.tools !== undefined && request.tools.length > 0 ? BEDROCK_TOOL_PROMPT_TOKENS : 0)
    };
  }

  /**
   * Makes one Converse call and returns the whole response. A completion that is only the model's
   * thinking (Nova does this on a minority of calls) is asked for again (up to {@link THINKING_ONLY_ATTEMPTS} calls in all), then fails honestly.
   */
  async generate(unmaskedRequest: ModelRequest): Promise<ModelResponse> { const request = maskModelRequestSecrets(unmaskedRequest);
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.generateOnce(attempt === 1 ? request : withThinkingOnlyNudge(refreshProviderRequestMask(request)));
      } catch (error) {
        if (!(error instanceof BedrockThinkingOnlyError) || attempt >= THINKING_ONLY_ATTEMPTS) throw error;
      }
    }
  }

  private async generateOnce(request: ModelRequest): Promise<ModelResponse> {
    const providerRequest = projectModelRequestForProviderToolResultMedia(this, request);
    const names = bedrockToolNameMaps(providerRequest.tools, this.id, true);
    const response = await this.send("converse", this.body(providerRequest, false, names), modelCall(this.fetchImpl, providerRequest.signal, this.options, DEFAULT_TIMEOUT_MS));
    const answer = new BedrockConverseAnswer(names.reverse, this.guardrail !== undefined);
    answer.acceptResponse((await response.json()) as JsonObject);
    return withPromptCacheNotes(answer.toResponse(), providerRequest, this.promptCacheSupport, this.cacheWriteTtl);
  }

  /** Makes one ConverseStream call and yields its events; a thinking-only stream (no answer was shown) is retried. */
  async *stream(unmaskedRequest: ModelRequest): AsyncIterable<ModelStreamEvent> { const request = maskModelRequestSecrets(unmaskedRequest);
    yield* this.streamOnce(request, THINKING_ONLY_ATTEMPTS);
  }

  private async *streamOnce(request: ModelRequest, attemptsLeft: number): AsyncIterable<ModelStreamEvent> {
    const providerRequest = projectModelRequestForProviderToolResultMedia(this, request);
    const streamTools = this.options.streamingToolUse ?? this.traits.streamingToolUse;
    if (!streamTools && (providerRequest.tools ?? []).length > 0) {
      yield* this.answerInOnePiece(providerRequest);
      return;
    }
    const call = modelCall(this.fetchImpl, providerRequest.signal, this.options, DEFAULT_TIMEOUT_MS, { providerId: this.id, local: isLocalModelBaseUrl((Object.hasOwn(this.options, "endpoint") ? this.options.endpoint : undefined) ?? "") });
    const signal = call.signal;
    const names = bedrockToolNameMaps(providerRequest.tools, this.id, true);
    const response = await this.send("converse-stream", this.body(providerRequest, true, names), call);
    if (!response.body) throw new Error(`Model provider ${this.id} did not return a stream body.`);
    const answer = new BedrockConverseAnswer(names.reverse, this.guardrail !== undefined);
    let stopped = false;
    for await (const message of readAwsEventStream(response.body, signal)) {
      const messageType = message.headers[":message-type"];
      if (messageType === "exception" || messageType === "error") throw this.streamError(message.headers, message.payload);
      const eventType = String(message.headers[":event-type"] ?? "");
      if (eventType === "messageStop") stopped = true;
      const text = new TextDecoder().decode(message.payload);
      const event = (text.length > 0 ? JSON.parse(text) : {}) as JsonObject;
      yield { kind: "model.stream.raw", raw: { [eventType]: this.guardrail !== undefined && Object.hasOwn(event, "trace") ? withoutTrace(event) : event }, metadata: { providerId: this.id, api: API } };
      const { deltas, reasoning } = answer.acceptEvent(eventType, event);
      for (const content of reasoning) yield { kind: "model.stream.reasoning", content, metadata: { providerId: this.id, api: API } };
      for (const content of deltas) yield { kind: "model.stream.delta", content, metadata: { providerId: this.id, api: API } };
    }
    // ConverseStream ends a whole answer with `messageStop` (its `stopReason`); end of stream before it is a cut answer.
    if (!stopped) throw new ModelStreamInterruptedError(this.id, API, "messageStop");
    let completed: ModelResponse;
    try {
      completed = withPromptCacheNotes(answer.toResponse(), providerRequest, this.promptCacheSupport, this.cacheWriteTtl);
    } catch (error) {
      // Only thinking arrived, so nothing visible was streamed and the retry cannot repeat text.
      if (attemptsLeft > 1 && error instanceof BedrockThinkingOnlyError) {
        yield* this.streamOnce(withThinkingOnlyNudge(refreshProviderRequestMask(request)), attemptsLeft - 1);
        return;
      }
      throw error;
    }
    yield* completion(this.id, completed, {});
  }

  private async *answerInOnePiece(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    const metadata = { providerId: this.id, api: API, fallback: true };
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content, metadata };
    }
    yield* completion(this.id, response, { fallback: true });
  }

  private body(request: ModelRequest, stream: boolean, names?: ReturnType<typeof bedrockToolNameMaps>): JsonObject {
    return bedrockConverseBody(request, {
      providerId: this.id,
      traits: this.traits,
      promptCacheSupport: this.promptCacheSupport,
      ...(Object.hasOwn(this.options, "promptCaching") && this.options.promptCaching !== undefined ? { promptCaching: this.options.promptCaching } : {}),
      ...(this.options.maxTokens !== undefined ? { maxTokens: this.options.maxTokens } : {}),
      ...(this.cacheWriteTtl !== undefined ? { promptCacheTtl: this.cacheWriteTtl } : {}),
      ...(this.options.additionalModelRequestFields !== undefined
        ? { additionalModelRequestFields: this.options.additionalModelRequestFields }
        : {}),
      ...(this.guardrail !== undefined ? { guardrailConfig: bedrockGuardrailConfig(this.guardrail, stream) } : {})
    }, names);
  }

  private async send(operation: "converse" | "converse-stream", body: JsonObject, call: ModelCall): Promise<Response> {
    const region = await this.region();
    const base = ((Object.hasOwn(this.options, "endpoint") ? this.options.endpoint : undefined)
      ?? `https://bedrock-runtime.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`)
      .replace(/\/+$/, "");
    const url = `${base}/model/${pathSegment(this.options.model, "The Bedrock model id")}/${operation}`;
    const payload = JSON.stringify(body);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: operation === "converse" ? "application/json" : "application/vnd.amazon.eventstream"
    };
    const auth = await this.auth();
    if (auth.kind === "bearer") {
      headers.authorization = `Bearer ${auth.token}`;
    } else {
      const signed = signAwsRequest(
        { method: "POST", url, headers, body: payload },
        { credentials: await auth.credentials(), region, service: "bedrock", date: (this.options.now ?? (() => new Date()))(), contentSha256Header: true }
      );
      Object.assign(headers, signed.headers);
    }
    const response = await call.fetch(url, { method: "POST", headers, body: payload, ...(call.signal !== undefined ? { signal: call.signal } : {}) });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) this.#resolvedAuth = undefined;
      const type = (response.headers.get("x-amzn-errortype") ?? "").split(":")[0];
      throw await modelProviderHttpError(this.id, response, type ? `${type} ` : "");
    }
    return response;
  }

  private streamError(headers: Readonly<Record<string, unknown>>, payload: Uint8Array): Error {
    const type = String(headers[":exception-type"] ?? headers[":error-code"] ?? "error");
    let message = String(headers[":error-message"] ?? "");
    try {
      const parsed = JSON.parse(new TextDecoder().decode(payload)) as JsonObject;
      if (typeof parsed.message === "string") message = parsed.message;
    } catch {
      // the payload is not JSON; keep the header message
    }
    const status = STREAM_EXCEPTION_STATUS[type.toLowerCase()];
    const error = new Error(`Model provider ${this.id} failed: ${status !== undefined ? `${status} ` : ""}${type} ${message}`.trim());
    return status !== undefined ? withStatus(error, status) : error;
  }

  /** The region, read once; a failed read is retried on the next request. */
  private region(): Promise<string> {
    if (this.#resolvedRegion === undefined) {
      const pending = (async () => {
        const region = this.options.region ?? (await resolveAwsRegion(this.environment()));
        if (region === undefined) {
          throw new Error(
            `Model provider ${this.id} has no AWS region: set AWS_REGION, pass region, or set region in the AWS profile.`
          );
        }
        return region;
      })();
      this.#resolvedRegion = pending;
      pending.catch(() => {
        if (this.#resolvedRegion === pending) this.#resolvedRegion = undefined;
      });
    }
    return this.#resolvedRegion;
  }

  /** How requests authenticate, read once; a failed read, or a 401/403 answer, makes the next request read again. */
  private auth(): Promise<BedrockAuth> {
    if (this.#resolvedAuth === undefined) {
      const pending = this.resolveAuth();
      this.#resolvedAuth = pending;
      pending.catch(() => {
        if (this.#resolvedAuth === pending) this.#resolvedAuth = undefined;
      });
    }
    return this.#resolvedAuth;
  }

  private async resolveAuth(): Promise<BedrockAuth> {
    const { credentials, apiKey, profile } = this.options;
    if (typeof credentials === "function") return { kind: "sigv4", credentials: async () => credentials() };
    if (credentials !== undefined) return { kind: "sigv4", credentials: async () => credentials };
    const env = this.environment().env ?? {};
    const bearer = apiKey ?? (profile === undefined ? env.AWS_BEARER_TOKEN_BEDROCK : undefined);
    if (bearer !== undefined && bearer.trim().length > 0) return { kind: "bearer", token: bearer.trim() };
    try {
      const resolved = await resolveAwsCredentials(this.environment());
      return { kind: "sigv4", credentials: async () => resolved };
    } catch (error) {
      throw new Error(`Model provider ${this.id}: ${(error as Error).message} A Bedrock API key in AWS_BEARER_TOKEN_BEDROCK also works.`);
    }
  }

  private environment(): { env?: Readonly<Record<string, string | undefined>>; profile?: string; readFile?: (path: string) => Promise<string | undefined> } {
    const env = this.options.env ?? (typeof process !== "undefined" ? process.env : {});
    return {
      env,
      ...(this.options.profile !== undefined ? { profile: this.options.profile } : {}),
      ...(this.options.readFile !== undefined ? { readFile: this.options.readFile } : {})
    };
  }
}

/**
 * The provider `createProviderFromModel` builds for `bedrock:<model id>`: the id is the whole spec,
 * `apiKey` is sent as a Bedrock API key, and `env` replaces `process.env`.
 */
export function createBedrockProviderFromModel(
  modelSpec: string,
  model: string,
  options: { readonly apiKey?: string; readonly env?: Record<string, string | undefined>; readonly fetch?: typeof fetch } & ModelCallDeadlineOptions
): BedrockConverseProvider {
  return new BedrockConverseProvider({
    id: modelSpec,
    model,
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...modelCallDeadlineOptions(options),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
  });
}

/** HTTP statuses of ConverseStream exceptions, so retry wrappers classify them like HTTP errors. */
const STREAM_EXCEPTION_STATUS: Readonly<Record<string, number>> = {
  throttlingexception: 429,
  servicequotaexceededexception: 429,
  modelnotreadyexception: 429,
  internalserverexception: 500,
  serviceunavailableexception: 503,
  modeltimeoutexception: 408,
  modelstreamerrorexception: 424,
  validationexception: 400,
  accessdeniedexception: 403
};

async function* completion(providerId: string, response: ModelResponse, extra: JsonObject): AsyncIterable<ModelStreamEvent> {
  for (const toolCall of response.toolCalls ?? []) {
    yield { kind: "model.stream.tool_call", toolCall, metadata: { providerId, api: API, ...extra } };
  }
  yield {
    kind: "model.stream.completed",
    response,
    metadata: { providerId, api: API, ...extra, ...(response.usage ? { usage: response.usage as unknown as JsonValue } : {}) }
  };
}

function withStatus(error: Error, status: number): Error {
  return Object.assign(error, { status });
}

const framingAllowance = nativeFramingAllowance;

/**
 * Bedrock models add their own tool-use prompt to a request that declares tools (Nova Pro billed 424 input
 * tokens for one small tool, 50 under the serialized bound), so the bound adds this much on top.
 */
const BEDROCK_TOOL_PROMPT_TOKENS = 400;

/**
 * A copy of `options` whose secrets are not enumerable, so serializing the provider cannot leak them.
 * `env` is hidden too: it is usually `process.env`, which holds the access keys.
 */
/** The event without its guardrail `trace`, which can hold the matched text and the model's output. */
function withoutTrace(event: JsonObject): JsonObject {
  const { trace: _trace, ...rest } = event;
  return rest;
}

function hideSecrets(options: BedrockProviderOptions): BedrockProviderOptions {
  const copy = { ...options } as Record<string, unknown>;
  for (const field of ["apiKey", "credentials", "env"] as const) {
    if (copy[field] === undefined) continue;
    const value = copy[field];
    delete copy[field];
    Object.defineProperty(copy, field, { value, enumerable: false, writable: false, configurable: false });
  }
  return copy as unknown as BedrockProviderOptions;
}

// The dispatch-snapshot masking import is grouped with the value imports above.
// Provider masking imports are kept with the other value imports above.

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { refreshProviderRequestMask } from "./provider-secret-mask.js";

/**
 * The response with the provider's two prompt-cache notes.
 *
 * With `promptCacheTtl: "1h"` every cache point the provider sends carries the one-hour lifetime, so when Bedrock's
 * report gives cache writes but no `cacheDetails` split, every write is reported as a one-hour write
 * (`cacheWrite1hInputTokens`) and a hard spend budget settles it at the one-hour rate.
 *
 * A request that names `promptCache.breakpoints` on a model with no Bedrock prompt caching is sent no point (agents
 * and side calls name breakpoints whatever the route); `metadata.promptCacheSkipped` says so instead of a silent drop; on Nova it is `{ points, reason }` for a named point Nova does not place.
 */
function withPromptCacheNotes(
  response: ModelResponse,
  request: ModelRequest,
  support: ReturnType<typeof bedrockPromptCacheSupport>,
  ttl: "5m" | "1h" | undefined
): ModelResponse {
  const usage = response.usage;
  const writes = usage?.cacheWriteInputTokens ?? 0;
  const unsplitHour = ttl === "1h" && usage !== undefined && writes > 0 && usage.cacheWrite1hInputTokens === undefined;
  const cache = requestPromptCache(request);
  const named: unknown = cache !== undefined && Object.hasOwn(cache, "breakpoints") ? ownField(cache, "breakpoints") : undefined;
  const skipped = support === "none" && Array.isArray(named) && named.length > 0;
  const nova = support === "nova" ? novaSkippedPoints(request) : [];
  if (!unsplitHour && !skipped && nova.length === 0) return response;
  return {
    ...response,
    ...(unsplitHour ? { usage: { ...usage, cacheWrite1hInputTokens: writes } } : {}),
    ...(skipped ? { metadata: { ...response.metadata, promptCacheSkipped: "model-without-prompt-caching" } } : {}),
    ...(nova.length > 0 ? { metadata: { ...response.metadata, promptCacheSkipped: { points: nova, reason: "unsupported_on_model" } } } : {})
  };
}

// Imported last as well, for the same reason.
import { promptCacheBreakpoints, requestPromptCache } from "./prompt-cache.js";
import { ownField } from "./own-fields.js";
import { pathSegment } from "./path-segment.js";

/** The named points Nova does not place where they were named: a tools point, and a message point its newest message cannot take. */
function novaSkippedPoints(request: ModelRequest): ("tools" | "lastMessage")[] {
  const named = promptCacheBreakpoints(request);
  if (!Array.isArray(named)) return [];
  const agent: unknown = Object.hasOwn(request, "agent") ? ownField(request, "agent") : undefined;
  if (agent !== undefined && agent !== null && ownField(agent, "promptCaching") === false) return [];
  const declared = Array.isArray(request.tools) && request.tools.length > 0;
  const skipped: ("tools" | "lastMessage")[] = [];
  if (named.includes("tools") && declared) skipped.push("tools");
  if (named.includes("lastMessage")) {
    const turns = request.messages.filter((message) => message.role !== "system" && message.role !== "developer");
    const newest = turns.at(-1);
    if (newest?.role === "assistant") {
      skipped.push("lastMessage");
    } else if (newest !== undefined && declared) {
      let start = turns.length;
      while (start > 0 && (turns[start - 1]!.role === "user" || turns[start - 1]!.role === "tool")) start -= 1;
      if (turns.slice(start).some((message) => message.role === "tool")) skipped.push("lastMessage");
    }
  }
  return skipped;
}

// Declared last so the lines above keep their numbers (docs cite them).
/**
 * Declares `keepsTurnHints` on a Claude model with prompt caching on: the runtime then keeps a shown turn hint in the
 * transcript, and the Converse body sends it where it was shown (inside the user turn it follows) instead of in
 * `system`, so the cached system, tools and history prefix stays the same from one request to the next.
 */
function declareKeepsTurnHints(provider: BedrockConverseProvider, keeps: boolean): void {
  if (keeps) Object.defineProperty(provider, "keepsTurnHints", { value: true, enumerable: true, configurable: true });
}
import { keepModelFetchOnHost } from "./model-no-send.js";
