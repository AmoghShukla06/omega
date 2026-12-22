/**
 * SOC-EXEC-VERIFIER-CONFINE: what a team's execution check runs by default, through which runner,
 * and with which access. Outcome-only: the opt-in's configuration (a value other than 1, 0, empty or unset is refused
 * when the check is made) and startup notice, the command line the confined node runner is given, the runner's
 * confinement report deciding whether anything runs, the verdict texts, and fail closed when the runner cannot be asked
 * or started. The adversarial rows (planted files, listeners, environment
 * canaries) are the lead's, in a separate file. No model call is made.
 */
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SANDBOX_DEFAULT_HOME_SECRET_PATHS, type SandboxCommandResult, type SandboxRunCommand } from "@omega/core";
import {
  classifyVerdict,
  createExecutionVerifier,
  OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV,
  resolveSocietyVerifyUnconfined,
  SocietyVerifyUnconfinedValueError,
  societyVerifyUnconfinedNotice,
  type ExecutionVerifierOptions,
  type VerifierNodeSandbox,
  type VerifierSandbox
} from "./execution-verifier.js";
import type { SocietyShareToolsConfinement } from "./share-tools-sandbox.js";
import { safeTuiText } from "../chat/tui/error-safety.js";

const VAR = "OMEGA_SOCIETY_VERIFY_UNCONFINED";
const ON = { [VAR]: "1" };
const OFF = {};
const UNCONFINED_REASON = "not run: this host cannot confine python/node; the answer is unverified";
const optInReason = (lang: "bash" | "python") =>
  `not run: ${lang} answers run only with ${VAR}=1, because their reads and network cannot be confined; the answer is unverified`;
const NODE_PASS = "execution passed (node, exit 0, confined: reads only its folder, no network)";
const NODE_CODE = "console.log(6 * 7)";
const node = (artifact: string) => ({ goal: "g", artifact, nodeId: "n1", depthRemaining: 0 });
/** The refusal of a value other than 1, 0, empty or unset, as OMEGA_SOCIETY_SHARE_TOOLS refuses one. */
const refused = (value: string) => `${VAR} must be 1, 0, empty or unset, got ${JSON.stringify(value)}`;
/** What `fn` threw; a row that expected a throw fails when nothing is thrown. */
function thrown(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a throw, and nothing was thrown");
}
const nodeBlock = (code = NODE_CODE) => node("Answer:\n```node\n" + code + "\n```");
/** A host whose python confinement question answers yes (macOS with seatbelt) or no (Linux), without asking this one. */
const MAC: Pick<ExecutionVerifierOptions, "platform" | "hasExecutable"> = { platform: "darwin", hasExecutable: () => true };
const LINUX: Pick<ExecutionVerifierOptions, "platform" | "hasExecutable"> = { platform: "linux", hasExecutable: () => false };

/** The report the share-tools runner gives where it holds the property: reads only the folder, no network. */
function report(overrides: Partial<SocietyShareToolsConfinement> = {}): SocietyShareToolsConfinement {
  return {
    root: "/r",
    kernel: "macos-seatbelt",
    protectedHomePaths: [],
    nodePermission: { version: "22.23.3", refusesNetwork: false },
    reads: "sandbox-dir",
    network: "off",
    summary: "summary",
    ...overrides
  };
}

/** A confined node runner fake: records the folder each one is made for, what that folder holds when it runs, and each command. */
function runner(found: SocietyShareToolsConfinement | Error, result: Partial<SandboxCommandResult> | Error = {}) {
  const roots: string[] = [];
  const commands: SandboxRunCommand[] = [];
  const held: string[] = [];
  const make = (root: string): VerifierNodeSandbox => {
    roots.push(root);
    return {
      async confinement() {
        if (found instanceof Error) throw found;
        return found;
      },
      async run(command: SandboxRunCommand) {
        commands.push(command);
        held.push(readFileSync(path.join(root, String(command.args?.[0])), "utf8"));
        if (result instanceof Error) throw result;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...result };
      }
    };
  };
  return { make, roots, commands, held };
}

/** The caller's sandbox (the chat's own, a container or a remote one), recording what it was asked to inspect and run. */
function caller(mode?: string) {
  const runs: Array<{ command: string; args?: string[] }> = [];
  let inspected = 0;
  const sandbox: VerifierSandbox = {
    ...(mode !== undefined ? { mode } : {}),
    async run(command) { runs.push({ command: command.command, ...(command.args !== undefined ? { args: command.args } : {}) }); return { exitCode: 0 }; },
    async inspectCommand() { inspected += 1; return { unresolved: [] }; }
  };
  return { sandbox, runs, inspected: () => inspected };
}

describe("the opt-in for bash and python answers (configuration)", () => {
  it("is named OMEGA_SOCIETY_VERIFY_UNCONFINED and is on only for exactly 1", () => {
    expect(OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV).toBe(VAR);
    expect(resolveSocietyVerifyUnconfined(OFF)).toBe(false);
    for (const value of ["", " ", "0", " 0 "]) expect(resolveSocietyVerifyUnconfined({ [VAR]: value }), value).toBe(false);
    expect(resolveSocietyVerifyUnconfined(ON)).toBe(true);
    expect(resolveSocietyVerifyUnconfined({ [VAR]: " 1 " })).toBe(true);
  });

  it("refuses any other value with a named RangeError that names the variable and the values it takes", () => {
    for (const value of ["yes", "true", "on", "2", " off "]) {
      const error = thrown(() => resolveSocietyVerifyUnconfined({ [VAR]: value }));
      expect(error, value).toBeInstanceOf(RangeError);
      expect(error.name, value).toBe("SocietyVerifyUnconfinedValueError");
      expect(error.message, value).toBe(refused(value.trim()));
      expect(error, value).toBeInstanceOf(SocietyVerifyUnconfinedValueError);
    }
  });

  it("making the check with any other value throws that error: no notice, and nothing is made or run", () => {
    const notices: string[] = [];
    const nodeRunner = runner(report());
    const box = caller("local");
    const error = thrown(() => createExecutionVerifier(box.sandbox, { env: { [VAR]: "yes" }, notice: (text) => notices.push(text), nodeSandbox: nodeRunner.make }));
    expect(error.name).toBe("SocietyVerifyUnconfinedValueError");
    expect(error.message).toBe(refused("yes"));
    expect(notices).toEqual([]);
    expect(nodeRunner.roots).toEqual([]);
    expect(box.runs).toEqual([]);
    expect(box.inspected()).toBe(0);
  });

  it("has no startup notice when off", () => {
    expect(societyVerifyUnconfinedNotice(OFF)).toBeUndefined();
    expect(societyVerifyUnconfinedNotice({ [VAR]: "0" })).toBeUndefined();
    expect(societyVerifyUnconfinedNotice({ [VAR]: "" })).toBeUndefined();
  });

  it("when on, the notice names what runs and with which access", () => {
    const text = societyVerifyUnconfinedNotice(ON)!;
    expect(text.startsWith(`⚠ ${VAR}=1: `)).toBe(true);
    for (const phrase of [
      "bash and python answers",
      "no approval",
      "only PATH, HOME and the temp variables",
      "network",
      `the home folders ${SANDBOX_DEFAULT_HOME_SECRET_PATHS.slice(0, -1).join(", ")} and ${SANDBOX_DEFAULT_HOME_SECRET_PATHS.at(-1)}, unless OMEGA_SHELL_CONFINEMENT=off`,
      "write the workspace and temp folders",
      "python runs on macOS and Linux 5.13 or later only",
      "node answers still run only confined (where the host can hold that)"
    ]) expect(text, phrase).toContain(phrase);
  });

  it("the full-screen chat shows each notice unchanged by its redaction of local paths and secrets", () => {
    for (const env of [ON, { [VAR]: "yes" }]) {
      const text = societyVerifyUnconfinedNotice(env)!;
      expect(safeTuiText(text)).toBe(text);
    }
  });

  it("for any other value the startup notice says it is refused and what that stops, without throwing", () => {
    expect(societyVerifyUnconfinedNotice({ [VAR]: "yes" })).toBe(
      `⚠ ${refused("yes")}: a team run that would check its answers fails until you change it.`
    );
  });

  it("the verifier hands its notice to `notice` once, when it is made, and only when there is one", async () => {
    const on: string[] = [];
    const verify = createExecutionVerifier(caller().sandbox, { env: ON, notice: (text) => on.push(text), nodeSandbox: runner(report()).make });
    await verify(nodeBlock());
    await verify(node("prose"));
    expect(on).toEqual([societyVerifyUnconfinedNotice(ON)]);
    const off: string[] = [];
    createExecutionVerifier(caller().sandbox, { env: OFF, notice: (text) => off.push(text) });
    expect(off).toEqual([]);
  });
});

describe("by default (no opt-in), only confined code runs", () => {
  it("a bash block in the chat's local sandbox is not run, and its guard is not asked", async () => {
    const box = caller("local");
    const verdict = await createExecutionVerifier(box.sandbox, { env: OFF })(node("```bash\necho hi\n```"));
    expect(verdict).toEqual({ ok: true, verified: false, reason: optInReason("bash") });
    expect(classifyVerdict(verdict)).toBe("unverifiable");
    expect(box.runs).toEqual([]);
    expect(box.inspected()).toBe(0);
  });

  it("a python block on a host that can confine python (macOS) is not run either, and says how to turn it on", async () => {
    const box = caller("local");
    const verdict = await createExecutionVerifier(box.sandbox, { env: OFF, ...MAC })(node("```python\nprint(6 * 7)\n```"));
    expect(verdict).toEqual({ ok: true, verified: false, reason: optInReason("python") });
    expect(classifyVerdict(verdict)).toBe("unverifiable");
    expect(box.runs).toEqual([]);
  });

  it("control: a python block on a host that cannot confine python keeps its verdict", async () => {
    const verdict = await createExecutionVerifier(caller("local").sandbox, { env: OFF, ...LINUX })(node("```python\nprint(6 * 7)\n```"));
    expect(verdict).toEqual({ ok: true, verified: false, reason: UNCONFINED_REASON });
  });

  it("a node block runs through the confined runner: `node snippet.mjs` in a fresh folder under the temp folder that holds the block, removed afterwards", async () => {
    const box = caller("local");
    const confined = runner(report());
    const verdict = await createExecutionVerifier(box.sandbox, { env: OFF, nodeSandbox: confined.make })(nodeBlock());
    expect(verdict).toEqual({ ok: true, reason: NODE_PASS });
    expect(classifyVerdict(verdict)).toBe("passed");
    expect(confined.commands).toEqual([{ command: "node", args: ["snippet.mjs"], timeoutMs: 30_000 }]);
    expect(confined.held).toEqual([NODE_CODE]);
    expect(confined.roots).toHaveLength(1);
    expect(path.dirname(confined.roots[0]!)).toBe(tmpdir());
    expect(path.basename(confined.roots[0]!)).toMatch(/^omega-verify-/);
    expect(existsSync(confined.roots[0]!)).toBe(false);
    expect(box.runs).toEqual([]);
    expect(box.inspected()).toBe(0);
  });

  it("each node block gets a folder of its own", async () => {
    const confined = runner(report());
    const verify = createExecutionVerifier(caller("local").sandbox, { env: OFF, nodeSandbox: confined.make });
    await verify(nodeBlock());
    await verify(nodeBlock("process.exit(0)"));
    expect(confined.roots).toHaveLength(2);
    expect(confined.roots[0]).not.toBe(confined.roots[1]);
  });

  it("a node block's exit code is the verdict", async () => {
    const failed = await createExecutionVerifier(caller().sandbox, { env: OFF, nodeSandbox: runner(report(), { exitCode: 3, stderr: "Error: wrong constant\n" }).make })(nodeBlock());
    expect(failed).toEqual({ ok: false, reason: "execution FAILED (node, exit 3): Error: wrong constant" });
    expect(classifyVerdict(failed)).toBe("failed");
    const timedOut = await createExecutionVerifier(caller().sandbox, { env: OFF, nodeSandbox: runner(report(), { exitCode: 1, timedOut: true }).make })(nodeBlock());
    expect(timedOut).toEqual({ ok: false, reason: "execution FAILED (node, timed out after 30000ms)" });
  });

  it.each([
    ["network on (Linux or Windows with Node older than 25)", { network: "on" as const, kernel: "none" as const }],
    ["reads beyond the folder (a node without the permission model)", { reads: "all-but-protected" as const }],
    ["nothing confined", { reads: "unconfined" as const, network: "on" as const, kernel: "none" as const }]
  ])("nothing runs when the runner reports %s: the block is unverified, not failed", async (_label, overrides) => {
    const box = caller("local");
    const confined = runner(report(overrides));
    const verdict = await createExecutionVerifier(box.sandbox, { env: OFF, nodeSandbox: confined.make })(nodeBlock());
    expect(verdict).toEqual({ ok: true, verified: false, reason: UNCONFINED_REASON });
    expect(confined.commands).toEqual([]);
    expect(box.runs).toEqual([]);
    expect(existsSync(confined.roots[0]!)).toBe(false);
  });

  it("control: where the runner cannot confine it, a container caller sandbox runs the node block after its guard", async () => {
    const box = caller("docker");
    const confined = runner(report({ network: "on", kernel: "none" }));
    const verdict = await createExecutionVerifier(box.sandbox, { env: OFF, nodeSandbox: confined.make })(nodeBlock());
    expect(verdict).toEqual({ ok: true, reason: "execution passed (node, exit 0, in the docker sandbox)" });
    expect(box.runs).toEqual([{ command: "node", args: ["-e", NODE_CODE] }]);
    expect(confined.commands).toEqual([]);
  });

  it.each([
    ["the runner cannot be asked", runner(new Error("probe did not answer")).make, "probe did not answer"],
    ["the runner cannot start the block", runner(report(), new Error("spawn node ENOENT")).make, "spawn node ENOENT"],
    ["the runner cannot be made", (() => { throw new Error("no temp folder"); }) as (root: string) => VerifierNodeSandbox, "no temp folder"]
  ])("fail closed: when %s, nothing runs and the verdict is not ok", async (_label, make, message) => {
    const box = caller("docker");
    const verdict = await createExecutionVerifier(box.sandbox, { env: OFF, nodeSandbox: make })(nodeBlock());
    expect(verdict).toEqual({ ok: false, verified: false, reason: `node block could not be run confined — unverified (not run): ${message}` });
    expect(classifyVerdict(verdict)).toBe("unverifiable");
    expect(box.runs).toEqual([]);
  });

  it("a container or remote caller sandbox still runs bash and python blocks after its guard", async () => {
    for (const mode of ["docker", "remote"]) {
      const box = caller(mode);
      const verify = createExecutionVerifier(box.sandbox, { env: OFF, ...MAC });
      expect(await verify(node("```bash\ntrue\n```"))).toEqual({ ok: true, reason: "execution passed (bash, exit 0)" });
      expect(await verify(node("```python\nprint(1)\n```"))).toEqual({ ok: true, reason: `execution passed (python, exit 0, in the ${mode} sandbox)` });
      expect(box.runs).toEqual([{ command: "sh", args: ["-c", "true"] }, { command: "python3", args: ["-c", "print(1)"] }]);
      expect(box.inspected()).toBe(2);
    }
  });
});

describe(`with ${VAR}=1`, () => {
  it("a bash block runs in the chat's local sandbox after its guard", async () => {
    const box = caller("local");
    const verdict = await createExecutionVerifier(box.sandbox, { env: ON })(node("```bash\ntrue\n```"));
    expect(verdict).toEqual({ ok: true, reason: "execution passed (bash, exit 0)" });
    expect(box.runs).toEqual([{ command: "sh", args: ["-c", "true"] }]);
    expect(box.inspected()).toBe(1);
  });

  it("control: a python block on a host that cannot confine python is still not run", async () => {
    const box = caller("local");
    const verdict = await createExecutionVerifier(box.sandbox, { env: ON, ...LINUX })(node("```python\nprint(1)\n```"));
    expect(verdict).toEqual({ ok: true, verified: false, reason: UNCONFINED_REASON });
    expect(box.runs).toEqual([]);
  });

  it("a container or remote caller sandbox runs a python block after its guard, never the host's temp folder", async () => {
    for (const mode of ["docker", "remote"]) {
      const box = caller(mode);
      const verdict = await createExecutionVerifier(box.sandbox, { env: ON, ...MAC })(node("```python\nprint(1)\n```"));
      expect(verdict).toEqual({ ok: true, reason: `execution passed (python, exit 0, in the ${mode} sandbox)` });
      expect(box.runs).toEqual([{ command: "python3", args: ["-c", "print(1)"] }]);
      expect(box.inspected()).toBe(1);
    }
  });

  it("node blocks still go through the confined runner", async () => {
    const confined = runner(report());
    const verdict = await createExecutionVerifier(caller("local").sandbox, { env: ON, nodeSandbox: confined.make })(nodeBlock());
    expect(verdict).toEqual({ ok: true, reason: NODE_PASS });
    expect(confined.commands).toHaveLength(1);
  });
});

const darwin = process.platform === "darwin";
const nodeMajor = Number(process.versions.node.split(".")[0]);

describe("the real confined runner (the shared tools' sandbox)", () => {
  it.runIf(darwin)("macOS: a right node answer passes and a wrong one fails on its exit code", async () => {
    const verify = createExecutionVerifier(caller("local").sandbox, { env: OFF });
    expect(await verify(nodeBlock("if (6 * 7 !== 42) process.exit(1); console.log(42);"))).toEqual({ ok: true, reason: NODE_PASS });
    const wrong = await verify(nodeBlock("process.exit(6 * 7 === 43 ? 0 : 4)"));
    expect(wrong).toMatchObject({ ok: false });
    expect(wrong.reason).toMatch(/^execution FAILED \(node, exit 4\)/);
  }, 60_000);

  it.runIf(!darwin && nodeMajor < 25)("Linux or Windows with Node older than 25: the runner reports network on, so a node answer is not run", async () => {
    const box = caller("local");
    const verdict = await createExecutionVerifier(box.sandbox, { env: OFF })(nodeBlock());
    expect(verdict).toEqual({ ok: true, verified: false, reason: UNCONFINED_REASON });
    expect(box.runs).toEqual([]);
  }, 60_000);

  it.runIf(darwin)(`macOS with ${VAR}=1: a python answer runs in its temp folder, and the verdict says reads and network are not confined`, async () => {
    const verify = createExecutionVerifier(caller("local").sandbox, { env: ON });
    expect(await verify(node("```python\nassert 6 * 7 == 42\n```"))).toEqual({ ok: true, reason: "execution passed (python, exit 0, opt-in: reads and network not confined)" });
    const wrong = await verify(node("```python\nassert 6 * 7 == 43, 'wrong constant'\n```"));
    expect(wrong.ok).toBe(false);
    expect(wrong.reason).toMatch(/^execution FAILED \(python, exit 1\).*wrong constant/);
  }, 60_000);
});
