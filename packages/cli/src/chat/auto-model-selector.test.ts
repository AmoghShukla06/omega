import { describe, expect, it } from "vitest";
import {
  autoModelCanEscalate,
  classifyAutoModelOutcome,
  classifyAutoModelTask,
  createAutoModelOutcomeTracker,
  formatAutoModelTurnReceipt,
  isAutoModelUserCorrection,
  parseAutoModelArgument,
  selectAutoModelForTurn,
  type AutoModelCandidate,
} from "./auto-model-selector.js";

describe("auto-model-selector (item 3)", () => {
  const configuredCandidates: readonly AutoModelCandidate[] = [
    {
      vendor: "anthropic",
      configured: true,
      defaultModel: "claude-sonnet-4-6",
      models: ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-6"],
    },
    {
      vendor: "openai",
      configured: true,
      defaultModel: "gpt-5-mini",
      models: ["gpt-5-nano", "gpt-5-mini", "gpt-5.4"],
    },
    {
      vendor: "google",
      configured: false,
      defaultModel: "gemini-2.5-flash",
      models: ["gemini-2.5-flash", "gemini-2.5-pro"],
    },
  ];

  it("parses /model auto on/off/status commands cleanly", () => {
    expect(parseAutoModelArgument("auto")).toEqual({ action: "on" });
    expect(parseAutoModelArgument("auto on")).toEqual({ action: "on" });
    expect(parseAutoModelArgument("AUTO OFF")).toEqual({ action: "off" });
    expect(parseAutoModelArgument("auto status")).toEqual({ action: "status" });
    expect(parseAutoModelArgument("gpt-5")).toBeUndefined();
    expect(parseAutoModelArgument("auto unknown")).toBeUndefined();
  });

  it("classifies short queries as fast, complex engineering as frontier, and images as multimodal", () => {
    expect(classifyAutoModelTask({ prompt: "hi" }).tier).toBe("fast");
    expect(
      classifyAutoModelTask({
        prompt: "refactor auth module to fix race condition in token refresh",
      }).tier,
    ).toBe("frontier");
    expect(classifyAutoModelTask({ prompt: "inspect @shot.png", hasImages: true }).tier).toBe(
      "multimodal",
    );
    expect(
      classifyAutoModelTask({ prompt: "write a helper that formats dates nicely in TypeScript" })
        .tier,
    ).toBe("balanced");
  });

  it("picks across configured vendors per turn without using unconfigured vendors", () => {
    const fastPick = selectAutoModelForTurn({
      prompt: "what is 2+2?",
      candidates: configuredCandidates,
      currentVendor: "anthropic",
      currentModel: "claude-opus-4-6",
    });
    expect(fastPick.tier).toBe("fast");
    expect(fastPick.vendor).not.toBe("google");
    expect(fastPick.model).toMatch(/haiku|nano|mini/);
    expect(formatAutoModelTurnReceipt(fastPick)).toContain(fastPick.model);
    expect(formatAutoModelTurnReceipt(fastPick)).toContain(fastPick.reason);

    const frontierPick = selectAutoModelForTurn({
      prompt:
        "architect a multi-file migration and audit for race conditions across storage engines",
      candidates: configuredCandidates,
      currentVendor: "openai",
      currentModel: "gpt-5-nano",
    });
    expect(frontierPick.tier).toBe("frontier");
    expect(frontierPick.model).toMatch(/opus|gpt-5\.4/);
    expect(frontierPick.switched).toBe(true);
  });

  it("stays safe on single echo/stub sessions with no configured vendors", () => {
    const echoPick = selectAutoModelForTurn({
      prompt: "hello",
      candidates: [{ vendor: "echo", configured: true, defaultModel: "echo" }],
      currentVendor: "echo",
      currentModel: "echo",
    });
    expect(echoPick.vendor).toBe("echo");
    expect(echoPick.model).toBe("echo");
    expect(echoPick.switched).toBe(false);
    expect(echoPick.reason).toContain("kept active model");
  });

  it("does not widen to other configured vendors when pinnedVendor is outside the auto candidates", () => {
    for (const pinned of ["gateway", "echo", "claude-code", "custom-provider"] as const) {
      const pick = selectAutoModelForTurn({
        prompt: "hi",
        candidates: configuredCandidates,
        currentVendor: pinned,
        currentModel: "stub-model",
        pinnedVendor: pinned,
      });
      expect(pick.vendor).toBe(pinned);
      expect(pick.model).toBe("stub-model");
      expect(pick.switched).toBe(false);
      expect(pick.reason).toContain("kept active model");
    }
  });

  it("resolves vendor aliases before applying pinnedVendor without widening when unconfigured", () => {
    const pinnedAnthropic = selectAutoModelForTurn({
      prompt: "hi",
      candidates: configuredCandidates,
      currentVendor: "anthropic",
      currentModel: "claude-opus-4-6",
      pinnedVendor: "claude",
    });
    expect(pinnedAnthropic.vendor).toBe("anthropic");
    expect(pinnedAnthropic.model).toMatch(/haiku/);

    const unconfiguredPin = selectAutoModelForTurn({
      prompt: "hi",
      candidates: configuredCandidates.filter((c) => c.vendor !== "anthropic"),
      currentVendor: "openai",
      currentModel: "gpt-5-mini",
      pinnedVendor: "claude",
    });
    expect(unconfiguredPin.vendor).toBe("openai");
    expect(unconfiguredPin.model).toBe("gpt-5-mini");
    expect(unconfiguredPin.switched).toBe(false);
  });

  it("keeps a Gemini 3.x flash default on fast and balanced turns instead of moving to a 2.5 flash variant", () => {
    // A Gemini 3.x flash model is a fast/balanced model, not a frontier one, so the vendor default
    // (gemini-3.5-flash-lite) must not lose to gemini-2.5-flash-image just because only 2.5 flash ids
    // counted as balanced. Frontier work still goes to the pro model.
    const google: readonly AutoModelCandidate[] = [
      {
        vendor: "google",
        configured: true,
        defaultModel: "gemini-3.5-flash-lite",
        models: ["gemini-3.5-flash-lite", "gemini-2.5-flash-image", "gemini-3.8-flash", "gemini-2.5-pro"],
      },
    ];
    const at = { candidates: google, currentVendor: "google", currentModel: "gemini-3.5-flash-lite" };
    const balanced = selectAutoModelForTurn({ ...at, prompt: "write a helper that formats dates nicely in TypeScript" });
    expect(balanced.tier).toBe("balanced");
    expect(balanced.model).toBe("gemini-3.5-flash-lite");
    expect(balanced.switched).toBe(false);
    const fast = selectAutoModelForTurn({ ...at, prompt: "what is 2+2?" });
    expect(fast.tier).toBe("fast");
    expect(fast.model).toBe("gemini-3.5-flash-lite");
    const frontier = selectAutoModelForTurn({
      ...at,
      prompt: "architect a multi-file migration and audit for race conditions across storage engines",
    });
    expect(frontier.tier).toBe("frontier");
    expect(frontier.model).toBe("gemini-2.5-pro");
  });

  it("escalates the next auto turn after verification failure and exposes per-model rates", () => {
    const anthropicCandidates = configuredCandidates.filter((candidate) => candidate.vendor === "anthropic");
    const first = selectAutoModelForTurn({
      prompt: "what is 2+2?",
      candidates: anthropicCandidates,
      currentVendor: "anthropic",
      currentModel: "claude-sonnet-4-6",
    });
    expect(first.model).toBe("claude-haiku-4-5");

    const tracker = createAutoModelOutcomeTracker();
    tracker.noteSelection(first);
    tracker.record({ selection: first, outcome: "failed-verify" });
    const escalation = tracker.takeEscalation();
    expect(escalation).toMatchObject({ fromModel: first.model, minimumTier: "balanced" });

    const retry = selectAutoModelForTurn({
      prompt: "what is 2+2?",
      candidates: anthropicCandidates,
      currentVendor: first.vendor,
      currentModel: first.model,
      minimumTier: escalation!.minimumTier,
      ...(escalation!.excludeModel !== undefined ? { excludeModel: escalation!.excludeModel } : {}),
    });
    expect(escalation!.excludeModel).toBe(first.model);
    expect(retry.tier).toBe("balanced");
    expect(retry.model).toBe("claude-sonnet-4-6");
    expect(retry.reason).toContain("escalated to balanced");

    const [performance] = tracker.performance();
    expect(performance).toMatchObject({
      model: "claude-haiku-4-5",
      turns: 1,
      failedVerifications: 1,
      successRate: 0,
      failedVerifyRate: 100,
      retryRate: 100,
    });
  });

  it("keeps a failed frontier turn on a frontier model instead of falling to a weaker one", () => {
    const anthropicCandidates = configuredCandidates.filter((candidate) => candidate.vendor === "anthropic");
    const prompt = "architect a multi-file migration and audit for race conditions across storage engines";
    const first = selectAutoModelForTurn({ prompt, candidates: anthropicCandidates, currentVendor: "anthropic", currentModel: "claude-sonnet-4-6" });
    expect(first).toMatchObject({ tier: "frontier", model: "claude-opus-4-6" });

    const tracker = createAutoModelOutcomeTracker();
    tracker.record({ selection: first, outcome: "failed-verify" });
    const escalation = tracker.takeEscalation();
    expect(escalation).toMatchObject({ minimumTier: "frontier" });
    expect(escalation!.excludeModel).toBeUndefined();
    expect(autoModelCanEscalate("frontier")).toBe(false);

    const retry = selectAutoModelForTurn({
      prompt: "now explain the plan in plain words",
      candidates: anthropicCandidates,
      currentVendor: first.vendor,
      currentModel: first.model,
      minimumTier: escalation!.minimumTier,
      ...(escalation!.excludeModel !== undefined ? { excludeModel: escalation!.excludeModel } : {}),
    });
    expect(retry.tier).toBe("frontier");
    expect(retry.model).toBe("claude-opus-4-6");
  });

  it("recognizes explicit user correction and repeated tool failures as feedback", () => {
    expect(isAutoModelUserCorrection("that's wrong")).toBe(true);
    expect(isAutoModelUserCorrection("please explain the wrong flag")).toBe(false);
    expect(classifyAutoModelOutcome({
      toolResults: [
        { name: "read", ok: false, error: "permission denied" },
        { name: "read", ok: false, error: "permission denied" },
      ],
    })).toBe("tool-error-loop");
    expect(classifyAutoModelOutcome({ verifyVerdict: "fail" })).toBe("failed-verify");
  });
});
