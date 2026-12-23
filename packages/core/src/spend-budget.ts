/**
 * Pre-inference spend budget (`omega-spend-budget/v0`).
 *
 * Turn-budget bounds how MANY model calls a run makes; it does not bound what they COST. For
 * enterprise use the harder requirement is "this run / agent / workflow may not spend more than X" —
 * enforced BEFORE the call fires, not discovered on the invoice. This module estimates a request's
 * cost from its messages, accrues actual usage as the run proceeds, and decides — fail-closed —
 * whether the NEXT call may fire. It is dependency-free (a conservative UTF-8 upper bound for hard
 * mode, a char/4 advisory heuristic, and conservative built-in/authoritative custom USD rates), and
 * the runtime guards it DEFAULT-OFF so an unset policy is byte-identical.
 *
 * It changes EXECUTION (a blocked call never fires), not the prompt — the throw is a typed
 * `OmegaSpendBudgetExceededError` the caller can catch and surface as a budget error.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { forwardedCountTokens } from "./model-token-count.js";
import {
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type ContentPart,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelToolSchema,
  type ModelUsage
} from "./types.js";
import { projectModelRequestForProviderToolResultMedia } from "./model-provider-media.js";
import { isRefusedModelRequest, modelRequestDispatchState } from "./model-provider-http-error.js";
import { DEFAULT_OUTPUT_RESERVE_TOKENS, deriveOutputReserveTokens } from "./model-output-reserve.js";
import { DEFAULT_MODEL_OUTPUT_ALLOWANCE } from "./default-output-allowance.js";
import { modelProviderDeclaration } from "./model-provider-declaration.js";
import { carryPhysicalRouteUncertainty, physicalProviderMap } from "./model-provider-physical-map.js";
import { carryAppliedDefaultsReader, modelServerEndpoints } from "./trace-context/embedding-telemetry-fields.js";
import { withModelRequestOptionScope } from "./model-request-option-snapshot.js";
import { createId } from "./id.js"; import { modelListPrice, OMEGA_MODEL_LIST_PRICES, VERTEX_REGION_PLACEHOLDER } from "./model-list-prices.js";
import { normalizeUsageForSettlement, outputAgainstCap, reportedBilledOutput, tokenCount } from "./spend-usage.js";

export const OMEGA_SPEND_BUDGET_PROTOCOL = "omega-spend-budget/v0" as const;
export const OMEGA_SPEND_BUDGET_LEDGER_PROTOCOL = "omega-spend-budget/v1" as const;
export const OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY = "omegaNestedModelProvider" as const;
export const OMEGA_SPEND_LEDGER_ID_METADATA_KEY = "omegaSpendLedgerId" as const;

/** USD price for one model, per million tokens (input vs output priced separately). */
export interface OmegaModelPrice {
  readonly inputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
  /** Rate for prompt tokens read from the provider's cache. Absent: charged at {@link inputPerMillionUsd}. */
  readonly cacheReadPerMillionUsd?: number;
  /** Rate for prompt tokens written to the provider's cache. Absent: charged at {@link inputPerMillionUsd}; a hard budget on a provider that declares `cacheWriteTtl` uses 1.25 times it. */
  readonly cacheWritePerMillionUsd?: number;
  /**
   * Rate for prompt tokens written to the provider's cache with a one-hour lifetime (Anthropic `promptCacheTtl: "1h"`).
   * Absent: twice {@link inputPerMillionUsd}, Anthropic's published one-hour write rate.
   */
  readonly cacheWrite1hPerMillionUsd?: number;
}

/** The rate for one-hour cache writes: the price's own, else twice the input rate. */
export function cacheWrite1hRate(price: OmegaModelPrice): number {
  return price.cacheWrite1hPerMillionUsd ?? price.inputPerMillionUsd * 2;
}

/**
 * USD to add to an input-rate charge for the cached part of a prompt. Cache tokens are already inside
 * `inputTokens` (charged at the input rate); this moves them to their own rates when the price sets them.
 *
 * They are a breakdown of that count, so at most `inputTokens` of them move: the count the base charge priced
 * at the input rate, `usage.inputTokens` by default, none when unknown. A report claiming more cached tokens
 * than that (any OpenAI-compatible server or proxy can send one) is cut to it, keeping the dearer rate first,
 * so a call is never priced below zero and an ambiguous report is overcharged rather than letting a hard
 * ceiling become advisory.
 */
export function cacheRateAdjustmentUsd(
  usage: {
    readonly inputTokens?: number;
    readonly cacheReadInputTokens?: number;
    readonly cacheWriteInputTokens?: number;
    readonly cacheWrite1hInputTokens?: number;
  } | undefined,
  price: OmegaModelPrice | undefined,
  inputTokens: number | undefined = usage?.inputTokens
): number {
  if (usage === undefined || price === undefined) {
    return 0;
  }
  const write = usage.cacheWriteInputTokens ?? 0;
  const write1h = Math.min(Math.max(usage.cacheWrite1hInputTokens ?? 0, 0), write);
  const classes = [
    { tokens: write - write1h, rate: price.cacheWritePerMillionUsd },
    { tokens: write1h, rate: cacheWrite1hRate(price) },
    { tokens: usage.cacheReadInputTokens, rate: price.cacheReadPerMillionUsd }
  ].filter((entry): entry is { tokens: number; rate: number } =>
    entry.tokens !== undefined && entry.tokens > 0 && entry.rate !== undefined && Number.isFinite(entry.rate) && entry.rate >= 0
  ).sort((a, b) => b.rate - a.rate);
  let unmoved = inputTokens !== undefined && Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  let usd = 0;
  for (const { tokens, rate } of classes) {
    const moved = Math.min(tokens, unmoved);
    unmoved -= moved;
    usd += (moved / 1_000_000) * (rate - price.inputPerMillionUsd);
  }
  return usd;
}

const BUILT_IN_LIST_PRICES = OMEGA_MODEL_LIST_PRICES.filter((listed) => listed.builtIn);
const BUILT_IN_PRICES: ReadonlySet<OmegaModelPrice> = new Set(BUILT_IN_LIST_PRICES.map((listed) => listed.price));
/**
 * Built-in prices for the physical provider identity, by provider id: what a spend budget with no `priceTable` charges.
 * DERIVED from the one price table, never a copy of it: every exact id of each `builtIn` entry of
 * {@link OMEGA_MODEL_LIST_PRICES} maps to that entry's own price object, so a built-in price changes only with the list
 * and the pinned reading of its vendor's page. Canonical Vertex ids identify the global route; regional constructors
 * qualify their ids with @location, including explicitly supplied aliases ({@link knownModelPrice} prices those).
 *
 * The entries, read 2026-10-24 (UTC) from the same Google Cloud page: Gemini 3.5 Flash on Vertex AI, global
 * $1.50/$9.00 and non-global $1.65/$9.90 per million input/output tokens, cached input $0.15/$0.165; GLM-5 on Vertex
 * AI model-as-a-service (`vertex-maas:zai-org/glm-5-maas`), global route only (the page gives no regional GLM rate),
 * $1.00/$3.20, cache hit $0.10. These are ordinary requests, not priority, batch, flex, or a cache-storage tariff.
 * Previously recorded settlements keep their stored amounts; only newly reserved calls use these rates. An explicitly
 * supplied {@link OmegaSpendBudgetPolicy.priceTable} remains authoritative, including absent entries: a caller can
 * fail closed when any fallback is unpriced.
 */
export const OMEGA_KNOWN_MODEL_PRICES: Readonly<Record<string, OmegaModelPrice>> = Object.freeze(Object.fromEntries(
  BUILT_IN_LIST_PRICES.flatMap((listed) => listed.ids.filter((id) => !id.endsWith(`@${VERTEX_REGION_PLACEHOLDER}`))
    .map((id) => [id, listed.price] as const))
));
/** The built-in price of a provider id, or `undefined`: its list price ({@link modelListPrice}) when that is a
 *  `builtIn` entry's: an exact id, or a Vertex AI id at any `@<location>` in any case; `vertex-maas:` only exactly. */
export function knownModelPrice(modelId: string): OmegaModelPrice | undefined {
  // modelListPrice takes a Vertex AI id's location as its global or regional entry; GLM-5's vertex-maas: ids have no
  // regional entry, so `vertex-maas:zai-org/glm-5-maas@us-central1` stays unpriced, as the page gives no such rate.
  const listed = modelListPrice(modelId);
  if (listed === undefined || !BUILT_IN_PRICES.has(listed)) {
    return undefined;
  }
  return listed;
}

export type OmegaSpendBudgetMode = "block" | "warn";

/**
 * A spend ceiling enforced before each model call. Limits are per the scope the caller accrues into
 * (the runtime accrues per-run). At least one of `maxRunTokens` / `maxRunUsd` should be set. A USD
 * limit uses the conservative built-in table when `priceTable` is absent. When a custom table is
 * supplied it is authoritative and requires an exact model entry; block mode fails closed before
 * dispatch when the model cannot be priced.
 */
export interface OmegaSpendBudgetPolicy {
  /**
   * Token limit for one run. Before each model call, the tokens spent so far plus the call's estimate
   * (its input plus `reserveOutputTokens`) must not exceed it.
   */
  readonly maxRunTokens?: number;
  /**
   * Cost limit for one run, in US dollars, checked before each model call like `maxRunTokens`. A model
   * with no price entry cannot be checked: `block` mode refuses the call.
   */
  readonly maxRunUsd?: number;
  /**
   * Per-call generated-token reserve and, in hard mode, provider-side cap (including reasoning).
   * Unset in hard mode: derive 1,024–8,192 from a declared output limit; an undeclared reasoning route
   * gets 8,192, other undeclared routes 1,024. Remaining affordability can lower any cap. An explicit
   * request maxOutputTokens takes precedence. Warn-mode estimates retain the 1,024 fallback.
   */
  readonly reserveOutputTokens?: number;
  /** Authoritative per-model USD overrides. When supplied, missing/invalid entries fail closed. */
  readonly priceTable?: Readonly<Record<string, OmegaModelPrice>>;
  /**
   * `block` (default) throws fail-closed; `warn` allows the call and only signals.
   *
   * @default "block"
   */
  readonly mode?: OmegaSpendBudgetMode;
}

/** Running spend accrued across a run. `usd` stays 0 when the model cannot be priced. */
export interface OmegaSpend {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly usd: number; readonly unpricedCalls?: number;
}

export interface OmegaSpendEstimate {
  readonly inputTokens: number;
  readonly reservedOutputTokens: number;
  readonly totalTokens: number;
  /** Estimated USD for this call; undefined when the model has no price-table entry. */
  readonly usd?: number;
}

export const ZERO_SPEND: OmegaSpend = { inputTokens: 0, outputTokens: 0, totalTokens: 0, usd: 0 };

/**
 * The flat allowance a call gets when its route declares no output limit of its own. Defined beside the
 * derivation that raises it (`model-output-reserve.ts`) so there is ONE definition of "what a call gets
 * when nobody chose", and bound to this module's historical name.
 */
const DEFAULT_RESERVE_OUTPUT_TOKENS = DEFAULT_OUTPUT_RESERVE_TOKENS;
/** Rough, provider-agnostic heuristic: ~4 characters per token. Deliberately conservative-simple. */
const CHARS_PER_TOKEN = 4;
const HARD_REQUEST_OVERHEAD_TOKENS = 32;
const HARD_MESSAGE_OVERHEAD_TOKENS = 16;
const HARD_TOOL_OVERHEAD_TOKENS = 32;

function contentText(content: string | ContentPart[]): string {
  if (typeof content === "string") {
    return content;
  }
  // Serialize structured parts so text + tool args + image refs all contribute to the estimate.
  return content.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ");
}

/** Estimate the token cost of a message list (input) plus a reserved output allowance. */
export function estimateRequestTokens(
  messages: readonly Message[],
  reserveOutputTokens: number = DEFAULT_RESERVE_OUTPUT_TOKENS,
  tools: readonly ModelToolSchema[] = []
): OmegaSpendEstimate {
  let chars = 0;
  for (const message of messages) {
    chars += contentText(message.content).length;
    if (message.toolCalls) {
      chars += JSON.stringify(message.toolCalls).length;
    }
    if (message.name) chars += message.name.length;
  }
  // Gemini charges function declarations as input context. Serialize every declaration field so
  // tool-heavy agents cannot bypass the preflight estimate with a tiny message and a large schema.
  for (const tool of tools) {
    chars += JSON.stringify({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.metadata !== undefined ? { metadata: tool.metadata } : {})
    }).length;
  }
  const inputTokens = Math.ceil(chars / CHARS_PER_TOKEN);
  const reserved = Math.max(0, Math.floor(reserveOutputTokens));
  return { inputTokens, reservedOutputTokens: reserved, totalTokens: inputTokens + reserved };
}

/**
 * Local upper bound used to derive a hard provider output cap without a tokenizer network call.
 * UTF-8 byte length bounds byte-fallback tokenization, while explicit per-request/message/function
 * overhead covers provider framing that is absent from authored text. This intentionally overcounts
 * ordinary prompts; advisory mode continues to use the smaller chars/4 estimate above.
 */
export function estimateHardRequestInputTokens(
  messages: readonly Message[],
  tools: readonly ModelToolSchema[] = []
): number {
  // Count the complete authored structure, including JSON keys, delimiters, escaped control
  // characters, message metadata, tool calls, and function declarations. One token per UTF-8 byte
  // is a conservative byte-fallback bound; the additive framing allowance covers provider-owned
  // request/message/function wrappers that are not represented in the authored objects.
  const authoredStructure = JSON.stringify({ messages, tools });
  return utf8Bytes(authoredStructure) +
    HARD_REQUEST_OVERHEAD_TOKENS +
    messages.length * HARD_MESSAGE_OVERHEAD_TOKENS +
    tools.length * HARD_TOOL_OVERHEAD_TOKENS;
}

/**
 * Upper-bound a provider's fully serialized input. A provider adapter calls this only after it has
 * converted Omega messages/tool calls/content parts into its native wire shape. UTF-8 byte count is
 * an upper bound for byte-backed tokenizer tokens; `providerFramingTokens` covers native special
 * tokens/wrappers that are billable but absent from JSON. Hard mode never invents that allowance: the
 * adapter owns and declares it through `ModelProvider.hardBudget`.
 */
export function estimateSerializedInputTokensUpperBound(
  serializedNativeRequest: unknown,
  providerFramingTokens: number
): number {
  if (!Number.isSafeInteger(providerFramingTokens) || providerFramingTokens < 0) {
    throw new RangeError("providerFramingTokens must be a non-negative safe integer.");
  }
  const serialized = JSON.stringify(serializedNativeRequest);
  if (serialized === undefined) {
    throw new TypeError("Provider hard estimator could not serialize the native request.");
  }
  const estimate = utf8Bytes(serialized) + providerFramingTokens;
  if (!Number.isSafeInteger(estimate) || estimate <= 0) {
    throw new RangeError("Provider hard estimator returned an invalid input-token upper bound.");
  }
  return estimate;
}

/** USD for an (input,output) token split at a model's price, or undefined when unpriced. */
export function priceTokensUsd(
  inputTokens: number,
  outputTokens: number,
  modelId: string,
  priceTable?: Readonly<Record<string, OmegaModelPrice>>
): number | undefined {
  const price = resolveModelPrice(modelId, priceTable);
  if (price === undefined) {
    return undefined;
  }
  return (inputTokens / 1_000_000) * price.inputPerMillionUsd + (outputTokens / 1_000_000) * price.outputPerMillionUsd;
}

/** Attach an estimated USD to an estimate using a model's price (no-op when unpriced). */
export function priceEstimateUsd(
  estimate: OmegaSpendEstimate,
  modelId: string,
  priceTable?: Readonly<Record<string, OmegaModelPrice>>
): OmegaSpendEstimate {
  const usd = priceTokensUsd(estimate.inputTokens, estimate.reservedOutputTokens, modelId, priceTable);
  return usd === undefined ? estimate : { ...estimate, usd };
}

/**
 * Fold one model call's actual usage into a running spend (USD added when priced).
 *
 * Internal reasoning tokens are GENERATED tokens billed at the output rate, so they accrue into the
 * output dimension. Dropping them here would undercharge every thinking model.
 */
export function accrueSpend(
  spent: OmegaSpend,
  usage: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly reasoningTokens?: number;
    readonly totalTokens?: number;
    readonly cacheReadInputTokens?: number;
    readonly cacheWriteInputTokens?: number;
    readonly cacheWrite1hInputTokens?: number;
  } | undefined,
  modelId: string,
  priceTable?: Readonly<Record<string, OmegaModelPrice>>
): OmegaSpend {
  if (usage === undefined) {
    return spent;
  }
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0);
  const totalTokens = usage.totalTokens ?? inputTokens + outputTokens;
  const baseUsd = priceTokensUsd(inputTokens, outputTokens, modelId, priceTable);
  const usd = baseUsd === undefined
    ? 0
    : baseUsd + cacheRateAdjustmentUsd(usage, resolveModelPrice(modelId, priceTable), inputTokens);
  return {
    inputTokens: spent.inputTokens + inputTokens,
    outputTokens: spent.outputTokens + outputTokens,
    totalTokens: spent.totalTokens + totalTokens,
    usd: spent.usd + usd
  };
}

/**
 * What a refusal is about. `tokens` and `usd` mean a limit would be crossed and carry that limit.
 * `capability` means the provider lacks a declaration a hard budget needs (maxOutputTokens enforcement,
 * a hard input-token estimator, or a price) — no limit was evaluated, so the decision carries none.
 */
export type OmegaSpendBudgetDimension = "tokens" | "usd" | "capability";

export interface OmegaSpendBudgetDecision {
  /** `ok` allows the call; `block`/`warn` mirror the policy mode when a limit would be crossed. */
  readonly status: "ok" | OmegaSpendBudgetMode;
  readonly dimension?: OmegaSpendBudgetDimension;
  readonly limit?: number;
  readonly projected?: number;
  readonly reason?: string;
}

/**
 * Decide whether the next model call may fire. `projected = spent + estimate` per dimension; the
 * FIRST crossed limit determines the decision. USD is only checked when the estimate carries a USD
 * figure (priced model). A configured USD ceiling with no price fails closed instead of silently
 * disabling that dimension. Returns `ok` when within budget.
 */
export function evaluateSpendBudget(input: {
  readonly policy: OmegaSpendBudgetPolicy;
  readonly spent: OmegaSpend;
  readonly estimate: OmegaSpendEstimate;
}): OmegaSpendBudgetDecision {
  const { policy, spent, estimate } = input;
  const mode: OmegaSpendBudgetMode = policy.mode ?? "block";

  if (policy.maxRunTokens !== undefined) {
    const projected = spent.totalTokens + estimate.totalTokens;
    if (projected > policy.maxRunTokens) {
      return {
        status: mode,
        dimension: "tokens",
        limit: policy.maxRunTokens,
        projected,
        reason: `Projected run tokens ${projected} would exceed budget ${policy.maxRunTokens} (spent ${spent.totalTokens} + estimated ${estimate.totalTokens}).`
      };
    }
  }

  if (policy.maxRunUsd !== undefined && estimate.usd === undefined) {
    return {
      status: mode,
      dimension: "usd",
      limit: policy.maxRunUsd,
      projected: spent.usd,
      reason: "Configured USD budget cannot be enforced because this model has no valid price-table entry."
    };
  }

  if (policy.maxRunUsd !== undefined && estimate.usd !== undefined) {
    const projected = spent.usd + estimate.usd;
    if (projected > policy.maxRunUsd) {
      return {
        status: mode,
        dimension: "usd",
        limit: policy.maxRunUsd,
        projected,
        reason: `Projected run cost $${projected.toFixed(4)} would exceed budget $${policy.maxRunUsd.toFixed(4)} (spent $${spent.usd.toFixed(4)} + estimated $${estimate.usd.toFixed(4)}).`
      };
    }
  }

  return { status: "ok" };
}

export interface OmegaSpendBudgetCallPlan {
  /** Conservative input plus the maximum output this call is allowed to consume. */
  readonly estimate: OmegaSpendEstimate;
  /** Provider-side output ceiling. Present for every hard token/USD plan that needs an output bound. */
  readonly maxOutputTokens?: number;
  readonly decision: OmegaSpendBudgetDecision; readonly unpriced?: boolean;
}

/**
 * Plan one paid model call against the remaining run budget.
 *
 * In block mode, token and priced-USD ceilings are converted to affordable output-token counts and
 * the stricter count becomes the provider request's `maxOutputTokens`. At least one output token must
 * fit; otherwise the call is refused before dispatch. Warn mode preserves its advisory semantics and
 * does not constrain the provider.
 */
export function planSpendBudgetCall(input: {
  readonly policy: OmegaSpendBudgetPolicy;
  readonly spent: OmegaSpend;
  readonly messages: readonly Message[];
  readonly tools?: readonly ModelToolSchema[];
  readonly modelId: string;
}): OmegaSpendBudgetCallPlan {
  const { policy, spent, messages, modelId } = input;
  const tools = input.tools ?? [];
  const mode = policy.mode ?? "block";
  const hardInputTokens = estimateHardRequestInputTokens(messages, tools);
  const inputOnly: OmegaSpendEstimate = {
    inputTokens: hardInputTokens,
    reservedOutputTokens: 0,
    totalTokens: hardInputTokens
  };

  if (mode === "warn") {
    const estimate = priceEstimateUsd(
      estimateRequestTokens(messages, policy.reserveOutputTokens, tools),
      modelId,
      policy.priceTable
    );
    return { estimate, decision: evaluateSpendBudget({ policy, spent, estimate }) };
  }

  const outputBounds: number[] = [];
  if (policy.maxRunTokens !== undefined) {
    const affordable = Math.floor(policy.maxRunTokens - spent.totalTokens - inputOnly.inputTokens);
    if (affordable < 1) {
      const projected = spent.totalTokens + inputOnly.inputTokens + 1;
      return {
        estimate: inputOnly,
        decision: {
          status: "block",
          dimension: "tokens",
          limit: policy.maxRunTokens,
          projected,
          reason: `No output token fits the remaining token budget ${policy.maxRunTokens} (spent ${spent.totalTokens} + estimated input ${inputOnly.inputTokens}).`
        }
      };
    }
    outputBounds.push(affordable);
  }

  const price = resolveModelPrice(modelId, policy.priceTable);
  if (policy.maxRunUsd !== undefined) {
    if (price === undefined) {
      const estimate = inputOnly;
      return { estimate, decision: evaluateSpendBudget({ policy, spent, estimate }) };
    }
    const inputUsd = priceTokensUsd(inputOnly.inputTokens, 0, modelId, policy.priceTable)!;
    const remainingUsd = policy.maxRunUsd - spent.usd - inputUsd;
    const outputPerTokenUsd = price.outputPerMillionUsd / 1_000_000;
    if (remainingUsd < 0 || (outputPerTokenUsd > 0 && Math.floor(remainingUsd / outputPerTokenUsd) < 1)) {
      const projected = spent.usd + inputUsd + outputPerTokenUsd;
      return {
        estimate: { ...inputOnly, usd: inputUsd },
        decision: {
          status: "block",
          dimension: "usd",
          limit: policy.maxRunUsd,
          projected,
          reason: `No output token fits the remaining USD budget $${policy.maxRunUsd.toFixed(4)} after estimated input cost $${inputUsd.toFixed(4)}.`
        }
      };
    }
    if (outputPerTokenUsd > 0) {
      outputBounds.push(Math.floor(remainingUsd / outputPerTokenUsd));
    }
  }

  // The reserve is also the desired per-call generation allowance. Bounding a large task envelope
  // by this value avoids sending a provider an invalid multi-million-token single-call cap while the
  // remaining token/USD bounds still tighten it near exhaustion. Explicit zero keeps the full
  // remaining allowance for backward compatibility.
  const perCallAllowance = sanitizedOutputReserve(policy.reserveOutputTokens);
  if (perCallAllowance > 0) {
    outputBounds.push(perCallAllowance);
  }

  const maxOutputTokens = outputBounds.length > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, ...outputBounds)
    : undefined;
  const reservedOutputTokens = maxOutputTokens ?? sanitizedOutputReserve(policy.reserveOutputTokens);
  const estimate = priceEstimateUsd(
    {
      inputTokens: inputOnly.inputTokens,
      reservedOutputTokens,
      totalTokens: inputOnly.inputTokens + reservedOutputTokens
    },
    modelId,
    policy.priceTable
  );
  return {
    estimate,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    decision: evaluateSpendBudget({ policy, spent, estimate })
  };
}

export interface OmegaSpendBudgetSettlement {
  readonly spend: OmegaSpend;
  /** Usage charged to the budget; estimated fields fill any provider reporting gaps. */
  readonly chargedUsage: SettledTokenUsage;
  readonly usedEstimate: boolean;
  readonly decision: OmegaSpendBudgetDecision;
}

/**
 * Settle a completed call before its response is accepted. Provider-reported usage wins where it is
 * complete; missing fields use the preflight estimate, and total-only usage is assigned to the more
 * expensive token class for USD accounting. This intentionally overcharges ambiguous usage rather
 * than letting a hard ceiling become advisory.
 */
export function settleSpendBudgetCall(input: {
  readonly policy: OmegaSpendBudgetPolicy;
  readonly spent: OmegaSpend;
  readonly estimate: OmegaSpendEstimate;
  readonly usage: ModelUsage | undefined;
  readonly modelId: string;
  /** Provider-side output limit sent for this call; actual usage above it is a hard violation. */
  readonly maxOutputTokens?: number; readonly billing?: "free" | "paid";
}): OmegaSpendBudgetSettlement {
  const price = resolveModelPrice(input.modelId, input.policy.priceTable);
  const normalized = normalizeUsageForSettlement(input.usage, input.estimate, price);
  const callUsd = normalized.usd; const isUnpriced = callUsd === undefined && input.billing !== "free"; const unpricedCalls = (input.spent.unpricedCalls ?? 0) + (isUnpriced ? 1 : 0);
  const spend: OmegaSpend = {
    inputTokens: input.spent.inputTokens + normalized.usage.inputTokens,
    outputTokens: input.spent.outputTokens + normalized.usage.outputTokens,
    totalTokens: input.spent.totalTokens + normalized.usage.totalTokens,
    usd: input.spent.usd + (callUsd ?? 0), ...(unpricedCalls > 0 ? { unpricedCalls } : {})
  };
  return {
    spend, ...(isUnpriced ? { unpriced: true } : {}),
    chargedUsage: normalized.usage,
    usedEstimate: normalized.usedEstimate,
    decision: evaluateSettledSpendBudget(
      input.policy,
      spend,
      callUsd !== undefined,
      input.maxOutputTokens,
      outputAgainstCap(input.usage, conservativeReportedOutput(input.usage, normalized.usage))
    )
  };
}

function evaluateSettledSpendBudget(
  policy: OmegaSpendBudgetPolicy,
  spend: OmegaSpend,
  priced: boolean,
  maxOutputTokens: number | undefined,
  reportedOutputTokens: number
): OmegaSpendBudgetDecision {
  const mode = policy.mode ?? "block";
  if (maxOutputTokens !== undefined && reportedOutputTokens > maxOutputTokens) {
    return {
      status: mode,
      dimension: "tokens",
      limit: maxOutputTokens,
      projected: reportedOutputTokens,
      reason: `Provider reported ${reportedOutputTokens} output tokens after accepting a maxOutputTokens cap of ${maxOutputTokens}.`
    };
  }
  if (policy.maxRunTokens !== undefined && spend.totalTokens > policy.maxRunTokens) {
    return {
      status: mode,
      dimension: "tokens",
      limit: policy.maxRunTokens,
      projected: spend.totalTokens,
      reason: `Actual/settled run tokens ${spend.totalTokens} exceeded budget ${policy.maxRunTokens}.`
    };
  }
  if (policy.maxRunUsd !== undefined && !priced) {
    return {
      status: mode,
      dimension: "usd",
      limit: policy.maxRunUsd,
      projected: spend.usd,
      reason: "Configured USD budget cannot be settled because this model has no valid price-table entry."
    };
  }
  if (policy.maxRunUsd !== undefined && spend.usd > policy.maxRunUsd) {
    return {
      status: mode,
      dimension: "usd",
      limit: policy.maxRunUsd,
      projected: spend.usd,
      reason: `Actual/settled run cost $${spend.usd.toFixed(4)} exceeded budget $${policy.maxRunUsd.toFixed(4)}.`
    };
  }
  return { status: "ok" };
}

/**
 * Upper-bound output usage from whatever split the provider reported. Total-only usage could all be
 * generated output, so hard settlement assigns it that way for cap validation.
 */
export type SettledTokenUsage = Required<Pick<ModelUsage, "inputTokens" | "outputTokens" | "totalTokens">>;

function conservativeReportedOutput(usage: ModelUsage | undefined, charged: SettledTokenUsage): number {
  // Thinking tokens are generated against the same provider-side output budget as visible answer
  // tokens, so a maxOutputTokens ceiling must see them. Counting only the visible split would let a
  // hard output cap become advisory for any reasoning model.
  const output = reportedBilledOutput(usage);
  if (output !== undefined) {
    return output;
  }
  const total = tokenCount(usage?.totalTokens);
  if (total === undefined) {
    return charged.outputTokens;
  }
  const input = tokenCount(usage?.inputTokens);
  return input !== undefined ? Math.max(0, total - input) : total;
}

function sanitizedOutputReserve(value: number | undefined): number {
  return Math.max(0, Math.floor(value ?? DEFAULT_RESERVE_OUTPUT_TOKENS));
}

function validPrice(price: OmegaModelPrice): boolean {
  return price !== null && typeof price === "object" &&
    Number.isFinite(price.inputPerMillionUsd) && price.inputPerMillionUsd > 0 &&
    Number.isFinite(price.outputPerMillionUsd) && price.outputPerMillionUsd > 0 &&
    [price.cacheReadPerMillionUsd, price.cacheWritePerMillionUsd, price.cacheWrite1hPerMillionUsd].every(
      (rate) => rate === undefined || (Number.isFinite(rate) && rate >= 0)
    );
}

/** Resolve a valid exact custom rate, or a conservative built-in only when no custom table exists. */
function resolveModelPrice(
  modelId: string,
  priceTable: Readonly<Record<string, OmegaModelPrice>> | undefined
): OmegaModelPrice | undefined {
  const price = priceTable === undefined ? knownModelPrice(modelId) : priceTable[modelId];
  return price !== undefined && validPrice(price) ? price : undefined;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** outcome_unknown consumes the estimate against the local cap; it is not managed billing settlement. */
export type OmegaPhysicalAttemptOutcome = "completed" | "failed" | "not_dispatched" | "outcome_unknown";

export interface OmegaSpendReservation {
  readonly id: string;
  readonly providerId: string;
  readonly estimate: OmegaSpendEstimate;
  readonly maxOutputTokens: number;
  readonly reservedSpend: OmegaSpend;
  /** Price the reservation was made at (zero only for a declared free provider), without a cache-write rate for a request that asks for no cache write; a reply that reports one settles at the route's full price. */
  readonly modelPrice: OmegaModelPrice; readonly unpriced?: boolean;
}

export interface OmegaSpendAttemptSettlement {
  readonly reservation: OmegaSpendReservation;
  readonly outcome: OmegaPhysicalAttemptOutcome;
  readonly chargedUsage: SettledTokenUsage;
  readonly chargedSpend: OmegaSpend;
  /** Delta from the already-reserved maximum to the final charge; normally zero or negative. */
  readonly reservationAdjustment: OmegaSpend;
  readonly conservative: boolean;
  readonly spend: OmegaSpend; readonly unpriced?: boolean;
}

export type OmegaSpendLedgerEvent =
  | { readonly kind: "blocked"; readonly phase: "preflight" | "settlement"; readonly providerId: string; readonly decision: OmegaSpendBudgetDecision }
  | { readonly kind: "reserved"; readonly reservation: OmegaSpendReservation }
  | { readonly kind: "settled"; readonly settlement: OmegaSpendAttemptSettlement };

export interface OmegaSpendBudgetLedgerHooks {
  /** Load-bearing durable reservation hook. It completes before the physical provider is invoked. */
  readonly onReserve?: (reservation: OmegaSpendReservation) => Promise<void> | void;
  /** Load-bearing durable settlement hook. It completes before a response/error is returned upstream. */
  readonly onSettle?: (settlement: OmegaSpendAttemptSettlement) => Promise<void> | void;
}

export interface OmegaSpendBudgetLedgerOptions extends OmegaSpendBudgetLedgerHooks {
  readonly policy: OmegaSpendBudgetPolicy;
  readonly initialSpend?: OmegaSpend;
  readonly id?: string;
}

/**
 * One task-scoped hard-budget ledger shared by main turns, components, society members, retries, and
 * fallbacks. Reservations are installed synchronously before any durable hook awaits, so concurrent
 * subagents cannot race against the same remaining envelope.
 */
export class OmegaSpendBudgetLedger {
  /** Protocol id of the ledger. */
  readonly protocol = OMEGA_SPEND_BUDGET_LEDGER_PROTOCOL;
  /** Ledger id: the `id` option, or a generated one. */
  readonly id: string;
  /** The spend budget policy the ledger enforces. */
  readonly policy: OmegaSpendBudgetPolicy;

  private committed: OmegaSpend;
  private readonly reservations = new Map<string, OmegaSpendReservation>();
  private readonly observers = new Set<(event: OmegaSpendLedgerEvent) => Promise<void> | void>();
  private settlementLock: Promise<void> = Promise.resolve();
  private sequence = 0;

  /** Validates the policy and the optional starting spend. Prefer `createSpendBudgetLedger`. */
  constructor(private readonly options: OmegaSpendBudgetLedgerOptions) {
    validateHardPolicy(options.policy);
    this.policy = options.policy;
    this.id = options.id ?? createId("spend-ledger");
    this.committed = validateInitialSpend(options.initialSpend ?? ZERO_SPEND);
  }

  /** Spend committed so far: tokens and US dollars. */
  snapshot(): OmegaSpend {
    return { ...this.committed };
  }

  /** Spend currently unavailable to sibling attempts because a physical call is in flight. */
  reservedSnapshot(): OmegaSpend {
    return [...this.reservations.values()].reduce(
      (sum, reservation) => addSpend(sum, reservation.reservedSpend),
      { ...ZERO_SPEND }
    );
  }

  /** True while a reservation with this id is open, that is, its call has not been settled. */
  hasReservation(reservationId: string): boolean {
    return this.reservations.has(reservationId);
  }

  /**
   * Calls `observer` for every `reserved`, `settled` and `blocked` event. Returns a function that
   * unsubscribes.
   */
  subscribe(observer: (event: OmegaSpendLedgerEvent) => Promise<void> | void): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  /**
   * Decides, without reserving or emitting anything, whether one physical call fits the budget: the
   * refusal `reserve` would raise, or the priced output bound it would reserve.
   */
  private evaluate(provider: ModelProvider, request: ModelRequest):
    | { readonly refused: OmegaSpendBudgetDecision }
    | { readonly inputTokens: number; readonly maxOutputTokens: number; readonly price: OmegaModelPrice; readonly priced: boolean } {
    // Capability refusals (fail closed, deliberately): the provider lacks a declaration a hard budget
    // needs. They name that declaration and carry no limit or projection, because none was evaluated.
    if (provider.honorsMaxOutputTokens !== true) {
      return { refused: {
        status: "block",
        dimension: "capability",
        reason: `Model provider ${provider.id} does not declare provider-side maxOutputTokens enforcement (honorsMaxOutputTokens: true); physical attempt refused before dispatch.`
      } };
    }
    if (provider.hardBudget === undefined) {
      return { refused: {
        status: "block",
        dimension: "capability",
        reason: `Model provider ${provider.id} does not declare a provider-owned hard input-token estimator (hardBudget.estimateInputTokens); physical attempt refused before dispatch.`
      } };
    }

    let inputTokens: number;
    try {
      inputTokens = provider.hardBudget.estimateInputTokens(request, { requiresUsdPricing: this.policy.maxRunUsd !== undefined || this.policy.priceTable !== undefined });
    } catch (error) {
      return { refused: {
        status: "block",
        dimension: "capability",
        reason: isMemorySelectorRequest(request) ? MEMORY_SELECTOR_BUDGET_ERROR : `Model provider ${provider.id} hard input estimator failed: ${error instanceof Error ? error.message : String(error)}`
      } };
    }
    if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) {
      return { refused: {
        status: "block",
        dimension: "capability",
        reason: isMemorySelectorRequest(request) ? MEMORY_SELECTOR_BUDGET_ERROR : `Model provider ${provider.id} hard input estimator returned ${String(inputTokens)}; expected a positive safe-integer upper bound.`
      } };
    }

    const resolvedPrice = priceForRequest(this.priceFor(provider), provider, request);
    if (resolvedPrice === undefined && this.policy.maxRunUsd !== undefined) {
      const decision = this.missingPriceDecision(provider.id);
      return { refused: isMemorySelectorRequest(request)
        ? { ...decision, reason: MEMORY_SELECTOR_BUDGET_UNCHECKABLE } : decision };
    }
    const price = resolvedPrice ?? FREE_MODEL_PRICE;
    const priced = resolvedPrice !== undefined;
    const unavailable = addSpend(this.committed, this.reservedSnapshot());
    const outputBounds: number[] = [requestOutputAllowance(request, this.policy, provider)];
    if (this.policy.maxRunTokens !== undefined) {
      const affordable = Math.floor(this.policy.maxRunTokens - unavailable.totalTokens - inputTokens);
      if (affordable < 1) {
        return { refused: {
          status: "block",
          dimension: "tokens",
          limit: this.policy.maxRunTokens,
          projected: unavailable.totalTokens + inputTokens + 1,
          reason: `No output token fits the remaining token budget ${this.policy.maxRunTokens} before physical attempt on ${provider.id}.`
        } };
      }
      outputBounds.push(affordable);
    }
    if (this.policy.maxRunUsd !== undefined) {
      const inputUsd = priceReservationUsd(inputTokens, 0, price, provider.cacheWriteTtl);
      const remainingUsd = this.policy.maxRunUsd - unavailable.usd - inputUsd;
      const outputPerTokenUsd = price.outputPerMillionUsd / 1_000_000;
      const affordable = outputPerTokenUsd === 0 ? Number.MAX_SAFE_INTEGER : Math.floor(remainingUsd / outputPerTokenUsd);
      if (remainingUsd < 0 || affordable < 1) {
        return { refused: {
          status: "block",
          dimension: "usd",
          limit: this.policy.maxRunUsd,
          projected: unavailable.usd + inputUsd + outputPerTokenUsd,
          reason: `No output token fits the remaining USD budget $${this.policy.maxRunUsd.toFixed(6)} before physical attempt on ${provider.id}.`
        } };
      }
      outputBounds.push(affordable);
    }

    const maxOutputTokens = Math.min(...outputBounds);
    if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0) {
      return { refused: {
        status: "block",
        dimension: "tokens",
        limit: this.policy.maxRunTokens ?? 0,
        projected: unavailable.totalTokens + inputTokens + 1,
        reason: `Physical attempt on ${provider.id} has no valid positive output-token reservation.`
      } };
    }
    return { inputTokens, maxOutputTokens, price, priced };
  }

  /** True when the budget would admit this physical call now; nothing is reserved or emitted. An unpriceable or invalid call is not admitted. Private: the runtime reads it by name, so the public API stays as it was. */
  private wouldAdmit(provider: ModelProvider, request: ModelRequest): boolean {
    try {
      return !("refused" in this.evaluate(provider, request));
    } catch {
      return false;
    }
  }

  /**
   * Reserves the worst-case spend of one model call before it is made, or refuses it. A provider that
   * cannot be budgeted (it does not honor `maxOutputTokens` or has no input estimator) is refused
   * outright.
   */
  async reserve(provider: ModelProvider, request: ModelRequest): Promise<OmegaSpendReservation> {
    const evaluation = this.evaluate(provider, request);
    if ("refused" in evaluation) return this.block(provider.id, evaluation.refused);
    const { inputTokens, maxOutputTokens, price, priced } = evaluation;
    const reservedUsd = priced ? priceReservationUsd(inputTokens, maxOutputTokens, price, provider.cacheWriteTtl) : 0;
    const estimate: OmegaSpendEstimate = {
      inputTokens,
      reservedOutputTokens: maxOutputTokens,
      totalTokens: inputTokens + maxOutputTokens,
      ...(priced ? { usd: reservedUsd } : {})
    };
    const reservation: OmegaSpendReservation = {
      id: `${this.id}:attempt:${++this.sequence}`,
      providerId: provider.id,
      estimate,
      maxOutputTokens,
      reservedSpend: {
        inputTokens,
        outputTokens: maxOutputTokens,
        totalTokens: inputTokens + maxOutputTokens,
        usd: reservedUsd, ...(priced ? {} : { unpricedCalls: 1 })
      },
      modelPrice: price, ...(priced ? {} : { unpriced: true })
    };

    // Install before awaiting durable I/O: sibling society calls immediately see this maximum as used.
    this.reservations.set(reservation.id, reservation);
    try {
      await this.options.onReserve?.(reservation);
    } catch (error) {
      // A rejecting durable sink did not create this reservation. Remove the in-memory hold so a
      // lock-time budget refusal cannot appear as committed spend in the terminal result.
      this.reservations.delete(reservation.id);
      throw error;
    }
    await this.emit({ kind: "reserved", reservation });
    return reservation;
  }

  /**
   * Replaces a reservation with the call's actual usage once the call has ended, successfully or not.
   */
  async settle(
    reservation: OmegaSpendReservation,
    outcome: OmegaPhysicalAttemptOutcome,
    usage?: ModelUsage
  ): Promise<OmegaSpendAttemptSettlement> {
    return this.withSettlementLock(async () => {
      const active = this.reservations.get(reservation.id);
      if (active === undefined) {
        throw new Error(`Spend reservation ${reservation.id} is not active.`);
      }
      const price = settlementPrice(active.modelPrice, usage);
      const normalized = outcome === "completed"
        ? normalizeUsageForSettlement(usage, reservation.estimate, price)
        : outcome === "not_dispatched"
          ? { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, usedEstimate: false, usd: 0 }
          : {
              usage: {
                inputTokens: reservation.estimate.inputTokens,
                outputTokens: reservation.estimate.reservedOutputTokens,
                totalTokens: reservation.estimate.totalTokens
              },
              usedEstimate: true,
              usd: reservation.reservedSpend.usd
            };
      // Partial reports retain both proven cache components and conservative tariffs for the
      // unclassified remainder. Failed attempts keep their reservation; not-dispatched stays zero.
      const isUnpriced = reservation.unpriced === true; const chargedUsd = isUnpriced ? 0 : normalized.usd!;
      const chargedSpend: OmegaSpend = {
        inputTokens: normalized.usage.inputTokens,
        outputTokens: normalized.usage.outputTokens,
        totalTokens: normalized.usage.totalTokens,
        usd: chargedUsd, ...(isUnpriced && outcome !== "not_dispatched" ? { unpricedCalls: 1 } : {})
      };
      const nextSpend = addSpend(this.committed, chargedSpend);
      const adjustment = subtractSpend(chargedSpend, reservation.reservedSpend);
      const settlement: OmegaSpendAttemptSettlement = {
        reservation,
        outcome,
        chargedUsage: normalized.usage,
        chargedSpend,
        reservationAdjustment: adjustment,
        conservative: outcome === "failed" || normalized.usedEstimate,
        spend: nextSpend, ...(isUnpriced ? { unpriced: true } : {})
      };

      await this.options.onSettle?.(settlement);
      this.reservations.delete(reservation.id);
      this.committed = nextSpend;
      await this.emit({ kind: "settled", settlement });

      const decision = evaluateSettledSpendBudget(
        this.policy,
        nextSpend,
        true,
        reservation.maxOutputTokens,
        outcome === "completed" ? outputAgainstCap(usage, normalized.usage.outputTokens) : normalized.usage.outputTokens
      );
      if (decision.status === "block") {
        await this.emit({ kind: "blocked", phase: "settlement", providerId: reservation.providerId, decision });
        throw new OmegaSpendBudgetExceededError(decision);
      }
      return settlement;
    });
  }

  private async withSettlementLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.settlementLock;
    let release!: () => void;
    this.settlementLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  /** The route's effective price, or undefined when a paid (or undeclared) provider has no valid entry. */
  private priceFor(provider: ModelProvider): OmegaModelPrice | undefined {
    return provider.billing === "free" ? FREE_MODEL_PRICE : resolveModelPrice(provider.id, this.policy.priceTable);
  }

  /**
   * Every paid attempt is priced, even under a token-only policy, so the refusal names the fix. A USD
   * policy reports its real ceiling; a token-only policy has none to report, so it is a capability refusal.
   * The fix it names is a positive price entry: `billing: "free"` is a declaration only a caller-implemented
   * provider object can make, because every built-in network provider hard-codes `billing: "paid"`
   * (`models.ts`, `vertex-gemini-stream.ts`) and takes no option to change it.
   */
  private missingPriceDecision(providerId: string): OmegaSpendBudgetDecision {
    const reason = `Paid model provider ${providerId} has no valid positive price-table entry: no price for ${providerId}; ` +
      `add priceTable["${providerId}"] with positive input/output rates. Only a provider object you implement can declare ` +
      `billing: "free"; the built-in chat-completions, Responses, Anthropic and Vertex Gemini providers are always billed as paid. ` +
      "Physical attempt refused before dispatch.";
    return this.policy.maxRunUsd !== undefined
      ? { status: "block", dimension: "usd", limit: this.policy.maxRunUsd, projected: this.committed.usd, reason }
      : { status: "block", dimension: "capability", reason };
  }

  private async block(providerId: string, decision: OmegaSpendBudgetDecision): Promise<never> {
    await this.emit({ kind: "blocked", phase: "preflight", providerId, decision });
    throw new OmegaSpendBudgetExceededError(decision);
  }

  private async emit(event: OmegaSpendLedgerEvent): Promise<void> {
    for (const observer of this.observers) {
      try {
        await observer(event);
      } catch {
        // Observers are tracing/telemetry only. Durable accounting belongs to hooks above.
      }
    }
  }
}

const FREE_MODEL_PRICE: OmegaModelPrice = Object.freeze({ inputPerMillionUsd: 0, outputPerMillionUsd: 0 });

/** Create a validated task-scoped ledger. */
export function createSpendBudgetLedger(options: OmegaSpendBudgetLedgerOptions): OmegaSpendBudgetLedger {
  return new OmegaSpendBudgetLedger(options);
}

/** The ledger a spend-budgeted provider is bound to, or `undefined` for a provider without one. */
export function spendBudgetLedgerForProvider(provider: ModelProvider): OmegaSpendBudgetLedger | undefined {
  const binding = provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING];
  return binding?.protocol === OMEGA_SPEND_BUDGET_LEDGER_PROTOCOL && binding.ledger instanceof OmegaSpendBudgetLedger
    ? binding.ledger
    : undefined;
}

/**
 * Move one ledger through standard composite wrappers and place it directly around each physical
 * provider attempt. The returned provider injects the task signal and recomputes the cap on every call.
 */
export function createSpendBudgetedModelProvider(
  provider: ModelProvider,
  ledger: OmegaSpendBudgetLedger,
  options: { readonly signal?: AbortSignal } = {}
): ModelProvider {
  const existing = spendBudgetLedgerForProvider(provider);
  if (existing !== undefined) {
    if (existing !== ledger) {
      throw new Error(`Model provider ${provider.id} is already bound to a different spend ledger.`);
    }
    return provider;
  }
  const mapPhysical = physicalProviderMap(provider);
  if (mapPhysical !== undefined) {
    const mapped = mapPhysical((physical) => createSpendBudgetedModelProvider(physical, ledger, options));
    modelServerEndpoints.set(mapped, modelServerEndpoints.get(provider));
    carryAppliedDefaultsReader(provider, mapped);
    attachSpendBinding(mapped, ledger);
    return mapped;
  }

  const binding = {
    protocol: OMEGA_SPEND_BUDGET_LEDGER_PROTOCOL,
    ledgerId: ledger.id,
    ledger
  } as const;
  const wrapped: ModelProvider = {
    id: provider.id,
    get supports() { return provider.supports; },
    get toolResultMedia() { return provider.toolResultMedia; },
    ...(provider.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: provider.honorsMaxOutputTokens } : {}),
    ...(provider.hardBudget !== undefined ? { hardBudget: provider.hardBudget } : {}),
    // The route's own self-description. See `model-provider-declaration.ts`: this is the field set whose
    // loss across wrappers kept GATE-EE-001's reservation fix off the wire on all 101 live attempts.
    ...modelProviderDeclaration(provider),
    ...forwardedCountTokens(provider),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: binding,
    async generate(request): Promise<ModelResponse> {
      return runBudgetedGenerate(provider, ledger, request, options.signal, wrapped);
    }
  };
  if (provider.stream !== undefined) {
    wrapped.stream = (request) => runBudgetedStream(provider, ledger, request, options.signal);
  }
  spendFailureBoundaries.set(wrapped, wrapped.generate);
  modelServerEndpoints.set(wrapped, modelServerEndpoints.get(provider));
  carryAppliedDefaultsReader(provider, wrapped);
  return linkWrappedProviderForDetection(keepInternalCallsOnGenerate(provider, carryPhysicalRouteUncertainty(provider, wrapped)), provider);
}

/**
 * Adds a second, per-run cap to a provider that is already bound to a (shared) ledger. Each physical
 * attempt reserves and settles on `runLedger` around the bound provider, which still reserves and
 * settles on its own ledger: the call must fit both, and each ledger counts it once. The returned
 * provider keeps the shared binding, so `spendBudgetLedgerForProvider` still names the shared ledger.
 */
export function createRunCappedModelProvider(
  provider: ModelProvider,
  runLedger: OmegaSpendBudgetLedger,
  options: { readonly signal?: AbortSignal } = {}
): ModelProvider {
  const shared = spendBudgetLedgerForProvider(provider);
  const mapPhysical = physicalProviderMap(provider);
  if (mapPhysical !== undefined) {
    const mapped = mapPhysical((physical) => createRunCappedModelProvider(physical, runLedger, options));
    modelServerEndpoints.set(mapped, modelServerEndpoints.get(provider));
    carryAppliedDefaultsReader(provider, mapped);
    if (shared !== undefined) {
      attachSpendBinding(mapped, shared);
    }
    return mapped;
  }
  const wrapped: ModelProvider = {
    id: provider.id,
    get supports() { return provider.supports; },
    get toolResultMedia() { return provider.toolResultMedia; },
    ...(provider.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: provider.honorsMaxOutputTokens } : {}),
    ...(provider.hardBudget !== undefined ? { hardBudget: provider.hardBudget } : {}),
    ...modelProviderDeclaration(provider),
    ...forwardedCountTokens(provider),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    ...(provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING] !== undefined
      ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING] }
      : {}),
    async generate(request): Promise<ModelResponse> {
      return runBudgetedGenerate(provider, runLedger, request, options.signal, wrapped);
    }
  };
  if (provider.stream !== undefined) {
    wrapped.stream = (request) => runBudgetedStream(provider, runLedger, request, options.signal);
  }
  spendFailureBoundaries.set(wrapped, wrapped.generate);
  modelServerEndpoints.set(wrapped, modelServerEndpoints.get(provider));
  carryAppliedDefaultsReader(provider, wrapped);
  return linkWrappedProviderForDetection(keepInternalCallsOnGenerate(provider, carryPhysicalRouteUncertainty(provider, wrapped)), provider);
}

// Only the optional selector enters this scope. No public error field grants refund authority.
const spendFailureBoundaries = new WeakMap<ModelProvider, ModelProvider["generate"]>();
interface SpendAttemptReceipt {
  state: "unknown" | "not_dispatched" | "dispatched";
  // Host-only, attempt-local; never an ambient scope default or a request/provider/error field.
  readonly finalDispatch?: (invoke: () => Promise<ModelResponse>) => Promise<ModelResponse>;
}
interface SpendFailureScope {
  readonly signal?: AbortSignal;
  readonly handoff?: {
    readonly boundary: ModelProvider;
    readonly generate: ModelProvider["generate"];
    readonly receipt: SpendAttemptReceipt;
    claimed: boolean;
  };
}
const spendFailureScope = new AsyncLocalStorage<SpendFailureScope>();

/**
 * Host-only call-local provenance and final dispatch turn for adjacent trusted hard-ledger wrappers.
 * `options.stream` streams the call ({@link generateViaStream}) unless `provider` is a hard-ledger boundary or
 * carries a spend ledger: the attempt receipt and the reported-usage provenance are handed to `generate` only.
 */
export function generateModelWithFailureProvenance(provider: ModelProvider, request: ModelRequest,
  finalDispatch?: (invoke: () => Promise<ModelResponse>) => Promise<ModelResponse>,
  options: { readonly stream?: boolean } = {}): Promise<ModelResponse> {
  const scope: SpendFailureScope = { ...(request.signal === undefined ? {} : { signal: request.signal }) };
  return spendFailureScope.run(scope, () => {
    const generate = provider.generate;
    // Never under a hard budget: its ledger's reported-usage provenance and attempt receipt are generate-only.
    const call = (): Promise<ModelResponse> => options.stream === true && !isSpendFailureBoundary(provider, generate)
      && spendBudgetLedgerForProvider(provider) === undefined
      ? generateViaStream(provider, request) : Reflect.apply(generate, provider, [request]);
    if (finalDispatch === undefined) return call();
    const receipt: SpendAttemptReceipt = { state: "unknown", finalDispatch };
    if (isSpendFailureBoundary(provider, generate)) {
      // The root hands the guard to exactly this attempt, using the same one-shot claim as children.
      return spendFailureScope.run({ ...scope,
        handoff: { boundary: provider, generate, receipt, claimed: false }
      }, () => Reflect.apply(generate, provider, [request]));
    }
    // A plain (unbudgeted) routed provider still needs the same last live-check-to-invocation turn.
    return (async () => {
      try {
        return await finalDispatch(() => {
          throwIfAborted(request.signal);
          receipt.state = "dispatched";
          return call();
        });
      } catch (error) {
        recordSpendNonDispatch(receipt); // Monotone: physical throws cannot undo dispatched.
        throw error;
      }
    })();
  });
}

/** Run diagnostics may ignore expired selector work; authoritative ledger settlement must not. */
export function isAbortedSpendProvenanceScope(): boolean {
  return spendFailureScope.getStore()?.signal?.aborted === true;
}

function isSpendFailureBoundary(provider: ModelProvider, invoke: ModelProvider["generate"]): boolean {
  if (!spendFailureBoundaries.has(provider)) return false;
  try {
    const generate = Object.getOwnPropertyDescriptor(provider, "generate");
    return generate !== undefined && Object.hasOwn(generate, "value")
      && spendFailureBoundaries.get(provider) === generate.value && generate.value === invoke;
  } catch { return false; }
}

function spendAttemptReceipt(scope: SpendFailureScope, boundary: ModelProvider): SpendAttemptReceipt {
  const handoff = scope.handoff;
  if (handoff !== undefined && !handoff.claimed && handoff.boundary === boundary
    && isSpendFailureBoundary(boundary, handoff.generate)) {
    // Claim before any hook/await. Reentrant calls from durable hooks are DIFFERENT attempts.
    handoff.claimed = true;
    return handoff.receipt;
  }
  return { state: "unknown" };
}

function recordSpendNonDispatch(receipt: SpendAttemptReceipt | undefined): void {
  // Monotone physical proof: no cancellation, child failure or settlement exception can undo dispatch.
  if (receipt !== undefined && receipt.state !== "dispatched") receipt.state = "not_dispatched";
}

async function runBudgetedGenerate(
  provider: ModelProvider,
  ledger: OmegaSpendBudgetLedger,
  request: ModelRequest,
  taskSignal: AbortSignal | undefined,
  boundary: ModelProvider
): Promise<ModelResponse> {
  const scope = spendFailureScope.getStore();
  if (scope !== undefined) return runSelectorBudgetedGenerate(provider, ledger, request, taskSignal, boundary, scope);
  // Exact Route B unscoped body: the optional selector does not change ordinary-call settlement.
  request = maskModelRequestForProvider(request); const signal = combineAbortSignals(request.signal, taskSignal);
  throwIfAborted(signal);
  const requested = withModelRequestOptionScope(signal === request.signal ? request : carryProviderRequestMask(request, { ...request, ...(signal !== undefined ? { signal } : {}) }));
  const reservation = await ledger.reserve(provider, requested);
  if (signal?.aborted === true) {
    await ledger.settle(reservation, "not_dispatched");
    throwAbortReason(signal);
  }
  const capped: ModelRequest = carryProviderRequestMask(requested, { ...requested, maxOutputTokens: reservation.maxOutputTokens });
  try {
    const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, capped);
    const response = await provider.generate(physicalRequest);
    const settlement = await ledger.settle(reservation, "completed", response.usage);
    return responseWithChargedUsage(response, settlement);
  } catch (error) {
    if (ledger.hasReservation(reservation.id)) {
      await ledger.settle(reservation, failedAttemptOutcome(error, false));
    }
    throw error;
  }
}

async function runSelectorBudgetedGenerate(
  provider: ModelProvider,
  ledger: OmegaSpendBudgetLedger,
  request: ModelRequest,
  taskSignal: AbortSignal | undefined,
  boundary: ModelProvider,
  scope: SpendFailureScope
): Promise<ModelResponse> {
  const receipt = spendAttemptReceipt(scope, boundary);
  let reservation: OmegaSpendReservation | undefined;
  let invoked = false;
  try {
    // ONE pre-invocation region: all synchronous faults and rejected awaits reach the same catch.
    request = maskModelRequestForProvider(request); const signal = combineAbortSignals(request.signal, taskSignal);
    throwIfAborted(signal);
    const requested = withModelRequestOptionScope(signal === request.signal ? request : carryProviderRequestMask(request, { ...request, ...(signal !== undefined ? { signal } : {}) }));
    reservation = await ledger.reserve(provider, requested);
    throwIfAborted(signal);
    const capped = carryProviderRequestMask(requested, { ...requested, maxOutputTokens: reservation.maxOutputTokens });
    const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, capped);
    const generate = provider.generate;
    const adjacent = isSpendFailureBoundary(provider, generate);
    throwIfAborted(signal);
    let response: ModelResponse;
    if (adjacent) {
      invoked = true;
      // Only this exact synchronous entry may claim the receipt. Do not expose it on the request,
      // provider or error. A chain of adjacent trusted wrappers represents the SAME physical attempt.
      response = await spendFailureScope.run({ ...scope,
        handoff: { boundary: provider, generate, receipt, claimed: false }
      }, () => Reflect.apply(generate, provider, [physicalRequest]));
    } else {
      // All reservation/preparation awaits precede the final store dispatch turn. Its synchronous
      // live check encloses this callback; a file lease is released at invocation, not at response.
      const invoke = () => {
        throwIfAborted(signal);
        invoked = true;
        receipt.state = "dispatched";
        return Reflect.apply(generate, provider, [physicalRequest]);
      };
      response = await (receipt.finalDispatch === undefined ? invoke() : receipt.finalDispatch(invoke));
    }
    const settlement = await ledger.settle(reservation, "completed", response.usage);
    return responseWithChargedUsage(response, settlement);
  } catch (error) {
    // Record BEFORE any cleanup await/rethrow, including primitive reserve rejections, cancellation,
    // cap/projection faults and child zero settlements that subsequently refuse a shared overrun.
    if (!invoked) recordSpendNonDispatch(receipt);
    if (reservation !== undefined && ledger.hasReservation(reservation.id)) {
      // Receipt proof is independent of the error. Otherwise retain Route B's existing HTTP/dispatch
      // settlement, without minting a receipt from a label, primitive, public field or HTTP outcome.
      const outcome = receipt.state === "not_dispatched" ? "not_dispatched" : failedAttemptOutcome(error, false);
      await ledger.settle(reservation, outcome);
    }
    throw error;
  }
}

/**
 * A proven non-dispatch releases the local reservation regardless of HTTP retryability. Explicit
 * uncertainty consumes the full estimate, flagged outcome_unknown, not a managed billing debit.
 * Stream output contradicts a later non-dispatch claim. Generic errors with no dispatch surface
 * retain their legacy settlement policy; completed measured usage is never clamped to the hold.
 */
function failedAttemptOutcome(error: unknown, streamStarted: boolean): OmegaPhysicalAttemptOutcome {
  const dispatched = modelRequestDispatchState(error);
  if (dispatched !== undefined) {
    return !streamStarted && dispatched === false ? "not_dispatched" : "outcome_unknown";
  }
  return !streamStarted && isRefusedModelRequest(error) ? "not_dispatched" : "failed";
}

async function* runBudgetedStream(
  provider: ModelProvider,
  ledger: OmegaSpendBudgetLedger,
  request: ModelRequest,
  taskSignal: AbortSignal | undefined
): AsyncIterable<ModelStreamEvent> {
  request = maskModelRequestForProvider(request); const signal = combineAbortSignals(request.signal, taskSignal);
  throwIfAborted(signal);
  const requested = withModelRequestOptionScope(signal === request.signal ? request : carryProviderRequestMask(request, { ...request, ...(signal !== undefined ? { signal } : {}) }));
  const reservation = await ledger.reserve(provider, requested);
  if (signal?.aborted === true) {
    await ledger.settle(reservation, "not_dispatched");
    throwAbortReason(signal);
  }
  const capped: ModelRequest = carryProviderRequestMask(requested, { ...requested, maxOutputTokens: reservation.maxOutputTokens });
  let settled = false;
  let started = false;
  try {
    const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, capped);
    for await (const event of provider.stream!(physicalRequest)) {
      // Captured gateway headers alone are not model output. Keep every other event conservative.
      if (event.kind !== "model.stream.started" || event.gatewayEvidence === undefined || event.metadata?.phase !== "headers") {
        started = true;
      }
      if (event.kind === "model.stream.completed" && event.response !== undefined) {
        const settlement = await ledger.settle(reservation, "completed", event.response.usage);
        settled = true;
        yield { ...event, response: responseWithChargedUsage(event.response, settlement) };
      } else {
        yield event;
      }
    }
    if (!settled) {
      await ledger.settle(reservation, "failed");
      settled = true;
      throw new Error(`Streaming model provider ${provider.id} ended without a completed usage response.`);
    }
  } catch (error) {
    if (!settled && ledger.hasReservation(reservation.id)) {
      await ledger.settle(reservation, failedAttemptOutcome(error, started));
      settled = true;
    }
    throw error;
  } finally {
    if (!settled && ledger.hasReservation(reservation.id)) {
      await ledger.settle(reservation, "failed");
    }
  }
}

// Private usage provenance survives response spreads but is not a JSON/wire field.
const reportedUsageOrigin = Symbol("omega.reported-usage-origin");
type ResponseWithUsageOrigin = ModelResponse & {
  readonly [reportedUsageOrigin]?: { readonly usage: ModelUsage | undefined };
};

/**
 * Returns the usage the model provider reported for a response, as it was before a hard spend ledger rewrote
 * `usage` to the charged totals, with `costUsd` set to the charged cost when that charge was not an estimate. A
 * response no ledger rewrote returns its own `usage`.
 */
export function reportedUsageForSpendResponse(response: ModelResponse): ModelUsage | undefined {
  return Object.hasOwn(response, reportedUsageOrigin)
    ? (response as ResponseWithUsageOrigin)[reportedUsageOrigin]!.usage : response.usage;
}

function responseWithChargedUsage(response: ModelResponse, settlement: OmegaSpendAttemptSettlement): ModelResponse {
  // Public charged responses stay unchanged; only the selector observer reads native provenance.
  const origin = Object.hasOwn(response, reportedUsageOrigin)
    ? (response as ResponseWithUsageOrigin)[reportedUsageOrigin]!
    : Object.freeze({ usage: response.usage === undefined ? undefined : Object.freeze({ ...response.usage,
        ...(!settlement.conservative ? { costUsd: settlement.chargedSpend.usd } : {})
      }) });
  const reported = Object.entries(response.usage ?? {}).filter(([key, value]) => key !== "costUsd" && tokenCount(value) !== undefined);
  const charged: ResponseWithUsageOrigin = {
    ...response,
    [reportedUsageOrigin]: origin,
    usage: { ...(reported.length > 0 ? { totalTokens: settlement.chargedUsage.totalTokens, ...Object.fromEntries(reported) } : settlement.chargedUsage), ...(typeof response.usage?.providerReportedByok === "boolean" ? { providerReportedByok: response.usage.providerReportedByok } : {}), costUsd: settlement.chargedSpend.usd }
  };
  return charged;
}

function attachSpendBinding(provider: ModelProvider, ledger: OmegaSpendBudgetLedger): void {
  const existing = spendBudgetLedgerForProvider(provider);
  if (existing === ledger) {
    return;
  }
  if (existing !== undefined) {
    throw new Error(`Model provider ${provider.id} is already bound to a different spend ledger.`);
  }
  Object.defineProperty(provider, OMEGA_MODEL_PROVIDER_SPEND_BINDING, {
    configurable: false,
    enumerable: false,
    value: { protocol: OMEGA_SPEND_BUDGET_LEDGER_PROTOCOL, ledgerId: ledger.id, ledger }
  });
}

type DefaultAllowanceRequest = ModelRequest & { readonly [DEFAULT_MODEL_OUTPUT_ALLOWANCE]?: true };

/**
 * Supply an internal call's default ceiling, not a caller override of a spend policy. The symbol
 * survives in-process request projections but is never serialized on the provider wire. Every ledger
 * (including a separate per-run ledger) can therefore keep its own tighter per-call allowance.
 */
export function withDefaultModelOutputAllowance(request: ModelRequest, maxOutputTokens: number): ModelRequest {
  if (request.maxOutputTokens !== undefined) return request;
  const bounded: DefaultAllowanceRequest = { ...request, maxOutputTokens, [DEFAULT_MODEL_OUTPUT_ALLOWANCE]: true };
  return bounded;
}

/**
 * The output allowance for ONE physical attempt, in precedence order:
 *
 *   1. what the CALLER asked for (`request.maxOutputTokens`) — always wins, never derived over;
 *   2. what the POLICY set (`policy.reserveOutputTokens`) — an operator's explicit per-call ceiling;
 *   3. the ROUTE's declared output limit, or reasoning headroom, via `deriveOutputReserveTokens`;
 *   4. the flat default, for an undeclared route without affirmative reasoning support.
 *
 * Step 3 is the repair for GATE-EE-001. This number is not only a spend estimate: `reserveHardBudget` sends
 * it to the provider as the request's hard `maxOutputTokens`, so on a reasoning route it bounds THINKING AND
 * ANSWER TOGETHER. At the flat 1,024 a measured `gemini-3.5-flash` turn spent 980 tokens reasoning, hit
 * `finishReason: "MAX_TOKENS"` and emitted no text and no tool call at all — a turn that cannot speak, which
 * the runtime then reports as an empty response. See `model-output-reserve.ts` for the measurement and for
 * why the derivation can only ever RAISE the allowance.
 */
function requestOutputAllowance(
  request: ModelRequest,
  policy: OmegaSpendBudgetPolicy,
  provider: ModelProvider
): number {
  const defaultAllowance = (request as DefaultAllowanceRequest)[DEFAULT_MODEL_OUTPUT_ALLOWANCE] === true;
  const policyAllowance = () => policy.reserveOutputTokens
    ?? deriveOutputReserveTokens(provider)
    ?? DEFAULT_RESERVE_OUTPUT_TOKENS;
  // An internal default may only tighten the allowance that this ledger would otherwise send.
  // Ordinary explicit caller caps retain their existing precedence, including on main turns.
  const value = defaultAllowance
    ? Math.min(request.maxOutputTokens ?? Number.POSITIVE_INFINITY, policyAllowance())
    : request.maxOutputTokens ?? policyAllowance();
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OmegaSpendBudgetExceededError({
      status: "block",
      dimension: "tokens",
      limit: 0,
      projected: Number.isFinite(value) ? value : 0,
      reason: "Hard-budget maxOutputTokens/reserveOutputTokens must be a positive safe integer."
    });
  }
  return value;
}

function validateHardPolicy(policy: OmegaSpendBudgetPolicy): void {
  if ((policy.mode ?? "block") !== "block") {
    throw new TypeError("OmegaSpendBudgetLedger requires block mode; warn mode is advisory and has no hard reservation envelope.");
  }
  if (policy.maxRunTokens === undefined && policy.maxRunUsd === undefined) {
    throw new TypeError("A hard spend policy must set maxRunTokens and/or maxRunUsd.");
  }
  if (policy.maxRunTokens !== undefined && (!Number.isSafeInteger(policy.maxRunTokens) || policy.maxRunTokens < 0)) {
    throw new RangeError("maxRunTokens must be a non-negative safe integer.");
  }
  if (policy.maxRunUsd !== undefined && (!Number.isFinite(policy.maxRunUsd) || policy.maxRunUsd < 0)) {
    throw new RangeError("maxRunUsd must be a non-negative finite number.");
  }
  if (policy.reserveOutputTokens !== undefined && (!Number.isSafeInteger(policy.reserveOutputTokens) || policy.reserveOutputTokens <= 0)) {
    throw new RangeError("reserveOutputTokens must be a positive safe integer in hard mode.");
  }
  for (const [modelId, price] of Object.entries(policy.priceTable ?? {})) {
    if (!validPrice(price)) {
      throw new RangeError(`Price for paid model ${modelId} must contain positive finite input/output rates and finite non-negative cache rates when supplied.`);
    }
  }
}

function validateInitialSpend(spend: OmegaSpend): OmegaSpend {
  for (const [field, value] of Object.entries(spend)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`Initial spend ${field} must be a non-negative finite number.`);
    }
  }
  return { ...spend };
}

function addSpend(left: OmegaSpend, right: OmegaSpend): OmegaSpend {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    usd: left.usd + right.usd, ...((left.unpricedCalls ?? 0) + (right.unpricedCalls ?? 0) > 0 ? { unpricedCalls: (left.unpricedCalls ?? 0) + (right.unpricedCalls ?? 0) } : {})
  };
}

function subtractSpend(left: OmegaSpend, right: OmegaSpend): OmegaSpend {
  return {
    inputTokens: left.inputTokens - right.inputTokens,
    outputTokens: left.outputTokens - right.outputTokens,
    totalTokens: left.totalTokens - right.totalTokens,
    usd: left.usd - right.usd
  };
}

// Cache reads/writes are a partition of inputTokens, but their split is unknown before dispatch.
// Reserve every input token at the highest applicable tariff, never a speculative cache discount.
// A provider that writes one-hour cache entries reserves at the one-hour write rate too.
function priceReservationUsd(inputTokens: number, outputTokens: number, price: OmegaModelPrice, cacheWriteTtl?: "5m" | "1h"): number {
  return priceWithResolved(inputTokens, outputTokens, {
    ...price,
    inputPerMillionUsd: Math.max(
      price.inputPerMillionUsd, price.cacheReadPerMillionUsd ?? 0, price.cacheWritePerMillionUsd ?? 0,
      cacheWriteTtl === "1h" ? cacheWrite1hRate(price) : 0
    )
  });
}

function priceWithResolved(inputTokens: number, outputTokens: number, price: OmegaModelPrice): number {
  return (inputTokens / 1_000_000) * price.inputPerMillionUsd + (outputTokens / 1_000_000) * price.outputPerMillionUsd;
}

function combineAbortSignals(first: AbortSignal | undefined, second: AbortSignal | undefined): AbortSignal | undefined {
  if (first === undefined) return second;
  if (second === undefined || first === second) return first;
  return AbortSignal.any([first, second]);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throwAbortReason(signal);
}

function throwAbortReason(signal: AbortSignal): never {
  throw signal.reason instanceof Error ? signal.reason : new Error("Model request aborted before dispatch.");
}

/**
 * A JSON form of a spend decision: status, and dimension, limit, projection and reason when present.
 */
export function spendBudgetDecisionToJson(decision: OmegaSpendBudgetDecision): Record<string, unknown> {
  return {
    status: decision.status,
    ...(decision.dimension !== undefined ? { dimension: decision.dimension } : {}),
    ...(decision.limit !== undefined ? { limit: decision.limit } : {}),
    ...(decision.projected !== undefined ? { projected: decision.projected } : {}),
    ...(decision.reason !== undefined ? { reason: decision.reason } : {})
  };
}

/**
 * Thrown (in `block` mode) when the next model call would exceed the run's spend budget, or when the
 * provider cannot be budgeted at all (`dimension: "capability"`; `limit` and `projected` are then 0,
 * because no limit was evaluated, and the message names the missing declaration).
 */
export class OmegaSpendBudgetExceededError extends Error {
  /** Protocol id of the spend budget. */
  readonly protocol = OMEGA_SPEND_BUDGET_PROTOCOL;
  /** What ran out: `tokens`, `usd`, or `capability` when the provider cannot be budgeted. */
  readonly dimension: OmegaSpendBudgetDimension;
  /** The limit that would have been exceeded. 0 for a `capability` refusal. */
  readonly limit: number;
  /** Spend so far plus the refused call's estimate. 0 for a `capability` refusal. */
  readonly projected: number;

  /** Builds the error from the budget decision that refused the call. */
  constructor(decision: OmegaSpendBudgetDecision) {
    super(decision.reason ?? "Spend budget exceeded.");
    this.name = "OmegaSpendBudgetExceededError";
    this.dimension = decision.dimension ?? "tokens";
    this.limit = decision.limit ?? 0;
    this.projected = decision.projected ?? 0;
  }
}

/** Fixed selector refusal codes; no provider/estimator text crosses the optional seam. */
export const MEMORY_SELECTOR_BUDGET_ERROR = "MEMORY_SELECTOR_BUDGET_ERROR" as const;
/**
 * The memory selector's refusal code for a selection call that would go over the run's token or USD budget; the
 * selector's error carries it as its message.
 */
export const MEMORY_SELECTOR_BUDGET_CAP_REACHED = "MEMORY_SELECTOR_BUDGET_CAP_REACHED" as const;
/**
 * The memory selector's refusal code for a selection call whose budget cannot be checked, such as a model with
 * no price or an estimate or limit that is not a finite, non-negative number; the selector's error carries it as
 * its message.
 */
export const MEMORY_SELECTOR_BUDGET_UNCHECKABLE = "MEMORY_SELECTOR_BUDGET_UNCHECKABLE" as const;
/** The fixed codes a memory-selector budget refusal carries in place of provider or estimator text. */
export type MemorySelectorBudgetCode = typeof MEMORY_SELECTOR_BUDGET_ERROR
  | typeof MEMORY_SELECTOR_BUDGET_CAP_REACHED | typeof MEMORY_SELECTOR_BUDGET_UNCHECKABLE;

function isMemorySelectorRequest(request: ModelRequest): boolean {
  return (request as { readonly agent?: { readonly id?: unknown } }).agent?.id === "omega-memory-selector";
}

/**
 * Returns the selector budget code for an `OmegaSpendBudgetExceededError`: its message when that is already one
 * of the codes, the cap-reached code for a token or USD limit, and the uncheckable code otherwise. Any other
 * error returns `undefined`.
 */
export function memorySelectorBudgetCode(error: unknown): MemorySelectorBudgetCode | undefined {
  try {
    if (!(error instanceof OmegaSpendBudgetExceededError)) return undefined;
    const code = error.message;
    if (code === MEMORY_SELECTOR_BUDGET_ERROR || code === MEMORY_SELECTOR_BUDGET_UNCHECKABLE || code === MEMORY_SELECTOR_BUDGET_CAP_REACHED) return code;
    if (error.dimension === "tokens" || error.dimension === "usd") return MEMORY_SELECTOR_BUDGET_CAP_REACHED;
    return MEMORY_SELECTOR_BUDGET_UNCHECKABLE;
  } catch { return undefined; }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskModelRequestForProvider, carryProviderRequestMask } from "./provider-secret-mask.js";
import { generateViaStream } from "./streaming.js";
import { keepInternalCallsOnGenerate } from "./provider-generate-layer.js";
import { linkWrappedProviderForDetection } from "./provider-detection-link.js"; import { hardBudgetCacheWriteChecks } from "./prompt-cache.js";

/** The price a hard budget uses for a provider that writes cache entries: with no own `cacheWritePerMillionUsd`, cache writes cost 1.25 times the input rate (the Anthropic and Bedrock Claude five-minute premium). */
function withCacheWriteRate(price: OmegaModelPrice | undefined, cacheWriteTtl: "5m" | "1h" | undefined): OmegaModelPrice | undefined {
  if (price === undefined || cacheWriteTtl === undefined) return price;
  const own = Object.hasOwn(price, "cacheWritePerMillionUsd") ? price.cacheWritePerMillionUsd : undefined;
  return own !== undefined ? price : { ...price, cacheWritePerMillionUsd: price.inputPerMillionUsd * 1.25 };
}



const scopedSpendLedgerStorage = new AsyncLocalStorage<OmegaSpendBudgetLedger>();

/** Options for {@link createScopedSpendBudgetedModelProvider}. */
export interface ScopedSpendBudgetProviderOptions {
  /** Fallback ledger used when no per-request ledger is active via {@link withSpendBudgetLedger}. */
  readonly defaultLedger?: OmegaSpendBudgetLedger;
  /** Optional abort signal forwarded to spend reservations. */
  readonly signal?: AbortSignal;
}

/** Run `fn` with `ledger` active for any {@link createScopedSpendBudgetedModelProvider} call in the async context. */
export function withSpendBudgetLedger<T>(ledger: OmegaSpendBudgetLedger, fn: () => T): T {
  return scopedSpendLedgerStorage.run(ledger, fn);
}

/** Return the per-request spend ledger active in the current async context, if any. */
export function activeSpendBudgetLedger(): OmegaSpendBudgetLedger | undefined {
  return scopedSpendLedgerStorage.getStore();
}

/**
 * Wrap a long-lived provider so each request or workflow pack can bind its own spend ledger via
 * {@link withSpendBudgetLedger} without recreating the provider or building a custom AsyncLocalStorage adapter.
 */
export function createScopedSpendBudgetedModelProvider(
  provider: ModelProvider,
  options: ScopedSpendBudgetProviderOptions = {}
): ModelProvider {
  const resolveProvider = (): ModelProvider => {
    const ledger = scopedSpendLedgerStorage.getStore() ?? options.defaultLedger;
    if (ledger === undefined) return provider;
    const existing = spendBudgetLedgerForProvider(provider);
    if (existing !== undefined) {
      return existing === ledger
        ? provider
        : createRunCappedModelProvider(provider, ledger, options.signal !== undefined ? { signal: options.signal } : {});
    }
    return createSpendBudgetedModelProvider(provider, ledger, options.signal !== undefined ? { signal: options.signal } : {});
  };
  const wrapped: ModelProvider = {
    id: provider.id,
    get supports() { return provider.supports; },
    get toolResultMedia() { return provider.toolResultMedia; },
    ...(provider.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: provider.honorsMaxOutputTokens } : {}),
    ...(provider.hardBudget !== undefined ? { hardBudget: provider.hardBudget } : {}),
    ...modelProviderDeclaration(provider),
    ...forwardedCountTokens(provider),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    async generate(request): Promise<ModelResponse> {
      return resolveProvider().generate(request);
    }
  };
  if (provider.stream !== undefined) {
    wrapped.stream = (request) => resolveProvider().stream!(request);
  }
  modelServerEndpoints.set(wrapped, modelServerEndpoints.get(provider));
  carryAppliedDefaultsReader(provider, wrapped);
  return linkWrappedProviderForDetection(keepInternalCallsOnGenerate(provider, carryPhysicalRouteUncertainty(provider, wrapped)), provider);
}

/** The full price behind each reduced one `priceForRequest` returns. */
const fullPrices = new WeakMap<OmegaModelPrice, OmegaModelPrice>();

/** The price a hard budget reserves this request at: without its cache-write rates when the provider says the request asks for no cache write (`hardBudgetCacheWriteChecks`). */
function priceForRequest(price: OmegaModelPrice | undefined, provider: ModelProvider, request: ModelRequest): OmegaModelPrice | undefined {
  const writesCache = provider.hardBudget === undefined ? undefined : hardBudgetCacheWriteChecks.get(provider.hardBudget);
  const full = withCacheWriteRate(price, provider.cacheWriteTtl);
  if (full === undefined || writesCache === undefined || writesCache(request)) return full;
  const reduced = Object.fromEntries(Object.entries(full).filter(([rate]) => rate !== "cacheWritePerMillionUsd" && rate !== "cacheWrite1hPerMillionUsd")) as unknown as OmegaModelPrice;
  fullPrices.set(reduced, full);
  return reduced;
}

/**
 * The price a completed call settles at, from the price it was reserved at. A reply that reports cache writes proves
 * the provider made them, whatever Omega's own request asked for, so it is charged at the route's full price. Any other
 * reply keeps the reserved price: it has no written tokens to charge, and tokens it leaves out stay at the reserved rate.
 */
function settlementPrice(reserved: OmegaModelPrice, usage: ModelUsage | undefined): OmegaModelPrice {
  const written = tokenCount(usage?.cacheWriteInputTokens) ?? 0;
  return written > 0 ? fullPrices.get(reserved) ?? reserved : reserved;
}
