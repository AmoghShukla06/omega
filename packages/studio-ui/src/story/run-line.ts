// The one quiet run line under each answer (STUDIO-10X §6.4 item 6, calm rules 4 and 16): one concern, pure. Its
// numbers are the server's run totals, never typed and never worked out here from timestamps:
//   ✓ Done · 2.2 s run · 4.1 s waiting for you · 2 model calls · 355 tokens · $0.001 · vs Branch 1: +0.7 s run · +$0.0006
// Time is the time the run worked, with the time a person took said apart after it (model time and human time never mix). Tokens
// are the calls' reported counts; when some calls reported none, the line says how many did, and when none did it says
// nothing of tokens (a missing count is not a number worth a word under every answer). Cost is shown only for
// priced calls: all priced is "$0.002", some is "cost: 2 of 3 calls priced ($0.003)", none is "$—" with the reason
// one hover away. All priced at nothing is "$0.00" with why one hover away: a price of $0, or a record of a server that
// priced a function model's calls at $0 (the server records them unpriced). Without the server's totals the line is the status
// alone (calm rule 5: no number, never a guess).

import { STUDIO_THREAD_TOTALS_MAX_RUNS } from "@omega/studio-protocol/client";
import { modelsWithoutPrice, noPriceSet, noPriceSetWords, NOTHING_BILLED_WORDS, UNKNOWN_USAGE_COST } from "../calls/call-words.js";
import { isRunExecuting, type RunPhase } from "../run/status.js";
import type { ThreadTotals, TurnCostTotals, TurnTotals } from "../run/run-totals.js";
import { countWords } from "../threads/rail-turns.js";
import { plural } from "../util/shared-guards.js";
import { ECHO_RUN_COST_HINT, ECHO_RUN_COST_TEXT, isEchoModel } from "./echo-model.js";
export { plural };

/** "0.4 s", "6.3 s", "2 min 5 s". */
export function seconds(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const whole = Math.round(ms / 1000);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

/** "$0.12" from a cent on; under a cent up to four decimals with trailing zeros dropped ("$0.002", "$0.0006"). */
export function usd(amount: number): string {
  if (amount === 0) return "$0.00";
  if (amount >= 0.01) return `$${amount.toFixed(2)}`;
  const fixed = amount.toFixed(4);
  return fixed === "0.0000" ? "under $0.0001" : `$${fixed.replace(/0+$/, "")}`;
}


export interface CostWords {
  readonly text: string;
  /** Why some or all calls carry no cost (one hover away). */
  readonly hint: string | undefined;
}

/**
 * The run line's cost, from the priced calls only. Undefined when no model was called. Every call priced and nothing
 * spent says why, in words true either way (a model that runs on this machine, or a $0 price you set: totals cannot tell).
 */
export function costWords(cost: TurnCostTotals, modelCalls: number, reportedCalls?: number, models?: readonly string[]): CostWords | undefined {
  if (modelCalls === 0) return undefined;
  const echoOnly = (models !== undefined && models.length > 0 && models.every(isEchoModel))
    || (cost.unpriced.length > 0 && cost.pricedCalls === 0 && cost.unpriced.every((item) => isEchoModel(item.model)));
  if (echoOnly) return { text: ECHO_RUN_COST_TEXT, hint: ECHO_RUN_COST_HINT };
  if (reportedCalls === 0) return { text: UNKNOWN_USAGE_COST, hint: undefined };
  const reasons = cost.unpriced.map((item) => item.reason === "no-usage"
    ? `${item.model} reported no token counts for ${plural(item.calls, "call")}`
    : noPriceSet(item.model));
  const hint = reasons.length === 0 ? undefined : `${reasons.join(". ")}.`;
  if (cost.usd === null || cost.pricedCalls === 0) return { text: noPriceSetWords(cost.unpriced) ?? "$—", hint };
  if (cost.pricedCalls >= modelCalls) return { text: usd(cost.usd), hint: cost.usd === 0 ? `${NOTHING_BILLED_WORDS}.` : undefined };
  return { text: `cost: ${cost.pricedCalls} of ${plural(modelCalls, "call")} priced (${usd(cost.usd)})`, hint };
}

/** "355 tokens", or "41 tokens (1 of 2 calls reported tokens)"; undefined when no model was called or none reported tokens. */
export function tokenWords(totals: Pick<TurnTotals, "tokens" | "modelCalls">): string | undefined {
  if (totals.modelCalls === 0) return undefined;
  const { total, reportedCalls } = totals.tokens;
  if (reportedCalls === 0) return undefined;
  const base = plural(total, "token");
  return reportedCalls >= totals.modelCalls ? base : `${base} (${reportedCalls} of ${plural(totals.modelCalls, "call")} reported tokens)`;
}

/** Idle time (omega dev stopped before a Continue) the run line says apart, from this much on. */
export const STOPPED_SAID_MS = 100;

/**
 * The time the agent worked on a turn: its agent time. Time omega dev was stopped before a Continue is no one's work: the
 * run line says it apart ("1.6 s stopped") from 0.1 s on, and under that, where the run line does not say it, it is
 * counted here, so this time, the time waiting for you and the time stopped always add up to the turn's wall time.
 */
export function workedMs(totals: Pick<TurnTotals, "agentMs" | "idleMs">): number {
  return totals.agentMs + (totals.idleMs < STOPPED_SAID_MS ? totals.idleMs : 0);
}

/**
 * "2.2 s run · 4.1 s waiting for you": the time worked leads, a person's time and idle time (omega dev stopped before a
 * Continue) are said apart after it. With neither, the turn's time alone ("2.2 s").
 */
export function timeWords(totals: Pick<TurnTotals, "wallMs" | "agentMs" | "humanWaitMs" | "idleMs">): string {
  const asides = [
    ...(totals.humanWaitMs > 0 ? [`${seconds(totals.humanWaitMs)} waiting for you`] : []),
    ...(totals.idleMs >= STOPPED_SAID_MS ? [`${seconds(totals.idleMs)} stopped`] : [])
  ];
  return asides.length === 0 ? seconds(totals.wallMs) : [`${seconds(workedMs(totals))} run`, ...asides].join(" · ");
}

/** "vs Branch 1: −0.6 s run · +$0.0006": run time (a person's time not counted, as timeWords leads with) and cost against the version it came from. */
export function deltaWords(totals: TurnTotals, parent: TurnTotals, parentNumber: number): string {
  const ms = workedMs(totals) - workedMs(parent);
  const time = `${ms < 0 ? "−" : "+"}${seconds(Math.abs(ms))} run`;
  const costKnown = (turn: TurnTotals) => turn.modelCalls === 0 || turn.tokens.reportedCalls > 0;
  const both = costKnown(totals) && costKnown(parent) && totals.cost.usd !== null && parent.cost.usd !== null &&
    totals.cost.pricedCalls >= totals.modelCalls && parent.cost.pricedCalls >= parent.modelCalls;
  if (!both) return `vs Branch ${parentNumber}: ${time}`;
  const cost = totals.cost.usd! - parent.cost.usd!;
  return `vs Branch ${parentNumber}: ${time} · ${cost < 0 ? "−" : "+"}${usd(Math.abs(cost))}`;
}

export interface ConversationLine {
  /** "4 turns", "agent 12.3 s", "1,840 tokens", "$0.004": the numbers, in order. */
  readonly parts: readonly string[];
  /** The cost part's hover text, when the cost is partial or missing. */
  readonly costHint: string | undefined;
}

/**
 * The conversation's one quiet line over its turns: "4 turns · agent 12.3 s · 1,840 tokens · $0.004". The numbers are the
 * server's thread totals (their runs' totals added up); agent time leaves out the time a person took, as a run line's delta
 * does, and cost reads as a run line's does (costWords). `shown` (the story's turns and branches) says "1 turn · 3 branches" where the
 * server counts runs, so a branch is never counted as a turn. Undefined for a conversation with no turns or no model calls.
 */
export function conversationLine(totals: ThreadTotals, shown?: { readonly turns: number; readonly branches: number }): ConversationLine | undefined {
  if (totals.turns === 0 || totals.modelCalls === 0) return undefined;
  const cost = costWords(totals.cost, totals.modelCalls, totals.tokens.reportedCalls);
  const tokens = totals.tokens.reportedCalls === 0 ? undefined
    : `${totals.tokens.total.toLocaleString("en-US")} ${totals.tokens.total === 1 ? "token" : "tokens"}${totals.tokens.reportedCalls >= totals.modelCalls ? ""
      : ` (${totals.tokens.reportedCalls} of ${plural(totals.modelCalls, "call")} reported tokens)`}`;
  return {
    parts: [totals.truncated ? `newest ${STUDIO_THREAD_TOTALS_MAX_RUNS} turns` : shown === undefined ? plural(totals.turns, "turn") : countWords(shown), `agent ${seconds(totals.agentMs)}`, ...(tokens === undefined ? [] : [tokens]), ...(cost === undefined ? [] : [cost.text])],
    costHint: cost?.hint
  };
}

export interface RunLine {
  readonly status: RunPhase;
  /** The status in words: "Done", "Failed at Sync to CRM", "Waiting for you", "Running". */
  readonly word: string;
  /** The numbers, in order (empty without totals). */
  readonly parts: readonly string[];
  /** The cost part's hover text, when the cost is partial or missing. */
  readonly costHint: string | undefined;
  /** The models whose calls had no price, each with a way to set one where the line is shown. */
  readonly unpricedModels?: readonly string[];
  /** True when this run called the built-in offline echo stub model. */
  readonly echo?: boolean;
}

const WORDS: Readonly<Record<RunPhase, string>> = {
  starting: "Starting…", running: "Running", succeeded: "Done", failed: "Failed", refused: "Refused", waiting: "Waiting for you", paused: "Paused",
  interrupted: "Interrupted", cancelled: "Stopped", queued: "Queued"
};

export interface RunLineInput {
  readonly status: RunPhase;
  readonly totals: TurnTotals | undefined;
  /** The label of the step that failed, for "Failed at …". */
  readonly failedAt?: string | undefined;
  /** The rejected approval that ended the turn (failed, or refused under): who rejected it and why, for "Rejected at … by …: …". */
  readonly rejected?: { readonly by: string | undefined; readonly reason: string | undefined } | undefined;
  /** The version this turn came from, with its totals, for the delta. */
  readonly parent?: { readonly number: number; readonly totals: TurnTotals } | undefined;
}

export function runLine({ status, totals, failedAt, rejected, parent }: RunLineInput): RunLine {
  const word = (status === "failed" || status === "refused") && rejected !== undefined ? rejectedWords(failedAt, rejected)
    : status === "failed" && failedAt !== undefined ? `Failed at ${failedAt}` : WORDS[status];
  // A turn still under way (or queued to start) has no totals worth saying: its time grows and its calls are not all in.
  if (totals === undefined || totals.live || isRunExecuting(status)) return { status, word, parts: [], costHint: undefined };
  const cost = costWords(totals.cost, totals.modelCalls, totals.tokens.reportedCalls, totals.models);
  const tokens = tokenWords(totals);
  // A turn that waits for a person says that as its state: the time it has waited is not a duration of work.
  const parts = [
    ...(status === "waiting" ? [] : [timeWords(totals)]),
    totals.modelCalls === 0 ? "did not call a model" : plural(totals.modelCalls, "model call"),
    ...(tokens === undefined ? [] : [tokens]),
    ...(cost === undefined ? [] : [cost.text]),
    ...(parent === undefined || parent.totals.live ? [] : [deltaWords(totals, parent.totals, parent.number)])
  ];
  const echo = totals.models.some(isEchoModel) || totals.cost.unpriced.some((item) => isEchoModel(item.model));
  const unpricedModels = modelsWithoutPrice(totals.cost.unpriced).filter((model) => !isEchoModel(model));
  return { status, word, parts, costHint: cost?.hint, ...(unpricedModels.length === 0 ? {} : { unpricedModels }), ...(echo ? { echo: true } : {}) };
}

/** "Rejected at Approve reply by the access token: Not today"; each part only when known. */
function rejectedWords(at: string | undefined, { by, reason }: NonNullable<RunLineInput["rejected"]>): string {
  const why = reason?.trim() ?? "";
  return `Rejected${at === undefined ? "" : ` at ${at}`}${by === undefined ? "" : ` by ${by}`}${why === "" ? "" : `: ${why}`}`;
}
