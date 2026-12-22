import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox, resolveSandboxShellConfinement } from "@omega/core";
import { chatSandboxPolicy } from "../chat/sandbox-policy.js";
import { extractRunnableBlock, createExecutionVerifier, classifyVerdict, type VerifierSandbox } from "./execution-verifier.js";

const node = (artifact: string) => ({ goal: "g", artifact, nodeId: "n1", depthRemaining: 0 });
/**
 * By default a bash block runs only in a container or remote sandbox, and a python block on the local host only under
 * OMEGA_SOCIETY_VERIFY_UNCONFINED=1 (execution-verifier-confine.test.ts). The bash and python rows here test the guard
 * and the exit-code verdict on that opt-in path, so they pass it explicitly.
 */
const OPT_IN = { env: { OMEGA_SOCIETY_VERIFY_UNCONFINED: "1" } };

describe("extractRunnableBlock", () => {
  it("finds the first runnable fenced block + normalizes the language", () => {
    expect(extractRunnableBlock("text\n```bash\necho hi\n```\n")).toEqual({ lang: "bash", code: "echo hi" });
    expect(extractRunnableBlock("```sh\nls\n```")).toEqual({ lang: "bash", code: "ls" });
    expect(extractRunnableBlock("```python\nprint(1)\n```")).toEqual({ lang: "python", code: "print(1)" });
    expect(extractRunnableBlock("```js\nconsole.log(1)\n```")).toEqual({ lang: "node", code: "console.log(1)" });
  });
  it("ignores non-runnable / prose blocks → undefined (nothing to execute)", () => {
    expect(extractRunnableBlock("just prose, no code")).toBeUndefined();
    expect(extractRunnableBlock("```json\n{}\n```")).toBeUndefined(); // json isn't runnable
    expect(extractRunnableBlock("```\nplain fence\n```")).toBeUndefined();
  });
});

describe("classifyVerdict (for memory-gating)", () => {
  it("maps a verdict to passed / failed / unverifiable", () => {
    expect(classifyVerdict({ ok: true, reason: "execution passed (bash, exit 0)" })).toBe("passed");
    expect(classifyVerdict({ ok: false, reason: "execution FAILED (bash, exit 1)" })).toBe("failed");
    expect(classifyVerdict({ ok: true, reason: "no executable artifact — unverified (not penalised)" })).toBe("unverifiable");
    expect(classifyVerdict({ ok: true })).toBe("passed"); // ok + no reason → treat as passed
  });
});

describe("createExecutionVerifier (fake sandbox — proves the verdict is from EXIT CODE, no model)", () => {
  // A guard that passes the block through (clean): the historical execution path.
  function fakeSandbox(exitCode: number): VerifierSandbox & { calls: number } {
    return {
      calls: 0,
      async run() { this.calls += 1; return { exitCode }; },
      async inspectCommand() { return { unresolved: [] }; }
    } as VerifierSandbox & { calls: number };
  }

  it("a runnable block that exits non-zero → ok:false (caught by real execution)", async () => {
    const sb = fakeSandbox(1);
    const verdict = await createExecutionVerifier(sb, OPT_IN)(node("```bash\nexit 1\n```"));
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(/exit 1/);
    expect(sb.calls).toBe(1); // the sandbox WAS run (execution-grounded)
  });

  it("a runnable block that exits 0 → ok:true", async () => {
    const verdict = await createExecutionVerifier(fakeSandbox(0), OPT_IN)(node("```bash\ntrue\n```"));
    expect(verdict).toMatchObject({ ok: true });
    expect(verdict.reason).toMatch(/passed/);
  });

  it("NO runnable artifact → ok:true (honest 'unverified', not penalised) and the sandbox is never run", async () => {
    const sb = fakeSandbox(99);
    const verdict = await createExecutionVerifier(sb)(node("a normal prose answer with no code"));
    expect(verdict.ok).toBe(true);
    expect(verdict.verified).toBe(false); // not penalised, and not a pass
    expect(verdict.reason).toMatch(/unverified/);
    expect(sb.calls).toBe(0); // non-checkable turns pay nothing
  });

  it("verifies the LAST runnable segment of a tree-joined artifact (a repair replaces the block it fixes)", async () => {
    const sb = fakeSandbox(0);
    const ranCode: string[] = [];
    const recording: VerifierSandbox = { ...sb, async run(c) { ranCode.push(String(c.args?.[1])); return { exitCode: 0 }; } };
    await createExecutionVerifier(recording, OPT_IN)(node("```bash\necho old\n```\n---\nrepaired:\n```bash\necho new\n```"));
    expect(ranCode).toEqual(["echo new"]);
  });

  it("a sandbox that throws → ok:false (execution error, not a crash)", async () => {
    const throwing: VerifierSandbox = { async run() { throw new Error("denied by policy"); }, async inspectCommand() { return { unresolved: [] }; } };
    const verdict = await createExecutionVerifier(throwing, OPT_IN)(node("```bash\nrm -rf /\n```"));
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(/execution error/);
  });

  // SECURITY: this path has NO approval gate, so a block the shell-line guard refuses or cannot
  // resolve must never run — it is NOT executed and is not reported ok.
  it("a bash block the guard REFUSES is not run and is not ok", async () => {
    let ran = 0;
    const sb: VerifierSandbox = {
      async run() { ran += 1; return { exitCode: 0 }; },
      async inspectCommand() { return { refusal: "Sandbox command is denied by policy: rm", unresolved: [] }; }
    };
    const verdict = await createExecutionVerifier(sb, OPT_IN)(node("```bash\nrm -rf .\n```"));
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(/unverified \(not run\)/);
    expect(ran).toBe(0);
  });

  it("a bash block the guard cannot resolve statically is not run — unverified", async () => {
    let ran = 0;
    const sb: VerifierSandbox = {
      async run() { ran += 1; return { exitCode: 0 }; },
      async inspectCommand() { return { unresolved: [{ factor: "unresolvable_shell_construct", detail: "eval" }] }; }
    };
    const verdict = await createExecutionVerifier(sb, OPT_IN)(node("```bash\neval \"$X\"\n```"));
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(/unresolvable_shell_construct/);
    expect(ran).toBe(0);
  });

  it("a python or node block never runs in the caller's sandbox", async () => {
    let ran = 0;
    const sb: VerifierSandbox = {
      async run() { ran += 1; return { exitCode: 0 }; },
      async inspectCommand() { return { unresolved: [] }; }
    };
    await createExecutionVerifier(sb)(node("```python\nprint(1)\n```"));
    await createExecutionVerifier(sb)(node("```node\nconsole.log(1)\n```"));
    expect(ran).toBe(0);
  });

  it("a sandbox with no inspectCommand cannot vet the block, so it is left unverified (fail closed)", async () => {
    let ran = 0;
    const sb: VerifierSandbox = { async run() { ran += 1; return { exitCode: 0 }; } };
    const verdict = await createExecutionVerifier(sb, OPT_IN)(node("```bash\ntrue\n```"));
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(/unverified \(not run\)/);
    expect(ran).toBe(0);
  });
});

describe("createExecutionVerifier (REAL LocalSandbox — genuine execution grounding)", () => {
  it("a deliberately-failing bash artifact is caught by REAL execution; a passing one verifies", async () => {
    const verify = createExecutionVerifier(new LocalSandbox("."), OPT_IN);
    const bad = await verify(node("Here is my answer:\n```bash\nexit 7\n```"));
    expect(bad.ok).toBe(false); // the real shell returned exit 7 — no model said so
    const good = await verify(node("```bash\necho ok && exit 0\n```"));
    expect(good.ok).toBe(true);
  }, 30000);

  it("with the chat policy, a block the guard refuses never runs — the file it would delete survives", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-verifier-refuse-"));
    try {
      await writeFile(path.join(dir, "keep.txt"), "x", "utf8");
      const verify = createExecutionVerifier(new LocalSandbox(chatSandboxPolicy(dir, { confineShell: "off" })), OPT_IN);
      const refused = await verify(node("```bash\necho hi && rm keep.txt\n```"));
      expect(refused.ok).toBe(false);
      expect(refused.reason).toMatch(/blocked by sandbox policy — unverified \(not run\).*rm/);
      const unresolved = await verify(node("```bash\neval \"$(cat keep.txt)\"\n```"));
      expect(unresolved.ok).toBe(false);
      expect(unresolved.reason).toMatch(/not statically checkable \(unresolvable_shell_construct\)/);
      expect(existsSync(path.join(dir, "keep.txt"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
});

// Real python under the opt-in (macOS seatbelt keeps its writes in its folder) and real node through the confined
// runner. Where the host cannot confine, the block is NOT run and the answer is unverified, never failed:
// execution-verifier-unconfined.test.ts pins that on any host.
const confinementAvailable = process.platform === "darwin";

describe("createExecutionVerifier python and node (REAL confined execution)", () => {
  const verify = createExecutionVerifier({ async run() { throw new Error("must not run here"); }, async inspectCommand() { return { unresolved: [] }; } }, OPT_IN);

  it.skipIf(!confinementAvailable)("a wrong python answer FAILS on its real exit code and a right one passes", async () => {
    const wrong = await verify(node("The sum is:\n```python\nassert 2 + 2 == 5, 'arithmetic'\n```"));
    expect(wrong.ok).toBe(false);
    expect(wrong.reason).toMatch(/execution FAILED \(python, exit 1\).*arithmetic/);
    const right = await verify(node("```python\nassert 2 + 2 == 4\nprint('fine')\n```"));
    expect(right).toMatchObject({ ok: true });
    expect(right.reason).toMatch(/execution passed \(python, exit 0, opt-in: reads and network not confined\)/);
    expect(right.verified).toBeUndefined();
  }, 60000);

  it.skipIf(!confinementAvailable)("a node answer is run too, and it cannot write outside its scratch directory", async () => {
    const outside = path.join(tmpdir(), `omega-verify-escape-${process.pid}.txt`);
    const verdict = await verify(node("```js\nrequire('fs').writeFileSync(" + JSON.stringify(outside) + ", 'x');\n```"));
    expect(verdict.ok).toBe(false);
    expect(existsSync(outside)).toBe(false);
    const bad = await verify(node("```node\nprocess.exit(3)\n```"));
    expect(bad.reason).toMatch(/execution FAILED \(node, exit 3\)/);
  }, 60000);
});

describe("classifyVerdict with the verified flag", () => {
  it("a block that could not run is unverifiable (kept out of 'failed'), and a block that ran and failed is failed", async () => {
    const refused: VerifierSandbox = { async run() { return { exitCode: 0 }; }, async inspectCommand() { return { refusal: "denied", unresolved: [] }; } };
    const notRun = await createExecutionVerifier(refused, OPT_IN)(node("```bash\nrm -rf .\n```"));
    expect(notRun).toMatchObject({ ok: false, verified: false });
    expect(classifyVerdict(notRun)).toBe("unverifiable");
    const ranAndFailed = await createExecutionVerifier({ async run() { return { exitCode: 1 }; }, async inspectCommand() { return { unresolved: [] }; } }, OPT_IN)(node("```bash\nexit 1\n```"));
    expect(ranAndFailed.verified).toBeUndefined();
    expect(classifyVerdict(ranAndFailed)).toBe("failed");
  });

  it("an ok verdict flagged verified:false is unverifiable, never passed", () => {
    expect(classifyVerdict({ ok: true, verified: false } as never)).toBe("unverifiable");
  });
});

// Linux: Landlock keeps a python answer's writes in its folder, so the opt-in runs it, also where the host cannot make the
// mount namespace that `confineShell: "required"` needs there (Ubuntu 24.04 by default).
const landlockConfines = process.platform === "linux" && resolveSandboxShellConfinement({ root: tmpdir(), mode: "auto" }).active;

describe.runIf(landlockConfines)("createExecutionVerifier python on Linux (REAL Landlock execution)", () => {
  const verify = createExecutionVerifier({ async run() { throw new Error("must not run here"); }, async inspectCommand() { return { unresolved: [] }; } }, OPT_IN);

  it("a right python answer passes, a wrong one fails on its exit code, and neither writes outside its folder", async () => {
    const right = await verify(node("```python\nassert 2 + 2 == 4\nprint('fine')\n```"));
    expect(right).toEqual({ ok: true, reason: "execution passed (python, exit 0, opt-in: reads and network not confined)" });
    const wrong = await verify(node("```python\nassert 2 + 2 == 5, 'arithmetic'\n```"));
    expect(wrong.ok).toBe(false);
    expect(wrong.reason).toMatch(/execution FAILED \(python, exit 1\).*arithmetic/);
    const outside = path.join(tmpdir(), `omega-verify-escape-py-${process.pid}.txt`);
    const escape = await verify(node("```python\nopen(" + JSON.stringify(outside) + ", 'w').write('x')\n```"));
    expect(escape.ok).toBe(false);
    expect(existsSync(outside)).toBe(false);
  }, 60000);
});
