import { describe, expect, it, vi } from "vitest";
import { A2AHttpClient } from "./a2a-client.js";
import { agent, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "./framework.js";
import { McpHttpClient } from "./mcp.js";
import { importOpenApiTools } from "./openapi.js";
import { OtelEgressSink } from "./otel-egress.js";
import type { OtlpSpan } from "./otel-export.js";
import { functionModel } from "./testing/scripted-model.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT = "00f067aa0ba902b7";
const STATE = "rojo=1,congo=2";
type Span = OtlpSpan & { readonly traceState?: string };
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }> };
type Sent = { readonly url: string; readonly method: string; readonly headers: Headers };

// One fake endpoint for every client: it records what was sent and answers a JSON-RPC success, or what `answer` returns.
function endpoint(answer?: (index: number, url: string) => Response | undefined) {
  const sent: Sent[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    sent.push({ url: String(url), method: init?.method ?? "GET", headers: new Headers(init?.headers) });
    return answer?.(sent.length - 1, String(url)) ??
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { sent, fetchImpl };
}
const redirectTo = (location: string) => new Response(null, { status: 307, headers: { location } });

const OPENAPI: JsonObject = {
  openapi: "3.0.0", info: { title: "Orders", version: "1" }, servers: [{ url: "http://api.invalid" }],
  paths: { "/orders": { get: { operationId: "listOrders", responses: { "200": { description: "ok" } } } } }
};

type Call = (fetchImpl: typeof fetch, context: ToolExecutionContext) => Promise<unknown>;
const CALLS: Array<[string, Call]> = [
  ["A2A", (fetchImpl) => new A2AHttpClient({ endpointUrl: "http://a2a.invalid/rpc", fetch: fetchImpl }).sendMessage({ content: "hi" })],
  ["MCP", (fetchImpl) => new McpHttpClient({ url: "http://mcp.invalid/mcp", fetch: fetchImpl }).callTool("lookup", {})],
  ["OpenAPI", (fetchImpl, context) => importOpenApiTools(OPENAPI, { fetch: fetchImpl })[0]!.execute({}, context)]
];

// A run whose model calls `probe` once; `probe` makes the outgoing call. Returns the exported spans and what was sent.
async function runProbe(call: Call, traceParent?: { traceId: string; spanId: string; sampled: boolean; traceState?: string },
  answer?: (index: number, url: string) => Response | undefined, asRuntimeFetch = false) {
  const bodies: string[] = [];
  const sink = new OtelEgressSink({ endpoint: "http://127.0.0.1:4318", flushOnExit: false, flushIntervalMs: 60_000,
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response("{}", { status: 200 }); } });
  const { sent, fetchImpl } = endpoint(answer);
  if (asRuntimeFetch) vi.stubGlobal("fetch", fetchImpl);
  try {
    const probe = tool({ name: "probe", description: "Makes one outgoing call", inputSchema: {},
      execute: async (_input, context) => { await call(fetchImpl, context).catch(() => undefined); return { ok: true }; } });
    const model = functionModel({ id: "fixture", respond: (_request, { call: turn }) =>
      turn === 1 ? { content: "", toolCalls: [{ id: "call_1", name: "probe", arguments: {} }] } : "done" });
    const assistant = agent({ id: "fixture", name: "Fixture", model: model.id, instructions: "Answer.", memory: false, tools: [probe] });
    const app = createOmega({ providers: [model], agents: [assistant], trace: sink });
    expect((await app.run("hi", traceParent === undefined ? {} : { traceParent })).content).toBe("done");
    await sink.flush();
    const spans = bodies.flatMap((body) => (JSON.parse(body) as Envelope).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
    const toolSpan = spans.find((span) => span.name === "execute_tool probe");
    expect(toolSpan).toBeDefined();
    expect(sent.length).toBeGreaterThan(0);
    return { toolSpan: toolSpan!, sent };
  } finally { sink.close(); vi.unstubAllGlobals(); }
}

describe("outbound W3C context from the active tool span", () => {
  it.each(CALLS)("a %s call made by a tool carries that tool span's traceparent, as exported", async (_name, call) => {
    const { toolSpan, sent } = await runProbe(call);
    for (const request of sent) {
      expect(request.headers.get("traceparent")).toBe(`00-${toolSpan.traceId}-${toolSpan.spanId}-01`);
      expect(request.headers.has("tracestate")).toBe(false);
    }
  });

  it.each(CALLS)("a %s call inside a run that joined a caller keeps the caller's trace id and tracestate", async (_name, call) => {
    const { toolSpan, sent } = await runProbe(call, { traceId: TRACE, spanId: PARENT, sampled: true, traceState: STATE });
    expect(toolSpan.traceId).toBe(TRACE);
    for (const request of sent) {
      expect(request.headers.get("traceparent")).toBe(`00-${TRACE}-${toolSpan.spanId}-01`);
      expect(request.headers.get("tracestate")).toBe(STATE);
    }
  });

  it("an unsampled caller's flag is kept", async () => {
    const { toolSpan, sent } = await runProbe(CALLS[1]![1], { traceId: TRACE, spanId: PARENT, sampled: false });
    expect(sent[0]!.headers.get("traceparent")).toBe(`00-${TRACE}-${toolSpan.spanId}-00`);
  });

  it.each(CALLS)("CONTROL: a %s call made outside any tool sends no trace headers", async (_name, call) => {
    const { sent, fetchImpl } = endpoint();
    await call(fetchImpl, {} as ToolExecutionContext).catch(() => undefined);
    expect(sent.length).toBeGreaterThan(0);
    for (const request of sent) { expect(request.headers.has("traceparent")).toBe(false); expect(request.headers.has("tracestate")).toBe(false); }
  });

  it.each([CALLS[0]!, CALLS[2]!])("a %s request redirected to another origin loses its trace headers on the next hop", async (_name, call) => {
    const { sent } = await runProbe(call, { traceId: TRACE, spanId: PARENT, sampled: true, traceState: STATE },
      (index, url) => index === 0 && !url.startsWith("http://moved.invalid/") ? redirectTo("http://moved.invalid/next") : undefined, true);
    expect(sent[0]!.headers.has("traceparent")).toBe(true);
    const moved = sent.filter((request) => request.url.startsWith("http://moved.invalid/"));
    expect(moved.length).toBe(1);
    expect(moved[0]!.headers.has("traceparent")).toBe(false); expect(moved[0]!.headers.has("tracestate")).toBe(false);
  });

  it.each([CALLS[0]!, CALLS[2]!])("a %s request through a fetch of the caller's own is not redirected to another origin", async (_name, call) => {
    const { sent } = await runProbe(call, { traceId: TRACE, spanId: PARENT, sampled: true, traceState: STATE }, () => redirectTo("http://moved.invalid/next"));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter((request) => request.url.startsWith("http://moved.invalid/"))).toEqual([]);
  });

  it.each([CALLS[0]!, CALLS[2]!])("a %s request redirected on its own origin keeps its trace headers", async (_name, call) => {
    const { toolSpan, sent } = await runProbe(call, undefined,
      (index, url) => index === 0 ? redirectTo(new URL("/again", url).href) : undefined);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent[1]!.headers.get("traceparent")).toBe(`00-${toolSpan.traceId}-${toolSpan.spanId}-01`);
  });

  it("an A2A client's configured Traceparent of another case is replaced, and a per-request one wins, as one header", async () => {
    const configured = `00-${"1".repeat(32)}-${"2".repeat(16)}-01`, own = `00-${"3".repeat(32)}-${"4".repeat(16)}-01`;
    const replaced = await runProbe((fetchImpl) => new A2AHttpClient({ endpointUrl: "http://a2a.invalid/rpc", headers: { Traceparent: configured }, fetch: fetchImpl })
      .sendMessage({ content: "hi" }));
    expect(replaced.sent[0]!.headers.get("traceparent")).toBe(`00-${replaced.toolSpan.traceId}-${replaced.toolSpan.spanId}-01`);
    const overridden = await runProbe((fetchImpl) => new A2AHttpClient({ endpointUrl: "http://a2a.invalid/rpc", fetch: fetchImpl })
      .sendMessage({ content: "hi" }, { headers: { TraceParent: own } }));
    expect(overridden.sent[0]!.headers.get("traceparent")).toBe(own);
  });

  it("CONTROL: a request a tool's background work sends after the tool settled carries no trace headers", async () => {
    let late: Promise<unknown> | undefined;
    const { sent } = await runProbe(async (fetchImpl) => {
      await new McpHttpClient({ url: "http://mcp.invalid/mcp", fetch: fetchImpl }).callTool("now", {}).catch(() => undefined);
      late = new Promise((resolve) => setTimeout(() => resolve(new McpHttpClient({ url: "http://mcp.invalid/late", fetch: fetchImpl })
        .callTool("later", {}).catch(() => undefined)), 50));
    });
    await late;
    const after = sent.filter((request) => request.url === "http://mcp.invalid/late");
    expect(after.length).toBeGreaterThan(0);
    for (const request of after) expect(request.headers.has("traceparent")).toBe(false);
  });

  it("a workflow tool step's call carries that step's exported tool span, also when a tool started the workflow", async () => {
    const bodies: string[] = [];
    const sink = new OtelEgressSink({ endpoint: "http://127.0.0.1:4318", flushOnExit: false, flushIntervalMs: 60_000,
      fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response("{}", { status: 200 }); } });
    const { sent, fetchImpl } = endpoint();
    try {
      const probe = tool({ name: "probe", description: "Makes one outgoing call", inputSchema: {},
        execute: async () => { await new McpHttpClient({ url: "http://mcp.invalid/mcp", fetch: fetchImpl }).callTool("lookup", {}).catch(() => undefined); return { ok: true }; } });
      const workflow = defineWorkflow({ id: "wf", name: "Workflow", steps: [inputStep("input"), toolStep("probe", probe), outputStep("final")] });
      const model = functionModel({ id: "fixture", respond: (_request, { call: turn }) =>
        turn === 1 ? { content: "", toolCalls: [{ id: "call_1", name: "outer", arguments: {} }] } : "done" });
      const app = createOmega({ providers: [model], trace: sink });
      const outer = tool({ name: "outer", description: "Runs the workflow", inputSchema: {},
        execute: async () => { await app.runWorkflow(workflow, {}); return { ok: true }; } });
      const assistant = agent({ id: "fixture", name: "Fixture", model: model.id, instructions: "Answer.", memory: false, tools: [outer] });
      expect((await app.runWorkflow(workflow, {})).status).toBe("succeeded");
      expect((await createOmega({ providers: [model], agents: [assistant], trace: sink }).run("hi")).content).toBe("done");
      await sink.flush();
      const spans = bodies.flatMap((body) => (JSON.parse(body) as Envelope).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
      const probes = spans.filter((span) => span.name === "execute_tool probe").map((span) => `00-${span.traceId}-${span.spanId}-01`);
      expect(probes.length).toBe(2);
      expect(sent.length).toBeGreaterThanOrEqual(2);
      for (const request of sent) expect(probes).toContain(request.headers.get("traceparent"));
      expect(new Set(sent.map((request) => request.headers.get("traceparent")))).toEqual(new Set(probes));
    } finally { sink.close(); }
  });

  it("CONTROL: an Agent Card fetched from another origin than the endpoint gets no trace headers", async () => {
    const { sent } = await runProbe((fetchImpl) => new A2AHttpClient({
      endpointUrl: "http://a2a.invalid/rpc", agentCardUrl: "http://cards.other.invalid/agent-card.json", fetch: fetchImpl
    }).fetchAgentCard());
    const card = sent.filter((request) => request.url.startsWith("http://cards.other.invalid/"));
    expect(card.length).toBeGreaterThan(0);
    for (const request of card) expect(request.headers.has("traceparent")).toBe(false);
  });
});
