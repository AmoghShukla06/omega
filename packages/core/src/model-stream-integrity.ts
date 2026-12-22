/**
 * model-stream-integrity.ts — what a model stream must show before it counts as a whole answer, and the errors
 * an adapter throws when it does not.
 *
 * Every wire ends a complete answer with a terminal signal: Anthropic `message_stop` (or `message_delta` with a
 * `stop_reason`), Chat Completions a `finish_reason` or `[DONE]`, Responses `response.completed`, Gemini a
 * candidate's `finishReason` (or `promptFeedback.blockReason`), Ollama a line with `done: true`, Cohere
 * `message-end`, Bedrock ConverseStream `messageStop`. A stream that reaches end of file without it was cut (a
 * dropped connection, a proxy timeout, a vendor that died part-way), and the text so far is a fragment. An adapter
 * throws {@link ModelStreamInterruptedError} instead of returning that fragment, so the run fails with a typed
 * error, `model.stream.failed` reaches the trace, and a `modelRouter` falls back to its next route.
 *
 * A vendor's documented mid-stream error event (Anthropic `event: error`, a Gemini or OpenRouter `{ error }`
 * chunk) is thrown as a {@link ModelProviderHttpError} with the status it names, so a refusal (`overloaded_error`
 * is a 529, `rate_limit_error` a 429) is sent again by the default retry when nothing had reached the caller yet.
 *
 * This file imports nothing from `models.ts`, which imports it.
 */
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { maskKnownCredentialValues } from "./provider-secret-mask.js";

/** The `code` of {@link ModelStreamInterruptedError}. */
export const MODEL_STREAM_INTERRUPTED_ERROR_CODE = "MODEL_STREAM_INTERRUPTED" as const;

/** Structured metadata attached to a {@link ModelStreamInterruptedError}. */
export interface ModelStreamInterruptedDetails {
  /** Number of wire SSE events/frames received before the stream stopped. */
  readonly eventsReceived?: number;
  /** Number of raw stream bytes decoded before the stream stopped. */
  readonly bytesReceived?: number;
  /** True when an active stream failed due to a socket/transport cut rather than clean EOF without terminal signal. */
  readonly transportCut?: boolean;
  /** Underlying transport/stream error that interrupted the stream. */
  readonly cause?: unknown;
}

/**
 * A model stream ended before the wire's terminal event, so what it sent is not a whole answer.
 *
 * It is not marked replay-safe: the vendor may already have billed the work. A retry wrapper can replace a
 * reasoning-only stream once, or retry an interruption before output with `isAdditionalReplaySafe:
 * isModelStreamInterruptedError`. Either may incur a second charge. Text or tool calls prevent replay. A
 * `modelRouter` falls back on it like on any route error.
 */
export class ModelStreamInterruptedError extends Error {
  /** Always `MODEL_STREAM_INTERRUPTED`. */
  readonly code = MODEL_STREAM_INTERRUPTED_ERROR_CODE;
  /** The provider whose stream was cut. */
  readonly providerId: string;
  /** The wire the provider speaks, such as `anthropic.messages`. */
  readonly api: string;
  /** The terminal signal that never arrived, such as `message_stop`. */
  readonly expected: string;
  /** Number of wire SSE events received before the cut, when known. */
  readonly eventsReceived?: number;
  /** Number of raw payload bytes received before the cut, when known. */
  readonly bytesReceived?: number;
  /** True when the failure came from a mid-stream transport/socket error. */
  readonly transportCut?: boolean;

  /** `message` replaces the default one, which names the provider, the wire and the missing signal. */
  constructor(
    providerId: string,
    api: string,
    expected: string,
    message?: string,
    details?: ModelStreamInterruptedDetails
  ) {
    super(
      message ?? `Model provider ${providerId} stream ended before ${expected} (${api}): the answer is incomplete.`,
      details?.cause !== undefined ? { cause: details.cause } : undefined
    );
    this.name = "ModelStreamInterruptedError";
    this.providerId = providerId;
    this.api = api;
    this.expected = expected;
    if (details?.eventsReceived !== undefined) this.eventsReceived = details.eventsReceived;
    if (details?.bytesReceived !== undefined) this.bytesReceived = details.bytesReceived;
    if (details?.transportCut !== undefined) this.transportCut = details.transportCut;
  }
}

/** True for a {@link ModelStreamInterruptedError}, also one from another copy of `@omega/core` (matched by `code`). */
export function isModelStreamInterruptedError(error: unknown): boolean {
  return error instanceof ModelStreamInterruptedError
    || (error instanceof Error && (error as { code?: unknown }).code === MODEL_STREAM_INTERRUPTED_ERROR_CODE);
}

const STREAM_CUT_ABORT_CODES = new Set(["ABORT_ERR", "ERR_ABORTED", "UND_ERR_ABORTED"]);
const STREAM_CUT_TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT", "TIMEOUT_ERR"]);
const STREAM_CUT_TRANSPORT_CODES = new Set([
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ERR_SOCKET_CLOSED",
  "ERR_STREAM_PREMATURE_CLOSE"
]);

function readOwnDescriptorValue(obj: unknown, key: string): unknown {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) return undefined;
  let holder: object | null = obj;
  for (let depth = 0; holder !== null && depth < 16; depth += 1) {
    const desc = Object.getOwnPropertyDescriptor(holder, key);
    if (desc !== undefined) return Object.hasOwn(desc, "value") ? desc.value : undefined;
    holder = Object.getPrototypeOf(holder);
  }
  return undefined;
}

/**
 * True when `error` (or its causal chain) represents a mid-stream transport/socket interruption (`undici`
 * `terminated`, `UND_ERR_SOCKET`, `ECONNRESET`, `ECONNABORTED`, `EPIPE`, `ERR_STREAM_PREMATURE_CLOSE`,
 * `ERR_HTTP2_*`, `premature close`, `socket hang up`, `other side closed`), excluding aborts, timeouts, and HTTP errors.
 */
export function isStreamTransportCutError(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new WeakSet<object>();
  let cutMatch = false;
  while (pending.length > 0) {
    const entry = pending.shift();
    if (entry !== null && typeof entry === "object") {
      if (seen.has(entry)) continue;
      seen.add(entry);
    }
    const name = readOwnDescriptorValue(entry, "name");
    if (name === "AbortError" || name === "TimeoutError") return false;
    const rawCode = readOwnDescriptorValue(entry, "code");
    if (typeof rawCode === "string") {
      const code = rawCode.toUpperCase();
      if (STREAM_CUT_ABORT_CODES.has(code) || STREAM_CUT_TIMEOUT_CODES.has(code)) return false;
      if (STREAM_CUT_TRANSPORT_CODES.has(code) || code.startsWith("ERR_HTTP2_")) cutMatch = true;
    }
    for (const statusField of ["status", "statusCode", "httpStatus"]) {
      const val = readOwnDescriptorValue(entry, statusField);
      if (typeof val === "number" && Number.isInteger(val) && val >= 100 && val <= 599) return false;
    }
    if (entry instanceof DOMException && rawCode === DOMException.TIMEOUT_ERR) return false;
    const message = typeof entry === "string" ? entry : readOwnDescriptorValue(entry, "message");
    if (typeof message === "string") {
      if (entry instanceof TypeError && (message === "terminated" || /fetch failed/i.test(message))) cutMatch = true;
      else if (/premature close|socket hang ?up|other side closed|econnreset|\bepipe\b/i.test(message)) cutMatch = true;
    }
    if (entry !== null && (typeof entry === "object" || typeof entry === "function")) {
      const cause = readOwnDescriptorValue(entry, "cause");
      if (cause !== undefined) pending.push(cause);
      const errors = readOwnDescriptorValue(entry, "errors");
      if (Array.isArray(errors)) pending.push(...errors);
    }
  }
  return cutMatch;
}

/**
 * The HTTP status Anthropic gives each error `type` (https://platform.claude.com/docs/en/api/errors). A streamed
 * `event: error` carries only the type; "`overloaded_error`, which would normally correspond to an HTTP 529 in a
 * non-streaming context".
 */
const ANTHROPIC_ERROR_STATUS: Readonly<Record<string, number>> = Object.freeze({
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 529
});

/** The error an Anthropic Messages stream's `event: error` stands for, with the status its `type` maps to (500 when unknown). */
export function anthropicStreamError(providerId: string, event: Readonly<Record<string, unknown>>): ModelProviderHttpError {
  const error = event.error !== null && typeof event.error === "object" ? (event.error as Record<string, unknown>) : {};
  const type = typeof error.type === "string" ? error.type : "";
  const status = ANTHROPIC_ERROR_STATUS[type] ?? 500;
  return new ModelProviderHttpError(`Model provider ${providerId} failed: ${status} ${JSON.stringify(event)}`, status);
}

/**
 * The HTTP status each documented OpenAI error `code` stands for. A Responses stream's `error` event carries the
 * code but no status; an undocumented code maps to 500.
 */
const RESPONSES_ERROR_STATUS: Readonly<Record<string, number>> = Object.freeze({
  invalid_request_error: 400,
  invalid_prompt: 400,
  invalid_value: 400,
  context_length_exceeded: 400,
  invalid_api_key: 401,
  authentication_error: 401,
  insufficient_quota: 429,
  rate_limit_exceeded: 429,
  server_error: 500,
  vector_store_timeout: 500,
  service_unavailable: 503,
  overloaded: 503
});

/** The longest provider message a Responses stream error carries. */
const RESPONSES_ERROR_MESSAGE_LIMIT = 500;

/**
 * The error a Responses stream's `error` event stands for: a {@link ModelProviderHttpError} with the status the event's
 * `code` maps to (500 when absent or unknown), so the default retry treats a `rate_limit_exceeded` like a 429. The
 * message holds the code (a plain `[a-z0-9_.-]` name, else dropped) and the provider's own message, not the event's
 * `param` or any other field. The Responses wire is not retried once text has reached the caller.
 */
export function responsesStreamError(
  event: Readonly<Record<string, unknown>>,
  maskDiagnostic: (text: string) => string = maskKnownCredentialValues
): ModelProviderHttpError & { readonly providerCode?: string } {
  const nested = event.error !== null && typeof event.error === "object" ? (event.error as Record<string, unknown>) : {};
  const rawCode = typeof event.code === "string" ? event.code : typeof nested.code === "string" ? nested.code : undefined;
  const code = rawCode !== undefined && /^[a-z0-9_.-]{1,64}$/i.test(rawCode) ? rawCode : undefined;
  const rawMessage = typeof event.message === "string" ? event.message : typeof nested.message === "string" ? nested.message : undefined;
  const status = (code !== undefined ? RESPONSES_ERROR_STATUS[code.toLowerCase()] : undefined) ?? 500;
  let text: string;
  try {
    text = rawMessage === undefined ? "" : maskDiagnostic(rawMessage).slice(0, RESPONSES_ERROR_MESSAGE_LIMIT);
  } catch {
    text = "[diagnostic withheld]";
  }
  const message = `Responses stream error: ${status}${code !== undefined ? ` ${code}` : ""}${text !== "" ? ` ${text}` : ""}`;
  const error = new ModelProviderHttpError(message, status);
  if (code !== undefined) Object.defineProperty(error, "providerCode", { value: code, enumerable: false });
  return error as ModelProviderHttpError & { readonly providerCode?: string };
}

/**
 * The HTTP status a mid-stream `{ error }` object names, read from `status_code`, then `code`, then `status`
 * (a number or a numeric string between 100 and 599), else `fallback`. OpenRouter puts it in `code`, Groq in
 * `status_code`, Gemini in `code` (with the gRPC name in `status`).
 */
export function streamErrorStatus(error: Readonly<Record<string, unknown>>, fallback = 500): number {
  for (const field of ["status_code", "code", "status"] as const) {
    const value = error[field];
    const number = typeof value === "number" ? value : typeof value === "string" && /^\d{3}$/.test(value.trim()) ? Number(value) : Number.NaN;
    if (Number.isInteger(number) && number >= 100 && number <= 599) return number;
  }
  return fallback;
}

/** The error for a mid-stream `{ error }` chunk: the vendor's chunk as the body, its status as {@link streamErrorStatus} reads it. */
export function streamErrorChunk(
  providerId: string,
  chunk: Readonly<Record<string, unknown>>,
  maskDiagnostic: (text: string) => string = maskKnownCredentialValues
): ModelProviderHttpError {
  const error = chunk.error !== null && typeof chunk.error === "object" ? (chunk.error as Record<string, unknown>) : {};
  const status = streamErrorStatus(error);
  let message: string;
  try {
    // Mask leaves and keys before serialization adds another JSON escape layer. These are
    // diagnostic-only bytes: neither status extraction nor the original chunk is changed.
    const diagnostic = JSON.stringify(maskStreamErrorDiagnostic(chunk, maskDiagnostic));
    message = maskDiagnostic(`Model provider ${providerId} failed: ${status} ${diagnostic}`);
  } catch {
    // A masking refusal must not replace the typed status or keep the source failure as cause.
    message = `Model provider failed: ${status} [diagnostic withheld].`;
  }
  return new ModelProviderHttpError(message, status);
}

function maskStreamErrorDiagnostic(value: unknown, mask: (text: string) => string, depth = 0): unknown {
  if (depth >= 32) return "[diagnostic depth omitted]";
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((item) => maskStreamErrorDiagnostic(item, mask, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value)) out[mask(key)] = maskStreamErrorDiagnostic(item, mask, depth + 1);
    return out;
  }
  return value;
}
