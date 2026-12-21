import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { TraceEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import {
  ATIF_LICENSE,
  ATIF_SCHEMA_VERSION,
  createAtifTrajectoryRecorder,
  resolveAtifPath,
  resolveLaunchReasoningEffort,
  resolvePositiveIntLaunchOption,
} from "./atif-trajectory.js";
import { estimateChatTurnCostUsd } from "./turn-cost.js";

describe("atif-trajectory", () => {
  let workspace: string;
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "omega-atif-unit-"));
    vi.stubEnv("HOME", workspace);
    vi.stubEnv("OMEGA_HOME", join(workspace, ".omega-home"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });

  it("resolves CLI flags and env variables cleanly", () => {
    expect(resolveAtifPath(["--atif-path", "/logs/agent/trajectory.json"], {})).toBe(
      "/logs/agent/trajectory.json",
    );
    expect(resolveAtifPath([], { OMEGA_ATIF_PATH: "/tmp/t.json" })).toBe("/tmp/t.json");
    expect(resolveAtifPath([], {})).toBeUndefined();

    expect(resolveLaunchReasoningEffort(["--effort", "high"], {})).toEqual({
      raw: "high",
      wire: "high",
    });
    expect(resolveLaunchReasoningEffort(["--reasoning-effort", "low"], {})).toEqual({
      raw: "low",
      wire: "low",
    });
    expect(resolveLaunchReasoningEffort([], { OMEGA_REASONING_EFFORT: "default" })).toEqual({
      raw: "default",
    });
    expect(resolveLaunchReasoningEffort([], {})).toBeUndefined();

    expect(
      resolvePositiveIntLaunchOption(["--context-window", "131072"], "--context-window", {}, [
        "OMEGA_CONTEXT_WINDOW",
      ]),
    ).toBe(131072);
    expect(
      resolvePositiveIntLaunchOption(
        [],
        "--max-output-tokens",
        { OMEGA_MAX_OUTPUT_TOKENS: "16384" },
        ["OMEGA_MAX_OUTPUT_TOKENS"],
      ),
    ).toBe(16384);
  });

  it("emits valid ATIF-v1.6 trajectory from shipped omega chat over gateway with reasoning_effort, max_tokens, tool calls, observations, per-turn usage, and USD cost", async () => {
    const outPath = join(workspace, "logs", "agent", "trajectory.json");
    const wireBodies: Record<string, unknown>[] = [];
    let callCount = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      wireBodies.push(body);
      const streamRequested = body.stream === true;

      if (callCount === 1) {
        // First LLM turn: emit reasoning + tool call to write hello.txt
        if (streamRequested) {
          const chunks = [
            {
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              model: "deepseek-ai/DeepSeek-V4.1-Flash",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    reasoning_content: "Plan: create hello.txt using write_file.",
                    content: "Creating hello.txt.",
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              model: "deepseek-ai/DeepSeek-V4.1-Flash",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_write_1",
                        type: "function",
                        function: {
                          name: "file_write",
                          arguments: JSON.stringify({
                            path: "hello.txt",
                            content: "Hello World\n",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            },
            {
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              model: "deepseek-ai/DeepSeek-V4.1-Flash",
              choices: [],
              usage: {
                prompt_tokens: 1200,
                completion_tokens: 80,
                total_tokens: 1280,
                prompt_tokens_details: { cached_tokens: 400 },
                cost: 0.00038,
              },
              agentcc_metadata: { cost: 0.00038 },
            },
          ];
          const sse =
            chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream", "x-cost-usd": "0.00038" },
          });
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion",
            model: "deepseek-ai/DeepSeek-V4.1-Flash",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  reasoning_content: "Plan: create hello.txt using write_file.",
                  content: "Creating hello.txt.",
                  tool_calls: [
                    {
                      id: "call_write_1",
                      type: "function",
                      function: {
                        name: "file_write",
                        arguments: JSON.stringify({ path: "hello.txt", content: "Hello World\n" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 80,
              total_tokens: 1280,
              prompt_tokens_details: { cached_tokens: 400 },
              cost: 0.00038,
            },
            agentcc_metadata: { cost: 0.00038 },
          }),
          { status: 200, headers: { "content-type": "application/json", "x-cost-usd": "0.00038" } },
        );
      }

      // Second LLM turn: final answer
      if (streamRequested) {
        const chunks = [
          {
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            model: "deepseek-ai/DeepSeek-V4.1-Flash",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Done: wrote Hello World to hello.txt." },
                finish_reason: "stop",
              },
            ],
          },
          {
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            model: "deepseek-ai/DeepSeek-V4.1-Flash",
            choices: [],
            usage: {
              prompt_tokens: 1500,
              completion_tokens: 40,
              total_tokens: 1540,
              prompt_tokens_details: { cached_tokens: 1100 },
              cost: 0.000415,
            },
            agentcc_metadata: { cost: 0.000415 },
          },
        ];
        const sse =
          chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-cost-usd": "0.000415" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-2",
          object: "chat.completion",
          model: "deepseek-ai/DeepSeek-V4.1-Flash",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Done: wrote Hello World to hello.txt." },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 1500,
            completion_tokens: 40,
            total_tokens: 1540,
            prompt_tokens_details: { cached_tokens: 1100 },
            cost: 0.000415,
          },
          agentcc_metadata: { cost: 0.000415 },
        }),
        { status: 200, headers: { "content-type": "application/json", "x-cost-usd": "0.000415" } },
      );
    };

    let stdout = "";
    const code = await chatCommand(
      [
        "--backend",
        "gateway",
        "--model",
        "deepseek-ai/DeepSeek-V4.1-Flash",
        "--effort",
        "high",
        "--context-window",
        "131072",
        "--max-output-tokens",
        "16384",
        "--trust-directory",
        "trusted",
        "--dangerously-allow-all-tools",
        "--no-tui",
        "--no-onboarding",
        "--no-learning",
        "--verify-gate",
        "off",
        "--atif-path",
        outPath,
        "--json",
        "--events",
        "Create hello.txt with Hello World",
      ],
      {
        workspace,
        isTty: false,
        stdin: Readable.from([]),
        stdout: {
          write: (s) => {
            stdout += s;
            return true;
          },
        },
        fetch: mockFetch,
        env: {
          ...process.env,
          HOME: workspace,
          OMEGA_HOME: join(workspace, ".omega-home"),
          OMEGA_MODEL_BASE_URL: "http://127.0.0.1:18080/v1",
          OMEGA_MODEL_API_KEY: "hlb-sandbox-dummy-key",
        },
      },
    );

    expect(code, stdout).toBe(0);
    expect(existsSync(join(workspace, "hello.txt"))).toBe(true);
    expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("Hello World\n");

    // Verify wire request honored --effort high and --max-output-tokens 16384
    expect(wireBodies.length).toBeGreaterThanOrEqual(2);
    expect(wireBodies[0]!.reasoning_effort).toBe("high");
    expect(wireBodies[0]!.max_tokens).toBe(16384);

    // Verify ATIF-v1.6 trajectory.json
    const raw = readFileSync(outPath, "utf8");
    expect(raw).not.toContain("hlb-sandbox-dummy-key");
    const traj = JSON.parse(raw);
    expect(traj.schema_version).toBe(ATIF_SCHEMA_VERSION);
    expect(traj.agent.name).toBe("omega");
    expect(traj.agent.model_name).toBe("deepseek-ai/DeepSeek-V4.1-Flash");
    expect(traj.agent.extra.license).toBe(ATIF_LICENSE);
    expect(traj.steps.length).toBeGreaterThanOrEqual(3);
    expect(traj.steps[0]).toMatchObject({
      step_id: 1,
      source: "user",
      message: "Create hello.txt with Hello World",
    });
    expect(traj.steps[1]).toMatchObject({
      step_id: 2,
      source: "agent",
      model_name: "deepseek-ai/DeepSeek-V4.1-Flash",
      reasoning_effort: "high",
      metrics: { prompt_tokens: 1200, completion_tokens: 80, cached_tokens: 400 },
    });
    expect(traj.steps[1].tool_calls?.[0]?.function_name).toBe("file_write");
    expect(traj.steps[1].observation?.results?.[0]?.source_call_id).toBe("call_write_1");
    expect(traj.final_metrics.total_prompt_tokens).toBeGreaterThanOrEqual(2700);
    expect(traj.final_metrics.total_completion_tokens).toBeGreaterThanOrEqual(120);
    expect(traj.final_metrics.total_cached_tokens).toBeGreaterThanOrEqual(1500);
    expect(traj.final_metrics.total_steps).toBe(traj.steps.length);
    expect(traj.final_metrics.total_cost_usd).toBeGreaterThan(0);
  });

  it("records both attempts across 2 runIds on auto-retry, tags abandoned steps retry_discarded, sums final_metrics, and accounts for reasoning tokens", () => {
    const outPath = join(workspace, "retry-trajectory.json");
    const recorder = createAtifTrajectoryRecorder({
      outputPath: outPath,
      sessionId: "sess-retry-1",
      agentVersion: "1.9.2",
      modelName: "openai/gpt-6.3-astra",
      reasoningEffort: "xhigh",
      priceUsage: (usage, responseModel, providerName) => {
        const target = responseModel ?? "gpt-6.3-astra";
        if (providerName === "clth-fusion") {
          const usd = estimateChatTurnCostUsd(target, usage, target);
          return usd !== undefined ? { usd } : undefined;
        }
        const usd = estimateChatTurnCostUsd(target, usage, target);
        return usd !== undefined ? { usd } : undefined;
      },
    });

    const mkEvent = (
      runId: string,
      traceId: string,
      kind: TraceEvent["kind"],
      data: TraceEvent["data"],
    ): TraceEvent => ({
      id: `${runId}-${kind}-${Math.random()}`,
      runId,
      traceId,
      kind,
      timestamp: "2026-12-21T10:00:00.000Z",
      data,
    });

    recorder.beginTurn("Fix the broken parser", "2026-12-21T10:00:00.000Z");

    // Attempt 1 (runId = run-1): empty output, abandoned
    recorder.beginAttempt(1);
    recorder.observeTrace(mkEvent("run-1", "trace-1", "run.started", {}));
    recorder.observeTrace(
      mkEvent("run-1", "trace-1", "model.responded", {
        providerName: "openai",
        responseModel: "gpt-6.3-astra",
        usage: { inputTokens: 1000, outputTokens: 0, reasoningTokens: 50, cacheReadInputTokens: 200 },
      }),
    );

    // Attempt 2 (runId = run-2): succeeds with tool call + final answer
    recorder.beginAttempt(2);
    recorder.observeTrace(mkEvent("run-2", "trace-2", "run.started", {}));
    recorder.observeTrace(
      mkEvent("run-2", "trace-2", "model.responded", {
        providerName: "openai",
        responseModel: "gpt-6.3-astra",
        usage: { inputTokens: 1200, outputTokens: 100, reasoningTokens: 300, cacheReadInputTokens: 400 },
      }),
    );
    // Self-verify injected prompt via trace event
    recorder.observeTrace(
      mkEvent("run-2", "trace-2", "model.self_verify.continued", {
        turn: 2,
        round: 1,
        maxRounds: 2,
        prompt: "Double check all edge cases before finishing.",
      }),
    );
    recorder.observeTrace(
      mkEvent("run-2", "trace-2", "model.responded", {
        providerName: "openai",
        responseModel: "gpt-6.3-astra",
        usage: { inputTokens: 1500, outputTokens: 80, reasoningTokens: 120, cacheReadInputTokens: 600 },
      }),
    );

    // Phase 2 Fusion (runId = run-3) with claude-fable-5-2 and its own reasoning_effort
    recorder.beginPhase({ model: "claude-fable-5-2", reasoningEffort: "high" });
    recorder.recordInjectedPrompt(
      "Audit the solution independently.",
      "omega-fusion-skeptic",
      "2026-12-21T10:01:00.000Z",
    );
    recorder.observeTrace(mkEvent("run-3", "trace-3", "run.started", {}));
    recorder.observeTrace(
      mkEvent("run-3", "trace-3", "model.responded", {
        providerName: "clth-fusion",
        responseModel: "claude-fable-5-2",
        usage: { inputTokens: 2000, outputTokens: 200, reasoningTokens: 100, cacheReadInputTokens: 0 },
      }),
    );

    // Unpriced model step should omit cost_usd rather than writing 0
    recorder.observeTrace(
      mkEvent("run-3", "trace-3", "model.responded", {
        providerName: "clth-fusion",
        responseModel: "unknown-local-model-xyz",
        usage: { inputTokens: 100, outputTokens: 20 },
      }),
    );

    // Orphan tool.finished must emit matching tool_calls so ATIF validation passes
    recorder.observeTrace(
      mkEvent("run-3", "trace-3", "tool.finished", {
        callId: "orphan-call-99",
        name: "file_read",
        ok: true,
      }),
    );

    recorder.endTurn();
    const traj = recorder.build();
    recorder.dispose();

    // Steps: user(1), attempt1-agent(2), attempt2-agent-tool(3), self-verify-user(4), attempt2-agent-final(5),
    //        fusion-skeptic-user(6), fusion-agent-priced(7), fusion-agent-unpriced(8), orphan-tool-agent(9)
    expect(traj.steps).toHaveLength(9);

    // Attempt 1 step is retained AND tagged retry_discarded + attempt: 1
    expect(traj.steps[1]!.source).toBe("agent");
    expect(traj.steps[1]!.extra).toMatchObject({ retry_discarded: true, attempt: 1 });
    expect(traj.steps[1]!.metrics?.completion_tokens).toBe(50); // 0 + 50 reasoning

    // Attempt 2 steps are recorded and NOT tagged retry_discarded
    expect(traj.steps[2]!.source).toBe("agent");
    expect(traj.steps[2]!.extra).toBeUndefined();
    expect(traj.steps[2]!.metrics?.completion_tokens).toBe(400); // 100 + 300 reasoning
    expect(traj.steps[2]!.reasoning_effort).toBe("xhigh");

    // Injected self-verify user step appears before final agent step
    expect(traj.steps[3]).toMatchObject({
      source: "user",
      message: "Double check all edge cases before finishing.",
      extra: { injected_by: "omega-self-verify" },
    });

    // Injected fusion skeptic user step appears before fusion agent step
    expect(traj.steps[5]).toMatchObject({
      source: "user",
      message: "Audit the solution independently.",
      extra: { injected_by: "omega-fusion-skeptic" },
    });

    // Fusion agent step uses fusion reasoning_effort and non-zero claude-fable-5-2 price
    expect(traj.steps[6]!.model_name).toBe("claude-fable-5-2");
    expect(traj.steps[6]!.reasoning_effort).toBe("high");
    expect(traj.steps[6]!.metrics?.completion_tokens).toBe(300); // 200 + 100 reasoning
    expect(traj.steps[6]!.metrics?.cost_usd).toBeGreaterThan(0);

    // Unpriced step omits cost_usd (not 0!)
    expect(traj.steps[7]!.metrics).toBeDefined();
    expect("cost_usd" in (traj.steps[7]!.metrics ?? {})).toBe(false);

    // Orphan tool.finished has matching tool_calls entry
    expect(traj.steps[8]!.tool_calls?.[0]?.tool_call_id).toBe("orphan-call-99");
    expect(traj.steps[8]!.observation?.results?.[0]?.source_call_id).toBe("orphan-call-99");

    // final_metrics sums BOTH attempts + fusion
    expect(traj.final_metrics.total_prompt_tokens).toBe(1000 + 1200 + 1500 + 2000 + 100);
    expect(traj.final_metrics.total_completion_tokens).toBe(50 + 400 + 200 + 300 + 20);
    expect(traj.final_metrics.total_cached_tokens).toBe(200 + 400 + 600);
    expect(traj.final_metrics.extra).toEqual({ total_reasoning_tokens: 50 + 300 + 120 + 100 });
    expect(traj.final_metrics.total_cost_usd).toBeGreaterThan(0);

    // extra.phases records all 3 runs with their run_id, trace_id, and model
    expect(traj.extra?.phases).toEqual([
      { run_id: "run-1", trace_id: "trace-1", model: "gpt-6.3-astra" },
      { run_id: "run-2", trace_id: "trace-2", model: "gpt-6.3-astra" },
      { run_id: "run-3", trace_id: "trace-3", model: "unknown-local-model-xyz" },
    ]);
  });

  it("discovers synced SKILL.md files in $OMEGA_HOME/skills and exposes load_skill when --no-learned-skills is omitted", async () => {
    const omegaHome = join(workspace, ".omega-home");
    const skillDir = join(omegaHome, "skills", "demo-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: A demo task skill\n---\nAlways run pytest -q.\n",
      "utf8",
    );

    const outPath = join(workspace, "skills-trajectory.json");
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.stream === true) {
        const chunks = [
          {
            id: "chatcmpl-skill",
            object: "chat.completion.chunk",
            model: "deepseek-ai/DeepSeek-V4.1-Flash",
            choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          },
          {
            id: "chatcmpl-skill",
            object: "chat.completion.chunk",
            model: "deepseek-ai/DeepSeek-V4.1-Flash",
            choices: [],
            usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
          },
        ];
        const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-skill",
          object: "chat.completion",
          model: "deepseek-ai/DeepSeek-V4.1-Flash",
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const code = await chatCommand(
      [
        "--backend",
        "gateway",
        "--model",
        "deepseek-ai/DeepSeek-V4.1-Flash",
        "--api-mode",
        "chat",
        "--trust-directory",
        "trusted",
        "--dangerously-allow-all-tools",
        "--no-tui",
        "--no-onboarding",
        "--no-learning",
        "--verify-gate",
        "off",
        "--atif-path",
        outPath,
        "--json",
        "Say OK",
      ],
      {
        workspace,
        isTty: false,
        stdin: Readable.from([]),
        stdout: { write: () => true },
        fetch: mockFetch,
        env: {
          ...process.env,
          HOME: workspace,
          OMEGA_HOME: omegaHome,
          OMEGA_MODEL_BASE_URL: "http://127.0.0.1:18080/v1",
          OMEGA_MODEL_API_KEY: "dummy-key",
        },
      },
    );
    expect(code).toBe(0);
    const traj = JSON.parse(readFileSync(outPath, "utf8"));
    const toolNames = (traj.agent.tool_definitions ?? []).map(
      (t: { function?: { name?: string } }) => t.function?.name,
    );
    expect(toolNames).toContain("load_skill");
  });
});
