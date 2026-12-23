import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "./models.js";
import {
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  knownModelPrice,
  OmegaSpendBudgetExceededError,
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

// 1,000 prompt tokens, 800 of them written to the cache.
const reportedWrites = {
  prompt_tokens: 1_000,
  completion_tokens: 10,
  total_tokens: 1_010,
  prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 800 },
};

// The same answer as one JSON body, or as server-sent events when the request asks for a stream.
function answer(body: string, usage: object | undefined): Response {
  if (JSON.parse(body).stream !== true) {
    return Response.json({
      model,
      choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
      ...(usage !== undefined ? { usage } : {}),
    });
  }
  const events = [
    { model, choices: [{ index: 0, delta: { role: "assistant", content: "done" } }] },
    { model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ...(usage !== undefined ? [{ model, choices: [], usage }] : []),
  ];
  const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(`${text}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function budgeted(
  build: Build,
  priceTable?: Record<string, OmegaModelPrice>,
  maxRunUsd = 10,
  usage: object | undefined = reportedWrites,
) {
  const bodies: string[] = [];
  const reservations: OmegaSpendReservation[] = [];
  const settlements: OmegaSpendAttemptSettlement[] = [];
  const provider = build(async (_url, init) => {
    const body = String(init?.body);
    bodies.push(body);
    return answer(body, usage);
  });
  const ledger = createSpendBudgetLedger({
    policy: { mode: "block", maxRunUsd, ...(priceTable !== undefined ? { priceTable } : {}) },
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

describe("openrouter: Gemini cache writes under a hard USD budget", () => {
  it.each([
    ["google/gemini-3.5-flash", 1.5, 9, 0.08333],
    ["google/gemini-2.5-flash-lite", 0.1, 0.4, 0.08333],
    ["google/gemini-2.5-pro", 1.25, 10, 0.375],
  ] as const)(
    "settles the writes a requested marker causes at input plus storage (%s)",
    async (gemini, input, output, storage) => {
      const run = budgeted((fetch) =>
        createProviderFromModel(`openrouter:${gemini}`, {
          apiKey: "placeholder",
          env: {},
          retry: false,
          fetch,
        }),
      );
      await run.provider.generate({ ...request, promptCache: { breakpoints: ["lastMessage"] } });
      expect(run.bodies[0]).toContain('"cache_control"');
      expect(run.settlements[0]!.chargedSpend.usd).toBeCloseTo(
        (1_000 * input + 10 * output + 800 * storage) / 1_000_000,
        12,
      );
    },
  );
});

describe("openrouter: Gemini reservations follow the cache marker", () => {
  const gemini = "google/gemini-2.5-flash-lite";
  const build: Build = (fetch) =>
    createProviderFromModel(`openrouter:${gemini}`, {
      apiKey: "placeholder",
      env: {},
      retry: false,
      fetch,
    });
  // Long enough that the 1,000 tokens the stand-in server reports cost less than the prompt's own reservation.
  const long: ModelRequest = {
    ...request,
    messages: [{ role: "user", content: "Read the notes. ".repeat(200) }],
  };
  const marked: ModelRequest = { ...long, promptCache: { breakpoints: ["lastMessage"] } };
  // A budget that fits the marked request's own tokens at the input rate, but not at the write rate.
  async function smallBudget(): Promise<number> {
    const run = budgeted(build);
    await run.provider.generate(marked);
    const { inputTokens, usd, reservedOutputTokens } = run.reservations[0]!.estimate;
    expect(usd).toBeCloseTo((inputTokens * 0.18333 + reservedOutputTokens * 0.4) / 1_000_000, 12);
    const budget = (inputTokens * 0.1 + 5 * 0.4) / 1_000_000;
    expect(budget).toBeLessThan((inputTokens * 0.18333) / 1_000_000);
    return budget;
  }

  it.each([
    ["no list", long],
    ["an empty list", { ...long, promptCache: { breakpoints: [] } }],
  ] as const)(
    "allows a call without a marker on a small budget, reserved at the input rate (%s)",
    async (_name, unmarked) => {
      const run = budgeted(build, undefined, await smallBudget());
      await run.provider.generate(unmarked);
      expect(run.bodies).toHaveLength(1);
      expect(run.bodies[0]).not.toContain('"cache_control"');
      const { inputTokens, usd, reservedOutputTokens } = run.reservations[0]!.estimate;
      expect(usd).toBeCloseTo((inputTokens * 0.1 + reservedOutputTokens * 0.4) / 1_000_000, 12);
    },
  );

  it("refuses the same call with a marker on the same budget, before it is sent", async () => {
    const run = budgeted(build, undefined, await smallBudget());
    await expect(run.provider.generate(marked)).rejects.toThrow(
      /No output token fits the remaining USD budget/,
    );
    expect(run.bodies).toHaveLength(0);
  });
});

describe("openrouter: Gemini replies that report cache writes the request did not ask for", () => {
  const gemini = "openrouter:google/gemini-2.5-flash-lite";
  const build: Build = (fetch) =>
    createProviderFromModel(gemini, { apiKey: "placeholder", env: {}, retry: false, fetch });
  const ownRates = {
    inputPerMillionUsd: 0.1,
    outputPerMillionUsd: 0.4,
    cacheReadPerMillionUsd: 0.01,
  };
  const ownWriteRate = { [gemini]: { ...ownRates, cacheWritePerMillionUsd: 0.5 } };
  const noWriteRate = { [gemini]: ownRates };
  const noUsage: object = {};

  const calls = {
    generate: async (provider: ModelProvider): Promise<void> => {
      await provider.generate(request);
    },
    stream: async (provider: ModelProvider): Promise<void> => {
      for await (const _event of provider.stream!(request)) {
        // Read to the end: the call settles with its last event.
      }
    },
  };

  const cases = [
    ["generate", "the built-in price", undefined, 0.18333],
    ["generate", "the caller's price", ownWriteRate, 0.5],
    ["stream", "the built-in price", undefined, 0.18333],
    ["stream", "the caller's price", ownWriteRate, 0.5],
  ] as const;

  it.each(cases)(
    "%s charges the reported writes at the write rate of %s",
    async (method, _name, priceTable, writeRate) => {
      const run = budgeted(build, priceTable);
      await calls[method](run.provider);

      expect(run.bodies).toHaveLength(1);
      expect(run.bodies[0]).not.toContain('"cache_control"');
      expect(run.settlements).toHaveLength(1);
      expect(run.settlements[0]!.chargedSpend.usd).toBeCloseTo(
        (200 * 0.1 + 800 * writeRate + 10 * 0.4) / 1_000_000,
        12,
      );
      expect(run.settlements[0]!.conservative).toBe(false);
    },
  );

  it.each(cases)(
    "%s reserves the call as if the price had no write rate (%s)",
    async (method, _name, priceTable) => {
      const run = budgeted(build, priceTable);
      const plain = budgeted(build, noWriteRate);
      await calls[method](run.provider);
      await calls[method](plain.provider);

      const { estimate, reservedSpend, maxOutputTokens } = run.reservations[0]!;
      expect(estimate.usd).toBeCloseTo((estimate.inputTokens * 0.1 + 100 * 0.4) / 1_000_000, 12);
      expect(estimate).toEqual(plain.reservations[0]!.estimate);
      expect(reservedSpend).toEqual(plain.reservations[0]!.reservedSpend);
      expect(maxOutputTokens).toBe(plain.reservations[0]!.maxOutputTokens);
    },
  );

  it.each(cases)(
    "%s stops at the budget the reported writes use up (%s)",
    async (method, _name, priceTable, writeRate) => {
      const budget = 0.002;
      const charge = (200 * 0.1 + 800 * writeRate + 10 * 0.4) / 1_000_000;
      const run = budgeted(build, priceTable, budget);
      await expect(async () => {
        for (let call = 0; call < 100; call += 1) await calls[method](run.provider);
      }).rejects.toThrow(OmegaSpendBudgetExceededError);

      // The last call starts while its input and one output token still fit.
      const smallest = (run.reservations[0]!.estimate.inputTokens * 0.1 + 0.4) / 1_000_000;
      expect(run.bodies).toHaveLength(Math.floor((budget - smallest) / charge) + 1);
    },
  );

  it.each(cases)(
    "%s charges a reply without usage what it reserved (%s)",
    async (method, _name, priceTable) => {
      const run = budgeted(build, priceTable, 10, noUsage);
      await calls[method](run.provider);

      const { inputTokens, reservedOutputTokens, usd } = run.reservations[0]!.estimate;
      expect(usd).toBeCloseTo((inputTokens * 0.1 + reservedOutputTokens * 0.4) / 1_000_000, 12);
      expect(run.settlements[0]!.chargedSpend.usd).toBeCloseTo(usd!, 12);
      expect(run.settlements[0]!.conservative).toBe(true);
    },
  );
});
