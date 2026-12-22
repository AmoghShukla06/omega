import {
  DEFAULT_MODEL_TRANSPORT_RETRY_POLICY,
  isModelTransportFinal,
  isTransientModelError,
  modelRetryDelayMs,
  modelRetryEnabled
} from "@omega/core";
import { valueAfter } from "./utils.js";

/** The TUI uses the core transport default unless the user explicitly overrides it. */
export const DEFAULT_CHAT_MAX_RETRIES = DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxRetries;
export const CHAT_RETRY_DELAY_CAP_MS = DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxDelayMs;

export function resolveMaxRetries(args: readonly string[]): number {
  return resolveExplicitMaxRetries(args) ?? DEFAULT_CHAT_MAX_RETRIES;
}

/** Undefined means the user did not select a retry count, so core defaults must apply. */
export function resolveExplicitMaxRetries(args: readonly string[]): number | undefined {
  const raw = valueAfter(args, "--max-retries");
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

/** The `retry` option of a core model provider. */
export interface ModelRetryOption {
  readonly retry?: false | { readonly maxRetries: number };
}

/**
 * `maxRetries` as the `retry` option of a core model provider. Undefined leaves the provider's own default;
 * 0, or `OMEGA_MODEL_RETRY=off`, turns its retry off.
 */
export function modelRetryOption(maxRetries: number | undefined, env: NodeJS.ProcessEnv): ModelRetryOption {
  if (maxRetries === undefined) return {};
  return { retry: maxRetries > 0 && modelRetryEnabled(env.OMEGA_MODEL_RETRY, true) ? { maxRetries } : false };
}

export function retryDelayMs(attempt: number): number {
  return modelRetryDelayMs(
    Math.max(0, attempt - 1),
    DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.baseDelayMs,
    DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxDelayMs
  );
}

export function isTransientChatError(error: unknown): boolean {
  // The model retry wrapper already retried (or refused to resend) this request; re-running the whole
  // turn would stack a second policy on top of it.
  if (isModelTransportFinal(error)) return false;
  const chain = errorCauseChain(error);
  if (chain.some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const metadata = entry as TransportErrorMetadata;
    return metadata.replaySafe === false || metadata.phase === "stream";
  })) {
    return false;
  }

  const typedRetryability = chain.find((entry) =>
    typeof entry === "object"
    && entry !== null
    && typeof (entry as TransportErrorMetadata).retryable === "boolean"
  ) as TransportErrorMetadata | undefined;
  if (typeof typedRetryability?.retryable === "boolean") {
    // Abort semantics remain authoritative even when a transport wrapper is malformed.
    if (chain.some((entry) => isAbortShape(entry))) return false;
    return typedRetryability.retryable;
  }
  return isTransientModelError(error);
}

interface TransportErrorMetadata {
  readonly phase?: unknown;
  readonly replaySafe?: unknown;
  readonly retryable?: unknown;
  readonly cause?: unknown;
}

function errorCauseChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 5 && !seen.has(current)) {
    chain.push(current);
    seen.add(current);
    current = typeof current === "object" ? (current as TransportErrorMetadata).cause : undefined;
  }
  return chain;
}

function isAbortShape(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === "AbortError"
    || record.code === "ABORT_ERR"
    || record.code === "ERR_ABORTED"
    || record.code === "UND_ERR_ABORTED";
}
