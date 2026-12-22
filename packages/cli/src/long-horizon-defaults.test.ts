// Long tasks: the code-worker chat runtime defaults to 1,000 turns and every agent-run CLI command to 200, from one
// named constant that the usage text prints; --max-turns still sets either.
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CLI_RUN_MAX_TURNS } from "./cli-strict-flags.js";
import { DEFAULT_CODE_WORKER_MAX_TURNS, resolveCodeWorkerChatRuntimeLimits } from "./code-worker-chat-runtime.js";
import { codeWorkerCommand } from "./code-worker-command.js";
import { completeReference } from "./complete-reference.test-helper.js";

describe("CLI long-horizon turn defaults", () => {
  it("defaults the code-worker chat runtime to 1,000 turns", () => {
    expect(DEFAULT_CODE_WORKER_MAX_TURNS).toBe(1_000);
    expect(resolveCodeWorkerChatRuntimeLimits({ args: [], env: {} }).maxTurns).toBe(1_000);
    expect(resolveCodeWorkerChatRuntimeLimits({ args: ["--max-turns", "3"], env: {} }).maxTurns).toBe(3);
  });

  it("defaults agent-run commands to 200 turns through one constant", () => {
    // cli-main has no pure helper that resolves a command's runtime options, so this pins the constant every
    // agent-run command reads; the usage test below checks the value the help prints from it.
    expect(DEFAULT_CLI_RUN_MAX_TURNS).toBe(200);
  });

  it("prints the 1,000-turn default in the code-worker help", async () => {
    let help = "";
    expect(await codeWorkerCommand(["--help"], { stdout: { write: (chunk: string | Uint8Array) => ((help += String(chunk)), true) } })).toBe(0);
    expect(help).toMatch(/\n {2}--max-turns 1000 +Bound the model\/tool loop\./);
    expect(help).not.toContain("--max-turns 16 ");
  });

  it("prints the 200-turn default in the worker and eval usage", async () => {
    const stdout = completeReference();
    const usage = stdout.split("\n").filter(line => /^\s+omega (worker|eval --spec) /.test(line));
    expect(usage.length).toBe(3); // the queue worker, the swarm worker and eval
    for (const line of usage) {
      expect(line).toContain("[--max-turns 200]");
      expect(line).not.toContain("[--max-turns 8]");
    }
  }, 60_000);
});
