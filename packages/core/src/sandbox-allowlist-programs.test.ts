import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./index.js";
import type { SandboxRunCommand } from "./types.js";

// `commandAllowlist` is matched against every program a command starts, like `commandDenylist`:
// each simple command of an `sh -c` line, and programs run through wrappers such as `env` or `xargs`.
// An allowlist that names `sh` no longer lets `sh -c` run anything. No Docker daemon is needed: every
// Docker refusal happens before a container is started, and its "docker" executable is node itself.

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function newRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-allowlist-programs-"));
  roots.push(root);
  return root;
}

interface Arm {
  readonly name: string;
  /** The refusal `run` throws before spawning, or undefined when the checks let the command through. */
  refusal(policy: Record<string, unknown>, command: SandboxRunCommand): Promise<string | undefined>;
}

const local: Arm = {
  name: "LocalSandbox",
  async refusal(policy, command) {
    const sandbox = new LocalSandbox({ mode: "local", root: await newRoot(), network: "full", ...policy } as never);
    return (await sandbox.inspectCommand(command)).refusal;
  }
};

const docker: Arm = {
  name: "DockerSandbox",
  async refusal(policy, command) {
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root: await newRoot(),
      dockerExecutable: process.execPath,
      ...policy
    } as never);
    try {
      await sandbox.run({ ...command, timeoutMs: 1 });
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Past the policy checks the fake "docker" (node) fails to start a container: the checks let it through.
      return /commandAllowlist|denied by policy|command-approval|anti-leak/.test(message) ? message : undefined;
    }
  }
};

const shAndLs = { commandAllowlist: ["sh", "ls"] };

describe.each([local, docker])("$name commandAllowlist matches every program a command starts", (arm) => {
  it("refuses a program that an allowlisted shell's line runs", async () => {
    expect(await arm.refusal(shAndLs, { command: "sh", args: ["-c", "curl x"] }))
      .toMatch(/not in commandAllowlist: curl/);
    expect(await arm.refusal(shAndLs, { command: "sh", args: ["-c", "ls && curl x"] }))
      .toMatch(/not in commandAllowlist: curl/);
    expect(await arm.refusal(shAndLs, { command: "sh", args: ["-c", "ls | sh -c 'curl x'"] }))
      .toMatch(/not in commandAllowlist/);
  });

  it("lets an allowlisted shell run allowlisted programs and shell builtins", async () => {
    expect(await arm.refusal(shAndLs, { command: "sh", args: ["-c", "ls"] })).toBeUndefined();
    expect(await arm.refusal(shAndLs, { command: "sh", args: ["-c", "cd . && ls -la; echo done"] })).toBeUndefined();
    expect(await arm.refusal(shAndLs, { command: "ls", args: ["-la"] })).toBeUndefined();
    const builder = { commandAllowlist: ["node", "python3", "pnpm", "npm", "git", "rg"] };
    for (const [command, ...args] of [["git", "status"], ["git", "commit", "-m", "x"], ["node", "-e", "1"], ["rg", "-n", "x", "."]]) {
      expect(await arm.refusal(builder, { command: command!, args }), command).toBeUndefined();
    }
  });

  it("refuses a program behind a wrapper such as env, xargs or timeout", async () => {
    const policy = { commandAllowlist: ["sh", "ls", "env", "xargs", "timeout"] };
    expect(await arm.refusal(shAndLs, { command: "env", args: ["curl", "x"] }))
      .toMatch(/not in commandAllowlist: env/);
    expect(await arm.refusal(policy, { command: "env", args: ["curl", "x"] }))
      .toMatch(/not in commandAllowlist: curl/);
    expect(await arm.refusal(policy, { command: "sh", args: ["-c", "echo x | xargs curl"] }))
      .toMatch(/not in commandAllowlist: curl/);
    expect(await arm.refusal(policy, { command: "timeout", args: ["5", "curl", "x"] }))
      .toMatch(/not in commandAllowlist: curl/);
    expect(await arm.refusal(policy, { command: "env", args: ["ls"] })).toBeUndefined();
  });

  it("refuses a line it cannot read program by program", async () => {
    for (const line of ["$PROG x", "eval \"$CMD\"", "sh < script.sh", ". ./script.sh", "ls 'unterminated"]) {
      expect(await arm.refusal(shAndLs, { command: "sh", args: ["-c", line] }), line)
        .toMatch(/not in commandAllowlist/);
    }
  });

  it("allows an explicitly trusted exact line while keeping its programs and denylist checked", async () => {
    const cases = [
      {
        command: "bash",
        args: ["-c", "echo $(printf trusted)"],
        line: "bash -c 'echo $(printf trusted)'",
        allowlist: ["bash", "echo", "printf"]
      },
      {
        command: "bash",
        args: ["-c", "eval echo trusted"],
        line: "bash -c 'eval echo trusted'",
        allowlist: ["bash", "eval", "echo"]
      }
    ];
    for (const testCase of cases) {
      const base = { commandAllowlist: testCase.allowlist };
      expect(await arm.refusal(base, { command: testCase.command, args: testCase.args }), testCase.line)
        .toMatch(/not in commandAllowlist.*trustedCommandLines/);
      expect(await arm.refusal({ ...base, trustedCommandLines: [testCase.line] }, testCase), testCase.line).toBeUndefined();
      expect(await arm.refusal({ ...base, trustedCommandLines: [testCase.line], commandDenylist: ["echo"] }, testCase), testCase.line)
        .toMatch(/denied by policy: echo/);
    }
  });

  it("refuses a run-time program name hidden behind more unresolved paths than the verdict keeps", async () => {
    const tildes = "echo ~a ~b ~c ~d ~e ~f ~g ~h ~i";
    for (const line of [`${tildes}; X=$(printf uname); $X -s`, `${tildes}; read -r X <<EOF\nuname\nEOF\n$X -s`]) {
      expect(await arm.refusal(shAndLs, { command: "sh", args: ["-c", line] }), line)
        .toMatch(/not in commandAllowlist/);
    }
  });

  it("refuses a shell that runs a script file or a startup file the line does not hold", async () => {
    expect(await arm.refusal(shAndLs, { command: "sh", args: ["x.sh"] })).toMatch(/not in commandAllowlist/);
    expect(await arm.refusal(shAndLs, { command: "sh", args: ["-c", "printf 'uname -s\\n' > x.sh; sh x.sh"] }))
      .toMatch(/not in commandAllowlist/);
    expect(await arm.refusal({ commandAllowlist: ["bash", "ls"] }, { command: "bash", args: ["--rcfile", "rc", "-ic", "true"] }))
      .toMatch(/not in commandAllowlist/);
    expect(await arm.refusal(shAndLs, { command: "sh", args: ["-ic", "true"], env: { ENV: "./rc" } }))
      .toMatch(/not in commandAllowlist/);
    expect(await arm.refusal({ commandAllowlist: ["bash", "ls"] }, { command: "bash", args: ["-c", "ls"], env: { BASH_ENV: "./rc" } }))
      .toMatch(/not in commandAllowlist/);
    expect(await arm.refusal({ commandAllowlist: ["bash", "ls"] }, { command: "bash", args: ["-lc", "ls"] })).toMatch(/not in commandAllowlist/);
    expect(await arm.refusal({ commandAllowlist: ["bash", "ls"] }, { command: "bash", args: ["-c", "ls"] })).toBeUndefined();
  });

  it("refuses a launcher that runs a program named in its arguments", async () => {
    expect(await arm.refusal({ commandAllowlist: ["sh", "ls", "busybox"] }, { command: "sh", args: ["-c", "busybox wget x"] }))
      .toMatch(/not in commandAllowlist/);
  });

  it("refuses a path-qualified builtin name the shell would run as a program", async () => {
    expect(await arm.refusal(shAndLs, { command: "sh", args: ["-c", "./echo x"] }))
      .toMatch(/not in commandAllowlist: \.\/echo/);
  });

  it("keeps the denylist behaviour unchanged", async () => {
    const denylist = { commandDenylist: ["rm", "curl"] };
    expect(await arm.refusal(denylist, { command: "sh", args: ["-c", "echo ok && curl x"] }))
      .toMatch(/denied by policy: curl/);
    expect(await arm.refusal(denylist, { command: "env", args: ["rm", "notes"] }))
      .toMatch(/denied by policy: rm/);
    expect(await arm.refusal(denylist, { command: "sh", args: ["-c", "ls && $PROG x"] })).toBeUndefined();
    expect(await arm.refusal({ ...denylist, ...shAndLs }, { command: "sh", args: ["-c", "curl x"] }))
      .toMatch(/denied by policy: curl/);
  });
});

it("runs a trusted exact nested line without an approval prompt", async () => {
  const root = await newRoot();
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    network: "full",
    commandAllowlist: ["bash", "echo", "printf"],
    trustedCommandLines: ["bash -c 'echo $(printf trusted)'"]
  } as never);
  const result = await sandbox.run({ command: "bash", args: ["-c", "echo $(printf trusted)"] });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim()).toBe("trusted");
});
