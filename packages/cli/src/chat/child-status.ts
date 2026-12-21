/**
 * The shared lifecycle vocabulary for work performed by a child lane/member/step.
 *
 * Surfaces may retain their legacy spelling (for example society's `ok` or a workflow's
 * `waiting`), but normalize to this vocabulary at their boundary. `reasonCode` is deliberately
 * a short machine-readable code, never an exception message or model output.
 */
export const CHILD_STATUS_STATES = [
  "pending",
  "running",
  "waiting_for_input",
  "retrying",
  "timed_out",
  "failed_early",
  "done",
  "failed",
  "canceled",
  "stale",
] as const;

export type ChildStatusState = (typeof CHILD_STATUS_STATES)[number];

export interface ChildStatus {
  readonly state: ChildStatusState;
  readonly reasonCode?: string;
}

const REASON_CODE = /^[a-z][a-z0-9_.-]{0,47}$/u;

/** Accept only bounded, lowercase reason codes so status JSON stays safe and scannable. */
export function normalizeChildReasonCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const code = value.trim().toLowerCase();
  return REASON_CODE.test(code) ? code : undefined;
}

/** Convert an existing surface's status spelling into the shared state vocabulary. */
export function normalizeChildStatus(raw: unknown, reasonCode?: unknown): ChildStatus {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const state: ChildStatusState =
    value === "ok" ||
    value === "complete" ||
    value === "completed" ||
    value === "succeeded" ||
    value === "success"
      ? "done"
      : value === "waiting" || value === "waiting-for-input" || value === "waiting_for_input"
        ? "waiting_for_input"
        : value === "cancelled" || value === "canceled"
          ? "canceled"
          : CHILD_STATUS_STATES.includes(value as ChildStatusState)
            ? (value as ChildStatusState)
            : value.length === 0
              ? "running"
              : value === "error"
                ? "failed"
                : "failed";
  const code = normalizeChildReasonCode(reasonCode);
  return code === undefined ? { state } : { state, reasonCode: code };
}

/** Map adapter metadata to a live society/workflow state; terminal `done` stays with the normal end event. */
export function childLifecycleState(
  raw: unknown,
): Exclude<ChildStatusState, "pending" | "done" | "canceled" | "stale"> | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  const state = normalizeChildStatus(raw).state;
  return state === "running" ||
    state === "waiting_for_input" ||
    state === "retrying" ||
    state === "timed_out" ||
    state === "failed_early" ||
    state === "failed"
    ? state
    : undefined;
}

export function childStatusLabel(state: ChildStatusState | "ok" | "waiting"): string {
  switch (state) {
    case "pending":
      return "pending";
    case "running":
      return "running";
    case "waiting":
    case "waiting_for_input":
      return "waiting for input";
    case "retrying":
      return "retrying";
    case "timed_out":
      return "timed out";
    case "failed_early":
      return "failed before starting";
    case "ok":
    case "done":
      return "done";
    case "canceled":
      return "canceled";
    case "stale":
      return "stale";
    case "failed":
      return "failed";
  }
}

export function formatChildStatus(status: ChildStatus): string {
  const label = childStatusLabel(status.state);
  return status.reasonCode === undefined ? label : `${label} [${status.reasonCode}]`;
}

export function isChildStatusActive(state: ChildStatusState | "ok" | "waiting"): boolean {
  return (
    state === "running" ||
    state === "retrying" ||
    state === "waiting" ||
    state === "waiting_for_input"
  );
}

export function isChildStatusTerminal(state: ChildStatusState | "ok" | "waiting"): boolean {
  return !isChildStatusActive(state) && state !== "pending";
}
