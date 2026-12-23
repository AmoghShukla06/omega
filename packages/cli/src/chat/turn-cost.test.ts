/**
 * The chat's per-turn USD figure, on both surfaces.
 *
 * GATE-CMP-018 residual: line mode once read a table with no Gemini entry, so the house model could not
 * trip `--cost-budget-usd`. F-L03-04 (MA-N6): the chat then priced Gemini 3.5 Flash at a "provisional"
 * $0.15 / $0.60 per million tokens, 10x and 15x below Google's list price ($1.50 / $9.00), and priced
 * Claude and GPT by family patterns (`claude-opus` at $15 / $75 for Claude Opus 4.8, listed at $5 / $25).
 * Every rate is now a vendor list price from `@omega/core`'s cited list, and a turn is priced with core's
 * `accrueSpend`, cached input and thinking tokens included.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  accrueSpend,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  knownModelPrice,
  ZERO_SPEND,
  type ModelProvider,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { DEFAULT_COST_MODEL_ID } from "./model-cost.js";
import { chatModelPrice, chatTurnPrice, estimateChatCacheSavingsUsd, estimateChatTurnCostUsd } from "./turn-cost.js";

const USAGE = { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 } as const;

class UsageProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  constructor(readonly id: string) {}
  async generate(): Promise<ModelResponse> {
    return { content: "ok", usage: { ...USAGE } };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: { content: "ok", usage: { ...USAGE } } };
  }
}

function capture(): { stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return { stdout: { write: (v: string) => (buffer.push(v), true) }, text: () => buffer.join("") };
}
async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

const WORKSPACE = mkdtempSync(path.join(tmpdir(), "omega-turn-cost-"));
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true }));

/** One line-mode turn under a USD budget; returns the emitted turn record's sentinel, if any. */
async function lineModeSentinel(model: string, session: string, budgetUsd: string): Promise<{
  readonly level?: string;
  readonly totalCostUsd?: number;
} | undefined> {
  const out = capture();
  await chatCommand(["--model", model, "--session", session, "--json", "--cost-budget-usd", budgetUsd], {
    stdout: out.stdout,
    isTty: false,
    provider: new UsageProvider(model),
    workspace: WORKSPACE,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: scriptedLines(["hi", "/exit"]),
  });
  const turnLine = out.text().split("\n").find((line) => line.includes("\"turn\":1"));
  expect(turnLine, `a turn JSON line was emitted; stdout was: ${out.text()}`).toBeDefined();
  return (JSON.parse(turnLine!) as { sentinel?: { level?: string; totalCostUsd?: number } }).sentinel;
}

describe("cache accounting", () => {
  it("estimates cache-read savings from the published input and cache rates", () => {
    expect(estimateChatCacheSavingsUsd("vertex:gemini-3.5-flash", {
      inputTokens: 100_000,
      cacheReadInputTokens: 70_000
    })).toBeCloseTo(0.0945, 12);
  });
});

describe("F-L03-04 — the chat prices a turn at the vendor's list price", () => {
  // The audit's repro (l03-probe-chat-cost): 100,000 input and 2,000 output tokens on Gemini 3.5 Flash.
  const AUDIT_TURN = { inputTokens: 100_000, outputTokens: 2_000 } as const;

  it("prices Gemini 3.5 Flash at Google's $1.50 / $9.00, not $0.15 / $0.60 (the audit's 10.4x)", () => {
    // Before: 0.0162. Vertex AI lists $1.50 input and $9.00 output per million tokens.
    expect(estimateChatTurnCostUsd(DEFAULT_COST_MODEL_ID, AUDIT_TURN)).toBeCloseTo(0.168, 12);
    // The house route's own provider id, which the chat did not price at all.
    expect(estimateChatTurnCostUsd("vertex:gemini-3.5-flash", AUDIT_TURN)).toBeCloseTo(0.168, 12);
  });

  it("charges cached input at the cache rate and thinking tokens at the output rate", () => {
    // 70,000 of the input read from the cache at $0.15: 30,000 * 1.5 + 70,000 * 0.15 + 2,000 * 9 = $0.0735.
    expect(estimateChatTurnCostUsd("vertex:gemini-3.5-flash", { ...AUDIT_TURN, cacheReadInputTokens: 70_000 })).toBeCloseTo(0.0735, 12);
    // Native Gemini reports thinking outside the output count; Google bills it as output.
    expect(estimateChatTurnCostUsd("vertex:gemini-3.5-flash", { ...AUDIT_TURN, reasoningTokens: 1_000 })).toBeCloseTo(0.177, 12);
  });

  it("prices a regional Vertex AI route at its regional rate, by the provider id", () => {
    expect(estimateChatTurnCostUsd("vertex:gemini-3.5-flash@us-central1", AUDIT_TURN)).toBeCloseTo(0.1848, 12);
    // The provider id wins over the chat's --model: a regional route is not priced as the global one.
    expect(estimateChatTurnCostUsd("vertex:gemini-3.5-flash@us-central1", AUDIT_TURN, "gemini-3.5-flash")).toBeCloseTo(0.1848, 12);
  });

  it("equals the spend ledger's own figure for the same usage on the house route", () => {
    const usage = { inputTokens: 4_384, outputTokens: 52, reasoningTokens: 24, cacheReadInputTokens: 3_128 };
    const ledger = accrueSpend(ZERO_SPEND, usage, "vertex:gemini-3.5-flash").usd;
    expect(knownModelPrice("vertex:gemini-3.5-flash")).toEqual(chatModelPrice("vertex:gemini-3.5-flash"));
    expect(estimateChatTurnCostUsd("vertex:gemini-3.5-flash", usage)).toBe(ledger);
  });

  it("prices the team environment's OpenRouter route at OpenRouter's list price", () => {
    // The chat's own OpenRouter provider carries the bare model id.
    expect(estimateChatTurnCostUsd("google/gemini-3.5-flash", AUDIT_TURN)).toBeCloseTo(0.168, 12);
    expect(estimateChatTurnCostUsd("openrouter:google/gemini-3.5-flash", AUDIT_TURN)).toBeCloseTo(0.168, 12);
  });

  it("prices Claude and GPT at the exact model's list price, not a family pattern's", () => {
    const MILLION_EACH = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    // claude-opus at $15 / $75 matched every Opus; Opus 4.8 lists at $5 / $25.
    expect(estimateChatTurnCostUsd("claude-opus-4-8", MILLION_EACH)).toBeCloseTo(30, 9);
    // claude-sonnet at $3 / $15 matched Sonnet 5 and 5.5; both list at $2 / $10.
    expect(estimateChatTurnCostUsd("claude-sonnet-5-5", MILLION_EACH)).toBeCloseTo(12, 9);
    expect(estimateChatTurnCostUsd("anthropic:claude-sonnet-5", MILLION_EACH)).toBeCloseTo(12, 9);
    // claude-haiku at $0.80 / $4 (Haiku 3.5) matched Haiku 4.5, listed at $1 / $5.
    expect(estimateChatTurnCostUsd("claude-haiku-4-5-20251001", MILLION_EACH)).toBeCloseTo(6, 9);
    expect(estimateChatTurnCostUsd("claude-sonnet-4-6", USAGE)).toBeCloseTo(0.0105, 12);
    expect(estimateChatTurnCostUsd("gpt-5", { inputTokens: 1000, outputTokens: 1000 })).toBeCloseTo(0.01125, 12);
    expect(estimateChatTurnCostUsd("gpt-4.1-mini", { inputTokens: 1000, outputTokens: 1000 })).toBeCloseTo(0.002, 12);
    expect(estimateChatTurnCostUsd("gpt-4.1", { inputTokens: 1000, outputTokens: 1000 })).toBeCloseTo(0.01, 12);
    expect(estimateChatTurnCostUsd("gpt-5-mini", { inputTokens: 1000, outputTokens: 1000 })).toBeCloseTo(0.00225, 12);
    // Anthropic's 5-minute cache write is $3.75 on Sonnet 4.6, a hit $0.30.
    expect(estimateChatTurnCostUsd("claude-sonnet-4-6", { inputTokens: 1_000_000, outputTokens: 0, cacheWriteInputTokens: 500_000, cacheReadInputTokens: 500_000 }))
      .toBeCloseTo(0.5 * 3.75 + 0.5 * 0.3, 9);
  });

  it("fabricates nothing: a model no vendor page lists stays unpriced", () => {
    for (const unlisted of ["gemini-3.5-pro", "gpt-5.5", "gpt-4o-2024-05-13", "claude-3-5-sonnet-20241022", "some-unknown-model-x"]) {
      expect(estimateChatTurnCostUsd(unlisted, USAGE), unlisted).toBeUndefined();
    }
    expect(estimateChatTurnCostUsd(DEFAULT_COST_MODEL_ID, undefined)).toBeUndefined();
  });

  it("prices a provider whose id names no vendor by the chat's --model, and never a vendor route by another's", () => {
    expect(chatTurnPrice("fixture", "gemini-3.5-flash")).toEqual(knownModelPrice("vertex:gemini-3.5-flash"));
    expect(chatTurnPrice("fixture")).toBeUndefined();
    // Gemini 2.5 Flash is listed for the Gemini API, not for Vertex AI: the Vertex route stays unpriced.
    expect(chatTurnPrice("vertex:gemini-2.5-flash", "gemini-2.5-flash")).toBeUndefined();
    expect(chatTurnPrice("gemini-2.5-flash")?.inputPerMillionUsd).toBe(0.3);
  });
});

describe("GATE-CMP-018 residual — --cost-budget-usd on the classic (line-mode) surface", () => {
  it("CONTROL: a priced non-house model trips the budget", async () => {
    const sentinel = await lineModeSentinel("claude-sonnet-4-6", "turn-cost-control", "0.005");
    expect(sentinel?.level).toBe("alert");
  }, 120_000);

  it("the HOUSE model trips it too — this is what was inert", async () => {
    // Pre-fix this assertion read `expect(sentinel).toBeUndefined()`: no alert, no warning, no word.
    const sentinel = await lineModeSentinel(DEFAULT_COST_MODEL_ID, "turn-cost-house", "0.0001");
    expect(sentinel?.level, "the model that runs everything must be able to trip a USD cap").toBe("alert");
  }, 120_000);

  it("a budget the house model stays under is NOT tripped — the cap still discriminates", async () => {
    // A repair that made every turn alert would be worse than the defect: it would teach operators
    // to ignore the card.
    const sentinel = await lineModeSentinel(DEFAULT_COST_MODEL_ID, "turn-cost-house-under", "100");
    expect(sentinel?.level).not.toBe("alert");
  }, 120_000);
});

describe("the chat prices one-hour cache writes at the one-hour rate", () => {
  // claude-sonnet-5-5: one-hour writes cost twice the input rate, the rest of the writes the 5m rate.
  const base = { inputTokens: 1_000_000, outputTokens: 0, cacheWriteInputTokens: 1_000_000 } as const;
  it("charges the one-hour part above the five-minute write rate (control: priced at the 1h rate at cc1241b8 too; the type is what changed)", () => {
    const fiveMin = estimateChatTurnCostUsd("claude-sonnet-5-5", base)!;
    const oneHour = estimateChatTurnCostUsd("claude-sonnet-5-5", { ...base, cacheWrite1hInputTokens: 1_000_000 })!;
    expect(oneHour).toBeCloseTo(2 * chatModelPrice("claude-sonnet-5-5")!.inputPerMillionUsd, 9);
    expect(oneHour).toBeGreaterThan(fiveMin);
  });
});
