import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TraceEvent } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import {
  ATIF_LICENSE,
  createAtifTrajectoryRecorder,
  resolveAtifPath,
  resolveLaunchReasoningEffort,
  resolvePositiveIntLaunchOption,
  type AtifRecorderOptions,
} from "./atif-trajectory.js";

type AtifPriceUsage = NonNullable<AtifRecorderOptions["priceUsage"]>;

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

  describe("recorder", () => {
    const runId = "run-1";
    const record = (
      events: readonly Pick<TraceEvent, "kind" | "data">[],
      priceUsage?: AtifPriceUsage,
    ) => {
      const recorder = createAtifTrajectoryRecorder({
        outputPath: join(workspace, "trajectory.json"),
        sessionId: "session-1",
        agentVersion: "0.0.1",
        modelName: "model-a",
        ...(priceUsage !== undefined ? { priceUsage } : {}),
      });
      recorder.beginTurn("Do it.");
      for (const [index, event] of [
        { kind: "run.started" as const, data: {} },
        ...events,
      ].entries()) {
        recorder.observeTrace({
          id: `event-${index}`,
          traceId: "trace-1",
          runId,
          timestamp: "2026-12-22T00:00:00.000Z",
          ...event,
        });
      }
      recorder.dispose();
      return recorder;
    };

    it("counts reasoning in completion_tokens and prices it once", () => {
      const priced: unknown[] = [];
      const recorder = record(
        [
          {
            kind: "model.responded",
            data: { usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 30 } },
          },
        ],
        (usage) => {
          priced.push(usage);
          return { usd: 0.01 };
        },
      );
      expect(priced).toEqual([{ inputTokens: 100, outputTokens: 20, reasoningTokens: 30 }]);
      const { steps, final_metrics } = recorder.build();
      expect(steps[1]!.metrics).toEqual({
        prompt_tokens: 100,
        completion_tokens: 50,
        cached_tokens: 0,
        cost_usd: 0.01,
        extra: { reasoning_tokens: 30 },
      });
      expect(final_metrics).toMatchObject({ total_completion_tokens: 50, total_cost_usd: 0.01 });
    });

    it("leaves counts and prices nobody reported out instead of writing 0", () => {
      const noUsage = record([{ kind: "model.responded", data: {} }]).build();
      expect(noUsage.steps[1]).not.toHaveProperty("metrics");
      expect(noUsage.final_metrics).toEqual({ total_steps: 2 });

      const usage = { inputTokens: 10, outputTokens: 5 };
      const partlyPriced = record([
        { kind: "model.responded", data: { usage, providerReportedCost: 0.02 } },
        { kind: "model.responded", data: { usage } },
      ]).build();
      expect(partlyPriced.steps[1]!.metrics).toMatchObject({ cost_usd: 0.02 });
      expect(partlyPriced.steps[2]!.metrics).toEqual({
        prompt_tokens: 10,
        completion_tokens: 5,
        cached_tokens: 0,
      });
      expect(partlyPriced.final_metrics).toEqual({
        total_prompt_tokens: 20,
        total_completion_tokens: 10,
        total_cached_tokens: 0,
        total_steps: 3,
      });
    });

    it("uses the settled turn cost when no step could be priced", () => {
      const recorder = record([
        { kind: "model.responded", data: { usage: { inputTokens: 10, outputTokens: 5 } } },
      ]);
      recorder.endTurn({ costUsd: 0.03 });
      expect(recorder.build().final_metrics.total_cost_usd).toBe(0.03);
    });

    it("records the call beside a tool result no model response announced", () => {
      const { steps } = record([
        { kind: "tool.finished", data: { callId: "call-1", name: "file_read", ok: true } },
      ]).build();
      expect(steps[1]!.tool_calls).toEqual([
        { tool_call_id: "call-1", function_name: "file_read", arguments: {} },
      ]);
      expect(steps[1]!.observation?.results[0]?.source_call_id).toBe("call-1");
    });
  });

  it("emits valid ATIF-v1.8 trajectory from shipped omega chat over gateway with reasoning_effort, max_tokens, tool calls, observations, per-turn usage, and USD cost", async () => {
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

    // Verify ATIF-v1.8 trajectory.json
    const raw = readFileSync(outPath, "utf8");
    expect(raw).not.toContain("hlb-sandbox-dummy-key");
    const traj = JSON.parse(raw);
    expect(traj.schema_version).toBe("ATIF-v1.8");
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
});

describe("atif-trajectory recorder across a retried turn", () => {
  it("keeps recording steps and cost after a retry starts a new run", () => {
    const workspace = mkdtempSync(join(tmpdir(), "omega-atif-retry-"));
    try {
      const outputPath = join(workspace, "trajectory.json");
      const recorder = createAtifTrajectoryRecorder({ outputPath, sessionId: "retry-session", agentVersion: "1.0.0", modelName: "fixture" });
      let seq = 0;
      const event = (runId: string, kind: TraceEvent["kind"], data: TraceEvent["data"] = {}): TraceEvent =>
        ({ id: `event-${++seq}`, traceId: `trace-${runId}`, runId, kind, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(), data });
      const read = () => JSON.parse(readFileSync(outputPath, "utf8")) as { steps: unknown[]; final_metrics: { total_cost_usd: number }; extra: { run_id?: string } };

      recorder.beginTurn("fix the build");
      recorder.observeTrace(event("run-a", "run.started"));
      recorder.observeTrace(event("run-a", "model.responded", { providerReportedCost: 0.1 }));
      recorder.observeTrace(event("run-a", "run.failed"));
      expect(read().steps).toHaveLength(2);

      // The transient failure is retried: the same turn runs again as a new run.
      recorder.observeTrace(event("run-b", "run.started"));
      recorder.observeTrace(event("run-b", "model.responded", { providerReportedCost: 0.25 }));
      recorder.observeTrace(event("run-b", "tool.finished", { name: "shell", ok: true }));
      recorder.observeTrace(event("run-b", "model.responded", { providerReportedCost: 0.5 }));

      // Each step reaches the file as it happens, before the turn ends.
      const live = read();
      expect(live.steps).toHaveLength(4);
      expect(live.final_metrics.total_cost_usd).toBeCloseTo(0.85);
      expect(live.extra.run_id).toBe("run-b");
      recorder.dispose();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
