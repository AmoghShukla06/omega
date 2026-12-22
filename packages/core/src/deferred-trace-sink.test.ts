import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFERRED_TRACE_KINDS, DeferredTraceSink } from "./deferred-trace-sink.js";
import { FileTraceSink } from "./file-trace-sink.js";
import {
  ChatCompletionsCompatibleProvider,
  CompositeTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  tool,
  traceEvent,
} from "./index.js";
import type { TraceEvent, TraceEventKind, TraceSink } from "./types.js";

const ev = (runId: string, kind: string, n = 0): TraceEvent =>
  traceEvent(`trace_${runId}`, runId, kind as TraceEventKind, { n });
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function recordingSink(): TraceSink & { seen: TraceEvent[] } {
  const seen: TraceEvent[] = [];
  return {
    seen,
    record(event) {
      seen.push(event);
    },
  };
}

/** An inner sink whose writes finish only when the test opens the gate. */
function gatedSink(): TraceSink & { seen: TraceEvent[]; open(): void } {
  const seen: TraceEvent[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    seen,
    open: () => release(),
    async record(event) {
      await gate;
      seen.push(event);
    },
  };
}

describe("DeferredTraceSink", () => {
  it("returns undefined for the per-chunk kinds and writes every event in call order", async () => {
    const inner = recordingSink();
    const sink = new DeferredTraceSink(inner);
    const calls = [
      ev("a", "model.stream.raw", 1),
      ev("b", "model.stream.delta", 2),
      ev("a", "model.stream.delta", 3),
      ev("a", "model.stream.reasoning", 4),
      ev("b", "model.stream.tool_call_delta", 5),
    ];
    for (const event of calls) expect(sink.record(event)).toBeUndefined();
    const barrier = ev("a", "model.responded", 6);
    await sink.record(barrier);
    expect(inner.seen).toEqual([...calls, barrier]);
    expect([...DEFERRED_TRACE_KINDS].sort()).toEqual([
      "model.stream.delta",
      "model.stream.raw",
      "model.stream.reasoning",
      "model.stream.tool_call_delta",
    ]);
  });

  it("resolves a barrier only after every earlier event is written", async () => {
    const inner = gatedSink();
    const sink = new DeferredTraceSink(inner);
    sink.record(ev("a", "model.stream.delta", 1));
    sink.record(ev("a", "model.stream.delta", 2));
    let settled = false;
    const barrier = Promise.resolve(sink.record(ev("a", "run.finished", 3))).then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
    inner.open();
    await barrier;
    expect(inner.seen.map((e) => e.data.n)).toEqual([1, 2, 3]);
  });

  it("keeps a failed chunk write for its run until the run's terminal event or flush, and never for another run", async () => {
    const boom = new Error("disk full");
    const inner: TraceSink = {
      record: (event) => (event.data.n === 2 ? Promise.reject(boom) : undefined),
    };
    const sink = new DeferredTraceSink(inner);
    expect(sink.record(ev("a", "model.stream.delta", 1))).toBeUndefined();
    expect(sink.record(ev("a", "model.stream.delta", 2))).toBeUndefined();
    const otherRun = sink.record(ev("b", "model.responded", 3));
    await expect(sink.record(ev("a", "model.stream.completed", 4))).rejects.toBe(boom);
    await expect(otherRun).resolves.toBeUndefined();
    // A record site that ignores trace failures does not consume the error.
    await Promise.resolve(sink.record(ev("a", "tool.finished", 5))).catch(() => undefined);
    // Once known, the next chunk of that run rejects at once, and the run's other barriers keep rejecting.
    await expect(sink.record(ev("a", "model.stream.delta", 6))).rejects.toBe(boom);
    await expect(sink.record(ev("a", "model.responded", 7))).rejects.toBe(boom);
    expect(sink.record(ev("b", "model.stream.delta", 8))).toBeUndefined();
    // The terminal event reports it once and clears it.
    await expect(sink.record(ev("a", "run.finished", 9))).rejects.toBe(boom);
    await expect(sink.record(ev("a", "run.steer.not_delivered", 10))).resolves.toBeUndefined();
    await expect(sink.flush("a")).resolves.toBeUndefined();
    expect(sink.failureCount).toBe(1);
  });

  it("flush(runId) reports a stored failure once", async () => {
    const boom = new Error("late");
    const sink = new DeferredTraceSink({ record: () => Promise.reject(boom) });
    sink.record(ev("a", "model.stream.delta"));
    await expect(sink.flush("a")).rejects.toBe(boom);
    await expect(sink.flush("a")).resolves.toBeUndefined();
  });

  it("rejects a barrier whose own write fails once, without storing it for the run", async () => {
    const boom = new Error("barrier write");
    const sink = new DeferredTraceSink({
      record: (event) => (event.kind === "tool.finished" ? Promise.reject(boom) : undefined),
    });
    await expect(sink.record(ev("a", "tool.finished"))).rejects.toBe(boom);
    await expect(sink.record(ev("a", "run.finished"))).resolves.toBeUndefined();
    await expect(sink.flush()).resolves.toBeUndefined();
  });

  it("makes the caller wait for its own write past maxPending, and drops nothing", async () => {
    const inner = gatedSink();
    const sink = new DeferredTraceSink(inner, { maxPending: 2 });
    expect(sink.record(ev("a", "model.stream.delta", 1))).toBeUndefined();
    expect(sink.record(ev("a", "model.stream.delta", 2))).toBeUndefined();
    const third = sink.record(ev("a", "model.stream.delta", 3));
    expect(third).toBeInstanceOf(Promise);
    let settled = false;
    void (third as Promise<void>).then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
    inner.open();
    await third;
    await sink.flush();
    expect(inner.seen.map((e) => e.data.n)).toEqual([1, 2, 3]);
    expect(() => new DeferredTraceSink(inner, { maxPending: 0 })).toThrow(/maxPending/u);
    expect(() => new DeferredTraceSink(inner, { maxPending: 1.5 })).toThrow(/maxPending/u);
  });

  it("writes each drained backlog through recordBatch when the inner sink has one", async () => {
    const batches: TraceEvent[][] = [];
    const inner = {
      record: () => {
        throw new Error("record must not be used");
      },
      async recordBatch(events: readonly TraceEvent[]) {
        batches.push([...events]);
      },
    };
    const sink = new DeferredTraceSink(inner);
    const calls = Array.from({ length: 50 }, (_, n) =>
      ev(n % 2 ? "a" : "b", "model.stream.delta", n),
    );
    for (const event of calls) sink.record(event);
    await sink.record(ev("a", "run.finished", 50));
    for (let n = 51; n < 60; n += 1) sink.record(ev("b", "model.stream.raw", n));
    await sink.flush();
    expect(batches.length).toBeGreaterThan(0);
    expect(batches.length).toBeLessThan(60);
    expect(batches.flat().map((e) => e.data.n)).toEqual(Array.from({ length: 60 }, (_, n) => n));
  });

  it("attributes a failed batch to every run with an event in it", async () => {
    const boom = new Error("batch failed");
    const sink = new DeferredTraceSink({
      record: () => undefined,
      recordBatch: () => Promise.reject(boom),
    });
    sink.record(ev("a", "model.stream.delta"));
    sink.record(ev("b", "model.stream.delta"));
    await sink.flush().then(
      () => {
        throw new Error("expected a rejection");
      },
      (error: unknown) => {
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors).toEqual([boom, boom]);
      },
    );
    await expect(sink.flush()).resolves.toBeUndefined();
  });

  it("has list only when the inner sink can list, and lists after the queue drains", async () => {
    expect(new DeferredTraceSink(recordingSink()).list).toBeUndefined();
    const inner = gatedSink();
    const listing = Object.assign(inner, { list: async () => [...inner.seen] });
    const sink = new DeferredTraceSink(listing);
    sink.record(ev("a", "model.stream.delta", 1));
    sink.record(ev("a", "model.stream.delta", 2));
    const listed = sink.list!();
    inner.open();
    expect((await listed).map((e) => e.data.n)).toEqual([1, 2]);
  });

  it("emits no unhandled rejection for a failing inner sink", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const sink = new DeferredTraceSink({ record: () => Promise.reject(new Error("x")) });
      for (let n = 0; n < 20; n += 1) sink.record(ev("a", "model.stream.delta", n));
      await sink.flush().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("writes in the async context the sink was built in, not the caller's", async () => {
    const als = new AsyncLocalStorage<string>();
    const contexts: Array<string | undefined> = [];
    const sink = new DeferredTraceSink({
      async record() {
        await tick();
        contexts.push(als.getStore());
      },
    });
    await als.run("run-a", async () => {
      sink.record(ev("a", "model.stream.delta"));
      await sink.record(ev("a", "model.responded"));
    });
    expect(contexts).toEqual([undefined, undefined]);
  });

  it("speeds a CompositeTraceSink only when it wraps the slow child, and the composite still swallows failures", async () => {
    const slow = gatedSink();
    const memory = recordingSink();
    const composite = new CompositeTraceSink([memory, new DeferredTraceSink(slow)]);
    await composite.record(ev("a", "model.stream.delta", 1));
    expect(memory.seen).toHaveLength(1);
    expect(slow.seen).toHaveLength(0);
    slow.open();
    await composite.record(ev("a", "run.finished", 2));
    expect(slow.seen.map((e) => e.data.n)).toEqual([1, 2]);

    const failing = new CompositeTraceSink([
      new DeferredTraceSink({ record: () => Promise.reject(new Error("x")) }),
    ]);
    await failing.record(ev("a", "model.stream.delta"));
    await expect(failing.record(ev("a", "run.finished"))).resolves.toBeUndefined();
    expect(failing.failureCount).toBe(1);
  });
});

describe("DeferredTraceSink in OmegaRuntime.run", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  const tempFile = async (name: string) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-deferred-trace-"));
    dirs.push(dir);
    return path.join(dir, name);
  };

  const enc = new TextEncoder();
  const frame = (delta: unknown, finish: string | null = null) =>
    enc.encode(
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
    );
  /** An SSE body of `chunks` text deltas, then a tool call when asked, then the end of the stream or a transport error. */
  function sseFetch(
    chunks: number,
    opts: { toolCall?: boolean; failAfter?: Error } = {},
  ): typeof fetch {
    return (async () => {
      const frames = Array.from({ length: chunks }, (_, i) =>
        frame(i === 0 ? { role: "assistant", content: `t${i} ` } : { content: `t${i} ` }),
      );
      if (opts.failAfter === undefined) {
        if (opts.toolCall === true) {
          frames.push(
            frame({
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "lookup", arguments: '{"q":"x"}' },
                },
              ],
            }),
          );
          frames.push(frame({}, "tool_calls"));
        } else {
          frames.push(frame({}, "stop"));
        }
        frames.push(enc.encode("data: [DONE]\n\n"));
      }
      // One frame per read, like a socket; a transport error comes only after every frame was read.
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            const next = frames.shift();
            if (next !== undefined) controller.enqueue(next);
            else if (opts.failAfter !== undefined) controller.error(opts.failAfter);
            else controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as unknown as typeof fetch;
  }

  async function run(trace: TraceSink, fetchImpl: typeof fetch, toolCalls: string[] = []) {
    const provider = new ChatCompletionsCompatibleProvider({
      id: "p",
      model: "m",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "sk-test-placeholder-0000000000000000",
      fetch: fetchImpl,
    });
    const lookup = tool({
      name: "lookup",
      description: "Look something up.",
      inputSchema: {
        type: "object",
        properties: { q: { type: "string" } },
        required: ["q"],
        additionalProperties: false,
      },
      execute: async (input) => {
        toolCalls.push((input as { q: string }).q);
        return { ok: true };
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(lookup),
      streaming: "required",
      trace,
    });
    return runtime.run(
      {
        id: "a",
        name: "A",
        model: "p",
        instructions: "Go",
        tools: ["lookup"],
        sandbox: { mode: "none" },
      },
      { input: "hi" },
      { onModelStreamEvent() {} },
    );
  }

  it("writes the same events in the same order as a bare FileTraceSink, and leaves no lock once run() settles", async () => {
    const bareFile = await tempFile("bare.json");
    const deferredFile = await tempFile("deferred.json");
    await run(new FileTraceSink(bareFile), sseFetch(40));
    const deferred = new DeferredTraceSink(new FileTraceSink(deferredFile));
    await run(deferred, sseFetch(40));
    expect(existsSync(`${deferredFile}.lock`)).toBe(false);
    const bareKinds = (await new FileTraceSink(bareFile).list()).map((e) => e.kind);
    const deferredKinds = (await new FileTraceSink(deferredFile).list()).map((e) => e.kind);
    expect(deferredKinds).toEqual(bareKinds);
    expect(deferredKinds.at(-1)).toBe("run.finished");
    expect(deferredKinds.filter((k) => k === "model.stream.delta")).toHaveLength(40);
    expect(
      (await readdir(path.dirname(deferredFile))).filter(
        (n) => n.endsWith(".tmp") || n.endsWith(".lock"),
      ),
    ).toEqual([]);
  });

  /** An inner sink that rejects the 5th model.stream.delta and records everything else. */
  function failingFifthDelta(boom: Error): TraceSink {
    let deltas = 0;
    return {
      record: (event) =>
        event.kind === "model.stream.delta" && (deltas += 1) === 5
          ? Promise.reject(boom)
          : undefined,
    };
  }

  it("fails the run on a failed chunk write, as the bare sink does, before any tool runs", async () => {
    for (const wrap of [false, true]) {
      const boom = new Error("trace write failed");
      const inner = failingFifthDelta(boom);
      const toolCalls: string[] = [];
      const trace = wrap ? new DeferredTraceSink(inner) : inner;
      await expect(run(trace, sseFetch(30, { toolCall: true }), toolCalls)).rejects.toBe(boom);
      expect(toolCalls).toEqual([]);
    }
  });

  it("keeps the trace error as the run's error when the provider then fails too, as the bare sink does", async () => {
    for (const wrap of [false, true]) {
      const boom = new Error("trace write failed");
      const trace = wrap ? new DeferredTraceSink(failingFifthDelta(boom)) : failingFifthDelta(boom);
      await expect(run(trace, sseFetch(30, { failAfter: new Error("socket reset") }))).rejects.toBe(
        boom,
      );
    }
  });
});
