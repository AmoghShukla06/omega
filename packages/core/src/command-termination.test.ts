import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { LocalSandbox } from "./sandbox.js";
import type { AgentSpec, LearningItem, MemoryRecord, ToolExecutionContext } from "./types.js";

const roots: string[] = [];
const agent: AgentSpec = {
  id: "command-termination",
  name: "Command termination",
  instructions: "x",
  model: "test",
  sandbox: { mode: "local" },
};

function context(sandbox: LocalSandbox): ToolExecutionContext {
  return {
    runId: "run",
    traceId: "trace",
    agent,
    sessionId: "session",
    sandbox,
    remember: async (record) =>
      ({ id: "m", createdAt: "t", updatedAt: "t", ...record }) as MemoryRecord,
    learn: async (): Promise<LearningItem | undefined> => undefined,
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("command termination details", () => {
  it("preserves a signal-killed process through the sandbox and command tools", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-command-termination-"));
    roots.push(root);
    const sandbox = new LocalSandbox({ mode: "local", root });
    const args = ["-e", "process.kill(process.pid, 'SIGKILL')"];

    await expect(sandbox.run({ command: process.execPath, args })).resolves.toMatchObject({
      exitCode: 1,
      signal: "SIGKILL",
      timedOut: false,
    });

    const toolkit = createFullAccessAgentToolkit();
    const terminal = await toolkit.registry.execute(
      "terminal_exec",
      { command: process.execPath, args },
      context(sandbox),
    );
    expect(terminal.content).toMatchObject({ exitCode: 1, signal: "SIGKILL", timedOut: false });

    const shell = await toolkit.registry.execute(
      "shell",
      { command: "kill -KILL $$" },
      context(sandbox),
    );
    expect(shell.content).toMatchObject({ exitCode: 1, signal: "SIGKILL", timedOut: false });
  });
});
