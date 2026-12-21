import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import type { AgentTaskInput } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { runAttempts, type AttemptContext, type AttemptFactory } from "./run-attempts.js";

const dirs: string[] = [];
function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
function workspace(): string {
  const dir = scratchDir("abort-labels-");
  writeFileSync(join(dir, "draft"), "original");
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const task = (workdir: string) => ({ taskId: "draft", goal: "Revise the draft", workdir });
const limits = { budgetUsd: 1, graderPaths: [],
  priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } } };

/** Each copy runs its listed shell commands through the real harness, one per model turn, then ends. */
function scriptedChecks(byIndex: Record<number, string[]>): AttemptFactory {
  return (ctx) => {
    const commands = [...(byIndex[ctx.index] ?? [])];
    const script: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 100 }, async generate() {
        const command = commands.shift();
        const usage = { inputTokens: 100, outputTokens: 0, totalTokens: 100 };
        return command === undefined ? { content: "done", usage } : { content: "", usage,
          toolCalls: [{ id: `call-${commands.length}`, name: "shell", arguments: { command } }] };
      } };
    return createHarnessAgent({ profile: leanProfile(), provider: ctx.wrapProvider(script), traceSinks: ctx.traceSinks, sandboxKind: "local" });
  };
}

function agents(step: (ctx: AttemptContext, input: AgentTaskInput) => void | Promise<void>): AttemptFactory {
  return (ctx) => ({ async runTask(input) {
    const startedAtMs = Date.now();
    await step(ctx, input);
    return { taskId: input.taskId, status: ctx.signal.aborted ? "canceled" : "completed", output: `copy ${ctx.index}`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}

describe("runAttempts swarm abort and labels", () => {
  it("does not run a copy's own checks again in the selection pass after the run's abort cut them", async () => {
    const dir = workspace();
    // The run log lives outside the work tree, so the selector's copy and the applied result cannot hide a run.
    const log = join(scratchDir("abort-labels-log-"), "runs");
    writeFileSync(join(dir, "check_a.sh"), `echo a >> ${log}\n`);
    writeFileSync(join(dir, "test_b.sh"), `echo b >> ${log}\nsleep 0.5\n`);
    const runs = (): string[] => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    const controller = new AbortController();
    // The agent runs a and b in its task; the copy's own checks then run a and b, and the host aborts while b runs.
    const watcher = setInterval(() => { if (runs().length >= 4) controller.abort(new Error("host stop")); }, 5);
    try {
      const result = await runAttempts(scriptedChecks({ 0: ["printf good > draft", "bash check_a.sh", "bash test_b.sh"] }),
        { ...task(dir), signal: controller.signal }, { ...limits, attempts: 1, budgetMs: 8000, swarm: { critic: "own-check" } });
      expect(controller.signal.aborted).toBe(true);
      expect(result.attempts.swarm).toMatchObject({ promotedIndex: -1, criticChecksRun: 1 });
    } finally {
      clearInterval(watcher);
    }
    // Let a stray re-run reach the log before reading it.
    await new Promise((done) => setTimeout(done, 100));
    expect(runs()).toEqual(["a", "b", "a", "b"]);
  }, 30_000);

  it("labels a copy whose approved edit changed before the decision changed-after-critic, not passed-critic", async () => {
    const dir = workspace();
    const copies: string[] = [];
    const factory = agents(({ index }, input) => {
      copies[index] = input.workdir!;
      writeFileSync(join(input.workdir!, "draft"), `candidate ${index}`);
    });
    // The critic approves copy 0, whose own background writer then rewrites the draft before the decision; copy 1 is declined.
    const critic = async (_goal: string, changes: readonly { path: string; after?: string | null }[]) => {
      if (changes.some((change) => change.after === "candidate 0")) {
        writeFileSync(join(copies[0]!, "draft"), "rewritten after review");
        return { pass: true, failures: [] };
      }
      return { pass: false, failures: ["incomplete"] };
    };
    const result = await runAttempts(factory, task(dir), { ...limits, attempts: 2, budgetMs: 4000, swarm: true, critic });
    expect(result.attempts.swarm).toMatchObject({ promotedIndex: -1, criticChecksRun: 2 });
    expect(result.attempts.swarm?.perAttempt.map((a) => a.status)).toEqual(["changed-after-critic", "failed"]);
  });
});
