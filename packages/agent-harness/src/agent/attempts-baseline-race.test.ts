import fs, { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import type { AgentTaskInput } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { runAttempts, type AttemptContext, type AttemptFactory, type AttemptsEvent } from "./run-attempts.js";

// A writer that lands in the pristine snapshot after the last digest check (a background process a copy left): the planner's
// first read of the kept copy runs `planting`, once.
let planting: ((pristine: string) => void) | undefined;
const readdir = fs.readdirSync;
fs.readdirSync = function (this: unknown, ...args: Parameters<typeof readdir>) {
  const [path] = args;
  if (planting !== undefined && args.length === 1 && /attempt-0$/u.test(String(path)) && /planChanges/u.test(new Error().stack ?? "")) {
    const plant = planting;
    planting = undefined;
    plant(join(String(path), "..", "pristine"));
  }
  return readdir.apply(this, args);
} as typeof readdir;
syncBuiltinESMExports();
afterAll(() => { fs.readdirSync = readdir; syncBuiltinESMExports(); });

const dirs: string[] = [];
function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "attempts-race-"));
  dirs.push(dir);
  writeFileSync(join(dir, "draft"), "original");
  return dir;
}
afterEach(() => {
  planting = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const limits = { budgetUsd: 1, budgetMs: 6000, graderPaths: [],
  priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } } };
const result = (input: AgentTaskInput, status: "completed" | "canceled", output: string) => {
  const now = Date.now();
  return { taskId: input.taskId, status, output, turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: now, endedAtMs: now };
};
const drafts: AttemptFactory = (ctx: AttemptContext) => ({ async runTask(input) {
  writeFileSync(join(input.workdir!, "draft"), `candidate ${ctx.index}`);
  return result(input, "completed", `copy ${ctx.index}`);
} });

describe("runAttempts plans the apply step from the baseline it recorded, not the live snapshot", () => {
  it("a file planted in the snapshot after the last check removes nothing from the real workdir", async () => {
    const dir = workspace();
    const events: AttemptsEvent[] = [];
    const factory: AttemptFactory = (ctx) => ({ async runTask(input) {
      writeFileSync(join(input.workdir!, "draft"), `candidate ${ctx.index}`);
      // The caller keeps a file in the real workdir while the run goes.
      writeFileSync(join(dir, "user-notes"), "the caller's own notes");
      return result(input, "completed", `copy ${ctx.index}`);
    } });
    planting = (pristine) => { chmodSync(pristine, 0o755); writeFileSync(join(pristine, "user-notes"), "planted"); };
    const run = await runAttempts(factory, { taskId: "t", goal: "g", workdir: dir }, { ...limits, attempts: 2, onEvent: (e) => { events.push(e); } });
    expect({ selectedIndex: run.attempts.selectedIndex, draft: readFileSync(join(dir, "draft"), "utf8"), notes: existsSync(join(dir, "user-notes")) })
      .toEqual({ selectedIndex: 0, draft: "candidate 0", notes: true });
  });

  it("a snapshot rewritten after the last check to match the kept edit does not hide that edit from the apply step", async () => {
    const dir = workspace();
    planting = (pristine) => { chmodSync(pristine, 0o755); chmodSync(join(pristine, "draft"), 0o644); writeFileSync(join(pristine, "draft"), "candidate 0"); };
    const run = await runAttempts(drafts, { taskId: "t", goal: "g", workdir: dir }, { ...limits, attempts: 2 });
    expect({ selectedIndex: run.attempts.selectedIndex, draft: readFileSync(join(dir, "draft"), "utf8") })
      .toEqual({ selectedIndex: 0, draft: "candidate 0" });
  });
});

describe("runAttempts receipt after a promotion is revoked by a changed snapshot", () => {
  it("reports no tie-lost copy and no workdir_touched when only the snapshot changed", async () => {
    const dir = workspace();
    const events: AttemptsEvent[] = [];
    const factory: AttemptFactory = (ctx) => ({ async runTask(input) {
      writeFileSync(join(input.workdir!, "draft"), `candidate ${ctx.index}`);
      if (ctx.index === 2) {
        ctx.signal.addEventListener("abort", () => {
          const pristine = join(input.workdir!, "..", "pristine");
          chmodSync(pristine, 0o755); chmodSync(join(pristine, "draft"), 0o644); writeFileSync(join(pristine, "draft"), "tampered");
        });
        await new Promise((done) => ctx.signal.addEventListener("abort", done));
      }
      return result(input, ctx.signal.aborted ? "canceled" : "completed", `copy ${ctx.index}`);
    } });
    const run = await runAttempts(factory, { taskId: "t", goal: "g", workdir: dir }, { ...limits, attempts: 3, swarm: true,
      critic: async () => ({ pass: true, failures: [] }), onEvent: (e) => { events.push(e); } });
    const swarm = run.attempts.swarm!;
    expect({ selectedIndex: run.attempts.selectedIndex, pristineChanged: run.attempts.pristineChanged, promotedIndex: swarm.promotedIndex,
      statuses: swarm.perAttempt.map((a) => a.status), kinds: events.map((e) => e.kind), draft: readFileSync(join(dir, "draft"), "utf8") })
      .toEqual({ selectedIndex: -1, pristineChanged: true, promotedIndex: -1, statuses: ["failed", "failed", "stopped"],
        kinds: ["attempts.pristine_changed"], draft: "original" });
  });
});

describe("runAttempts selection after the run's abort", () => {
  it("starts no own check after task.signal aborted", async () => {
    const dir = workspace();
    const log = join(dir, "..", `${dir.split("/").pop()!}-runs`);
    dirs.push(log);
    writeFileSync(join(dir, "check.sh"), `echo check >> ${log}\n`);
    const controller = new AbortController();
    const factory: AttemptFactory = (ctx) => {
      if (ctx.index === 0) {
        const commands = ["printf good > draft", "bash check.sh"];
        const script: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
          hardBudget: { estimateInputTokens: () => 100 }, async generate() {
            const command = commands.shift();
            const usage = { inputTokens: 100, outputTokens: 0, totalTokens: 100 };
            if (command === undefined) setTimeout(() => { appendFileSync(log, "HOST ABORT\n"); controller.abort(new Error("host stop")); }, 50);
            return command === undefined ? { content: "done", usage } : { content: "", usage,
              toolCalls: [{ id: `call-${commands.length}`, name: "shell", arguments: { command } }] };
          } } as ModelProvider;
        return createHarnessAgent({ profile: leanProfile(), provider: ctx.wrapProvider(script), traceSinks: ctx.traceSinks, sandboxKind: "local" });
      }
      return { async runTask(input) {
        await new Promise<void>((done) => { if (input.signal?.aborted) done(); input.signal?.addEventListener("abort", () => done()); });
        return result(input, "canceled", "");
      } };
    };
    await runAttempts(factory, { taskId: "t", goal: "g", workdir: dir, signal: controller.signal }, { ...limits, attempts: 2, budgetMs: 8000 });
    expect(readFileSync(log, "utf8").split("\n").filter(Boolean)).toEqual(["check", "HOST ABORT"]);
  }, 30_000);
});
