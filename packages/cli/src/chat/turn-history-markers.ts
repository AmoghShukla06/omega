/**
 * The fixed system rows the chat puts in model history when a turn ends without an accepted reply,
 * so model history says what the screen shows: a cut-off partial, a withheld draft, or an interrupt
 * before any reply. A failed turn's own failure row is an assistant message (turn-checkpoint.ts).
 *
 * Only these exact strings are saved with a session and restored on resume (session-controls.ts):
 * a saved record cannot carry any other system text into model context.
 */
import type { Message } from "@omega/core";

/** After a partial reply the operator interrupted. */
export const TURN_INTERRUPTED_CUT_OFF_MARKER =
  "[the assistant reply above was cut off — the user interrupted the turn before it finished]";
/** After a partial reply a provider or transport failure cut short. */
export const TURN_FAILED_CUT_OFF_MARKER =
  "[the assistant reply above was cut off — the turn failed before it finished]";
/** After a partial reply the chat session ended on (`/exit` mid-turn). */
export const TURN_EXIT_CUT_OFF_MARKER =
  "[the assistant reply above was cut off — the chat session ended before it finished]";
/** After text shown before a tool call, when the host then refused the turn's answer. */
export const TURN_WITHHELD_DRAFT_MARKER =
  "[the assistant text above was shown, but omega withheld it as the answer — the turn ended without an accepted answer]";

/** After a user request the operator interrupted before any reply. */
export const TURN_INTERRUPTED_NO_REPLY_MARKER =
  "[the request above got no reply — the user interrupted the turn before the assistant answered]";

/** After text shown before a tool call, when omega then stopped the turn's repeated tool calls with no answer. */
export const TURN_TOOL_LOOP_SHOWN_MARKER =
  "[the assistant text above was shown before its tool calls — omega stopped the repeated tool calls and the turn ended without an answer]";

const TURN_HISTORY_MARKERS: ReadonlySet<string> = new Set([
  TURN_INTERRUPTED_CUT_OFF_MARKER,
  TURN_FAILED_CUT_OFF_MARKER,
  TURN_EXIT_CUT_OFF_MARKER,
  TURN_WITHHELD_DRAFT_MARKER,
  TURN_INTERRUPTED_NO_REPLY_MARKER,
  TURN_TOOL_LOOP_SHOWN_MARKER,
]);

/** True for a system row that is exactly one of the markers above. */
export function isTurnHistoryMarker(message: Pick<Message, "role" | "content">): boolean {
  return (
    message.role === "system" &&
    typeof message.content === "string" &&
    TURN_HISTORY_MARKERS.has(message.content)
  );
}
