// Studio society controls: one request shape shared by the browser and the server.
// The caller is authenticated by Studio; it never travels in this body.

import type { JsonObject } from "./json.js";

/** The actions a society control route takes: member actions, then the swarm's hold and release. */
export const STUDIO_SOCIETY_CONTROL_ACTIONS = [
  "pause",
  "resume",
  "stop",
  "steer",
  "hold",
  "release",
] as const;
/** One society control action. */
export type StudioSocietyControlAction = (typeof STUDIO_SOCIETY_CONTROL_ACTIONS)[number];

/** Body accepted by member and swarm society-control routes. */
export interface StudioSocietyControlRequest {
  readonly action: StudioSocietyControlAction;
  /** Required for `steer`; optional context for the other actions. */
  readonly note?: string;
  /**
   * The society a member action is for: the `society` of its frames. Societies that run at once in one run can declare
   * the same id and so share task ids; a member action on a shared id that names no society is refused.
   */
  readonly society?: string;
}

/** What became of a control: delivered, queued for the member's next input, or not running (not a task of the live run). */
export type StudioSocietyControlStatus = "delivered" | "queued" | "not_running";

/** The small, non-sensitive answer to a society control action. */
export interface StudioSocietyControlResult extends JsonObject {
  readonly runId: string;
  readonly scope: "member" | "swarm";
  readonly action: StudioSocietyControlAction;
  readonly status: StudioSocietyControlStatus;
  readonly taskId?: string;
}

/** The longest steer note, in characters. */
export const STUDIO_SOCIETY_CONTROL_NOTE_MAX_CHARS = 2_000;

/** The longest society name a member action takes, in characters. */
export const STUDIO_SOCIETY_CONTROL_SOCIETY_MAX_CHARS = 500;

/** Strictly validate the control body; path scope supplies the task id. */
export function parseStudioSocietyControlRequest(value: unknown): StudioSocietyControlRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError('society control body must be a JSON object: {"action": "..."}');
  }
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).filter(
    (key) => key !== "action" && key !== "note" && key !== "society",
  );
  if (unknown.length > 0)
    throw new TypeError(`society control body has unknown field ${JSON.stringify(unknown[0])}`);
  const action = record.action;
  if (
    typeof action !== "string" ||
    !(STUDIO_SOCIETY_CONTROL_ACTIONS as readonly string[]).includes(action)
  ) {
    throw new TypeError(
      `society control action must be one of ${STUDIO_SOCIETY_CONTROL_ACTIONS.join(", ")}`,
    );
  }
  const note = record.note;
  if (note !== undefined && (typeof note !== "string" || note.trim() === "")) {
    throw new TypeError("society control note must be a non-empty string when supplied");
  }
  if (typeof note === "string" && note.length > STUDIO_SOCIETY_CONTROL_NOTE_MAX_CHARS) {
    throw new TypeError(
      `society control note is ${note.length} characters; the limit is ${STUDIO_SOCIETY_CONTROL_NOTE_MAX_CHARS}`,
    );
  }
  if (action === "steer" && (typeof note !== "string" || note.trim() === "")) {
    throw new TypeError("society steer requires a non-empty note");
  }
  const society = record.society;
  if (
    society !== undefined &&
    (typeof society !== "string" ||
      society === "" ||
      society.length > STUDIO_SOCIETY_CONTROL_SOCIETY_MAX_CHARS)
  ) {
    throw new TypeError(
      `society control society must be a string of 1 to ${STUDIO_SOCIETY_CONTROL_SOCIETY_MAX_CHARS} characters when supplied`,
    );
  }
  if (society !== undefined && (action === "hold" || action === "release")) {
    throw new TypeError(`society ${action} covers every society of the run and takes no society`);
  }
  return {
    action: action as StudioSocietyControlAction,
    ...(typeof note === "string" ? { note: note.trim() } : {}),
    ...(typeof society === "string" ? { society } : {}),
  };
}
