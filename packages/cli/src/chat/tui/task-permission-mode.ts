import type { ChatPermissionMode } from "../operator-state.js";

/** Computer-use tool names exposed by Omega and by common desktop MCP servers. */
const COMPUTER_USE_ACTIONS = new Set([
  "screenshot",
  "click",
  "move",
  "drag",
  "type",
  "key",
  "scroll",
  "wait",
  "open",
  "app",
  "zoom",
  "hold",
  "cursor",
  "position",
  "url",
  "use",
]);

export interface TaskPermissionModeScope {
  readonly restoreTo: ChatPermissionMode;
  readonly mode: ChatPermissionMode;
}

/** Returns true for the computer/desktop action names that can stall behind a chat approval card. */
export function isComputerUseToolName(name: string): boolean {
  const tokens = name
    .trim()
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
  if (!tokens.includes("computer") && !tokens.includes("desktop")) return false;
  return tokens.some((token) => COMPUTER_USE_ACTIONS.has(token)) || tokens.length === 1;
}

/** Start a task-only full-access scope, retaining the session mode for restoration. */
export function beginTaskPermissionMode(
  current: ChatPermissionMode,
): TaskPermissionModeScope | undefined {
  return current === "full-access" ? undefined : { restoreTo: current, mode: "full-access" };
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
