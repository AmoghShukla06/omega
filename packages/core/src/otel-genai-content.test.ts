import { describe, expect, it } from "vitest";
import { agent, createOmega, tool } from "./framework.js";
import { encodeFutureAgiTrace } from "./futureagi-spans.js";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "./otel-attribute-allowlist.js";
import { resolveOtelEgressFromEnv, type OtelEgressOptions } from "./otel-egress.js";
import { closeDefaultTraceEgress, resolveDefaultTraceSinkDetail } from "./default-trace-sink.js";
import type { OtlpSpan } from "./otel-export.js";
import { functionModel } from "./testing/scripted-model.js";
import { registerTraceEventDetailConsumer, traceEventDetail, traceEventDetailWanted, withTraceEventDetail, type TraceEventDetail } from "./trace-detail.js";
import type { JsonObject, TraceEvent } from "./types.js";
import { CompositeTraceSink, InMemoryTraceSink } from "./tracing.js";

const SWITCH = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT";
const KEYS = ["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.system_instructions", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result"];
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
const spansOf = (body: string) => (JSON.parse(body) as Envelope).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
const attrs = (span: OtlpSpan) => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value]));
const textOf = (span: OtlpSpan, key: string): string => {
  const value = attrs(span)[key];
  expect(value, key).toHaveProperty("stringValue");
  return (value as { stringValue: string }).stringValue;
};
const chatOf = (spans: OtlpSpan[]) => spans.find((span) => span.name.startsWith("chat "))!;
const toolOf = (spans: OtlpSpan[]) => spans.find((span) => span.name.startsWith("execute_tool "))!;

function capture(value: string | undefined, overrides: Partial<OtelEgressOptions> = {}) {
  const bodies: string[] = [];
  const sink = resolveOtelEgressFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", [SWITCH]: value }, {
    flushOnExit: false, flushIntervalMs: 60_000,
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response("{}", { status: 200 }); },
    ...overrides
  })!;
  return { sink, bodies };
}

function fixture(value = "hello", details: { request?: TraceEventDetail; response?: TraceEventDetail; start?: TraceEventDetail; finish?: TraceEventDetail } = {}) {
  let sequence = 0;
  const event = (kind: TraceEvent["kind"], data: JsonObject = {}, detail: TraceEventDetail = {}): TraceEvent => {
    const recorded = withTraceEventDetail({ id: `content-${sequence}`, kind, data, runId: "content-run", traceId: "content-trace",
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, sequence++)).toISOString() }, () => detail);
    // Synthetic fixtures supply details explicitly; real runtime tests exercise capture admission.
    if (traceEventDetail(recorded) === undefined) {
      const release = registerTraceEventDetailConsumer();
      try { withTraceEventDetail(recorded, () => detail); } finally { release(); }
    }
    return recorded;
  };
  return [
    event("run.started", { agentId: "fixture" }),
    event("model.requested", { model: "fixture", turn: 0 }, details.request ?? { messages: [
      { role: "system", content: value }, { role: "user", content: value }
    ] }),
    event("model.responded", { turn: 0 }, details.response ?? { response: { content: value } }),
    event("tool.started", { name: "lookup", callId: "call" }, details.start ?? { arguments: { value } }),
    event("tool.finished", { name: "lookup", callId: "call", ok: true }, details.finish ?? { result: { value } }),
    event("run.finished")
  ];
}

async function exportFixture(value = "hello", details: Parameters<typeof fixture>[1] = {}) {
  const { sink, bodies } = capture("true");
  try {
    const events = fixture(value, details);
    for (const event of events) sink.record(event);
    await sink.flush();
    return bodies.flatMap(spansOf);
  } finally { sink.close(); }
}

function expectNoContent(spans: OtlpSpan[]) {
  for (const span of spans) {
    for (const key of KEYS) expect(Object.hasOwn(attrs(span), key), key).toBe(false);
    for (const event of span.events ?? []) for (const { key } of event.attributes) expect(KEYS).not.toContain(key);
  }
}

describe("opt-in OTLP GenAI message content", () => {
  it("exports a runtime run's chat input/output and tool arguments/result with the switch on", async () => {
    const wanted = traceEventDetailWanted();
    const { sink, bodies } = capture("true");
    try {
      const lookup = tool({ name: "lookup", description: "Look up a value.", inputSchema: { value: "string" }, execute: () => ({ found: "result" }) });
      let calls = 0;
      const model = functionModel({ id: "fixture", respond: () => calls++ === 0
        ? { content: "checking", toolCalls: [{ id: "call", name: "lookup", arguments: { value: "hello" } }] }
        : { content: "done" } });
      const assistant = agent({ id: "fixture", name: "Fixture", model: model.id, instructions: "Answer carefully.", memory: false, tools: [lookup] });
      await createOmega({ providers: [model], agents: [assistant], trace: sink }).run("hello");
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      const chats = spans.filter((span) => span.name.startsWith("chat "));
      expect(chats).toHaveLength(2);
      expect(JSON.parse(textOf(chats[0]!, KEYS[0]!))).toContainEqual({ role: "user", parts: [{ type: "text", content: "hello" }] });
      expect(JSON.parse(textOf(chats[0]!, KEYS[2]!))).toContainEqual({ type: "text", content: expect.stringContaining("Answer carefully.") });
      expect(JSON.parse(textOf(chats[1]!, KEYS[1]!))).toEqual([{ role: "assistant", parts: [{ type: "text", content: "done" }] }]);
      expect(JSON.parse(textOf(toolOf(spans), KEYS[3]!))).toEqual({ value: "hello" });
      expect(JSON.parse(textOf(toolOf(spans), KEYS[4]!))).toEqual({ found: "result" });
    } finally { sink.close(); }
    expect(traceEventDetailWanted()).toBe(wanted);
  });

  it("maps system instructions, text parts and tool call/response parts without media bytes", async () => {
    const call = { id: "call", name: "lookup", arguments: { value: "hello" } };
    const spans = await exportFixture("hello", {
      request: { messages: [
        { role: "system", content: "system" },
        { role: "user", content: [{ type: "text", text: "question" }, { type: "image", data: "PRIVATE_MEDIA_BYTES" }] },
        { role: "assistant", content: "checking", toolCalls: [call] },
        { role: "tool", toolCallId: "call", content: "result" }
      ] },
      response: { response: { content: "checking", toolCalls: [call] } }
    });
    const chat = chatOf(spans);
    expect(JSON.parse(textOf(chat, KEYS[2]!))).toEqual([{ type: "text", content: "system" }]);
    const input = JSON.parse(textOf(chat, KEYS[0]!));
    expect(input).toEqual([
      { role: "user", parts: [{ type: "text", content: "question" }, { type: "text", content: "[image]" }] },
      { role: "assistant", parts: [{ type: "text", content: "checking" }, { type: "tool_call", ...call }] },
      { role: "tool", parts: [{ type: "tool_call_response", id: "call", response: "result" }] }
    ]);
    expect(JSON.parse(textOf(chat, KEYS[1]!))).toEqual([{ role: "assistant", parts: [{ type: "text", content: "checking" }, { type: "tool_call", ...call }] }]);
    expect(JSON.stringify(spans)).not.toContain("PRIVATE_MEDIA_BYTES");
  });

  it("redacts secret-shaped content in every captured attribute", async () => {
    const secret = "sk" + "-test-" + "F".repeat(24);
    const spans = await exportFixture(`visible ${secret}`);
    for (const key of KEYS) {
      const value = textOf(key.startsWith("gen_ai.tool.") ? toolOf(spans) : chatOf(spans), key);
      expect(value).toContain("visible");
      expect(value).toContain("[redacted]");
      expect(value).not.toContain(secret);
    }
  });

  it("redacts secret-named fields in structured tools and JSON carried inside message text", async () => {
    const spans = await exportFixture('{"password":"private phrase"}', {
      start: { arguments: { password: "tool phrase", ordinary: "keep" } },
      finish: { result: { nested: { apiKey: "result phrase" } } }
    });
    expect(JSON.parse(textOf(toolOf(spans), KEYS[3]!))).toEqual({ password: "[redacted]", ordinary: "keep" });
    expect(JSON.parse(textOf(toolOf(spans), KEYS[4]!))).toEqual({ nested: { apiKey: "[redacted]" } });
    for (const key of KEYS.slice(0, 3)) {
      expect(textOf(chatOf(spans), key)).toContain("[redacted]");
      expect(textOf(chatOf(spans), key)).not.toContain("private phrase");
    }
  });

  it("redacts event payload fields before rendering system, input and output parts", async () => {
    const part = { type: "event", name: "audit", payload: { nested: { password: "private phrase" }, ordinary: "kept" } } as const;
    const spans = await exportFixture("hello", {
      request: { messages: [
        { role: "system", content: [part] }, { role: "user", content: [part] },
        { role: "tool", toolCallId: "call", content: [part] }
      ] },
      response: { response: { content: [part] } }
    });
    for (const key of KEYS.slice(0, 3)) {
      const text = textOf(chatOf(spans), key);
      expect(() => JSON.parse(text)).not.toThrow();
      expect(text).toContain("audit:");
      expect(text).toContain("kept");
      expect(text).toContain("[redacted]");
      expect(text).not.toContain("private phrase");
    }
    expect(part.payload.nested.password).toBe("private phrase");
  });

  it("redacts each JSON tool response part before joining it with media placeholders", async () => {
    const spans = await exportFixture("hello", { request: { messages: [{
      role: "tool", toolCallId: "call", content: [
        { type: "text", text: '{"password":"private phrase","ordinary":"kept"}' },
        { type: "image", data: "PRIVATE_MEDIA_BYTES" }
      ]
    }] } });
    const text = textOf(chatOf(spans), KEYS[0]!);
    const response = JSON.parse(text)[0].parts[0].response;
    expect(response).toContain("kept");
    expect(response).toContain("[image]");
    expect(response).toContain("[redacted]");
    expect(text).not.toContain("private phrase");
    expect(text).not.toContain("PRIVATE_MEDIA_BYTES");
  });

  it("fails closed for oversized JSON text before exporting any truncated prefix", async () => {
    const value = " \n" + JSON.stringify({ password: "private phrase", padding: "x".repeat(270_000) });
    const spans = await exportFixture(value);
    for (const key of KEYS) {
      const text = textOf(key.startsWith("gen_ai.tool.") ? toolOf(spans) : chatOf(spans), key);
      expect(() => JSON.parse(text)).not.toThrow();
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16 * 1024);
      expect(text).toContain("[redacted");
      expect(text).not.toContain("private phrase");
    }
  });

  it("serializes valid JSON after redacting Authorization text in every content attribute", async () => {
    const spans = await exportFixture("Authorization: Bearer abc");
    for (const key of KEYS) {
      const text = textOf(key.startsWith("gen_ai.tool.") ? toolOf(spans) : chatOf(spans), key);
      expect(() => JSON.parse(text)).not.toThrow();
      expect(text).toContain("Authorization: Bearer [redacted]");
      expect(text).not.toContain("abc");
    }
  });

  it("does not retain details for a local-only runtime while an unrelated OTLP sink captures content", async () => {
    const { sink, bodies } = capture("true");
    const local = new InMemoryTraceSink();
    try {
      const lookup = tool({ name: "lookup", description: "Look up a value.", inputSchema: {}, execute: () => ({ found: "local tool result" }) });
      let calls = 0;
      const model = functionModel({ id: "local", respond: () => calls++ === 0
        ? { content: "checking", toolCalls: [{ id: "call", name: "lookup", arguments: {} }] }
        : { content: "local answer" } });
      const assistant = agent({ id: "local", name: "Local", model: model.id, memory: false, tools: [lookup] });
      await createOmega({ providers: [model], agents: [assistant], trace: local, autoTracing: false }).run("local prompt");
      expect(local.events.some((event) => event.kind === "model.requested")).toBe(true);
      expect(local.events.some((event) => event.kind === "tool.finished")).toBe(true);
      for (const event of local.events) expect(traceEventDetail(event), event.kind).toBeUndefined();
      sink.close();
      for (const event of local.events) expect(traceEventDetail(event), event.kind).toBeUndefined();
      expect(bodies).toEqual([]);
    } finally { sink.close(); }
  });

  it("keeps capture scoped to routed runs across a mid-run flush and retires it at completion", async () => {
    const { sink } = capture("true");
    const local = new InMemoryTraceSink();
    const route = new CompositeTraceSink([local, sink]);
    const base: TraceEvent = { id: "scope-start", kind: "run.started", runId: "scope-run", traceId: "scope-trace",
      timestamp: "2026-01-01T00:00:00.000Z", data: {} };
    let builds = 0;
    const detail = (runId: string) => withTraceEventDetail({ ...base, id: `scope-${runId}`, kind: "model.requested", runId }, () => {
      builds += 1;
      return { messages: [{ role: "user", content: "scoped prompt" }] };
    });
    try {
      await route.record(base);
      await sink.flush();
      expect(traceEventDetail(detail("other-run"))).toBeUndefined();
      expect(builds).toBe(0);
      const requested = detail(base.runId);
      expect(traceEventDetail(requested)?.messages?.[0]?.content).toBe("scoped prompt");
      expect(builds).toBe(1);
      await route.record(requested);
      await route.record({ ...base, id: "scope-end", kind: "run.finished" });
      expect(traceEventDetail(detail(base.runId))).toBeUndefined();
      expect(builds).toBe(1);
      await sink.flush();
      expect(traceEventDetail(requested)).toBeUndefined();
    } finally { sink.close(); }
  });

  it.each(["ASCII", "UTF-8"])("caps 40 KiB %s content at 16 KiB per attribute with a visible marker and valid JSON", async (encoding) => {
    const value = encoding === "ASCII" ? "x".repeat(40 * 1024) : "\u{1f680}".repeat(10 * 1024);
    expect(Buffer.byteLength(value)).toBe(40 * 1024);
    const spans = await exportFixture(value);
    for (const key of KEYS) {
      const encoded = textOf(key.startsWith("gen_ai.tool.") ? toolOf(spans) : chatOf(spans), key);
      expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(16 * 1024);
      expect(encoded).toContain("[truncated]");
      expect(encoded).not.toContain("�");
      expect(() => JSON.parse(encoded)).not.toThrow();
    }
    expect(JSON.parse(textOf(chatOf(spans), KEYS[0]!))[0]).toMatchObject({ role: "user", parts: [{ type: "text", content: expect.stringContaining("[truncated]") }] });
  });

  // Deliberately strict opt-in: no trimming or case-folding, even for "TRUE ".
  it.each(["unset", "false", "TRUE ", "true ", "1", ""])("CONTROL: switch %s exports no content even when another consumer captured details", async (setting) => {
    const release = registerTraceEventDetailConsumer();
    const { sink, bodies } = capture(setting === "unset" ? undefined : setting);
    try {
      const events = fixture("private content");
      expect(traceEventDetail(events[1]!)?.messages).toBeDefined();
      for (const event of events) sink.record(event);
      await sink.flush();
      expectNoContent(bodies.flatMap(spansOf));
      expect(JSON.stringify(bodies)).not.toContain("private content");
    } finally { sink.close(); release(); }
  });

  it("CONTROL: unset switch does not register a detail consumer", () => {
    const wanted = traceEventDetailWanted();
    const { sink } = capture(undefined);
    try { expect(traceEventDetailWanted()).toBe(wanted); } finally { sink.close(); }
  });

  it("CONTROL: custom encoders do not acquire the OTLP detail consumer", () => {
    const wanted = traceEventDetailWanted();
    const { sink } = capture("true", { encodeTrace: () => [] });
    try { expect(traceEventDetailWanted()).toBe(wanted); } finally { sink.close(); }
  });

  it("CONTROL: absent details do not produce empty content attributes", async () => {
    const spans = await exportFixture("hello", { request: {}, response: {}, start: {}, finish: {} });
    expectNoContent(spans);
  });

  it("exports null tool results and redacted tool errors without inventing model output", async () => {
    const nullSpans = await exportFixture("hello", { finish: { result: null } });
    expect(JSON.parse(textOf(toolOf(nullSpans), KEYS[4]!))).toBeNull();
    const secret = "sk" + "-test-" + "F".repeat(24);
    const errorSpans = await exportFixture("hello", { response: {}, finish: { error: `failure ${secret}` } });
    expect(textOf(toolOf(errorSpans), KEYS[4]!)).toContain("[redacted]");
    expect(textOf(toolOf(errorSpans), KEYS[4]!)).not.toContain(secret);
    expect(Object.hasOwn(attrs(chatOf(errorSpans)), KEYS[1]!)).toBe(false);
  });

  it.each(["true", "false"])("CONTROL: event data cannot inject content keys with switch %s", async (setting) => {
    const { sink, bodies } = capture(setting);
    try {
      const events = fixture("unused", { request: {}, response: {}, start: {}, finish: {} });
      const injected = Object.fromEntries(KEYS.map((key) => [key, "unredacted payload"]));
      const poisoned = events.map((event) => ({ ...event, data: { ...event.data, ...injected } }));
      poisoned.splice(1, 0, { ...poisoned[0]!, id: "point", kind: "memory.recalled", data: injected });
      for (const event of poisoned) sink.record(event);
      await sink.flush();
      expectNoContent(bodies.flatMap(spansOf));
      expect(JSON.stringify(bodies)).not.toContain("unredacted payload");
    } finally { sink.close(); }
  });

  it("CONTROL: content still obeys an explicit attribute allowlist", async () => {
    const { sink, bodies } = capture("true", { attributeAllowlist: new Set(["gen_ai.operation.name"]) });
    try {
      for (const event of fixture()) sink.record(event);
      await sink.flush();
      expectNoContent(bodies.flatMap(spansOf));
    } finally { sink.close(); }
  });

  it("CONTROL: Future AGI content capture remains independent and shared details survive OTLP flush", async () => {
    const release = registerTraceEventDetailConsumer();
    const { sink, bodies } = capture("true");
    try {
      const events = fixture();
      const before = encodeFutureAgiTrace(events, { captureContent: true });
      const off = encodeFutureAgiTrace(events, { captureContent: false });
      for (const event of events) sink.record(event);
      await sink.flush();
      expect(encodeFutureAgiTrace(events, { captureContent: true })).toEqual(before);
      expect(encodeFutureAgiTrace(events, { captureContent: false })).toEqual(off);
      const fiSpans = before.flatMap(({ body }) => spansOf(body));
      expectNoContent(fiSpans);
      expect(textOf(chatOf(fiSpans), "input.value")).toContain("hello");
      expectNoContent(off.flatMap(({ body }) => spansOf(body)));
      expect(bodies.length).toBeGreaterThan(0);
    } finally { sink.close(); release(); }
  });

  it("registers only while enabled and releases exclusive details after export or drop", async () => {
    const wanted = traceEventDetailWanted();
    const { sink } = capture("true");
    try {
      expect(traceEventDetailWanted()).toBe(true);
      const events = fixture();
      for (const event of events) sink.record(event);
      await sink.flush();
      if (!wanted) expect(traceEventDetail(events[1]!)).toBeUndefined();
      const buffered = fixture();
      sink.record(buffered[1]!);
      sink.close();
      sink.close();
      if (!wanted) expect(traceEventDetail(buffered[1]!)).toBeUndefined();
    } finally { sink.close(); }
    expect(traceEventDetailWanted()).toBe(wanted);
  });

  it("allows every opt-in semantic content key through the default allowlist", () => {
    for (const key of KEYS) expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key), key).toBe(true);
  });
});

describe("the default sink keeps the content switch apart", () => {
  it.each([["on then off", "true", "false"], ["off then on", "false", "true"]] as const)(
    "%s for the same collector gives two egress sinks", async (_order, first, second) => {
      const base = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:9/v1/traces", OMEGA_OTEL_FLUSH_MS: "60000" };
      try {
        const a = resolveDefaultTraceSinkDetail({ ...base, [SWITCH]: first }).egress;
        const b = resolveDefaultTraceSinkDetail({ ...base, [SWITCH]: second }).egress;
        expect(a).toBeDefined(); expect(b).toBeDefined();
        expect(a).not.toBe(b);
      } finally { await closeDefaultTraceEgress(); }
    });
});

describe("captured tool arguments are read as an own field", () => {
  it("PPOLL: arguments only Object.prototype holds are not exported", async () => {
    // ownField keeps a field an Object.create base holds (the caller's own prototype chain); only Object.prototype is foreign.
    const proto = Object.prototype as { arguments?: unknown };
    Object.defineProperty(Object.prototype, "arguments", { value: { leaked: "prototype" }, configurable: true, writable: true, enumerable: false });
    let spans: OtlpSpan[];
    try { spans = await exportFixture("hello", { start: {} as TraceEventDetail }); } finally { delete proto.arguments; }
    expect(Object.hasOwn(attrs(toolOf(spans)), "gen_ai.tool.call.arguments")).toBe(false);
  });
});

describe("deeply nested JSON message text fails closed", () => {
  it("never exports a password from in-budget JSON text nested past the redactor's depth", async () => {
    const text = `{"password":"violet river pebble","nested":${"[".repeat(100_000)}${"]".repeat(100_000)}}`;
    const spans = await exportFixture(text);
    expect(JSON.stringify(spans)).not.toContain("violet river pebble");
  });
});

describe("OTLP GenAI content: the process's own credential values", () => {
  it("masks a credential value a tool printed as bare text, as the Future AGI exporter does", async () => {
    const own = ["Zq8fake", "0fake0fake0"].join("");
    const previous = process.env.COHERE_API_KEY;
    process.env.COHERE_API_KEY = own;
    try {
      const spans = await exportFixture("hello", { finish: { result: `printenv says ${own}` }, start: { arguments: { command: `echo ${own}` } } });
      const tool = toolOf(spans);
      expect(textOf(tool, "gen_ai.tool.call.result")).not.toContain(own);
      expect(textOf(tool, "gen_ai.tool.call.arguments")).not.toContain(own);
    } finally {
      if (previous === undefined) delete process.env.COHERE_API_KEY; else process.env.COHERE_API_KEY = previous;
    }
  });
});
