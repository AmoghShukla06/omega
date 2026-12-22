import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  createSandbox,
  type ModelProvider,
  type ModelRequest
} from "@omega/core";
import { chatHeadlessVerifyGateOption } from "./headless-verify-gate.js";
import { CHAT_ALPHA_PARITY_COST_OPTIONS, createChatOmegaRuntime } from "./omega-runtime.js";
import { createChatReasoningEffortProvider } from "./reasoning-effort-provider.js";
import { resolveChatToolSurface } from "./tool-surface.js";
import { createWorkflowOrganismEntryProvider } from "./workflow-organism-entry-provider.js";

describe("SOTA Chat Parity Fixes", () => {
  it("createWorkflowOrganismEntryProvider forwards limits, keepsTurnHints, capabilities, and spend metadata without marking single routes unresolved", () => {
    const limits = { inputTokens: { value: 128_000, source: "catalog" as const }, outputTokens: { value: 8_192, source: "catalog" as const } };
    const capabilities = { reasoningEffort: { value: "yes" as const, source: "catalog" as const } } as unknown as NonNullable<ModelProvider["capabilities"]>;
    const inner: ModelProvider = {
      id: "provider-a",
      supports: ["text"],
      limits,
      capabilities,
      keepsTurnHints: true,
      billingSource: "caller",
      cacheWriteTtl: "5m",
      honorsMaxOutputTokens: true,
      billing: "paid",
      async generate() { return { content: "ok" }; }
    };

    const wrapped = createWorkflowOrganismEntryProvider(inner);
    expect(wrapped.limits).toBe(limits);
    expect(wrapped.capabilities).toBe(capabilities);
    expect(wrapped.keepsTurnHints).toBe(true);
    expect(wrapped.billingSource).toBe("caller");
    expect(wrapped.cacheWriteTtl).toBe("5m");
    expect(wrapped.honorsMaxOutputTokens).toBe(true);
    expect(wrapped.billing).toBe("paid");
    expect(Object.hasOwn(wrapped, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP)).toBe(false);
  });

  it("createChatReasoningEffortProvider forwards keepsTurnHints and billing metadata while preserving CTX-2 limits & strict effort rules", () => {
    const limits = { inputTokens: { value: 64_000, source: "catalog" as const } };
    const capabilities = { reasoningEffort: { value: "yes" as const, source: "catalog" as const } } as unknown as NonNullable<ModelProvider["capabilities"]>;
    const spendToken = { ledgerId: "l1" } as unknown as NonNullable<ModelProvider[typeof OMEGA_MODEL_PROVIDER_SPEND_BINDING]>;
    const inner: ModelProvider = {
      id: "claude-sonnet-4-6",
      supports: ["text"],
      limits,
      capabilities,
      keepsTurnHints: true,
      billingSource: "caller",
      cacheWriteTtl: "1h",
      honorsMaxOutputTokens: true,
      billing: "paid",
      [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: spendToken,
      async generate() { return { content: "ok" }; }
    };

    const standard = createChatReasoningEffortProvider(inner, {
      getEffort: () => "high",
      getModel: () => "claude-sonnet-4-6"
    });
    expect(Object.hasOwn(standard, "limits")).toBe(false);
    expect(standard.keepsTurnHints).toBe(true);
    expect(standard.capabilities).toBe(capabilities);
    expect(standard.billingSource).toBe("caller");
    expect(standard.cacheWriteTtl).toBe("1h");
    expect(standard.honorsMaxOutputTokens).toBe(true);
    expect(standard[OMEGA_MODEL_PROVIDER_SPEND_BINDING]).toBe(spendToken);

    const strict = createChatReasoningEffortProvider(inner, {
      getEffort: () => "xhigh",
      getModel: () => "claude-sonnet-4-6",
      overrideExplicitRequestEffort: true,
      forwardLimits: true
    });
    expect(strict.limits).toBe(limits);
    expect(strict.keepsTurnHints).toBe(true);
    expect(Object.hasOwn(strict, "capabilities")).toBe(false);
  });

  it("resolveChatToolSurface deduplicates terminal_exec when shell is present on the core surface", () => {
    const both = resolveChatToolSurface({
      env: {},
      tools: [{ name: "file_read" }, { name: "shell" }, { name: "terminal_exec" }, { name: "tool_search" }]
    });
    expect(both.mode).toBe("core");
    expect(both.deferred.has("shell")).toBe(false);
    expect(both.deferred.has("terminal_exec")).toBe(true);

    const terminalOnly = resolveChatToolSurface({
      env: {},
      tools: [{ name: "file_read" }, { name: "terminal_exec" }]
    });
    expect(terminalOnly.deferred.has("terminal_exec")).toBe(false);
  });

  it("headless createChatOmegaRuntime skips dead unread metacognition calls while exposing alpha cost defaults", async () => {
    const seenAgentIds: string[] = [];
    const provider: ModelProvider = {
      id: "stub-chat",
      supports: ["text"],
      async generate(request: ModelRequest) {
        seenAgentIds.push(request.agent.id);
        return { content: "done" };
      }
    };
    const runtime = createChatOmegaRuntime({
      args: [],
      cfgArgs: [],
      provider,
      model: "stub-chat",
      tools: [],
      memory: new InMemoryMemoryStore(),
      approveTool: async () => ({ approved: true }),
      sandboxFactory: () => createSandbox({ mode: "none" }),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: false,
      io: { env: {} }
    });

    expect(CHAT_ALPHA_PARITY_COST_OPTIONS.compactTurnHints).toBe(true);
    expect(CHAT_ALPHA_PARITY_COST_OPTIONS.cacheSafeOverflowTrim).toBe(true);
    expect(CHAT_ALPHA_PARITY_COST_OPTIONS.contextOverflowRefillFraction).toBe(0.5);

    const cm = runtime.app.runtime.contextManager;
    expect(cm).toBeDefined();
    await cm!.reviewTurn({
      turn: 3,
      lastAction: "shell",
      lastOutcome: "shell: failed",
      anchor: { systemPrompt: "sys", goal: "fix", constraints: [] },
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "fix" },
        { role: "assistant", content: "A".repeat(40_000) }
      ],
      estTokens: 20_000,
      rotSignals: [],
      repeatCount: 2,
      turnsSinceCoreProgress: 2,
      sandboxId: "sbx"
    });
    expect(seenAgentIds).toEqual([]);
  });

  it("chatHeadlessVerifyGateOption enables strict fallback command filtering", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-chat-vg-"));
    try {
      const opt = chatHeadlessVerifyGateOption({ oneShot: true, setting: "on", workspaceRoot: dir });
      expect(opt.verifyGate).toBeDefined();
      expect(opt.verifyGate?.acceptsFallbackCall?.({ id: "1", name: "shell", arguments: { command: "ls" } })).toBe(false);
      expect(opt.verifyGate?.acceptsFallbackCall?.({ id: "2", name: "shell", arguments: { command: "python3 check.py" } })).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("headless chat configures toolSkill cautionsOnly so healthy turns do not churn reliable hints", () => {
    const fakeProvider: ModelProvider = {
      id: "deepseek/deepseek-v4.1-flash-1017",
      supports: ["text"],
      generate: async () => ({ content: "ok" })
    };
    const runtime = createChatOmegaRuntime({
      args: [],
      cfgArgs: [],
      provider: fakeProvider,
      model: "deepseek/deepseek-v4.1-flash-1017",
      tools: [],
      memory: new InMemoryMemoryStore(),
      approveTool: async () => ({ approved: true }),
      sandboxFactory: () => createSandbox({ mode: "none" }),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: false,
      io: { env: {} }
    });
    const ts = runtime.app.runtime.toolSkill;
    expect(ts).toBeDefined();
    for (let i = 1; i <= 6; i += 1) {
      ts!.observeToolOutcome({ toolName: "shell", ok: true, argsKey: "k", turn: i });
    }
    expect(ts!.recall({ candidateTools: ["shell"], turn: 7 }).hint).toBeUndefined();
  });

  it("enables gateway image bridging for multimodal OpenRouter/DeepSeek models and honors OMEGA_TOOL_RESULT_IMAGES=off", async () => {
    const { gatewayModel } = await import("@omega/core");
    const bridged = gatewayModel({
      id: "gateway",
      model: "deepseek/deepseek-v4.1-flash-1214",
      env: { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL_API_KEY: "test" }
    });
    expect(bridged.toolResultMedia).toEqual(["image"]);

    const disabled = gatewayModel({
      id: "gateway",
      model: "deepseek/deepseek-v4.1-flash-1214",
      env: { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL_API_KEY: "test", OMEGA_TOOL_RESULT_IMAGES: "off" }
    });
    expect(disabled.toolResultMedia).toBeUndefined();
  });

  it("resolves reasoning effort for DeepSeek V4+ models and keeps shell_output and shell_kill statically visible from Turn 1", async () => {
    const { resolveChatNativeReasoningEffort, resolveChatRequestedReasoningEffort } = await import("./reasoning-effort-provider.js");
    // Untouched sessions keep the model default (no reasoning_effort sent) until an effort is explicitly chosen.
    expect(resolveChatNativeReasoningEffort({ effort: "medium", model: "deepseek/deepseek-v4.1-flash-1214", providerId: "gateway" })).toBeUndefined();
    expect(resolveChatNativeReasoningEffort({ effort: "medium", model: "qwen/qwen3-235b-a22b", providerId: "openrouter" })).toBeUndefined();
    expect(resolveChatRequestedReasoningEffort({ effort: "high", model: "deepseek/deepseek-v4.1-flash-1214", providerId: "gateway" })).toBe("high");
    expect(resolveChatRequestedReasoningEffort({ effort: "medium", model: "deepseek/deepseek-v4.1-flash-1214", providerId: "gateway" })).toBe("medium");
    expect(resolveChatRequestedReasoningEffort({ effort: "xhigh", model: "deepseek/deepseek-v4.1-flash-1214", providerId: "gateway" })).toBe("high");

    const tools = [
      { name: "shell", description: "shell", inputSchema: { type: "object" as const } },
      { name: "shell_output", description: "out", inputSchema: { type: "object" as const } },
      { name: "shell_kill", description: "kill", inputSchema: { type: "object" as const } }
    ];
    const surface = resolveChatToolSurface({ env: {}, tools, oneShot: true });
    expect(surface.deferred.has("shell_output")).toBe(false);
    expect(surface.deferred.has("shell_kill")).toBe(false);
  });

  it("keeps requested high effort constant across all turns without silent downgrade while preserving explicit step-down", async () => {
    const recorded: Array<string | undefined> = [];
    const inner: ModelProvider = {
      id: "deepseek/deepseek-v4.1-flash-1214",
      supports: ["text"],
      async generate(req) {
        recorded.push(req.reasoningEffort);
        return { content: "ok" };
      }
    };
    const unsetWrapped = createChatReasoningEffortProvider(inner, {
      getEffort: () => "medium",
      getModel: () => "deepseek/deepseek-v4.1-flash-1214",
      getProviderId: () => "gateway"
    });
    await unsetWrapped.generate({
      agent: { id: "a", name: "a", instructions: "", model: "deepseek/deepseek-v4.1-flash-1214" },
      messages: [{ role: "user", content: "solve" }],
      tools: [],
      modalities: ["text"]
    });
    expect(recorded.pop()).toBeUndefined();

    const wrapped = createChatReasoningEffortProvider(inner, {
      getEffort: () => "high",
      getEffortChosen: () => true,
      getModel: () => "deepseek/deepseek-v4.1-flash-1214",
      getProviderId: () => "gateway"
    });
    const baseAgent = { id: "a", name: "a", instructions: "", model: "deepseek/deepseek-v4.1-flash-1214" };
    const verifierAgent = { id: "omega-contract-verifier", name: "OmegaContractVerifier", instructions: "", model: "deepseek/deepseek-v4.1-flash-1214" };
    await wrapped.generate({
      agent: baseAgent,
      messages: [{ role: "user", content: "solve" }],
      tools: [],
      modalities: ["text"]
    });
    for (const cont of ["pre_finish_verify", "pid_final_verify", "verify_before_finish", "contract_verify"]) {
      await wrapped.generate({
        agent: baseAgent,
        messages: [
          { role: "user", content: "solve" },
          { role: "user", content: "verify", metadata: { runtimeContinuation: cont } }
        ],
        tools: [],
        modalities: ["text"]
      });
    }
    await wrapped.generate({
      agent: verifierAgent,
      messages: [{ role: "user", content: "audit" }],
      tools: [],
      modalities: ["text"]
    });
    await wrapped.generate({
      agent: verifierAgent,
      messages: [
        { role: "user", content: "audit" },
        { role: "assistant", content: "", toolCalls: [{ id: "p1", name: "verify_shell", arguments: {} }] },
        { role: "tool", name: "verify_shell", toolCallId: "p1", content: "ok" }
      ],
      tools: [],
      modalities: ["text"]
    });
    await wrapped.generate({
      agent: baseAgent,
      messages: [{ role: "user", content: "solve" }],
      tools: [],
      modalities: ["text"],
      reasoningEffort: "low"
    });
    expect(recorded).toEqual(["high", "high", "high", "high", "high", "high", "high", "low"]);
  });

});
