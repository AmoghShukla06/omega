import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelCallLimitMiddleware, toolCallLimitMiddleware } from "./call-limit-middleware.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import { attemptCallLimitRetryRefusal, attemptRetryRefusal, attemptSpendRetryRefusal } from "./runs-attempt-budget.js";
import * as runs from "./runs.js";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { estimateHardRequestInputTokens } from "./spend-budget.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// finding 3: a durable run's record carries what its attempts spent, and a hard run spend limit, which every
// fresh runtime.run would get in full, ends the run instead of granting another attempt. Deterministic fixtures only.

const epoch = Date.parse("2026-06-01T00:00:00Z");
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };
const agent: AgentSpec = {
  id: "spend", name: "Spend", instructions: "Answer.", model: "script", tools: ["lookup"], sandbox: { mode: "none" }
};
const toolTurn = (id: string): ModelResponse => ({ content: "", toolCalls: [{ id, name: "lookup", arguments: {} }] });
const busy = () => new ModelProviderHttpError("busy", 429, 100);

function controller(
  store: runs.DurableRunStore,
  generate: (request: ModelRequest) => Promise<ModelResponse>,
  options: Partial<OmegaRuntimeOptions> = {},
  provider: Partial<ModelProvider> = {}
): runs.DurableRunController {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    trace, maxTurns: 10,
    providers: new ProviderRegistry().register({ id: "script", supports: ["text"], ...provider, generate }),
    tools: new ToolRegistry().register(defineTool({
      name: "lookup", description: "Read a value.", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true }, execute: async () => "recorded value"
    })),
    ...options
  });
  return new runs.DurableRunController({ store, runtime, trace });
}

function retryState(record: runs.DurableRunRecord | undefined): Record<string, unknown> {
  return (record?.metadata?.durableRunRetry ?? {}) as Record<string, unknown>;
}

describe("attemptSpendRetryRefusal", () => {
  it("refuses only under a blocking run spend limit", () => {
    expect(attemptSpendRetryRefusal({})).toBeUndefined();
    expect(attemptSpendRetryRefusal({ spendBudget: undefined })).toBeUndefined();
    expect(attemptSpendRetryRefusal({ spendBudget: { maxRunUsd: 1, mode: "warn" } })).toBeUndefined();
    expect(attemptSpendRetryRefusal({ spendBudget: { reserveOutputTokens: 10 } })).toBeUndefined();
    expect(attemptSpendRetryRefusal({ spendBudget: { maxRunUsd: 0.5 } })).toContain("maxRunUsd 0.5");
    expect(attemptSpendRetryRefusal({ spendBudget: { maxRunTokens: 900, mode: "block" } })).toContain("maxRunTokens 900");
  });
});

describe("attemptCallLimitRetryRefusal", () => {
  const runtime = (options: Partial<OmegaRuntimeOptions>): OmegaRuntime => new OmegaRuntime({
    trace: new InMemoryTraceSink(), providers: new ProviderRegistry(), ...options
  });

  it("refuses under a per-run model-call or tool-call limit the runtime keeps", () => {
    expect(attemptCallLimitRetryRefusal(runtime({}))).toBeUndefined();
    expect(attemptCallLimitRetryRefusal(runtime({ toolCallLimits: { charge: 0 } }))).toBeUndefined();
    expect(attemptCallLimitRetryRefusal(runtime({ maxModelCalls: 3 }))).toContain("maxModelCalls 3");
    expect(attemptCallLimitRetryRefusal(runtime({ maxModelCalls: 3, onModelCallLimit: "finish" }))).toContain("maxModelCalls 3");
    expect(attemptCallLimitRetryRefusal(runtime({ toolCallLimits: { charge: 1, "*": 4 } }))).toContain("toolCallLimits { charge: 1, *: 4 }");
    expect(attemptCallLimitRetryRefusal(runtime({ middleware: [modelCallLimitMiddleware({ runLimit: 2 })] }))).toContain("model-call-limit");
    expect(attemptCallLimitRetryRefusal(runtime({ middleware: [toolCallLimitMiddleware({ runLimit: 1, toolName: "charge" })] }))).toContain("tool-call-limit");
    expect(attemptCallLimitRetryRefusal(runtime({ middleware: [{ name: "audit", beforeModel: () => undefined }] }))).toBeUndefined();
  });

  it("detects nothing on a runtime whose call controls it cannot read", () => {
    expect(attemptCallLimitRetryRefusal({})).toBeUndefined();
    expect(attemptCallLimitRetryRefusal({ callControls: "maxModelCalls" })).toBeUndefined();
    expect(attemptCallLimitRetryRefusal(Object.create({ callControls: { maxModelCalls: 1 } }) as object)).toContain("maxModelCalls 1");
  });

  it("records each refusal under its own retry-state field", () => {
    expect(attemptRetryRefusal(runtime({}))).toBeUndefined();
    const both = attemptRetryRefusal(runtime({ maxModelCalls: 2, spendBudget: { maxRunUsd: 0.5 } }));
    expect(both?.spendRetryRefused).toContain("maxRunUsd 0.5");
    expect(both?.limitRetryRefused).toContain("maxModelCalls 2");
    expect(attemptRetryRefusal(runtime({ maxModelCalls: 2 }))).toEqual({ limitRetryRefused: expect.stringContaining("maxModelCalls 2") });
  });
});

describe.each(["memory", "file"] as const)("durable run attempt spend (%s)", (kind) => {
  let dir: string | undefined;
  let reopen: () => runs.DurableRunStore;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    if (kind === "memory") {
      const store = new runs.InMemoryDurableRunStore();
      reopen = () => store;
    } else {
      dir = await mkdtemp(join(tmpdir(), "omega-attempt-spend-"));
      const file = join(dir, "runs.json");
      reopen = () => new runs.FileDurableRunStore(file);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("records the attempt's charged spend and ends the run under a hard maxRunUsd", async () => {
    const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 1 };
    let calls = 0;
    let charged = 0;
    const generate = vi.fn(async (request: ModelRequest): Promise<ModelResponse> => {
      calls += 1;
      if (calls === 2) throw busy();
      const inputTokens = estimateHardRequestInputTokens(request.messages, request.tools);
      const outputTokens = Math.min(1_000, request.maxOutputTokens ?? 1_000);
      charged += (inputTokens + outputTokens) / 1_000_000;
      return { ...toolTurn("read"), usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } };
    });
    const worker = controller(reopen(), generate, {
      spendBudget: { maxRunUsd: 0.05, reserveOutputTokens: 1_000, priceTable: { script: price } }
    }, {
      billing: "paid", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: (request: ModelRequest) => estimateHardRequestInputTokens(request.messages, request.tools) }
    });

    const first = await worker.start(agent, { input: "Read the value." }, { retry });
    expect(first.status).toBe("failed");
    expect(first.error).toBe("busy");
    vi.setSystemTime(epoch + 3_600_000);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(2);

    const stored = retryState(await reopen().get(first.id));
    expect(stored).toMatchObject({ attempt: 1, spend: { responses: 1 } });
    expect(stored.notBefore).toBeUndefined();
    expect(stored.spendRetryRefused).toContain("maxRunUsd 0.05");
    const spend = stored.spend as Record<string, number>;
    expect(charged).toBeGreaterThan(0);
    expect(spend.usd).toBeCloseTo(charged, 12);
    expect(spend.totalTokens).toBe(spend.inputTokens + spend.outputTokens);
  });

  it("sums the spend of every attempt in the durable record when no hard limit applies", async () => {
    let calls = 0;
    const costs = [0.002, 0.003, 0.004];
    const generate = vi.fn(async (): Promise<ModelResponse> => {
      calls += 1;
      if (calls === 2 || calls === 4) throw busy();
      const costUsd = costs[(calls - 1) / 2]!;
      const usage = { inputTokens: 10 * calls, outputTokens: calls, totalTokens: 11 * calls, costUsd };
      return calls === 5 ? { content: "value confirmed", usage } : { ...toolTurn(`read-${calls}`), usage };
    });
    const worker = controller(reopen(), generate);

    const first = await worker.start(agent, { input: "Read the value." }, { retry });
    expect(first.status).toBe("queued");
    expect(retryState(await reopen().get(first.id))).toMatchObject({
      attempt: 2, spend: { responses: 1, inputTokens: 10, outputTokens: 1, totalTokens: 11, usd: 0.002 }
    });

    vi.setSystemTime(epoch + 3_600_000);
    expect((await worker.dispatchNext())?.status).toBe("queued");
    const second = retryState(await reopen().get(first.id));
    expect(second).toMatchObject({ attempt: 3, spend: { responses: 2, inputTokens: 40, outputTokens: 4, totalTokens: 44 } });
    expect((second.spend as Record<string, number>).usd).toBeCloseTo(0.005, 12);
    expect(second.spendRetryRefused).toBeUndefined();

    vi.setSystemTime(epoch + 7_200_000);
    expect((await worker.dispatchNext())?.status).toBe("succeeded");
    expect(generate).toHaveBeenCalledTimes(5);
  });
});
