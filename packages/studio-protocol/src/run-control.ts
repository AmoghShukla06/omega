// Run control (`omega.run-control/v1`) on the Studio wire: one concern. The model and its texts live in @omega/core
// (run-control.ts) and are re-exported here; this module adds what only Studio and serve know: how a receipt actor
// becomes a RunControlActor, how a Studio run status reads as a run-record status, and the record-bearing answers of the
// control routes. Browser-safe: no Node imports.

import type { RunControlActor, RunControlRecord, RunRecordControl as CoreRunRecordControl } from "@omega/core/leaf-utilities";
import { STUDIO_LOCAL_ACTOR } from "./receipt.js";
import type { StudioRunStatus } from "./run.js";
import type { RunRecordStatus } from "./run-record.js";

export {
  RUN_CONTROL_ACTIONS, RUN_CONTROL_ACTOR_KINDS, RUN_CONTROL_DISPLAY_LIMIT, RUN_CONTROL_EVENT, RUN_CONTROL_EVENT_ALIASES, RUN_CONTROL_EVENT_NAMES,
  RUN_CONTROL_REASON_LIMIT, RUN_CONTROL_REFUSALS, RUN_CONTROL_SCHEMA, RUN_CONTROL_SCOPES, RUN_RECORD_STOP_REASONS,
  normalizeRunControlEventName, normalizeRunControlScope, runCancelledReplyText, scrubRunControlReason, runControlReasonProblem, runControlRecord, runControlRefusal,
  runEmergencyStoppedText, runHeldWhileStoppedText, runRecordStopReason, runResumedText, runStoppedText, runWorkingText,
  type RunControlAction, type RunControlActor, type RunControlActorKind, type RunControlAffected, type RunControlEventName, type RunControlRecord,
  type RunControlRecordInput, type RunControlRefusal, type RunControlRefusalCode, type RunControlRefusalKind, type RunControlRequest,
  type RunControlResult, type RunControlScope, type RunControlSkipped, type RunControlTextOptions,
  type RunRecordStopReason
} from "@omega/core/leaf-utilities";

/** What an actor with no display of its own is called. */
const KNOWN_ACTORS: Readonly<Record<string, RunControlActor>> = {
  [STUDIO_LOCAL_ACTOR]: { kind: "user", display: "you" },
  token: { kind: "operator", display: "operator key" },
  // The platform acting on a tenant: every tenant-visible display is the role label, not a personal name or an internal id.
  service: { kind: "operator", display: "Future AGI operator", role: "Future AGI operator" },
  cron: { kind: "system", display: "schedule" },
  deployment: { kind: "system", display: "deployment setting" },
  "omega deploy": { kind: "operator", display: "omega deploy" },
  "revision-control:omega deploy": { kind: "operator", display: "omega deploy" }
};

/** A display is printable text of at most 120 characters; a longer one ends in "…". */
function shown(value: string): string {
  const chars = [...value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").trim()];
  return chars.length <= 120 ? chars.join("") : `${chars.slice(0, 119).join("")}…`;
}

/**
 * The RunControlActor for a server-derived receipt actor (`local`, `token`, `service`, `user:<id>`, `dispatch:<sub>`,
 * `revision-control:<by>`, `cron`, `deployment`, `omega deploy`). `name` is the caller's display name when the server
 * knows it (a signed-in user's name). The actor is derived from the authenticated identity only; a request body's
 * actor is not read.
 */
export function studioRunControlActor(actor: string, name?: string): RunControlActor {
  const known = Object.hasOwn(KNOWN_ACTORS, actor) ? KNOWN_ACTORS[actor] : undefined;
  if (known !== undefined) return name === undefined || name === "" || known.role !== undefined ? { ...known } : { kind: known.kind, display: shown(name) };
  if (actor.startsWith("user:")) {
    const id = actor.slice(5), channel = /^channel:(slack|teams|telegram|whatsapp|gmail):(?:[^:]*:)?([^:]+)$/.exec(id);
    const display = name !== undefined && name !== "" ? name : channel !== null ? `${channel[2]} in ${channelTitle(channel[1]!)}` : id;
    return { kind: "user", display: shown(display), id };
  }
  if (actor.startsWith("dispatch:")) return { kind: "agent", display: shown(name ?? actor.slice(9)), id: actor };
  if (actor.startsWith("revision-control:")) return { kind: "operator", display: shown(name ?? actor.slice(17)), id: actor };
  return { kind: "user", display: shown(name ?? actor) };
}

function channelTitle(channel: string): string {
  return channel === "whatsapp" ? "WhatsApp" : channel === "gmail" ? "Gmail" : `${channel[0]!.toUpperCase()}${channel.slice(1)}`;
}

/**
 * How a Studio run status reads as a run-record status: `succeeded` is `done`, `cancelled` is `stopped` (stopped by a
 * control action), `waiting` is `waiting_approval`, and a failed run that carries a refusal is `refused`.
 */
export function studioRunRecordStatus(status: StudioRunStatus, refused = false): RunRecordStatus {
  switch (status) {
    case "succeeded": return "done";
    case "cancelled": return "stopped";
    case "waiting": return "waiting_approval";
    case "failed": return refused ? "refused" : "failed";
    default: return status;
  }
}

/** The run-record view of a Studio run's last control action: what `GET /studio/v1/runs/{runId}` reads as `control`. */
export type StudioRunControl = CoreRunRecordControl;

/** `POST /studio/v1/runs/{runId}/cancel`, `/pause` and `/resume` control body: an optional reason (at most 280 characters). */
export interface StudioRunControlRequest {
  readonly reason?: string;
}

/** The answer of a control route that already had a body of its own: that body, plus the record under `control`. */
export type WithRunControl<T> = T & { readonly control: RunControlRecord };
