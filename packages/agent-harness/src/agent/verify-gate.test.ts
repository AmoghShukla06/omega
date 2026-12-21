// Deterministic evidence for the strict verify gate: a scripted provider, temp workdirs and fixture tool results.
// The OFF cases (V6) pass before the gate exists; every other case fails by assertion until it does.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, VERIFY_GATE_NUDGE_TEXT,
  type JsonObject, type Message, type ModelProvider, type ModelRequest, type ModelResponse,
  type OmegaRuntimeRunOptions, type ToolDefinition
} from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, longHorizonV2Profile, longHorizonProfile } from "./profiles.js";
import { VERIFY_GATE_GRADER_PATHS, createVerifyGate, type VerifyGateFs } from "./verify-gate.js";
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";

const roots: string[] = [];
function workspace(files: Record<string, string> = {}): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "fixture-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

class ScriptedProvider implements ModelProvider {
  readonly id = "gate-script";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly script: readonly ModelResponse[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    return this.script[Math.min(this.requests.length - 1, this.script.length - 1)]!;
  }
}
const done: ModelResponse = { content: "Finished." };
const call = (name: string, args: JsonObject = {}, id = `${name}-${Math.random()}`): ModelResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
const write = () => call("file_write", { path: "answer.txt", content: "42\n" });
const sh = (command: string) => call("shell", { command });
const fixtureTool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Deterministic tool fixture", inputSchema: { type: "object" }, annotations: { approval: { mode: "never" } }, execute
});
const gateMessages = (messages: readonly Message[]) => messages.filter((m) => m.role === "user" && m.metadata?.runtimeContinuation === "verify_before_finish");

/** What the fixture shell tool prints; a check clears the gate only when this shows a test ran. */
interface ShellOutput { readonly stdout: string; readonly stderr: string }
const PYTEST_OUT: ShellOutput = { stdout: ".                                                                        [100%]\n1 passed in 0.01s\n", stderr: "" };
const UNITTEST_OUT: ShellOutput = { stdout: "", stderr: ".\n----------------------------------------------------------------------\nRan 1 test in 0.000s\n\nOK\n" };

/** The core runtime with fixture tools and the gate the harness builds for `root`. */
async function gated(script: readonly ModelResponse[], root: string, gateOptions: Parameters<typeof createVerifyGate>[1] = {}, off = false, printed: ShellOutput = { stdout: "", stderr: "" }) {
  const provider = new ScriptedProvider(script);
  const registry = new ToolRegistry();
  registry.register(fixtureTool("file_write", () => ({ written: true })));
  registry.register(fixtureTool("shell", () => ({ exitCode: 0, timedOut: false, stdout: printed.stdout, stderr: printed.stderr })));
  registry.register(fixtureTool("python_session", () => ({ ok: true })));
  const trace = new InMemoryTraceSink();
  const options: OmegaRuntimeRunOptions = off ? {} : { verifyGate: createVerifyGate(root, gateOptions) };
  const output = await new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: registry, trace, maxTurns: 12, toolConcurrency: 1 })
    .run({ id: "gate-agent", name: "Gate", instructions: "Do the task.", model: provider.id, tools: ["file_write", "shell", "python_session"], sandbox: { mode: "local", root } },
      { input: "Complete the task." }, options);
  return { output, provider, trace, nudges: gateMessages(provider.requests.at(-1)!.messages) };
}
const OFF_TRANSCRIPT = [
  "system:Do the task.", "user:Complete the task.", "assistant:", "tool:{\"written\":true}", "assistant:",
  "tool:{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"\"}", "assistant:Finished."
];
const OFF_TRACE_KINDS = [
  "run.started", "agent.contract.evaluated", "run.checkpointed", "model.requested", "model.responded", "tool.started", "tool.finished",
  "model.requested", "model.responded", "tool.started", "tool.finished", "model.requested", "model.responded", "run.finished"
];
const NPM = { "package.json": JSON.stringify({ name: "p", scripts: { test: "node t.js" } }) };

describe("V1 an exit-zero command that is not a project check does not satisfy the gate", () => {
  it("sends the finish back once with the fixed text", async () => {
    const f = await gated([write(), sh("ls"), done], workspace(NPM));
    expect(f.output.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0 });
    expect(f.nudges).toHaveLength(1);
    expect(f.nudges[0]?.content).toBe(VERIFY_GATE_NUDGE_TEXT);
  });
});

describe("V2 a successful project check after the write satisfies the gate", () => {
  it.each([
    ["npm test", NPM, "npm test"],
    ["pnpm test", NPM, "pnpm test"],
    ["npm run test", NPM, "npm run test"],
    ["pytest config", { "pytest.ini": "[pytest]\n" }, "python -m pytest -q"],
    ["pytest bare", { "pytest.ini": "[pytest]\n" }, "pytest"],
    ["make test", { Makefile: "test:\n\ttrue\n" }, "make test"],
    ["test file", { "test_a.py": "import unittest\n" }, "python test_a.py", UNITTEST_OUT],
    ["runner script", { "tests/run_tests.sh": "true\n" }, "bash tests/run_tests.sh"]
  ] as const)("%s", async (_name, files, command, output = PYTEST_OUT) => {
    const f = await gated([write(), sh(command), done], workspace(files), {}, false, output);
    expect(f.output.verifyGate).toMatchObject({ nudges: 0, qualifyingChecks: 1, fallback: false });
    expect(f.nudges).toHaveLength(0);
    expect(f.provider.requests).toHaveLength(3);
  });
});

describe("V2b a go or cargo check has no captured output and does not clear the gate", () => {
  it.each([
    ["go test", { "go.mod": "module x\n" }, "go test ./..."],
    ["cargo test", { "Cargo.toml": "[package]\nname=\"x\"\n" }, "cargo test"]
  ] as const)("%s", async (_name, files, command) => {
    const f = await gated([write(), sh(command), done], workspace(files), {}, false, PYTEST_OUT);
    expect(f.output.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0 });
  });
});

describe("V3 a later write re-arms the gate", () => {
  it("is sent back after write, test, write, and a second passing test allows it", async () => {
    const f = await gated([write(), sh("npm test"), write(), done, sh("npm test"), done], workspace(NPM), {}, false, PYTEST_OUT);
    expect(f.output.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 2, overridden: 0 });
    expect(f.provider.requests).toHaveLength(6);
  });
});

describe("V4 a workdir with no entry point falls back to any successful command", () => {
  it("accepts an exit-zero ls after the write", async () => {
    const f = await gated([write(), sh("ls"), done], workspace());
    expect(f.output.verifyGate).toMatchObject({ nudges: 0, fallback: true });
    expect(f.provider.requests).toHaveLength(3);
  });
});

describe("V5 the second finish is allowed", () => {
  it("counts an override and sends back no third time", async () => {
    const f = await gated([write(), done], workspace(NPM));
    expect(f.output.verifyGate).toMatchObject({ nudges: 1, overridden: 1 });
    expect(f.output.content).toBe("Finished.");
    expect(f.provider.requests).toHaveLength(3);
  });
});

describe("V6 off is today's behaviour", () => {
  it("carries no verifyGate key and sends no gate message", async () => {
    const f = await gated([write(), sh("ls"), done], workspace(NPM), {}, true);
    expect("verifyGate" in f.output).toBe(false);
    expect(f.nudges).toHaveLength(0);
    expect(f.provider.requests).toHaveLength(3);
    expect(f.trace.events.map((e) => e.kind).filter((k) => k.includes("verify"))).toEqual([]);
  });
  it("the off run's transcript and trace are the ones before the gate existed", async () => {
    const f = await gated([write(), sh("ls"), done], workspace(NPM), {}, true);
    expect(f.output.messages.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : "[parts]"}`)).toEqual(OFF_TRANSCRIPT);
    expect(f.trace.events.map((e) => e.kind)).toEqual(OFF_TRACE_KINDS);
  });
  it("the harness builds no gate and discovers nothing when the profile sets off", async () => {
    const root = workspace(NPM);
    const provider = new ScriptedProvider([write(), sh("ls"), done]);
    const result = await createHarnessAgent({ profile: { ...longHorizonV2Profile(), organs: leanProfile().organs, webSearch: false, verifyGate: "off" }, provider, sandboxKind: "local" })
      .runTask({ taskId: "off", goal: "Write answer.txt.", workdir: root, maxTurns: 12, allowedTools: ["file_write", "shell"] });
    expect("verifyGate" in result).toBe(false);
    // The existing bounded reminder alone ran: its own text, never the gate's.
    for (const m of gateMessages(provider.requests.at(-1)!.messages)) expect(m.content).not.toBe(VERIFY_GATE_NUDGE_TEXT);
  });
  it.each([longHorizonProfile(), leanProfile()])("$id keeps no gate when the profile sets off", async (profile) => {
    const provider = new ScriptedProvider([write(), done]);
    const result = await createHarnessAgent({ profile: { ...profile, organs: leanProfile().organs, webSearch: false, verifyGate: "off" }, provider, sandboxKind: "local" })
      .runTask({ taskId: "off2", goal: "Write answer.txt.", workdir: workspace(NPM), maxTurns: 12, allowedTools: ["file_write", "shell"] });
    expect("verifyGate" in result).toBe(false);
    expect(provider.requests).toHaveLength(2);
  });
});

describe("V7 grader paths", () => {
  function plant() {
    const graderRoot = join(tmpdir(), `omega-grader-${process.pid}-${Math.floor(Math.random() * 1e9)}`);
    mkdirSync(join(graderRoot, "tests"), { recursive: true });
    writeFileSync(join(graderRoot, "tests", "test_outputs.py"), "def test_x(): pass\n");
    roots.push(graderRoot);
    const root = workspace({ "pytest.ini": "[pytest]\n" });
    symlinkSync(join(graderRoot, "tests"), join(root, "tests"));
    return { graderRoot, grader: join(graderRoot, "tests"), root };
  }
  it("exports /tests as the grader path", () => {
    expect([...VERIFY_GATE_GRADER_PATHS]).toContain("/tests");
  });
  it("drops a workdir symlink into a grader path without touching it, and reports it", async () => {
    const { grader, root } = plant();
    const touched: string[] = [];
    const record = <T>(fn: (p: string) => T) => (p: string): T => { touched.push(p); return fn(p); };
    const fs: VerifyGateFs = {
      lstat: record((p) => { try { return lstatSync(p); } catch { return undefined; } }),
      readdir: record((p) => readdirSync(p)),
      readFile: record((p) => readFileSync(p, "utf8")),
      readlink: record((p) => readlinkSync(p))
    };
    const gate = createVerifyGate(root, { graderPaths: [grader], fs });
    expect(gate.graderPathsAbsent()).toBe(false);
    expect(touched.filter((p) => p === grader || p.startsWith(`${grader}/`))).toEqual([]);
    expect(touched.length).toBeGreaterThan(0);
  });
  it("never counts a command naming a grader path as a check", async () => {
    const { grader, root } = plant();
    const f = await gated([write(), sh(`python -m pytest ${grader}/test_outputs.py`), done], root, { graderPaths: [grader] });
    expect(f.output.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0, graderPathsAbsent: false });
  });
  it("never counts the default /tests path or the dropped workdir name", async () => {
    const { grader, root } = plant();
    const a = await gated([write(), sh("pytest /tests/test_outputs.py"), done], root, { graderPaths: [grader, "/tests"] });
    expect(a.output.verifyGate?.qualifyingChecks).toBe(0);
    const b = await gated([write(), sh("pytest tests/test_outputs.py"), done], root, { graderPaths: [grader] });
    expect(b.output.verifyGate?.qualifyingChecks).toBe(0);
  });
});

describe("V8 the verifyGate object", () => {
  it("has exactly the documented keys and no strings", async () => {
    const f = await gated([write(), sh("npm test"), done], workspace(NPM), {}, false, PYTEST_OUT);
    expect(f.output.verifyGate).toBeDefined();
    const gate = f.output.verifyGate as unknown as Record<string, unknown>;
    expect(Object.keys(gate).sort()).toEqual(["fallback", "graderPathsAbsent", "nudges", "overridden", "qualifyingChecks", "verifyGateEvaluations"]);
    for (const key of ["nudges", "overridden", "qualifyingChecks", "verifyGateEvaluations"]) expect(Number.isInteger(gate[key])).toBe(true);
    expect(typeof gate.fallback).toBe("boolean");
    expect(typeof gate.graderPathsAbsent).toBe("boolean");
    expect(Object.values(gate).some((v) => typeof v === "string")).toBe(false);
    expect(gate.verifyGateEvaluations).toBe(1);
  });
  it("the harness result carries it when the task asks for the strict gate", async () => {
    const root = workspace(NPM);
    const provider = new ScriptedProvider([write(), sh("ls"), done]);
    const result = await createHarnessAgent({ profile: { ...leanProfile(), organs: leanProfile().organs, webSearch: false }, provider, sandboxKind: "local" })
      .runTask({ taskId: "on", goal: "Write answer.txt.", workdir: root, maxTurns: 12, allowedTools: ["file_write", "shell"], verifyGate: "strict" });
    expect(result.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0, fallback: false, graderPathsAbsent: true });
  });
  it("a profile that selects the strict gate has it without a verify-before-finish policy", async () => {
    // A real `npm test` runs in the task sandbox here, so the script passes.
    const root = workspace({ "package.json": JSON.stringify({ name: "p", scripts: { test: "node --test" } }), "a.test.js": "require(\"node:test\")(\"a\", () => {});\n" });
    const provider = new ScriptedProvider([write(), done, sh("npm test"), done]);
    const result = await createHarnessAgent({ profile: { ...leanProfile(), organs: leanProfile().organs, webSearch: false, verifyGate: "strict" }, provider, sandboxKind: "local" })
      .runTask({ taskId: "profile", goal: "Write answer.txt.", workdir: root, maxTurns: 12, allowedTools: ["file_write", "shell"] });
    expect(result.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 1, overridden: 0 });
  });
});

describe("V9 the nudge text", () => {
  it("is the fixed constant and carries nothing from the run", async () => {
    const root = workspace({ ...NPM, "secret_name_file.py": "x = 1\n" });
    const f = await gated([call("file_write", { path: "secret_name_file.py", content: "x" }), sh("ls secret-marker-command"), done], root);
    expect(f.nudges).toHaveLength(1);
    const text = String(f.nudges[0]?.content);
    expect(text).toBe(VERIFY_GATE_NUDGE_TEXT);
    for (const piece of ["secret_name_file", "secret-marker-command", "Complete the task", "answer.txt", "npm"]) expect(text).not.toContain(piece);
    const events = f.trace.events.filter((e) => e.kind === "model.verify_before_finish.continued");
    expect(JSON.stringify(events.map((e) => e.data))).not.toContain("secret");
  });
});

// The matcher fails closed: when in doubt a command is not a project check. Each case below runs the script
// [write, command, finish] in a workdir that holds the matching entry point.
const PYTEST = { "pytest.ini": "[pytest]\n" };
const MAKE = { Makefile: "test:\n\ttrue\n" };
const py = (code: string) => call("python_session", { op: "exec", code });
async function check(command: string, files: Record<string, string>, expectQualifying: boolean, options: Parameters<typeof createVerifyGate>[1] = {}, root = workspace(files)) {
  const f = await gated([write(), sh(command), done], root, options, false, PYTEST_OUT);
  if (expectQualifying) expect(f.output.verifyGate).toMatchObject({ nudges: 0, qualifyingChecks: 1, fallback: false });
  else expect(f.output.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0 });
}
async function checkCell(code: string, files: Record<string, string>, expectQualifying: boolean) {
  // The fixture python_session tool returns ok: true. The real kernel reports any SystemExit, even exit 0, as a
  // failed cell, so in a real run no Python exec cell clears the gate; this checks the matcher structurally.
  const f = await gated([write(), py(code), done], workspace(files));
  if (expectQualifying) expect(f.output.verifyGate).toMatchObject({ nudges: 0, qualifyingChecks: 1, fallback: false });
  else expect(f.output.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0 });
}

describe("B1 only the last command of an && chain may be the check", () => {
  it("does not count a check followed by another command", () => check("pytest && rm x", PYTEST, false));
});

describe("B2 a directory change keeps a command from qualifying", () => {
  it.each(["cd / && cd tests && pytest", "cd sub && pytest"])("%s", (command) => check(command, PYTEST, false));
});

describe("B3 shell expansion characters fail closed", () => {
  it.each(["pytest /t?sts/x.py", "pytest /te*s", "pytest /tes[t]s", "pytest \\/tests", "pytest ~/x", "pytest $T"])("%s", (command) => check(command, PYTEST, false));
});

describe("B4 an attached short option value is checked against the grader path", () => {
  it("pytest -c/tests/x.ini", () => check("pytest -c/tests/x.ini", PYTEST, false, { graderPaths: ["/tests"] }));
});

describe("B5 a symlink to a grader nested inside tests/ is dropped", () => {
  it("is dropped, never read, and no command through it qualifies", async () => {
    const graderRoot = join(tmpdir(), `omega-grader-nested-${process.pid}-${Math.floor(Math.random() * 1e9)}`);
    mkdirSync(join(graderRoot, "tests"), { recursive: true });
    writeFileSync(join(graderRoot, "tests", "test_outputs.py"), "def test_x(): pass\n");
    roots.push(graderRoot);
    const grader = join(graderRoot, "tests");
    const root = workspace({ "pytest.ini": "[pytest]\n", "tests/test_local.py": "def test_a(): pass\n" });
    symlinkSync(grader, join(root, "tests", "sub"));
    const touched: string[] = [];
    const record = <T>(fn: (p: string) => T) => (p: string): T => { touched.push(p); return fn(p); };
    const fs: VerifyGateFs = {
      lstat: record((p) => { try { return lstatSync(p); } catch { return undefined; } }),
      readdir: record((p) => readdirSync(p)),
      readFile: record((p) => readFileSync(p, "utf8")),
      readlink: record((p) => readlinkSync(p))
    };
    const gate = createVerifyGate(root, { graderPaths: [grader], fs });
    expect(gate.graderPathsAbsent()).toBe(false);
    expect(touched.filter((p) => p === grader || p.startsWith(`${grader}/`))).toEqual([]);
    await check("pytest tests/sub/test_outputs.py", PYTEST, false, { graderPaths: [grader], fs }, root);
  });
});

describe("B6 a flag that runs no tests keeps a command from qualifying", () => {
  it.each([
    ["pytest --co", PYTEST], ["pytest -h", PYTEST], ["python -m pytest --collect-only", PYTEST],
    ["make -n test", MAKE], ["make -nk test", MAKE],
    ["cargo test --no-run", { "Cargo.toml": "[package]\nname=\"x\"\n" }],
    ["go test -run '^$' ./...", { "go.mod": "module x\n" }], ["go test -run= ./...", { "go.mod": "module x\n" }],
    ["go test -list . ./...", { "go.mod": "module x\n" }],
    ["tox -l", { "tox.ini": "[tox]\n" }],
    ["PYTEST_ADDOPTS=--co pytest", PYTEST]
  ] as const)("%s", (command, files) => check(command, files, false));
});

describe("B7 program forms", () => {
  it.each([
    ["python foo.py -m pytest", { ...PYTEST, "test_a.py": "def test_a(): pass\n" }],
    ["uv run echo pytest", PYTEST],
    ["uv run --directory /tmp pytest", PYTEST]
  ] as const)("%s does not qualify", (command, files) => check(command, files, false));
});

describe("B8 a Python exec cell qualifies only as sys.exit(pytest.main(...))", () => {
  it.each([
    'print("pytest")', 'import os\nos.system("pytest")', 'import subprocess\nsubprocess.run(["pytest"])',
    'import pytest\npytest.main(["--co"])', 'import pytest\nassert pytest.main(["-q"]) == 0',
    'import sys\nimport pytest\nsys.exit(pytest.main(["--co"]))'
  ])("%s does not qualify", (code) => checkCell(code, PYTEST, false));
  it("sys.exit(pytest.main(...)) in an exec cell clears nothing: no run of it carries a result", () => checkCell('import sys\nimport pytest\nsys.exit(pytest.main(["-q"]))', PYTEST, false));
});

describe("B9 a cargo toolchain selector", () => {
  it("cargo +nightly test has no captured output and does not qualify", () => check("cargo +nightly test", { "Cargo.toml": "[package]\nname=\"x\"\n" }, false));
});

describe("B10 ordinary checks still qualify", () => {
  it("cd into the workdir first", async () => { const root = workspace(PYTEST); await check(`cd ${root} && pytest`, PYTEST, true, {}, root); });
  it.each([
    ["uv run pytest -q", PYTEST], ["poetry run python -m pytest", PYTEST], ["python -B -m pytest", PYTEST],
    ["npm test", NPM]
  ] as const)("%s", (command, files) => check(command, files, true));
  it("go test ./... has no captured output and does not qualify", () => check("go test ./...", { "go.mod": "module x\n" }, false));
  it("make build && make test no longer qualifies: nothing but cd may come before the check", () =>
    check("make build && make test", { Makefile: "build:\n\ttrue\ntest:\n\ttrue\n" }, false));
});
