import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OmegaFinalResponseRequiredError, OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { createSpendBudgetedModelProvider } from "./spend-budget.js";
import { collectModelStream } from "./streaming.js";
import { AGENT, REQUEST, ledger, reply, toolReply, wire } from "./t0-replay.fixture.js";

function tools(effects: string[]) {
  return new ToolRegistry({ validateInput: true }).register({ name: "effect", description: "Record a bounded fixture value.",
    inputSchema: { type: "object", properties: { value: { type: "string", maxLength: 16 } }, required: ["value"], additionalProperties: false },
    execute: (input) => { effects.push(String(input.value)); return { ok: true }; }
  });
}
function makeRun(responses: Array<() => Response>, options: { maxTurns?: number } = {}) {
  const fixture = wire(responses);
  const { value, events } = ledger();
  const effects: string[] = [];
  const trace = new InMemoryTraceSink();
  const provider = createSpendBudgetedModelProvider(fixture.provider, value);
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: tools(effects), trace, maxTurns: options.maxTurns ?? 3, streaming: "off" });
  return { ...fixture, value, events, effects, trace, runtime };
}

describe("T0 R5 invalid and truncated completion replay", () => {
  for (const variant of ["empty", "reasoning-only"] as const) {
    it(`R5 ${variant} length completion never becomes success or unbounded continuation`, async () => {
      const payload = reply("", "length", variant === "reasoning-only" ? { reasoning_content: "fixture internal reasoning" } : {});
      const f = makeRun(Array.from({ length: 5 }, () => () => Response.json(payload)));
      await expect(f.runtime.run(AGENT, { input: "effect", sessionId: "empty" })).rejects.toBeInstanceOf(OmegaFinalResponseRequiredError);
      expect(f.bodies.length).toBeGreaterThan(0);
      expect(f.bodies.length).toBeLessThanOrEqual(3);
      expect(f.effects).toEqual([]);
      expect(f.value.snapshot().totalTokens).toBe(15 * f.bodies.length);
    });
  }

  it("R5 visible length completion is explicitly truncated in result and terminal trace", async () => {
    const f = makeRun([() => Response.json(reply("partial answer", "length"))], { maxTurns: 1 });
    const result = await f.runtime.run(AGENT, { input: "answer", sessionId: "length" });
    expect(result.metadata?.outputTruncated).toBe(true);
    expect(f.trace.events.find((event) => event.kind === "run.finished")?.data?.outputTruncated).toBe(true);
    expect(f.value.snapshot().totalTokens).toBe(15);
  });

  for (const args of ['{"value":', '[]', '"scalar"']) {
    it(`R5 malformed arguments ${args} are not dispatched; repaired fixture executes once`, async () => {
      const f = makeRun([() => Response.json(toolReply(args)), () => Response.json(toolReply()), () => Response.json(reply())]);
      const result = await f.runtime.run(AGENT, { input: "effect", sessionId: "repair" });
      expect(f.effects).toEqual(["ok"]);
      expect(result.toolResults.some((entry) => !entry.ok)).toBe(true);
      expect(f.value.snapshot().totalTokens).toBe(45);
    });
  }

  it("R5 unknown tool cannot execute a known effect", async () => {
    const f = makeRun([() => Response.json(toolReply('{}', 'not-registered')), () => Response.json(reply())]);
    const result = await f.runtime.run(AGENT, { input: "effect", sessionId: "unknown" });
    expect(f.effects).toEqual([]);
    expect(result.toolResults.some((entry) => !entry.ok)).toBe(true);
    expect(f.bodies).toHaveLength(2);
  });

  it("R5 duplicate tool IDs do not make a malformed call execute alongside its repaired call", async () => {
    const payload = reply("", "tool_calls", { tool_calls: [
      { id: "same-id", type: "function", function: { name: "effect", arguments: '{"value":' } },
      { id: "same-id", type: "function", function: { name: "effect", arguments: '{"value":"ok"}' } }
    ] });
    const f = makeRun([() => Response.json(payload), () => Response.json(reply())]);
    await f.runtime.run(AGENT, { input: "effect", sessionId: "duplicate" });
    expect(f.effects).toEqual(["ok"]);
  });

  it("R5 oversized arguments exceeding the declared schema never reach the effect", async () => {
    const f = makeRun([() => Response.json(toolReply(JSON.stringify({ value: "x".repeat(1024) }))), () => Response.json(reply())]);
    const result = await f.runtime.run(AGENT, { input: "effect", sessionId: "oversize" });
    expect(f.effects).toEqual([]);
    expect(result.toolResults.some((entry) => !entry.ok)).toBe(true);
  });

  it("R5 byte-split UTF8 remains exact through the real SSE decoder", async () => {
    const text = "café 世界";
    const bytes = new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    const f = wire([() => new Response(new ReadableStream({ start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } }), { headers: { "content-type": "text/event-stream" } })]);
    expect((await collectModelStream(f.provider.stream(REQUEST))).content).toBe(text);
    expect(f.bodies).toHaveLength(1);
  });

  it("R5 adapter preserves hashable raw payload and token usage on a truncated reply", async () => {
    const payload = reply("cut", "length");
    const f = wire([() => Response.json(payload)]);
    const response = await f.provider.generate(REQUEST);
    const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    expect(hash(response.raw)).toBe(hash(payload));
    expect(response.usage?.totalTokens).toBe(15);
  });
});
