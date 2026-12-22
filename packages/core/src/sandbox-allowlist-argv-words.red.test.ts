import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as guard from "./sandbox-allowlist-guard.js";
import { DockerSandbox, LocalSandbox } from "./index.js";
import type { SandboxRunCommand } from "./types.js";

// the commandAllowlist guard judges the argv an agent asks for (the command that runs inside the container),
// before DockerSandbox wraps it. The docker CLI argv the runner builds itself (`docker create … --env HOME=/tmp …`) is
// trusted code whose arguments Core chose: it does not go through the agent's guard. The agent's own argv keeps every check,
// the scan of its plain arguments included, because an allowlisted program can read an argument as an assignment.

vi.mock("./sandbox-allowlist-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sandbox-allowlist-guard.js")>();
  return { ...actual, allowlistLineHazard: vi.fn(actual.allowlistLineHazard) };
});

const lineHazard = vi.mocked(guard.allowlistLineHazard);

const roots: string[] = [];
beforeEach(() => {
  lineHazard.mockClear();
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function newRoot(prefix = "omega-allowlist-argv-words-"): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

/** A stand-in docker CLI: it records each argv on one line and exits 0 with no output. No daemon is involved. */
async function recordingDockerCli(): Promise<{ readonly executable: string; readonly argvLines: () => Promise<string[]> }> {
  const directory = await newRoot("omega-fake-docker-cli-");
  const executable = path.join(directory, "docker");
  const log = path.join(directory, "argv.log");
  await writeFile(executable, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 0\n`);
  await chmod(executable, 0o755);
  return {
    executable,
    argvLines: async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter((line) => line !== "")
  };
}

async function dockerRunOutcome(sandbox: DockerSandbox, command: SandboxRunCommand): Promise<string> {
  try {
    await sandbox.run({ ...command, timeoutMs: 5_000 });
    return "ran";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe("DockerSandbox: the runner's own docker CLI argv is not judged by the agent's allowlist guard", () => {
  it("a run with no commandAllowlist reaches `docker create --env HOME=/tmp`, and the guard reads none of the runner's argv", async () => {
    const cli = await recordingDockerCli();
    const sandbox = new DockerSandbox({ mode: "docker", image: "alpine:latest", root: await newRoot(), dockerExecutable: cli.executable } as never);
    const outcome = await dockerRunOutcome(sandbox, { command: "true" });
    expect(outcome).not.toMatch(/commandAllowlist/);
    const lines = await cli.argvLines();
    expect(lines.some((line) => line.startsWith("create ") && line.includes("--env HOME=/tmp"))).toBe(true);
    const judged = lineHazard.mock.calls.map(([text]) => text);
    expect(judged.filter((text) => text.startsWith(cli.executable))).toEqual([]);
  }, 60_000);

  it("under the agent's commandAllowlist the guard reads the agent's argv, and none of the runner's", async () => {
    const cli = await recordingDockerCli();
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "alpine:latest",
      root: await newRoot(),
      dockerExecutable: cli.executable,
      commandAllowlist: ["true"]
    } as never);
    const outcome = await dockerRunOutcome(sandbox, { command: "true", args: ["agent-word"] });
    expect(outcome).not.toMatch(/commandAllowlist/);
    const lines = await cli.argvLines();
    expect(lines.some((line) => line.startsWith("create ") && line.includes("--env HOME=/tmp"))).toBe(true);
    const judged = lineHazard.mock.calls.map(([text]) => text);
    expect(judged).toContain("true agent-word");
    expect(judged.filter((text) => text.startsWith(cli.executable))).toEqual([]);
  }, 60_000);

  it("an agent argv the guard refuses starts no docker CLI at all", async () => {
    const cli = await recordingDockerCli();
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "alpine:latest",
      root: await newRoot(),
      dockerExecutable: cli.executable,
      commandAllowlist: ["env", "prog"]
    } as never);
    expect(await dockerRunOutcome(sandbox, { command: "env", args: ["HOME=/x", "prog"] })).toBe(SETS_VARIABLE);
    expect(await cli.argvLines()).toEqual([]);
  });
});

const SETS_VARIABLE =
  "Sandbox command is not in commandAllowlist: the line sets a variable that runs code or changes which program or startup file runs (LD_*, BASH_ENV, ENV, PS4, HOME, ZDOTDIR, PATH…). Add the exact canonical line to trustedCommandLines to allow a deliberately nested command.";
const MAKE_ASSIGNS =
  "Sandbox command is not in commandAllowlist: make reads a NAME=VALUE operand, --eval or -E as makefile text, which can choose the programs its recipes run. Add the exact canonical line to trustedCommandLines to allow a deliberately nested command.";

interface Arm {
  readonly name: string;
  refusal(policy: Record<string, unknown>, command: SandboxRunCommand): Promise<string | undefined>;
}

const local: Arm = {
  name: "LocalSandbox",
  async refusal(policy, command) {
    return (await new LocalSandbox({ mode: "local", root: await newRoot(), network: "full", ...policy } as never).inspectCommand(command)).refusal;
  }
};

const docker: Arm = {
  name: "DockerSandbox",
  async refusal(policy, command) {
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root: await newRoot(), dockerExecutable: process.execPath, ...policy } as never);
    return (await sandbox.inspectCommand(command)).refusal;
  }
};

const refusedAgentArgv: ReadonlyArray<readonly [string, Record<string, unknown>, SandboxRunCommand, string]> = [
  ["docker create --env HOME=/tmp (an agent argv)", { commandAllowlist: ["docker"] },
    { command: "docker", args: ["create", "--env", "HOME=/tmp", "--env", "LD_PRELOAD_X=1", "alpine", "true"] }, SETS_VARIABLE],
  ["make CC=x", { commandAllowlist: ["make"] }, { command: "make", args: ["CC=x"] }, MAKE_ASSIGNS],
  ["git -c core.sshCommand=x status", { commandAllowlist: ["git"] }, { command: "git", args: ["-c", "core.sshCommand=x", "status"] },
    "Sandbox command is not in commandAllowlist: the line cannot be checked program by program (git -c sets configuration that can start a program). Add the exact canonical line to trustedCommandLines to allow a deliberately nested command."],
  ["docker run -e LD_PRELOAD=x img", { commandAllowlist: ["docker"] }, { command: "docker", args: ["run", "-e", "LD_PRELOAD=x", "img"] }, SETS_VARIABLE],
  ["env HOME=x prog", { commandAllowlist: ["env", "prog"] }, { command: "env", args: ["HOME=x", "prog"] }, SETS_VARIABLE],
  ["env HOME=/x prog", { commandAllowlist: ["env", "prog"] }, { command: "env", args: ["HOME=/x", "prog"] }, SETS_VARIABLE],
  ["env LD_PRELOAD=/x prog", { commandAllowlist: ["env", "prog"] }, { command: "env", args: ["LD_PRELOAD=/x", "prog"] },
    "Sandbox command is not in commandAllowlist: the line cannot be checked program by program (LD_PRELOAD is run as code). Add the exact canonical line to trustedCommandLines to allow a deliberately nested command."],
  ["sh -c \"HOME=/x prog\"", { commandAllowlist: ["sh", "prog"] }, { command: "sh", args: ["-c", "HOME=/x prog"] }, SETS_VARIABLE],
  ["sh -c \"export BASH_ENV=/x; prog\"", { commandAllowlist: ["sh", "prog"] }, { command: "sh", args: ["-c", "export BASH_ENV=/x; prog"] },
    "Sandbox command is not in commandAllowlist: the line cannot be checked program by program (sets a variable bash or the loader runs as code). Add the exact canonical line to trustedCommandLines to allow a deliberately nested command."],
  ["sh -c \"PATH=/x prog\"", { commandAllowlist: ["sh", "prog"] }, { command: "sh", args: ["-c", "PATH=/x prog"] }, SETS_VARIABLE],
  ["timeout 5 env BASH_ENV=/x prog", { commandAllowlist: ["timeout", "env", "prog"] }, { command: "timeout", args: ["5", "env", "BASH_ENV=/x", "prog"] },
    "Sandbox command is not in commandAllowlist: the line cannot be checked program by program (BASH_ENV is run as code). Add the exact canonical line to trustedCommandLines to allow a deliberately nested command."],
  ["xargs env ENV=/x prog", { commandAllowlist: ["xargs", "env", "prog"] }, { command: "xargs", args: ["env", "ENV=/x", "prog"] }, SETS_VARIABLE],
  ["a call env setting LD_PRELOAD", { commandAllowlist: ["prog"] }, { command: "prog", env: { LD_PRELOAD: "/x" } },
    "Sandbox command is not in commandAllowlist: the environment sets LD_PRELOAD, which runs code in the programs it starts"],
  ["a call env setting BASH_ENV", { commandAllowlist: ["prog"] }, { command: "prog", env: { BASH_ENV: "/x" } },
    "Sandbox command is not in commandAllowlist: the environment sets BASH_ENV, which runs code in the programs it starts"],
  ["a call env setting HOME", { commandAllowlist: ["prog"] }, { command: "prog", env: { HOME: "/x" } },
    "Sandbox command is not in commandAllowlist: the environment overrides HOME, which decides which startup files a shell reads"],
  ["a call env setting PATH", { commandAllowlist: ["prog"] }, { command: "prog", env: { PATH: "/x" } },
    "Sandbox command is not in commandAllowlist: the call's environment sets PATH, which decides which program a name runs (programs are looked up on the PATH the sandbox fixes)"],
  ["a policy env setting LD_PRELOAD", { commandAllowlist: ["prog"], env: { LD_PRELOAD: "/x" } }, { command: "prog" },
    "Sandbox command is not in commandAllowlist: the environment sets LD_PRELOAD, which runs code in the programs it starts"],
  ["a policy env setting BASH_ENV", { commandAllowlist: ["prog"], env: { BASH_ENV: "/x" } }, { command: "prog" },
    "Sandbox command is not in commandAllowlist: the environment sets BASH_ENV, which runs code in the programs it starts"],
  ["a policy env setting HOME for a shell", { commandAllowlist: ["sh", "prog"], env: { HOME: "/x" } }, { command: "sh", args: ["-c", "prog"] },
    "Sandbox command is not in commandAllowlist: the environment overrides HOME, which decides which startup files a shell reads"],
  ["a policy env.PATH with a relative entry", { commandAllowlist: ["prog"], env: { PATH: "bin:/usr/bin" } }, { command: "prog" },
    "Sandbox command is not in commandAllowlist: the policy's env.PATH names a relative or non-canonical (\"bin\") directory, which resolves program names inside the workspace"],
  ["make SHELL=/x", { commandAllowlist: ["make"] }, { command: "make", args: ["SHELL=/x", "all"] }, MAKE_ASSIGNS],
  ["make CC:=x", { commandAllowlist: ["make"] }, { command: "make", args: ["CC:=x"] }, MAKE_ASSIGNS],
  ["make --eval=x", { commandAllowlist: ["make"] }, { command: "make", args: ["--eval=all: ; x"] }, MAKE_ASSIGNS],
  ["make -E x", { commandAllowlist: ["make"] }, { command: "make", args: ["-E", "all: ; x"] }, MAKE_ASSIGNS],
  ["env make CC=x", { commandAllowlist: ["env", "make"] }, { command: "env", args: ["make", "CC=x"] }, MAKE_ASSIGNS],
  ["sh -c \"make CC=x\"", { commandAllowlist: ["sh", "make"] }, { command: "sh", args: ["-c", "make CC=x"] }, MAKE_ASSIGNS],
  ["make \"SHELL =/x\"", { commandAllowlist: ["make"] }, { command: "make", args: ["SHELL =/x", "all"] }, MAKE_ASSIGNS],
  ["make \"override CC=x\"", { commandAllowlist: ["make"] }, { command: "make", args: ["override CC=x"] }, MAKE_ASSIGNS],
  ["make --ev=x", { commandAllowlist: ["make"] }, { command: "make", args: ["--ev=all: ; x"] }, MAKE_ASSIGNS],
  ["make --eva x", { commandAllowlist: ["make"] }, { command: "make", args: ["--eva", "all: ; x"] }, MAKE_ASSIGNS],
  ["make -sE x", { commandAllowlist: ["make"] }, { command: "make", args: ["-sE", "all: ; x"] }, MAKE_ASSIGNS]
];

describe.each([local, docker])("$name: the agent's argv keeps every allowlist refusal", (arm) => {
  it.each(refusedAgentArgv)("refuses %s", async (_label, policy, command, message) => {
    expect(await arm.refusal(policy, command)).toBe(message);
  });

  it("lets make run its own targets with options", async () => {
    expect(await arm.refusal({ commandAllowlist: ["make"] }, { command: "make" })).toBeUndefined();
    expect(await arm.refusal({ commandAllowlist: ["make"] }, { command: "make", args: ["-j2", "-C", "sub", "all"] })).toBeUndefined();
    expect(await arm.refusal({ commandAllowlist: ["make"] }, { command: "make", args: ["-ICASE", "-k", "--environment-overrides", "all"] })).toBeUndefined();
  });
});
