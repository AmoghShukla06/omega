// The strict verify gate and background shell jobs. A background job counts as a check that ran only when a
// `shell_output` read returns that job's final state (`exited`, with its exit code), and the exit code and output are
// read as a foreground command's are. A start alone, a read while it runs, a kill and a job id the run never started
// count as nothing: they clear nothing and fail nothing, as a command that is not a check.
// Hook-level cases call the gate directly; the end-to-end cases run the harness agent (full profile, scripted model,
// real background jobs in a local sandbox). No network.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject, Message, ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolResult, VerifyGateReport } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile, leanProfile } from "./profiles.js";
import { createVerifyGate } from "./verify-gate.js";

const PASS_OUTPUT = "# tests 1\n# pass 1\n# fail 0\n";
// run.sh and fail.sh outlast the start's short wait, so the start reports them running; quick.sh ends within it.
const RUNNERS: Readonly<Record<string, string>> = {
  "tests/quick.sh": `#!/bin/sh\nprintf '${PASS_OUTPUT.replaceAll("\n", "\\n")}'\n`,
  "tests/run.sh": `#!/bin/sh\nsleep 1\nprintf '${PASS_OUTPUT.replaceAll("\n", "\\n")}'\n`,
  "tests/fail.sh": `#!/bin/sh\nsleep 1\nprintf '${PASS_OUTPUT.replaceAll("\n", "\\n")}'\nexit 1\n`,
  "tests/slow.sh": `#!/bin/sh\nsleep 30\nprintf '${PASS_OUTPUT.replaceAll("\n", "\\n")}'\n`
};

const roots: string[] = [];
function workspace(): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "background-"));
  roots.push(root);
  for (const [name, text] of Object.entries(RUNNERS)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
    chmodSync(join(root, name), 0o755);
  }
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// ── The gate's hooks ─────────────────────────────────────────────────────────────────────────────────────────────────
type Gate = ReturnType<typeof createVerifyGate>;
/** The gate's tool-result observer, read through an accessor so that a gate without it observes nothing. */
const observe = (gate: Gate, call: ToolCall, result: ToolResult): void => {
  (gate as unknown as { observeToolResult?: (call: ToolCall, result: ToolResult) => void }).observeToolResult?.(call, result);
};
/** The gate's `testsRan`, answered undefined when the gate has none, so that the assertion fails rather than throws. */
const ran = (gate: Gate, call: ToolCall, result: ToolResult): boolean | undefined => gate.testsRan?.(call, result);

const JOB = "job_0123456789ab";
const start = (command = "bash tests/run.sh", id = "s1"): ToolCall => ({ id, name: "shell", arguments: { command, background: true } });
const started = (jobId = JOB, id = "s1"): ToolResult => ({ id, name: "shell", ok: true, content: { background: true, jobId, state: "running", wallClockMs: 1_800_000 } });
const read = (jobId = JOB, id = "r1", extra: JsonObject = {}): ToolCall => ({ id, name: "shell_output", arguments: { jobId, ...extra } });
const readResult = (content: JsonObject, id = "r1"): ToolResult => ({ id, name: "shell_output", ok: true, content: { jobId: JOB, cursor: { stdout: 0, stderr: 0 }, ...content } });
const exited = (exitCode: number, stdout = PASS_OUTPUT): ToolResult => readResult({ state: "exited", exitCode, stdout, stderr: "" });

function startedGate(command?: string): Gate {
  const gate = createVerifyGate(workspace());
  observe(gate, start(command), started());
  return gate;
}

describe("the gate's hooks and a background job", () => {
  it("start only: a background start of a check invokes an entry point, and its own result shows no test ran", () => {
    const gate = createVerifyGate(workspace());
    expect(gate.invokesEntryPoint(start())).toBe(true);
    expect(gate.invokesEntryPoint({ id: "s1", name: "shell", arguments: { command: "bash tests/run.sh", background: true, wallClockMs: 60_000 } })).toBe(true);
    expect(gate.invokesEntryPoint(start("ls"))).toBe(false);
    observe(gate, start(), started());
    expect(ran(gate, start(), started())).toBe(false);
  });

  it("start only: a start whose result says the job already ended with exit 0 and passing output shows no test ran", () => {
    const gate = createVerifyGate(workspace());
    const endedAtStart: ToolResult = { id: "s1", name: "shell", ok: true, content: { background: true, jobId: JOB, state: "exited", exitCode: 0, stdout: PASS_OUTPUT } };
    observe(gate, start("bash tests/quick.sh"), endedAtStart);
    expect(ran(gate, start("bash tests/quick.sh"), endedAtStart)).toBe(false);
  });

  it("a running read shows no test ran", () => {
    const gate = startedGate();
    expect(ran(gate, read(), readResult({ state: "running", stdout: PASS_OUTPUT, stderr: "" }))).toBe(false);
  });

  it("final read, pass: the job's exited read with exit code 0 and a passing summary shows a test ran", () => {
    const gate = startedGate();
    expect(ran(gate, read(), exited(0))).toBe(true);
    expect(ran(gate, read(JOB, "r2", { waitMs: 1000 }), exited(0))).toBe(true);
  });

  it("final read, pass: the output is read as a foreground command's, so an exited 0 read without a summary shows nothing", () => {
    const gate = startedGate();
    expect(ran(gate, read(), exited(0, "done\n"))).toBe(false);
    expect(ran(gate, read(), readResult({ state: "exited", exitCode: 0, timedOut: true, stdout: PASS_OUTPUT, stderr: "" }))).toBe(false);
    expect(ran(gate, read(), { ...exited(0), ok: false })).toBe(false);
  });

  it("final read, pass: a job whose start was not a check shows nothing", () => {
    const gate = startedGate("ls");
    expect(ran(gate, read(), exited(0))).toBe(false);
  });

  it("final read, fail: an exited read with a non-zero exit code shows no test ran", () => {
    const gate = startedGate();
    expect(ran(gate, read(), exited(1))).toBe(false);
  });

  it("killed: a killed or timed-out job's read shows no test ran, and the kill itself is no check", () => {
    const gate = startedGate();
    expect(gate.invokesEntryPoint({ id: "k1", name: "shell_kill", arguments: { jobId: JOB } })).toBe(false);
    expect(ran(gate, { id: "k1", name: "shell_kill", arguments: { jobId: JOB } }, { id: "k1", name: "shell_kill", ok: true, content: { jobId: JOB, state: "killed", exitCode: 0 } })).toBe(false);
    expect(ran(gate, read(), readResult({ state: "killed", exitCode: 0, stdout: PASS_OUTPUT, stderr: "" }))).toBe(false);
    expect(ran(gate, read(), readResult({ state: "timed_out", exitCode: 0, timedOut: true, stdout: PASS_OUTPUT, stderr: "" }))).toBe(false);
  });

  it("unknown id: a read of a job the run never started shows nothing, nor a read whose result names another job", () => {
    const gate = startedGate();
    expect(ran(gate, read("job_ffffffffffff"), { ...exited(0), content: { ...(exited(0).content as JsonObject), jobId: "job_ffffffffffff" } })).toBe(false);
    expect(ran(gate, read(), { ...exited(0), content: { ...(exited(0).content as JsonObject), jobId: "job_ffffffffffff" } })).toBe(false);
    expect(ran(createVerifyGate(workspace()), read(), exited(0))).toBe(false);
  });

  it("a new run forgets the jobs of the run before it", () => {
    const gate = startedGate();
    gate.startRun();
    expect(ran(gate, read(), exited(0))).toBe(false);
  });
});

// ── Through the harness agent ────────────────────────────────────────────────────────────────────────────────────────
/** One model step: a response, or a function of the job id the latest `shell` start returned. */
type Step = ModelResponse | ((jobId: string) => ModelResponse);
class ScriptedProvider implements ModelProvider {
  readonly id = "gate-background-script";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly script: readonly Step[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    const step = this.script[Math.min(this.requests.length - 1, this.script.length - 1)]!;
    if (typeof step !== "function") return step;
    const jobIds = request.messages.filter((m: Message) => m.role === "tool").flatMap((m) => String(typeof m.content === "string" ? m.content : JSON.stringify(m.content)).match(/job_[0-9a-f]{12}/gu) ?? []);
    return step(jobIds.at(-1) ?? "job_missing00000");
  }
}
const done: ModelResponse = { content: "Finished." };
const call = (name: string, args: JsonObject, id: string): ModelResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
const write = call("file_write", { path: "answer.txt", content: "42\n" }, "w1");
const bg = (command: string): ModelResponse => call("shell", { command, background: true }, "s1");
const readJob = (waitMs: number, id = "r1"): Step => (jobId) => call("shell_output", { jobId, waitMs }, id);

/** The gate's counters, and the job states the tool results reported (start, reads and kills, in order). */
async function gateRun(script: readonly Step[]): Promise<{ readonly report: VerifyGateReport | undefined; readonly states: string[] }> {
  const provider = new ScriptedProvider([...script, done]);
  const profile = fullProfile({ organs: leanProfile().organs, webSearch: false, toolConcurrency: 1 });
  const result = await createHarnessAgent({ profile, provider, sandboxKind: "local" }).runTask({
    taskId: "gate-background", goal: "Write answer.txt and check it.", workdir: workspace(), maxTurns: 12,
    allowedTools: ["file_write", "shell", "shell_output", "shell_kill"]
  });
  expect(result.status).toBe("completed");
  const states = provider.requests.at(-1)!.messages.filter((m) => m.role === "tool")
    .flatMap((m) => [...String(typeof m.content === "string" ? m.content : JSON.stringify(m.content)).matchAll(/\\?"state\\?":\\?"([a-z_]+)/gu)].map((match) => match[1]!));
  return { report: result.verifyGate, states };
}
async function gateReport(script: readonly Step[], states?: readonly string[]): Promise<VerifyGateReport | undefined> {
  const run = await gateRun(script);
  if (states !== undefined) expect(run.states).toEqual(states);
  return run.report;
}
const counters = (report: VerifyGateReport | undefined) => ({ qualifyingChecks: report?.qualifyingChecks, nudges: report?.nudges, overridden: report?.overridden, fallback: report?.fallback });

describe("a background job through the harness agent counts as a check only at its final read", () => {
  const NOT_A_CHECK = { qualifyingChecks: 0, nudges: 1, overridden: 1, fallback: false };
  const CHECKED = { qualifyingChecks: 1, nudges: 0, overridden: 0, fallback: false };

  it("the foreground baselines: ls is no check, a passing runner is one, a failing runner is none", async () => {
    expect(counters(await gateReport([write, call("shell", { command: "ls" }, "s1")]))).toEqual(NOT_A_CHECK);
    expect(counters(await gateReport([write, call("shell", { command: "bash tests/run.sh" }, "s1")]))).toEqual(CHECKED);
    expect(counters(await gateReport([write, call("shell", { command: "bash tests/fail.sh" }, "s1")]))).toEqual(NOT_A_CHECK);
  }, 60_000);

  it("start only: as a command that is not a check, whether the start reports the job running or already ended", async () => {
    expect(counters(await gateReport([write, bg("bash tests/run.sh")], ["running"]))).toEqual(NOT_A_CHECK);
    // The start's bounded settle window may observe either state under CI load; neither is a check until a
    // later shell_output read returns the final result. Keep this assertion about the gate's contract, not timing.
    const quick = await gateRun([write, bg("bash tests/quick.sh")]);
    expect(counters(quick.report)).toEqual(NOT_A_CHECK);
    expect(["running", "exited"]).toContain(quick.states[0]);
  }, 60_000);

  it("running read: as a command that is not a check", async () => {
    expect(counters(await gateReport([write, bg("bash tests/slow.sh"), readJob(0)], ["running", "running"]))).toEqual(NOT_A_CHECK);
  }, 60_000);

  it("final read, pass: the read that returns the exited state with exit code 0 counts as the check", async () => {
    expect(counters(await gateReport([write, bg("bash tests/run.sh"), readJob(20_000)], ["running", "exited"]))).toEqual(CHECKED);
  }, 60_000);

  it("final read, fail: as the failing foreground runner", async () => {
    expect(counters(await gateReport([write, bg("bash tests/fail.sh"), readJob(20_000)], ["running", "exited"]))).toEqual(NOT_A_CHECK);
  }, 60_000);

  it("killed: a kill and the killed job's read, as a command that is not a check", async () => {
    expect(counters(await gateReport([write, bg("bash tests/slow.sh"), (jobId) => call("shell_kill", { jobId }, "k1"), readJob(0, "r2")], ["running", "killed", "killed"]))).toEqual(NOT_A_CHECK);
  }, 60_000);

  it("unknown id: a read of a job the run never started, as a command that is not a check", async () => {
    expect(counters(await gateReport([write, call("shell_output", { jobId: "job_000000000000", waitMs: 0 }, "r1")], []))).toEqual(NOT_A_CHECK);
  }, 60_000);
});
