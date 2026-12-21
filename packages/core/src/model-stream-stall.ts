/**
 * model-stream-stall.ts — the stream-idle guard of one streaming model call: its two limits, the status line its
 * one automatic retry shows, and the error a second stall fails the call with.
 *
 * - `firstByteTimeoutMs` (default 60,000 ms): the streaming call is aborted when no byte of the answer body has
 *   arrived this long after the request was sent (headers alone do not count).
 * - `streamIdleTimeoutMs` (default 180,000 ms): the streaming call is aborted when the body has sent nothing for this
 *   long while the provider waits on it. A stream that keeps sending bytes, however slowly, is not a stall.
 *
 * Either limit takes its value from the provider option, else from `OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS` /
 * `OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS` in the process environment, else the default; 0 turns it off. Only the
 * streaming path of each HTTP provider applies them (see `modelCall` in model-call-deadline.ts); a non-streaming
 * `generate()` keeps the `timeoutMs` idle limit alone.
 *
 * The first stall of a call is retried once (`createRetryingModelProvider`, model-retry.ts), with
 * {@link MODEL_STREAM_STALL_RETRY_STATUS} on the run's status path; a second stall fails the call with
 * {@link ModelStreamStalledError}, whose `code`, `kind`, `cause`, `next` and `retryable` fields are Core's refusal
 * envelope ({@link RefusalEnvelope}, built by `refusalRecord`). A stall is a failure, not a refusal: the error is not
 * registered as one of Core's refusals, so the run ends `failed` with these fields as its cause.
 *
 * This file imports nothing from `models.ts` or `model-retry.ts`, which import it.
 */

import { refusalRecord, type RefusalEnvelope } from "./refusal-envelope.js";

/** The `code` of {@link ModelStreamStalledError}. */
export const MODEL_STREAM_STALLED_ERROR_CODE = "MODEL_STREAM_STALLED" as const;

/** Default `streamIdleTimeoutMs`: 180 seconds (3 minutes) of silence inside a streaming answer. */
export const DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS = 180_000;

/** Local/self-hosted `streamIdleTimeoutMs`: 300 seconds of silence inside a streaming answer. */
export const DEFAULT_LOCAL_MODEL_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** Default `firstByteTimeoutMs`: 60 seconds from the request to the first byte of a model answer. */
export const DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS = 60_000;

/** Local/self-hosted `firstByteTimeoutMs`: 300 seconds for cold model loading and prompt processing. */
export const DEFAULT_LOCAL_MODEL_FIRST_BYTE_TIMEOUT_MS = 300_000;

/** The environment variable that sets `streamIdleTimeoutMs` when the provider option is absent. */
export const MODEL_STREAM_IDLE_TIMEOUT_ENV = "OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS" as const;

/** The environment variable that sets `firstByteTimeoutMs` when the provider option is absent. */
export const MODEL_FIRST_BYTE_TIMEOUT_ENV = "OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS" as const;

/** The status line a host shows while a stalled stream is sent again. */
export const MODEL_STREAM_STALL_RETRY_STATUS = "Model stream stalled; retrying (1/1)…" as const;

/** Which limit a stalled stream hit. */
export type ModelStreamStallPhase = "first-byte" | "idle";

/** Core's refusal envelope as a stalled call carries it as its cause: a {@link RefusalEnvelope} with these field values. */
export interface ModelStreamStalledEnvelope extends RefusalEnvelope {
  /** The value `MODEL_STREAM_STALLED`. */
  readonly code: typeof MODEL_STREAM_STALLED_ERROR_CODE;
  /** The value `limit`: a client-side limit ended the call. */
  readonly kind: "limit";
  /** Which provider stalled, at which limit, after how long, and how many attempts. No URL, credential or token; scrubbed as every envelope's cause. */
  readonly cause: string;
  /** What to try: send the turn again, pick another model, or raise the limit (its option and environment variable). */
  readonly next: string;
  /** The value `true`: the same call can succeed when sent again. */
  readonly retryable: true;
}

/** The limits of one streaming call, in milliseconds; `undefined` when that limit is off. */
export interface ModelStreamStallLimits {
  readonly firstByteMs: number | undefined;
  readonly idleMs: number | undefined;
}

/** Route facts that affect the defaults without changing explicit options or environment overrides. */
export interface ModelStreamStallRouteOptions {
  /** A native or explicitly configured local/self-hosted endpoint. */
  readonly local?: boolean;
}

/** What a stall is reported with. */
export interface ModelStreamStallDetails {
  readonly phase: ModelStreamStallPhase;
  /** The limit that passed, in milliseconds. */
  readonly afterMs: number;
  /** The provider whose stream stalled, when known. */
  readonly providerId?: string;
  /** Attempts made, the retry included (1 or 2). */
  readonly attempts?: number;
}

const MAX_TIMER_MS = 2_147_483_647;

function optionKey(phase: ModelStreamStallPhase): string {
  return phase === "first-byte" ? "firstByteTimeoutMs" : "streamIdleTimeoutMs";
}

function envKey(phase: ModelStreamStallPhase): string {
  return phase === "first-byte" ? MODEL_FIRST_BYTE_TIMEOUT_ENV : MODEL_STREAM_IDLE_TIMEOUT_ENV;
}

/**
 * A provider id safe to print: no URL credentials or query, registered values masked whole BEFORE the cut, at
 * most 200 characters. When the mask refuses (a registered value collides with the placeholder), the fixed "unknown"
 * stands in: the raw id is never returned, so neither the envelope's unscrubbed fallback nor a retry listener sees it.
 */
function safeProviderId(providerId: string | undefined): string | undefined {
  if (providerId === undefined || providerId === "") return undefined;
  const scrubbed = providerId.replace(/\/\/[^/@\s]*@/g, "//").replace(/[?#].*$/s, "");
  let masked: string;
  try {
    masked = maskKnownCredentialValues(scrubbed);
  } catch {
    return "unknown";
  }
  return masked.slice(0, 200);
}

/**
 * Core's envelope for a stall's fields (`refusalRecord`: checked, scrubbed, frozen). The scrub can refuse a text it cannot
 * mask safely (a registered secret value that collides with the mask placeholder); a stall error is built inside the stall
 * timer, so it does not throw then: the same fields, frozen without the scrub. Their parts are a provider id without URL
 * credentials or query, option and variable names, and numbers.
 */
function stalledEnvelope(fields: Omit<ModelStreamStalledEnvelope, "docs">): ModelStreamStalledEnvelope {
  try {
    return refusalRecord(fields) as ModelStreamStalledEnvelope;
  } catch {
    return Object.freeze({ kind: fields.kind, code: fields.code, cause: fields.cause, next: fields.next, retryable: fields.retryable });
  }
}

function seconds(ms: number): string {
  const value = ms / 1000;
  return Number.isInteger(value) ? `${value} s` : `${Number(value.toFixed(3))} s`;
}

/**
 * The error a streaming model call fails with when its stream stalled: first on the attempt that stalled (the retry
 * wrapper sends the call once more), then, after a second stall, as the call's final error. Its own fields are Core's
 * refusal envelope ({@link ModelStreamStalledEnvelope}, from `refusalRecord`); `cause` is that envelope's text, not an `Error`.
 */
export class ModelStreamStalledError extends Error implements ModelStreamStalledEnvelope {
  /** The value `MODEL_STREAM_STALLED`. */
  readonly code = MODEL_STREAM_STALLED_ERROR_CODE;
  /** The value `limit`. */
  readonly kind = "limit" as const;
  /** Which provider stalled, at which limit, after how long. */
  override readonly cause: string;
  /** What to try next, with the option and environment variable of the limit. */
  readonly next: string;
  /** The value `true`. */
  readonly retryable = true as const;
  /** Which limit passed: `first-byte` or `idle`. */
  readonly phase: ModelStreamStallPhase;
  /** The limit that passed, in milliseconds. */
  readonly afterMs: number;
  /** The provider whose stream stalled, when known. */
  readonly providerId: string | undefined;
  /** Attempts made, the retry included. */
  readonly attempts: number;
  readonly #envelope: ModelStreamStalledEnvelope;

  constructor(details: ModelStreamStallDetails) {
    const providerId = safeProviderId(details.providerId);
    const attempts = details.attempts ?? 1;
    const who = providerId !== undefined ? `Model provider ${providerId}` : "The model provider";
    const what = details.phase === "first-byte"
      ? `sent no first byte of its streamed answer within ${seconds(details.afterMs)}`
      : `sent nothing for ${seconds(details.afterMs)} in the middle of its streamed answer`;
    const fields = {
      kind: "limit", code: MODEL_STREAM_STALLED_ERROR_CODE, retryable: true,
      cause: `${who} ${what} (${optionKey(details.phase)}${attempts > 1 ? `; ${attempts} attempts, each stalled` : ""}).`,
      next: `Send the turn again, or pick another model. To wait longer, raise ${optionKey(details.phase)} on the provider or set ${envKey(details.phase)} (milliseconds; 0 turns the limit off).`
    } as const;
    const envelope = stalledEnvelope(fields);
    super(`Model stream stalled: ${envelope.cause} ${envelope.next}`);
    this.name = "ModelStreamStalledError";
    this.#envelope = envelope;
    this.cause = envelope.cause;
    this.next = envelope.next;
    this.phase = details.phase;
    this.afterMs = details.afterMs;
    this.providerId = providerId;
    this.attempts = attempts;
    // After the retry, the stall is the call's final answer: a whole-turn retry (`omega chat`) or another retry
    // wrapper reads this mark (`isModelTransportFinal`, model-retry.ts) and does not send the call a third time.
    if (attempts >= 2) Object.defineProperty(this, "transportRetryFinal", { value: true, enumerable: false, configurable: true });
  }

  /** Core's refusal envelope alone (frozen). */
  envelope(): ModelStreamStalledEnvelope {
    return this.#envelope;
  }

  /** The envelope fields with the message, so a serialized run error keeps them. */
  toJSON(): ModelStreamStalledEnvelope & { readonly name: string; readonly message: string } {
    return { name: this.name, message: this.message, ...this.envelope() };
  }
}

/** True for a {@link ModelStreamStalledError}, also one from another copy of `@omega/core` (matched by `code`). */
export function isModelStreamStalledError(error: unknown): error is ModelStreamStalledError {
  if (error instanceof ModelStreamStalledError) return true;
  if (!(error instanceof Error)) return false;
  try {
    return (error as { code?: unknown }).code === MODEL_STREAM_STALLED_ERROR_CODE;
  } catch {
    return false;
  }
}

/** The first {@link ModelStreamStalledError} on `error` or its `cause` links, if any. */
export function modelStreamStalledErrorOf(error: unknown): ModelStreamStalledError | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    if (isModelStreamStalledError(current)) return current;
    seen.add(current);
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Core's refusal envelope of a stalled call, read from `error` or its `cause` links. */
export function modelStreamStalledEnvelopeOf(error: unknown): ModelStreamStalledEnvelope | undefined {
  const stalled = modelStreamStalledErrorOf(error);
  if (stalled === undefined) return undefined;
  if (stalled instanceof ModelStreamStalledError) return stalled.envelope();
  // Another copy of `@omega/core`: its fields, through this copy's envelope constructor.
  const other: { readonly cause?: unknown; readonly next?: unknown } = stalled;
  try {
    return refusalRecord({ kind: "limit", code: MODEL_STREAM_STALLED_ERROR_CODE, cause: String(other.cause), next: String(other.next), retryable: true }) as ModelStreamStalledEnvelope;
  } catch {
    return undefined;
  }
}

/** The stall limit options a provider takes (also on `ModelCallDeadlineOptions`). */
export interface ModelStreamStallOptions {
  /**
   * The first-byte limit of a streaming call, in milliseconds: the call is aborted when no byte of the answer body
   * has arrived this long after the request was sent. 0 or less turns it off.
   *
   * @default 60000 for hosted routes, 300000 for local/self-hosted routes
   */
  readonly firstByteTimeoutMs?: number;
  /**
   * The idle limit inside a streaming answer, in milliseconds: the call is aborted when the body has sent nothing
   * for this long. A stream that keeps sending bytes is not cut. 0 or less turns it off.
   *
   * @default 180000 for hosted routes, 300000 for local/self-hosted routes
   */
  readonly streamIdleTimeoutMs?: number;
}

function isPrivateModelIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/u.test(part))) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const first = octets[0]!;
  const second = octets[1]!;
  return first === 10
    || first === 127
    || first === 169 && second === 254
    || first === 192 && second === 168
    || first === 172 && second >= 16 && second <= 31;
}

function isPrivateModelIpv6(host: string): boolean {
  const normalized = host.split("%", 1)[0]!;
  if (normalized === "::" || normalized === "::1") return true;
  // fc00::/7 is IPv6 unique-local, and fe80::/10 is link-local.
  if (/^(?:f[cd]|fe[89ab])/iu.test(normalized)) return true;
  const mapped = /^::ffff:(\d+(?:\.\d+){3})$/iu.exec(normalized)?.[1];
  if (mapped !== undefined) return isPrivateModelIpv4(mapped);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/iu.exec(normalized);
  if (mappedHex === undefined || mappedHex === null) return false;
  const first = Number.parseInt(mappedHex[1]!, 16);
  const second = Number.parseInt(mappedHex[2]!, 16);
  return isPrivateModelIpv4(`${first >>> 8}.${first & 255}.${second >>> 8}.${second & 255}`);
}

/** True for loopback, private/link-local and `.local` model-server URLs. */
export function isLocalModelBaseUrl(value: string): boolean {
  try {
    const host = new URL(value.trim()).hostname.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "0.0.0.0") return true;
    return host.includes(":") ? isPrivateModelIpv6(host) : isPrivateModelIpv4(host);
  } catch {
    return false;
  }
}

/** Ollama Cloud is hosted; every other Ollama endpoint is treated as self-hosted for timeout defaults. */
export function isHostedOllamaBaseUrl(value: string): boolean {
  try {
    const host = new URL(value.trim()).hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    return host === "ollama.com" || host.endsWith(".ollama.com");
  } catch {
    return false;
  }
}

function envMs(name: string): number | undefined {
  const env = typeof process !== "undefined" ? process.env : undefined;
  const raw = env?.[name]?.trim();
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function limitMs(value: number | undefined, fallback: number): number | undefined {
  const chosen = typeof value === "number" && !Number.isNaN(value) ? value : fallback;
  return Number.isFinite(chosen) && chosen > 0 ? Math.min(chosen, MAX_TIMER_MS) : undefined;
}

/** The limits a streaming call runs under: the option, then the environment, then the route default. */
export function resolveModelStreamStallLimits(
  options: ModelStreamStallOptions = {},
  route: ModelStreamStallRouteOptions = {}
): ModelStreamStallLimits {
  const local = route.local === true;
  return {
    firstByteMs: limitMs(
      options.firstByteTimeoutMs ?? envMs(MODEL_FIRST_BYTE_TIMEOUT_ENV) ?? envMs("OMEGA_FIRST_BYTE_TIMEOUT_MS"),
      local ? DEFAULT_LOCAL_MODEL_FIRST_BYTE_TIMEOUT_MS : DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS
    ),
    idleMs: limitMs(
      options.streamIdleTimeoutMs ?? envMs(MODEL_STREAM_IDLE_TIMEOUT_ENV) ?? envMs("OMEGA_STREAM_IDLE_TIMEOUT_MS"),
      local ? DEFAULT_LOCAL_MODEL_STREAM_IDLE_TIMEOUT_MS : DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS
    )
  };
}

/**
 * The status line a model-stream event carries for a stalled stream that is being sent again, or `undefined`. The
 * retry wrapper puts it on the `model.stream.retracted` event that withdraws the stalled attempt's draft
 * (`metadata.status`, with `metadata.code` set to `MODEL_STREAM_STALLED`), so every host that receives model-stream
 * events can show it.
 */
export function modelStreamStallStatusOf(event: unknown): string | undefined {
  const own = (value: unknown, key: string): unknown =>
    value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
  if (own(event, "kind") !== "model.stream.retracted") return undefined;
  const metadata = own(event, "metadata");
  const status = own(metadata, "status");
  return own(metadata, "code") === MODEL_STREAM_STALLED_ERROR_CODE && typeof status === "string" && status !== "" ? status : undefined;
}

/** What a stall-retry listener receives when a stalled stream is sent once more. */
export interface ModelStreamStallRetryNotice {
  /** The status line to show: {@link MODEL_STREAM_STALL_RETRY_STATUS}. */
  readonly status: typeof MODEL_STREAM_STALL_RETRY_STATUS;
  /** The provider whose stream stalled. */
  readonly providerId: string;
  readonly phase: ModelStreamStallPhase;
  /** The limit that passed, in milliseconds. */
  readonly afterMs: number;
}

const stallRetryListeners = new Set<(notice: ModelStreamStallRetryNotice) => void>();

/**
 * Calls `listener` each time a stalled model stream in this process is sent once more, alongside the
 * `model.stream.retracted` event that carries the same status line. For a host that shows status without reading
 * model-stream events (`omega run` prints it on stderr). Returns the function that removes the listener. A listener
 * that throws is ignored.
 */
export function onModelStreamStallRetry(listener: (notice: ModelStreamStallRetryNotice) => void): () => void {
  stallRetryListeners.add(listener);
  return () => {
    stallRetryListeners.delete(listener);
  };
}

/** @internal Tells the listeners a stalled stream is being sent once more (model-retry.ts, streaming.ts). */
export function notifyModelStreamStallRetry(notice: Omit<ModelStreamStallRetryNotice, "status">): void {
  for (const listener of [...stallRetryListeners]) {
    try {
      listener({ status: MODEL_STREAM_STALL_RETRY_STATUS, ...notice, providerId: safeProviderId(notice.providerId) ?? "model" });
    } catch {
      // a host's listener must not break the retry
    }
  }
}

/** The first-byte pause hook of the stream-guarded request in progress (set by `modelCall`, model-call-deadline.ts). */
let firstBytePause: AsyncLocalStorage<() => () => void> | undefined;

/** @internal Runs `send`, one request of a stream-guarded model call, with `pause` as its {@link pauseModelStreamFirstByte} hook. */
export function withModelStreamFirstBytePause<T>(pause: () => () => void, send: () => Promise<T>): Promise<T> {
  firstBytePause ??= new AsyncLocalStorage<() => () => void>();
  return firstBytePause.run(pause, send);
}

/**
 * For a transport that sends a request again inside one model-call request, such as Connect's Codex fetch with its
 * pre-header retry wait. Called before the wait, it stops that request's `firstByteTimeoutMs` limit: no request is out
 * while the transport waits, so the wait is not a stall. Call the returned function before the next send; it starts a
 * full first-byte limit for that send, and does nothing once the call is aborted. Outside a stream-guarded request both
 * do nothing.
 */
export function pauseModelStreamFirstByte(): () => void {
  return firstBytePause?.getStore()?.() ?? noFirstByteResume;
}

const noFirstByteResume = (): void => undefined;

/**
 * The environment variable that sets `totalTimeoutMs`, the wall-clock limit of one model call, when the provider option
 * is absent. Unset, a call has no wall-clock limit; Omega's own clients (the CLI, the chat, the code worker and the
 * agent harness) pass 600,000 ms then.
 */
export const MODEL_TOTAL_TIMEOUT_ENV = "OMEGA_MODEL_TOTAL_TIMEOUT_MS" as const;

/** A call's `totalTimeoutMs`: the provider option, else {@link MODEL_TOTAL_TIMEOUT_ENV} in the process environment, else none. */
export function resolveModelTotalTimeoutMs(option: number | undefined): number | undefined {
  return option ?? envMs(MODEL_TOTAL_TIMEOUT_ENV);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { AsyncLocalStorage } from "node:async_hooks";
import { maskKnownCredentialValues } from "./provider-secret-mask.js";
