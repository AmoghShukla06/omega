import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  connectOmegaMcpServers,
  createOmega,
  createToolRateLimiter,
  tool,
  type ModelProvider,
  type ModelRequest,
  importMcpTools,
  loadOmegaMcpServers,
  loadOmegaMcpToolRateLimits,
  markToolCallRateLimited,
  McpHttpClient,
  parseRetryAfterMs,
  toolRateLimitReading,
  type AgentSpec,
  type McpCallToolResult,
  type McpClient,
  type McpTool,
  type OmegaRuntimeOptions,
  type ToolCall,
  type ToolDefinition,
} from "./index.js";
import { omegaMcpToolRateLimits } from "./mcp-config.js";
import { scriptedModel } from "./testing/scripted-model.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A clock the test moves by hand; `sleep` resolves when the clock passes its deadline. */
function manualClock(start = 1_000_000) {
  let time = start;
  const sleepers: Array<{ at: number; resolve: () => void }> = [];
  return {
    now: () => time,
    sleeps: [] as number[],
    sleep(ms: number, signal?: AbortSignal) {
      this.sleeps.push(ms);
      return new Promise<void>((resolve) => {
        const entry = { at: time + ms, resolve };
        sleepers.push(entry);
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    async advance(ms: number) {
      time += ms;
      for (const entry of sleepers.splice(0)) {
        if (entry.at <= time) entry.resolve();
        else sleepers.push(entry);
      }
      for (let i = 0; i < 5; i += 1) await tick();
    },
  };
}

function rateLimitedError(retryAfterMs: number | null = null): Error {
  const error = new Error("MCP HTTP request failed with status 429.");
  markToolCallRateLimited(error, retryAfterMs);
  return error;
}

const readError = (settled: { ok: boolean; error?: unknown }) =>
  settled.ok ? undefined : toolRateLimitReading(settled.error);

describe("createToolRateLimiter", () => {
  it("holds a burst to the server's cap and starts calls first in, first out", async () => {
    const limiter = createToolRateLimiter({ perServer: { docs: 3 } });
    let inFlight = 0;
    let peak = 0;
    const started: number[] = [];
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        limiter.run(["server:docs"], async () => {
          started.push(index);
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 2));
          inFlight -= 1;
          return index;
        }),
      ),
    );
    expect(peak).toBe(3);
    expect(started).toEqual(Array.from({ length: 16 }, (_, index) => index));
    expect(results).toEqual(Array.from({ length: 16 }, (_, index) => index));
    expect(limiter.stats()["server:docs"]).toMatchObject({
      limit: 3,
      inFlight: 0,
      peakInFlight: 3,
      waiting: 0,
      queued: 13,
    });
  });

  it("caps an API key across servers and leaves keys without a cap alone", async () => {
    const limiter = createToolRateLimiter({
      perApiKey: { SHARED: 2 },
      serverApiKeys: { a: "SHARED", b: "SHARED" },
    });
    let inFlight = 0;
    let peak = 0;
    const work = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await tick();
      inFlight -= 1;
    };
    await Promise.all([
      ...Array.from({ length: 5 }, () => limiter.run(["server:a", "apiKey:SHARED"], work)),
      ...Array.from({ length: 5 }, () => limiter.run(["server:b", "apiKey:SHARED"], work)),
    ]);
    expect(peak).toBe(2);
    expect(limiter.stats()["server:a"]?.limit).toBe(Number.POSITIVE_INFINITY);
  });

  it("waits the Retry-After a 429 asks for, holds back other calls on the key meanwhile, then retries", async () => {
    const clock = manualClock();
    const limiter = createToolRateLimiter({
      perServer: { s: 4 },
      now: clock.now,
      sleep: clock.sleep.bind(clock),
    });
    const starts: Array<{ call: string; at: number }> = [];
    let first = true;
    const call = limiter.run(
      ["server:s"],
      async () => {
        starts.push({ call: "a", at: clock.now() });
        if (first) {
          first = false;
          throw rateLimitedError(2_000);
        }
        return "a-ok";
      },
      { rateLimit: readError },
    );
    await tick();
    await tick();
    const sibling = limiter.run(["server:s"], async () => {
      starts.push({ call: "b", at: clock.now() });
      return "b-ok";
    });
    await clock.advance(1_999);
    expect(starts.map((s) => s.call)).toEqual(["a"]);
    await clock.advance(1);
    await expect(call).resolves.toBe("a-ok");
    await expect(sibling).resolves.toBe("b-ok");
    expect(starts.slice(1).every((s) => s.at >= 1_002_000)).toBe(true);
    expect(limiter.stats()["server:s"]).toMatchObject({ rateLimited: 1, retries: 1 });
  });

  it("backs off exponentially when a 429 has no Retry-After, and gives up after rateLimitRetries", async () => {
    const clock = manualClock();
    const limiter = createToolRateLimiter({
      rateLimitRetries: 2,
      baseRetryDelayMs: 100,
      random: () => 0,
      now: clock.now,
      sleep: clock.sleep.bind(clock),
    });
    const errors: Error[] = [];
    const run = limiter.run(
      ["server:s"],
      async () => {
        const error = rateLimitedError(null);
        errors.push(error);
        throw error;
      },
      { rateLimit: readError },
    );
    const outcome = run.then(
      () => undefined,
      (error: unknown) => error,
    );
    await tick();
    await clock.advance(50); // 100 * 2^0 * 0.5
    await clock.advance(100); // 100 * 2^1 * 0.5
    expect(await outcome).toBe(errors[2]);
    expect(errors).toHaveLength(3);
    expect(clock.sleeps).toEqual([50, 100]);
  });

  it("does not wait a Retry-After longer than maxRetryDelayMs, and never retries other errors", async () => {
    const limiter = createToolRateLimiter({ maxRetryDelayMs: 1_000 });
    const tooLong = rateLimitedError(60_000);
    let attempts = 0;
    await expect(
      limiter.run(
        ["server:s"],
        async () => {
          attempts += 1;
          throw tooLong;
        },
        { rateLimit: readError },
      ),
    ).rejects.toBe(tooLong);
    const plain = new Error("status 500");
    await expect(
      limiter.run(
        ["server:s"],
        async () => {
          attempts += 1;
          throw plain;
        },
        { rateLimit: readError },
      ),
    ).rejects.toBe(plain);
    expect(attempts).toBe(2);
  });

  it("lets a queued call leave on cancel without taking a slot", async () => {
    const limiter = createToolRateLimiter({ perServer: { s: 1 } });
    const gate = deferred();
    const holder = limiter.run(["server:s"], () => gate.promise);
    const controller = new AbortController();
    let ran = false;
    const queued = limiter.run(
      ["server:s"],
      async () => {
        ran = true;
      },
      { signal: controller.signal },
    );
    controller.abort(new Error("canceled"));
    await expect(queued).rejects.toThrow("canceled");
    gate.resolve();
    await holder;
    expect(ran).toBe(false);
    expect(limiter.stats()["server:s"]).toMatchObject({ inFlight: 0, waiting: 0 });
  });

  it("does not deadlock a nested call on a key the caller holds, or two calls taking the same keys", async () => {
    const limiter = createToolRateLimiter({ perServer: { s: 1 }, perApiKey: { k: 1 } });
    const nested = await limiter.run(["server:s"], () =>
      limiter.run(["server:s"], async () => "inner"),
    );
    expect(nested).toBe("inner");
    const both = await Promise.all([
      limiter.run(["apiKey:k", "server:s"], async () => {
        await tick();
        return 1;
      }),
      limiter.run(["server:s", "apiKey:k"], async () => {
        await tick();
        return 2;
      }),
    ]);
    expect(both).toEqual([1, 2]);
  });

  it("refuses a limit that is not a positive whole number", () => {
    expect(() => createToolRateLimiter({ perServer: { s: 0 } })).toThrow(RangeError);
    expect(() => createToolRateLimiter({ perApiKey: { k: 1.5 } })).toThrow(RangeError);
    expect(() => createToolRateLimiter({ rateLimitRetries: -1 })).toThrow(RangeError);
  });

  it("reads Retry-After as seconds or an HTTP date", () => {
    expect(parseRetryAfterMs("3")).toBe(3_000);
    expect(parseRetryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6_000);
    expect(parseRetryAfterMs("soon")).toBeNull();
    expect(parseRetryAfterMs(null)).toBeNull();
  });
});

describe("omegaMcpToolRateLimits", () => {
  it("builds per-server and per-key caps from config entries, and nothing when no entry sets any", () => {
    expect(omegaMcpToolRateLimits([{ name: "a", url: "https://a.example/mcp" }])).toBeUndefined();
    expect(
      omegaMcpToolRateLimits([
        {
          name: "a",
          url: "https://a.example/mcp",
          authTokenEnv: "A_TOKEN",
          rateLimits: { maxConcurrentCalls: 2, apiKeyMaxConcurrentCalls: 4 },
        },
        {
          name: "b",
          url: "https://b.example/mcp",
          rateLimits: { apiKey: "A_TOKEN", apiKeyMaxConcurrentCalls: 3 },
        },
        { name: "c", command: "c", enabled: false, rateLimits: { maxConcurrentCalls: 1 } },
      ]),
    ).toEqual({
      perServer: { a: 2 },
      perApiKey: { A_TOKEN: 3 },
      serverApiKeys: { a: "A_TOKEN", b: "A_TOKEN" },
    });
    expect(() =>
      omegaMcpToolRateLimits([{ name: "a", command: "a", rateLimits: { maxConcurrentCalls: 0 } }]),
    ).toThrow(/"a"/u);
    expect(() =>
      omegaMcpToolRateLimits([
        { name: "a", command: "a", rateLimits: { apiKeyMaxConcurrentCalls: 2 } },
      ]),
    ).toThrow(/apiKey/u);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Through the runtime: imported MCP tools, scheduled by the runtime's dispatcher.

/** An in-memory MCP client whose one read-only tool resolves when the test says so. */
function memoryMcpClient(options: { readonly approval?: boolean } = {}) {
  const probe = { inFlight: 0, peak: 0, starts: [] as string[] };
  const gates = new Map<string, ReturnType<typeof deferred>>();
  const tool: McpTool = {
    name: "lookup",
    description: "Look one thing up.",
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    annotations:
      options.approval === true
        ? { readOnlyHint: false }
        : { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  };
  const client: McpClient = {
    async listTools() {
      return [tool];
    },
    async callTool(_name, args): Promise<McpCallToolResult> {
      const q = String(args.q);
      probe.starts.push(q);
      probe.inFlight += 1;
      probe.peak = Math.max(probe.peak, probe.inFlight);
      try {
        const gate = gates.get(q);
        if (gate !== undefined) await gate.promise;
        else await tick();
        return { content: [{ type: "text", text: `answer ${q}` }] };
      } finally {
        probe.inFlight -= 1;
      }
    },
  };
  return { client, probe, gates };
}

function runtimeFor(
  tools: ToolDefinition[],
  calls: ToolCall[],
  options: {
    readonly toolRateLimits?: OmegaRuntimeOptions["toolRateLimits"];
    readonly approveTool?: OmegaRuntimeOptions["approveTool"];
    readonly turns?: number;
  } = {},
) {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  const provider = scriptedModel({
    id: "rate-limit-model",
    turns: Array.from(
      { length: options.turns ?? 1 },
      () => [{ content: "", toolCalls: calls }, "Done."] as const,
    ).flat(),
  });
  const runtime = new OmegaRuntime({
    autoTracing: false,
    providers: new ProviderRegistry().register(provider),
    tools: registry,
    toolConcurrency: 16,
    ...(options.toolRateLimits === undefined ? {} : { toolRateLimits: options.toolRateLimits }),
    ...(options.approveTool === undefined ? {} : { approveTool: options.approveTool }),
  });
  const agent: AgentSpec = {
    id: "reader",
    name: "Reader",
    instructions: "Run the supplied tool plan.",
    model: provider.id,
    tools: tools.map((tool) => tool.name),
    sandbox: { mode: "none" },
  };
  return { runtime, agent };
}

const burst = (name: string, count: number, prefix = "q"): ToolCall[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index}`,
    name,
    arguments: { q: `${prefix}${index}` },
  }));

describe("OmegaRuntime toolRateLimits", () => {
  it("reaches the runtime through createOmega and caps a custom tool's API key from its rateLimitKey", async () => {
    let inFlight = 0;
    let peak = 0;
    const search = tool({
      name: "search",
      description: "Search one term.",
      inputSchema: { q: "string" },
      annotations: { readOnly: true, metadata: { rateLimitKey: "SEARCH_API_KEY" } },
      execute: async ({ q }: { q: string }) => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { q };
      },
    });
    const model: ModelProvider = {
      id: "fan-out",
      supports: ["text"],
      async generate(request: ModelRequest) {
        if (request.messages.some((message) => message.role === "tool")) return { content: "done" };
        return {
          content: "",
          toolCalls: ["a", "b", "c", "d"].map((q, n) => ({
            id: `c${n}`,
            name: "search",
            arguments: { q },
          })),
        };
      },
    };
    const researcher = agent({
      id: "researcher",
      name: "Researcher",
      instructions: "x",
      model: model.id,
      tools: [search],
      toolConcurrency: 4,
    });
    await createOmega({
      providers: [model],
      agents: [researcher],
      toolRateLimits: { perApiKey: { SEARCH_API_KEY: 1 } },
    }).run("researcher", "go");
    expect(peak).toBe(1);
  });

  it("holds a 16-call parallel burst to the server's cap and keeps results in call order", async () => {
    const { client, probe } = memoryMcpClient();
    const tools = await importMcpTools(client, { source: "docs", trustedServer: true });
    const calls = burst(tools[0]!.name, 16);
    const { runtime, agent } = runtimeFor(tools, calls, {
      toolRateLimits: { perServer: { docs: 3 } },
    });
    const output = await runtime.run(agent, { input: "go" });
    expect(probe.peak).toBe(3);
    expect(probe.starts).toEqual(calls.map((call) => call.arguments.q));
    expect(output.toolResults.map((result) => result.id)).toEqual(calls.map((call) => call.id));
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
  });

  it("changes nothing without the option: the same burst fans out to toolConcurrency", async () => {
    const { client, probe } = memoryMcpClient();
    const tools = await importMcpTools(client, { source: "docs", trustedServer: true });
    const calls = burst(tools[0]!.name, 16);
    const { runtime, agent } = runtimeFor(tools, calls);
    const output = await runtime.run(agent, { input: "go" });
    expect(probe.peak).toBe(16);
    expect(output.toolResults.map((result) => result.id)).toEqual(calls.map((call) => call.id));
  });

  it("does not hold a slot while a call waits for approval, so another run on the same server goes ahead", async () => {
    const approvalClient = memoryMcpClient({ approval: true });
    const readClient = memoryMcpClient();
    const writeTools = await importMcpTools(approvalClient.client, {
      source: "docs",
      namePrefix: "docs_w_",
    });
    const readTools = await importMcpTools(readClient.client, {
      source: "docs",
      namePrefix: "docs_r_",
      trustedServer: true,
    });
    const approval = deferred<boolean>();
    let approvalsAsked = 0;
    const registry = new ToolRegistry();
    for (const tool of [...writeTools, ...readTools]) registry.register(tool);
    const writeModel = scriptedModel({
      id: "writer-model",
      turns: [{ content: "", toolCalls: burst(writeTools[0]!.name, 1, "w") }, "Done."],
    });
    const readModel = scriptedModel({
      id: "reader-model",
      turns: [{ content: "", toolCalls: burst(readTools[0]!.name, 4, "r") }, "Done."],
    });
    const runtime = new OmegaRuntime({
      autoTracing: false,
      providers: new ProviderRegistry().register(writeModel).register(readModel),
      tools: registry,
      toolConcurrency: 4,
      toolRateLimits: { perServer: { docs: 1 } },
      approveTool: async () => {
        approvalsAsked += 1;
        return { approved: await approval.promise };
      },
    });
    const base = { instructions: "Run the plan.", sandbox: { mode: "none" as const } };
    const writer = runtime.run(
      { ...base, id: "writer", name: "Writer", model: writeModel.id, tools: [writeTools[0]!.name] },
      { input: "write" },
    );
    while (approvalsAsked === 0) await tick();
    const reader = await runtime.run(
      { ...base, id: "reader", name: "Reader", model: readModel.id, tools: [readTools[0]!.name] },
      { input: "read" },
    );
    expect(reader.toolResults.map((result) => result.ok)).toEqual([true, true, true, true]);
    expect(readClient.probe.peak).toBe(1);
    expect(approvalClient.probe.starts).toEqual([]);
    approval.resolve(true);
    const written = await writer;
    expect(written.toolResults.map((result) => result.ok)).toEqual([true]);
  });

  it("keeps approval barriers in a mixed turn: reads around an approved call all finish, in order, under the cap", async () => {
    const approvalClient = memoryMcpClient({ approval: true });
    const readClient = memoryMcpClient();
    const writeTools = await importMcpTools(approvalClient.client, {
      source: "docs",
      namePrefix: "docs_w_",
    });
    const readTools = await importMcpTools(readClient.client, {
      source: "docs",
      namePrefix: "docs_r_",
      trustedServer: true,
    });
    const read = readTools[0]!.name;
    const write = writeTools[0]!.name;
    const calls: ToolCall[] = [
      ...burst(read, 3, "a"),
      { id: "w0", name: write, arguments: { q: "w0" } },
      ...burst(read, 3, "b"),
    ];
    let runningDuringApproval = -1;
    const { runtime, agent } = runtimeFor([...writeTools, ...readTools], calls, {
      toolRateLimits: { perServer: { docs: 2 } },
      approveTool: async () => {
        runningDuringApproval = readClient.probe.inFlight + approvalClient.probe.inFlight;
        await tick();
        return { approved: true };
      },
    });
    const output = await runtime.run(agent, { input: "go" });
    expect(runningDuringApproval).toBe(0);
    expect(readClient.probe.peak).toBe(2);
    expect(output.toolResults.map((result) => result.id)).toEqual(calls.map((call) => call.id));
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Through a real MCP HTTP server that answers 429 above its concurrency.

interface StubServer {
  readonly url: string;
  readonly stats: {
    served: number;
    rejected: number;
    peak: number;
    inFlight: number;
    callTimes: number[];
    rejectTimes: number[];
  };
  close(): Promise<void>;
}

async function startStubServer(options: {
  readonly maxConcurrent: number;
  readonly retryAfter?: string;
  readonly delayMs: number;
}): Promise<StubServer> {
  const stats = {
    served: 0,
    rejected: 0,
    peak: 0,
    inFlight: 0,
    callTimes: [] as number[],
    rejectTimes: [] as number[],
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: number;
        method?: string;
      };
      const reply = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      };
      if (body.method === "initialize") {
        reply({
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "stub", version: "1.0.0" },
        });
      } else if (body.method?.startsWith("notifications/")) {
        res.writeHead(202).end();
      } else if (body.method === "tools/list") {
        reply({
          tools: [
            {
              name: "lookup",
              description: "Look up.",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
            },
          ],
        });
      } else if (body.method === "tools/call") {
        stats.callTimes.push(Date.now());
        if (stats.inFlight >= options.maxConcurrent) {
          stats.rejected += 1;
          stats.rejectTimes.push(Date.now());
          res.writeHead(
            429,
            options.retryAfter === undefined ? {} : { "retry-after": options.retryAfter },
          );
          res.end("Too Many Requests");
          return;
        }
        stats.inFlight += 1;
        stats.peak = Math.max(stats.peak, stats.inFlight);
        setTimeout(() => {
          stats.inFlight -= 1;
          stats.served += 1;
          reply({ content: [{ type: "text", text: "ok" }] });
        }, options.delayMs);
      } else {
        reply({});
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    stats,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe("OmegaRuntime toolRateLimits against an MCP HTTP server that answers 429", () => {
  const opened: Array<{ close(): Promise<void> | void }> = [];
  afterEach(async () => {
    for (const item of opened.splice(0).reverse()) await item.close();
  });

  async function burstAgainst(
    stub: StubServer,
    toolRateLimits?: OmegaRuntimeOptions["toolRateLimits"],
  ) {
    const client = new McpHttpClient({ url: stub.url });
    opened.push(client);
    const tools = await importMcpTools(client, { source: "stub", trustedServer: true });
    const calls = burst(tools[0]!.name, 16);
    const { runtime, agent } = runtimeFor(
      tools,
      calls,
      toolRateLimits === undefined ? {} : { toolRateLimits },
    );
    const output = await runtime.run(agent, { input: "go" });
    return { output, calls };
  }

  it("without the option a burst above the server's limit gets 429 failures (unchanged behaviour)", async () => {
    const stub = await startStubServer({ maxConcurrent: 4, delayMs: 20 });
    opened.push(stub);
    const { output } = await burstAgainst(stub);
    expect(stub.stats.rejected).toBeGreaterThan(0);
    expect(stub.stats.callTimes).toHaveLength(16); // no call is sent again
    expect(output.toolResults.filter((result) => !result.ok)).toHaveLength(stub.stats.rejected);
  });

  it("with a per-server cap at the server's limit, every call succeeds and none is refused", async () => {
    const stub = await startStubServer({ maxConcurrent: 4, delayMs: 20 });
    opened.push(stub);
    const { output, calls } = await burstAgainst(stub, { perServer: { stub: 4 } });
    expect(stub.stats.rejected).toBe(0);
    expect(stub.stats.peak).toBe(4);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual(
      calls.map((call) => [call.id, true]),
    );
  });

  it("honours Retry-After: a refused call is sent again only after the wait, and then succeeds", async () => {
    const stub = await startStubServer({ maxConcurrent: 4, delayMs: 20, retryAfter: "1" });
    opened.push(stub);
    const startedAt = Date.now();
    const { output } = await burstAgainst(stub, { perServer: { stub: 8 }, rateLimitRetries: 3 });
    expect(stub.stats.rejected).toBeGreaterThan(0);
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
    // Once the first 429 is read, nothing new reaches the server until its Retry-After (1 s) has passed.
    // The cap lets 8 calls out at once; the 9th call to reach the server came after the first 429's wait.
    expect(stub.stats.callTimes.length).toBeGreaterThan(8);
    expect(stub.stats.callTimes[8]! - stub.stats.rejectTimes[0]!).toBeGreaterThanOrEqual(950);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(950);
  });

  it("takes a server's rateLimits from config.json through to the runtime: the config's cap holds the burst", async () => {
    const stub = await startStubServer({ maxConcurrent: 4, delayMs: 20 });
    opened.push(stub);
    const home = await mkdtemp(path.join(tmpdir(), "omega-rate-limits-"));
    opened.push({ close: () => rm(home, { recursive: true, force: true }) });
    const configPath = path.join(home, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: [
          { name: "stub", url: stub.url, trusted: true, rateLimits: { maxConcurrentCalls: 4 } },
        ],
      }),
    );
    const connection = await connectOmegaMcpServers(await loadOmegaMcpServers({ configPath }));
    opened.push(connection);
    const toolRateLimits = await loadOmegaMcpToolRateLimits({ configPath });
    expect(toolRateLimits).toEqual({ perServer: { stub: 4 }, perApiKey: {}, serverApiKeys: {} });
    const calls = burst(connection.tools[0]!.name, 16);
    const { runtime, agent } = runtimeFor(connection.tools, calls, {
      toolRateLimits: toolRateLimits!,
    });
    const output = await runtime.run(agent, { input: "go" });
    expect(stub.stats.rejected).toBe(0);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual(
      calls.map((call) => [call.id, true]),
    );
  });

  it("with toolRetry too, a 429 waits the server's Retry-After: toolRetry does not resend it at once", async () => {
    const stub = await startStubServer({ maxConcurrent: 0, delayMs: 0, retryAfter: "1" });
    opened.push(stub);
    const client = new McpHttpClient({ url: stub.url });
    opened.push(client);
    const tools = await importMcpTools(client, { source: "stub", trustedServer: true });
    const { runtime, agent } = runtimeFor(tools, burst(tools[0]!.name, 1), {
      toolRateLimits: { perServer: { stub: 4 }, rateLimitRetries: 1 },
    });
    const output = await runtime.run(
      agent,
      { input: "go" },
      { toolRetry: { maxRetries: 2, initialDelayMs: 0, jitter: false } },
    );
    expect(output.toolResults[0]?.ok).toBe(false);
    // One send and one retry from the limiter, a second after the first: no extra sends from toolRetry.
    expect(stub.stats.callTimes).toHaveLength(2);
    expect(stub.stats.callTimes[1]! - stub.stats.callTimes[0]!).toBeGreaterThanOrEqual(950);
  });
});

/** A tool on the `SEARCH_API_KEY` key (or on no key) that throws what `outcomes` says, one entry per run of its body. */
function scriptedKeyTool(
  outcomes: Array<"429" | "error" | "ok">,
  options: { readonly readOnly?: boolean; readonly keyed?: boolean } = {},
) {
  const runs = { count: 0 };
  const definition = tool({
    name: "search",
    description: "Search one term.",
    inputSchema: { q: "string" },
    annotations: {
      readOnly: options.readOnly ?? true,
      approval: { mode: "never", reason: "test fixture" },
      ...(options.keyed === false ? {} : { metadata: { rateLimitKey: "SEARCH_API_KEY" } }),
    },
    execute: async ({ q }: { q: string }) => {
      const outcome = outcomes[Math.min(runs.count, outcomes.length - 1)];
      runs.count += 1;
      if (outcome === "429") throw rateLimitedError(null);
      if (outcome === "error") throw new Error("The search backend failed.");
      return { q };
    },
  });
  return { definition, runs };
}

function keyToolRuntime(
  definition: ToolDefinition,
  options: {
    readonly toolRateLimits?: OmegaRuntimeOptions["toolRateLimits"];
    readonly middleware?: OmegaRuntimeOptions["middleware"];
  } = {},
) {
  if (options.middleware === undefined)
    return runtimeFor([definition], burst(definition.name, 1), options);
  const { agent } = runtimeFor([definition], burst(definition.name, 1));
  const registry = new ToolRegistry();
  registry.register(definition);
  const provider = scriptedModel({
    id: "rate-limit-model",
    turns: [{ content: "", toolCalls: burst(definition.name, 1) }, "Done."],
  });
  const wrapped = new OmegaRuntime({
    autoTracing: false,
    providers: new ProviderRegistry().register(provider),
    tools: registry,
    middleware: options.middleware,
    ...(options.toolRateLimits === undefined ? {} : { toolRateLimits: options.toolRateLimits }),
  });
  return { runtime: wrapped, agent };
}

describe("OmegaRuntime toolRateLimits with toolRetry", () => {
  const toolRetry = { maxRetries: 2, initialDelayMs: 0, jitter: false } as const;
  const limits = () =>
    createToolRateLimiter({
      perApiKey: { SEARCH_API_KEY: 1 },
      rateLimitRetries: 2,
      baseRetryDelayMs: 1,
      maxRetryDelayMs: 5,
    });

  it("leaves a 429 to the limiter: it is sent rateLimitRetries + 1 times, each retry after the limiter's wait", async () => {
    const { definition, runs } = scriptedKeyTool(["429"]);
    const limiter = limits();
    const { runtime, agent } = keyToolRuntime(definition, { toolRateLimits: limiter });
    const output = await runtime.run(agent, { input: "go" }, { toolRetry });
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(runs.count).toBe(3);
    expect(limiter.stats()["apiKey:SEARCH_API_KEY"]).toMatchObject({ rateLimited: 3, retries: 2 });
  });

  it("retries a 429 for a tool toolRetry does not cover (not read-only), and the call can then succeed", async () => {
    const { definition, runs } = scriptedKeyTool(["429", "ok"], { readOnly: false });
    const limiter = limits();
    const { runtime, agent } = keyToolRuntime(definition, { toolRateLimits: limiter });
    const output = await runtime.run(agent, { input: "go" }, { toolRetry });
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(runs.count).toBe(2);
    expect(limiter.stats()["apiKey:SEARCH_API_KEY"]).toMatchObject({ rateLimited: 1, retries: 1 });
  });

  it("does the same when the runtime runs the toolRetry loop for wrapToolExecution hooks", async () => {
    const { definition, runs } = scriptedKeyTool(["429"]);
    const limiter = limits();
    let executions = 0;
    const { runtime, agent } = keyToolRuntime(definition, {
      toolRateLimits: limiter,
      middleware: [
        {
          name: "count",
          async wrapToolExecution(_call, next) {
            executions += 1;
            return next();
          },
        },
      ],
    });
    const output = await runtime.run(agent, { input: "go" }, { toolRetry });
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(runs.count).toBe(3);
    expect(executions).toBe(1);
    expect(limiter.stats()["apiKey:SEARCH_API_KEY"]).toMatchObject({ rateLimited: 3, retries: 2 });
  });

  it("still lets toolRetry retry any other failure of a limited call", async () => {
    const { definition, runs } = scriptedKeyTool(["error", "ok"]);
    const limiter = limits();
    const { runtime, agent } = keyToolRuntime(definition, { toolRateLimits: limiter });
    const output = await runtime.run(agent, { input: "go" }, { toolRetry });
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(runs.count).toBe(2);
    expect(limiter.stats()["apiKey:SEARCH_API_KEY"]).toMatchObject({ rateLimited: 0, retries: 0 });
  });

  it("a tool with no server and no rateLimitKey is not limited: its marked 429 is not retried by the limiter, only by toolRetry", async () => {
    const alone = scriptedKeyTool(["429"], { keyed: false });
    const limiter = limits();
    const first = keyToolRuntime(alone.definition, { toolRateLimits: limiter });
    expect((await first.runtime.run(first.agent, { input: "go" })).toolResults[0]?.ok).toBe(false);
    expect(alone.runs.count).toBe(1);
    const retried = scriptedKeyTool(["429"], { keyed: false });
    const second = keyToolRuntime(retried.definition, { toolRateLimits: limiter });
    await second.runtime.run(second.agent, { input: "go" }, { toolRetry });
    expect(retried.runs.count).toBe(3);
    expect(limiter.stats()).toEqual({});
  });

  it("changes nothing for toolRetry without toolRateLimits", async () => {
    const { definition, runs } = scriptedKeyTool(["429"]);
    const { runtime, agent } = keyToolRuntime(definition);
    const output = await runtime.run(agent, { input: "go" }, { toolRetry });
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(runs.count).toBe(3);
  });
});
