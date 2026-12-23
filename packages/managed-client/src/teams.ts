// @omega/managed-client — the TEAMS resource facade (`omega.teams.*`).
//
// An agent team has a room: people post, the team's agents reply, and each agent's reply is one turn in that agent's
// seat conversation. `teams.stopReply` stops ONE agent's reply that is still in flight. The server cancels that turn
// only: the agent's seat stays usable, the other agents' replies run to their answers, and the room row settles as a
// stopped reply that names who stopped it and why. The route lives behind the same Bearer gate as the rest of
// `/workspace`.
//
// Kept in its OWN file (imported + spread by `client.ts`) so this surface is a purely additive block. DELIBERATELY
// core-free (fetch-only, structural types only), so the client half stays browser-safe.

import type { OmegaApiPromise, OmegaClientRouteSpec, OmegaRequestOptions, OmegaTransport } from "./client.js";
import { seg } from "./path-segment.js";

/** The schema tag on every run-control record. */
export type OmegaRunControlSchema = "omega.run-control/v1";

/** Who took a run-control action, as the server derived it from the authenticated caller (never from a request body). */
export interface OmegaRunControlActor {
  /** The kind of principal, for example `"user"`, `"operator"`, `"agent"` or `"system"`. */
  readonly kind: string;
  /** What people see, for example `"Alex"`. */
  readonly display: string;
  readonly role?: string;
  /** Opaque principal id. Not meant for display. */
  readonly id?: string;
}

/** One unit of work a run-control action changed: a task or run id, or a `{ runId, from, to }` transition. */
export type OmegaRunControlAffected = string | { readonly runId: string; readonly from?: string; readonly to?: string };

/** The refusal envelope the run-control routes answer with when they refuse an action. */
export interface OmegaRunControlRefusalEnvelope {
  readonly kind?: string;
  readonly code: string;
  /** The sentence to show the person who asked. */
  readonly message: string;
}

/** The record every run-control action writes and answers with (`omega.run-control/v1`). */
export interface OmegaRunControlRecord {
  readonly schema: OmegaRunControlSchema;
  /** What the action applied to, for example `"thread"` for the seat conversation a reply runs in. */
  readonly scope: string;
  /** The id of that target, for example the seat conversation id. */
  readonly target: string;
  /** The action, for example `"stop_reply"` for {@link OmegaTeamsResource.stopReply}. */
  readonly action: string;
  readonly actor: OmegaRunControlActor;
  /** The normalized reason, when one was given. */
  readonly reason?: string;
  /** When the action was taken (ISO 8601). */
  readonly at: string;
  readonly result: {
    readonly status: "applied" | "noop" | "refused";
    readonly affected?: readonly OmegaRunControlAffected[];
    readonly skipped?: readonly unknown[];
    readonly refusal?: OmegaRunControlRefusalEnvelope;
  };
  readonly version?: number;
}

/** Who stopped a room reply, why, and when. Set on the settled row as clients see it. */
export interface OmegaTeamReplyStopped {
  /** The display name of the person or principal who stopped the reply. */
  readonly by: string;
  readonly reason?: string;
  /** When the stop was asked for (ISO 8601). */
  readonly at: string;
}

/**
 * One row of a team room as clients see it. The fields the stop flow relies on are typed; the server's other row
 * fields pass through as the server sent them, untyped. Server-only fields (such as the turn's task id) are not sent.
 */
export interface OmegaTeamRoomReply {
  readonly id: string;
  /** True while the agent is still answering; a stopped reply settles with `pending: false`. */
  readonly pending?: boolean;
  /** The row text. A stopped reply reads "This run stopped before it answered." */
  readonly text?: string;
  /** Present once the reply was stopped through {@link OmegaTeamsResource.stopReply}. */
  readonly stopped?: OmegaTeamReplyStopped;
  readonly [field: string]: unknown;
}

/** What `teams.stopReply` sends. */
export interface OmegaTeamStopReplyRequest {
  /** Why the reply was stopped: at most 280 characters after the server normalizes it. Optional. */
  readonly reason?: string;
}

/** The per-call options of `teams.stopReply`: the optional reason plus the usual request options. */
export interface OmegaTeamStopReplyOptions extends OmegaRequestOptions, OmegaTeamStopReplyRequest {}

/** What `teams.stopReply` answers on success: the run-control record and the settled (or settling) room row. */
export interface OmegaTeamStopReplyResult {
  readonly record: OmegaRunControlRecord;
  readonly reply: OmegaTeamRoomReply;
}

/** The refusal codes the stop route answers with. */
export const OMEGA_TEAM_STOP_REPLY_REFUSAL_CODES = [
  "RUNCTL_REASON_INVALID",
  "RUNCTL_FORBIDDEN",
  "reply_not_found",
  "already_settled",
  "not_stoppable"
] as const;

/**
 * A stop-route refusal code: 400 `RUNCTL_REASON_INVALID`, 403 `RUNCTL_FORBIDDEN`, 404 `reply_not_found`, or 409
 * `already_settled` / `not_stoppable`.
 */
export type OmegaTeamStopReplyRefusalCode = (typeof OMEGA_TEAM_STOP_REPLY_REFUSAL_CODES)[number];

/** A refused stop, read from the `OmegaApiError` the call rejected with. */
export interface OmegaTeamStopReplyRefusal {
  /** The HTTP status of the refusal (400, 403, 404 or 409 for the codes above). */
  readonly status: number;
  /** One of {@link OMEGA_TEAM_STOP_REPLY_REFUSAL_CODES}, or another code a newer server sends. */
  readonly code: OmegaTeamStopReplyRefusalCode | (string & {});
  /** The server's sentence for the person who asked. Show it as is. */
  readonly message: string;
  /** The refusal kind from the run-control envelope, when the server sent one. */
  readonly kind?: string;
}

/** The route surface for the teams resource — spread into `OMEGA_CLIENT_SURFACE` by `client.ts`. */
export const TEAMS_CLIENT_SURFACE = {
  teams: {
    stopReply: { method: "POST", path: "/workspace/agent-teams/:teamId/messages/:messageId/stop" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/**
 * Agent teams (`/workspace/agent-teams`) — act on a team's room. `stopReply` stops one agent's reply that is still
 * in flight, without stopping the agent's seat or the other agents' replies.
 */
export class OmegaTeamsResource {
  constructor(private readonly t: OmegaTransport) {}

  /**
   * Stop one agent's in-flight reply in a team room. Returns `{ record, reply }`: the run-control record (action
   * `"stop_reply"`) and the room row as clients see it, with `stopped: { by, reason?, at }`.
   *
   * Pass `idempotencyKey` to make a repeat of the same stop replay the first answer; without one the client keys the
   * call itself, so its own retries replay too. A refusal rejects with an `OmegaApiError`; read it with
   * {@link readTeamStopReplyRefusal}.
   */
  stopReply<T = OmegaTeamStopReplyResult>(
    teamId: string,
    messageId: string,
    options: OmegaTeamStopReplyOptions = {}
  ): OmegaApiPromise<T> {
    const body: OmegaTeamStopReplyRequest = options.reason !== undefined ? { reason: options.reason } : {};
    return this.t.request<T>({
      method: "POST",
      path: `/workspace/agent-teams/${seg(teamId)}/messages/${seg(messageId)}/stop`,
      body,
      ...overrides(options)
    });
  }
}

/**
 * Read a refused `teams.stopReply` call: the HTTP status, the refusal code and the server's sentence. Returns
 * `undefined` for anything that is not a 4xx `OmegaApiError` carrying a code (a network failure, a 5xx, a bug).
 *
 * Reads the run-control envelope (`details.refusal` or `refusal`) first, then the error object, then the top-level
 * `code`/`error` and `message`, so the sentence shown is the most specific one the server sent.
 */
export function readTeamStopReplyRefusal(error: unknown): OmegaTeamStopReplyRefusal | undefined {
  if (!isRecord(error) || error.name !== "OmegaApiError" || typeof error.status !== "number") return undefined;
  const status = error.status;
  if (status < 400 || status >= 500) return undefined;
  const body = isRecord(error.body) ? error.body : {};
  const nested = isRecord(body.error) ? body.error : undefined;
  const details = nested !== undefined && isRecord(nested.details) ? nested.details : isRecord(body.details) ? body.details : undefined;
  const refusal = details !== undefined && isRecord(details.refusal) ? details.refusal : isRecord(body.refusal) ? body.refusal : undefined;
  const code =
    text(refusal?.code) ?? text(nested?.code) ?? text(body.code) ?? (typeof body.error === "string" ? text(body.error) : undefined);
  if (code === undefined) return undefined;
  const message =
    text(refusal?.message) ?? text(nested?.message) ?? text(body.message) ?? (typeof error.message === "string" ? error.message : code);
  const kind = text(refusal?.kind);
  return { status, code, message, ...(kind !== undefined ? { kind } : {}) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** Fold `OmegaRequestOptions` into the per-request overrides an `OmegaRequestInit` accepts. */
function overrides(options?: OmegaRequestOptions): Record<string, unknown> {
  if (options === undefined) {
    return {};
  }
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}
