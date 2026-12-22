import { outcomeLine, type TurnOutcomes } from "./turn-outcomes.js";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { chatCacheStatus, type ChatCacheStatus, type ChatCostChild, type ChatSessionCost } from "./turn-cost.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatRequestLedgerRow } from "./request-ledger.js";

const COST_PROTOCOL = "omega-chat-cost/v0";

export interface ChatCostSnapshot {
  readonly outcomes?: TurnOutcomes;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
  readonly priced: boolean;
  /** Turns that reported usage but had no USD figure (`chat/turn-cost.ts` `addChatTurnCost`). */
  readonly unpricedTurns?: number;
  /** Why they had none, each reason once (`billed by your plan, not per token`, ...). */
  readonly unpricedReasons?: readonly string[];
  /** Physical model requests from the most recently settled turn, in provider order. */
  readonly requests?: readonly ChatRequestLedgerRow[];
  readonly cacheReadInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly cacheWrite1hInputTokens?: number;
  readonly cacheSavingsUsd?: number;
  readonly lastCacheTurn?: ChatCacheStatus["lastTurn"];
  readonly cacheMissNotice?: string;
  readonly children?: readonly ChatCostChild[];
}

export interface CostSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getCost: () => ChatCostSnapshot;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createCostSlashCommand<Ctx>(input: CostSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/cost",
    summary: "session token + USD total",
    source: "builtin",
    match: (line) => slashToken(line) === "/cost",
    run: (line) => {
      const parsed = parseJsonOnlyCostArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatCostArgumentError(line, parsed.args, parsed.json));
        return;
      }
      writeOut(input.io, formatCostStatus(input.getCost(), parsed.json, costWorkflowCockpit(input)));
    }
  };
}

/**
 * The `/cost` record (`--json`) or line. `usd` is the priced turns' dollars (four decimal places in the record);
 * `unpricedTurns` counts the turns that had no USD figure and `reason` says why (each reason once, joined by `; `),
 * both present only when there was such a turn. The line gives the dollars to four decimal places below $1 and to
 * cents from $1, then `(N turns unpriced)` when some turns had no figure; with no priced turn, the reason instead.
 */
export function formatCostStatus(cost: ChatCostSnapshot, json: boolean, workflow?: ChatWorkflowCockpitSummary): string {
  const unpricedTurns = cost.unpricedTurns ?? 0;
  const reason = unpricedTurns > 0 && (cost.unpricedReasons?.length ?? 0) > 0 ? cost.unpricedReasons!.join("; ") : undefined;
  if (json) {
    return `${JSON.stringify({
      cost: {
        protocol: COST_PROTOCOL,
        ...(cost.outcomes ? { outcomes: cost.outcomes } : {}),
        inputTokens: cost.inputTokens,
        outputTokens: cost.outputTokens,
        priced: cost.priced,
        ...(cost.priced ? { usd: Number(cost.usd.toFixed(4)) } : {}),
        ...(unpricedTurns > 0 ? { unpricedTurns } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(cost.requests !== undefined && cost.requests.length > 0 ? { requests: cost.requests } : {}),
        ...(chatCacheStatus(cost as ChatSessionCost) !== undefined ? { cache: chatCacheStatus(cost as ChatSessionCost) } : {}),
        ...(cost.children !== undefined && cost.children.length > 0 ? { children: cost.children } : {}),
        ...(workflow !== undefined ? { workflow } : {}),
        modelTurn: false
      }
    })}\n`;
  }
  const dollars = cost.priced
    ? ` \u00b7 ${approximateChatCostUsd(cost.usd)}${unpricedTurns > 0 ? ` (${unpricedTurns} ${unpricedTurns === 1 ? "turn" : "turns"} unpriced)` : ""}`
    : ` \u00b7 (${reason ?? "price unknown for this model"})`;
  const requests = cost.requests === undefined || cost.requests.length === 0
    ? ""
    : `\n  last turn: ${cost.requests.length} physical ${cost.requests.length === 1 ? "request" : "requests"}\n${cost.requests.map(formatRequestLedgerLine).join("\n")}`;
  const cache = chatCacheStatus(cost as ChatSessionCost);
  const cacheLine = cache === undefined ? "" :
    `\n  cache: ${cache.cacheReadInputTokens} read \u00b7 ${cache.cacheWriteInputTokens} write` +
    `${cache.hitRate !== undefined ? ` \u00b7 ${(cache.hitRate * 100).toFixed(1)}% hit` : ""}` +
    `${cache.estimatedSavingsUsd !== undefined ? ` \u00b7 ${approximateChatCostUsd(cache.estimatedSavingsUsd)} saved` : ""}` +
    `${cache.lastTurn !== undefined ? `\n  last turn cache: ${cache.lastTurn.cacheReadInputTokens} read \u00b7 ${cache.lastTurn.cacheWriteInputTokens} write` +
      `${cache.lastTurn.hitRate !== undefined ? ` \u00b7 ${(cache.lastTurn.hitRate * 100).toFixed(1)}% hit` : ""}` +
      `${cache.lastTurn.estimatedSavingsUsd !== undefined ? ` \u00b7 ${approximateChatCostUsd(cache.lastTurn.estimatedSavingsUsd)} saved` : ""}` : ""}` +
    `${cache.cacheMissNotice !== undefined ? `\n  notice: ${cache.cacheMissNotice}` : ""}`;
  const children = cost.children?.filter((child) => child.inputTokens > 0 || child.outputTokens > 0) ?? [];
  const childLines = children.length === 0 ? "" : `\n${children.map((child) =>
    `  child ${child.id}: ${child.inputTokens} tok in \u00b7 ${child.outputTokens} out \u00b7 ${child.priced ? approximateChatCostUsd(child.usd) : `(${child.unpricedReasons?.[0] ?? "price unknown"})`} \u00b7 ${child.model}`
  ).join("\n")}`;
  return "\n" +
    (cost.outcomes ? `  ${outcomeLine(cost.outcomes)}\n` : "") +
    `  session: ${cost.inputTokens} tok in \u00b7 ${cost.outputTokens} out${dollars}` +
    `${requests}` +
    cacheLine +
    childLines +
    `${workflow !== undefined ? `\n  workflow: ${formatWorkflowCockpitSummary(workflow)}` : ""}\n`;
}

function formatRequestLedgerLine(request: ChatRequestLedgerRow, index: number): string {
  const provider = request.provider === undefined ? "" : ` · ${request.provider}`;
  const cost = request.costUsd === undefined ? "" : ` · ${approximateChatCostUsd(request.costUsd)}`;
  const extra = request.reasoningTokens === undefined ? "" : ` · ${request.reasoningTokens} reasoning`;
  return `    ${index + 1}. ${request.kind} · ${request.model}${provider} · ${request.inputTokens} tok in · ${request.outputTokens} out${extra}${cost}${request.completed === false ? " · not completed" : ""}`;
}

/** Dollars as the `/cost` line prints them: `~$0.0139` below $1, `<$0.0001` below $0.00005 (not zero), `~$1.27` from $1. */
export function approximateChatCostUsd(usd: number): string {
  if (usd >= 1) return `~$${usd.toFixed(2)}`;
  if (usd > 0 && usd < 0.00005) return "<$0.0001";
  return `~$${usd.toFixed(4)}`;
}

function costWorkflowCockpit(input: Pick<CostSlashCommandInput, "getLastWorkflowReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function parseJsonOnlyCostArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function formatCostArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/cost",
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/cost --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /cost only accepts --json.",
    `  Extra arguments: ${args}`,
    "  Try: /cost --json",
    "  Search: /help cost",
    ""
  ].join("\n");
}
