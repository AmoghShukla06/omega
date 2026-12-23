import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider } from "@omega/core";
import { installNetworkGuard } from "@omega/core/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const spec = { id: "echo-test", name: "Echo test", instructions: "Echo the input.", model: "echo", tools: [] };
const specPath = "agent.json";
const run = ["run", "--spec", specPath, "--input", "hello"];

async function invoke(args: string[], observe?: (chunk: string) => void) {
  const { main } = await import("./index.js");
  let stdout = "", stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation(chunk => { stdout += chunk.toString(); observe?.(chunk.toString()); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation(chunk => { stderr += chunk.toString(); return true; });
  const previous = process.exitCode;
  try {
    process.exitCode = undefined;
    await main(args);
    return { stdout, stderr, code: Number(process.exitCode ?? 0) };
  } finally {
    process.exitCode = previous;
    out.mockRestore();
    err.mockRestore();
  }
}

describe("omega run --events", () => {
  let dir: string, previousCwd: string;
  beforeAll(async () => { installNetworkGuard(); await import("./index.js"); }, 60_000);
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-run-events-"));
    previousCwd = process.cwd();
    process.chdir(dir);
    vi.stubEnv("HOME", dir);
    vi.stubEnv("OMEGA_HOME", path.join(dir, ".omega-home"));
    await writeFile(specPath, JSON.stringify(spec));
  });
  afterEach(async () => {
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it("writes only JSON lines, ending with the echo result", async () => {
    let bytes = "", beforeResponse = "";
    const generate = EchoModelProvider.prototype.generate;
    const probe = vi.spyOn(EchoModelProvider.prototype, "generate").mockImplementation(function (this: EchoModelProvider, req) {
      beforeResponse = bytes;
      return generate.call(this, req);
    });
    const { stdout, stderr, code } = await invoke([...run, "--events"], chunk => { bytes += chunk; }).finally(() => probe.mockRestore());
    expect(beforeResponse.endsWith("\n")).toBe(true);
    expect(JSON.parse(beforeResponse)).toMatchObject({ type: "run.started" });
    expect(code, stderr).toBe(0);
    expect(stdout.endsWith("\n")).toBe(true);
    const records = stdout.slice(0, -1).split("\n").map(line => JSON.parse(line));
    for (const record of records) {
      expect(record.protocol).toBe("omega-events/v1");
      expect(new Date(record.at).toISOString()).toBe(record.at);
    }
    expect(records.map(record => record.type).filter(type => type !== "model.delta")).toEqual([
      "run.started", "model.completed", "turn.completed", "run.finished"
    ]);
    expect(records.at(-1)).toMatchObject({ type: "run.finished", output: "Echo: hello" });
  });

  it("says on run.finished that the turn limit ended the run", async () => {
    await writeFile(specPath, JSON.stringify({ ...spec, tools: ["remember"] }));
    // Asks for one more tool call in every round that still allows one.
    const caller = vi.spyOn(EchoModelProvider.prototype, "generate").mockImplementation(async (req) => {
      const round = req.messages.filter(message => message.role === "tool").length;
      return req.toolChoice === "none"
        ? { content: "out of rounds" }
        : { content: "", toolCalls: [{ id: `call-${round}`, name: "remember", arguments: { content: `fact ${round}` } }] };
    });
    const { stdout, stderr, code } = await invoke([...run, "--events"]).finally(() => caller.mockRestore());
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout.trimEnd().split("\n").at(-1)!)).toMatchObject({
      type: "run.finished", status: "completed", stop_reason: "turn_limit", output: "out of rounds"
    });
    const whole = await invoke([...run, "--events"]);
    expect(JSON.parse(whole.stdout.trimEnd().split("\n").at(-1)!)).not.toHaveProperty("stop_reason");
  });

  it("installs no SIGINT or SIGTERM listener and keeps the host's exit during an in-process run", async () => {
    const signals = ["SIGINT", "SIGTERM"] as const;
    const before = new Map(signals.map(signal => [signal, process.listeners(signal)]));
    const during = new Map<string, number>();
    const generate = EchoModelProvider.prototype.generate;
    // Count from inside the model call, where the bin's run has its own listeners installed.
    const probe = vi.spyOn(EchoModelProvider.prototype, "generate").mockImplementation(function (this: EchoModelProvider, req) {
      for (const signal of signals) during.set(signal, process.listenerCount(signal));
      return generate.call(this, req);
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => { throw new Error(`process.exit(${code})`); });
    try {
      const { stdout, code } = await invoke([...run, "--events"]);
      expect(code).toBe(0);
      expect(JSON.parse(stdout.trimEnd().split("\n").at(-1)!)).toMatchObject({ type: "run.finished", status: "completed" });
      // Before the spy is restored, which clears its calls, and before any listener is removed.
      expect(exit).not.toHaveBeenCalled();
      for (const signal of signals) expect(process.listeners(signal), signal).toEqual(before.get(signal));
    } finally {
      probe.mockRestore();
      exit.mockRestore();
      // A listener the run leaves behind would end this test process on a later signal.
      for (const signal of signals) {
        for (const listener of process.listeners(signal)) if (!before.get(signal)!.includes(listener)) process.off(signal, listener);
      }
    }
    expect(Object.fromEntries(during)).toEqual(Object.fromEntries(signals.map(signal => [signal, before.get(signal)!.length])));
  });

  it("refuses durable runs with the exact two-line diagnostic and no stdout", async () => {
    expect(await invoke([...run, "--events", "--durable"])).toEqual({
      code: 2, stdout: "",
      stderr: "omega run: --events can't be used with --durable; a durable run keeps its own records (omega runs get <id>).\nNothing was run. `omega run --help` lists its options.\n"
    });
  });

  it("keeps usage errors and unavailable-model refusals on stderr with their original exit codes", async () => {
    const usage = await invoke([...run, "--events", "duplicate"]);
    expect(usage.code).toBe(2);
    expect(usage.stdout).toBe("");
    expect(usage.stderr).toContain("the prompt was given twice");
    await writeFile(specPath, JSON.stringify({ ...spec, model: "missing:test" }));
    const refusal = await invoke([...run, "--events"]);
    expect(refusal.code).toBe(1);
    expect(refusal.stdout).toBe("");
    expect(refusal.stderr).toContain("no provider for model missing:test");
  });

  // chat wraps its option rows at 100 columns: the same words, split over two lines.
  it.each([
    ["run", ["--events            print one JSON line per event as the run goes, ending with the result; the answer is not printed as text"]],
    ["chat", [
      "--events             with --json: one JSON line per event as it happens (model text, tool calls,",
      "approvals, turns) instead of one per turn"
    ]]
  ])("documents the event format in omega %s --help", async (command, entry) => {
    const help = await invoke([command, "--help"]);
    expect(help.code).toBe(0);
    const lines = help.stdout.split("\n").map(text => text.trimStart());
    const start = lines.indexOf(entry[0]!);
    expect(lines.slice(start, start + entry.length)).toEqual(entry);
  }, 60_000);
});
