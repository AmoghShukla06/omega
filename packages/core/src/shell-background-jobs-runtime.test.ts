// Background shell jobs inside OmegaRuntime: the run-end reap, the model-bound secret screen and the verify gate.
// Scripted providers, fixture tools and a real LocalSandbox; no live model or provider network call.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, LocalSandbox, OmegaRuntime, ProviderRegistry, ToolRegistry, VERIFY_GATE_NUDGE_TEXT, createBaselineBashTools,
  type AgentSpec, type JsonObject, type Message, type ModelRequest, type ModelResponse, type RuntimePendingToolTurn,
  type ToolCall, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeOptions, OmegaRuntimeRunOptions } from "./runtime.js";

const done: ModelResponse = { content: "Done." };
const toolCall = (name: string, args: JsonObject = {}, id = name): ToolCall => ({ id, name, arguments: args });
const turn = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\d+ \(.*\) Z/u.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
}
async function eventually(check: () => boolean, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await new Promise((resolve) => setTimeout(resolve, 50)); }
  return check();
}
async function pidFrom(file: string): Promise<number> {
  expect(await eventually(() => existsSync(file) && /\d+/u.test(readFileSync(file, "utf8")))).toBe(true);
  return Number(readFileSync(file, "utf8").trim());
}

describe("run-end reap of background jobs and blocking-call orphans", () => {
  let root = "";
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), "omega-shell-jobs-run-")); });
  afterAll(() => { if (root !== "") rmSync(root, { recursive: true, force: true }); });

  function realRun(script: (index: number, request: ModelRequest) => Promise<ModelResponse>, options: { readonly sandbox?: "local" | "none"; readonly extra?: ToolDefinition[]; readonly approveTool?: OmegaRuntimeOptions["approveTool"] } = {}) {
    const trace = new InMemoryTraceSink(), sandbox = new LocalSandbox({ mode: "local", root });
    const tools = new ToolRegistry({ validateInput: true });
    for (const tool of [...createBaselineBashTools({ backgroundJobs: true, allowNetwork: false }), ...(options.extra ?? [])]) tools.register(tool);
    let calls = 0;
    const provider = { id: "shell-jobs-script", supports: ["text"] as const, async generate(request: ModelRequest) { return script(calls++, request); } };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), tools, trace, maxTurns: 8,
      ...(options.sandbox === "none" ? {} : { sandboxFactory: () => sandbox }), approveTool: options.approveTool ?? (() => ({ approved: true }))
    });
    const spec: AgentSpec = { id: "shell-jobs", name: "Jobs", instructions: "Run it", model: provider.id,
      tools: tools.list().map((tool) => tool.name), sandbox: options.sandbox === "none" ? { mode: "none" } : { mode: "local", root } };
    return { trace, run: (options: OmegaRuntimeRunOptions = {}) => runtime.run(spec, { input: "Run it", sessionId: "shell-jobs" }, options) };
  }
  const reaped = (trace: InMemoryTraceSink) => trace.events.filter((event) => event.kind === "shell.orphan_reaped").map((event) => event.data);

  it.each(["success", "abort", "provider throw"])("5: a run ending in %s leaves the job pid dead and logs shell.orphan_reaped", async (ending) => {
    const file = join(root, `job-${ending.replace(" ", "-")}.pid`);
    const controller = new AbortController();
    const f = realRun(async (index) => {
      if (index === 0) return turn(toolCall("shell", { command: `echo $$ > ${file}; exec sleep 300`, background: true }));
      await pidFrom(file);
      if (ending === "abort") { controller.abort(new Error("operator stop")); throw new Error("aborted"); }
      if (ending === "provider throw") throw new Error("provider down");
      return done;
    });
    const outcome = f.run({ signal: controller.signal });
    if (ending === "success") await outcome; else await expect(outcome).rejects.toThrow();
    const pid = await pidFrom(file);
    expect(await eventually(() => !pidAlive(pid))).toBe(true);
    const events = reaped(f.trace);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ command: "echo" });
    expect(String(events[0]!.jobId)).toMatch(/^job_[0-9a-f]{12}$/u);
    expect(JSON.stringify(events[0])).not.toContain("exec sleep");
  });

  it("5b: a `&` child a blocking call left running is killed at run end and logged by pid and name", async () => {
    const file = join(root, "orphan.pid");
    const f = realRun(async (index) => index === 0
      ? turn(toolCall("shell", { command: `sleep 300 > /dev/null 2>&1 & echo $! > ${file}` }))
      : done);
    await f.run();
    const pid = await pidFrom(file);
    expect(await eventually(() => !pidAlive(pid))).toBe(true);
    const events = reaped(f.trace);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ command: "sleep" });
    expect(typeof events[0]!.pid).toBe("number");
  });

  it("5c: a run that suspends for approval kills its job, and the resumed run starts with an empty table", async () => {
    const file = join(root, "job-suspend.pid");
    const inspect: ToolDefinition = { name: "inspect", description: "Fixture", inputSchema: { type: "object" }, execute: () => ({ read: true }),
      annotations: { readOnly: true, approval: { mode: "always" } } };
    let saved: RuntimePendingToolTurn | undefined;
    const f = realRun(async (index) => index === 0
      ? turn(toolCall("shell", { command: `echo $$ > ${file}; exec sleep 300`, background: true }))
      : (await pidFrom(file), turn(toolCall("inspect"))), {
      extra: [inspect],
      approveTool: (request) => { if (request.toolName === "inspect") throw new Error("Approval suspended"); return { approved: true }; }
    });
    await expect(f.run({ onToolApprovalPending: ({ index, messages }) => { saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; } }))
      .rejects.toThrow("Approval suspended");
    expect(saved).toBeDefined();
    const pid = await pidFrom(file);
    expect(await eventually(() => !pidAlive(pid))).toBe(true);
    let listed: JsonObject | undefined;
    const resumed = realRun(async (index, request) => {
      if (index === 0) return turn(toolCall("shell_output", {}));
      listed = JSON.parse(String(request.messages.at(-1)!.content)) as JsonObject;
      return done;
    }, { extra: [inspect] });
    await resumed.run({ pendingToolTurn: saved! });
    expect(listed).toEqual({ jobs: [] });
  });

  it("12c: under OmegaRuntime a Noop sandbox refuses a background start as background_unsupported", async () => {
    let refusal = "";
    const f = realRun(async (index, request) => {
      if (index === 0) return turn(toolCall("shell", { command: "sleep 1", background: true }));
      refusal = String(request.messages.at(-1)!.content);
      return done;
    }, { sandbox: "none" });
    await f.run();
    expect(refusal).toContain("background_unsupported");
    expect(refusal).toContain("none");
    expect(refusal).not.toContain("background_unavailable");
  });

  it("11b: a secret a job printed reaches the model only masked", async () => {
    const key = "AKIA" + "ABCDEFGHIJKLMNOP";
    const requests: ModelRequest[] = [];
    let jobId = "";
    const f = realRun(async (index, request) => {
      requests.push({ ...request, messages: [...request.messages] });
      if (index === 0) return turn(toolCall("shell", { command: `echo aws_access_key_id=${key}`, background: true }));
      if (index === 1) {
        jobId = String((JSON.parse(String(request.messages.at(-1)!.content)) as JsonObject).jobId);
        return turn(toolCall("shell_output", { jobId, waitMs: 10_000 }));
      }
      return done;
    });
    await f.run();
    const toolMessages = requests.at(-1)!.messages.filter((message: Message) => message.role === "tool");
    expect(JSON.stringify(toolMessages)).toContain("exited");
    expect(JSON.stringify(toolMessages)).not.toContain(key);
  });
});

// Fixture tools: the gate reads names, arguments and results only.
const JOB = "job_0123456789ab";
const tool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Fixture", inputSchema: { type: "object" }, execute,
  annotations: { approval: { mode: "never" } }
});
const mutation = () => tool("file_write", () => ({ written: true }));
const shell = () => tool("shell", (args) => args.background === true
  ? { background: true, jobId: JOB, state: "running", wallClockMs: 1_000 } : { exitCode: 0, timedOut: false });
const output = (content: JsonObject = { jobId: JOB, state: "exited", exitCode: 0, stdout: "ok\n", stderr: "" }) => tool("shell_output", () => content);
const kill = () => tool("shell_kill", () => ({ jobId: JOB, state: "killed" }));
const start = (command = "npm test") => turn(toolCall("shell", { command, background: true }));
const read = () => turn(toolCall("shell_output", { jobId: JOB }));
const write = () => turn(toolCall("file_write"));

function registry(...tools: ToolDefinition[]): ToolRegistry {
  const result = new ToolRegistry({ validateInput: true });
  tools.forEach((item) => result.register(item));
  return result;
}
function fixture(tools: ToolRegistry, script: readonly ModelResponse[], options: Partial<OmegaRuntimeOptions> = {}) {
  const trace = new InMemoryTraceSink(), requests: ModelRequest[] = [];
  const provider = { id: "shell-jobs-verify", supports: ["text"] as const, async generate(request: ModelRequest) {
    requests.push({ ...request, messages: [...request.messages] });
    const response = script[Math.min(requests.length - 1, script.length - 1)];
    if (!response) throw new Error("Unexpected provider request");
    return response;
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace, maxTurns: 16, ...options });
  const spec: AgentSpec = { id: "shell-jobs-verify", name: "Verify", instructions: "Do the task", model: provider.id,
    tools: tools.list().map((item) => item.name), sandbox: { mode: "none" } };
  return {
    requests,
    events: () => trace.events.filter((event) => event.kind === "model.verify_before_finish.continued"),
    nudges: () => (requests.at(-1)?.messages ?? []).filter((message: Message) =>
      message.role === "user" && message.content === VERIFY_GATE_NUDGE_TEXT).length,
    run: (options: OmegaRuntimeRunOptions = { verifyBeforeFinish: { maxContinuations: 2 } }) =>
      runtime.run(spec, { input: "Do the task", sessionId: "shell-jobs-verify" }, options)
  };
}

describe("14: verify-before-finish with background shell jobs", () => {
  it("an unread background job keeps verification needed", async () => {
    const f = fixture(registry(mutation(), shell(), output()), [write(), start(), done]);
    await f.run();
    expect(f.events()).toHaveLength(2);
  });

  it("a background start alone arms verification", async () => {
    const f = fixture(registry(shell(), output()), [start(), done]);
    await f.run();
    expect(f.events()).toHaveLength(2);
  });

  it("reading state exited with exitCode 0 clears it", async () => {
    const f = fixture(registry(mutation(), shell(), output()), [write(), start(), read(), done]);
    await f.run();
    expect(f.events()).toHaveLength(0);
    expect(f.requests).toHaveLength(4);
  });

  it("an edit between the start and the read keeps verification needed", async () => {
    const f = fixture(registry(mutation(), shell(), output()), [start(), write(), read(), done]);
    await f.run();
    expect(f.events()).toHaveLength(2);
  });

  it.each([
    ["running", { jobId: JOB, state: "running", stdout: "", stderr: "" }],
    ["exited 1", { jobId: JOB, state: "exited", exitCode: 1, stdout: "", stderr: "" }],
    ["timed_out", { jobId: JOB, state: "timed_out", timedOut: true, exitCode: 0, stdout: "", stderr: "" }],
    ["killed", { jobId: JOB, state: "killed", exitCode: 0, stdout: "", stderr: "" }],
    ["exited 0 with a warning", { jobId: JOB, state: "exited", exitCode: 0, warning: "A protected path changed", stdout: "", stderr: "" }]
  ])("a read reporting %s does not clear it", async (_label, content) => {
    const f = fixture(registry(mutation(), shell(), output(content as JsonObject)), [write(), start(), read(), done]);
    await f.run();
    expect(f.events()).toHaveLength(2);
  });

  it("shell_output of an unknown job does not clear it, and a read alone does not arm it", async () => {
    const dirty = fixture(registry(mutation(), output()), [write(), read(), done]);
    await dirty.run();
    expect(dirty.events()).toHaveLength(2);
    const clean = fixture(registry(output()), [read(), done]);
    await clean.run();
    expect(clean.events()).toHaveLength(0);
  });

  it("shell_kill arms verification", async () => {
    const f = fixture(registry(shell(), output(), kill()), [start(), read(), turn(toolCall("shell_kill", { jobId: JOB })), done]);
    await f.run();
    expect(f.events()).toHaveLength(2);
    const afterCheck = fixture(registry(shell(), kill()), [turn(toolCall("shell", { command: "npm test" })), turn(toolCall("shell_kill", { jobId: JOB })), done]);
    await afterCheck.run();
    expect(afterCheck.events()).toHaveLength(2);
  });

  it("a resumed run cannot clear verification with a job started before the suspension", async () => {
    const inspect = { ...tool("inspect", () => ({ read: true })), annotations: { readOnly: true, approval: { mode: "always" as const } } };
    const tools = registry(mutation(), shell(), output(), inspect);
    let saved: RuntimePendingToolTurn | undefined;
    const first = fixture(tools, [write(), start(), turn(toolCall("inspect"))], { approveTool: () => { throw new Error("Approval suspended"); } });
    await expect(first.run({ verifyBeforeFinish: { maxContinuations: 2 }, onToolApprovalPending: ({ index, messages }) => {
      saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
    } })).rejects.toThrow("Approval suspended");
    expect(saved).toBeDefined();
    const after = fixture(tools, [read(), done], { approveTool: () => ({ approved: true }) });
    await after.run({ verifyBeforeFinish: { maxContinuations: 2 }, pendingToolTurn: saved! });
    expect(after.events()).toHaveLength(2);
  });

  it("the strict gate clears only for a start that invokes an entry point and a read whose tests ran", async () => {
    const gate = (invokes: boolean) => ({
      invokesEntryPoint: (call: ToolCall) => invokes && call.name === "shell",
      entryPointsFound: () => true, graderPathsAbsent: () => false,
      testsRan: (call: ToolCall) => call.name === "shell_output"
    });
    const pass = fixture(registry(mutation(), shell(), output()), [write(), start(), read(), done]);
    await pass.run({ verifyGate: gate(true) });
    expect(pass.nudges()).toBe(0);
    const miss = fixture(registry(mutation(), shell(), output()), [write(), start(), read(), done, done]);
    await miss.run({ verifyGate: gate(false) });
    expect(miss.nudges()).toBe(1);
  });
});
