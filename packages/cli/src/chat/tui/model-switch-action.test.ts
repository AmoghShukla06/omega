import { describe, expect, it, vi } from "vitest";
import { assessModelSwitchCost, parseTuiModelPickerQuery, startTuiModelSwitch, typedModelName } from "./model-switch-action.js";
import type { UsageVolume } from "../model-cost.js";

describe("startTuiModelSwitch", () => {
  it("prefers the live cross-vendor controller switch", async () => {
    const switchModel = vi.fn(async () => ({
      ok: true as const,
      vendor: "openai",
      model: "gpt-4o",
      providerId: "gpt-4o",
    }));
    const selectModel = vi.fn();
    const dispatchSlash = vi.fn();

    const action = startTuiModelSwitch({ switchModel, selectModel, dispatchSlash }, "openai", "gpt-4o");

    expect(action.kind).toBe("controller-switch");
    if (action.kind === "controller-switch") {
      await expect(action.result).resolves.toMatchObject({ ok: true, providerId: "gpt-4o" });
    }
    expect(switchModel).toHaveBeenCalledWith("openai", "gpt-4o");
    expect(selectModel).not.toHaveBeenCalled();
    expect(dispatchSlash).not.toHaveBeenCalled();
  });

  it("falls back to backend /model only when no cross-vendor switch exists", () => {
    expect(startTuiModelSwitch({ dispatchSlash: vi.fn() }, "anthropic", "claude-sonnet-4-6")).toEqual({
      kind: "backend-slash",
      line: "/model claude-sonnet-4-6",
    });
  });

  it("falls back to selectModel for old vendor-only controllers", () => {
    const selectModel = vi.fn();

    expect(startTuiModelSwitch({ selectModel }, "anthropic")).toEqual({ kind: "select-model" });
    expect(selectModel).toHaveBeenCalledWith("anthropic");
  });

  it("lead ruling 266: hands the controller the name typed, and only then", async () => {
    const switchModel = vi.fn(async () => ({ ok: true as const, vendor: "anthropic", model: "claude-fable-5-1", providerId: "claude-fable-5-1" }));
    const action = startTuiModelSwitch({ switchModel }, "anthropic", "claude-fable-5-1", {}, "fable");
    if (action.kind === "controller-switch") await action.result;
    expect(switchModel).toHaveBeenCalledWith("anthropic", "claude-fable-5-1", "fable");
    startTuiModelSwitch({ switchModel }, "anthropic", "claude-fable-5-1");
    expect(switchModel).toHaveBeenLastCalledWith("anthropic", "claude-fable-5-1");
  });
});

describe("parseTuiModelPickerQuery", () => {
  it("removes the session-only flag while preserving a qualified model target", () => {
    expect(parseTuiModelPickerQuery("openai gpt-4o --session")).toEqual({ target: "openai gpt-4o", sessionOnly: true });
  });

  it("leaves an ordinary model query project-scoped", () => {
    expect(parseTuiModelPickerQuery("gpt-4o")).toEqual({ target: "gpt-4o", sessionOnly: false });
    expect(parseTuiModelPickerQuery("--session")).toEqual({ sessionOnly: true });
  });
});

describe("typedModelName", () => {
  it("is the model name typed when the switch goes to another id", () => {
    expect(typedModelName("fable", "claude-fable-5-1")).toBe("fable");
    expect(typedModelName("  FABLE ", "claude-fable-5-1")).toBe("FABLE");
    expect(typedModelName("GPT-5.5-MINI", "gpt-5.5-mini")).toBe("GPT-5.5-MINI");
  });

  it("is undefined for a name that is the id, a backend's default, or nothing typed", () => {
    expect(typedModelName("anthropic claude-next-preview", "claude-next-preview")).toBeUndefined();
    expect(typedModelName("claude-opus-4-8", "claude-opus-4-8")).toBeUndefined();
    expect(typedModelName("anthropic", undefined)).toBeUndefined();
    expect(typedModelName(undefined, "claude-opus-4-8")).toBeUndefined();
  });
});

describe("startTuiModelSwitch — durable project model choice (W1-06)", () => {
  const okSwitch = vi.fn(async () => ({
    ok: true as const,
    vendor: "openai",
    model: "gpt-4o",
    providerId: "gpt-4o",
  }));

  it("persists a successful switch to the project chat config and marks the outcome saved", async () => {
    const persisted: Array<readonly [string, string, string]> = [];
    const action = startTuiModelSwitch({ switchModel: okSwitch }, "openai", "gpt-4o", {
      workspaceRoot: "/ws/project",
      persistModelChoice: (root, backend, model) => { persisted.push([root, backend, model]); },
    });

    expect(action.kind).toBe("controller-switch");
    if (action.kind === "controller-switch") {
      await expect(action.result).resolves.toMatchObject({ ok: true, savedForProject: true });
    }
    expect(persisted).toEqual([["/ws/project", "openai", "gpt-4o"]]);
  });

  it("never persists a failed switch", async () => {
    const persistModelChoice = vi.fn();
    const action = startTuiModelSwitch(
      { switchModel: async () => ({ ok: false as const, reason: "not configured" }) },
      "openai",
      "gpt-4o",
      { workspaceRoot: "/ws/project", persistModelChoice },
    );

    if (action.kind === "controller-switch") {
      await expect(action.result).resolves.toEqual({ ok: false, reason: "not configured" });
    }
    expect(persistModelChoice).not.toHaveBeenCalled();
  });

  it("without a workspaceRoot the switch stays session-only (no save, no saved claim)", async () => {
    const persistModelChoice = vi.fn();
    const action = startTuiModelSwitch({ switchModel: okSwitch }, "openai", "gpt-4o", { persistModelChoice });

    if (action.kind === "controller-switch") {
      const outcome = await action.result;
      expect(outcome.ok).toBe(true);
      expect(outcome.savedForProject).toBeUndefined();
      expect(outcome.scope).toBe("session");
    }
    expect(persistModelChoice).not.toHaveBeenCalled();
  });

  it("honors an explicit session-only switch even when a workspace is available", async () => {
    const persistModelChoice = vi.fn();
    const action = startTuiModelSwitch({ switchModel: okSwitch }, "openai", "gpt-4o", {
      workspaceRoot: "/ws/project",
      sessionOnly: true,
      persistModelChoice,
    });

    if (action.kind === "controller-switch") {
      await expect(action.result).resolves.toMatchObject({ ok: true, scope: "session" });
    }
    expect(persistModelChoice).not.toHaveBeenCalled();
  });

  it("a persistence failure is fail-soft: the switch succeeds but never claims it saved", async () => {
    const action = startTuiModelSwitch({ switchModel: okSwitch }, "openai", "gpt-4o", {
      workspaceRoot: "/ws/project",
      persistModelChoice: () => { throw new Error("disk full"); },
    });

    if (action.kind === "controller-switch") {
      const outcome = await action.result;
      expect(outcome.ok).toBe(true);
      expect(outcome.savedForProject).toBeUndefined();
    }
  });
});

describe("assessModelSwitchCost — expensive-pick confirm (W3-10)", () => {
  // 100M tokens over 7 days at list prices: flash (0.8*1.50 + 0.2*9) ≈ $42.86/day, Claude Fable 5
  // (0.8*10 + 0.2*50) ≈ $257.14/day.
  const volume: UsageVolume = { totalTokens: 100_000_000 };
  const candidates = ["gemini-3.5-flash", "claude-fable-5"];

  it("stays silent with no metered volume (never quotes list prices)", () => {
    expect(assessModelSwitchCost({ targetModelId: "claude-fable-5" })).toEqual({ expensive: false });
    expect(assessModelSwitchCost({ targetModelId: "claude-fable-5", volume: {} })).toEqual({ expensive: false });
  });

  it("stays silent for an unpriced target even with volume", () => {
    expect(assessModelSwitchCost({ targetModelId: "gemini-3.5-pro", volume })).toEqual({ expensive: false });
  });

  it("flags an expensive pick and quotes your own $/day with a N× comparison", () => {
    const a = assessModelSwitchCost({
      targetModelId: "claude-fable-5",
      currentModelId: "gemini-3.5-flash",
      volume,
      candidates
    });
    expect(a.expensive).toBe(true);
    expect(a.target?.label).toBe("≈ $257.14/day");
    expect(a.current?.label).toBe("≈ $42.86/day");
    expect(a.prompt).toContain("switch to claude-fable-5? ≈ $257.14/day at your last-7-day volume");
    expect(a.prompt).toContain("× gemini-3.5-flash at ≈ $42.86/day");
  });

  it("attaches a did-you-mean cheaper suggestion when one clears the margin", () => {
    const a = assessModelSwitchCost({
      targetModelId: "claude-fable-5",
      currentModelId: "gemini-3.5-flash",
      volume,
      candidates
    });
    expect(a.cheaper?.modelId).toBe("gemini-3.5-flash");
    expect(a.suggestion).toContain("cheaper: gemini-3.5-flash ≈ $42.86/day — saves");
    expect(a.suggestion).toContain("at your volume");
  });

  it("does NOT flag a cheap-to-cheap switch (no nag when both cost pennies)", () => {
    // 10,000 tokens a week: fable ≈ $0.03/day, under both the $10 absolute and the $1 relative floor.
    const small: UsageVolume = { totalTokens: 10_000 };
    const a = assessModelSwitchCost({
      targetModelId: "claude-fable-5",
      currentModelId: "gemini-3.5-flash",
      volume: small,
      candidates
    });
    expect(a.expensive).toBe(false);
  });

  it("flags on the absolute threshold even without a current model", () => {
    const a = assessModelSwitchCost({ targetModelId: "claude-fable-5", volume, candidates });
    expect(a.expensive).toBe(true);
    expect(a.prompt).toBe("switch to claude-fable-5? ≈ $257.14/day at your last-7-day volume");
  });
});
