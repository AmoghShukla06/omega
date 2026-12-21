// the stream-cut resend run budget (`ModelRetryOptions.resendStreamCutRunBudget`) belongs to one run invocation.
// - Every model call of the run shares it, whatever async context schedules the call: a `wrapModelCall` middleware that
//   sends `next()` from a timer, or from a queue drained outside the run, counts against the same budget (guards).
// - It is shared across the turns and tool rounds of a run, and a child run (an agent tool) has its own (guards).
// - Nothing outside the run keeps the run's count: a later run that is given the same run id starts with a full
//   budget, after a run that was aborted mid-stream, a streamed run whose consumer stopped early (guards), and a run
//   whose `wrapModelCall` sent `next()` after the run ended (red at d3698ee9, whose map keyed by run id kept the count
//   that late send spent).
import { afterEach, describe, expect, it, vi } from "vitest";

// Lets a test give two runs the same run id; every other id keeps its random value.
const ids = vi.hoisted(() => ({ pinnedRun: undefined as string | undefined }));
vi.mock("./id.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./id.js")>();
  return {
    ...original,
    createId: (prefix: string): string => (prefix === "run" && ids.pinnedRun !== undefined ? ids.pinnedRun : original.createId(prefix))
  };
});

import { createAgentTool } from "./agent-as-tool.js";
import { agent, chatCompletionsModel, createOmega, tool } from "./framework.js";
import { createRetryingModelProvider, isModelTransportFinal, type ModelRetryOptions } from "./model-retry.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { streamRun } from "./stream-run.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelResponse, ToolDefinition } from "./types.js";

afterEach(() => {
  ids.pinnedRun = undefined;
});

const frame = (delta: Record<string, unknown>, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const okStream = `${frame({ role: "assistant", content: "ok" }, "stop")}data: [DONE]\n\n`;
const callStream = (name: string): string =>
  `${frame({ role: "assistant", tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: "{}" } }] })}` +
  `${frame({}, "tool_calls")}data: [DONE]\n\n`;

type Step = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>;

function scripted(...steps: Step[]): { fetch: typeof fetch; sent: () => number } {
  let sent = 0;
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const step = steps[Math.min(sent, steps.length - 1)]!;
    sent += 1;
    return step(input, init);
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, sent: () => sent };
}

const sse = (body: string): Step => async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

/** undici's body error when the socket closes mid-body: `terminated`, cause a SocketError. */
function terminated(): TypeError {
  return new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" }) });
}

/** A 200 SSE answer whose body closes before any frame: the cut the grant may send again. */
const cut = (): Step => async () => new Response(new ReadableStream<Uint8Array>({
  pull(controller) {
    controller.error(terminated());
  }
}), { status: 200, headers: { "content-type": "text/event-stream" } });

/** A 200 SSE answer that sends one content delta and then holds the body open; the request's abort errors it. */
function deltaThenHold(release: Promise<void>): Step {
  return async (_input, init) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frame({ role: "assistant", content: "part" })));
      const stop = (): void => {
        try { controller.error(init?.signal?.reason ?? new Error("aborted")); } catch { /* the body is closed */ }
      };
      if (init?.signal?.aborted === true) { stop(); return; }
      init?.signal?.addEventListener("abort", stop, { once: true });
      void release.then(() => {
        try { controller.close(); } catch { /* the body is closed */ }
      });
    }
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const chat = (fetchImpl: typeof fetch): ModelProvider =>
  chatCompletionsModel({ id: "cut-model", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: fetchImpl });

interface RetryLog { cuts: number }

function retrying(provider: ModelProvider, log: RetryLog, budget: number): ModelProvider {
  return createRetryingModelProvider(provider, {
    maxRetries: 8, totalRetryBudgetMs: 600_000, jitter: "full", random: () => 0, sleep: async () => {},
    resendStreamCutBeforeOutput: true, resendStreamCutRunBudget: budget,
    onRetry: (info) => {
      if ((info as { resentAfterCut?: unknown }).resentAfterCut === true) log.cuts += 1;
    }
  } as ModelRetryOptions);
}

const step = tool({
  name: "step", description: "one step",
  inputSchema: { type: "object", properties: {}, additionalProperties: true },
  execute: async () => "ok"
});

function spec(tools: string[] = []): AgentSpec {
  return { id: "budget", name: "Budget", instructions: "Answer.", model: "cut-model", tools, sandbox: { mode: "none" }, learning: { mode: "off" } } as AgentSpec;
}

function runtimeWith(provider: ModelProvider, trace: InMemoryTraceSink, extra: { tools?: ToolDefinition[]; middleware?: RuntimeMiddleware[] } = {}): OmegaRuntime {
  const tools = new ToolRegistry();
  for (const definition of extra.tools ?? []) tools.register(definition);
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools, trace, autoTracing: false, journal: false, streaming: "required",
    ...(extra.middleware === undefined ? {} : { middleware: extra.middleware })
  } as ConstructorParameters<typeof OmegaRuntime>[0]);
}

const budgetEvents = (trace: InMemoryTraceSink) =>
  trace.events.filter((event) => JSON.stringify(event.data).includes("\"stream_cut_resend_budget_exhausted\""));
const resentEvents = (trace: InMemoryTraceSink) =>
  trace.events.filter((event) => JSON.stringify(event.data).includes("\"resent_after_cut\":true"));
const runIdsOf = (trace: InMemoryTraceSink): string[] => [...new Set(trace.events.map((event) => event.runId))];

async function settle<T>(work: Promise<T>): Promise<{ value: T | undefined; error: unknown }> {
  try {
    return { value: await work, error: undefined };
  } catch (error) {
    return { value: undefined, error };
  }
}

const canned = { content: "canned", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } } as unknown as ModelResponse;

/**
 * A later run given `runId`, with a budget of 1 and one cut, sends that cut again and answers: it starts with its own
 * budget, so nothing kept the earlier run's spent count under that id.
 */
async function expectLaterRunWithSameIdGetsItsOwnBudget(runId: string): Promise<void> {
  ids.pinnedRun = runId;
  const transport = scripted(cut(), sse(okStream));
  const log: RetryLog = { cuts: 0 };
  const trace = new InMemoryTraceSink();
  const { value, error } = await settle(runtimeWith(retrying(chat(transport.fetch), log, 1), trace).run(spec(), { input: "again" }));
  expect(runIdsOf(trace)).toEqual([runId]);
  expect(budgetEvents(trace)).toHaveLength(0);
  expect(error).toBeUndefined();
  expect(value?.content).toBe("ok");
  expect(transport.sent()).toBe(2);
  expect(log.cuts).toBe(1);
}

describe("stream-cut resend run budget: shared by every call of the run, whatever schedules it (guards)", () => {
  // Budget 2: turn 1 is cut once and calls step, turn 2 is cut once and calls step, turn 3's cut finds the budget spent.
  const threeTurns = (): Step[] => [cut(), sse(callStream("step")), cut(), sse(callStream("step")), cut(), sse(okStream)];

  async function expectBudgetSpentOnThirdCut(middleware?: RuntimeMiddleware[]): Promise<void> {
    const transport = scripted(...threeTurns());
    const log: RetryLog = { cuts: 0 };
    const trace = new InMemoryTraceSink();
    const runtime = runtimeWith(retrying(chat(transport.fetch), log, 2), trace, { tools: [step], ...(middleware === undefined ? {} : { middleware }) });
    const { error } = await settle(runtime.run(spec(["step"]), { input: "go" }));
    expect(error).toBeInstanceOf(TypeError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(5);
    expect(log.cuts).toBe(2);
    expect(resentEvents(trace)).toHaveLength(2);
    const exhausted = budgetEvents(trace);
    expect(exhausted).toHaveLength(1);
    expect(JSON.stringify(exhausted[0]!.data)).toContain("\"stream_cut_resend_run_budget\":2");
    expect(JSON.stringify(exhausted[0]!.data)).toContain("\"stream_cut_resends_in_run\":2");
  }

  it("GUARD (b): budget 2 across the turns and tool rounds of one run; the 3rd cut gives up with one budget event", async () => {
    await expectBudgetSpentOnThirdCut();
  });

  it("GUARD (a): a wrapModelCall that sends next() from a setTimeout callback counts every resend against the run's budget", async () => {
    let deferredSends = 0;
    await expectBudgetSpentOnThirdCut([{
      name: "timer-deferred",
      wrapModelCall: (request, next) => new Promise<ModelResponse>((resolve, reject) => {
        setTimeout(() => {
          deferredSends += 1;
          next(request).then(resolve, reject);
        }, 0);
      })
    }]);
    expect(deferredSends).toBe(3);
  });

  it("GUARD (a): a wrapModelCall that sends next() from a queue drained outside the run counts every resend against the run's budget", async () => {
    // The queue's drain loop starts before the run, so each next() runs in the drain loop's async context, not the run's.
    const queue: Array<() => void> = [];
    let wake: (() => void) | undefined;
    let open = true;
    let drained = 0;
    const drain = (async () => {
      while (open) {
        await new Promise<void>((resolve) => { wake = resolve; });
        while (queue.length > 0) { drained += 1; queue.shift()!(); }
      }
    })();
    try {
      await expectBudgetSpentOnThirdCut([{
        name: "queue-deferred",
        wrapModelCall: (request, next) => new Promise<ModelResponse>((resolve, reject) => {
          queue.push(() => { next(request).then(resolve, reject); });
          wake?.();
        })
      }]);
    } finally {
      open = false;
      wake?.();
      await drain;
    }
    expect(drained).toBe(3);
  });
});

describe("stream-cut resend run budget: a child run has its own budget (guard)", () => {
  it("GUARD (c): a child run started by an agent tool sends its own cut again after the parent spent a budget of 1", async () => {
    // One provider (one transport, budget 1) serves both runs: parent turn 1 (cut, then calls ask_child), the child's
    // only turn (cut, then answers), parent turn 2 (answers).
    const transport = scripted(cut(), sse(callStream("ask_child")), cut(), sse(okStream), sse(okStream));
    const log: RetryLog = { cuts: 0 };
    const provider = retrying(chat(transport.fetch), log, 1);
    const childTrace = new InMemoryTraceSink();
    const askChild = createAgentTool({
      name: "ask_child", description: "Ask the child.",
      agent: agent({ id: "child", name: "Child", instructions: "Answer.", model: "cut-model", tools: [], memory: false }),
      options: { providers: [provider], trace: childTrace, autoTracing: false, journal: false, streaming: "required" },
      inputSchema: { type: "object", properties: {}, additionalProperties: false }, mapInput: () => "Answer.", selectOutput: (output) => String(output.content)
    });
    const trace = new InMemoryTraceSink();
    const { value, error } = await settle(runtimeWith(provider, trace, { tools: [askChild as ToolDefinition] }).run(spec(["ask_child"]), { input: "go" }));
    expect(error).toBeUndefined();
    expect(value?.content).toBe("ok");
    expect(transport.sent()).toBe(5);
    expect(log.cuts).toBe(2);
    expect(budgetEvents(trace)).toHaveLength(0);
    expect(budgetEvents(childTrace)).toHaveLength(0);
    expect(resentEvents(trace)).toHaveLength(1);
    expect(resentEvents(childTrace)).toHaveLength(1);
    const parentRun = runIdsOf(trace), childRun = runIdsOf(childTrace);
    expect(parentRun).toHaveLength(1);
    expect(childRun).toHaveLength(1);
    expect(childRun[0]).not.toBe(parentRun[0]);
  });
});

describe("stream-cut resend run budget: nothing outside the run keeps its count", () => {
  it("GUARD (d): after a run aborted mid-stream, a later run with the same run id gets its own budget", async () => {
    ids.pinnedRun = "run_ome1303_aborted";
    const release = deferred();
    const transport = scripted(cut(), deltaThenHold(release.promise));
    const log: RetryLog = { cuts: 0 };
    const trace = new InMemoryTraceSink();
    const controller = new AbortController();
    try {
      const { error } = await settle(runtimeWith(retrying(chat(transport.fetch), log, 1), trace).run(spec(), { input: "go", signal: controller.signal }, {
        onModelStreamEvent(event) {
          if (event.kind === "model.stream.delta") controller.abort(new Error("cancelled"));
        }
      }));
      expect(String(error)).toContain("cancelled");
      expect(runIdsOf(trace)).toEqual(["run_ome1303_aborted"]);
      expect(log.cuts).toBe(1);
      await expectLaterRunWithSameIdGetsItsOwnBudget("run_ome1303_aborted");
    } finally {
      release.resolve();
    }
  });

  it("GUARD (d): after a streamed run whose consumer stops iterating early, a later run with the same run id gets its own budget", async () => {
    ids.pinnedRun = "run_ome1303_early_stop";
    const release = deferred();
    const transport = scripted(cut(), deltaThenHold(release.promise));
    const log: RetryLog = { cuts: 0 };
    const app = createOmega({
      providers: [retrying(chat(transport.fetch), log, 1)], agents: [spec()], trace: new InMemoryTraceSink(),
      autoTracing: false, journal: false, streaming: "required"
    } as Parameters<typeof createOmega>[0]);
    const stream = streamRun(app, "budget", "go");
    let streamedRunId: string | undefined;
    try {
      for (;;) {
        const next = await stream.next();
        if (next.done) break;
        if (next.value.channel === "message" && next.value.event.kind === "model.stream.delta") {
          streamedRunId = next.value.context.runId;
          break;
        }
      }
      await stream.return(undefined);
      expect(streamedRunId).toBe("run_ome1303_early_stop");
      expect(log.cuts).toBe(1);
      await expectLaterRunWithSameIdGetsItsOwnBudget("run_ome1303_early_stop");
    } finally {
      release.resolve();
    }
  });

  it("RED (d): after a run whose wrapModelCall sends next() once the run has answered, a later run with the same run id gets its own budget", async () => {
    ids.pinnedRun = "run_ome1303_late_next";
    // The run answers from the middleware; the middleware's late send is cut once and sent again, after the run ended.
    const transport = scripted(cut(), sse(okStream));
    const log: RetryLog = { cuts: 0 };
    const trace = new InMemoryTraceSink();
    const sendLate = deferred();
    let late: Promise<ModelResponse> | undefined;
    const output = await runtimeWith(retrying(chat(transport.fetch), log, 1), trace, { middleware: [{
      name: "answer-then-refresh",
      async wrapModelCall(request, next) {
        void sendLate.promise.then(() => { late = next(request); });
        return canned;
      }
    }] }).run(spec(), { input: "go" });
    expect(output.content).toBe("canned");
    expect(runIdsOf(trace)).toEqual(["run_ome1303_late_next"]);
    sendLate.resolve();
    await sendLate.promise;
    expect(late).toBeDefined();
    expect((await late!).content).toBe("ok");
    expect(transport.sent()).toBe(2);
    expect(log.cuts).toBe(1);
    await expectLaterRunWithSameIdGetsItsOwnBudget("run_ome1303_late_next");
  });

  it("RED (d): after a run that failed while its wrapModelCall's next() was pending, a later run with the same run id gets its own budget", async () => {
    ids.pinnedRun = "run_ome1303_late_next_failed";
    // The middleware fails the run, then a timer sends next(): it reaches the provider after the run rejected.
    const transport = scripted(cut(), sse(okStream));
    const log: RetryLog = { cuts: 0 };
    const trace = new InMemoryTraceSink();
    let late: Promise<ModelResponse> | undefined;
    const lateSent = deferred();
    const { error } = await settle(runtimeWith(retrying(chat(transport.fetch), log, 1), trace, { middleware: [{
      name: "bail-then-send",
      async wrapModelCall(request, next) {
        setTimeout(() => { late = next(request); lateSent.resolve(); }, 0);
        throw new Error("middleware bailed");
      }
    }] }).run(spec(), { input: "go" }));
    expect(String(error)).toContain("middleware bailed");
    expect(runIdsOf(trace)).toEqual(["run_ome1303_late_next_failed"]);
    await lateSent.promise;
    expect((await late!).content).toBe("ok");
    expect(transport.sent()).toBe(2);
    expect(log.cuts).toBe(1);
    await expectLaterRunWithSameIdGetsItsOwnBudget("run_ome1303_late_next_failed");
  });
});
