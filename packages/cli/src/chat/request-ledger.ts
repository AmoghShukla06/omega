import type { ModelCallRecord } from "./model-call-account.js";
import { priceModelCalls } from "./model-call-cost.js";
import type { ChatTurnRequestSource } from "./turn-cost.js";

/** The user-facing category for one physical model request in the last chat turn. */
export type ChatRequestKind =
  "lead" | "failover" | "recovery" | "compaction" | "orchestration tool" | "helper";

/** A redacted, per-request spend row. It contains counts and identifiers, never prompt content. */
export interface ChatRequestLedgerRow {
  readonly kind: ChatRequestKind;
  readonly model: string;
  readonly provider?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly costUsd?: number;
  /** False for an attempt that failed or was stopped after it reported usage. Absent when the request was answered. */
  readonly completed?: false;
}

/** One model call made during a turn; `source` is set on the turn's own calls and absent on a side task's. */
export interface ChatLedgerCall {
  readonly call: ModelCallRecord;
  readonly source?: ChatTurnRequestSource;
}

/**
 * The request rows `/cost` shows for a turn: one per model call made during it, in the order they finished, each at the
 * price the session total and the spend cap count it at. A route with no list price shows what the provider reported.
 */
export function requestLedgerFromCalls(
  calls: readonly ChatLedgerCall[],
): readonly ChatRequestLedgerRow[] {
  return calls.map(({ call, source }) => {
    const { usage } = call;
    const costUsd = priceModelCalls([call]).usd ?? usage.providerReportedCost;
    return {
      kind: requestKind(call, source),
      model: call.servedModel ?? call.model,
      provider: call.route?.providerId ?? call.providerId,
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
      ...(usage.cacheReadInputTokens !== undefined
        ? { cacheReadInputTokens: usage.cacheReadInputTokens }
        : {}),
      ...(usage.cacheWriteInputTokens !== undefined
        ? { cacheWriteInputTokens: usage.cacheWriteInputTokens }
        : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(call.completed ? {} : { completed: false as const }),
    };
  });
}

function requestKind(
  call: ModelCallRecord,
  source: ChatTurnRequestSource | undefined,
): ChatRequestKind {
  const agent = call.agentId.toLowerCase();
  if (/compact|summar|fold/.test(agent)) return "compaction";
  if (/helper|selector|emulat|verifier|skeptic/.test(agent)) return "helper";
  // A side task's calls (a society, a task-tree or background lane) are never the lead's own.
  if (source === undefined) return "orchestration tool";
  return source === "lead" && call.otherProvider === true ? "failover" : source;
}
