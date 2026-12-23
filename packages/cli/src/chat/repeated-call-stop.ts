/**
 * Stops a line-mode or one-shot turn whose model makes the same tool call again and again with the same result. There is
 * no turn cap by default, so without this such a turn runs, and is billed, until somebody kills it.
 *
 * Core's tracker says when one call came back unchanged three times. The model is then told to change its approach, and
 * told again after every three more. After {@link STOP_AT_NOTICE} notices for one call its tools are taken away and it
 * is asked for the answer: late enough to leave a model that polls something slow alone for a while. Any call or result
 * the turn has not seen before starts the count again, so running one passing check after each of many edits is no loop.
 * A read refused because it was repeated unchanged counts as the unchanged result it stands for.
 * `OMEGA_TOOL_REPETITION_GUARD=advisory` keeps only the notices, and `off` neither, as in the full-screen chat.
 */
import { createHash } from "node:crypto";
import {
  createToolRepetitionTracker,
  type Message,
  type ToolCall,
  type ToolResult,
} from "@omega/core";
import { isRepeatedReadRefusal } from "./exploration-budget.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import {
  resolveToolRepetitionGuardMode,
  type ToolRepetitionGuardResponse,
} from "./tui/tool-repetition-guard.js";

const STOP_AT_NOTICE = 5;

export interface RepeatedCall {
  readonly tool: string;
  readonly times: number;
}

export interface RepeatedCallStop {
  /** The call the turn's tools were taken away for. */
  readonly stopped: RepeatedCall | undefined;
  /** What the runtime's `onToolResult` hook answers for this result. */
  record(call: ToolCall, result: ToolResult): ToolRepetitionGuardResponse;
}

export function createRepeatedCallStop(
  env: Readonly<Record<string, string | undefined>>,
): RepeatedCallStop {
  const mode = resolveToolRepetitionGuardMode(env.OMEGA_TOOL_REPETITION_GUARD);
  const tracker = createToolRepetitionTracker();
  const noticesByCall = new Map<string, number>();
  const seen = new Set<string>();
  const lastByCall = new Map<string, ToolResult>();
  let stopped: RepeatedCall | undefined;
  return {
    get stopped() {
      return stopped;
    },
    record(call, settled) {
      if (mode === "off" || stopped !== undefined) return undefined;
      const callKey = JSON.stringify([call.name, call.arguments]);
      const result = isRepeatedReadRefusal(settled)
        ? (lastByCall.get(callKey) ?? settled)
        : settled;
      lastByCall.set(callKey, result);
      const outcome = callOutcome(call, result);
      if (!seen.has(outcome)) {
        seen.add(outcome);
        tracker.reset();
        noticesByCall.clear();
      }
      const notice = tracker
        .record({ call, result })
        .notices.find((entry) => entry.kind === "same_call_stagnation");
      if (notice === undefined) return undefined;
      tracker.reset(); // the tracker announces a call once: count the next three afresh
      const key = notice.signatureHash ?? call.name;
      const notices = (noticesByCall.get(key) ?? 0) + 1;
      noticesByCall.set(key, notices);
      const messages: Message[] = [
        {
          role: "user",
          content: `[tool convergence guard]\n${notice.modelInstruction}`,
          metadata: { omegaSyntheticTurn: "steering" },
        },
      ];
      if (mode !== "enforce" || notices < STOP_AT_NOTICE) return messages;
      stopped = { tool: safeTuiDetailText(call.name, 64), times: notices * notice.count };
      return { action: "finalize", messages };
    },
  };
}

/** One call with what it returned, the same parts of the result that the tracker compares. */
function callOutcome(call: ToolCall, result: ToolResult): string {
  const { ok, content, error, media } = result;
  return createHash("sha256")
    .update(JSON.stringify([call.name, call.arguments, ok, content, error, media]))
    .digest("hex");
}

export function repeatedCallStopLine(stopped: RepeatedCall): string {
  return `stopped the tools: the model made the same ${stopped.tool} call ${stopped.times} times with the same result`;
}
