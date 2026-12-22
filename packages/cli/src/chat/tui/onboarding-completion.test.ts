import { describe, expect, it, vi } from "vitest";
import {
  completeTuiOnboardingAfterProviderAuth,
  completeTuiOnboardingSelection,
  modelRecommendationRank,
  pickQuickStartModelOption,
  resolveQuickStartPick,
} from "./onboarding-completion.js";
import type { TuiModelOption } from "./types.js";

const opt = (vendor: string, configured: boolean): TuiModelOption =>
  ({ vendor, label: vendor, defaultModel: "m", configured, via: configured ? "env" : "none" });

const options: readonly TuiModelOption[] = [
  { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-sonnet-4-6", configured: false, via: "none" },
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
];

describe("TUI onboarding completion", () => {
  it("quick-start prefers a configured provider", () => {
    expect(pickQuickStartModelOption(options)?.vendor).toBe("openai");
  });

  it("quick-start stays unavailable when no provider is configured", () => {
    expect(pickQuickStartModelOption(options.map((option) => ({ ...option, configured: false })))).toBeUndefined();
  });

  it("modelRecommendationRank orders native < compatible < local, unknown = compatible", () => {
    expect(modelRecommendationRank("anthropic")).toBe(0); // native
    expect(modelRecommendationRank("openai")).toBe(0);    // native
    expect(modelRecommendationRank("groq")).toBe(1);      // openai-compatible cloud
    expect(modelRecommendationRank("mistral")).toBe(1);
    expect(modelRecommendationRank("ollama")).toBe(2);    // keyless local
    expect(modelRecommendationRank("lmstudio")).toBe(2);
    expect(modelRecommendationRank("some-custom-provider")).toBe(1); // unknown → compatible
  });

  it("quick-start recommends the BEST configured provider, not the table-first one (bug fix)", () => {
    // groq (compatible) appears BEFORE anthropic (native) in table order; the recommendation must still
    // pick anthropic — the old behavior wrongly returned groq (first configured).
    const picked = pickQuickStartModelOption([opt("groq", true), opt("anthropic", true), opt("ollama", true)]);
    expect(picked?.vendor).toBe("anthropic");
  });

  it("quick-start falls to a local server only when nothing better is configured", () => {
    expect(pickQuickStartModelOption([opt("ollama", true), opt("openai", false)])?.vendor).toBe("ollama");
    expect(pickQuickStartModelOption([opt("ollama", true), opt("mistral", true)])?.vendor).toBe("mistral");
  });

  describe("resolveQuickStartPick", () => {
    const local: TuiModelOption = { vendor: "alpha", label: "alpha", defaultModel: "zeta-large", configured: true, via: "local" };
    const beta: TuiModelOption = { ...opt("beta", true), defaultModel: "first-found" };
    const slow: TuiModelOption = { ...opt("slow", true), defaultModel: "fx-model" };

    it("keeps the model the session names when its provider is connected", () => {
      const pick = resolveQuickStartPick([local, beta], { model: "chosen-model", vendor: "beta" });
      expect([pick?.option.vendor, pick?.modelId]).toEqual(["beta", "chosen-model"]);
      const saved = resolveQuickStartPick([local, beta], { model: "chosen-model", providerId: "beta" });
      expect([saved?.option.vendor, saved?.modelId]).toEqual(["beta", "chosen-model"]);
    });

    it("finds the provider of a model named without one", () => {
      const named = resolveQuickStartPick([beta, slow], { model: "slow/fx-model" });
      expect([named?.option.vendor, named?.modelId]).toEqual(["slow", "fx-model"]);
      const bare = resolveQuickStartPick([beta, slow], { model: "fx-model" });
      expect([bare?.option.vendor, bare?.modelId]).toEqual(["slow", "fx-model"]);
    });

    it("recommends a provider when the session names no model a connected one serves", () => {
      for (const session of [{}, { model: "echo" }, { model: "gpt-4o", providerId: "openai" }]) {
        const pick = resolveQuickStartPick([local, beta, opt("openai", false)], session);
        expect([pick?.option.vendor, pick?.modelId]).toEqual(["beta", "first-found"]);
      }
      expect(resolveQuickStartPick([opt("openai", false)], { model: "gpt-4o" })).toBeUndefined();
    });

    it("leaves out a local server that answered late, unless the session already runs on it", () => {
      expect(resolveQuickStartPick([local], {}, false)).toBeUndefined();
      expect(resolveQuickStartPick([local], { model: "zeta-large" }, false)).toBeUndefined();
      expect(resolveQuickStartPick([local], { model: "zeta-small", vendor: "alpha" }, false)?.modelId).toBe("zeta-small");
    });
  });

  it("hands a named model to the controller", async () => {
    const completeOnboarding = vi.fn(() => ({ ok: false as const, reason: "no" }));
    await completeTuiOnboardingSelection({ completeOnboarding }, "openai", "gpt-5.6-terra");
    expect(completeOnboarding).toHaveBeenCalledWith("openai", "gpt-5.6-terra");
  });

  it("uses the durable onboarding completion controller action when available", async () => {
    const completeOnboarding = vi.fn(() => ({
      ok: true as const,
      backend: "openai",
      model: "gpt-4o",
      completedAt: "2026-06-29T00:00:00.000Z",
    }));

    await expect(completeTuiOnboardingSelection({ completeOnboarding }, "openai")).resolves.toEqual({
      ok: true,
      persisted: true,
      vendor: "openai",
      model: "gpt-4o",
      completedAt: "2026-06-29T00:00:00.000Z",
    });
    expect(completeOnboarding).toHaveBeenCalledWith("openai");
  });

  it("supports async durable onboarding completion", async () => {
    const completeOnboarding = vi.fn(async () => ({
      ok: true as const,
      backend: "openai",
      model: "gpt-4o",
      completedAt: "2026-06-29T00:00:00.000Z",
      providerId: "gpt-4o",
      liveRebound: true,
    }));

    await expect(completeTuiOnboardingSelection({ completeOnboarding }, "openai")).resolves.toEqual({
      ok: true,
      persisted: true,
      vendor: "openai",
      model: "gpt-4o",
      completedAt: "2026-06-29T00:00:00.000Z",
      providerId: "gpt-4o",
      liveRebound: true,
    });
    expect(completeOnboarding).toHaveBeenCalledWith("openai");
  });

  it("falls back to selectModel for controllers without durable completion", async () => {
    const selectModel = vi.fn();

    await expect(completeTuiOnboardingSelection({ selectModel }, "anthropic")).resolves.toEqual({
      ok: true,
      persisted: false,
      vendor: "anthropic",
    });
    expect(selectModel).toHaveBeenCalledWith("anthropic");
  });

  it("propagates durable completion refusal without falling back to selectModel", async () => {
    const completeOnboarding = vi.fn(() => ({
      ok: false as const,
      reason: "OpenAI is not configured; log in before completing onboarding.",
    }));
    const selectModel = vi.fn();

    await expect(completeTuiOnboardingSelection({ completeOnboarding, selectModel }, "openai")).resolves.toEqual({
      ok: false,
      reason: "OpenAI is not configured; log in before completing onboarding.",
    });
    expect(selectModel).not.toHaveBeenCalled();
  });

  it("completes onboarding after successful provider auth when onboarding is active", async () => {
    const completeOnboarding = vi.fn(() => ({
      ok: true as const,
      backend: "anthropic",
      model: "claude-sonnet-4-6",
      completedAt: "2026-06-29T00:00:00.000Z",
    }));

    await expect(completeTuiOnboardingAfterProviderAuth(
      { completeOnboarding },
      { ok: true, vendor: "anthropic" },
      true,
    )).resolves.toMatchObject({
      ok: true,
      persisted: true,
      vendor: "anthropic",
    });
    expect(completeOnboarding).toHaveBeenCalledWith("anthropic");
  });

  it("does not complete onboarding after auth outside the onboarding overlay", async () => {
    const completeOnboarding = vi.fn();

    await expect(completeTuiOnboardingAfterProviderAuth(
      { completeOnboarding },
      { ok: true, vendor: "anthropic" },
      false,
    )).resolves.toBeUndefined();
    expect(completeOnboarding).not.toHaveBeenCalled();
  });
});
