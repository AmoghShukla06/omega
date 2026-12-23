import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OTEL_SPAN_ATTRIBUTE_ALLOWLIST,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  toOpenTelemetryGenAISpans,
  traceEvent,
  type AgentSpec,
  type ToolCall,
  type ToolResult,
  type TraceEvent,
} from "./index.js";
import { dispatchToolCalls } from "./tool-dispatch.js";
import { inToolBatchScope, toolBatchId } from "./tool-batch-trace.js";
import { scriptedModel } from "./testing/scripted-model.js";

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A read-only lookup whose calls finish in reverse plan order, and a write that runs alone. */
function tools(finishOrder: string[]) {
  const gates = new Map<string, ReturnType<typeof deferred>>();
  const started: string[] = [];
  const gate = (id: string) => {
    const existing = gates.get(id);
    if (existing !== undefined) return existing;
    const created = deferred();
    gates.set(id, created);
    return created;
  };
  const registry = new ToolRegistry()
    .register(
      defineTool({
        name: "lookup",
        description: "Look one key up.",
        inputSchema: { type: "object", properties: { key: { type: "string" } } },
        annotations: { readOnly: true, approval: { mode: "never" } },
        execute: async (input: { key?: string }) => {
          const key = String(input.key);
          started.push(key);
          await gate(key).promise;
          finishOrder.push(key);
          return { key };
        },
      }),
    )
    .register(
      defineTool({
        name: "save",
        description: "Save a note.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: false, approval: { mode: "never" } },
        execute: () => {
          finishOrder.push("save");
          return { saved: true };
        },
      }),
    );
  return { registry, gate, started };
}

async function run(calls: ToolCall[], toolConcurrency: number) {
  const finishOrder: string[] = [];
  const { registry, gate, started } = tools(finishOrder);
  const provider = scriptedModel({
    id: "batch-trace",
    turns: [{ content: "", toolCalls: calls }, "Done."],
  });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    autoTracing: false,
    providers: new ProviderRegistry().register(provider),
    tools: registry,
    trace,
  });
  const agent: AgentSpec = {
    id: "batcher",
    name: "Batcher",
    instructions: "Run the supplied tool plan.",
    model: provider.id,
    tools: ["lookup", "save"],
    sandbox: { mode: "none" },
    toolConcurrency,
  };
  const lookups = calls
    .filter((call) => call.name === "lookup")
    .map((call) => String(call.arguments.key));
  const pending = runtime.run(agent, { input: "go" });
  // Once the started lookups stop growing (a batch is in flight), release them last first.
  const release = async () => {
    const released = new Set<string>();
    let seen = -1;
    while (released.size < lookups.length) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const waiting = started.filter((key) => !released.has(key));
      if (waiting.length === 0 || started.length !== seen) {
        seen = started.length;
        continue;
      }
      for (const key of waiting.reverse()) {
        released.add(key);
        gate(key).resolve();
      }
    }
  };
  if (toolConcurrency > 1) await release();
  else for (const key of lookups) gate(key).resolve();
  const output = await pending;
  return { output, trace, finishOrder };
}

const lookup = (id: string): ToolCall => ({ id, name: "lookup", arguments: { key: id } });
const save = (id: string): ToolCall => ({ id, name: "save", arguments: {} });
const toolEvents = (events: readonly TraceEvent[]) =>
  events.filter((event) => event.kind === "tool.started" || event.kind === "tool.finished");
const slotOf = (data: Record<string, unknown> | undefined) => ({
  batchId: data?.batchId,
  lane: data?.lane,
});

describe("tool batch trace fields", () => {
  it("gives every call of a 4-call parallel batch one batchId and its plan position as lane", async () => {
    const calls = ["a", "b", "c", "d"].map(lookup);
    const { output, trace, finishOrder } = await run(calls, 4);

    // The calls finished last first, so lane follows the model's order, not completion order.
    expect(finishOrder).toEqual(["d", "c", "b", "a"]);
    const events = toolEvents(trace.events);
    expect(events).toHaveLength(8);
    for (const [lane, call] of calls.entries()) {
      const started = events.find(
        (event) => event.kind === "tool.started" && event.data.callId === call.id,
      );
      const finished = events.find(
        (event) => event.kind === "tool.finished" && event.data.callId === call.id,
      );
      expect(slotOf(started?.data)).toEqual({ batchId: "turn-0.call-0", lane });
      expect(slotOf(finished?.data)).toEqual({ batchId: "turn-0.call-0", lane });
    }
    expect(new Set(events.map((event) => event.data.batchId))).toEqual(new Set(["turn-0.call-0"]));

    // The results the run returns carry the same fields, in plan order.
    expect(
      output.toolResults.map((result: ToolResult) => [result.id, slotOf(result.metadata)]),
    ).toEqual(calls.map((call, lane) => [call.id, { batchId: "turn-0.call-0", lane }]));
  });

  it("names the same plan with the same ids on every run", async () => {
    const calls = ["a", "b", "c", "d"].map(lookup);
    const first = await run(calls, 4);
    const second = await run(calls, 4);
    const slots = (events: readonly TraceEvent[]) =>
      toolEvents(events)
        .map((event) => [event.kind, event.data.callId, event.data.batchId, event.data.lane])
        .sort();
    expect(slots(second.trace.events)).toEqual(slots(first.trace.events));
  });

  it("leaves serial calls unchanged: no fields at concurrency 1", async () => {
    const calls = ["a", "b", "c", "d"].map(lookup);
    const { output, trace } = await run(calls, 1);
    const events = toolEvents(trace.events);
    expect(events).toHaveLength(8);
    for (const event of events) {
      expect(Object.hasOwn(event.data, "batchId")).toBe(false);
      expect(Object.hasOwn(event.data, "lane")).toBe(false);
    }
    for (const result of output.toolResults) {
      expect(Object.hasOwn(result.metadata ?? {}, "batchId")).toBe(false);
      expect(Object.hasOwn(result.metadata ?? {}, "lane")).toBe(false);
    }
  });

  it("splits batches at a serial call and gives the serial call no fields", async () => {
    const calls = [lookup("a"), lookup("b"), save("w"), lookup("c"), lookup("d")];
    const { trace } = await run(calls, 4);
    const started = (id: string) =>
      slotOf(
        trace.events.find((event) => event.kind === "tool.started" && event.data.callId === id)
          ?.data,
      );
    expect(started("a")).toEqual({ batchId: "turn-0.call-0", lane: 0 });
    expect(started("b")).toEqual({ batchId: "turn-0.call-0", lane: 1 });
    expect(started("w")).toEqual({ batchId: undefined, lane: undefined });
    expect(started("c")).toEqual({ batchId: "turn-0.call-3", lane: 0 });
    expect(started("d")).toEqual({ batchId: "turn-0.call-3", lane: 1 });
    const finishedW = trace.events.find(
      (event) => event.kind === "tool.finished" && event.data.callId === "w",
    );
    expect(Object.hasOwn(finishedW?.data ?? {}, "batchId")).toBe(false);
  });

  it("puts batch_id and lane on the exported tool spans, and keeps them on the OTLP allowlist", async () => {
    const calls = ["a", "b", "c", "d"].map(lookup);
    const { trace } = await run(calls, 4);
    const spans = toOpenTelemetryGenAISpans(trace.events).filter(
      (span) => span.attributes["gen_ai.operation.name"] === "execute_tool",
    );
    expect(
      spans
        .map((span) => [
          span.attributes["omega.tool.call_id"],
          span.attributes["omega.tool.batch_id"],
          span.attributes["omega.tool.lane"],
        ])
        .sort(),
    ).toEqual(calls.map((call, lane) => [call.id, "turn-0.call-0", lane]));
    expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has("omega.tool.batch_id")).toBe(true);
    expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has("omega.tool.lane")).toBe(true);
  });

  it("stamps only the scope's run and only tool.started and tool.finished", async () => {
    const recorded: TraceEvent[] = [];
    await inToolBatchScope({ runId: "run_outer", turn: 2 }, dispatchToolCalls)(["x", "y"], {
      concurrency: 2,
      isSerial: () => false,
      execute: async (call) => {
        recorded.push(traceEvent("trace_1", "run_outer", "tool.started", { callId: call }));
        recorded.push(
          traceEvent("trace_1", "run_outer", "tool.approval.requested", { callId: call }),
        );
        // A nested run inside the call keeps its own events unnamed.
        recorded.push(
          traceEvent("trace_1", "run_nested", "tool.started", { callId: `${call}-nested` }),
        );
        return call;
      },
    });
    expect(
      recorded.map((event) => [
        event.runId,
        event.kind,
        event.data.callId,
        event.data.batchId,
        event.data.lane,
      ]),
    ).toEqual([
      ["run_outer", "tool.started", "x", toolBatchId(2, 0), 0],
      ["run_outer", "tool.approval.requested", "x", undefined, undefined],
      ["run_nested", "tool.started", "x-nested", undefined, undefined],
      ["run_outer", "tool.started", "y", toolBatchId(2, 0), 1],
      ["run_outer", "tool.approval.requested", "y", undefined, undefined],
      ["run_nested", "tool.started", "y-nested", undefined, undefined],
    ]);
  });

  it("names a batch member that is refused without running, in its plan position", async () => {
    const calls = ["a", "b", "c", "d"].map(lookup);
    const ran: string[] = [];
    const registry = new ToolRegistry().register(
      defineTool({
        name: "lookup",
        description: "Look one key up.",
        inputSchema: { type: "object", properties: { key: { type: "string" } } },
        annotations: { readOnly: true, approval: { mode: "never" } },
        execute: (input: { key?: string }) => {
          ran.push(String(input.key));
          return { key: input.key };
        },
      }),
    );
    const provider = scriptedModel({
      id: "batch-trace-capped",
      turns: [{ content: "", toolCalls: calls }, "Done."],
    });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      autoTracing: false,
      providers: new ProviderRegistry().register(provider),
      tools: registry,
      trace,
    });
    const output = await runtime.run(
      {
        id: "capped",
        name: "Capped",
        instructions: "Run the supplied tool plan.",
        model: provider.id,
        tools: ["lookup"],
        sandbox: { mode: "none" },
        toolConcurrency: 4,
      },
      { input: "go" },
      { maxToolCalls: 2 },
    );

    expect(ran.sort()).toEqual(["a", "b"]);
    expect(
      output.toolResults.map((result: ToolResult) => [
        result.id,
        result.ok,
        result.metadata?.runtimeToolCallBudgetDenied === true,
        slotOf(result.metadata),
      ]),
    ).toEqual(
      calls.map((call, lane) => [call.id, lane < 2, lane >= 2, { batchId: "turn-0.call-0", lane }]),
    );
    for (const [lane, call] of calls.entries()) {
      const finished = trace.events.find(
        (event) => event.kind === "tool.finished" && event.data.callId === call.id,
      );
      expect(slotOf(finished?.data)).toEqual({ batchId: "turn-0.call-0", lane });
    }
  });

  it("does not name a dispatch that runs outside a scope", async () => {
    const recorded: TraceEvent[] = [];
    await dispatchToolCalls(["x", "y"], {
      concurrency: 2,
      isSerial: () => false,
      execute: async (call) => {
        recorded.push(traceEvent("trace_1", "run_outer", "tool.started", { callId: call }));
        return call;
      },
    });
    expect(
      recorded.every(
        (event) => !Object.hasOwn(event.data, "batchId") && !Object.hasOwn(event.data, "lane"),
      ),
    ).toBe(true);
  });
});
