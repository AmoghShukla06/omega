import { describe, expect, it } from "vitest";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { ProviderRegistry } from "./models.js";
import { createCorePersonalTools } from "./personal-tools.js";
import { OmegaRuntime } from "./runtime.js";
import { LocalSandbox } from "./sandbox.js";
import { detectScratchWriteRefusal } from "./scratch-write-refusal.js";
import { ToolRegistry } from "./tools.js";
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  Sandbox,
  ToolCall,
  ToolExecutionContext,
} from "./types.js";

describe("detectScratchWriteRefusal", () => {
  it("names a refused write to a shared temp directory, in the shapes bash, mkdir and mktemp print", () => {
    for (const stderr of [
      "bash: line 1: /tmp/vt.log: Permission denied",
      "mkdir: cannot create directory ‘/tmp/wip’: Permission denied",
      "mkdir: cannot create directory '/tmp/wip': Permission denied",
      "mktemp: failed to create directory via template '/var/tmp/wip.XXXX': Permission denied",
      "mktemp: mkstemp failed on /var/folders/x1/T/tmp.ab12: Operation not permitted",
      "bash: /private/tmp/out.json: Operation not permitted",
      "tee: /tmp/corebuild.log: Read-only file system",
    ]) {
      const notice = detectScratchWriteRefusal({
        exitCode: 1,
        stderr: `warning: something\n${stderr}\n`,
      });
      expect(notice, stderr).toMatchObject({ status: "scratch-write-refused", line: stderr });
      expect(notice?.message).toContain("$TMPDIR");
    }
  });

  it("says plainly that an exit code of 0 hid the failed step", () => {
    const notice = detectScratchWriteRefusal({
      exitCode: 0,
      stderr: "bash: /tmp/corebuild.log: Permission denied\n",
    });
    expect(notice?.message).toContain("exited 0 only because its last step succeeded");
    expect(
      detectScratchWriteRefusal({ exitCode: 1, stderr: "bash: /tmp/x: Permission denied" })
        ?.message,
    ).not.toContain("exited 0");
  });

  it("stays quiet for refusals that are not about shared temp directories", () => {
    for (const stderr of [
      "git@github.com: Permission denied (publickey).",
      "bash: ./run.sh: Permission denied",
      "cat: /etc/shadow: Permission denied",
      "bash: /tmpfoo/x: Permission denied",
      "rm: cannot remove 'src/a.ts': Permission denied",
      "wrote /tmp/out.log",
      // A refused read lost no output, so there is nothing to say about a write.
      "find: \u2018/tmp/systemd-private-1\u2019: Permission denied",
      "ls: cannot open directory '/tmp/other': Permission denied",
      "/usr/bin/cat: /tmp/other.log: Permission denied",
      "grep: /tmp/other: Permission denied",
      "cp: cannot open '/tmp/other.log' for reading: Permission denied",
      "bash: line 1: cd: /tmp/other: Permission denied",
      "",
    ]) {
      expect(detectScratchWriteRefusal({ exitCode: 1, stderr }), stderr).toBeUndefined();
    }
    expect(detectScratchWriteRefusal({ exitCode: 0 })).toBeUndefined();
  });
});

const sandboxReturning = (run: { exitCode: number; stdout: string; stderr: string }): Sandbox =>
  ({
    mode: "local",
    async run() {
      return { ...run, timedOut: false };
    },
  }) as unknown as Sandbox;

describe("scratch write refusal on tool results", () => {
  const refused = {
    exitCode: 0,
    stdout: "done\n",
    stderr: "bash: /tmp/corebuild.log: Permission denied\n",
  };

  it("shell and terminal_exec carry the notice and keep the real exit code and output", async () => {
    const shell = createBaselineBashTools().find((tool) => tool.name === "shell")!;
    const terminalExec = createCorePersonalTools({ permissionEnforcement: false }).find(
      (tool) => tool.name === "terminal_exec",
    )!;
    for (const [tool, input] of [
      [shell, { command: "pnpm build > /tmp/corebuild.log 2>&1; echo done" }],
      [terminalExec, { command: "pnpm", args: ["build"] }],
    ] as const) {
      const result = (await tool.execute(input, {
        sandbox: sandboxReturning(refused),
      } as unknown as ToolExecutionContext)) as Record<string, unknown>;
      expect(result.scratchWriteRefused, tool.name).toMatchObject({
        status: "scratch-write-refused",
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("done\n");
    }
    const quiet = (await shell.execute({ command: "true" }, {
      sandbox: sandboxReturning({ exitCode: 0, stdout: "", stderr: "" }),
    } as unknown as ToolExecutionContext)) as Record<string, unknown>;
    expect("scratchWriteRefused" in quiet).toBe(false);
  });

  const runsAsRoot = typeof process.getuid === "function" && process.getuid() === 0;
  it.skipIf(process.platform === "win32" || runsAsRoot)(
    "a real `> /tmp/... ; echo` line that exits 0 reaches the chat model with the notice",
    async () => {
      const root = await mkdtemp(path.join("/tmp", "omega-scratch-root-"));
      const locked = await mkdtemp(path.join("/tmp", "omega-scratch-locked-"));
      await chmod(locked, 0o555);
      try {
        const command = `echo built > ${locked}/build.log; echo done`;
        const provider = new ScriptedProvider([
          { id: "run-1", name: "shell", arguments: { command } },
        ]);
        const shell = createBaselineBashTools({ loginShell: false }).find(
          (tool) => tool.name === "shell",
        )!;
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(provider),
          tools: new ToolRegistry().register(shell),
          sandboxFactory: () => new LocalSandbox(root),
          approveTool: async () => ({ approved: true, reason: "test approves every call" }),
        });
        const output = await runtime.run(
          {
            id: "scratch-agent",
            name: "Scratch agent",
            instructions: "Run shell.",
            model: provider.id,
            tools: ["shell"],
            sandbox: { mode: "local", root },
          },
          { input: "Run shell.", sessionId: "scratch-session" },
          { rawStringToolResults: true },
        );
        expect(output.toolResults[0]?.content).toMatchObject({
          exitCode: 0,
          stdout: "done\n",
          scratchWriteRefused: { status: "scratch-write-refused" },
        });
        const toolMessage = String(
          (provider.requests.at(-1)?.messages ?? []).find((message) => message.role === "tool")
            ?.content,
        );
        expect(toolMessage).toContain("exitCode=0");
        expect(toolMessage).toContain("[scratch write refused]");
        expect(toolMessage).toContain("$TMPDIR");
      } finally {
        await chmod(locked, 0o755);
        await rm(locked, { recursive: true, force: true });
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

class ScriptedProvider implements ModelProvider {
  readonly id = "scratch-write-model";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(private readonly calls: readonly ToolCall[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const next = this.calls[this.requests.length - 1];
    return next !== undefined ? { content: "Working.", toolCalls: [next] } : { content: "Done." };
  }
}
