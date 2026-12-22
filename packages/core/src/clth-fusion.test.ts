import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CLTH_FUSION_DEFAULTS,
  InMemoryTraceSink,
  OmegaRuntime,
  OpenAIResponsesAdaptiveProvider,
  PidBudgetController,
  ProviderRegistry,
  ToolRegistry,
  buildClthFusionSkepticPrompt,
  createClthFusionProvider,
  defineTool,
  diffWorkspaceFingerprints,
  evaluateClthFusionTrigger,
  resolveClthFusionConfigFromEnv,
  snapshotWorkspaceFingerprints,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type PidBudgetTelemetrySnapshot
} from "./index.js";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makePidSnap(overrides: Partial<PidBudgetTelemetrySnapshot> = {}): PidBudgetTelemetrySnapshot {
  return {
    turnsObserved: 4,
    productiveTurns: 3,
    errorTurns: 0,
    totalOutputTokens: 2000,
    totalReasoningTokens: 1000,
    emaReasoningTokens: 250,
    unproductiveReasoningIntegral: 0,
    consecutiveStallTurns: 0,
    repeatedSignatureHits: 0,
    verifiedCheckpoints: 1,
    stallRecoveriesSent: 0,
    checkpointAdvisoriesSent: 0,
    finalVerificationChecksSent: 0,
    mutatedSinceLastVerification: false,
    ...overrides
  };
}

describe("CLTH v3.5 Upgrade B: Cross-Family Skeptic Verification & Fusion Escalation", () => {
  it("resolves env config cleanly and disables fusion with zero overhead when OMEGA_FUSION_MODEL is unset", () => {
    expect(resolveClthFusionConfigFromEnv({})).toBeUndefined();
    expect(resolveClthFusionConfigFromEnv({ OMEGA_FUSION_MODEL: "   " })).toBeUndefined();

    const cfg = resolveClthFusionConfigFromEnv({
      OMEGA_FUSION_MODEL: "claude-fable-5-2",
      OMEGA_FUSION_EFFORT: "high",
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9999/v1",
      OMEGA_MODEL_API_KEY: "test-key"
    });
    expect(cfg).toBeDefined();
    expect(cfg?.model).toBe("claude-fable-5-2");
    expect(cfg?.effort).toBe("high");
    expect(cfg?.baseUrl).toBe("http://127.0.0.1:9999/v1");
    expect(cfg?.mode).toBe(CLTH_FUSION_DEFAULTS.mode);
    expect(cfg?.maxTurns).toBe(CLTH_FUSION_DEFAULTS.maxTurns);
    expect(cfg?.budgetFraction).toBe(CLTH_FUSION_DEFAULTS.budgetFraction);

    const custom = resolveClthFusionConfigFromEnv({
      OMEGA_FUSION_MODEL: "claude-opus-5-5",
      OMEGA_FUSION_BASE_URL: "http://127.0.0.1:9001/v1",
      OMEGA_FUSION_MODE: "on_failure",
      OMEGA_FUSION_MAX_TURNS: "12",
      OMEGA_FUSION_BUDGET_FRACTION: "0.4",
      OMEGA_FUSION_TRIGGER_TURNS: "20",
      OMEGA_FUSION_TRIGGER_FRACTION: "0.5"
    });
    expect(custom?.mode).toBe("on_failure");
    expect(custom?.baseUrl).toBe("http://127.0.0.1:9001/v1");
    expect(custom?.maxTurns).toBe(12);
    expect(custom?.budgetFraction).toBe(0.4);
    expect(custom?.triggerTurns).toBe(20);
    expect(custom?.triggerFraction).toBe(0.5);
  });

  it("evaluates fusion triggers accurately across skeptic, on_failure, always, stall, and budget-exhausted regimes", () => {
    const skepticCfg = resolveClthFusionConfigFromEnv({
      OMEGA_FUSION_MODEL: "claude-fable-5-2",
      OMEGA_FUSION_MODE: "skeptic"
    })!;
    const onFailureCfg = resolveClthFusionConfigFromEnv({
      OMEGA_FUSION_MODEL: "claude-fable-5-2",
      OMEGA_FUSION_MODE: "on_failure",
      OMEGA_FUSION_TRIGGER_TURNS: "10",
      OMEGA_FUSION_TRIGGER_FRACTION: "0.6"
    })!;
    const alwaysCfg = resolveClthFusionConfigFromEnv({
      OMEGA_FUSION_MODEL: "claude-fable-5-2",
      OMEGA_FUSION_MODE: "always"
    })!;

    // Skeptic triggers focused cross-family audit even when Phase 1 verified cleanly
    const d1 = evaluateClthFusionTrigger(skepticCfg, {
      failed: false,
      turnsUsed: 5,
      elapsedMs: 20_000,
      wallBudgetMs: 300_000,
      pidSnapshot: makePidSnap({ verifiedCheckpoints: 1 })
    });
    expect(d1.shouldTrigger).toBe(true);
    expect(d1.reason).toBe("mode_skeptic_audit");
    expect(d1.allocatedBudgetMs).toBe(Math.floor((300_000 - 20_000) * 0.35));

    // on_failure skips Phase 2 when Phase 1 verified cleanly with no stalls
    const d2 = evaluateClthFusionTrigger(onFailureCfg, {
      failed: false,
      turnsUsed: 5,
      elapsedMs: 20_000,
      wallBudgetMs: 300_000,
      pidSnapshot: makePidSnap({ verifiedCheckpoints: 1 })
    });
    expect(d2.shouldTrigger).toBe(false);
    expect(d2.reason).toBe("primary_verified_no_escalation");

    // on_failure triggers on Phase 1 stall / anti-thrash
    const d3 = evaluateClthFusionTrigger(onFailureCfg, {
      failed: false,
      turnsUsed: 6,
      elapsedMs: 30_000,
      pidSnapshot: makePidSnap({ consecutiveStallTurns: 3, verifiedCheckpoints: 0 })
    });
    expect(d3.shouldTrigger).toBe(true);
    expect(d3.reason).toBe("primary_stalled");

    // on_failure triggers when triggerTurns exceeded without verified checkpoint
    const d4 = evaluateClthFusionTrigger(onFailureCfg, {
      failed: false,
      turnsUsed: 12,
      elapsedMs: 30_000,
      pidSnapshot: makePidSnap({ verifiedCheckpoints: 0 })
    });
    expect(d4.shouldTrigger).toBe(true);
    expect(d4.reason).toBe("trigger_turns_unverified");

    // on_failure triggers when triggerFraction exceeded without verified checkpoint
    const d5 = evaluateClthFusionTrigger(onFailureCfg, {
      failed: false,
      turnsUsed: 4,
      elapsedMs: 200_000,
      wallBudgetMs: 300_000,
      pidSnapshot: makePidSnap({ verifiedCheckpoints: 0 })
    });
    expect(d5.shouldTrigger).toBe(true);
    expect(d5.reason).toBe("trigger_budget_unverified");

    // Budget-exhausted guard prevents blowing timeout
    const d6 = evaluateClthFusionTrigger(alwaysCfg, {
      failed: true,
      turnsUsed: 20,
      elapsedMs: 295_000,
      wallBudgetMs: 300_000
    });
    expect(d6.shouldTrigger).toBe(false);
    expect(d6.reason).toBe("budget_exhausted");
  });

  it("constructs bounded clean-context skeptic prompt and routes cross-family secondary models to the right transport", () => {
    const prompt = buildClthFusionSkepticPrompt({
      originalTask: "Implement a CLI CSV parser handling quoted commas and escaped quotes.",
      phase1Summary: "A".repeat(8_000),
      triggerReason: "mode_skeptic_audit",
      maxTurns: 25
    });
    expect(prompt).toContain("INDEPENDENT ADVERSARIAL SKEPTIC");
    expect(prompt).toContain("Implement a CLI CSV parser");
    expect(prompt).toContain("...[truncated]");
    expect(prompt.length).toBeLessThan(6_000);

    const claudeCfg = resolveClthFusionConfigFromEnv({
      OMEGA_FUSION_MODEL: "claude-fable-5-2",
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9999/v1",
      OMEGA_MODEL_API_KEY: "test-key"
    })!;
    const claudeProvider = createClthFusionProvider({ config: claudeCfg, sessionId: "s-1" });
    expect(claudeProvider).toBeInstanceOf(OpenAIResponsesAdaptiveProvider);
    expect((claudeProvider as OpenAIResponsesAdaptiveProvider).activeTransport).toBe("chat");
    expect((claudeProvider as OpenAIResponsesAdaptiveProvider).stickyPromptCacheKey).toBe("omega-sess-fusion-s-1");

    const gptCfg = resolveClthFusionConfigFromEnv({
      OMEGA_FUSION_MODEL: "gpt-6.2-astra",
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9999/v1",
      OMEGA_MODEL_API_KEY: "test-key"
    })!;
    const gptProvider = createClthFusionProvider({ config: gptCfg, sessionId: "s-2" });
    expect((gptProvider as OpenAIResponsesAdaptiveProvider).activeTransport).toBe("responses");

    // Never reuse primary vendor's API key for a different fusion endpoint
    const distinctEndpointCfg = resolveClthFusionConfigFromEnv({
      OMEGA_FUSION_MODEL: "claude-fable-5-2",
      OMEGA_MODEL_BASE_URL: "https://api.openai.com/v1",
      OMEGA_MODEL_API_KEY: "primary-openai-secret",
      OMEGA_FUSION_BASE_URL: "https://fusion.internal/v1"
    })!;
    expect(distinctEndpointCfg.apiKey).toBeUndefined();

    // Missing baseUrl must throw instead of silently falling back to models.example
    const noBaseUrlCfg = resolveClthFusionConfigFromEnv({
      OMEGA_FUSION_MODEL: "claude-fable-5-2"
    })!;
    expect(() => createClthFusionProvider({ config: noBaseUrlCfg, sessionId: "s-3" })).toThrow(
      /baseUrl/i
    );
  });

  it("detects created, modified, and deleted workspace files via bounded fingerprints while ignoring .git/node_modules", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-fusion-fp-"));
    tempDirs.push(root);
    writeFileSync(path.join(root, "app.py"), "v1\n");
    writeFileSync(path.join(root, "temp.txt"), "remove me\n");
    mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "ignored");

    const before = snapshotWorkspaceFingerprints(root);
    expect(before.has("app.py")).toBe(true);
    expect(before.has("node_modules/pkg/index.js")).toBe(false);

    writeFileSync(path.join(root, "app.py"), "v2 with edge-case fix\n");
    writeFileSync(path.join(root, "helper.py"), "def ok(): return True\n");
    unlinkSync(path.join(root, "temp.txt"));

    const after = snapshotWorkspaceFingerprints(root);
    const modified = diffWorkspaceFingerprints(before, after);
    expect(modified).toEqual(["app.py", "helper.py", "temp.txt"]);
  });

  it("executes a full clean-context Phase 2 skeptic audit that detects and repairs a subtle Phase 1 defect", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-fusion-e2e-"));
    tempDirs.push(root);

    // Phase 1 writes a subtly buggy file (missing empty-input edge case).
    writeFileSync(path.join(root, "calc.py"), "def safe_avg(xs): return sum(xs) / len(xs)\n");
    const before = snapshotWorkspaceFingerprints(root);

    const writeFileTool = defineTool({
      name: "write_workspace_file",
      description: "Write a file inside workspace",
      inputSchema: {
        type: "object",
        properties: { rel: { type: "string" }, content: { type: "string" } },
        required: ["rel", "content"]
      },
      async execute(input) {
        writeFileSync(path.join(root, String(input.rel)), String(input.content));
        return { ok: true };
      }
    });

    let skepticStep = 0;
    const seenPrompts: string[] = [];
    const skepticProvider: ModelProvider = {
      id: "clth-fusion:claude-fable-5-2",
      supports: ["text"],
      async generate(req: ModelRequest): Promise<ModelResponse> {
        skepticStep += 1;
        if (skepticStep === 1) {
          seenPrompts.push(String(req.messages.find((m) => m.role === "user")?.content ?? ""));
          return {
            content: "Found ZeroDivisionError on empty list; patching calc.py.",
            toolCalls: [
              {
                id: "fix-1",
                name: "write_workspace_file",
                arguments: {
                  rel: "calc.py",
                  content: "def safe_avg(xs): return 0.0 if not xs else sum(xs) / len(xs)\n"
                }
              }
            ],
            usage: { inputTokens: 400, outputTokens: 60, totalTokens: 460 }
          };
        }
        return {
          content: "Verified edge cases including empty list; calc.py fixed and passing.",
          usage: { inputTokens: 500, outputTokens: 40, totalTokens: 540 }
        };
      }
    };

    const skepticPrompt = buildClthFusionSkepticPrompt({
      originalTask: "Implement safe_avg(xs) returning 0.0 for empty lists.",
      phase1Summary: "Implemented safe_avg in calc.py.",
      triggerReason: "mode_skeptic_audit",
      maxTurns: 10
    });

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(skepticProvider),
      tools: new ToolRegistry().register(writeFileTool),
      trace: new InMemoryTraceSink(),
      maxTurns: 10
    });
    const pid = new PidBudgetController({ headlessAutonomous: true });
    const out = await runtime.run(
      {
        id: "skeptic",
        name: "Skeptic",
        instructions: "Audit and repair defects.",
        model: skepticProvider.id,
        tools: ["write_workspace_file"]
      },
      { input: skepticPrompt },
      { pidBudgetController: pid }
    );

    const after = snapshotWorkspaceFingerprints(root);
    const modified = diffWorkspaceFingerprints(before, after);
    expect(seenPrompts[0]).toContain("Implement safe_avg(xs)");
    expect(modified).toEqual(["calc.py"]);
    expect(out.content).toContain("calc.py fixed");
    expect(skepticStep).toBeGreaterThanOrEqual(2);
    expect(pid.snapshot().turnsObserved).toBeGreaterThanOrEqual(1);
  });
});
