import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelCallLimitMiddleware } from "./call-limit-middleware.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { estimateHardRequestInputTokens } from "./spend-budget.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// finding 3: run-limit errors must not be retried, and a durable run's spend budget bounds the
// whole durable run, not each attempt. Deterministic fixtures only (scripted provider, fake Date).

const epoch = Date.parse("2026-06-01T00:00:00Z");
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };
const agent: AgentSpec = {
  id: "limits", name: "Limits", instructions: "Answer.", model: "script", tools: ["lookup"], sandbox: { mode: "none" }
};

function fixture(
  store: runs.DurableRunStore,
  generate: (request: ModelRequest) => Promise<ModelResponse>,
  options: Partial<OmegaRuntimeOptions> = {},
  provider: Partial<ModelProvider> = {}
) {
  const trace = new InMemoryTraceSink();
  const lookup = vi.fn(async () => "recorded value");
  const runtime = new OmegaRuntime({
    trace, maxTurns: 10,
    providers: new ProviderRegistry().register({ id: "script", supports: ["text"], ...provider, generate }),
    tools: new ToolRegistry().register(defineTool({
      name: "lookup", description: "Read a value.", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true }, execute: lookup
    })),
    ...options
  });
  return { runs: new runs.DurableRunController({ store, runtime, trace }), lookup };
}

const toolTurn = (id: string): ModelResponse => ({ content: "", toolCalls: [{ id, name: "lookup", arguments: {} }] });

describe.each(["memory", "file"] as const)("durable run retry with run limits and spend (%s)", (kind) => {
  let dir: string | undefined;
  let reopen: () => runs.DurableRunStore;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    if (kind === "memory") {
      const store = new runs.InMemoryDurableRunStore();
      reopen = () => store;
    } else {
      dir = await mkdtemp(join(tmpdir(), "omega-retry-limits-"));
      const file = join(dir, "runs.json");
      reopen = () => new runs.FileDurableRunStore(file);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  // Each case produces its run-limit error through the real runtime; none of them may earn another attempt.
  const cases: readonly {
    readonly name: string;
    readonly errorName: string;
    readonly build: () => { generate: (request: ModelRequest) => Promise<ModelResponse>; options?: Partial<OmegaRuntimeOptions> };
  }[] = [
    {
      name: "a model call-limit refusal (exitBehavior error)",
      errorName: "CallLimitExceededError",
      build: () => ({
        generate: async (request) => request.messages.some((m) => m.role === "tool") ? { content: "done" } : toolTurn("read"),
        options: { middleware: [modelCallLimitMiddleware({ runLimit: 1, exitBehavior: "error" })] }
      })
    },
    {
      name: "a model that keeps pausing its turn",
      errorName: "OmegaPauseTurnLimitError",
      build: () => ({
        generate: async () => ({ content: "Still searching.", metadata: { omegaPausedTurn: [{ type: "text", text: "Still searching." }] } })
      })
    },
    {
      name: "a model that returns no user-visible content",
      errorName: "OmegaFinalResponseRequiredError",
      build: () => ({ generate: async () => ({ content: "" }) })
    }
  ];

  it.each(cases)("fails $errorName from $name after one attempt", async ({ errorName, build }) => {
    const built = build();
    const generate = vi.fn(built.generate);
    const worker = fixture(reopen(), generate, built.options ?? {}).runs;
    const direct = await new OmegaRuntime({
      maxTurns: 10,
      providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate: built.generate }),
      tools: new ToolRegistry().register(defineTool({
        name: "lookup", description: "Read a value.", inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true }, execute: async () => "recorded value"
      })),
      ...(built.options ?? {})
    }).run(agent, { input: "go" }).then(() => undefined, (error: unknown) => error);
    // The fixture really produces the named run-limit error through the runtime.
    expect((direct as Error | undefined)?.name).toBe(errorName);

    const first = await worker.start(agent, { input: "go" }, { retry });
    const callsAfterFirst = generate.mock.calls.length;
    expect(first.status).toBe("failed");
    vi.setSystemTime(epoch + 3_600_000);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(callsAfterFirst);
    expect(await reopen().get(first.id)).toMatchObject({ status: "failed" });
  });

  it("bounds the whole durable run's USD spend by maxRunUsd across retried attempts", async () => {
    const maxRunUsd = 0.01; // 10,000 tokens at $1 per million input and output tokens
    const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 1 };
    const billed: { inputTokens: number; outputTokens: number }[] = [];
    let modelCalls = 0;
    // An honest provider: it reports the input the budget estimated and never exceeds the requested output cap.
    const generate = async (request: ModelRequest): Promise<ModelResponse> => {
      modelCalls += 1;
      const hasTool = request.messages.some((m) => m.role === "tool");
      // Attempt 1, second model call: the provider is busy (a retryable 429 with a short Retry-After).
      if (hasTool && modelCalls === 2) throw new ModelProviderHttpError("busy", 429, 100);
      const inputTokens = estimateHardRequestInputTokens(request.messages, request.tools);
      const outputTokens = Math.min(6_000, request.maxOutputTokens ?? 6_000);
      billed.push({ inputTokens, outputTokens });
      const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
      return hasTool ? { content: "value confirmed", usage } : { ...toolTurn("read"), usage };
    };
    const worker = fixture(reopen(), generate, {
      spendBudget: { maxRunUsd, reserveOutputTokens: 6_000, priceTable: { script: price } }
    }, {
      billing: "paid",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: (request: ModelRequest) => estimateHardRequestInputTokens(request.messages, request.tools) }
    }).runs;

    const first = await worker.start(agent, { input: "Read the value." }, { retry });
    const spentFirst = billed.reduce((sum, call) => sum + (call.inputTokens * price.inputPerMillionUsd + call.outputTokens * price.outputPerMillionUsd) / 1_000_000, 0);
    // Attempt 1 really spent most of the budget before the retryable failure.
    expect(spentFirst).toBeGreaterThan(maxRunUsd / 2);
    expect(spentFirst).toBeLessThanOrEqual(maxRunUsd);

    // Drive every later attempt the policy grants.
    let record = first;
    for (let step = 1; step <= retry.maxAttempts && record.status === "queued"; step += 1) {
      vi.setSystemTime(epoch + step * 3_600_000);
      record = (await worker.dispatchNext()) ?? record;
    }
    expect(await worker.dispatchNext()).toBeUndefined();

    const totalUsd = billed.reduce((sum, call) => sum + (call.inputTokens * price.inputPerMillionUsd + call.outputTokens * price.outputPerMillionUsd) / 1_000_000, 0);
    // The spend budget bounds the WHOLE durable run: summed over every provider call of every attempt.
    expect(totalUsd).toBeLessThanOrEqual(maxRunUsd);
  });
});
