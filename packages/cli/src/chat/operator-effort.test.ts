import { describe, expect, it } from "vitest";
import {
  EFFORT_COST_WEIGHT,
  effortChipAmber,
  effortChipLabel,
  parseSessionCostBudgetUsd,
  projectEffortSpend,
  sessionCostBudgetFromEnv,
  stepChatEffort
} from "./operator-effort.js";

describe("W2-18 · effort chip visibility", () => {
  it("hides the chip at the medium default (and for blank/unknown/alias values that resolve to medium)", () => {
    expect(effortChipLabel("medium")).toBeUndefined();
    expect(effortChipLabel(undefined)).toBeUndefined();
    expect(effortChipLabel("")).toBeUndefined();
    expect(effortChipLabel("   ")).toBeUndefined();
    expect(effortChipLabel("balanced")).toBeUndefined(); // alias → medium
    expect(effortChipLabel("auto")).toBeUndefined(); // alias → medium
    expect(effortChipLabel("nonsense")).toBeUndefined(); // unknown → hidden, never raw echo
  });

  it("shows `effort <level>` only for a deliberately non-default effort", () => {
    expect(effortChipLabel("low")).toBe("effort low");
    expect(effortChipLabel("high")).toBe("effort high");
    expect(effortChipLabel("xhigh")).toBe("effort xhigh");
    expect(effortChipLabel("XHIGH")).toBe("effort xhigh"); // case-insensitive
    expect(effortChipLabel("deep")).toBe("effort high"); // alias normalizes to its native rung
    expect(effortChipLabel("max")).toBe("effort max"); // max is its own rung now
    expect(effortChipLabel("ultracode")).toBe("effort xhigh");
  });
});

describe("W2-18 · alt+, / alt+. stepping with boundary feedback", () => {
  it("steps up toward deeper effort and down toward faster", () => {
    expect(stepChatEffort("medium", "up")).toMatchObject({ from: "medium", to: "high", changed: true, atBoundary: false });
    expect(stepChatEffort("high", "up")).toMatchObject({ from: "high", to: "xhigh", changed: true });
    expect(stepChatEffort("medium", "down")).toMatchObject({ from: "medium", to: "low", changed: true });
    expect(stepChatEffort("high", "down")).toMatchObject({ from: "high", to: "medium", changed: true });
  });

  it("normalizes the current effort before stepping (undefined/alias treated as its native rung)", () => {
    expect(stepChatEffort(undefined, "up")).toMatchObject({ from: "medium", to: "high" });
    expect(stepChatEffort("balanced", "down")).toMatchObject({ from: "medium", to: "low" });
    expect(stepChatEffort("deep", "up")).toMatchObject({ from: "high", to: "xhigh" });
  });

  it("does not wrap at the ladder edges — it reports the boundary instead", () => {
    const top = stepChatEffort("max", "up");
    expect(top).toMatchObject({ from: "max", to: "max", changed: false, atBoundary: true });
    expect(top.feedback).toContain("deepest");
    expect(top.feedback).toContain("max");
    // A model whose ladder stops at xhigh reports its own top.
    expect(stepChatEffort("xhigh", "up", ["low", "medium", "high", "xhigh"])).toMatchObject({ from: "xhigh", to: "xhigh", changed: false, atBoundary: true });

    const bottom = stepChatEffort("low", "down");
    expect(bottom).toMatchObject({ from: "low", to: "low", changed: false, atBoundary: true });
    expect(bottom.feedback).toContain("fastest");
    expect(bottom.feedback).toContain("low");
  });

  it("gives a directional step line when it moves", () => {
    expect(stepChatEffort("medium", "up").feedback).toBe("↑ effort → high (deeper reasoning, more tokens)");
    expect(stepChatEffort("high", "down").feedback).toBe("↓ effort → medium (faster, fewer tokens)");
  });
});

describe("W2-18 · budget projection + amber", () => {
  it("returns no projection without a positive budget", () => {
    expect(projectEffortSpend({ effort: "xhigh", spentUsd: 5, turns: 3, budgetUsd: undefined })).toBeUndefined();
    expect(projectEffortSpend({ effort: "xhigh", spentUsd: 5, turns: 3, budgetUsd: 0 })).toBeUndefined();
    expect(projectEffortSpend({ effort: "xhigh", spentUsd: 5, turns: 3, budgetUsd: -1 })).toBeUndefined();
    expect(projectEffortSpend({ effort: "xhigh", spentUsd: 5, turns: 3, budgetUsd: Number.NaN })).toBeUndefined();
  });

  it("projects one more turn at the current effort on top of spend so far", () => {
    // avg turn = 0.60/3 = 0.20; medium weight 1 → marginal 0.20 → projected 0.80
    const medium = projectEffortSpend({ effort: "medium", spentUsd: 0.6, turns: 3, budgetUsd: 1 });
    expect(medium?.projectedUsd).toBeCloseTo(0.8, 6);
    expect(medium?.overBudget).toBe(false);
    // same history at xhigh (weight 4) → marginal 0.80 → projected 1.40 ≥ 1 → over
    const xhigh = projectEffortSpend({ effort: "xhigh", spentUsd: 0.6, turns: 3, budgetUsd: 1 });
    expect(xhigh?.projectedUsd).toBeCloseTo(1.4, 6);
    expect(xhigh?.overBudget).toBe(true);
  });

  it("is monotonic in effort — deeper effort forecasts a larger next turn (amber sooner)", () => {
    const p = (effort: string) => projectEffortSpend({ effort, spentUsd: 1, turns: 4, budgetUsd: 999 })!.projectedUsd;
    expect(p("low")).toBeLessThan(p("medium"));
    expect(p("medium")).toBeLessThan(p("high"));
    expect(p("high")).toBeLessThan(p("xhigh"));
    expect(EFFORT_COST_WEIGHT.low).toBeLessThan(EFFORT_COST_WEIGHT.xhigh);
  });

  it("does not forecast a phantom turn before any spend history exists", () => {
    const fresh = projectEffortSpend({ effort: "xhigh", spentUsd: 0, turns: 0, budgetUsd: 1 });
    expect(fresh?.projectedUsd).toBe(0);
    expect(fresh?.overBudget).toBe(false);
  });

  it("flags spend already over budget regardless of effort", () => {
    const over = projectEffortSpend({ effort: "high", spentUsd: 2, turns: 5, budgetUsd: 1 });
    expect(over?.overBudget).toBe(true);
  });

  it("effortChipAmber only fires when the chip is visible AND the forecast crosses budget", () => {
    // hidden chip (medium) never ambers, even when projected over budget
    expect(effortChipAmber({ effort: "medium", spentUsd: 0.9, turns: 1, budgetUsd: 1 })).toBe(false);
    // visible chip, forecast under budget → not amber
    expect(effortChipAmber({ effort: "high", spentUsd: 0.1, turns: 4, budgetUsd: 10 })).toBe(false);
    // visible chip, forecast over budget → amber
    expect(effortChipAmber({ effort: "xhigh", spentUsd: 0.6, turns: 3, budgetUsd: 1 })).toBe(true);
    // no budget → never amber
    expect(effortChipAmber({ effort: "xhigh", spentUsd: 100, turns: 3, budgetUsd: undefined })).toBe(false);
  });
});

describe("W2-18 · session cost budget sourcing", () => {
  it("parses a positive finite budget, rejects the rest", () => {
    expect(parseSessionCostBudgetUsd("2.5")).toBe(2.5);
    expect(parseSessionCostBudgetUsd("  10 ")).toBe(10);
    expect(parseSessionCostBudgetUsd(undefined)).toBeUndefined();
    expect(parseSessionCostBudgetUsd("")).toBeUndefined();
    expect(parseSessionCostBudgetUsd("0")).toBeUndefined();
    expect(parseSessionCostBudgetUsd("-3")).toBeUndefined();
    expect(parseSessionCostBudgetUsd("nope")).toBeUndefined();
  });

  it("prefers the chat-specific env var, falls back to the general one", () => {
    expect(sessionCostBudgetFromEnv({ OMEGA_CHAT_COST_BUDGET_USD: "3", OMEGA_COST_BUDGET_USD: "9" })).toBe(3);
    expect(sessionCostBudgetFromEnv({ OMEGA_COST_BUDGET_USD: "9" })).toBe(9);
    expect(sessionCostBudgetFromEnv({ OMEGA_CHAT_COST_BUDGET_USD: "bad", OMEGA_COST_BUDGET_USD: "9" })).toBe(9);
    expect(sessionCostBudgetFromEnv({})).toBeUndefined();
  });
});
