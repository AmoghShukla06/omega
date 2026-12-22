/**
 * What an approval card says about a `shell` call with `background: true`: that the command runs in the background, for
 * how long at most, and whether it can go on after the turn. The card approves that too, not only the command line.
 */
import { builtInToolCallName, type ToolApprovalRequest } from "@omega/core";
import { ownField } from "../own-fields.js";

/** The limits @omega/core's `shell` tool puts on `wallClockMs`; background-shell-approval.test.ts compares the two. */
const MIN_LIMIT_MS = 1_000;
const DEFAULT_LIMIT_MS = 1_800_000;
const MAX_LIMIT_MS = 14_400_000;

/** How long the background command of this call may run, or undefined when the call starts none. */
export function backgroundShellLimitMs(request: ToolApprovalRequest): number | undefined {
  if (builtInToolCallName(request) !== "shell") return undefined;
  const args: unknown = ownField(request, "arguments");
  if (typeof args !== "object" || args === null || ownField(args, "background") !== true)
    return undefined;
  const asked: unknown = ownField(args, "wallClockMs");
  return typeof asked === "number" && Number.isFinite(asked)
    ? Math.min(MAX_LIMIT_MS, Math.max(MIN_LIMIT_MS, Math.floor(asked)))
    : DEFAULT_LIMIT_MS;
}

/** The confirm request's field for it, empty when the call starts none. */
export function backgroundShellField(request: ToolApprovalRequest): {
  readonly backgroundLimitMs?: number;
} {
  const backgroundLimitMs = backgroundShellLimitMs(request);
  return backgroundLimitMs === undefined ? {} : { backgroundLimitMs };
}

function atMost(ms: number): string {
  const units = [
    [3_600_000, "hour"],
    [60_000, "minute"],
  ] as const;
  const [size, name] = units.find(([unit]) => ms % unit === 0) ?? ([1_000, "second"] as const);
  const count = Math.ceil(ms / size);
  return `${count} ${name}${count === 1 ? "" : "s"}`;
}

/** The card's line. `outlivesTurn`: the full-screen chat's own turn, whose background commands belong to the chat. */
export function backgroundShellLine(limitMs: number, outlivesTurn: boolean): string {
  return outlivesTurn
    ? `runs in the background · can go on after this turn, for up to ${atMost(limitMs)} or until the chat closes`
    : `runs in the background · for up to ${atMost(limitMs)}, and ends with its turn`;
}
