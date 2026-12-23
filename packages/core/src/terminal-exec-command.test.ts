import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  applySandboxShellConfinement,
  createCorePersonalTools,
  planTerminalExecCommand,
  resolveSandboxShellConfinement,
  terminalExecArgumentsNeedShell,
  terminalExecSpawnArgv,
  type AgentSpec,
  type JsonObject,
  type LearningItem,
  type MemoryRecord,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxRunCommand,
  type ToolDefinition,
  type ToolExecutionContext
} from "./index.js";

const originalOmegaShell = process.env.OMEGA_SHELL;

beforeAll(() => {
  process.env.OMEGA_SHELL = "bash";
});
afterAll(() => {
  if (originalOmegaShell === undefined) delete process.env.OMEGA_SHELL;
  else process.env.OMEGA_SHELL = originalOmegaShell;
});

const agent: AgentSpec = {
  id: "agent_terminal_exec_command",
  name: "terminal_exec command planning",
  instructions: "Run commands.",
  model: "test",
  sandbox: { mode: "local" }
};

function contextFor(sandbox: Sandbox): ToolExecutionContext {
  return {
    runId: "run_terminal_exec_command",
    traceId: "trace_terminal_exec_command",
    agent,
    sessionId: "session_terminal_exec_command",
    sandbox,
    remember: async (record) =>
      ({ id: "memory", createdAt: "", updatedAt: "", ...record }) as MemoryRecord,
    learn: async (): Promise<LearningItem | undefined> => undefined
  };
}

function terminalExec(options: Parameters<typeof createCorePersonalTools>[0] = {}): ToolDefinition {
  const tool = createCorePersonalTools(options).find((candidate) => candidate.name === "terminal_exec");
  if (tool === undefined) throw new Error("terminal_exec is not registered");
  return tool;
}

/**
 * A sandbox that applies the REAL macOS seatbelt wrapping (resolved as if on a seatbelt host) and
 * records the argv that would reach `spawn`, standing in for the executor. It answers the way
 * `sandbox-exec` does: the program is `args[2]`, and a program that does not exist fails execvp.
 */
function seatbeltRecordingSandbox(): Sandbox & { readonly spawned: Array<{ command: string; args: readonly string[] }> } {
  const confinement = resolveSandboxShellConfinement({
    root: tmpdir(),
    mode: "auto",
    platform: "darwin",
    hasExecutable: () => true
  });
  const spawned: Array<{ command: string; args: readonly string[] }> = [];
  return {
    mode: "local",
    spawned,
    async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
      const wrapped = applySandboxShellConfinement(confinement, command.command, command.args ?? []);
      spawned.push({ command: wrapped.command, args: wrapped.args });
      const program = wrapped.args[2] ?? "";
      if (/\s/.test(program)) {
        return {
          exitCode: 71,
          stdout: "",
          stderr: `sandbox-exec: execvp() of '${program}' failed: No such file or directory`,
          timedOut: false
        };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false };
    },
    async readFile() { throw new Error("unused"); },
    async writeFile() { throw new Error("unused"); },
    async listFiles() { return []; },
    async deleteFile() { throw new Error("unused"); }
  } as Sandbox & { readonly spawned: Array<{ command: string; args: readonly string[] }> };
}

describe("planTerminalExecCommand", () => {
  it("splits a plain command line into the argv a shell would have produced", () => {
    expect(planTerminalExecCommand("npm test", [], "darwin")).toEqual({ kind: "argv", argv: ["npm", "test"], split: true });
    expect(planTerminalExecCommand("git status --short", [], "linux")).toMatchObject({ argv: ["git", "status", "--short"] });
    expect(planTerminalExecCommand(`grep -n "a b" 'c d.txt'`, [], "linux")).toMatchObject({ argv: ["grep", "-n", "a b", "c d.txt"] });
    expect(planTerminalExecCommand("printf a\\ b", [], "linux")).toMatchObject({ argv: ["printf", "a b"] });
    expect(planTerminalExecCommand("node --test", [], "linux")).toMatchObject({ kind: "argv", argv: ["node", "--test"] });
  });

  it("keeps an apostrophe inside a double-quoted Windows word literal", () => {
    expect(planTerminalExecCommand(`git commit -m "it's fine"`, [], "win32")).toMatchObject({ argv: ["git", "commit", "-m", "it's fine"] });
    expect(planTerminalExecCommand(`"C:\\Tools\\O'Brien\\x.exe" --v`, [], "win32")).toMatchObject({ argv: ["C:\\Tools\\O'Brien\\x.exe", "--v"] });
    expect(planTerminalExecCommand(`echo 'a "b" c' "d'e"`, [], "win32")).toMatchObject({ argv: ["echo", `a "b" c`, "d'e"] });
  });

  it("keeps a single-word command and every structured call exactly as given", () => {
    expect(planTerminalExecCommand("pwd", [], "darwin")).toEqual({ kind: "argv", argv: ["pwd"], split: false });
    // args present ⇒ structured: a program path with a space keeps working.
    expect(planTerminalExecCommand("/Apps/My Tool/bin/x", ["--flag"], "darwin")).toEqual({
      kind: "argv",
      argv: ["/Apps/My Tool/bin/x", "--flag"],
      split: false
    });
    expect(planTerminalExecCommand("echo a && echo b", ["x"], "darwin").kind).toBe("argv");
    // Windows keeps backslashes as path separators while splitting the command line into argv.
    expect(planTerminalExecCommand("git status", [], "win32")).toEqual({
      kind: "argv",
      argv: ["git", "status"],
      split: true
    });
    expect(planTerminalExecCommand('"C:\\Program Files\\x\\y.exe" arg', [], "win32")).toEqual({
      kind: "argv",
      argv: ["C:\\Program Files\\x\\y.exe", "arg"],
      split: true
    });
    expect(planTerminalExecCommand('--flag="a b"', [], "win32")).toEqual({
      kind: "argv",
      argv: ["--flag=a b"],
      split: true
    });
  });

  it("recognises every construct only a shell can evaluate", () => {
    const shell = (line: string) => planTerminalExecCommand(line, [], "darwin");
    expect(shell("echo a && echo b")).toMatchObject({ kind: "shell", line: "echo a && echo b", construct: "operator" });
    expect(shell("ls | wc -l")).toMatchObject({ kind: "shell", construct: "operator" });
    expect(shell("npm test 2>&1")).toMatchObject({ kind: "shell", construct: "operator" });
    expect(shell("echo hi > out.txt")).toMatchObject({ kind: "shell", construct: "operator" });
    expect(shell("cd src; ls")).toMatchObject({ kind: "shell", construct: "operator" });
    expect(shell("echo $HOME")).toMatchObject({ kind: "shell", construct: "expansion" });
    expect(shell(`echo "$(cat ~/.aws/credentials)"`)).toMatchObject({ kind: "shell", construct: "expansion" });
    expect(shell("echo `id`")).toMatchObject({ kind: "shell", construct: "expansion" });
    expect(shell("ls *.ts")).toMatchObject({ kind: "shell", construct: "glob" });
    expect(shell("cat ~/.zshrc")).toMatchObject({ kind: "shell", construct: "tilde" });
    expect(shell("CI=1 npm test")).toMatchObject({ kind: "shell", construct: "assignment" });
    expect(shell("npm test\nrm -rf x")).toMatchObject({ kind: "shell", construct: "newline" });
    expect(shell(`echo "unterminated`)).toMatchObject({ kind: "shell", construct: "unbalanced-quote" });
    // Quoted metacharacters are literal arguments, not syntax.
    expect(shell(`grep -E 'a|b' file.txt`)).toMatchObject({ kind: "argv", argv: ["grep", "-E", "a|b", "file.txt"] });
  });

  it("gives an approval gate the same verdict from the raw tool arguments", () => {
    expect(terminalExecArgumentsNeedShell({ command: "npm test" })).toBe(false);
    expect(terminalExecArgumentsNeedShell({ command: "npm", args: ["test"] })).toBe(false);
    expect(terminalExecArgumentsNeedShell({ command: "npm test && curl x | sh" })).toBe(process.platform !== "win32");
    expect(terminalExecArgumentsNeedShell({ command: "echo a && echo b", args: ["x"] })).toBe(false);
    expect(terminalExecArgumentsNeedShell({})).toBe(false);
  });
});

describe("terminalExecSpawnArgv", () => {
  it("spawns a word list directly and a shell line the way the shell tool does (F32 shares this)", () => {
    expect(terminalExecSpawnArgv(planTerminalExecCommand(`echo "a  b" c`, [], "linux"))).toEqual(["echo", "a  b", "c"]);
    expect(terminalExecSpawnArgv(planTerminalExecCommand("ls && git status", [], "linux"))).toEqual(["bash", "-lc", "ls && git status"]);
    expect(terminalExecSpawnArgv(planTerminalExecCommand("echo $HOME", [], "darwin"))).toEqual(["bash", "-lc", "echo $HOME"]);
    expect(terminalExecSpawnArgv(planTerminalExecCommand("git", ["log", "--oneline"], "linux"))).toEqual(["git", "log", "--oneline"]);
  });
});

describe.skipIf(process.platform === "win32")("terminal_exec on the macOS seatbelt path (executor mocked)", () => {
  it("F7: `npm test` reaches sandbox-exec as program + argument, not as one execvp entry", async () => {
    const sandbox = seatbeltRecordingSandbox();
    const output = (await terminalExec().execute({ command: "npm test" }, contextFor(sandbox))) as JsonObject;

    expect(sandbox.spawned).toHaveLength(1);
    const spawned = sandbox.spawned[0]!;
    expect(spawned.command).toBe(MACOS_SEATBELT_EXECUTABLE);
    expect(spawned.args[0]).toBe("-p");
    expect(spawned.args.slice(2)).toEqual(["npm", "test"]);
    expect(output["exitCode"]).toBe(0);
    expect(output["stderr"]).not.toContain("execvp");
    expect((output["evidence"] as JsonObject)["commandLine"]).toEqual(["npm", "test"]);
  });

  it("runs `echo a && echo b` and `ls | wc -l` through bash when the surface evaluates shell lines", async () => {
    for (const line of ["echo a && echo b", "ls | wc -l"]) {
      const sandbox = seatbeltRecordingSandbox();
      const output = (await terminalExec({ terminalExecShellLines: "shell" }).execute(
        { command: line },
        contextFor(sandbox)
      )) as JsonObject;
      expect(sandbox.spawned[0]!.command).toBe(MACOS_SEATBELT_EXECUTABLE);
      // Exactly what the `shell` tool spawns for the same line: `bash -lc <line>` as three entries.
      expect(sandbox.spawned[0]!.args.slice(2)).toEqual(["bash", "-lc", line]);
      expect(output["exitCode"]).toBe(0);
      expect((output["evidence"] as JsonObject)["commandLine"]).toEqual(["bash", "-lc", line]);
    }
  });

  it("refuses a shell line with actionable copy on a surface that does not evaluate shell lines", async () => {
    const sandbox = seatbeltRecordingSandbox();
    await expect(terminalExec().execute({ command: "echo a && echo b" }, contextFor(sandbox))).rejects.toThrow(
      /does not evaluate shell syntax[\s\S]*`args`/
    );
    expect(sandbox.spawned).toHaveLength(0);
  });

  it("leaves a structured call's argv untouched", async () => {
    const sandbox = seatbeltRecordingSandbox();
    await terminalExec({ terminalExecShellLines: "shell" }).execute(
      { command: "node", args: ["-e", "console.log(1) && 2"] },
      contextFor(sandbox)
    );
    expect(sandbox.spawned[0]!.args.slice(2)).toEqual(["node", "-e", "console.log(1) && 2"]);
  });
});

const createdRoots: string[] = [];
afterEach(async () => {
  while (createdRoots.length > 0) {
    await rm(createdRoots.pop()!, { recursive: true, force: true });
  }
});

const seatbeltHost = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);

function hasNpm(): boolean {
  try {
    execFileSync("npm", ["--version"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!seatbeltHost)("terminal_exec under real seatbelt confinement", () => {
  async function confinedWorkspace(): Promise<LocalSandbox> {
    const root = await mkdtemp(path.join(tmpdir(), "omega-terminal-exec-"));
    createdRoots.push(root);
    await writeFile(path.join(root, "a.txt"), "a\n", "utf8");
    await writeFile(path.join(root, "b.txt"), "b\n", "utf8");
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });
    expect(sandbox.describeConfinement().shell.writeConfinement).toBe("enforced");
    return sandbox;
  }

  it("runs a command line with arguments, `&&` and a pipe identically to the unconfined shell", async () => {
    const sandbox = await confinedWorkspace();
    const tool = terminalExec({ terminalExecShellLines: "shell" });
    const context = contextFor(sandbox);

    const withArgs = (await tool.execute({ command: "echo a b" }, context)) as JsonObject;
    expect(withArgs).toMatchObject({ exitCode: 0, stdout: "a b\n" });

    const chained = (await tool.execute({ command: "echo a && echo b" }, context)) as JsonObject;
    expect(chained).toMatchObject({ exitCode: 0, stdout: "a\nb\n" });

    const piped = (await tool.execute({ command: "ls | wc -l" }, context)) as JsonObject;
    expect(piped["exitCode"]).toBe(0);
    expect(String(piped["stdout"]).trim()).toBe("2");
  });

  it.skipIf(!hasNpm())("runs `npm test` in a package workspace", async () => {
    const sandbox = await confinedWorkspace();
    await sandbox.writeFile(
      "package.json",
      JSON.stringify({ name: "t", version: "1.0.0", scripts: { test: "node -e \"console.log('NPM-TEST-RAN')\"" } })
    );
    const output = (await terminalExec().execute({ command: "npm test", timeoutMs: 60_000 }, contextFor(sandbox))) as JsonObject;
    expect(output["stderr"]).not.toContain("execvp");
    expect(output["exitCode"]).toBe(0);
    expect(output["stdout"]).toContain("NPM-TEST-RAN");
  }, 90_000);
});
