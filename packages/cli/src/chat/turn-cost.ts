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
  accrueSpend, modelCallPrice,
  modelListPrice,
  OMEGA_MODEL_LIST_PRICES,
  VERTEX_REGION_PLACEHOLDER,
  ZERO_SPEND,
  estimateRequestTokens,
  type ModelProvider,
  type ModelRequest,
  type OmegaModelPrice
} from "@omega/core";
import { createUsageCountingProvider } from "../society/usage-counter.js";
import { callsOfUsage, ModelCallAccount, type ModelCallRecord, type ModelCallTerms } from "./model-call-account.js";
import { routeBilling } from "../providers/resolve-selection.js";
import { gatewayTurnCost } from "./gateway-billed-cost.js";
import type { ChatRequestLedgerRow } from "./request-ledger.js";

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

/** Cache accounting for one settled turn, kept separate from the ordinary input/output totals. */
export interface ChatCacheTurn {
  readonly inputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheWriteInputTokens: number;
  readonly cacheWrite1hInputTokens: number;
  readonly hitRate?: number;
  readonly estimatedSavingsUsd?: number;
}

/** The cache fields exposed by `/cost`, the line HUD and the TUI HUD. */
export interface ChatCacheStatus {
  readonly cacheReadInputTokens: number;
  readonly cacheWriteInputTokens: number;
  readonly cacheWrite1hInputTokens: number;
  readonly hitRate?: number;
  readonly estimatedSavingsUsd?: number;
  readonly lastTurn?: ChatCacheTurn;
  readonly cacheMissNotice?: string;
}

function finiteTokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function cacheHitRate(inputTokens: number, cacheReadInputTokens: number): number | undefined {
  return inputTokens > 0 ? Math.min(1, cacheReadInputTokens / inputTokens) : undefined;
}

/** Add one usage reading to the session cache counters and retain its last-turn breakdown. */
export function recordChatCacheUsage(
  session: ChatSessionCost,
  usage: TurnUsageTokens | undefined,
  options: { readonly model?: string; readonly estimatedSavingsUsd?: number } = {}
): void {
  if (usage === undefined) return;
  const inputTokens = finiteTokenCount(usage.inputTokens);
  const cacheReadInputTokens = finiteTokenCount(usage.cacheReadInputTokens);
  const cacheWriteInputTokens = finiteTokenCount(usage.cacheWriteInputTokens);
  const cacheWrite1hInputTokens = Math.min(cacheWriteInputTokens, finiteTokenCount(usage.cacheWrite1hInputTokens));
  if (inputTokens === 0 && cacheReadInputTokens === 0 && cacheWriteInputTokens === 0) return;

  const previous = session.lastCacheTurn;
  const currentRate = cacheHitRate(inputTokens, cacheReadInputTokens);
  const previousRate = previous?.hitRate;
  if (
    previousRate !== undefined &&
    currentRate !== undefined &&
    currentRate < previousRate - 0.25 &&
    currentRate < previousRate * 0.6
  ) {
    const cause = session.lastCacheModel !== undefined && options.model !== undefined && session.lastCacheModel !== options.model
      ? "a model switch"
      : "a prompt or tool-set change, compaction, or resumed context";
    session.cacheMissNotice = `cache hit rate dropped from ${formatCachePercent(previousRate)} to ${formatCachePercent(currentRate)}; likely ${cause}`;
  }
  session.cacheReadInputTokens = (session.cacheReadInputTokens ?? 0) + cacheReadInputTokens;
  session.cacheWriteInputTokens = (session.cacheWriteInputTokens ?? 0) + cacheWriteInputTokens;
  session.cacheWrite1hInputTokens = (session.cacheWrite1hInputTokens ?? 0) + cacheWrite1hInputTokens;
  if (options.model !== undefined) session.lastCacheModel = options.model;
  session.lastCacheTurn = {
    inputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens,
    cacheWrite1hInputTokens,
    ...(currentRate !== undefined ? { hitRate: currentRate } : {}),
    ...(options.estimatedSavingsUsd !== undefined ? { estimatedSavingsUsd: options.estimatedSavingsUsd } : {})
  };
}

type ChatCacheCostSource = Pick<ChatSessionCost, "inputTokens" | "cacheReadInputTokens" | "cacheWriteInputTokens" | "cacheWrite1hInputTokens" | "cacheSavingsUsd" | "lastCacheTurn" | "cacheMissNotice">;

export function chatCacheStatus(cost: ChatCacheCostSource): ChatCacheStatus | undefined {
  const read = cost.cacheReadInputTokens ?? 0;
  const write = cost.cacheWriteInputTokens ?? 0;
  const write1h = cost.cacheWrite1hInputTokens ?? 0;
  const rate = cacheHitRate(cost.inputTokens, read);
  if (read === 0 && write === 0 && cost.lastCacheTurn === undefined) return undefined;
  return {
    cacheReadInputTokens: read,
    cacheWriteInputTokens: write,
    cacheWrite1hInputTokens: write1h,
    ...(rate !== undefined ? { hitRate: rate } : {}),
    ...((cost.cacheSavingsUsd ?? 0) > 0 ? { estimatedSavingsUsd: cost.cacheSavingsUsd! } : {}), // 0 also means "no price known"
    ...(cost.lastCacheTurn !== undefined ? { lastTurn: cost.lastCacheTurn } : {}),
    ...(cost.cacheMissNotice !== undefined ? { cacheMissNotice: cost.cacheMissNotice } : {})
  };
}

function formatCachePercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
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
 * USD at the list price for one settled turn on `providerId` (the active provider's id; `model` is the chat's `--model`; `vendor` is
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
  return usageCostUsd(providerId, usage, price);
}

/** Estimated savings from cache reads compared with charging those same prompt tokens at the input rate. */
export function estimateChatCacheSavingsUsd(
  providerId: string,
  usage: TurnUsageTokens | undefined,
  model?: string,
  vendor?: string
): number | undefined {
  return cacheSavedUsd(usage, chatTurnPrice(providerId, model, vendor));
}

/** One settled turn's price: its USD figure, or the reason it has none. */
export type ChatTurnCost =
  | { readonly usd: number; readonly cacheSavingsUsd?: number; readonly unpricedReason?: undefined }
  | { readonly usd?: undefined; readonly cacheSavingsUsd?: undefined; readonly unpricedReason: string };

const LOCAL_ROUTE = /^(?:ollama|lmstudio|echo)(?:$|:)/iu;

/** True when {@link priceChatTurn} prices this route at a vendor list price: not plan-billed, gateway-billed or local. */
export function chatRouteListPriced(providerId: string, route?: ModelProvider["route"]): boolean {
  const billing = routeBilling(route);
  return billing !== "plan" && billing !== "gateway" && !LOCAL_ROUTE.test(route?.providerId ?? providerId);
}

/**
 * The price of one settled turn, the ONE function both chat surfaces call, by how the route it ran on is billed:
 *
 * - a plan-billed route (`routeBilling` gives `plan`: the Codex endpoint by its endpoint id, a route built for an
 *   OAuth credential) is unpriced with {@link CHAT_PLAN_BILLED_REASON}, even for a model the list prices;
 * - the gateway route (`gateway`) costs what the gateway billed for the run's calls, else is unpriced with
 *   {@link CHAT_GATEWAY_NO_COST_REASON} (`gateway-billed-cost.ts`); never a list price by name;
 * - any other route is priced at its vendor's list price ({@link chatTurnPrice}), each call at the rate of its own
 *   service tier and prompt length (core's `modelCallPrice`), else unpriced with {@link CHAT_NO_LIST_PRICE_REASON}.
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
  /** Set when `usage` is an estimate of one call: what the call will ask for. A metered usage carries its own calls. */
  readonly call?: ModelCallTerms;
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
  if (LOCAL_ROUTE.test(input.route?.providerId ?? input.providerId)) {
    return { unpricedReason: "local usage · unpriced" };
  }
  const price = chatTurnPrice(input.providerId, input.model, input.route?.providerId);
  if (price === undefined) return { unpricedReason: CHAT_NO_LIST_PRICE_REASON };
  const calls = callsOfUsage(input.usage) ?? (input.call !== undefined ? [{ usage: input.usage, terms: input.call }] : []);
  const rated = calls.map(({ usage, terms }) => ({ usage, price: modelCallPrice(price, { ...terms, inputTokens: usage.inputTokens }) }));
  // Calls that all have one rate are priced as their sum, as a usage nobody metered is, at the list price.
  const parts = rated.some((call) => call.price !== rated[0]!.price) ? rated : [{ usage: input.usage, price: rated[0]?.price ?? price }];
  let usd = 0;
  let cacheSavingsUsd: number | undefined;
  for (const part of parts) {
    usd += usageCostUsd(input.providerId, part.usage, part.price);
    const saved = cacheSavedUsd(part.usage, part.price);
    if (saved !== undefined) cacheSavingsUsd = (cacheSavingsUsd ?? 0) + saved;
  }
  return { usd, ...(cacheSavingsUsd !== undefined ? { cacheSavingsUsd } : {}) };
}

function usageCostUsd(providerId: string, usage: TurnUsageTokens, price: OmegaModelPrice): number {
  return accrueSpend(ZERO_SPEND, usage, providerId, { [providerId]: price }).usd;
}

function cacheSavedUsd(usage: TurnUsageTokens | undefined, price: OmegaModelPrice | undefined): number | undefined {
  const read = finiteTokenCount(usage?.cacheReadInputTokens);
  if (read === 0 || price?.cacheReadPerMillionUsd === undefined) return undefined;
  return read / 1_000_000 * Math.max(0, price.inputPerMillionUsd - price.cacheReadPerMillionUsd);
}

/** A provider request's cumulative token reading, grouped by the work that caused it. */
export interface ChatUsageBucket {
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

/** The work a lead turn's physical request was made for. */
export type ChatTurnRequestSource = "lead" | "recovery" | "failover";

/** A lead turn's model responses, counted as they arrive, by the work each was made for. */
export type ChatTurnRequests = Partial<Record<ChatTurnRequestSource, ChatUsageBucket>>;

/** Count one model response into a turn's request tally. */
export function countTurnRequest(
  requests: ChatTurnRequests,
  source: ChatTurnRequestSource,
  usage: TurnUsageTokens,
): void {
  const bucket = (requests[source] ??= { requests: 0, inputTokens: 0, outputTokens: 0 });
  bucket.requests += 1;
  bucket.inputTokens += tokens(usage.inputTokens);
  bucket.outputTokens += tokens(usage.outputTokens);
}

/** The session request ledger shared by `/usage` and headless `--json` output. */
export interface ChatSessionUsageBreakdown {
  readonly protocol: "omega-chat-usage/v1";
  readonly lead: ChatUsageBucket;
  readonly side: {
    readonly lanes: ChatUsageBucket;
    readonly compaction: ChatUsageBucket;
    readonly recovery: ChatUsageBucket;
    readonly failover: ChatUsageBucket;
    readonly society: ChatUsageBucket;
    readonly other: ChatUsageBucket;
  };
}

export function zeroChatSessionUsage(): ChatSessionUsageBreakdown {
  const bucket = (): ChatUsageBucket => ({ requests: 0, inputTokens: 0, outputTokens: 0 });
  return {
    protocol: "omega-chat-usage/v1",
    lead: bucket(),
    side: { lanes: bucket(), compaction: bucket(), recovery: bucket(), failover: bucket(), society: bucket(), other: bucket() }
  };
}

/** The session total `/cost`, `/status`, `/health`, `/usage`, `/recap` and `/handoff` read, on both surfaces. */
export interface ChatCostChild {
  /** Stable lane or surface identifier (`bg-1`, `btw`, `foreground`, or `other`). */
  id: string;
  /** Model used by this child. */
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** USD of the priced calls only. */
  usd: number;
  priced: boolean;
  unpricedTurns?: number;
  unpricedReasons?: readonly string[];
}

export interface ChatSpendChildInput {
  readonly id: string;
  readonly model: string;
}

/** The cost child one call counts under, with the provider and route that produced it when known. */
export interface ChatSpendChild extends Pick<ChatSpendChildInput, "id" | "model"> {
  readonly providerId?: string;
  readonly route?: ModelProvider["route"];
}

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
  /** Request-level accounting; absent only for sessions created before this ledger shipped. */
  usage?: ChatSessionUsageBreakdown | undefined;
  /** Physical requests from the most recently settled turn, for `/cost --json`. */
  requests?: readonly ChatRequestLedgerRow[];
  /** Cumulative prompt-cache reads and writes, if a provider reported them. */
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  cacheWrite1hInputTokens?: number;
  /** Estimated savings from cache reads, when the active route has a published cache rate. */
  cacheSavingsUsd?: number;
  /** The most recent usage-bearing turn's cache breakdown. */
  lastCacheTurn?: ChatCacheTurn;
  /** A retained one-line warning when cache effectiveness drops sharply. */
  cacheMissNotice?: string;
  /** Model used by the last cache-bearing turn; internal comparison state. */
  lastCacheModel?: string;
  /** Per-surface and per-lane receipts. Their token and priced USD totals equal the session totals. */
  children?: ChatCostChild[];
}

/** Adds one turn's price to the session: its dollars, or one more unpriced turn and its reason. */
export function addChatTurnCost(session: ChatSessionCost, turn: ChatTurnCost | undefined): void {
  if (turn === undefined) {
    return;
  }
  if (turn.usd !== undefined) {
    session.usd += turn.usd;
    session.priced = true;
    if (turn.cacheSavingsUsd !== undefined) {
      session.cacheSavingsUsd = (session.cacheSavingsUsd ?? 0) + turn.cacheSavingsUsd;
    }
    return;
  }
  addUnpricedTurn(session, turn.unpricedReason);
}

/** Adds a turn's calls, priced by {@link priceModelCalls}: the dollars of the priced ones, and one unpriced turn when any had none. */
export function addModelCallsCost(session: ChatSessionCost, cost: ModelCallsCost): void {
  if (cost.usd !== undefined) {
    addChatTurnCost(session, {
      usd: cost.usd,
      ...(cost.cacheSavingsUsd !== undefined ? { cacheSavingsUsd: cost.cacheSavingsUsd } : {})
    });
  }
  if (cost.unpricedReason !== undefined) addUnpricedTurn(session, cost.unpricedReason);
}

/** What a set of model calls cost: the priced ones' dollars, and why the others have none. */
export interface ModelCallsCost {
  readonly usd?: number | undefined;
  readonly cacheSavingsUsd?: number | undefined;
  readonly unpricedReason?: string | undefined;
}

function addUnpricedTurn(session: ChatSessionCost, reason: string): void {
  session.unpricedTurns = (session.unpricedTurns ?? 0) + 1;
  const reasons = session.unpricedReasons ?? (session.unpricedReasons = []);
  if (!reasons.includes(reason)) {
    reasons.push(reason);
  }
}

/** The stop reason a society gives once the session's tokens pass `--token-budget`. */
export const SESSION_TOKEN_BUDGET_REASON = "session token budget";
/** The stop reason a society gives once the session's priced spend passes `--cost-budget-usd`. */
export const SESSION_COST_BUDGET_REASON = "session cost budget";

/**
 * SOC-S2 (SURF-02) — the session accumulator both chat surfaces use for spend the lead turn's own run does not
 * carry: every society turn's ledger and every background or task-tree lane. The same accumulator also records
 * request counts by work source, so subscription users can compare lead work with Omega's side calls.
 *
 * A lead turn's `RunOutput.usage` covers its own model calls only. The model calls a tool makes on the side (the
 * task-tree planner and direct nodes, a society's planner, members, peers and synthesizer, a background lane's run)
 * are `add`ed here as they finish: they reach the session cost at once, and the next `settleTurn` folds them into
 * that turn's sentinel reading. `blockReason` is the session budget a society checks before each member call.
 */
export type ChatSessionSpendSource = "side" | "lanes" | "compaction" | "recovery" | "failover" | "society";

/** A preflight hold for one side-call's conservative input/output estimate. */
export interface ChatSessionSpendReservation {
  readonly estimate: TurnUsageTokens;
  settle(usage: TurnUsageTokens | undefined, child?: ChatSpendChild): void;
  release(): void;
}

/** Wrap a provider so every physical side call reserves before dispatch and settles into this session. */
export function createChatSessionBudgetedProvider(
  provider: ModelProvider,
  getSpend: () => Pick<ChatSessionSpend, "reserve"> | undefined,
  options: {
    readonly countUsage?: boolean;
    /** The cost child a settled request is attributed to; the session default when absent. */
    readonly child?: (request: ModelRequest) => ChatSpendChild;
  } = {},
): ModelProvider {
  const reservations = new WeakMap<ModelRequest, ChatSessionSpendReservation>();
  return createUsageCountingProvider(
    provider,
    (usage, request) => {
      const reservation = reservations.get(request);
      if (reservation === undefined) return;
      if (options.countUsage === false) reservation.release();
      else reservation.settle(usage, options.child?.(request));
    },
    (request) => {
      const spend = getSpend();
      if (spend === undefined) return;
      const estimate = estimateRequestTokens(request.messages, request.maxOutputTokens ?? 1024, request.tools);
      reservations.set(request, spend.reserve({
        inputTokens: estimate.inputTokens,
        outputTokens: estimate.reservedOutputTokens,
      }));
    },
    (request) => reservations.get(request)?.release(),
    // A society's ledger, around this wrapper, counts these calls; this one only holds budget for them.
    { countsCalls: options.countUsage !== false },
  );
}

/**
 * Closes a turn that never settled (it failed, was stopped or was superseded) and adds each call it made to the session
 * as the lead's, so the budgets and `/cost` still see money that was spent. A call that finishes later adds itself.
 */
export function addUnsettledTurn(spend: Pick<ChatSessionSpend, "add"> | undefined, turn: ModelCallAccount, source: ChatTurnRequestSource = "lead"): void {
  turn.close();
  for (const call of turn.calls) spend?.add(call.usage, source, modelCallChild("foreground", call));
}

/** The cost child of one metered call: `id`, on the model and route that served it. */
export function modelCallChild(id: string, call: ModelCallRecord): ChatSpendChild {
  return { id, model: call.model, providerId: call.providerId, ...(call.route !== undefined ? { route: call.route } : {}) };
}

/**
 * Runs `work` outside the lead's turn (`/btw`, `/plan`, a compaction): each model call it makes is added to the session
 * as it finishes, once, under `child`. An attempt that reported usage and was sent again is a call too.
 *
 * `reported` reads the usage the result itself carries. It is added only when no call of `work` was metered: the
 * provider was not built by the chat, so its result is the only reading there is.
 */
export async function runAsSessionSpend<T>(
  spend: Pick<ChatSessionSpend, "add"> | undefined,
  source: ChatSessionSpendSource,
  child: ChatSpendChildInput,
  work: () => Promise<T>,
  reported: (result: T) => TurnUsageTokens | undefined,
): Promise<T> {
  if (spend === undefined) return work();
  const account = new ModelCallAccount((call) => spend.add(call.usage, source, modelCallChild(child.id, call)));
  const result = await account.run(work);
  if (account.calls.length === 0) spend.add(reported(result), source, child);
  return result;
}

/** The model and route that produced one side call's usage. */
export interface ChatSpendAttribution {
  readonly providerId: string;
  readonly model?: string;
  readonly route?: ModelProvider["route"];
}

export interface ChatSessionSpend {
  /** The session cost this accumulator writes (`/cost` reads it). */
  readonly cost: ChatSessionCost;
  /** Add usage spent outside the lead's own run: to the cost now (priced on the child's own route when it names one) and to the next settled turn. */
  add(usage: TurnUsageTokens | undefined, source?: "lead" | ChatSessionSpendSource, child?: ChatSpendChild): void;
  /** Record a lead request on surfaces that settle the sentinel separately from the spend accumulator. */
  recordLead(usage: TurnUsageTokens | undefined): void;
  /** Record a side request without adding its cost a second time. */
  recordSide(usage: TurnUsageTokens | undefined, source?: ChatSessionSpendSource): void;
  /**
   * Record a settled lead turn by its physical requests (one per model response, under the lead, a retry's recovery
   * or a failover), without adding its cost. With no per-request readings the turn counts once under `fallback`.
   */
  recordTurn(usage: TurnUsageTokens | undefined, requests: ChatTurnRequests | undefined, fallback?: ChatTurnRequestSource): void;
  /**
   * Hold a conservative side-call estimate before dispatch, so a society checking the budgets meanwhile sees the call;
   * reported usage replaces it on settle. It never refuses: the session budgets warn, and only `--max-budget-usd` stops.
   */
  reserve(estimate: TurnUsageTokens): ChatSessionSpendReservation;
  /**
   * Settle a lead turn: add its run's own usage to the cost, and return the turn's whole usage (the lead's plus
   * everything added since the last settle, `mergeTurnUsage`) and its USD, `undefined` when the model has no rate.
   * `cost` is the price of the turn's own calls when they were metered; without it the usage is priced on the lead's route.
   */
  settleTurn(lead: (TurnUsageTokens & { readonly totalTokens?: number }) | undefined, requests?: ChatTurnRequests, cost?: ModelCallsCost): {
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
  society(options?: { readonly live?: boolean; readonly childPrefix?: string }): SocietySpendSession;
}

export function createChatSessionSpend(input: {
  readonly cost: ChatSessionCost;
  readonly getModel: () => string;
  readonly tokenBudget?: number;
  readonly costBudgetUsd?: number;
  /** Production callers bind the actual provider id, model and route to priceChatTurn; retain the original usage object. */
  readonly priceUsage?: (usage: TurnUsageTokens, attribution?: ChatSpendAttribution) => ChatTurnCost | undefined;
  /** Called after each `add` to move the HUD; dollars have already been recorded once. */
  readonly onAdd?: (usage: TurnUsageTokens, billed: ModelCallsCost | undefined, source: "lead" | ChatSessionSpendSource, child?: ChatSpendChild) => void;
  /** Default child identity for the lead run. */
  readonly foreground?: Pick<ChatSpendChildInput, "id" | "model">;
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
  // Resolved on every write: `/new`, `/clear` and a resume replace `cost.usage`, and this accumulator outlives them.
  const ledgerBucket = (source: "lead" | ChatSessionSpendSource): ChatUsageBucket => {
    const usageLedger = cost.usage ?? (cost.usage = zeroChatSessionUsage());
    if (source === "lead") return usageLedger.lead;
    return source === "society" ? usageLedger.side.society
      : source === "lanes" ? usageLedger.side.lanes
        : source === "compaction" ? usageLedger.side.compaction
          : source === "recovery" ? usageLedger.side.recovery
            : source === "failover" ? usageLedger.side.failover
              : usageLedger.side.other;
  };
  const recordUsage = (usage: TurnUsageTokens, source: "lead" | ChatSessionSpendSource): void => {
    const bucket = ledgerBucket(source);
    bucket.requests += 1;
    bucket.inputTokens += tokens(usage.inputTokens);
    bucket.outputTokens += tokens(usage.outputTokens);
  };
  // One lead turn counted by its physical requests; tokens the per-request readings miss stay under `fallback`.
  const recordTurnRequests = (
    usage: TurnUsageTokens | undefined,
    requests: ChatTurnRequests | undefined,
    fallback: ChatTurnRequestSource,
  ): void => {
    let inputTokens = 0;
    let outputTokens = 0;
    let anyCounted = false;
    for (const source of ["lead", "recovery", "failover"] as const) {
      const counted = requests?.[source];
      if (counted === undefined || counted.requests === 0) continue;
      anyCounted = true;
      const bucket = ledgerBucket(source);
      bucket.requests += counted.requests;
      bucket.inputTokens += counted.inputTokens;
      bucket.outputTokens += counted.outputTokens;
      inputTokens += counted.inputTokens;
      outputTokens += counted.outputTokens;
    }
    if (usage === undefined) return;
    if (!anyCounted) {
      recordUsage(usage, fallback);
      return;
    }
    const bucket = ledgerBucket(fallback);
    bucket.inputTokens += Math.max(0, tokens(usage.inputTokens) - inputTokens);
    bucket.outputTokens += Math.max(0, tokens(usage.outputTokens) - outputTokens);
  };
  let reservedInputTokens = 0;
  let reservedOutputTokens = 0;
  let reservedUsd = 0;
  const price = (usage: TurnUsageTokens, attribution?: ChatSpendAttribution): ChatTurnCost | undefined => input.priceUsage !== undefined
    ? input.priceUsage(usage, attribution)
    : priceChatTurn({
        providerId: attribution?.providerId ?? input.getModel(),
        usage,
        ...(attribution?.model !== undefined ? { model: attribution.model } : {}),
        ...(attribution?.route !== undefined ? { route: attribution.route } : {})
      });
  const addToCost = (usage: TurnUsageTokens, child?: ChatSpendChild, metered?: ModelCallsCost): ModelCallsCost | undefined => {
    // A child that names its provider is priced on its own route; otherwise the session's model prices it.
    const billed: ModelCallsCost | undefined = metered ?? price(usage, child?.providerId === undefined ? undefined : {
      providerId: child.providerId,
      model: child.model,
      ...(child.route !== undefined ? { route: child.route } : {})
    });
    cost.inputTokens += tokens(usage.inputTokens);
    cost.outputTokens += tokens(usage.outputTokens);
    if (billed !== undefined) addModelCallsCost(cost, billed);
    recordChatCacheUsage(cost, usage, {
      model: input.getModel(),
      ...(billed?.cacheSavingsUsd !== undefined ? { estimatedSavingsUsd: billed.cacheSavingsUsd } : {})
    });
    if (child !== undefined) {
      const row = cost.children?.find((entry) => entry.id === child.id)
        ?? (() => {
          const created: ChatCostChild = { id: child.id, model: child.model, inputTokens: 0, outputTokens: 0, usd: 0, priced: false };
          (cost.children ??= []).push(created);
          return created;
        })();
      row.inputTokens += tokens(usage.inputTokens);
      row.outputTokens += tokens(usage.outputTokens);
      if (billed?.usd !== undefined) {
        row.usd += billed.usd;
        row.priced = true;
      }
      if (billed?.unpricedReason !== undefined) {
        row.unpricedTurns = (row.unpricedTurns ?? 0) + 1;
        const reasons = row.unpricedReasons === undefined ? [] : [...row.unpricedReasons];
        if (!reasons.includes(billed.unpricedReason)) reasons.push(billed.unpricedReason);
        row.unpricedReasons = reasons;
      }
    }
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
    const totals = {
      totalTokens: spent.totalTokens + reservedInputTokens + reservedOutputTokens + extraTokens,
      totalCostUsd: spent.totalCostUsd + reservedUsd + extraUsd
    };
    if (sentinelBudgetExceeded(totals, { tokenBudget: input.tokenBudget })) return SESSION_TOKEN_BUDGET_REASON;
    if (sentinelBudgetExceeded(totals, { costBudgetUsd: input.costBudgetUsd })) return SESSION_COST_BUDGET_REASON;
    return undefined;
  };
  const spend: ChatSessionSpend = {
    cost,
    reserve(estimate) {
      const normalized = {
        inputTokens: tokens(estimate.inputTokens),
        outputTokens: tokens(estimate.outputTokens),
      };
      const billed = price(normalized);
      reservedInputTokens += normalized.inputTokens;
      reservedOutputTokens += normalized.outputTokens;
      if (billed?.usd !== undefined) reservedUsd += billed.usd;
      let active = true;
      const release = (): void => {
        if (!active) return;
        active = false;
        reservedInputTokens -= normalized.inputTokens;
        reservedOutputTokens -= normalized.outputTokens;
        if (billed?.usd !== undefined) reservedUsd -= billed.usd;
      };
      return {
        estimate: normalized,
        settle(usage, child) {
          if (!active) return;
          release();
          spend.add(usage, "side", child);
        },
        release,
      };
    },
    add(usage, source = "side", child) {
      if (usage === undefined) return;
      const billed = addToCost(usage, child ?? { id: source, model: input.getModel() });
      recordUsage(usage, source);
      pending.inputTokens += tokens(usage.inputTokens);
      pending.outputTokens += tokens(usage.outputTokens);
      pending.any = true;
      if (billed?.usd !== undefined) {
        pending.usd += billed.usd;
        pending.priced = true;
      }
      if (billed?.unpricedReason !== undefined) pending.unpricedReason ??= billed.unpricedReason;
      input.onAdd?.(usage, billed, source, child);
    },
    recordLead(usage) {
      if (usage !== undefined) recordUsage(usage, "lead");
    },
    recordSide(usage, source = "side") {
      if (usage !== undefined) recordUsage(usage, source);
    },
    recordTurn(usage, requests, fallback = "lead") {
      recordTurnRequests(usage, requests, fallback);
    },
    settleTurn(lead, requests, metered) {
      const leadCost = lead === undefined ? undefined : addToCost(lead, input.foreground ?? { id: "foreground", model: input.getModel() }, metered);
      if (requests !== undefined) recordTurnRequests(lead, requests, "lead");
      else if (lead !== undefined) recordUsage(lead, "lead");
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
      const prefix = options?.childPrefix;
      const childIdentity = (child?: SocietySpendAttribution): ChatSpendChild | undefined =>
        child === undefined ? undefined : { ...child, id: prefix === undefined ? child.id : `${prefix}:${child.id}`, model: child.model ?? input.getModel() };
      return options?.live === true
        ? { add: (usage, child) => spend.add(usage, "society", childIdentity(child)), blockReason: () => blockReason(), stopped }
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
import type { SocietySpendAttribution, SocietySpendSession } from "../society/society-usage-ledger.js";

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
