import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpStdioClient, type McpStdioClientOptions } from "./mcp.js";
import type { JsonObject } from "./types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

// Structural contract keeps the RED tests collectable before the option is implemented.
type Answer = { readonly action: "accept"; readonly content: Readonly<JsonObject> }
  | { readonly action: "decline" | "cancel" };
interface Elicitation {
  readonly ask: (request: { readonly message: string; readonly requestedSchema: Readonly<JsonObject> },
    context: { readonly server: string; readonly signal: AbortSignal }) => Promise<Answer>;
}
interface Wire {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}
const clients: McpStdioClient[] = [];
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const schema = (): JsonObject => ({
  type: "object",
  properties: {
    name: { type: "string", minLength: 1, maxLength: 20 },
    age: { type: "integer", minimum: 0, maximum: 120 },
    score: { type: "number" },
    agreed: { type: "boolean" },
    choice: { type: "string", enum: ["one", "two"] }
  },
  required: ["name", "age", "agreed", "choice"]
});
const content = (): JsonObject => ({ name: "Ada", age: 30, agreed: true, choice: "one", score: 1.5 });
const params = (extra: JsonObject = {}): JsonObject => ({ message: "Fixture question", requestedSchema: schema(), ...extra });
const accept = (): Answer => ({ action: "accept", content: content() });

async function open(elicitation?: Elicitation, existingClient?: McpStdioClient, sampling: boolean | McpStdioClientOptions["sampling"] = false) {
  const writes: Wire[] = [];
  const stdout = new PassThrough(), stderr = new PassThrough();
  const send = (message: Wire) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const request = JSON.parse(chunk.toString("utf8")) as Wire;
      writes.push(request);
      if (request.method === "initialize") {
        queueMicrotask(() => send({ id: request.id!, result: {
          protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" }
        } }));
      } else if (request.method === "tools/list") {
        queueMicrotask(() => send({ id: request.id!, result: { tools: [] } }));
      }
      callback();
    }
  });
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr, exitCode: null, signalCode: null,
    kill: vi.fn(() => { child.emit("exit", 0, null); return true; })
  });
  spawnMock.mockReturnValueOnce(child);
  const options: McpStdioClientOptions & { elicitation?: Elicitation } = {
    command: "elicitation-fixture", requestTimeoutMs: 5_000,
    ...(elicitation ? { elicitation } : {}),
    ...(sampling ? { sampling: sampling === true
      ? { provider: { id: "fixture", generate: async () => ({ content: "answer" }) }, policy: () => true }
      : sampling } : {})
  };
  const client = existingClient ?? new McpStdioClient(options);
  if (!existingClient) clients.push(client);
  await client.listTools();
  const reply = (id: string | number) => writes.find((item) => item.id === id && item.method === undefined);
  return {
    client, child, writes, send, reply,
    capabilities: (writes.find((item) => item.method === "initialize")?.params as JsonObject)?.capabilities,
    async elicit(request: unknown = params(), id: string | number = "question") {
      send({ id, method: "elicitation/create", params: request });
      await flush();
      return reply(id);
    },
    async parsed(request: unknown) {
      // Exercise parsed own-data validation without global prototype mutation or getter serialization.
      vi.spyOn(JSON, "parse").mockReturnValueOnce({ jsonrpc: "2.0", id: "parsed", method: "elicitation/create", params: request });
      send({ id: "parsed", method: "elicitation/create", params: {} });
      await flush();
      return reply("parsed");
    }
  };
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  spawnMock.mockReset();
  vi.restoreAllMocks();
});

describe("MCP stdio opt-in form elicitation", () => {
  it("omits capability by default and refuses the method", async () => {
    const fixture = await open();
    expect(fixture.capabilities).toEqual({});
    expect((await fixture.elicit())?.error?.code).toBe(-32601);
  });

  it.each([false, true])("declares form only alongside sampling=%s", async (sampling) => {
    const fixture = await open({ ask: async () => accept() }, undefined, sampling);
    expect(fixture.capabilities).toEqual({ ...(sampling ? { sampling: {} } : {}), elicitation: { form: {} } });
  });

  it("preserves sampling provider content accessors without elicitation enabled", async () => {
    const text = vi.fn(() => "accessor answer");
    const fixture = await open(undefined, undefined, {
      provider: { id: "fixture", generate: async () => ({ content: [{ type: "text", get text() { return text(); } }] }) },
      policy: () => true
    });
    fixture.send({ id: "sampling", method: "sampling/createMessage", params: {
      messages: [{ role: "user", content: { type: "text", text: "Question" } }], maxTokens: 10
    } });
    await flush();
    expect(fixture.reply("sampling")?.result).toEqual({
      role: "assistant", content: { type: "text", text: "accessor answer" }, model: "fixture", stopReason: "endTurn"
    });
    expect(text).toHaveBeenCalledOnce();
  });

  it.each([undefined, "form"])("round trips valid primitive fields with mode %s", async (mode) => {
    const ask = vi.fn<Elicitation["ask"]>(async () => accept());
    const fixture = await open({ ask });
    const request = params(mode ? { mode } : {});
    expect(await fixture.elicit(request, 0)).toEqual({ jsonrpc: "2.0", id: 0, result: accept() });
    expect(ask).toHaveBeenCalledExactlyOnceWith({ message: request.message, requestedSchema: request.requestedSchema }, {
      server: "elicitation-fixture", signal: expect.any(AbortSignal)
    });
    expect(ask.mock.calls[0]![1].signal.aborted).toBe(false);
  });

  it.each(["decline", "cancel"] as const)("returns %s without content", async (action) => {
    const fixture = await open({ ask: async () => ({ action }) });
    expect((await fixture.elicit())?.result).toEqual({ action });
  });

  it("holds the parent tools/call timer while a person answers, then gives it its full time back", async () => {
    let answer: (value: Answer) => void = () => undefined;
    const fixture = await open({ ask: () => new Promise<Answer>((resolve) => { answer = resolve; }) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const call = fixture.client.callTool("ask", {});
      await flush();
      const callRequest = fixture.writes.find((item) => item.method === "tools/call");
      expect(callRequest).toBeDefined();
      fixture.send({ id: "question", method: "elicitation/create", params: params() });
      await flush();
      vi.advanceTimersByTime(60_000);
      answer(accept());
      await flush();
      expect(fixture.reply("question")?.result).toEqual(accept());
      vi.advanceTimersByTime(4_000);
      fixture.send({ id: callRequest!.id!, result: { content: [{ type: "text", text: "done" }] } });
      await expect(call).resolves.toMatchObject({ content: [{ type: "text", text: "done" }] });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["reject", "throw", "abort"])("maps callback %s to a value-free cancel", async (kind) => {
    const fixture = await open({ ask: () => {
      const error = kind === "abort" ? new DOMException("private answer", "AbortError") : new Error("private answer");
      if (kind === "throw") throw error;
      return Promise.reject(error);
    } });
    expect(await fixture.elicit()).toEqual({ jsonrpc: "2.0", id: "question", result: { action: "cancel" } });
  });

  const invalidParams: Array<[string, unknown]> = [
    ["null params", null], ["array params", []], ["missing message", { requestedSchema: schema() }],
    ["empty message", params({ message: "" })], ["long message", params({ message: "x".repeat(2001) })],
    ["nonstring message", params({ message: 42 })], ["URL mode", params({ mode: "url" })],
    ["null mode", params({ mode: null })], ["unexpected URL", params({ url: "https://unused.invalid" })],
    ["null schema", params({ requestedSchema: null })], ["array schema", params({ requestedSchema: [] })],
    ["nonobject schema", params({ requestedSchema: { type: "string" } })],
    ["missing properties", params({ requestedSchema: { type: "object" } })],
    ["nested object", params({ requestedSchema: { type: "object", properties: { x: { type: "object" } } } })],
    ["array field", params({ requestedSchema: { type: "object", properties: { x: { type: "array" } } } })],
    ["reference", params({ requestedSchema: { type: "object", properties: { x: { $ref: "fixture" } } } })],
    ["pattern", params({ requestedSchema: { type: "object", properties: { x: { type: "string", pattern: "(a+)+" } } } })],
    ["unknown required", params({ requestedSchema: { type: "object", properties: {}, required: ["x"] } })],
    ["duplicate required", params({ requestedSchema: { ...schema(), required: ["name", "name"] } })],
    ["empty enum", params({ requestedSchema: { type: "object", properties: { x: { type: "string", enum: [] } } } })],
    ["wrong enum type", params({ requestedSchema: { type: "object", properties: { x: { type: "string", enum: [1] } } } })],
    ["invalid default", params({ requestedSchema: { type: "object", properties: { x: { type: "integer", default: 1.5 } } } })],
    ["inverted bounds", params({ requestedSchema: { type: "object", properties: { x: { type: "number", minimum: 5, maximum: 1 } } } })],
    ["oversized UTF-8 schema", params({ requestedSchema: { ...schema(), description: "é".repeat(16_384) } })]
  ];
  it.each(invalidParams)("refuses %s before asking", async (_name, request) => {
    const ask = vi.fn<Elicitation["ask"]>(async () => accept());
    const fixture = await open({ ask });
    expect((await fixture.elicit(request))?.error).toEqual({ code: -32602, message: "Invalid MCP elicitation params." });
    expect(ask).not.toHaveBeenCalled();
  });

  it("accepts exactly 2000 message chars and 32KiB canonical schema bytes", async () => {
    const requestedSchema = { ...schema(), description: "" };
    requestedSchema.description = "x".repeat(32_768 - Buffer.byteLength(JSON.stringify(requestedSchema)));
    const fixture = await open({ ask: async () => accept() });
    expect((await fixture.elicit(params({ message: "x".repeat(2000), requestedSchema })))?.result).toEqual(accept());
    requestedSchema.description += "x";
    expect((await fixture.elicit(params({ requestedSchema }), "too-large"))?.error?.code).toBe(-32602);
  });

  it.each(["inherited message", "inherited schema type", "message getter", "field getter", "sparse required", "proxy"])(
    "refuses %s without invoking getters or traps", async (kind) => {
      const getter = vi.fn(() => "Fixture question");
      const trap = vi.fn(() => ({ type: "object", properties: {} }));
      let request: unknown = params();
      if (kind === "inherited message") request = Object.assign(Object.create({ message: "inherited" }), { requestedSchema: schema() });
      if (kind === "inherited schema type") request = params({ requestedSchema: Object.assign(Object.create({ type: "object" }), { properties: {} }) });
      if (kind === "message getter") Object.defineProperty(request, "message", { enumerable: true, get: getter });
      if (kind === "field getter") {
        const properties = Object.create(null) as JsonObject;
        Object.defineProperty(properties, "x", { enumerable: true, get: getter });
        request = params({ requestedSchema: { type: "object", properties } });
      }
      if (kind === "sparse required") request = params({ requestedSchema: { ...schema(), required: new Array(1) } });
      if (kind === "proxy") request = params({ requestedSchema: new Proxy({}, { getOwnPropertyDescriptor: trap }) });
      const ask = vi.fn<Elicitation["ask"]>(async () => accept());
      const fixture = await open({ ask });
      expect((await fixture.parsed(request))?.error?.code).toBe(-32602);
      expect(ask).not.toHaveBeenCalled();
      expect(getter).not.toHaveBeenCalled();
      expect(trap).not.toHaveBeenCalled();
    }
  );

  const invalidContents: Array<[string, () => unknown]> = [
    ["missing required", () => ({ name: "Ada" })], ["wrong type", () => ({ ...content(), agreed: "true" })],
    ["fractional integer", () => ({ ...content(), age: 1.5 })], ["enum mismatch", () => ({ ...content(), choice: "three" })],
    ["extra property", () => ({ ...content(), private: "not requested" })], ["null", () => null],
    ["array", () => []], ["nonfinite number", () => ({ ...content(), score: Infinity })],
    ["below minimum", () => ({ ...content(), age: -1 })], ["above maximum", () => ({ ...content(), age: 121 })],
    ["short string", () => ({ ...content(), name: "" })], ["long string", () => ({ ...content(), name: "x".repeat(21) })],
    ["inherited required", () => Object.assign(Object.create({ name: "Ada" }), { age: 30, agreed: true, choice: "one" })]
  ];
  it.each(invalidContents)("cancels an accept answer with %s", async (_name, value) => {
    const fixture = await open({ ask: async () => ({ action: "accept", content: value() }) as Answer });
    expect((await fixture.elicit())?.result).toEqual({ action: "cancel" });
  });

  it("rejects answer accessors without running them", async () => {
    const getter = vi.fn(() => "Ada");
    const answer = content();
    Object.defineProperty(answer, "name", { enumerable: true, get: getter });
    const fixture = await open({ ask: async () => ({ action: "accept", content: answer }) });
    expect((await fixture.elicit())?.result).toEqual({ action: "cancel" });
    expect(getter).not.toHaveBeenCalled();
  });

  it.each([null, { action: "unknown" }, { action: "accept" }, Object.create({ action: "decline" })])(
    "cancels malformed callback result %s", async (answer) => {
      const fixture = await open({ ask: async () => answer as Answer });
      expect((await fixture.elicit())?.result).toEqual({ action: "cancel" });
    }
  );

  it("retains the validated schema if the callback tries to change it", async () => {
    const fixture = await open({ ask: async (request) => {
      try { (request.requestedSchema as JsonObject).required = []; } catch { /* frozen snapshot */ }
      return { action: "accept", content: {} };
    } });
    expect((await fixture.elicit())?.result).toEqual({ action: "cancel" });
  });

  it("supports optional fields and JSON property names without prototype semantics", async () => {
    const requestedSchema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"type":"boolean"},"optional":{"type":"number"}},"required":["__proto__","constructor"]}') as JsonObject;
    const answer = JSON.parse('{"__proto__":"answer","constructor":false}') as JsonObject;
    const fixture = await open({ ask: async () => ({ action: "accept", content: answer }) });
    expect((await fixture.elicit(params({ requestedSchema })))?.result).toEqual({ action: "accept", content: answer });
  });

  it("limits pending asks to four per child and frees settled and rejected slots", async () => {
    const completions: Array<(value: Answer) => void> = [];
    const failures: Array<(error: Error) => void> = [];
    const ask = vi.fn<Elicitation["ask"]>(() => new Promise((resolve, reject) => { completions.push(resolve); failures.push(reject); }));
    const fixture = await open({ ask });
    for (let i = 0; i < 7; i++) fixture.send({ id: `q${i}`, method: "elicitation/create", params: params() });
    await flush();
    expect(ask).toHaveBeenCalledTimes(4);
    for (let i = 0; i < 4; i++) expect(fixture.reply(`q${i}`)).toBeUndefined();
    for (let i = 4; i < 7; i++) expect(fixture.reply(`q${i}`)?.error?.code).toBe(-32603);
    completions[0]!({ action: "decline" });
    failures[1]!(new Error("private detail"));
    await flush();
    expect(fixture.reply("q0")?.result).toEqual({ action: "decline" });
    expect(fixture.reply("q1")?.result).toEqual({ action: "cancel" });
    await fixture.elicit(params(), "recovered");
    expect(ask).toHaveBeenCalledTimes(5);
    expect(fixture.reply("recovered")).toBeUndefined();
  });

  it.each(["close", "exit", "error", "stdin close"])("preserves a reconnect started synchronously by a %s abort listener", async (event) => {
    let replacement: ReturnType<typeof open> | undefined;
    const old = await open({ ask: (_request, { signal }) => {
      signal.addEventListener("abort", () => { replacement = open(undefined, old.client); }, { once: true });
      return new Promise<Answer>(() => undefined);
    } });
    await old.elicit();
    if (event === "close") await old.client.close();
    else if (event === "stdin close") old.child.stdin.emit("close");
    else if (event === "error") old.child.emit("error", new Error("fixture death"));
    else old.child.emit("exit", 1, null);
    expect(replacement).toBeDefined();
    const current = await replacement!;
    expect(current.child).not.toBe(old.child);
    await expect(current.client.listTools()).resolves.toEqual([]);
    expect(current.child.kill).not.toHaveBeenCalled();
    expect(old.reply("question")).toBeUndefined();
  });

  it.each(["close", "exit", "error", "stdin close"])("aborts asks on %s and isolates replacement children", async (event) => {
    const completions: Array<(value: Answer) => void> = [];
    const signals: AbortSignal[] = [];
    const ask = vi.fn<Elicitation["ask"]>((_request, context) => {
      signals.push(context.signal);
      return new Promise((resolve) => completions.push(resolve));
    });
    const old = await open({ ask });
    await old.elicit();
    expect(ask).toHaveBeenCalledTimes(1);
    if (event === "close") await old.client.close();
    else if (event === "stdin close") old.child.stdin.emit("close");
    else if (event === "error") old.child.emit("error", new Error("fixture death"));
    else old.child.emit("exit", 1, null);
    expect(signals[0]!.aborted).toBe(true);
    const current = await open(undefined, old.client);
    for (let i = 0; i < 4; i++) current.send({ id: `new${i}`, method: "elicitation/create", params: params() });
    await flush();
    expect(ask).toHaveBeenCalledTimes(5);
    completions[0]!(accept());
    await flush();
    expect(old.reply("question")).toBeUndefined();
    expect(current.reply("question")).toBeUndefined();
    expect((await current.elicit(params(), "overflow"))?.error?.code).toBe(-32603);
    expect(signals.slice(1).every((signal) => !signal.aborted)).toBe(true);
    await current.client.close();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
});
