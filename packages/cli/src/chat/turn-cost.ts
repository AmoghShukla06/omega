/**
 * ONE per-turn USD figure for both chat surfaces (line mode and the live TUI), so `/cost` and
 * `--cost-budget-usd` read the same number on each.
 *
 * F-L03-04 (MA-N6). The chat used to price turns from two tables of its own: a "provisional" Gemini
 * mirror that priced Gemini 3.5 Flash at $0.15 / $0.60 per million tokens, 10x and 15x below Google's
 * list price of $1.50 / $9.00, and a family-pattern list (`claude-opus` at $15 / $75 matched Claude
 * Opus 4.8, which lists at $5 / $25). Neither priced cached input or thinking tokens. A 100,000-in /
 * 2,000-out Gemini turn showed $0.0162 for a call Google bills $0.168.
 *
 * NOT A RATE TABLE. This module owns no prices: every rate is a vendor list price from
 * `@omega/core`'s `OMEGA_MODEL_LIST_PRICES`, each with the vendor page and the date it was read, and a
 * turn is priced with core's own `accrueSpend`, so cached input, cache writes and thinking tokens are
 * charged as a spend budget charges them. A provider the list does not name stays unpriced and returns
 * `undefined`: only the token budget can warn there, and no dollar figure is invented.
 *
 * NOT EVERY ROUTE IS BILLED PER TOKEN (MA-N6-b, lead ruling 213). {@link priceChatTurn} reads how the turn's route is
 * billed before it looks for a list price: a subscription login (the ChatGPT-account Codex endpoint, a Claude
 * subscription) is billed by the account's plan, so its turns are unpriced with {@link CHAT_PLAN_BILLED_REASON},
 * whatever model they ran; a `--backend gateway` turn costs what the gateway billed for it, from each call's final
 * stream chunk or `x-agentcc-cost` header (`gateway-billed-cost.ts`), and is never priced by a model name. Every
 * unpriced turn carries the reason it has no USD figure, so `/cost` and `--cost-budget-usd` can say it.
 */
import {
  accrueSpend,
  modelListPrice,
  OMEGA_MODEL_LIST_PRICES,
  VERTEX_REGION_PLACEHOLDER,
  ZERO_SPEND,
  type ModelProvider,
  type OmegaModelPrice
} from "@omega/core";
import { routeBilling } from "../providers/resolve-selection.js";
import { gatewayTurnCost } from "./gateway-billed-cost.js";

/** Why a turn on a subscription login (ChatGPT account, Claude subscription) has no USD figure. */
export const CHAT_PLAN_BILLED_REASON = "billed by your plan, not per token";
/** Why a turn on a per-token route has no USD figure: the vendor list carries no price for its model on that route. */
export const CHAT_NO_LIST_PRICE_REASON = "price unknown for this model";
export { GATEWAY_NO_COST_REASON as CHAT_GATEWAY_NO_COST_REASON } from "./gateway-billed-cost.js";

/** The usage both surfaces hand in: a `ModelUsage`, or the part of it that carries tokens. */
export interface TurnUsageTokens {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Thinking tokens a vendor reports outside `outputTokens` (native Gemini); billed at the output rate. */
  readonly reasoningTokens?: number;
  /** Prompt tokens read from the vendor's cache; already inside `inputTokens`. */
  readonly cacheReadInputTokens?: number;
  /** Prompt tokens written to the vendor's cache; already inside `inputTokens`. */
  readonly cacheWriteInputTokens?: number;
  /** The part of `cacheWriteInputTokens` written with a one-hour lifetime; priced at the one-hour write rate. */
  readonly cacheWrite1hInputTokens?: number;
}

/** A `vendor:` prefix, as on `vertex:gemini-3.5-flash` or `anthropic:claude-sonnet-5`. */
const VENDOR_PREFIX = /^[a-z][a-z0-9-]*:/i;

/**
 * The vendor list price the chat prices a provider with, or `undefined`.
 *
 * - A `vendor:model` id (the Vertex AI house route, `createProviderFromModel`) is looked up exactly, a regional
 *   Vertex AI id at its regional price.
 * - The chat's own vendor providers carry the bare model id (`gemini-3.5-flash`, `gpt-4o`, `google/gemini-3.5-flash`
 *   on OpenRouter) and declare their route (`provider.route`), as every `--backend <vendor>` provider and every
 *   `--model <provider>/<model>` route does. Given `vendor`, the provider id of that route, a bare id is looked up
 *   as `<vendor>:<id>` only, so a route never takes another vendor's price: the Gemini API's `gemini-3.5-flash`
 *   (no Google page prices it there), Apertis and AI/ML API (Omega carries no price of theirs) stay unpriced.
 * - With no `vendor` (a provider that declares no route: the gateway, a custom endpoint, one an embedding program
 *   passes in), a bare id takes the price of the one list entry whose model it names, whichever vendor that entry
 *   is for, and stays unpriced when entries for that model disagree.
 */
export function chatModelPrice(providerId: string, vendor?: string): OmegaModelPrice | undefined {
  const exact = modelListPrice(providerId);
  if (exact !== undefined || VENDOR_PREFIX.test(providerId)) {
    return exact;
  }
  if (vendor !== undefined) {
    return modelListPrice(`${vendor}:${providerId}`);
  }
  const prices = OMEGA_MODEL_LIST_PRICES
    .filter((listed) => listed.ids.some((id) =>
      !id.endsWith(`@${VERTEX_REGION_PLACEHOLDER}`) && id.slice(id.indexOf(":") + 1) === providerId))
    .map((listed) => listed.price);
  const distinct = new Set(prices.map((price) => JSON.stringify(price)));
  return distinct.size === 1 ? prices[0] : undefined;
}

/**
 * The price of a turn on `providerId` ({@link chatModelPrice}, with `vendor` when the provider declares a route):
 * the provider's own list price, else, for a provider that names no vendor at all (no `vendor:` prefix and no
 * route, such as the gateway or a test's `fixture`), the list price of the model the chat's `--model` names. A
 * provider that names its vendor is never priced by another name.
 */
export function chatTurnPrice(providerId: string, model?: string, vendor?: string): OmegaModelPrice | undefined {
  const byProvider = chatModelPrice(providerId, vendor);
  if (byProvider !== undefined || vendor !== undefined || VENDOR_PREFIX.test(providerId) || model === undefined || model === providerId) {
    return byProvider;
  }
  return chatModelPrice(model);
}

/**
 * USD for one settled turn on `providerId` (the active provider's id; `model` is the chat's `--model`; `vendor` is
 * the provider id of the route the active provider declares), or `undefined` when there is no list price or the
 * turn reported no usage.
 */
export function estimateChatTurnCostUsd(
  providerId: string,
  usage: TurnUsageTokens | undefined,
  model?: string,
  vendor?: string
): number | undefined {
  if (usage === undefined) {
    return undefined;
  }
  const price = chatTurnPrice(providerId, model, vendor);
  if (price === undefined) {
    return undefined;
  }
  return accrueSpend(ZERO_SPEND, usage, providerId, { [providerId]: price }).usd;
}

/** One settled turn's price: its USD figure, or the reason it has none. */
export type ChatTurnCost =
  | { readonly usd: number; readonly unpricedReason?: undefined }
  | { readonly usd?: undefined; readonly unpricedReason: string };

/**
 * The price of one settled turn, the ONE function both chat surfaces call, by how the route it ran on is billed:
 *
 * - a plan-billed route (`routeBilling` gives `plan`: the Codex endpoint by its endpoint id, a route built for an
 *   OAuth credential) is unpriced with {@link CHAT_PLAN_BILLED_REASON}, even for a model the list prices;
 * - the gateway route (`gateway`) costs what the gateway billed for the run's calls, else is unpriced with
 *   {@link CHAT_GATEWAY_NO_COST_REASON} (`gateway-billed-cost.ts`); never a list price by name;
 * - any other route is priced at its vendor's list price ({@link estimateChatTurnCostUsd}), else unpriced with
 *   {@link CHAT_NO_LIST_PRICE_REASON}.
 *
 * `undefined` when the turn reported no usage (nothing to count).
 */
export function priceChatTurn(input: {
  /** The active provider's id. */
  readonly providerId: string;
  /** The run's `usage`, as the runtime returned it (the gateway's tally is keyed by that object). */
  readonly usage: TurnUsageTokens | undefined;
  /** The chat's `--model`. */
  readonly model?: string;
  /** The route the active provider declares (`provider.route`), forwarded by every wrapper. */
  readonly route?: ModelProvider["route"];
}): ChatTurnCost | undefined {
  if (input.usage === undefined) {
    return undefined;
  }
  const billing = routeBilling(input.route);
  if (billing === "plan") {
    return { unpricedReason: CHAT_PLAN_BILLED_REASON };
  }
  if (billing === "gateway") {
    return gatewayTurnCost(input.usage);
  }
  if (/^(?:ollama|lmstudio|echo)(?:$|:)/iu.test(input.route?.providerId ?? input.providerId)) {
    return { unpricedReason: "local usage · unpriced" };
  }
  const usd = estimateChatTurnCostUsd(input.providerId, input.usage, input.model, input.route?.providerId);
  return usd !== undefined ? { usd } : { unpricedReason: CHAT_NO_LIST_PRICE_REASON };
}

/** The session total `/cost`, `/status`, `/health`, `/usage`, `/recap` and `/handoff` read, on both surfaces. */
export interface ChatSessionCost {
  outcomes?: import("./turn-outcomes.js").TurnOutcomes;
  inputTokens: number;
  outputTokens: number;
  /** USD of the priced turns only. */
  usd: number;
  /** True once any turn had a price. */
  priced: boolean;
  /** Turns that reported usage but had no USD figure (`/cost` prints "(N turns unpriced)" beside the dollars). */
  unpricedTurns?: number;
  /** Why those turns had none, each reason once, in the order first seen. */
  unpricedReasons?: string[];
}

/**
 * Adds one turn's price to the session: its dollars, or one more unpriced turn and its reason. Returns true when
 * the price was unpriced. A turn priced in parts (a team run, then the lead's direct pass) passes
 * `countUnpriced: false` for a later part once an earlier one was unpriced, so the turn is counted once.
 */
export function addChatTurnCost(
  session: ChatSessionCost,
  turn: ChatTurnCost | undefined,
  options: { readonly countUnpriced?: boolean } = {},
): boolean {
  if (turn === undefined) {
    return false;
  }
  if (turn.usd !== undefined) {
    session.usd += turn.usd;
    session.priced = true;
    return false;
  }
  if (options.countUnpriced !== false) {
    session.unpricedTurns = (session.unpricedTurns ?? 0) + 1;
  }
  const reasons = session.unpricedReasons ?? (session.unpricedReasons = []);
  if (!reasons.includes(turn.unpricedReason)) {
    reasons.push(turn.unpricedReason);
  }
  return true;
}

/** The stop reason a society gives once the session's tokens pass `--token-budget`. */
export const SESSION_TOKEN_BUDGET_REASON = "session token budget";
/** The stop reason a society gives once the session's priced spend passes `--cost-budget-usd`. */
export const SESSION_COST_BUDGET_REASON = "session cost budget";

/**
 * SOC-S2 (SURF-02) — the session accumulator both chat surfaces use for spend the lead turn's own run does not
 * carry: every society turn's ledger and every background or task-tree lane.
 *
 * A lead turn's `RunOutput.usage` covers its own model calls only. The model calls a tool makes on the side (the
 * task-tree planner and direct nodes, a society's planner, members, peers and synthesizer, a background lane's run)
 * are `add`ed here as they finish: they reach the session cost at once, and the next `settleTurn` folds them into
 * that turn's sentinel reading. `blockReason` is the session budget a society checks before each member call.
 */
export type ChatSessionSpendSource = "side" | "society";

export interface ChatSessionSpend {
  /** The session cost this accumulator writes (`/cost` reads it). */
  readonly cost: ChatSessionCost;
  /** Add usage spent outside the lead's own run: to the cost now (priced with the session's model) and to the next settled turn. */
  add(usage: TurnUsageTokens | undefined, source?: ChatSessionSpendSource): void;
  /**
   * Settle a lead turn: add its run's own usage to the cost, and return the turn's whole usage (the lead's plus
   * everything added since the last settle, `mergeTurnUsage`) and its USD, `undefined` when the model has no rate.
   */
  settleTurn(lead: (TurnUsageTokens & { readonly totalTokens?: number }) | undefined): {
    readonly usage?: { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens?: number };
    readonly costUsd?: number;
    readonly unpricedReason?: string;
    /** The budget each society stopped at since the last settle, one entry per society (line mode prints them). */
    readonly societyStops?: readonly string[];
  };
  /** Take the usage added since the last settle without adding a lead's (a surface that adds the lead's usage itself). */
  takePending(onPrice?: (price: { readonly usd?: number; readonly unpricedReason?: string }) => void): { readonly inputTokens: number; readonly outputTokens: number } | undefined;
  /** Mark pending side usage as already added to the billed sentinel; the next take does not replay it. */
  markPendingBilled(): void;
  /**
   * The side usage the billed sentinel has not seen yet (it replays at the next settle), without taking it —
   * the same amount `blockReason` adds to the sentinel's totals. `undefined` when nothing is pending.
   */
  peekPendingBilled(): { readonly totalTokens: number; readonly totalCostUsd: number } | undefined;
  /** Take the budget each society stopped at since the last settle or take (`settleTurn` takes them too). */
  takeSocietyStops(): readonly string[];
  /**
   * `session token budget` once the session's billed tokens (with `extra`) pass `--token-budget`, `session cost
   * budget` once its priced spend passes `--cost-budget-usd` (the sentinel's own test, `sentinelBudgetExceeded`),
   * else `undefined`. With `billed`, the session's spend is the sentinel's totals plus what was added since.
   */
  blockReason(extra?: TurnUsageTokens): string | undefined;
  /**
   * The session a society turn spends in. `live: true` adds each of the society's calls here as it lands (line
   * mode, where a society runs inside a tool); without it the caller adds the turn's `usage` once it returns (the
   * TUI's society route), and the check counts the society's own usage on top of the session's spend.
   */
  society(options?: { readonly live?: boolean }): SocietySpendSession;
}

export function createChatSessionSpend(input: {
  readonly cost: ChatSessionCost;
  readonly getModel: () => string;
  readonly tokenBudget?: number;
  readonly costBudgetUsd?: number;
  /** Production callers bind the actual provider id, model and route to priceChatTurn; retain the original usage object. */
  readonly priceUsage?: (usage: TurnUsageTokens) => ChatTurnCost | undefined;
  /** Called after each `add` to move the HUD; dollars have already been recorded once. */
  readonly onAdd?: (usage: TurnUsageTokens, billed: ChatTurnCost | undefined, source: ChatSessionSpendSource) => void;
  /**
   * The sentinel's running totals (S2-spend-b, lead ruling 312 (3b)): the billed tokens, the lead's reported
   * `totalTokens` with its thinking tokens included (`mergeTurnUsage`), and the USD the sentinel priced. With it the
   * budget check reads these plus the usage added since the last settle, so a society and the sentinel never
   * disagree; without it the check reads the session cost's input plus output and its USD.
   */
  readonly billed?: () => { readonly totalTokens: number; readonly totalCostUsd: number };
}): ChatSessionSpend {
  const { cost } = input;
  let pending: { inputTokens: number; outputTokens: number; usd: number; priced: boolean; any: boolean; unpricedReason?: string } =
    { inputTokens: 0, outputTokens: 0, usd: 0, priced: false, any: false };
  let societyStops: string[] = [];
  let pendingBilled = false;
  const price = (usage: TurnUsageTokens): ChatTurnCost | undefined => input.priceUsage !== undefined
    ? input.priceUsage(usage)
    : priceChatTurn({ providerId: input.getModel(), usage });
  const addToCost = (usage: TurnUsageTokens): ChatTurnCost | undefined => {
    const billed = price(usage);
    cost.inputTokens += tokens(usage.inputTokens);
    cost.outputTokens += tokens(usage.outputTokens);
    addChatTurnCost(cost, billed);
    return billed;
  };
  const blockReason: ChatSessionSpend["blockReason"] = (extra) => {
    const extraTokens = extra === undefined ? 0 : tokens(extra.inputTokens) + tokens(extra.outputTokens);
    const extraUsd = extra === undefined ? 0 : price(extra)?.usd ?? 0;
    // The sentinel's own measure: what it has observed (thinking tokens included) plus what it will see next settle.
    const billed = input.billed?.();
    const spent = billed === undefined
      ? { totalTokens: cost.inputTokens + cost.outputTokens, totalCostUsd: cost.usd }
      : {
          totalTokens: billed.totalTokens + (pendingBilled ? 0 : pending.inputTokens + pending.outputTokens),
          totalCostUsd: billed.totalCostUsd + (pendingBilled ? 0 : pending.usd)
        };
    const totals = { totalTokens: spent.totalTokens + extraTokens, totalCostUsd: spent.totalCostUsd + extraUsd };
    if (sentinelBudgetExceeded(totals, { tokenBudget: input.tokenBudget })) return SESSION_TOKEN_BUDGET_REASON;
    if (sentinelBudgetExceeded(totals, { costBudgetUsd: input.costBudgetUsd })) return SESSION_COST_BUDGET_REASON;
    return undefined;
  };
  const spend: ChatSessionSpend = {
    cost,
    add(usage, source = "side") {
      if (usage === undefined) return;
      const billed = addToCost(usage);
      pending.inputTokens += tokens(usage.inputTokens);
      pending.outputTokens += tokens(usage.outputTokens);
      pending.any = true;
      if (billed?.usd !== undefined) {
        pending.usd += billed.usd;
        pending.priced = true;
      }
      if (billed?.unpricedReason !== undefined) pending.unpricedReason ??= billed.unpricedReason;
      input.onAdd?.(usage, billed, source);
    },
    settleTurn(lead) {
      const leadCost = lead === undefined ? undefined : addToCost(lead);
      const leadUsd = leadCost?.usd;
      const side = pending;
      pending = { inputTokens: 0, outputTokens: 0, usd: 0, priced: false, any: false };
      const stops = spend.takeSocietyStops();
      const stopped = stops.length > 0 ? { societyStops: stops } : {};
      if (lead === undefined && !side.any) return stopped;
      const usage = mergeTurnUsage(lead, side);
      const costUsd = leadUsd !== undefined || side.priced ? (leadUsd ?? 0) + side.usd : undefined;
      const unpricedReason = leadCost?.unpricedReason ?? side.unpricedReason;
      return { usage, ...(costUsd !== undefined ? { costUsd } : {}), ...(unpricedReason !== undefined ? { unpricedReason } : {}), ...stopped };
    },
    takeSocietyStops() {
      const stops = societyStops;
      societyStops = [];
      return stops;
    },
    takePending(onPrice) {
      const side = pending;
      const wasAlreadyBilled = pendingBilled;
      pending = { inputTokens: 0, outputTokens: 0, usd: 0, priced: false, any: false };
      pendingBilled = false;
      if (wasAlreadyBilled) return undefined;
      onPrice?.({ ...(side.priced ? { usd: side.usd } : {}), ...(side.unpricedReason !== undefined ? { unpricedReason: side.unpricedReason } : {}) });
      return side.any ? { inputTokens: side.inputTokens, outputTokens: side.outputTokens } : undefined;
    },
    markPendingBilled() {
      pendingBilled = true;
    },
    peekPendingBilled() {
      if (pendingBilled || !pending.any) return undefined;
      return { totalTokens: pending.inputTokens + pending.outputTokens, totalCostUsd: pending.usd };
    },
    blockReason,
    society(options) {
      const stopped = (reason: string): void => { societyStops.push(reason); };
      return options?.live === true
        ? { add: (usage) => spend.add(usage, "society"), blockReason: () => blockReason(), stopped }
        : { blockReason: (own) => blockReason(own), stopped };
    },
  };
  return spend;
}

/**
 * The line both surfaces show under a turn whose societies stopped at a session budget, such as
 * "1 society stopped at the session token budget; their finished work was kept", or `undefined` for none.
 */
export function formatSocietyBudgetStops(stops: readonly string[] | undefined): string | undefined {
  if (stops === undefined || stops.length === 0) return undefined;
  const reasons = [...new Set(stops)].join(" and the ");
  return `${stops.length} societ${stops.length === 1 ? "y" : "ies"} stopped at the ${reasons}; their finished work was kept`;
}

/**
 * One turn's usage reading: the lead run's own usage plus the side calls added since the last turn (societies,
 * task-tree and background lanes). `totalTokens` is the lead's reported total plus the side calls' input and
 * output: on Gemini the lead's total counts its thinking tokens, so the sentinel counts at least what it counted
 * for the lead's run alone. It is left out when the lead reported no total (the reading is then input plus output).
 */
export function mergeTurnUsage(
  lead: (TurnUsageTokens & { readonly totalTokens?: number }) | undefined,
  side: { readonly inputTokens: number; readonly outputTokens: number } | undefined,
): { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens?: number } {
  const sideIn = tokens(side?.inputTokens);
  const sideOut = tokens(side?.outputTokens);
  const leadTotal = lead?.totalTokens;
  return {
    inputTokens: tokens(lead?.inputTokens) + sideIn,
    outputTokens: tokens(lead?.outputTokens) + sideOut,
    ...(typeof leadTotal === "number" && Number.isFinite(leadTotal) ? { totalTokens: leadTotal + sideIn + sideOut } : {}),
  };
}

function tokens(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

// Imports for the session accumulator above, kept at the end so the lines the docs cite keep their numbers.
import { sentinelBudgetExceeded } from "../chat-sentinel.js";
import type { SocietySpendSession } from "../society/society-usage-ledger.js";

/**
 * A US-dollar amount as a budget prints it (the rule of SOC-S2-spend-c-b's `formatSessionUsd`, lead ruling 474
 * addendum 2 (3), and of lead ruling 502 (4)): from one cent up, and for zero, two decimals ("$0.42", "$1.00"). Under
 * one cent, rounded to two significant digits, trailing zeros dropped ("$0.000042", "$0.00001"), so a real amount or
 * budget never reads "$0.00". `omega society run`'s budget stop prints its amounts with it (society/run-budget.ts).
 */
export function formatSessionUsd(usd: number): string {
  if (!(usd > 0) || usd >= 0.01) return `$${usd.toFixed(2)}`;
  const decimals = 1 - Math.floor(Math.log10(usd));
  return `$${decimals <= 100 ? usd.toFixed(decimals).replace(/0+$/, "") : usd.toPrecision(2)}`;
}
