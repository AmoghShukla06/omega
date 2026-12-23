import type { JsonObject, ToolResult, TraceEvent } from "@omega/core";
import type { ChatHardBudgetExceededError } from "./hard-budget.js";
import { toToolResultRecord } from "./stream-records.js";
import type { ChatTurnRecord } from "./types.js";

/** The `--json` record of a turn `--max-budget-usd` cut off: its paid-for text and tool work, and why it ended. */
export function budgetStoppedTurnLine(
  input: Pick<ChatTurnRecord, "turn" | "input" | "events" | "content" | "toolCalls" | "refused"> & {
    readonly toolResults: readonly ToolResult[];
    readonly traceEvents: readonly TraceEvent[];
    readonly error: string;
  },
): string {
  const { toolResults, traceEvents, error, ...turn } = input;
  const started = traceEvents.find((event) => event.kind === "run.started");
  return `${JSON.stringify({
    ...turn,
    runId: started?.runId ?? "",
    traceId: started?.traceId ?? "",
    toolResults: toolResults.map(toToolResultRecord),
    error,
    stopReason: "budget_limit",
  })}\n`;
}

/** The last `--json` line of a chat `--max-budget-usd` stopped. `resume` is left out when nothing was saved. */
export function budgetStopLine(input: {
  readonly stop: Pick<ChatHardBudgetExceededError, "message" | "budgetUsd" | "spentUsd">;
  readonly turn: number;
  readonly sessionId: string;
  readonly resume?: string | undefined;
}): string {
  const line: JsonObject = {
    ok: false,
    code: "OMEGA_CHAT_BUDGET_EXCEEDED",
    error: input.stop.message,
    budgetUsd: input.stop.budgetUsd,
    // Sums of prices carry float noise (0.015490200000000003).
    spentUsd: Number(input.stop.spentUsd.toPrecision(12)),
    turn: input.turn,
    stopReason: "budget_limit",
    sessionId: input.sessionId,
    ...(input.resume !== undefined ? { resume: input.resume } : {}),
  };
  return `${JSON.stringify(line)}\n`;
}
