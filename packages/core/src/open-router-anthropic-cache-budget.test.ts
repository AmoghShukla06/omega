import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "./models.js";
import {
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  knownModelPrice,
  type OmegaModelPrice,
  type OmegaSpendAttemptSettlement,
  type OmegaSpendReservation,
} from "./spend-budget.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// The openrouter: route marks Anthropic requests with cache_control by default, so a hard USD budget has to reserve
// and settle the cache writes that causes at Anthropic's 5-minute write rate (1.25 times input), not the input rate.
// Each test answers from a recording fetch and never contacts the service.

const model = "anthropic/claude-sonnet-4.5";
const request: ModelRequest = {
  agent: { id: "fixture", name: "Fixture", instructions: "", model: `openrouter:${model}` },
  messages: [
    { role: "system", content: "You are a careful assistant." },
    { role: "user", content: "Read the notes." },
  ],
  tools: [{ name: "read", description: "read", inputSchema: { type: "object" } }],
  modalities: ["text"],
  maxOutputTokens: 100,
};

type Build = (fetch: typeof globalThis.fetch) => ModelProvider;

// The openrouter: route, priced by its built-in list price.
const fromModelString: Build = (fetch) =>
  createProviderFromModel(`openrouter:${model}`, {
    apiKey: "placeholder",
    env: {},
    retry: false,
    fetch,
  });
// A provider with its own id aimed at OpenRouter, priced by the caller's table, which gives no write rate.
const ownId: Build = (fetch) =>
  new ChatCompletionsCompatibleProvider({
    id: "my-openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model,
    apiKey: "placeholder",
    fetch,
  });
const ownTable: Record<string, OmegaModelPrice> = {
  "my-openrouter": { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
};

function budgeted(build: Build, priceTable?: Record<string, OmegaModelPrice>) {
  const bodies: string[] = [];
  const reservations: OmegaSpendReservation[] = [];
  const settlements: OmegaSpendAttemptSettlement[] = [];
  const provider = build(async (_url, init) => {
    bodies.push(String(init?.body));
    return Response.json({
      model,
      choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
      // 1,000 prompt tokens, 800 of them written to the cache.
      usage: {
        prompt_tokens: 1_000,
        completion_tokens: 10,
        total_tokens: 1_010,
        prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 800 },
      },
    });
  });
  const ledger = createSpendBudgetLedger({
    policy: { mode: "block", maxRunUsd: 10, ...(priceTable !== undefined ? { priceTable } : {}) },
    onReserve: (reservation) => {
      reservations.push(reservation);
    },
    onSettle: (settlement) => {
      settlements.push(settlement);
    },
  });
  return {
    bodies,
    reservations,
    settlements,
    provider: createSpendBudgetedModelProvider(provider, ledger),
  };
}

describe("openrouter: Anthropic cache writes under a hard USD budget", () => {
  it("the built-in price carries Anthropic's 5-minute write rate", () => {
    expect(knownModelPrice(`openrouter:${model}`)).toEqual({
      inputPerMillionUsd: 3,
      outputPerMillionUsd: 15,
      cacheReadPerMillionUsd: 0.3,
      cacheWritePerMillionUsd: 3.75,
    });
  });

  it("declares the 5-minute write lifetime on a provider whose requests get the default", () => {
    const fetch: typeof globalThis.fetch = async () => Response.json({});
    expect(fromModelString(fetch).cacheWriteTtl).toBe("5m");
    expect(ownId(fetch).cacheWriteTtl).toBe("5m");
    const other = createProviderFromModel("openrouter:openai/gpt-4o", {
      apiKey: "placeholder",
      env: {},
      retry: false,
      fetch,
    });
    expect(other.cacheWriteTtl).toBeUndefined();
  });

  it.each([
    ["the built-in list price", fromModelString, undefined],
    ["a caller's price table with no write rate", ownId, ownTable],
  ] as const)(
    "reserves every input token at no less than the write rate when the default marks the request (%s)",
    async (_name, build, priceTable) => {
      const run = budgeted(build, priceTable);
      await run.provider.generate(request);
      expect(run.bodies).toHaveLength(1);
      expect(run.bodies[0]).toContain('"cache_control"');
      const [reservation] = run.reservations;
      const { inputTokens, reservedOutputTokens } = reservation!.estimate;
      expect(reservation!.modelPrice.cacheWritePerMillionUsd).toBe(3.75);
      expect(reservation!.estimate.usd).toBeCloseTo(
        (inputTokens * 3.75 + reservedOutputTokens * 15) / 1_000_000,
        12,
      );
    },
  );

  it.each([
    ["the built-in list price", fromModelString, undefined],
    ["a caller's price table with no write rate", ownId, ownTable],
  ] as const)(
    "settles the reported cache writes at the write rate (%s)",
    async (_name, build, priceTable) => {
      const run = budgeted(build, priceTable);
      const response = await run.provider.generate(request);
      expect(response.usage?.cacheWriteInputTokens).toBe(800);
      const [settlement] = run.settlements;
      // 1,000 input at $3 + 10 output at $15, plus the 800 written tokens' premium of $0.75 per million.
      expect(settlement!.chargedSpend.usd).toBeCloseTo(
        (1_000 * 3 + 10 * 15 + 800 * 0.75) / 1_000_000,
        12,
      );
    },
  );
});
