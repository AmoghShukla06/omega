import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryTraceSink,
  LocalSandbox,
  defineTool,
  type ModelProvider
} from "@omega/core";
import {
  createGatewayChatProvider,
  GATEWAY_DEFAULT_MAX_OUTPUT_TOKENS,
  GATEWAY_DEFAULT_REPLAY_REASONING_RECENT_TURNS,
  resolveGatewayDefaultMaxOutputTokens,
  resolveGatewayReplayReasoningRecentTurns
} from "./gateway-billed-cost.js";
import { executeClthFusionPhase2 } from "./clth-fusion-runner.js";
import {
  CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES,
  chatHeadlessVerifyGateOption
} from "./headless-verify-gate.js";
import {
  chatHeadlessContractVerifierOption,
  resolveChatContractVerifierSetting
} from "./headless-contract-verifier.js";
import { OFFLINE_ECHO_PROVIDER_ID } from "./omega-runtime.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CLTH CLI integration: gateway economics, compound verify gate, and headless contract verifier", () => {
  it("defaults gateway chat to immutable KV-cache prefix (replayReasoningRecentTurns=undefined) and defaultMaxOutputTokens=32768", async () => {
    expect(resolveGatewayReplayReasoningRecentTurns({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(resolveGatewayReplayReasoningRecentTurns({ OMEGA_REPLAY_REASONING_RECENT_TURNS: "0" } as NodeJS.ProcessEnv)).toBe(0);
    expect(resolveGatewayReplayReasoningRecentTurns({ OMEGA_REPLAY_REASONING_RECENT_TURNS: "2" } as NodeJS.ProcessEnv)).toBe(2);
    expect(resolveGatewayReplayReasoningRecentTurns({ OMEGA_REPLAY_REASONING_RECENT_TURNS: "all" } as NodeJS.ProcessEnv)).toBeUndefined();

    expect(resolveGatewayDefaultMaxOutputTokens({} as NodeJS.ProcessEnv)).toBe(GATEWAY_DEFAULT_MAX_OUTPUT_TOKENS);
    expect(resolveGatewayDefaultMaxOutputTokens({ OMEGA_MAX_OUTPUT_TOKENS: "16384" } as NodeJS.ProcessEnv)).toBe(16_384);
    expect(resolveGatewayDefaultMaxOutputTokens({ OMEGA_MAX_OUTPUT_TOKENS: "off" } as NodeJS.ProcessEnv)).toBeUndefined();

    let capturedBody: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", (async (_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({
        id: "gw-1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
      }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch);

    const provider = createGatewayChatProvider({
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
      OMEGA_MODEL: "deepseek/deepseek-v4.1-flash-1017"
    } as NodeJS.ProcessEnv);

    await provider.generate({
      agent: { id: "a", name: "A", instructions: "Solve.", model: provider.id },
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{
            id: "tc-1",
            name: "shell",
            arguments: { command: "ls" },
            providerMetadata: { chatCompletions: { reasoningContent: "immutable prefix thought 1" } }
          }]
        },
        { role: "tool", toolCallId: "tc-1", name: "shell", content: "ok1" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{
            id: "tc-2",
            name: "shell",
            arguments: { command: "pwd" },
            providerMetadata: { chatCompletions: { reasoningContent: "immutable prefix thought 2" } }
          }]
        },
        { role: "tool", toolCallId: "tc-2", name: "shell", content: "ok2" }
      ],
      tools: [],
      modalities: ["text"]
    });

    expect(capturedBody?.max_tokens).toBe(32_768);
    const msgs = capturedBody?.messages as Array<Record<string, unknown>>;
    const assistants = msgs.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(2);
    // Immutable KV-cache prefix keeps prior assistant reasoning intact without mid-history mutation.
    expect(assistants[0]?.reasoning_content).toBe("immutable prefix thought 1");
    expect(assistants[1]?.reasoning_content).toBe("immutable prefix thought 2");
  });

  it("headless verify gate accepts safe compound test chains and filter pipes while staying fail-closed on grader paths", () => {
    expect(CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES).toBe(1);
    const dir = mkdtempSync(path.join(tmpdir(), "omega-vg-compound-"));
    try {
      writeFileSync(path.join(dir, "pytest.ini"), "[pytest]\n");
      writeFileSync(path.join(dir, "test_app.py"), "def test_ok(): assert True\n");
      const opt = chatHeadlessVerifyGateOption({ oneShot: true, setting: "on", workspaceRoot: dir });
      const gate = opt.verifyGate!;
      gate.onMutation?.({ id: "m1", name: "file_write", arguments: { path: "app.py" } });

      // Compound `&&` and trailing `| tail` verification commands are recognized cleanly.
      const compoundCall = { id: "c1", name: "shell", arguments: { command: "pytest -q | tail -n 20 && echo done" } };
      expect(gate.invokesEntryPoint(compoundCall)).toBe(true);
      expect(gate.testsRan?.(compoundCall, {
        id: "c1",
        name: "shell",
        ok: true,
        content: { exitCode: 0, stdout: "3 passed in 0.12s\ndone\n", stderr: "" }
      })).toBe(true);

      // Any mention of `/tests` grader path remains strictly rejected.
      const graderCall = { id: "c2", name: "shell", arguments: { command: "pytest -q /tests/test_outputs.py && echo done" } };
      expect(gate.invokesEntryPoint(graderCall)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults headless contract verifier off with opt-in --contract-verifier on, verifyGate off suppression, and echo guards", () => {
    const realProvider: ModelProvider = { id: "gateway", supports: ["text"], async generate() { return { content: "ok" }; } };
    const echoProvider: ModelProvider = { id: OFFLINE_ECHO_PROVIDER_ID, supports: ["text"], async generate() { return { content: "ok" }; } };

    expect(resolveChatContractVerifierSetting([], {} as NodeJS.ProcessEnv)).toBe("off");
    expect(resolveChatContractVerifierSetting(["--contract-verifier", "off"], {} as NodeJS.ProcessEnv)).toBe("off");
    expect(resolveChatContractVerifierSetting([], { OMEGA_CONTRACT_VERIFIER: "off" } as NodeJS.ProcessEnv)).toBe("off");
    expect(resolveChatContractVerifierSetting(["--contract-verifier", "on"], {} as NodeJS.ProcessEnv)).toBe("on");
    expect(resolveChatContractVerifierSetting(["--contract-verifier=on"], {} as NodeJS.ProcessEnv)).toBe("on");
    expect(resolveChatContractVerifierSetting([], { OMEGA_CONTRACT_VERIFIER: "on" } as NodeJS.ProcessEnv)).toBe("on");
    expect(resolveChatContractVerifierSetting(["--contract-verifier=off"], { OMEGA_CONTRACT_VERIFIER: "on" } as NodeJS.ProcessEnv)).toBe("off");

    expect(chatHeadlessContractVerifierOption({
      oneShot: true,
      setting: "off",
      provider: realProvider,
      workspaceRoot: "/tmp"
    }).contractVerifier).toBeUndefined();

    expect(chatHeadlessContractVerifierOption({
      oneShot: true,
      setting: "on",
      verifyGateSetting: "off",
      provider: realProvider,
      workspaceRoot: "/tmp"
    }).contractVerifier).toBeUndefined();

    expect(chatHeadlessContractVerifierOption({
      oneShot: true,
      setting: "on",
      provider: realProvider,
      workspaceRoot: "/tmp"
    }).contractVerifier).toEqual(expect.objectContaining({ allowShellProbes: true, maxTurns: 6, maxRepairCycles: 1, timeoutMs: 90_000 }));

    expect(chatHeadlessContractVerifierOption({
      oneShot: false,
      setting: "on",
      provider: realProvider,
      workspaceRoot: "/tmp"
    }).contractVerifier).toBeUndefined();

    expect(chatHeadlessContractVerifierOption({
      oneShot: true,
      setting: "on",
      provider: echoProvider,
      workspaceRoot: "/tmp"
    }).contractVerifier).toBeUndefined();
  });

  it("lean headless surface strips heuristic workflow status/route controls and never auto-loads organism tools", async () => {
    const { resolveChatToolSurface } = await import("./tool-surface.js");
    const { shapeChatToolSurfaceRequest } = await import("./deferred-tools-provider.js");
    const { chatWorkflowStatusInspectionControlMessage } = await import("./workflow-status-inspection-control.js");
    const tools = [
      { name: "shell", description: "shell", inputSchema: { type: "object" as const } },
      { name: "file_read", description: "read", inputSchema: { type: "object" as const } },
      { name: "workflow_status", description: "wf", inputSchema: { type: "object" as const } },
      { name: "inspect_background_tasks", description: "bg", inputSchema: { type: "object" as const } },
      { name: "run_task_tree", description: "tt", inputSchema: { type: "object" as const } },
    ];
    const surface = resolveChatToolSurface({ env: {}, tools, oneShot: true });
    expect(surface.mode).toBe("lean");
    const statusCtrl = chatWorkflowStatusInspectionControlMessage("Check the current running status of the build task");
    expect(statusCtrl).toBeDefined();
    const shaped = shapeChatToolSurfaceRequest({
      agent: { id: "omega-chat", name: "Omega Chat", instructions: "Lean.", model: "m", tools: tools.map((t) => t.name) },
      messages: [
        { role: "system", content: "Lean." },
        statusCtrl!,
        { role: "user", content: "Write a compressor and verify its current running status in the background." },
      ],
      tools,
      modalities: ["text"],
    }, surface);
    expect(shaped.tools.map((t) => t.name)).toEqual(["shell", "file_read"]);
    expect(shaped.messages.some((m) => m.role === "developer")).toBe(false);
  });

  it("routes gpt-6* gateway models to /v1/responses in auto/responses mode and /chat/completions in chat mode", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", (async (url: unknown) => {
      const u = String(url);
      urls.push(u);
      if (u.endsWith("/responses")) {
        return new Response(JSON.stringify({
          id: "resp_gw_1",
          object: "response",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "responses ok" }] }],
          usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 80 }, output_tokens: 5, total_tokens: 105 }
        }), { headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        id: "cmpl_gw_1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "chat ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }
      }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch);

    const autoAstra = createGatewayChatProvider({
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
      OMEGA_MODEL: "gpt-6.2-astra",
      OMEGA_MODEL_RETRY: "off"
    } as NodeJS.ProcessEnv);
    const r1 = await autoAstra.generate({
      agent: { id: "a", name: "A", instructions: "Solve.", model: autoAstra.id },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(r1.content).toBe("responses ok");
    expect(r1.usage?.cacheReadInputTokens).toBe(80);
    expect(urls[0]).toBe("http://127.0.0.1:1/v1/responses");

    const forcedChat = createGatewayChatProvider({
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
      OMEGA_MODEL: "gpt-6.2-astra",
      OMEGA_OPENAI_API_MODE: "chat",
      OMEGA_MODEL_RETRY: "off"
    } as NodeJS.ProcessEnv);
    const r2 = await forcedChat.generate({
      agent: { id: "a", name: "A", instructions: "Solve.", model: forcedChat.id },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(r2.content).toBe("chat ok");
    expect(urls[1]).toBe("http://127.0.0.1:1/v1/chat/completions");
  });

  it("executes CLTH v3.5 Phase 2 cross-family skeptic audit via executeClthFusionPhase2 with structured telemetry", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-cli-fusion-"));
    try {
      writeFileSync(path.join(dir, "solution.txt"), "draft\n");
      const patchTool = defineTool({
        name: "patch_solution",
        description: "Patch solution.txt",
        inputSchema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] },
        async execute(input) {
          writeFileSync(path.join(dir, "solution.txt"), String(input.content));
          return { ok: true };
        }
      });

      let step = 0;
      const trace = new InMemoryTraceSink();
      const result = await executeClthFusionPhase2({
        oneShot: true,
        env: {
          OMEGA_FUSION_MODEL: "claude-fable-5-2",
          OMEGA_FUSION_MODE: "skeptic",
          OMEGA_FUSION_MAX_TURNS: "8"
        } as NodeJS.ProcessEnv,
        sessionId: "sess-cli-fusion-1",
        workspaceRoot: dir,
        originalTask: "Write 'verified' to solution.txt.",
        primaryProviderId: "gateway",
        agentSpec: {
          id: "omega-chat",
          name: "Omega Chat",
          instructions: "Solve.",
          model: "gateway",
          tools: ["patch_solution"]
        },
        tools: [patchTool],
        sandboxFactory: () => new LocalSandbox({ mode: "local", root: dir }),
        trace,
        fullAccess: true,
        phase1Content: "Wrote draft to solution.txt.",
        phase1ElapsedMs: 5_000,
        createProvider: () => ({
          id: "clth-fusion:claude-fable-5-2",
          supports: ["text"],
          async generate() {
            step += 1;
            if (step === 1) {
              return {
                content: "Draft fails requirement; updating solution.txt.",
                toolCalls: [{ id: "tc-f1", name: "patch_solution", arguments: { content: "verified\n" } }],
                usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 }
              };
            }
            return {
              content: "Verified solution.txt now contains 'verified'.",
              usage: { inputTokens: 250, outputTokens: 20, totalTokens: 270 }
            };
          }
        })
      });

      expect(result).toBeDefined();
      expect(result?.telemetry.fusionTriggered).toBe(true);
      expect(result?.telemetry.fusionReason).toBe("mode_skeptic_audit");
      expect(result?.telemetry.fusionModel).toBe("claude-fable-5-2");
      expect(result?.telemetry.fusionTurns).toBeGreaterThanOrEqual(2);
      expect(result?.telemetry.fusionModifiedFiles).toEqual(["solution.txt"]);
      expect(result?.telemetry.fusionSucceeded).toBe(true);
      expect(readFileSync(path.join(dir, "solution.txt"), "utf8")).toBe("verified\n");
      expect(trace.events.some((ev) => ev.kind === "clth.fusion.completed")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("executeClthFusionPhase2 recovers from recoverable Phase-1 errors, stays fail-safe on provider setup errors, and emits trace telemetry when skipped", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-cli-fusion-failsafe-"));
    try {
      // 1. Recoverable Phase-1 error triggers Phase 2 with reason=primary_error and succeeds cleanly.
      const recoveryTrace = new InMemoryTraceSink();
      const recovered = await executeClthFusionPhase2({
        oneShot: true,
        env: {
          OMEGA_FUSION_MODEL: "claude-fable-5-2",
          OMEGA_FUSION_MODE: "skeptic",
          OMEGA_FUSION_MAX_TURNS: "4"
        } as NodeJS.ProcessEnv,
        sessionId: "sess-cli-fusion-recover",
        workspaceRoot: dir,
        originalTask: "Fix the bug.",
        primaryProviderId: "gateway",
        agentSpec: { id: "omega-chat", name: "Omega Chat", instructions: "Solve.", model: "gateway" },
        tools: [],
        sandboxFactory: () => new LocalSandbox({ mode: "local", root: dir }),
        trace: recoveryTrace,
        fullAccess: true,
        phase1Content: "",
        phase1Error: new Error("transient phase1 failure"),
        phase1ElapsedMs: 2_000,
        createProvider: () => ({
          id: "clth-fusion:claude-fable-5-2",
          supports: ["text"],
          async generate() {
            return { content: "Recovered cleanly in Phase 2.", usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 } };
          }
        })
      });
      expect(recovered?.telemetry.fusionTriggered).toBe(true);
      expect(recovered?.telemetry.fusionReason).toBe("primary_error");
      expect(recovered?.telemetry.fusionSucceeded).toBe(true);
      expect(recovered?.content).toBe("Recovered cleanly in Phase 2.");
      expect(recoveryTrace.events.some((ev) => ev.kind === "clth.fusion.completed")).toBe(true);

      // 2. Fail-safe when Phase-2 provider factory throws: never crashes caller, still emits clth.fusion.completed.
      const failTrace = new InMemoryTraceSink();
      const failedSetup = await executeClthFusionPhase2({
        oneShot: true,
        env: { OMEGA_FUSION_MODEL: "claude-fable-5-2", OMEGA_FUSION_MODE: "skeptic" } as NodeJS.ProcessEnv,
        sessionId: "sess-cli-fusion-setup-err",
        workspaceRoot: dir,
        originalTask: "Fix the bug.",
        primaryProviderId: "gateway",
        agentSpec: { id: "omega-chat", name: "Omega Chat", instructions: "Solve.", model: "gateway" },
        tools: [],
        sandboxFactory: () => new LocalSandbox({ mode: "local", root: dir }),
        trace: failTrace,
        fullAccess: true,
        phase1Content: "Phase 1 done.",
        phase1ElapsedMs: 1_000,
        createProvider: () => {
          throw new Error("fusion provider construction failed");
        }
      });
      expect(failedSetup?.telemetry.fusionTriggered).toBe(true);
      expect(failedSetup?.telemetry.fusionSucceeded).toBe(false);
      expect(failedSetup?.telemetry.fusionError).toContain("fusion provider construction failed");
      expect(failTrace.events.some((ev) => ev.kind === "clth.fusion.completed")).toBe(true);

      // 3. Budget-exhausted skip still records deterministic clth.fusion.completed telemetry with fusionTriggered=false.
      const skipTrace = new InMemoryTraceSink();
      const skipped = await executeClthFusionPhase2({
        oneShot: true,
        env: {
          OMEGA_FUSION_MODEL: "claude-fable-5-2",
          OMEGA_FUSION_MODE: "skeptic",
          OMEGA_WALL_BUDGET_MS: "60000"
        } as NodeJS.ProcessEnv,
        sessionId: "sess-cli-fusion-skip",
        workspaceRoot: dir,
        originalTask: "Fix the bug.",
        primaryProviderId: "gateway",
        agentSpec: { id: "omega-chat", name: "Omega Chat", instructions: "Solve.", model: "gateway" },
        tools: [],
        sandboxFactory: () => new LocalSandbox({ mode: "local", root: dir }),
        trace: skipTrace,
        fullAccess: true,
        phase1Content: "Phase 1 done.",
        phase1ElapsedMs: 55_000
      });
      expect(skipped?.telemetry.fusionTriggered).toBe(false);
      expect(skipped?.telemetry.fusionReason).toBe("budget_exhausted");
      expect(skipTrace.events.some((ev) => ev.kind === "clth.fusion.completed" && ev.data.fusionTriggered === false)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
