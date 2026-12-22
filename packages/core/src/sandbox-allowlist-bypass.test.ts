import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./index.js";
import { ownRunCommand } from "./sandbox-request.js";
import type { SandboxRunCommand } from "./types.js";

// fi-security's r1 verdict on the commandAllowlist guard (B1-B8): every example below ran an unlisted
// program, or code of the caller's choosing, while the guard passed. No Docker daemon is needed: each
// Docker refusal happens before a container starts, and its "docker" executable is node itself.

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function newRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-allowlist-bypass-"));
  roots.push(root);
  return root;
}

interface Arm {
  readonly name: string;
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
      return /commandAllowlist|denied by policy|command-approval|anti-leak/.test(message) ? message : undefined;
    }
  }
};

const shAndLs = { commandAllowlist: ["sh", "ls"] };
const sh = (line: string): SandboxRunCommand => ({ command: "sh", args: ["-c", line] });
const REFUSED = /not in commandAllowlist/;

describe.each([local, docker])("$name allowlist bypasses (fi-security r1)", (arm) => {
  it("B1: builtins that evaluate their arguments run no code, even when the allowlist names them", async () => {
    const named = { commandAllowlist: ["sh", "ls", "test", "[", "read", "printf", "unset", "export", "set", "local"] };
    for (const line of [
      "PS4='$(id)'; set -x; true",
      "X='\\$(id)'; echo \"${X@P}\"",
      "test -v 'a[$(id)]'",
      "read 'a[$(id)]' <<< x",
      "printf -v 'a[$(id)]' x",
      "unset 'a[$(id)]'",
      "X='a[$(id)]'; [[ $X -eq 0 ]]",
      "(( a[`id`] ))",
      "test -v \"a[$IDX]\"",
      "read \"a[$IDX]\" <<< x",
      "[[ $IDX -eq 0 ]]",
      "(( IDX + 1 ))"
    ]) {
      expect(await arm.refusal(shAndLs, sh(line)), `${line} (shell and ls only)`).toMatch(REFUSED);
      expect(await arm.refusal(named, sh(line)), `${line} (builtins named)`).toMatch(REFUSED);
    }
  });

  it("B1: a builtin that can evaluate or assign is a program: it needs its own allowlist entry", async () => {
    for (const line of ["printf hi", "test -f x", "export A=1", "set -e", "read x", "unset x", "local x"]) {
      expect(await arm.refusal(shAndLs, sh(line)), line).toMatch(REFUSED);
    }
    expect(await arm.refusal({ commandAllowlist: ["sh", "printf"] }, sh("printf hi"))).toBeUndefined();
  });

  it("B1: the remaining free builtins stay free with literal arguments, and not with a run-time one", async () => {
    expect(await arm.refusal(shAndLs, sh("cd . && echo hi; pwd; true; false; :; wait"))).toBeUndefined();
    expect(await arm.refusal(shAndLs, sh("cd \"$UNSET_NAME\""))).toMatch(REFUSED);
  });

  it("B2: an in-line assignment of a variable that runs code is refused", async () => {
    const withEnv = { commandAllowlist: ["sh", "ls", "env", "bash"] };
    const names = ["LD_PRELOAD", "BASH_ENV", "ENV", "LD_LIBRARY_PATH", "SHELLOPTS"];
    for (const name of names) {
      for (const line of [
        `${name}=./x ls`,
        `export ${name}=./x; ls`,
        `env ${name}=./x ls`,
        `declare -x ${name}=./x; ls`,
        `readonly ${name}=./x; ls`
      ]) {
        expect(await arm.refusal(withEnv, sh(line)), line).toMatch(REFUSED);
      }
      expect(await arm.refusal(withEnv, { command: "env", args: [`${name}=./x`, "ls"] }), `env ${name}`).toMatch(REFUSED);
    }
    expect(await arm.refusal(withEnv, sh("echo done; ls"))).toBeUndefined();
  });

  it("B3: a login shell, which reads profiles the guard never sees, is refused", async () => {
    const bash = { commandAllowlist: ["bash", "ls"] };
    for (const args of [["-lc", "ls"], ["--login", "-c", "ls"], ["-l", "-c", "ls"], ["-c", "-l", "ls"], ["-ilc", "ls"]]) {
      expect(await arm.refusal(bash, { command: "bash", args }), args.join(" ")).toMatch(REFUSED);
    }
    expect(await arm.refusal(bash, { command: "bash", args: ["-c", "ls"] })).toBeUndefined();
  });

  it("B3: HOME and ZDOTDIR overrides are refused, in the spawn environment and in the line", async () => {
    const bash = { commandAllowlist: ["bash", "ls", "env"] };
    for (const name of ["HOME", "ZDOTDIR"]) {
      expect(await arm.refusal(bash, { command: "bash", args: ["-c", "ls"], env: { [name]: "/tmp/x" } }), `env ${name}`).toMatch(REFUSED);
      expect(await arm.refusal({ ...bash, env: { [name]: "/tmp/x" } }, { command: "bash", args: ["-c", "ls"] }), `policy ${name}`).toMatch(REFUSED);
      expect(await arm.refusal(bash, { command: "bash", args: ["-c", `${name}=/tmp/x ls`] }), `line ${name}`).toMatch(REFUSED);
      expect(await arm.refusal(bash, { command: "env", args: [`${name}=/tmp/x`, "ls"] }), `env arg ${name}`).toMatch(REFUSED);
    }
  });

  it("B3: a shell named with a Windows suffix is checked as a shell", async () => {
    const policy = { commandAllowlist: ["bash.cmd", "ls"] };
    expect(await arm.refusal(policy, { command: "bash.cmd", args: ["-c", "curl example.com"] })).toMatch(REFUSED);
    expect(await arm.refusal(policy, { command: "bash.cmd", args: ["-lc", "ls"] })).toMatch(REFUSED);
    expect(await arm.refusal({ ...policy, env: { HOME: "/tmp/x" } }, { command: "bash.cmd", args: ["-c", "ls"] })).toMatch(REFUSED);
  });

  it("B3: a shell or launcher the line starts is recognised under a Windows suffix or another case", async () => {
    const policy = { commandAllowlist: ["bash", "bash.cmd", "ZSH.EXE", "strace.exe", "ls", "curl"] };
    for (const inner of ["bash.cmd -c 'curl x'", "ZSH.EXE -c 'curl x'", "strace.exe curl x"]) {
      expect(await arm.refusal(policy, { command: "bash", args: ["-c", `ls; ${inner}`] }), inner).toMatch(REFUSED);
    }
  });

  it("B4: a path-qualified program is not matched by its base name", async () => {
    const git = { commandAllowlist: ["sh", "git", "ls"] };
    expect(await arm.refusal(git, { command: "./bin/git", args: ["status"] })).toMatch(REFUSED);
    expect(await arm.refusal(git, { command: "bin/git", args: ["status"] })).toMatch(REFUSED);
    expect(await arm.refusal(git, { command: "/tmp/x/ls" })).toMatch(REFUSED);
    for (const line of ["./bin/git status", "/tmp/x/ls", "ls && ./bin/git status", "env ./bin/git status", "cd . ; ../ls"]) {
      expect(await arm.refusal({ commandAllowlist: ["sh", "git", "ls", "env"] }, sh(line)), line).toMatch(REFUSED);
    }
  });

  it("B4: an exact absolute path that a rule names is accepted, and nothing else under that name", async () => {
    const exact = { commandAllowlist: ["sh", "/usr/bin/ls"] };
    expect(await arm.refusal(exact, { command: "/usr/bin/ls" })).toBeUndefined();
    expect(await arm.refusal(exact, sh("/usr/bin/ls -la"))).toBeUndefined();
    expect(await arm.refusal(exact, { command: "/tmp/x/ls" })).toMatch(REFUSED);
    expect(await arm.refusal(exact, sh("/opt/x/ls"))).toMatch(REFUSED);
  });

  it("B4: PATH cannot be changed in the line, nor by a call's environment", async () => {
    const git = { commandAllowlist: ["sh", "git", "ls", "env"] };
    for (const line of ["PATH=./bin:$PATH git status", "export PATH=./bin:$PATH; git status", "env PATH=./bin git status", "PATH=\"$PWD/bin\" ls", "unset PATH; ls"]) {
      expect(await arm.refusal(git, sh(line)), line).toMatch(REFUSED);
    }
    expect(await arm.refusal(git, { command: "sh", args: ["-c", "ls"], env: { PATH: "./bin" } })).toMatch(REFUSED);
  });

  it("B5: a builtin name behind a wrapper is an execvp lookup of a program, not a free builtin", async () => {
    const wrappers = { commandAllowlist: ["sh", "env", "xargs", "timeout", "find", "nice"] };
    for (const line of [
      "env printf x",
      "env test -f x",
      "timeout 5 printf x",
      "echo a | xargs printf x",
      "find . -exec test -f {} \;",
      "find . -exec printf x \;",
      "nice -n 1 echo hi",
      "env echo hi"
    ]) {
      expect(await arm.refusal(wrappers, sh(line)), line).toMatch(REFUSED);
    }
    expect(await arm.refusal({ commandAllowlist: ["sh", "env", "echo"] }, sh("env echo hi"))).toBeUndefined();
  });

  it("B6: find -execdir, -ok and -okdir are followed to the program they run", async () => {
    const find = { commandAllowlist: ["sh", "find", "ls"] };
    for (const action of ["-exec", "-execdir", "-ok", "-okdir"]) {
      expect(await arm.refusal(find, sh(`find . ${action} curl x \;`)), action).toMatch(/not in commandAllowlist: curl/);
      expect(await arm.refusal(find, sh(`find . ${action} ls {} \;`)), `${action} ls`).toBeUndefined();
    }
  });

  it("walker budget: a chain of wrappers longer than the walker follows still fails closed", async () => {
    const policy = { commandAllowlist: ["sh", "env", "nice", "nohup"] };
    for (const hops of [15, 16, 17, 40]) {
      const chain = `${"env ".repeat(hops)}curl x`;
      expect(await arm.refusal(policy, sh(chain)), `${hops} wrappers`).toMatch(REFUSED);
      expect(await arm.refusal(policy, { command: "env", args: [..."env ".repeat(hops).trim().split(" "), "curl", "x"] }), `${hops} wrappers (argv)`).toMatch(REFUSED);
    }
  });

  it("review: a call's or the policy's env value that bash evaluates as arithmetic or a subscript is refused", async () => {
    const bash = { commandAllowlist: ["bash", "ls"] };
    const payload = "b[$(touch PWNED)]";
    for (const line of ["ls ${!X}", "ls ${a[X]}", "ls ${x:X}", "ls $[X]"]) {
      expect(await arm.refusal(bash, { command: "bash", args: ["-c", line], env: { X: payload } }), `call env: ${line}`).toMatch(REFUSED);
      expect(await arm.refusal({ ...bash, env: { X: payload } }, { command: "bash", args: ["-c", line] }), `policy env: ${line}`).toMatch(REFUSED);
    }
    expect(await arm.refusal(bash, { command: "bash", args: ["-c", "ls"], env: { X: "$(id)" } })).toMatch(REFUSED);
    expect(await arm.refusal(bash, { command: "bash", args: ["-c", "ls $X"], env: { X: "plain-value" } })).toBeUndefined();
  });

  it("review: environment variables that make git, node or an editor run a program are refused like LD_PRELOAD", async () => {
    const git = { commandAllowlist: ["git", "sh", "ls", "node", "env"] };
    const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "touch x" };
    expect(await arm.refusal(git, { command: "git", args: ["status"], env })).toMatch(REFUSED);
    for (const name of ["GIT_PAGER", "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF", "GIT_ASKPASS", "GIT_EDITOR", "NODE_OPTIONS", "PAGER", "EDITOR", "SSH_ASKPASS"]) {
      expect(await arm.refusal(git, { command: "git", args: ["status"], env: { [name]: "x" } }), `env ${name}`).toMatch(REFUSED);
      expect(await arm.refusal(git, sh(`${name}=x ls`)), `line ${name}`).toMatch(REFUSED);
    }
    expect(await arm.refusal(git, { command: "git", args: ["status"], env: { GIT_AUTHOR_NAME: "n" } })).toBeUndefined();
  });

  it("an approver's approval never skips the allowlist guard", async () => {
    const approved = {
      commandAllowlist: ["sh", "ls"],
      commandApproval: { requireApprovalFor: ["curl"] },
      commandApprover: async () => true
    };
    expect(await arm.refusal(approved, sh("curl x"))).toMatch(REFUSED);
  });
});

describe("B8: the guard and the executor see one argv", () => {
  it("a run request's args are a snapshot: changing the caller's array afterwards changes nothing", () => {
    const args = ["-c", "ls"];
    const snapshot = ownRunCommand({ command: "sh", args });
    args[1] = "curl x";
    expect(snapshot.args).toEqual(["-c", "ls"]);
    expect(snapshot.args).not.toBe(args);
  });
});

describe("B4: LocalSandbox runs under a PATH the guard sets", () => {
  it("drops workspace-relative and in-workspace entries from the host PATH", async () => {
    const root = await newRoot();
    const hostPath = process.env["PATH"];
    process.env["PATH"] = [`./evil`, path.join(root, "bin"), "", hostPath ?? ""].join(path.delimiter);
    try {
      const sandbox = new LocalSandbox({ mode: "local", root, commandAllowlist: [path.basename(process.execPath)] } as never);
      const result = await sandbox.run({ command: process.execPath, args: ["-e", "console.log(process.env.PATH)"] });
      const entries = result.stdout.trim().split(path.delimiter);
      expect(entries).not.toContain("./evil");
      expect(entries).not.toContain(path.join(root, "bin"));
      expect(entries).not.toContain("");
      expect(entries.every((entry) => path.isAbsolute(entry))).toBe(true);
    } finally {
      if (hostPath === undefined) delete process.env["PATH"]; else process.env["PATH"] = hostPath;
    }
  });
});
