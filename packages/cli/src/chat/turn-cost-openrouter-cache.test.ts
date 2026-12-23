import { describe, expect, it } from "vitest";
import { chatTurnPrice, estimateChatTurnCostUsd, priceChatTurn } from "./turn-cost.js";

// The openrouter: route marks Anthropic requests with cache_control by default, and OpenRouter bills those cache
// writes at Anthropic's 5-minute write rate, 1.25 times input. `/cost` prices them at that rate.
const turn = { inputTokens: 1_000_000, outputTokens: 0, cacheWriteInputTokens: 800_000 } as const;

describe("/cost on an OpenRouter Anthropic turn", () => {
  it("prices cache writes at the write rate, by the provider id and by the bare id on the openrouter route", () => {
    // 200,000 tokens at $3 and 800,000 written at $3.75.
    expect(estimateChatTurnCostUsd("openrouter:anthropic/claude-sonnet-4.5", turn)).toBeCloseTo(
      3.6,
      9,
    );
    expect(
      estimateChatTurnCostUsd("anthropic/claude-sonnet-4.5", turn, undefined, "openrouter"),
    ).toBeCloseTo(3.6, 9);
    expect(
      priceChatTurn({ providerId: "openrouter:anthropic/claude-sonnet-4.5", usage: turn })?.usd,
    ).toBeCloseTo(3.6, 9);
    expect(
      chatTurnPrice("anthropic/claude-sonnet-4.5", undefined, "openrouter")
        ?.cacheWritePerMillionUsd,
    ).toBe(3.75);
  });

  it("still charges writes at the input rate on a route whose price has no write rate", () => {
    expect(estimateChatTurnCostUsd("openrouter:openai/gpt-4o", turn)).toBeCloseTo(2.5, 9);
  });
});
