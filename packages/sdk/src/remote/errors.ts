// The typed error of the client for a deployed agent, and the one rule for its text: no message, detail or stack
// carries the token the client was given. Masking reuses core's spellings of a secret value (raw, JSON-escaped and
// percent-encoded), so a server or a network error that echoes the token in any of them is masked too.

import { maskKnownSecretSpellings, maskKnownSecretSpellingsInJson, secretValueSpellingsOf } from "@omega/core/leaf-utilities"; import type { JsonValue } from "@omega/core";

/** A request to a deployed agent that did not succeed: the server's refusal, a network failure, or an answer the client cannot use. */
export class RemoteAgentError extends Error {
  /** The HTTP status of the answer the error comes from; null when there is none (no answer, or a refusal before sending). */
  readonly status: number | null;
  /** The server's error code (`thread_not_found`, `unauthorized`, ...) or the client's own (`network_error`, `invalid_url`, ...). */
  readonly code: string;
  /** The server's error details, with the token masked; absent when there are none. */
  readonly details?: Record<string, unknown>;
  /**
   * The run a failed `onRunCreated` callback was told about, set on a `callback_failed` error from a run start: the run
   * started and goes on, so this is the id to read, join or cancel it with. Absent on every other error.
   */
  readonly runId?: string;
  /** The thread of that run; absent when the run is stateless, and on every other error. */
  readonly threadId?: string;
  /** Zero-based batch index when `datasets.addRows` fails on the first batch. */
  declare readonly batch?: number;
  /** Zero-based index of the first row of that batch. */
  declare readonly firstRow?: number;
  /** Number of rows in that batch. */
  declare readonly rowCount?: number;
  /** Whether the server refused that attempt. */
  declare readonly refused?: boolean;
  /** The outcome of that attempt. */
  declare readonly outcome?: "refused" | "unknown";
  /** The upload ID, with the token masked. */
  declare readonly idempotencyKey?: string;

  constructor(status: number | null, code: string, message: string, details?: Record<string, unknown>, extra: RemoteAgentErrorExtra = {}) {
    super(message, "cause" in extra ? { cause: extra.cause } : undefined);
    this.name = "RemoteAgentError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
    if (extra.runId !== undefined) this.runId = extra.runId;
    if (extra.threadId !== undefined) this.threadId = extra.threadId;
  }
}

/** What `assistants.setDefault` reports once the default is set: the entry, the preset and its version. */
export interface RemoteDefaultSetResult {
  readonly entryId: string;
  readonly presetId: string | null;
  readonly version: number | null;
}

/**
 * The default preset of an entry is set, and the read of the catalog that follows was refused or failed. `result` names the
 * entry, preset and version now in effect; `status`, `code` and `message` are those of the failed read, which is `cause`.
 * A read that succeeds but lists no such preset for the caller raises the same error with the status of that read and no cause.
 * Nothing is retried.
 */
export class RemoteDefaultSetError extends RemoteAgentError {
  readonly result: RemoteDefaultSetResult;

  constructor(result: RemoteDefaultSetResult, cause?: unknown, readStatus?: number) {
    const read = cause instanceof RemoteAgentError ? cause : undefined;
    // A caller who aborted the read is told so; the abort itself stays as `cause`.
    const aborted = cause instanceof Error && cause.name === "AbortError";
    super(read?.status ?? readStatus ?? null, "default_set_read_failed",
      `The default preset is set, and the read of the catalog that followed ${cause === undefined ? "did not list it" : aborted ? "was aborted" : "failed"}${read === undefined ? "" : `: ${read.message}`}`,
      read?.details, cause === undefined ? {} : { cause });
    this.name = "RemoteDefaultSetError";
    this.result = result;
  }
}

/** What a RemoteAgentError can carry beyond its status, code and details. */
export interface RemoteAgentErrorExtra {
  /** The error a callback threw, kept as `error.cause`. */
  readonly cause?: unknown;
  readonly runId?: string | undefined;
  readonly threadId?: string | undefined;
}

/** Whether `value` is a RemoteAgentError, and, when `code` is given, one with that code. */
export function isRemoteAgentError(value: unknown, code?: string): value is RemoteAgentError {
  return value instanceof RemoteAgentError && (code === undefined || value.code === code);
}

/**
 * An answer that redirects. The client sends every request with `redirect: "manual"`, so a redirect comes back as a
 * 3xx answer, or in a browser as an opaque redirect (status 0). The client never follows one: following it would resend
 * the request, with its body, to a host the caller did not name.
 */
export function isRedirectAnswer(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

/** Masks one token out of text and JSON details. */
export interface TokenMask {
  text(value: string): string;
  /** The details with the token masked, or undefined when they cannot be checked (they are then left out). */
  details(value: Record<string, unknown>): Record<string, unknown> | undefined;
}

const WITHHELD = "(the server's words were left out: they could not be checked for the token)";

export function tokenMask(token: string): TokenMask {
  const spellings = spellingsOf(token);
  return {
    text(value) {
      if (spellings === undefined) return value.split(token).join("[redacted]");
      try { return maskKnownSecretSpellings(value, spellings); } catch { return WITHHELD; }
    },
    details(value) {
      if (spellings === undefined) return undefined;
      try {
        const masked = maskKnownSecretSpellingsInJson(value as JsonValue, spellings);
        return typeof masked === "object" && masked !== null && !Array.isArray(masked) ? masked : undefined;
      } catch { return undefined; }
    }
  };
}

function spellingsOf(token: string): string[] | undefined {
  try { return secretValueSpellingsOf(token); } catch { return undefined; }
}
