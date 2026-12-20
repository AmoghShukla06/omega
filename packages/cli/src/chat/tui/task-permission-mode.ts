import type { ChatPermissionMode } from "../operator-state.js";

export interface TaskPermissionModeScope {
  readonly restoreTo: ChatPermissionMode;
  readonly mode: ChatPermissionMode;
}

/**
 * Start an operator-requested, task-only full-access scope (`/mode full-access --task`), keeping
 * the session mode for restoration. Plan mode never elevates this way: leaving plan stays an
 * explicit `/mode` change.
 */
export function beginTaskPermissionMode(
  current: ChatPermissionMode,
): TaskPermissionModeScope | undefined {
  return current === "full-access" || current === "plan"
    ? undefined
    : { restoreTo: current, mode: "full-access" };
}

/** Return the mode to restore when the task-only scope ends. */
export function endTaskPermissionMode(
  scope: TaskPermissionModeScope | undefined,
): ChatPermissionMode | undefined {
  return scope?.restoreTo;
}

export function taskPermissionModeLabel(
  scope: TaskPermissionModeScope | undefined,
): string | undefined {
  return scope === undefined ? undefined : `${scope.mode} · this task → ${scope.restoreTo}`;
}
