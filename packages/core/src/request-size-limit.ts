/**
 * Request size limits of a model route: the most bytes one request body may carry, and the refusals a route answers
 * when a request is too large for it.
 *
 * A relay in front of a model often caps the request body. On a Terminal-Bench run through the one-key relay, requests
 * reached about 108,000 to 130,000 tokens, passed the relay's 2 MiB body limit, and the run ended at "Model provider
 * failed: 413". A 413 is not transient, so the transport retry does not send the same body again. The context-overflow
 * guard (context-overflow-guard.ts) keeps each request under the route's body limit before it is sent, and answers a
 * 413 or a `context_length_exceeded` refusal with one cut and one more send: a new, smaller request, not a replay.
 */
import { contextOverflowRejection } from "./context-overflow-rejection.js";
import { traceEvent } from "./tracing.js";
import type { ContextOverflowTrim } from "./context-overflow-guard.js";
import type { Message, ModelProvider, TraceEvent } from "./types.js";

/**
 * The request-body limit the one-key gateway route gets when it declares none: 1.8 MiB, a margin under the relay's
 * 2 MiB body limit for the difference between the estimate and the bytes on the wire.
 */
export const ONE_KEY_REQUEST_BODY_LIMIT_BYTES = 1_887_436;

/** Why a request was cut or refused for its size: its body passed the route's byte limit, or its tokens the model's window. */
export type RequestLimitCause = "body_too_large" | "context_length";

/**
 * The route's request-body limit in bytes: `override` when it is a number (`false` turns the limit off), else the
 * route's declared `limits.requestBodyBytes`, else 1.8 MiB on the one-key gateway route (`billingSource` `managed`),
 * else none. A route without a limit is not measured in bytes.
 */
export function routeRequestBodyLimitBytes(
  provider: Pick<ModelProvider, "limits" | "billingSource"> | undefined,
  override?: number | false
): number | undefined {
  if (override === false) return undefined;
  if (override !== undefined) return checkRequestBodyLimitBytes(override);
  const declared = provider?.limits?.requestBodyBytes?.value;
  if (declared !== undefined && Number.isSafeInteger(declared) && declared > 0) return declared;
  return provider?.billingSource === "managed" ? ONE_KEY_REQUEST_BODY_LIMIT_BYTES : undefined;
}

/** The request-body limits a run may set: a positive whole number of bytes. */
export function checkRequestBodyLimitBytes(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < MIN_REQUEST_BODY_LIMIT_BYTES) {
    throw new RangeError(`requestBodyLimitBytes must be a whole number of bytes of at least ${MIN_REQUEST_BODY_LIMIT_BYTES}, or false, got ${String(value)}.`);
  }
  return value;
}

/**
 * The UTF-8 bytes of a Chat Completions body that carries `messages` and `tools`: each message as the wire spells it
 * (call arguments as a JSON string inside the JSON), the tool schemas, and a set allowance for the model name and
 * the sampling fields. An estimate: a route's own body differs by a few hundred bytes, and the limit keeps a margin.
 */
export function estimateRequestBodyBytes(messages: readonly Message[], tools: readonly unknown[] = []): number {
  let bytes = REQUEST_ENVELOPE_BYTES + utf8Bytes(JSON.stringify(tools));
  for (const message of messages) bytes += messageBodyBytes(message);
  return bytes;
}

/** The UTF-8 bytes `message` adds to a Chat Completions body, comma included. */
export function messageBodyBytes(message: Message): number {
  const calls = message.toolCalls?.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } }));
  return 1 + utf8Bytes(JSON.stringify({
    role: message.role,
    content: message.content,
    ...(message.name !== undefined ? { name: message.name } : {}),
    ...(message.toolCallId !== undefined ? { tool_call_id: message.toolCallId } : {}),
    ...(calls !== undefined && calls.length > 0 ? { tool_calls: calls } : {})
  }));
}

/**
 * A refusal of a request for its size: HTTP 413 (`body_too_large`), or a context-length refusal (`context_length`) on
 * the Chat Completions, Responses or Anthropic routes: the `context_length_exceeded` code, "maximum context length",
 * "prompt is too long" or "context window". Undefined for any other failure. A refusal that states the model's window
 * is read by context-overflow-rejection.ts; this one also covers a refusal that states no number.
 */
export function requestLimitRefusal(error: unknown): { readonly cause: RequestLimitCause; readonly status?: number } | undefined {
  // Only an Error's own data fields are read: a getter, a proxy trap or a `toString` of a failure is not run here.
  if (!(error instanceof Error)) return undefined;
  const { status, text } = refusalFields(error);
  if (status === 413) return { cause: "body_too_large", status };
  if (status !== undefined && status !== 400 && status !== 422) return undefined;
  if (CONTEXT_LENGTH_REFUSAL.test(text)) return { cause: "context_length", ...(status !== undefined ? { status } : {}) };
  return undefined;
}

/**
 * Whether `error` is a size refusal that states no limit: a 413, or a context-length refusal that names no window. A
 * request carrying tool-result media that gets one is sent once more with the media as notes, not cut.
 */
export function unstatedLimitRefusal(error: unknown): boolean {
  return requestLimitRefusal(error) !== undefined && contextOverflowRejection(error) === undefined;
}

/** What a {@link ModelRequestTooLargeError} names: the request's size and the limit it passed. */
export interface ModelRequestTooLargeDetails {
  readonly providerId: string;
  readonly reason: RequestLimitCause;
  /** The request's estimated body bytes. */
  readonly bytes: number;
  /** The route's request-body limit in bytes, when one is known. */
  readonly limitBytes?: number;
  /** The request's estimated input tokens. */
  readonly tokens?: number;
  /** The model's window in tokens, when one is known. */
  readonly limitTokens?: number;
  /** The HTTP status of the route's refusal, when the route refused the request. */
  readonly status?: number;
}

/**
 * A model request too large for its route: over the request-body limit or the model's window after the run's own
 * work was cut as far as it can be, or refused again for its size after one cut and one more send. It names the size
 * and the limit; the route's refusal, when there is one, is its `cause`.
 */
export class ModelRequestTooLargeError extends Error {
  readonly code = "OMEGA_MODEL_REQUEST_TOO_LARGE" as const;
  readonly providerId: string;
  readonly reason: RequestLimitCause;
  readonly bytes: number;
  readonly limitBytes?: number;
  readonly tokens?: number;
  readonly limitTokens?: number;
  readonly status?: number;

  constructor(details: ModelRequestTooLargeDetails, options: { readonly cause?: unknown } = {}) {
    super(tooLargeMessage(details), options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ModelRequestTooLargeError";
    this.providerId = details.providerId;
    this.reason = details.reason;
    this.bytes = details.bytes;
    if (details.limitBytes !== undefined) this.limitBytes = details.limitBytes;
    if (details.tokens !== undefined) this.tokens = details.tokens;
    if (details.limitTokens !== undefined) this.limitTokens = details.limitTokens;
    if (details.status !== undefined) this.status = details.status;
  }
}

/**
 * The `model.context_compacted_for_limit` trace event of a cut for a size limit: on the run (`runId`) and its step
 * (`turn`), with the cause (`body_too_large` or `context_length`), the trigger (`estimate`: cut before sending;
 * `provider_rejection`: cut after the route refused the request, and sent once more), the HTTP status of that refusal,
 * the request's estimated body bytes and tokens before and after the cut, and the limits the cut kept it under.
 */
export function limitCompactionTraceEvent(
  traceId: string, runId: string, turn: number, trigger: "estimate" | "provider_rejection", trim: ContextOverflowTrim
): TraceEvent {
  return traceEvent(traceId, runId, "model.context_compacted_for_limit", {
    turn,
    cause: trim.cause ?? "context_length",
    trigger,
    ...(trim.status !== undefined ? { status: trim.status } : {}),
    ...(trim.bytes !== undefined ? { bytes: trim.bytes } : {}),
    ...(trim.bytesAfter !== undefined ? { bytesAfter: trim.bytesAfter } : {}),
    ...(trim.limitBytes !== undefined ? { limitBytes: trim.limitBytes } : {}),
    tokens: trim.estimatedTokens,
    tokensAfter: trim.estimatedTokensAfter,
    ...(trim.limitTokens !== undefined ? { limitTokens: trim.limitTokens } : {}),
    ...(trim.limitSource !== undefined ? { limitSource: trim.limitSource } : {}),
    receipted: trim.receipted,
    dropped: trim.dropped,
    fits: trim.fits
  });
}

function tooLargeMessage(details: ModelRequestTooLargeDetails): string {
  const parts = [`Model request to ${details.providerId} is too large: ${details.bytes} bytes`];
  if (details.limitBytes !== undefined) parts.push(`over the route's ${details.limitBytes}-byte limit`);
  if (details.tokens !== undefined) {
    parts.push(details.limitTokens !== undefined
      ? `${details.tokens} estimated tokens against a ${details.limitTokens}-token window`
      : `${details.tokens} estimated tokens`);
  }
  const refused = details.status !== undefined ? ` The route refused it with HTTP ${details.status}` : " The route refused it";
  const cause = details.reason === "body_too_large" ? " for its body size." : " for its context length.";
  return `${parts.join(", ")}.${refused}${cause} The run's own tool results and turns were cut as far as they can be; the system prompt, the history, the input and the newest turn are kept.`;
}

/** The HTTP status and the message and code text of `error` and its causes, from own data fields only. */
function refusalFields(error: Error): { readonly status: number | undefined; readonly text: string } {
  const parts: string[] = [];
  let status: number | undefined;
  let entry: unknown = error;
  for (let depth = 0; depth < 8 && entry !== null && typeof entry === "object"; depth += 1) {
    const message = dataField(entry, "message");
    if (typeof message === "string") parts.push(message);
    const code = dataField(entry, "code");
    if (typeof code === "string") parts.push(code);
    for (const key of ["status", "statusCode", "httpStatus"]) {
      const value = dataField(entry, key);
      if (status === undefined && typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) status = value;
    }
    entry = dataField(entry, "cause");
  }
  return { status, text: parts.join("\n") };
}

/** An own data field of `value`, without running a getter or a proxy trap that throws. */
function dataField(value: object, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function utf8Bytes(text: string | undefined): number {
  return text === undefined ? 0 : Buffer.byteLength(text, "utf8");
}

/** A context-length refusal as the Chat Completions, Responses and Anthropic routes word it, number or not. */
const CONTEXT_LENGTH_REFUSAL = /context_length_exceeded|maximum context length|prompt is too long|exceeds the context window|context window exceeded|model_context_window_exceeded|input is too long|input too long|request is too large for the model|too many input tokens/i;
/** The model name, `stream`, sampling and option fields a body carries besides its messages and tools. */
const REQUEST_ENVELOPE_BYTES = 512;
/** A smaller limit leaves no room for a system prompt and one turn. */
const MIN_REQUEST_BODY_LIMIT_BYTES = 1_024;
