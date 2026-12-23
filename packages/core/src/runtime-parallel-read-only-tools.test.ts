import { describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createOmega,
  defineTool,
  type ModelProvider,
  type ModelResponse,
  type ToolAnnotations,
  type ToolApprovalRequest,
  type ToolCall,
} from "./index.js";

// `toolConcurrency` defaults to 1. Above 1, one response's read-only calls overlap, and every other
// call (not read-only, approval-gated, marked serial, or with no annotations at all) runs alone, in
// order. Above 1 the scheduler reads a host `approvalRequired` callback once to place a call; the
// approval check keeps a reason it gave and reads the callback again only after "no reason", so a
// reason is never lost and a posture the host switched mid-batch still asks.

type Span = { readonly id: string; readonly start: number; readonly end: number };

/**
 * Tool bodies that wait until a whole window of calls is waiting, then release it in reverse start
 * order (later calls finish first). `windows` lists the expected window sizes in turn, so overlap is
 * proven by counting, never by timing: a window that never fills times the test out.
 */
function harness(
  options: {
    readonly toolConcurrency?: number;
    readonly approveTool?: boolean;
    readonly screenUntrustedToolResults?: boolean;
  } = {},
) {
  let now = 0;
  let inFlight = 0;
  let peak = 0;
  let windows: number[] = [];
  const spans: Span[] = [];
  const started: string[] = [];
  const waiting = new Map<string, () => void>();
  const releaseIfFull = (): void => {
    if (waiting.size < (windows[0] ?? 1)) return;
    windows = windows.slice(1);
    const window = [...waiting.entries()].reverse();
    waiting.clear();
    // After the last caller has started awaiting, so the reverse order holds for every call.
    queueMicrotask(() => {
      for (const [, release] of window) release();
    });
  };
  const body = async (input: { id: string }): Promise<{ id: string }> => {
    const start = ++now;
    started.push(input.id);
    peak = Math.max(peak, ++inFlight);
    await new Promise<void>((resolve) => {
      waiting.set(input.id, resolve);
      releaseIfFull();
    });
    inFlight -= 1;
    spans.push({ id: input.id, start, end: ++now });
    return { id: input.id };
  };
  const tool = (name: string, annotations: ToolAnnotations | undefined) =>
    defineTool({
      name,
      description: `${name} probe`,
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      ...(annotations !== undefined ? { annotations } : {}),
      execute: body,
    });
  const tools = new ToolRegistry()
    .register(tool("read", { readOnly: true, risk: "low" }))
    .register(tool("write", { readOnly: false, risk: "low", approval: { mode: "never" } }))
    .register(tool("gated_read", { readOnly: true, risk: "low", approval: { mode: "always" } }))
    .register(tool("risky_read", { readOnly: true, risk: "high", approval: { mode: "never" } }))
    .register(
      tool("cursor_read", { readOnly: true, risk: "low", metadata: { executionOrder: "serial" } }),
    )
    .register(tool("unknown", undefined));
  const run = async (calls: readonly ToolCall[], expectedWindows: readonly number[]) => {
    windows = [...expectedWindows];
    let turns = 0;
    const provider: ModelProvider = {
      id: "parallel-read-only-model",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turns += 1;
        return turns === 1 ? { content: "Working.", toolCalls: [...calls] } : { content: "Done." };
      },
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      ...(options.toolConcurrency !== undefined
        ? { toolConcurrency: options.toolConcurrency }
        : {}),
      ...(options.approveTool === true ? { approveTool: () => ({ approved: true }) } : {}),
      ...(options.screenUntrustedToolResults !== undefined
        ? { screenUntrustedToolResults: options.screenUntrustedToolResults }
        : {}),
      unannotatedTools: "allow",
    });
    const output = await runtime.run(
      {
        id: "probe",
        name: "Probe",
        instructions: "Probe.",
        model: provider.id,
        tools: ["read", "write", "gated_read", "risky_read", "cursor_read", "unknown"],
        sandbox: { mode: "none" },
      },
      { input: "go" },
    );
    const toolMessageOrder = output.messages
      .filter((message) => message.role === "tool")
      .map((message) => message.toolCallId);
    return { runtime, output, toolMessageOrder };
  };
  const span = (id: string): Span => spans.find((entry) => entry.id === id)!;
  return {
    run,
    span,
    started,
    get peak() {
      return peak;
    },
  };
}

const call = (name: string, id: string): ToolCall => ({ id, name, arguments: { id } });

describe("default toolConcurrency", () => {
  it("is 1 with or without approvalRequired, and an explicit value keeps its meaning", () => {
    const approvalRequired = (): string | undefined => undefined;
    expect(new OmegaRuntime({}).toolConcurrency).toBe(1);
    expect(new OmegaRuntime({ approvalRequired }).toolConcurrency).toBe(1);
    expect(new OmegaRuntime({ toolConcurrency: 4 }).toolConcurrency).toBe(4);
    expect(new OmegaRuntime({ approvalRequired, toolConcurrency: 4 }).toolConcurrency).toBe(4);
    expect(createOmega({}).runtime.toolConcurrency).toBe(1);
    expect(createOmega({ toolConcurrency: 4 }).runtime.toolConcurrency).toBe(4);
  });

  it("runs one response's read-only calls one at a time, in call order", async () => {
    const probe = harness();
    const { runtime, output } = await probe.run(
      [call("read", "r0"), call("read", "r1"), call("read", "r2")],
      [1, 1, 1],
    );
    expect(runtime.toolConcurrency).toBe(1);
    expect(probe.peak).toBe(1);
    expect(probe.started).toEqual(["r0", "r1", "r2"]);
    expect(output.toolResults.map((result) => result.id)).toEqual(["r0", "r1", "r2"]);
  });
});

describe("toolConcurrency 4", () => {
  it("runs one response's read-only calls together and returns results in call order", async () => {
    const probe = harness({ toolConcurrency: 4 });
    const { output, toolMessageOrder } = await probe.run(
      [call("read", "r0"), call("read", "r1"), call("read", "r2")],
      [3],
    );
    expect(probe.peak).toBe(3);
    // Released in reverse, so r2 finished first; the model still reads r0, r1, r2.
    expect(probe.span("r2").end).toBeLessThan(probe.span("r0").end);
    expect(output.toolResults.map((result) => result.id)).toEqual(["r0", "r1", "r2"]);
    expect(toolMessageOrder).toEqual(["r0", "r1", "r2"]);
    expect(output.content).toBe("Done.");
  });

  it("caps a batch of read-only calls at 4", async () => {
    const probe = harness({ toolConcurrency: 4 });
    const ids = ["r0", "r1", "r2", "r3", "r4", "r5"];
    const { output } = await probe.run(
      ids.map((id) => call("read", id)),
      [4, 2],
    );
    expect(probe.peak).toBe(4);
    expect(output.toolResults.map((result) => result.id)).toEqual(ids);
  });

  it("makes a write a barrier: read, write, read runs one at a time in order", async () => {
    const probe = harness({ toolConcurrency: 4 });
    const { output, toolMessageOrder } = await probe.run(
      [call("read", "r0"), call("write", "w1"), call("read", "r2")],
      [1, 1, 1],
    );
    expect(probe.peak).toBe(1);
    expect(probe.started).toEqual(["r0", "w1", "r2"]);
    expect(probe.span("w1").start).toBeGreaterThan(probe.span("r0").end);
    expect(probe.span("r2").start).toBeGreaterThan(probe.span("w1").end);
    expect(output.toolResults.map((result) => result.id)).toEqual(["r0", "w1", "r2"]);
    expect(toolMessageOrder).toEqual(["r0", "w1", "r2"]);
  });

  it("overlaps the reads on each side of a write but never across it", async () => {
    const probe = harness({ toolConcurrency: 4 });
    const ids = ["r0", "r1", "w2", "r3", "r4"];
    const { output, toolMessageOrder } = await probe.run(
      ids.map((id) => call(id.startsWith("w") ? "write" : "read", id)),
      [2, 1, 2],
    );
    expect(probe.peak).toBe(2);
    const before = Math.max(probe.span("r0").end, probe.span("r1").end);
    expect(probe.span("w2").start).toBeGreaterThan(before);
    expect(Math.min(probe.span("r3").start, probe.span("r4").start)).toBeGreaterThan(
      probe.span("w2").end,
    );
    expect(probe.span("r1").start).toBeLessThan(probe.span("r0").end); // r0 and r1 overlapped
    expect(probe.span("r4").start).toBeLessThan(probe.span("r3").end); // r3 and r4 overlapped
    expect(output.toolResults.map((result) => result.id)).toEqual(ids);
    expect(toolMessageOrder).toEqual(ids);
  });

  it("runs a read-only tool marked executionOrder serial alone, between the reads", async () => {
    const probe = harness({ toolConcurrency: 4 });
    const ids = ["r0", "r1", "s2", "s3", "r4"];
    const { output } = await probe.run(
      ids.map((id) => call(id.startsWith("s") ? "cursor_read" : "read", id)),
      [2, 1, 1, 1],
    );
    expect(probe.peak).toBe(2);
    expect(probe.span("s2").start).toBeGreaterThan(
      Math.max(probe.span("r0").end, probe.span("r1").end),
    );
    expect(probe.span("s3").start).toBeGreaterThan(probe.span("s2").end);
    expect(probe.span("r4").start).toBeGreaterThan(probe.span("s3").end);
    expect(output.toolResults.map((result) => result.id)).toEqual(ids);
  });

  it("runs read-only calls that need approval one at a time", async () => {
    const probe = harness({ toolConcurrency: 4, approveTool: true });
    const { output } = await probe.run(
      [call("gated_read", "g0"), call("gated_read", "g1"), call("gated_read", "g2")],
      [1, 1, 1],
    );
    expect(probe.peak).toBe(1);
    expect(probe.started).toEqual(["g0", "g1", "g2"]);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual([
      ["g0", true],
      ["g1", true],
      ["g2", true],
    ]);
  });

  it("runs tools with no annotations one at a time", async () => {
    const probe = harness({ toolConcurrency: 4 });
    const { output } = await probe.run(
      [call("unknown", "u0"), call("unknown", "u1"), call("read", "r2")],
      [1, 1, 1],
    );
    expect(probe.peak).toBe(1);
    expect(probe.started).toEqual(["u0", "u1", "r2"]);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual([
      ["u0", true],
      ["u1", true],
      ["r2", true],
    ]);
  });

  it("runs read-only calls of risk high one at a time while tool results are screened", async () => {
    // Screening is on by default: a flagged result would escalate the run by the read's declared
    // risk, so such a read is checked after every earlier call of its turn.
    const probe = harness({ toolConcurrency: 4 });
    const { output } = await probe.run(
      [call("risky_read", "h0"), call("risky_read", "h1"), call("risky_read", "h2")],
      [1, 1, 1],
    );
    expect(probe.peak).toBe(1);
    expect(probe.started).toEqual(["h0", "h1", "h2"]);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual([
      ["h0", true],
      ["h1", true],
      ["h2", true],
    ]);
  });

  it("overlaps the same risk-high reads once tool-result screening is turned off", async () => {
    const probe = harness({ toolConcurrency: 4, screenUntrustedToolResults: false });
    const { output } = await probe.run(
      [call("risky_read", "h0"), call("risky_read", "h1"), call("risky_read", "h2")],
      [3],
    );
    expect(probe.peak).toBe(3);
    expect(output.toolResults.map((result) => result.id)).toEqual(["h0", "h1", "h2"]);
  });
});

function scriptedModel(calls: readonly ToolCall[]): ModelProvider {
  let turns = 0;
  return {
    id: "approval-model",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turns += 1;
      return turns === 1 ? { content: "", toolCalls: [...calls] } : { content: "Done." };
    },
  };
}

const keyedReadTool = (name: string, execute: (input: { k: string }) => Promise<{ k: string }>) =>
  defineTool({
    name,
    description: `${name} probe`,
    inputSchema: {
      type: "object",
      properties: { k: { type: "string" } },
      required: ["k"],
      additionalProperties: false,
    },
    annotations: { readOnly: true, risk: "low", approval: { mode: "never" } },
    execute,
  });

const approvalAgent = (tool: string, toolConcurrency?: number) => ({
  id: "approval-probe",
  name: "Approval probe",
  instructions: "Probe.",
  model: "approval-model",
  tools: [tool],
  sandbox: { mode: "none" as const },
  ...(toolConcurrency !== undefined ? { toolConcurrency } : {}),
});

const keyedCalls = (name: string, keys: readonly string[]): ToolCall[] =>
  keys.map((k, n) => ({ id: `c${n}`, name, arguments: { k } }));

describe("approvalRequired: the scheduler's reason is kept, and no reason is read again", () => {
  // An agent-level toolConcurrency above 1 makes the scheduler read the callback to place each call.
  // The approval check reuses a reason from that reading instead of reading the callback again, so a
  // callback that keeps state cannot tell the scheduler "ask" and the check "no reason". After "no
  // reason" the check reads the callback again, as at 1, so a host posture switch still asks.
  const firstUsePerTool = async (agentToolConcurrency: number | undefined) => {
    const ran: string[] = [];
    const asked: string[] = [];
    const policyReads: string[] = [];
    const seen = new Set<string>();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scriptedModel(keyedCalls("read_secret", ["a", "b"])),
      ),
      tools: new ToolRegistry().register(
        keyedReadTool("read_secret", async (input) => {
          ran.push(input.k);
          return { k: input.k };
        }),
      ),
      streaming: "off",
      approvalRequired: (tool, toolCall) => {
        policyReads.push(toolCall.id);
        const name = tool?.name ?? "unknown";
        if (seen.has(name)) return undefined;
        seen.add(name);
        return "First use of this tool.";
      },
      approveTool: (request: ToolApprovalRequest) => {
        asked.push(request.callId);
        return { approved: false, reason: "Denied by the reviewer." };
      },
    });
    const output = await runtime.run(approvalAgent("read_secret", agentToolConcurrency), {
      input: "go",
    });
    return { ran, asked, policyReads, output };
  };

  it("asks approveTool for an ask-on-first-use call at the default of 1", async () => {
    const { ran, asked, policyReads, output } = await firstUsePerTool(undefined);
    expect(asked).toEqual(["c0"]);
    expect(ran).toEqual(["b"]);
    expect(policyReads).toEqual(["c0", "c1"]);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual([
      ["c0", false],
      ["c1", true],
    ]);
  });

  it("asks approveTool for the same call when an agent sets toolConcurrency 4", async () => {
    const { ran, asked, policyReads, output } = await firstUsePerTool(4);
    expect(asked).toEqual(["c0"]);
    expect(ran).toEqual(["b"]);
    // c0's reason is kept for its check; c1's "no reason" is read again when it runs.
    expect(policyReads).toEqual(["c0", "c1", "c1"]);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual([
      ["c0", false],
      ["c1", true],
    ]);
  });

  it("asks for every call whose placing reading gave a reason, one approval at a time", async () => {
    // The callback answers "ask" the first time it sees a call and nothing after that, so a second
    // reading of the same call would let it run unasked.
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const keys = ["k0", "k1", "k2"];
    const reads = new Map<string, number>();
    const asked: string[] = [];
    const started: string[] = [];
    let running = 0;
    let approvalsInFlight = 0;
    let peakApprovalsInFlight = 0;
    let peakRunningDuringApproval = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(scriptedModel(keyedCalls("lookup", keys))),
      tools: new ToolRegistry().register(
        keyedReadTool("lookup", async (input) => {
          running += 1;
          started.push(input.k);
          await tick();
          running -= 1;
          return { k: input.k };
        }),
      ),
      streaming: "off",
      approvalRequired: (_tool, toolCall) => {
        const count = (reads.get(toolCall.id) ?? 0) + 1;
        reads.set(toolCall.id, count);
        return count === 1 ? "Ask the first time." : undefined;
      },
      approveTool: async (request: ToolApprovalRequest) => {
        approvalsInFlight += 1;
        peakApprovalsInFlight = Math.max(peakApprovalsInFlight, approvalsInFlight);
        peakRunningDuringApproval = Math.max(peakRunningDuringApproval, running);
        asked.push(request.callId);
        await tick();
        approvalsInFlight -= 1;
        return { approved: true };
      },
    });
    const output = await runtime.run(approvalAgent("lookup", 4), { input: "go" });
    expect(asked).toEqual(["c0", "c1", "c2"]);
    expect([...reads.entries()]).toEqual([
      ["c0", 1],
      ["c1", 1],
      ["c2", 1],
    ]);
    expect(peakApprovalsInFlight).toBe(1);
    expect(peakRunningDuringApproval).toBe(0);
    expect(started).toEqual(keys);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual([
      ["c0", true],
      ["c1", true],
      ["c2", true],
    ]);
  });

  it("fans out calls the placing reading let through, reading the callback again before each runs", async () => {
    let peak = 0;
    let running = 0;
    const reads: string[] = [];
    const asked: string[] = [];
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scriptedModel(keyedCalls("lookup", ["k0", "k1", "k2"])),
      ),
      tools: new ToolRegistry().register(
        keyedReadTool("lookup", async (input) => {
          peak = Math.max(peak, ++running);
          await tick();
          running -= 1;
          return { k: input.k };
        }),
      ),
      streaming: "off",
      approvalRequired: (_tool, toolCall) => {
        reads.push(toolCall.id);
        return undefined;
      },
      approveTool: (request: ToolApprovalRequest) => {
        asked.push(request.callId);
        return { approved: true };
      },
    });
    await runtime.run(approvalAgent("lookup", 4), { input: "go" });
    expect(peak).toBe(3);
    expect(reads).toEqual(["c0", "c1", "c2", "c0", "c1", "c2"]);
    expect(asked).toEqual([]);
  });

  it("asks for a placed read when the host switches posture before it runs, as at the default of 1", async () => {
    // Plan mode or a REDUCED directory: the host's callback starts asking while the batch is in
    // flight. c0 and c1 are placed and running when the switch lands; c2 was placed with them but
    // waits for a lane, so its approval check reads the callback again and sees the new posture.
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const started: string[] = [];
    const asked: string[] = [];
    let planMode = false;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scriptedModel(keyedCalls("lookup", ["k0", "k1", "k2"])),
      ),
      tools: new ToolRegistry().register(
        keyedReadTool("lookup", async (input) => {
          started.push(input.k);
          while (!started.includes("k0") || !started.includes("k1")) await tick();
          if (input.k === "k0") planMode = true; // the user switches to plan mode mid-batch
          await tick();
          return { k: input.k };
        }),
      ),
      streaming: "off",
      approvalRequired: () =>
        planMode ? "Plan mode: reads that leave the workspace ask." : undefined,
      approveTool: (request: ToolApprovalRequest) => {
        asked.push(request.callId);
        return { approved: false, reason: "Denied by the reviewer." };
      },
    });
    const output = await runtime.run(approvalAgent("lookup", 2), { input: "go" });
    expect(asked).toEqual(["c2"]);
    expect(started).toEqual(["k0", "k1"]);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual([
      ["c0", true],
      ["c1", true],
      ["c2", false],
    ]);
  });

  it("keeps approvals serial at the default when the callback's answer changes during a turn", async () => {
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const keys = ["c0", "c1", "c2", "c3", "c4", "c5"];
    const started: string[] = [];
    const asked: string[] = [];
    let tainted = false;
    let running = 0;
    let approvalsInFlight = 0;
    let peakApprovalsInFlight = 0;
    let peakRunningDuringApproval = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(scriptedModel(keyedCalls("fetch_page", keys))),
      tools: new ToolRegistry().register(
        keyedReadTool("fetch_page", async (input) => {
          running += 1;
          started.push(input.k);
          await tick();
          if (input.k === "c0") tainted = true; // c0 read untrusted content
          running -= 1;
          return { k: input.k };
        }),
      ),
      streaming: "off",
      approvalRequired: () => (tainted ? "Untrusted content was read in this turn." : undefined),
      approveTool: async (request: ToolApprovalRequest) => {
        approvalsInFlight += 1;
        peakApprovalsInFlight = Math.max(peakApprovalsInFlight, approvalsInFlight);
        peakRunningDuringApproval = Math.max(peakRunningDuringApproval, running);
        asked.push(request.callId);
        await tick();
        approvalsInFlight -= 1;
        return { approved: true };
      },
    });
    const output = await runtime.run(approvalAgent("fetch_page"), { input: "go" });
    expect(asked).toEqual(["c1", "c2", "c3", "c4", "c5"]);
    expect(peakApprovalsInFlight).toBe(1);
    expect(peakRunningDuringApproval).toBe(0);
    expect(started).toEqual(keys);
    expect(output.toolResults.map((result) => result.id)).toEqual(keys);
  });
});

describe("toolConcurrency with a fail_fast reliability policy", () => {
  // A failed read latches fail_fast, but sibling reads already running when it fails still run and
  // settle. At 4 the three reads start together, so all three execute; at the default of 1 the
  // siblings never start and are paired with a not-run result.
  const failFast = async (toolConcurrency: number | undefined) => {
    const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const executed: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scriptedModel(keyedCalls("lookup", ["k0", "k1", "k2"])),
      ),
      tools: new ToolRegistry().register(
        keyedReadTool("lookup", async (input) => {
          executed.push(input.k);
          if (input.k === "k0") {
            await tick(0);
            throw new Error("lookup failed");
          }
          await tick(5);
          return { k: input.k };
        }),
      ),
      streaming: "off",
      ...(toolConcurrency !== undefined ? { toolConcurrency } : {}),
    });
    const output = await runtime.run(
      { ...approvalAgent("lookup"), reliabilityPolicy: { default: "fail_fast" } },
      { input: "go" },
    );
    return { executed, output };
  };

  it("lets sibling reads that already started settle at toolConcurrency 4", async () => {
    const { executed, output } = await failFast(4);
    expect([...executed].sort()).toEqual(["k0", "k1", "k2"]);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual([
      ["c0", false],
      ["c1", true],
      ["c2", true],
    ]);
    expect(output.reliabilitySignals?.[0]?.disposition).toBe("fail_fast");
  });

  it("does not start the siblings at the default of 1", async () => {
    const { executed, output } = await failFast(undefined);
    expect(executed).toEqual(["k0"]);
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual([
      ["c0", false],
      ["c1", false],
      ["c2", false],
    ]);
    expect(output.toolResults[1]?.metadata).toMatchObject({
      runtimeNotRun: "reliability_fail_fast",
      failedToolCallId: "c0",
    });
  });
});
