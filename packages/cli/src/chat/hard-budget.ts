import {
  keepInternalCallsOnGenerate,
  memorySelectionProviderDeclaration,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { priceChatTurn, type TurnUsageTokens } from "./turn-cost.js";

/** Dedicated non-zero exit code when `--max-budget-usd` stops a chat session (matches society run budget exit). */
export const CHAT_HARD_BUDGET_EXIT_CODE = 3;

export function formatBudgetUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount >= 0.01) return `$${amount.toFixed(2)}`;
  return `$${Number(amount.toPrecision(2))}`;
}

export class ChatHardBudgetExceededError extends Error {
  readonly code = "OMEGA_CHAT_BUDGET_EXCEEDED";
  readonly budgetUsd: number;
  readonly spentUsd: number;
  readonly replaySafe = false;
  readonly retry = "no-retry" as const;

  constructor(budgetUsd: number, spentUsd: number, message?: string) {
    super(
      message ??
        `Hard spend cap reached (${formatBudgetUsd(spentUsd)} of ${formatBudgetUsd(budgetUsd)} used via --max-budget-usd); stopped without further billable model calls.`,
    );
    this.name = "ChatHardBudgetExceededError";
    this.budgetUsd = budgetUsd;
    this.spentUsd = spentUsd;
  }
}

export function findChatHardBudgetExceededError(
  error: unknown,
): ChatHardBudgetExceededError | undefined {
  let cursor: unknown = error;
  const seen = new Set<unknown>();
  while (cursor !== undefined && cursor !== null && !seen.has(cursor)) {
    seen.add(cursor);
    if (cursor instanceof ChatHardBudgetExceededError) return cursor;
    if (
      typeof cursor === "object" &&
      Object.hasOwn(cursor, "code") &&
      (cursor as { readonly code?: unknown }).code === "OMEGA_CHAT_BUDGET_EXCEEDED"
    ) {
      const budget =
        Object.hasOwn(cursor, "budgetUsd") &&
        typeof (cursor as { budgetUsd?: unknown }).budgetUsd === "number"
          ? (cursor as { budgetUsd: number }).budgetUsd
          : 0;
      const spent =
        Object.hasOwn(cursor, "spentUsd") &&
        typeof (cursor as { spentUsd?: unknown }).spentUsd === "number"
          ? (cursor as { spentUsd: number }).spentUsd
          : budget;
      return new ChatHardBudgetExceededError(budget, spent);
    }
    cursor =
      typeof cursor === "object" && Object.hasOwn(cursor, "cause")
        ? (cursor as { readonly cause?: unknown }).cause
        : undefined;
  }
  return undefined;
}

export function parseMaxBudgetUsdFlag(args: readonly string[]): {
  readonly present: boolean;
  readonly budgetUsd?: number;
  readonly error?: string;
} {
  let raw: string | undefined;
  let present = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--max-budget-usd") {
      present = true;
      raw = args[i + 1];
      if (raw !== undefined && !raw.startsWith("--")) i += 1;
      else raw = undefined;
    } else if (token.startsWith("--max-budget-usd=")) {
      present = true;
      raw = token.slice("--max-budget-usd=".length);
    }
  }
  if (!present) return { present: false };
  if (raw === undefined || raw.trim().length === 0) {
    return {
      present: true,
      error: "omega chat did not start: --max-budget-usd requires a positive number in USD.",
    };
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {
      present: true,
      error: `omega chat did not start: --max-budget-usd must be a positive number in USD (received ${JSON.stringify(raw)}).`,
    };
  }
  return { present: true, budgetUsd: parsed };
}

export function checkHardBudgetRoutePricing(input: {
  readonly budgetUsd: number;
  readonly providerId: string;
  readonly model: string;
  readonly route?: ModelProvider["route"];
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly message: string } {
  const probe = priceChatTurn({
    providerId: input.providerId,
    model: input.model,
    ...(input.route !== undefined ? { route: input.route } : {}),
    usage: { inputTokens: 1, outputTokens: 0 },
  });
  if (probe !== undefined && probe.usd !== undefined && Number.isFinite(probe.usd)) {
    return { ok: true };
  }
  const reason = probe?.unpricedReason ?? "price unknown for this model";
  return {
    ok: false,
    reason,
    message:
      `omega chat did not start: --max-budget-usd ${input.budgetUsd} cannot enforce a hard USD cap on ` +
      `${input.model} (${reason}). Use a priced model route, or drop --max-budget-usd and use --token-budget.`,
  };
}

export interface ChatHardBudgetController {
  readonly budgetUsd: number;
  readonly spentUsd: () => number;
  readonly callCount: () => number;
  readonly isExceeded: () => boolean;
  readonly exceededError: () => ChatHardBudgetExceededError | undefined;
  readonly assertCanSpend: () => void;
  readonly recordUsage: (
    usage: TurnUsageTokens | undefined,
    routeOverride?: ModelProvider["route"],
  ) => void;
  readonly wrapProvider: (inner: ModelProvider) => ModelProvider;
}

function ownRecordField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function extractUsageTokens(value: unknown): TurnUsageTokens | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const inputTokens = ownRecordField(value, "inputTokens");
  const outputTokens = ownRecordField(value, "outputTokens");
  const reasoningTokens = ownRecordField(value, "reasoningTokens");
  const cacheReadInputTokens = ownRecordField(value, "cacheReadInputTokens");
  const cacheWriteInputTokens = ownRecordField(value, "cacheWriteInputTokens");
  const cacheWrite1hInputTokens = ownRecordField(value, "cacheWrite1hInputTokens");
  if (
    typeof inputTokens !== "number" &&
    typeof outputTokens !== "number" &&
    typeof reasoningTokens !== "number"
  ) {
    return undefined;
  }
  return {
    ...(typeof inputTokens === "number" ? { inputTokens } : {}),
    ...(typeof outputTokens === "number" ? { outputTokens } : {}),
    ...(typeof reasoningTokens === "number" ? { reasoningTokens } : {}),
    ...(typeof cacheReadInputTokens === "number" ? { cacheReadInputTokens } : {}),
    ...(typeof cacheWriteInputTokens === "number" ? { cacheWriteInputTokens } : {}),
    ...(typeof cacheWrite1hInputTokens === "number" ? { cacheWrite1hInputTokens } : {}),
  };
}

export function createChatHardBudgetController(input: {
  readonly budgetUsd: number;
  readonly getContext: () => {
    readonly providerId: string;
    readonly model: string;
    readonly route?: ModelProvider["route"];
  };
}): ChatHardBudgetController {
  let totalSpentUsd = 0;
  let calls = 0;
  let exceeded: ChatHardBudgetExceededError | undefined;
  const wrappedCache = new WeakSet<ModelProvider>();

  const assertCanSpend = (): void => {
    if (exceeded !== undefined) throw exceeded;
    if (totalSpentUsd >= input.budgetUsd) {
      exceeded = new ChatHardBudgetExceededError(input.budgetUsd, totalSpentUsd);
      throw exceeded;
    }
  };

  /**
   * The identity a physical call is priced by. The lead (the leaf the chat's active provider id names) keeps the
   * chat's own provider id and `--model`; any other leaf (a delegate, verifier or fallback on another model) is
   * priced by its own id, wire model and route, never by the lead's.
   */
  const pricingFor = (
    leaf: ModelProvider,
  ): {
    readonly providerId: string;
    readonly model: string;
    readonly route?: ModelProvider["route"];
  } => {
    const ctx = input.getContext();
    if (leaf.id === ctx.providerId) {
      const route = leaf.route ?? ctx.route;
      return {
        providerId: ctx.providerId,
        model: ctx.model,
        ...(route !== undefined ? { route } : {}),
      };
    }
    return {
      providerId: leaf.id,
      model: leaf.requestModel ?? leaf.route?.modelId ?? leaf.id,
      ...(leaf.route !== undefined ? { route: leaf.route } : {}),
    };
  };

  const latch = (message: string): void => {
    if (exceeded === undefined) {
      exceeded = new ChatHardBudgetExceededError(input.budgetUsd, totalSpentUsd, message);
    }
  };

  /** Refuses, before any spend, a call on a route the cap cannot price (a `/model` switch or a delegate on an unpriced route). */
  const assertLeafPriced = (leaf: ModelProvider): void => {
    const pricing = pricingFor(leaf);
    const check = checkHardBudgetRoutePricing({ budgetUsd: input.budgetUsd, ...pricing });
    if (!check.ok) {
      throw new ChatHardBudgetExceededError(
        input.budgetUsd,
        totalSpentUsd,
        `Hard spend cap (--max-budget-usd) cannot price a call on ${pricing.model} (${check.reason}); ` +
          "refused it without a billable model call. Use a priced model route, or drop --max-budget-usd and use --token-budget.",
      );
    }
  };

  /** Adds one finished physical call to the total. A completed call the cap cannot price stops further calls. */
  const recordLeafUsage = (
    leaf: ModelProvider,
    usage: TurnUsageTokens | undefined,
    completed: boolean,
  ): void => {
    const pricing = pricingFor(leaf);
    if (usage === undefined) {
      if (completed) {
        latch(
          `Hard spend cap (--max-budget-usd) cannot meter a call on ${pricing.model}: the provider reported no token usage; ` +
            "stopped without further billable model calls.",
        );
      }
      return;
    }
    const priced = priceChatTurn({ ...pricing, usage });
    if (priced?.usd === undefined || !Number.isFinite(priced.usd)) {
      latch(
        `Hard spend cap (--max-budget-usd) cannot price a call on ${pricing.model} (${priced?.unpricedReason ?? "price unknown for this model"}); ` +
          "stopped without further billable model calls.",
      );
      return;
    }
    if (priced.usd > 0) {
      totalSpentUsd += priced.usd;
      if (totalSpentUsd >= input.budgetUsd && exceeded === undefined) {
        exceeded = new ChatHardBudgetExceededError(input.budgetUsd, totalSpentUsd);
      }
    }
  };

  const recordUsage = (
    usage: TurnUsageTokens | undefined,
    routeOverride?: ModelProvider["route"],
  ): void => {
    if (usage === undefined) return;
    const ctx = input.getContext();
    const priced = priceChatTurn({
      providerId: ctx.providerId,
      model: ctx.model,
      ...((routeOverride ?? ctx.route) !== undefined ? { route: routeOverride ?? ctx.route } : {}),
      usage,
    });
    if (priced?.usd !== undefined && Number.isFinite(priced.usd) && priced.usd > 0) {
      totalSpentUsd += priced.usd;
      if (totalSpentUsd >= input.budgetUsd && exceeded === undefined) {
        exceeded = new ChatHardBudgetExceededError(input.budgetUsd, totalSpentUsd);
      }
    }
  };

  const wrapLeaf = (leaf: ModelProvider): ModelProvider => {
    if (wrappedCache.has(leaf)) return leaf;
    const spendBinding = leaf[OMEGA_MODEL_PROVIDER_SPEND_BINDING];
    const wrapped: ModelProvider = {
      id: leaf.id,
      ...(leaf.limits !== undefined ? { limits: leaf.limits } : {}),
      get supports() {
        return leaf.supports;
      },
      get toolResultMedia() {
        return leaf.toolResultMedia;
      },
      ...(leaf.capabilities !== undefined ? { capabilities: leaf.capabilities } : {}),
      ...(leaf.requestModel !== undefined ? { requestModel: leaf.requestModel } : {}),
      ...(leaf.billingSource !== undefined ? { billingSource: leaf.billingSource } : {}),
      ...(leaf.cacheWriteTtl !== undefined ? { cacheWriteTtl: leaf.cacheWriteTtl } : {}),
      ...(leaf.keepsTurnHints !== undefined ? { keepsTurnHints: leaf.keepsTurnHints } : {}),
      ...(leaf.honorsMaxOutputTokens !== undefined
        ? { honorsMaxOutputTokens: leaf.honorsMaxOutputTokens }
        : {}),
      ...(leaf.hardBudget !== undefined ? { hardBudget: leaf.hardBudget } : {}),
      ...(leaf.billing !== undefined ? { billing: leaf.billing } : {}),
      ...(spendBinding !== undefined ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: spendBinding } : {}),
      ...memorySelectionProviderDeclaration(leaf, true),
      ...(leaf.countTokens !== undefined ? { countTokens: leaf.countTokens.bind(leaf) } : {}),
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => wrapLeaf(map(leaf)),
      async generate(request: ModelRequest): Promise<ModelResponse> {
        assertCanSpend();
        assertLeafPriced(leaf);
        calls += 1;
        try {
          const response = await leaf.generate(request);
          recordLeafUsage(leaf, extractUsageTokens(response.usage), true);
          return response;
        } catch (err) {
          recordLeafUsage(leaf, extractUsageTokens(ownRecordField(err, "usage")), false);
          throw err;
        }
      },
    };

    if (leaf.stream !== undefined) {
      const innerStream = leaf.stream.bind(leaf);
      (wrapped as { stream?: ModelProvider["stream"] }).stream = async function* (
        request: ModelRequest,
      ): AsyncIterable<ModelStreamEvent> {
        assertCanSpend();
        assertLeafPriced(leaf);
        calls += 1;
        let lastUsage: TurnUsageTokens | undefined;
        let recorded = false;
        let completed = false;
        try {
          for await (const event of innerStream(request)) {
            // Providers report usage on the completed event's response (`event.response.usage`); a top-level
            // `event.usage` is read too.
            const eventUsage =
              extractUsageTokens(ownRecordField(event, "usage")) ??
              extractUsageTokens(ownRecordField(ownRecordField(event, "response"), "usage"));
            if (eventUsage !== undefined) {
              lastUsage = eventUsage;
            }
            if (ownRecordField(event, "kind") === "model.stream.completed") {
              completed = true;
              if (lastUsage !== undefined && !recorded) {
                recorded = true;
                recordLeafUsage(leaf, lastUsage, true);
              }
            }
            yield event;
          }
          completed = true;
        } catch (err) {
          if (!recorded) {
            const errUsage = extractUsageTokens(ownRecordField(err, "usage")) ?? lastUsage;
            if (errUsage !== undefined) {
              recorded = true;
              recordLeafUsage(leaf, errUsage, false);
            }
          }
          throw err;
        } finally {
          if (!recorded && (lastUsage !== undefined || completed)) {
            recorded = true;
            recordLeafUsage(leaf, lastUsage, completed);
          }
        }
      };
    }

    const result = keepInternalCallsOnGenerate(leaf, wrapped);
    wrappedCache.add(result);
    return result;
  };

  const wrapProvider = (inner: ModelProvider): ModelProvider => {
    if (wrappedCache.has(inner)) return inner;
    const physicalMap =
      ownRecordField(inner, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP as unknown as string) ??
      (Object.hasOwn(inner, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP)
        ? inner[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]
        : undefined);
    if (typeof physicalMap === "function") {
      const mapped = (physicalMap as (fn: (leaf: ModelProvider) => ModelProvider) => ModelProvider)(
        (leaf) => wrapLeaf(leaf),
      );
      wrappedCache.add(mapped);
      return mapped;
    }
    return wrapLeaf(inner);
  };

  return {
    budgetUsd: input.budgetUsd,
    spentUsd: () => totalSpentUsd,
    callCount: () => calls,
    isExceeded: () => exceeded !== undefined || totalSpentUsd >= input.budgetUsd,
    exceededError: () =>
      exceeded ??
      (totalSpentUsd >= input.budgetUsd
        ? new ChatHardBudgetExceededError(input.budgetUsd, totalSpentUsd)
        : undefined),
    assertCanSpend,
    recordUsage,
    wrapProvider,
  };
}
