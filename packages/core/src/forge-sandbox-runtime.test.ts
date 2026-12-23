/**
 * Tests for TIER-3 of the forge: SANDBOX-RUNTIME forged tools (`omega-forge-sandbox-runtime/v0`).
 *
 * PROOFS:
 *  A. HARNESS (leaf, mock Sandbox) — runForgedTestInSandbox writes the body, installs declared deps,
 *     runs the script, and maps equals/throws/matches over the parsed stdout.
 *  B. FULL forge() PATH (mock Sandbox) — a codegen that declares runtime:"sandbox"+language+deps is
 *     TESTED in the sandbox, ADOPTED on green, and the live tool's execute() RE-INVOKES the sandbox
 *     (proving it is not in-process). Deps are passed to the install command.
 *  C. FAIL-CLOSED — a runtime:"sandbox" forge with NO sandbox wired is REJECTED (not run in-process).
 *  D. PURE PATH UNCHANGED — with a sandbox wired, a pure (runtime-unset) forge still uses the
 *     in-process path and never touches the sandbox.
 *  E. PERSISTENCE — a sandbox record round-trips through JSON and recompiles to a sandbox-execute tool
 *     ONLY when a sandbox is supplied (fail-safe skip otherwise).
 *  F. REAL EXEC (python3) — skip-if-unavailable: a real LocalSandbox runs a real python body that
 *     imports a stdlib module and computes a result; its self-tests pass and it is adopted + callable.
 */

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runForgedTestInSandbox,
  executeForgedToolInSandbox,
  readForgeRuntimeSpec,
  type ForgeRuntimeSpec,
  nodeForgeEntrySymbol
} from "./forge-sandbox-runtime.js";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import type { IterativeCodegenPort, IterativeCodegenOutput, DiagnosePort, ForgedTest } from "./tool-forge-loop.js";
import {
  InMemoryForgedToolStore,
  compileForgedToolDefinition,
  forgedToolRecordFromJson,
  forgedToolRecordToJson,
  makeForgedToolRecord
} from "./forged-tool-persistence.js";
import { LocalSandbox } from "./sandbox.js";
import type { Sandbox, SandboxCommandResult, SandboxRunCommand } from "./types.js";

// ---------------------------------------------------------------------------
// A recording mock Sandbox: returns canned stdout per command, records every call.
// ---------------------------------------------------------------------------

interface MockCall {
  readonly kind: "write" | "run";
  readonly path?: string;
  readonly content?: string;
  readonly command?: string;
  readonly args?: string[];
  readonly env?: Record<string, string>;
}

function createMockSandbox(opts: {
  /** Maps the run-command basename to a canned result (the script run + any install commands). */
  readonly results: (cmd: SandboxRunCommand) => SandboxCommandResult;
}): { sandbox: Sandbox; calls: MockCall[] } {
  const calls: MockCall[] = [];
  const sandbox: Sandbox = {
    mode: "local",
    async run(cmd) {
      calls.push({
        kind: "run",
        command: cmd.command,
        args: cmd.args ?? [],
        ...(cmd.env !== undefined ? { env: cmd.env } : {})
      });
      return opts.results(cmd);
    },
    async writeFile(path, content) {
      calls.push({ kind: "write", path, content });
    },
    async readFile() {
      throw new Error("not used");
    },
    async listFiles() {
      return [];
    }
  };
  return { sandbox, calls };
}

const ok = (stdout: string): SandboxCommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const fail = (stderr: string): SandboxCommandResult => ({ exitCode: 1, stdout: "", stderr, timedOut: false });

/** True when a run command is executing the content-addressed forged script (not the pip/npm install). */
const isScriptRun = (cmd: SandboxRunCommand): boolean =>
  /^__omega_forge_tool-[0-9a-f]{16}\.(py|mjs)$/.test((cmd.args ?? [])[0] ?? "");

const PY_SPEC: ForgeRuntimeSpec = { runtime: "sandbox", language: "python", deps: ["requests"] };

// ---------------------------------------------------------------------------
// A. Harness — runForgedTestInSandbox over a mock Sandbox
// ---------------------------------------------------------------------------

describe("forge-sandbox harness (mock Sandbox)", () => {
  it("writes the wrapped body, installs declared deps, runs the interpreter, parses stdout for equals", async () => {
    const { sandbox, calls } = createMockSandbox({
      results: (cmd) => (cmd.command === "python3" && !(cmd.args ?? []).includes("pip") ? ok("some log line\n42") : ok("")) // last line is the result
    });
    const passed = await runForgedTestInSandbox(sandbox, PY_SPEC, "def tool(input):\n    return 42", {
      name: "t",
      input: { a: 1 },
      assertion: "equals",
      expected: 42
    });
    expect(passed).toBe(true);

    // Wrote the script file (content-addressed name with the python extension).
    const write = calls.find((c) => c.kind === "write");
    expect(write?.path).toMatch(/^__omega_forge_tool-[0-9a-f]{16}\.py$/);
    expect(write?.content).toContain("def tool(input)");
    expect(write?.content).toContain("OMEGA_FORGE_INPUT");

    // Installed the declared dep BEFORE running.
    const install = calls.find((c) => c.kind === "run" && c.command === "python3" && (c.args ?? []).includes("pip"));
    expect(install).toBeDefined();
    expect(install?.args).toEqual(["-m", "pip", "install", "--quiet", "--no-cache-dir", "--target", expect.stringMatching(/^__omega_forge_pydeps-[0-9a-f]{16}$/), "requests"]);
    // The script puts that same folder first on sys.path.
    expect(write?.content).toContain(`'${(install?.args ?? [])[6]}'`);

    // Ran the content-addressed script with the input projected as an env var.
    const run = calls.find((c) => c.kind === "run" && /^__omega_forge_tool-[0-9a-f]{16}\.py$/.test((c.args ?? [])[0] ?? ""));
    expect(run?.command).toBe("python3");
    expect(run?.env?.OMEGA_FORGE_INPUT).toBe(JSON.stringify({ a: 1 }));
    // The written path and the run arg are the SAME content-addressed file.
    expect((run?.args ?? [])[0]).toBe(write?.path);
  });

  it("installs each python dependency list into its own folder, which only its script puts on sys.path", async () => {
    const { sandbox, calls } = createMockSandbox({ results: (cmd) => (isScriptRun(cmd) ? ok("1") : ok("")) });
    const body = "def tool(input):\n    import six\n    return 1";
    const t = { name: "t", input: {}, assertion: "equals" as const, expected: 1 };
    for (const pin of ["six==1.16.0", "six==1.17.0"]) {
      expect(await runForgedTestInSandbox(sandbox, { runtime: "sandbox", language: "python", deps: [pin] }, body, t)).toBe(true);
    }
    const targets = calls.filter((c) => c.kind === "run" && (c.args ?? []).includes("pip")).map((c) => (c.args ?? [])[6]);
    const scripts = calls.filter((c) => c.kind === "write").map((c) => c.content ?? "");
    expect(new Set(targets).size).toBe(2);
    targets.forEach((target, i) => {
      expect(scripts[i]).toContain(`'${target}'`);
      expect(scripts[1 - i]).not.toContain(`'${target}'`);
    });
  });

  it("equals tolerates floating-point rounding in the parsed result, and only rounding", async () => {
    const { sandbox } = createMockSandbox({ results: (cmd) => (isScriptRun(cmd) ? ok("9.549999999999999") : ok("")) });
    const spec: ForgeRuntimeSpec = { runtime: "sandbox", language: "python", deps: [] };
    const body = "def tool(input):\n    return 9.549999999999999";
    expect(await runForgedTestInSandbox(sandbox, spec, body, { name: "p95", input: {}, assertion: "equals", expected: 9.55 })).toBe(true);
    expect(await runForgedTestInSandbox(sandbox, spec, body, { name: "off", input: {}, assertion: "equals", expected: 9.5 })).toBe(false);
  });

  it("maps a non-zero exit to a PASS for `throws` and a FAIL for `equals`", async () => {
    const { sandbox } = createMockSandbox({ results: () => fail("boom") });
    const threwSpec: ForgeRuntimeSpec = { runtime: "sandbox", language: "python" };
    expect(
      await runForgedTestInSandbox(sandbox, threwSpec, "def tool(i):\n    raise Exception()", {
        name: "x",
        input: {},
        assertion: "throws",
        expected: null
      })
    ).toBe(true);
    expect(
      await runForgedTestInSandbox(sandbox, threwSpec, "def tool(i):\n    raise Exception()", {
        name: "y",
        input: {},
        assertion: "equals",
        expected: 1
      })
    ).toBe(false);
  });

  it("executeForgedToolInSandbox returns the parsed result; throws on non-zero exit", async () => {
    const okBox = createMockSandbox({ results: () => ok('{"sum":3}') });
    const result = await executeForgedToolInSandbox(okBox.sandbox, { runtime: "sandbox", language: "node" }, "function tool(i){return {sum:i.a+i.b};}", { a: 1, b: 2 });
    expect(result).toEqual({ sum: 3 });

    const badBox = createMockSandbox({ results: () => fail("traceback") });
    await expect(
      executeForgedToolInSandbox(badBox.sandbox, { runtime: "sandbox", language: "python" }, "def tool(i):\n    return 1", {})
    ).rejects.toThrow(/exited 1/);
  });

  it("CONCURRENCY: distinct bodies get distinct content-addressed files (no clobber under Promise.all)", async () => {
    // A sandbox that returns the LAST line of whatever file content was written for the script it runs —
    // simulating real execution. If two concurrent calls shared one filename, one would clobber the other.
    const writes = new Map<string, string>();
    const sandbox: Sandbox = {
      mode: "local",
      async writeFile(path, content) {
        writes.set(path, content);
      },
      async run(cmd) {
        const file = (cmd.args ?? [])[0] ?? "";
        const content = writes.get(file) ?? "";
        // Each wrapped body ends with a print of the literal we embed below; echo a tag derived from it.
        const tag = /TAG:([A-Z]+)/.exec(content)?.[1] ?? "NONE";
        return ok(`"${tag}"`);
      },
      async readFile() {
        throw new Error("not used");
      },
      async listFiles() {
        return [];
      }
    };
    const specA: ForgeRuntimeSpec = { runtime: "sandbox", language: "python" };
    const bodyA = "# TAG:ALPHA\ndef tool(input):\n    return 'ALPHA'";
    const bodyB = "# TAG:BETA\ndef tool(input):\n    return 'BETA'";
    // Run both concurrently — distinct filenames mean neither clobbers the other.
    const [ra, rb] = await Promise.all([
      executeForgedToolInSandbox(sandbox, specA, bodyA, {}),
      executeForgedToolInSandbox(sandbox, specA, bodyB, {})
    ]);
    expect(ra).toBe("ALPHA");
    expect(rb).toBe("BETA");
    // Two distinct files were written (not one shared name).
    expect(writes.size).toBe(2);
  });

  it("readForgeRuntimeSpec: null for pure, a spec for sandbox, fail-safe undefined language on a bad spec", () => {
    expect(readForgeRuntimeSpec({})).toBeNull();
    expect(readForgeRuntimeSpec({ runtime: "pure" })).toBeNull();
    expect(readForgeRuntimeSpec({ runtime: "sandbox", language: "python", deps: ["x"] })).toEqual({
      runtime: "sandbox",
      language: "python",
      deps: ["x"]
    });
    // Missing/invalid language → spec with no language (the harness rejects it at run time).
    expect(readForgeRuntimeSpec({ runtime: "sandbox", language: "ruby" })).toEqual({ runtime: "sandbox" });
  });
});

// ---------------------------------------------------------------------------
// Codegen ports for the full forge() path.
// ---------------------------------------------------------------------------

/** A codegen that declares a PYTHON sandbox tool needing the `requests` dep. */
const sandboxPythonCodegen: IterativeCodegenPort = {
  generate: (): IterativeCodegenOutput => ({
    code: "def tool(input):\n    return input['a'] + input['b']",
    description: "Adds two numbers in a python sandbox",
    tests: [{ name: "adds", input: { a: 1, b: 2 }, assertion: "equals", expected: 3 }],
    inputSchema: { a: { type: "number" }, b: { type: "number" } },
    runtime: "sandbox",
    language: "python",
    deps: ["requests"]
  })
};

/** A pure codegen (no runtime) — must keep the in-process path even when a sandbox is wired. */
const pureCodegen: IterativeCodegenPort = {
  generate: (): IterativeCodegenOutput => ({
    code: "function add_numbers(input) { return input.a + input.b; }",
    description: "Adds two numbers in-process",
    tests: [{ name: "adds", input: { a: 1, b: 2 }, assertion: "equals", expected: 3 }],
    inputSchema: { a: { type: "number" }, b: { type: "number" } }
  })
};

// ---------------------------------------------------------------------------
// B. Full forge() path with a mock Sandbox
// ---------------------------------------------------------------------------

describe("RuntimeToolForge sandbox-mode (mock Sandbox)", () => {
  it("forges, tests, and adopts a sandbox-runtime tool; its execute re-invokes the sandbox with deps", async () => {
    let sumResponse = 3;
    const { sandbox, calls } = createMockSandbox({
      results: (cmd) => {
        if (isScriptRun(cmd)) return ok(String(sumResponse));
        return ok(""); // pip install
      }
    });
    const forge = new RuntimeToolForge({ codegen: sandboxPythonCodegen, sandbox });
    const result = await forge.forge({ capability: "py_add", reason: "need a python adder", turn: 1 });

    expect(result.adopted).toBe(true);
    const tool = forge.getRegisteredTool("py_add");
    expect(tool).toBeDefined();

    // The install command got the declared dep — proves deps are wired through the whole path.
    const install = calls.find((c) => c.kind === "run" && (c.args ?? []).includes("pip"));
    expect(install?.args).toContain("requests");

    // Calling the live tool RE-INVOKES the sandbox (not in-process): change the canned result and the
    // tool reflects it.
    sumResponse = 99;
    const out = await tool!.execute(
      { a: 50, b: 49, callId: "c1" } as unknown as Parameters<NonNullable<typeof tool>["execute"]>[0],
      {} as unknown as Parameters<NonNullable<typeof tool>["execute"]>[1]
    );
    expect(out).toBe(99);
    // The execute call wrote the body + ran python3 again.
    expect(calls.some((c) => c.kind === "write" && /^__omega_forge_tool-[0-9a-f]{16}\.py$/.test(c.path ?? ""))).toBe(true);
  });

  it("FAIL-CLOSED: a runtime:sandbox forge with NO sandbox wired is NOT adopted (never run in-process)", async () => {
    const forge = new RuntimeToolForge({ codegen: sandboxPythonCodegen }); // no sandbox
    const result = await forge.forge({ capability: "py_add", reason: "need a python adder", turn: 1 });
    expect(result.adopted).toBe(false);
    expect(forge.getRegisteredTool("py_add")).toBeUndefined();
  });

  it("PURE path is unchanged when a sandbox IS wired (pure forge never touches the sandbox)", async () => {
    const { sandbox, calls } = createMockSandbox({ results: () => fail("sandbox should not be called") });
    const forge = new RuntimeToolForge({ codegen: pureCodegen, sandbox });
    const result = await forge.forge({ capability: "add_numbers", reason: "adder", turn: 1 });
    expect(result.adopted).toBe(true);
    // The sandbox was never invoked for a pure forge.
    expect(calls.length).toBe(0);
    const tool = forge.getRegisteredTool("add_numbers");
    const out = await tool!.execute(
      { a: 2, b: 40, callId: "c1" } as unknown as Parameters<NonNullable<typeof tool>["execute"]>[0],
      {} as unknown as Parameters<NonNullable<typeof tool>["execute"]>[1]
    );
    expect(out).toBe(42);
    expect(calls.length).toBe(0); // still untouched after execute
  });

  it("a failing sandbox test is NOT adopted (the gate is real)", async () => {
    const { sandbox } = createMockSandbox({
      results: (cmd) => (isScriptRun(cmd) ? ok("999") : ok("")) // wrong answer
    });
    const forge = new RuntimeToolForge({ codegen: sandboxPythonCodegen, sandbox, maxIterations: 1 });
    const result = await forge.forge({ capability: "py_add", reason: "x", turn: 1 });
    expect(result.adopted).toBe(false);
  });

  // MULTI-ROUND: a sandbox forge that fails round 1 → diagnose → round 2 must REMAIN a sandbox forge.
  // Regression guard for the loop's between-rounds rebuild dropping runtime/language/deps (which would
  // re-propose the python body on the PURE path and abandon it). The diagnose patches code only.
  it("carries the runtime spec across a diagnose round (round 2 still runs in the sandbox)", async () => {
    // Round 1 body returns wrong; round 2 (patched) returns right — the sandbox echoes a tag per body.
    const writes = new Map<string, string>();
    const sandbox: Sandbox = {
      mode: "local",
      async writeFile(path, content) {
        writes.set(path, content);
      },
      async run(cmd) {
        const content = writes.get((cmd.args ?? [])[0] ?? "") ?? "";
        return ok(/RIGHT/.test(content) ? "3" : "0");
      },
      async readFile() {
        throw new Error("nu");
      },
      async listFiles() {
        return [];
      }
    };
    let round = 0;
    const cg: IterativeCodegenPort = {
      generate: (): IterativeCodegenOutput => {
        round += 1;
        return {
          code: round === 1 ? "# WRONG\ndef tool(input):\n    return 0" : "# RIGHT\ndef tool(input):\n    return input['a']+input['b']",
          description: "adder",
          tests: [{ name: "adds", input: { a: 1, b: 2 }, assertion: "equals", expected: 3 }],
          inputSchema: { a: { type: "number" }, b: { type: "number" } },
          runtime: "sandbox",
          language: "python"
        };
      }
    };
    // A diagnose port that swaps in the RIGHT body but (like the real port) does NOT carry runtime — the
    // loop must preserve it. Note: patchedCode is python, so if the spec were dropped CREATOR-lint/the
    // pure validator would abandon it.
    const diagnose: DiagnosePort = () => ({
      kind: "fix-tool",
      explanation: "use the inputs",
      patchedCode: "# RIGHT\ndef tool(input):\n    return input['a']+input['b']",
      patchedTests: [{ name: "adds", input: { a: 1, b: 2 }, assertion: "equals", expected: 3 }] as ForgedTest[]
    });
    const forge = new RuntimeToolForge({ codegen: cg, diagnose, sandbox, maxIterations: 3 });
    const result = await forge.forge({ capability: "py_add2", reason: "multi-round", turn: 1 });
    expect(result.adopted).toBe(true); // proves round 2's python body ran in the SANDBOX, not the pure path
  });
});

// ---------------------------------------------------------------------------
// E. Persistence round-trip
// ---------------------------------------------------------------------------

describe("sandbox-runtime persistence", () => {
  it("round-trips runtime/language/deps through JSON and recompiles to a sandbox tool only with a sandbox", async () => {
    const record = makeForgedToolRecord({
      name: "py_tool",
      description: "py",
      code: "def tool(i):\n    return i['a']",
      runtime: "sandbox",
      language: "python",
      deps: ["numpy"]
    });
    const json = forgedToolRecordToJson(record);
    expect(json.runtime).toBe("sandbox");
    expect(json.language).toBe("python");
    expect(json.deps).toEqual(["numpy"]);
    const parsed = forgedToolRecordFromJson(json);
    expect(parsed?.runtime).toBe("sandbox");
    expect(parsed?.language).toBe("python");
    expect(parsed?.deps).toEqual(["numpy"]);

    // FAIL-SAFE: recompile without a sandbox → null (skip registration), never an in-process compile.
    expect(compileForgedToolDefinition(record)).toBeNull();

    // With a sandbox → a sandbox-execute tool.
    const { sandbox } = createMockSandbox({ results: (cmd) => (isScriptRun(cmd) ? ok("7") : ok("")) });
    const tool = compileForgedToolDefinition(record, undefined, sandbox);
    expect(tool).not.toBeNull();
    const out = await tool!.execute({ a: 7 } as never, {} as never);
    expect(out).toBe(7);
  });

  it("a persisted sandbox tool is re-registered on a fresh forge ONLY when a sandbox is wired", async () => {
    const store = new InMemoryForgedToolStore([
      makeForgedToolRecord({ name: "py_persisted", description: "p", code: "def tool(i):\n    return 5", runtime: "sandbox", language: "python" })
    ]);
    const noSandbox = new RuntimeToolForge({ codegen: pureCodegen, store });
    expect(noSandbox.getRegisteredTool("py_persisted")).toBeUndefined(); // fail-safe skip

    const { sandbox } = createMockSandbox({ results: () => ok("5") });
    const withSandbox = new RuntimeToolForge({ codegen: pureCodegen, store, sandbox });
    expect(withSandbox.getRegisteredTool("py_persisted")).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// F. Real exec (python3) — skip-if-unavailable
// ---------------------------------------------------------------------------

function python3Available(): boolean {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("RuntimeToolForge sandbox-mode (REAL python3 LocalSandbox)", () => {
  const hasPython = python3Available();
  it.skipIf(!hasPython)("runs a real python body that imports a stdlib module, passes its tests, and is callable", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-forge-sbx-"));
    // SECURITY: env-scrubbed (inheritEnv:false) — the contract this path requires. NEVER inheritEnv:true.
    const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });

    // A python tool that uses a STDLIB module (math) — i.e. real `import`, impossible on the pure path.
    const realPythonCodegen: IterativeCodegenPort = {
      generate: (): IterativeCodegenOutput => ({
        code: "import math\n\ndef tool(input):\n    return {'root': math.isqrt(int(input['n']))}",
        description: "integer square root via the python stdlib math module",
        tests: [
          { name: "isqrt 16", input: { n: 16 }, assertion: "equals", expected: { root: 4 } },
          { name: "isqrt 26", input: { n: 26 }, assertion: "equals", expected: { root: 5 } }
        ],
        inputSchema: { n: { type: "number" } },
        runtime: "sandbox",
        language: "python"
        // no deps → no pip install, so this test needs only python3 (offline)
      })
    };

    const forge = new RuntimeToolForge({ codegen: realPythonCodegen, sandbox });
    const result = await forge.forge({ capability: "int_sqrt", reason: "need integer sqrt", turn: 1 });
    expect(result.adopted).toBe(true);

    const tool = forge.getRegisteredTool("int_sqrt");
    expect(tool).toBeDefined();
    const out = await tool!.execute(
      { n: 144, callId: "c1" } as unknown as Parameters<NonNullable<typeof tool>["execute"]>[0],
      {} as unknown as Parameters<NonNullable<typeof tool>["execute"]>[1]
    );
    expect(out).toEqual({ root: 12 });
  }, 30_000);

  // SECURITY — the LOAD-BEARING defense (mirrors forge fix 7cfd292d): a model-written, network-capable
  // body running under an ENV-SCRUBBED sandbox must find NO secret in its process.env. The negative
  // assertion is the real proof; the inheriting control shows the danger the scrub removes.
  it.skipIf(!hasPython)("env-scrubbed (inheritEnv:false): a forged body reading os.environ finds NO host secret", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-forge-scrub-"));
    process.env.OMEGA_FORGE_TEST_SECRET = "sk-should-never-leak";
    try {
      const scrubbed = new LocalSandbox({ mode: "local", root, inheritEnv: false });
      // Obfuscated read the admission regex can't catch — the scrub, not the regex, is the protection.
      const body = "import os\n\ndef tool(input):\n    return {'sees': os.environ.get('OMEGA_FORGE_T' + 'EST_SECRET')}";
      const result = await executeForgedToolInSandbox(scrubbed, { runtime: "sandbox", language: "python" }, body, {});
      expect(result).toEqual({ sees: null });

      // CONTROL: an INHERITING sandbox WOULD leak it — demonstrating the scrub is what protects us.
      const inheriting = new LocalSandbox({ mode: "local", root, inheritEnv: true });
      const leaked = await executeForgedToolInSandbox(inheriting, { runtime: "sandbox", language: "python" }, body, {});
      expect(leaked).toEqual({ sees: "sk-should-never-leak" });
    } finally {
      delete process.env.OMEGA_FORGE_TEST_SECRET;
    }
  }, 30_000);

  // SECURITY — the exec-time GATE actually fires: a sandbox whose policy denies the interpreter blocks the
  // run (so a sandbox-runtime forge under a restrictive policy cannot execute). Proves req #4's gating.
  it.skipIf(!hasPython)("a command-gated sandbox BLOCKS a denied interpreter (the exec-time gate fires)", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-forge-gate-"));
    // Denylist python3 → the run step is blocked by the sandbox before any forged code executes.
    const gated = new LocalSandbox({ mode: "local", root, inheritEnv: false, commandDenylist: ["python3"] });
    const passed = await runForgedTestInSandbox(
      gated,
      { runtime: "sandbox", language: "python" },
      "def tool(input):\n    return 1",
      { name: "blocked", input: {}, assertion: "equals", expected: 1 }
    );
    // The interpreter is denied → the test cannot pass (the gate fired, no execution happened).
    expect(passed).toBe(false);
  }, 30_000);
});

describe("the function a forged body names", () => {
  it("is found with any blanks and star before its name", () => {
    for (const body of ["function tool(", "function* tool (", "function *tool(", "function  *  tool(", "async function\n*\ntool(", "function*tool("]) {
      expect(nodeForgeEntrySymbol(`function other() {}\n${body}) {}`)).toBe("tool");
    }
    expect(nodeForgeEntrySymbol("const other = 1;\nfunction ** tool() {}")).toBe("other");
    expect(nodeForgeEntrySymbol("function tools() {}")).toBe("tools");
  });

  it("is found in step with the length of the body", () => {
    const body = `function${" ".repeat(200_000)}*x`;
    costsLessThanReading(body, 500, () => expect(nodeForgeEntrySymbol(body)).toBe("tool"));
  });
});

/** Runs `work` and expects it to take less time than reading `text` one character at a time, `passes` times over. */
function costsLessThanReading(text: string, passes: number, work: () => unknown): void {
  let seen = 0;
  const readFrom = performance.now();
  for (let pass = 0; pass < passes; pass += 1) for (let at = 0; at < text.length; at += 1) seen += text.charCodeAt(at);
  const reading = performance.now() - readFrom;
  expect(seen).toBeGreaterThan(0);
  const workFrom = performance.now();
  work();
  expect(performance.now() - workFrom).toBeLessThan(reading);
}
