/**
 * A turn that ended because the model called another tool when Omega asked for its final answer: why Omega asked, and
 * what to do about it, for the person who started the turn.
 */
import { OmegaFinalResponseRequiredError } from "@omega/core";
import type { RepeatedCall } from "./repeated-call-stop.js";
import { hasFlag } from "./utils.js";
import { resolveChatMaxTurns } from "./omega-runtime.js";

export interface TurnWithoutAnswer {
  readonly kind: "turn-limit" | "repeated-call" | "no-answer";
  readonly detail: string;
  readonly fix: string;
}

export function turnWithoutAnswer(
  error: unknown,
  args: readonly string[],
  repeated?: RepeatedCall,
): TurnWithoutAnswer | undefined {
  if (
    !(error instanceof OmegaFinalResponseRequiredError) ||
    error.reason !== "tool_call_during_finalization"
  )
    return undefined;
  if (repeated !== undefined) {
    return {
      kind: "repeated-call",
      detail: `the model made the same ${repeated.tool} call ${repeated.times} times with the same result, and called a tool again instead of answering`,
      fix: "Word the request differently, or pick another model.",
    };
  }
  const maxTurns = hasFlag(args, "--max-turns")
    ? resolveChatMaxTurns(args, Number.POSITIVE_INFINITY)
    : undefined;
  if (maxTurns !== undefined && error.turn >= maxTurns) {
    const used = maxTurns === 1 ? "the one round" : `all ${maxTurns} rounds`;
    return {
      kind: "turn-limit",
      detail: `the turn used ${used} that --max-turns allows, and the model called another tool instead of answering`,
      fix: "Raise --max-turns to give it more.",
    };
  }
  return {
    kind: "no-answer",
    detail: "Omega asked the model for its final answer, and it called another tool instead",
    fix: "Send the request again, or pick another model.",
  };
}
