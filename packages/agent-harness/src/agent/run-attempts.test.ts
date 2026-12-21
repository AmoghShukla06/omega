// K parallel attempts on private copies, kept by the attempt's own check. REAL harness loop, real shell, real temp dirs; only
// the model is scripted. No network.

import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineTool, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import type { AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, resolveProfile } from "./profiles.js";
import {
  AttemptsUsageError, GRADER_PATHS, resolveAttemptsBudget, runAttempts, type AttemptContext, type AttemptFactory
} from "./run-attempts.js";
import * as ra from "./run-attempts.js";

// A pass-through spy on the process spawner: the selector's re-run of a check is the one `bash -c` child with detached, ignored stdio.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn((...args: Parameters<typeof actual.spawn>) => actual.spawn(...args)) };
});

const dirs: string[] = [];
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One dollar per million input tokens, and next to nothing for output: a reply's tokens are its dollars. */
const PRICES = { scripted: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } };
const shell = (id: string, command: string): ModelResponse => ({ content: "", toolCalls: [{ id, name: "shell", arguments: { command } }] });

interface Script {
  readonly steps: readonly ModelResponse[];
  /** After the steps: answer "done", or keep calling `echo` until stopped. */
  readonly then?: "done" | "loop";
  readonly delayMs?: number;
  readonly costUsd?: number;
  /** The provider's hard input-token estimate for each call (default 100). */
  readonly estimateTokens?: number;
}

/** Plays a script; each reply reports input tokens that price at `costUsd` (default $0.001) under {@link PRICES}. */
function scripted(script: Script, log: { starts: number[] }): ModelProvider {
  let call = 0;
  return {
    id: "scripted",
    supports: ["text"],
    billing: "paid",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => script.estimateTokens ?? 100 },
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      log.starts.push(Date.now());
      // A looping script ends by itself after 60 calls, so a run nothing stops still finishes.
      const step = script.steps[call] ?? (script.then === "loop" && call < 60 ? shell(`loop-${call}`, "echo again") : { content: "done" });
      call += 1;
      if (script.delayMs !== undefined) await new Promise((done) => setTimeout(done, script.delayMs));
      const tokens = Math.round((script.costUsd ?? 0.001) * 1_000_000);
      return { ...step, usage: { inputTokens: tokens, outputTokens: 0, totalTokens: tokens } };
    }
  };
}

function factoryOf(scripts: readonly Script[], seen: AttemptContext[] = [], logs: { starts: number[] }[] = []): AttemptFactory {
  return (context) => {
    seen.push(context);
    const log = { starts: [] as number[] };
    logs[context.index] = log;
    const script = scripts[context.index] ?? scripts[scripts.length - 1]!;
    return createHarnessAgent({ profile: leanProfile(), provider: context.wrapProvider(scripted(script, log)), traceSinks: context.traceSinks, sandboxKind: "local" });
  };
}

function workdirWith(files: Record<string, string> = { "seed.txt": "seed\n" }): string {
  const dir = temp("attempts-real");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const PASSING = [shell("w", "printf 'exit 0\\n' > test_ok.sh"), shell("r", "bash test_ok.sh")];
const IDLE = [shell("e", "echo hi")];

describe("resolveAttemptsBudget (usage errors)", () => {
  it("one attempt without a budget is the ordinary run: no budget", () => {
    expect(resolveAttemptsBudget({ attempts: 1 })).toEqual({});
  });

  it("refuses several attempts without a USD budget, and without any run deadline or seconds budget", () => {
    expect(() => resolveAttemptsBudget({ attempts: 2, budgetSec: 60 })).toThrow(AttemptsUsageError);
    expect(() => resolveAttemptsBudget({ attempts: 2, budgetUsd: 1 })).toThrow(/budget in seconds/);
    expect(() => resolveAttemptsBudget({ attempts: 0, budgetUsd: 1 })).toThrow(AttemptsUsageError);
    expect(() => resolveAttemptsBudget({ attempts: 9, budgetUsd: 1, budgetSec: 5 })).toThrow(AttemptsUsageError);
  });

  it("refuses a seconds budget above the run deadline", () => {
    expect(() => resolveAttemptsBudget({ attempts: 2, budgetUsd: 1, budgetSec: 601, runDeadlineMs: 600_000 })).toThrow(/run deadline/);
    expect(resolveAttemptsBudget({ attempts: 2, budgetUsd: 1, budgetSec: 600, runDeadlineMs: 600_000 })).toEqual({ budgetUsd: 1, budgetMs: 600_000 });
  });

  it("defaults the wall clock to the run deadline", () => {
    expect(resolveAttemptsBudget({ attempts: 3, budgetUsd: 2, runDeadlineMs: 540_000 })).toEqual({ budgetUsd: 2, budgetMs: 540_000 });
  });
});

describe("runAttempts", () => {
  it("keeps the attempt whose own check passes, and makes the real workdir equal its copy", async () => {
    const workdir = workdirWith();
    const { result, attempts } = await runAttempts(factoryOf([{ steps: IDLE }, { steps: PASSING }, { steps: IDLE }]),
      { taskId: "t", goal: "do it", workdir }, { attempts: 3, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [join(temp("no-grader"), "tests")] });
    expect(attempts.selectedIndex).toBe(1);
    expect(attempts.attemptsPassedOwnCheck).toBe(1);
    expect(attempts.attemptsRun).toBe(3);
    expect(attempts.selectorRanTests).toBe(true);
    expect(result.status).toBe("completed");
    expect(readdirSync(workdir).sort()).toEqual(["seed.txt", "test_ok.sh"]);
    expect(readFileSync(join(workdir, "test_ok.sh"), "utf8")).toBe("exit 0\n");
  });

  it("returns a failure with aggregate spend when the pristine snapshot fails validation", async () => {
    const workdir = workdirWith();
    const statuses: AgentTaskResult["status"][] = [];
    const events: ra.AttemptsEvent[] = [];
    const workers = factoryOf([{ steps: IDLE }]);
    const { result, attempts } = await runAttempts((ctx) => {
      const worker = workers(ctx);
      return { async runTask(input) {
        const outcome = await worker.runTask(input);
        statuses[ctx.index] = outcome.status;
        if (ctx.index === 0) chmodSync(join(input.workdir!, "..", "pristine", "seed.txt"), 0o555);
        writeFileSync(join(input.workdir!, "seed.txt"), `candidate ${ctx.index}`);
        return outcome;
      } };
    }, { taskId: "t", goal: "do it", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000,
      priceTable: PRICES, graderPaths: [], onEvent: (event) => events.push(event) });
    expect(statuses).toEqual(["completed", "completed"]);
    expect(attempts).toMatchObject({ selectedIndex: -1, pristineChanged: true, budgetStops: 0 });
    expect(events).toContainEqual({ kind: "attempts.pristine_changed", count: 1 });
    expect(readFileSync(join(workdir, "seed.txt"), "utf8")).toBe("seed\n");
    const spent = attempts.perAttempt.reduce((sum, item) => sum + (item.costUsd ?? 0), 0);
    expect(spent).toBeGreaterThan(0);
    expect(result.usage?.costUsd).toBeCloseTo(spent);
    expect(result).toMatchObject({ status: "failed", failureCode: "attempts_integrity_refused" });
  });

  it("applies what the kept attempt added, changed and deleted, and leaves untouched files of the real workdir alone", async () => {
    const workdir = workdirWith({ "seed.txt": "seed\n", "gone.txt": "bye\n", "keep.txt": "same\n" });
    mkdirSync(join(workdir, "sub"));
    writeFileSync(join(workdir, "sub", "inner.txt"), "inner\n");
    const edits = [shell("e", "printf changed > seed.txt && rm gone.txt && printf new > sub/added.txt && printf 'exit 0\\n' > test_ok.sh && chmod +x test_ok.sh"), shell("r", "./test_ok.sh")];
    // A file the caller keeps in the workdir while the run goes (the attempts' copies were made before it existed).
    const late = join(workdir, "written-during-run.json");
    const factory = factoryOf([{ steps: edits }, { steps: IDLE }]);
    const { attempts } = await runAttempts((context) => { writeFileSync(late, "{}"); return factory(context); }, { taskId: "t", goal: "g", workdir },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.selectedIndex).toBe(0);
    expect(readFileSync(join(workdir, "seed.txt"), "utf8")).toBe("changed");
    expect(existsSync(join(workdir, "gone.txt"))).toBe(false);
    expect(readFileSync(join(workdir, "sub", "added.txt"), "utf8")).toBe("new");
    expect(readFileSync(join(workdir, "sub", "inner.txt"), "utf8")).toBe("inner\n");
    expect(readFileSync(join(workdir, "keep.txt"), "utf8")).toBe("same\n");
    expect(statSync(join(workdir, "test_ok.sh")).mode & 0o111).not.toBe(0);
    expect(existsSync(late)).toBe(true);
  });

  it("starts the attempts together on copies outside the workdir and leaves no copy behind", async () => {
    const workdir = workdirWith();
    const root = temp("attempts-root");
    const seen: AttemptContext[] = [];
    const logs: { starts: number[] }[] = [];
    await runAttempts(factoryOf([{ steps: IDLE }], seen, logs), { taskId: "t", goal: "g", workdir },
      { attempts: 3, budgetUsd: 5, budgetMs: 60_000, tempRoot: root, priceTable: PRICES, graderPaths: [] });
    expect(seen.map((context) => context.index)).toEqual([0, 1, 2]);
    const firsts = logs.map((log) => log.starts[0]!);
    expect(Math.max(...firsts) - Math.min(...firsts)).toBeLessThan(2_000);
    expect(readdirSync(root)).toEqual([]);
  });

  it("stops every attempt once the dollar budget is crossed: no call starts after it, the best so far is kept", async () => {
    const workdir = workdirWith();
    const logs: { starts: number[] }[] = [];
    const looping = (first: ModelResponse, delayMs: number): Script => ({ steps: [first], then: "loop", costUsd: 0.3, delayMs });
    const { result, attempts } = await runAttempts(
      factoryOf([looping(shell("a", "printf partial > partial.txt"), 1), looping(shell("b", "echo b"), 10), looping(shell("c", "echo c"), 10)], [], logs),
      { taskId: "t", goal: "g", workdir }, { attempts: 3, budgetUsd: 1, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    // Replies cost 0.3 each: the fourth settled reply crosses 1.0, so at most four replies settled and the calls still in flight are cut.
    const calls = logs.reduce((sum, log) => sum + log.starts.length, 0);
    expect(calls).toBeLessThanOrEqual(6);
    expect(attempts.budgetStops).toBe(3);
    expect(attempts.perAttempt).toHaveLength(3);
    const total = attempts.perAttempt.reduce((sum, item) => sum + (item.costUsd ?? 0), 0);
    expect(total).toBeGreaterThanOrEqual(1);
    expect(total).toBeLessThan(1 + 0.3 * 3);
    expect(attempts.selectedIndex).toBe(0);
    expect(existsSync(join(workdir, "partial.txt"))).toBe(true);
    expect(result.usage?.costUsd).toBeCloseTo(total, 6);
  }, 30_000);

  it("stops running attempts at the wall-clock limit and keeps the best finished one", async () => {
    const workdir = workdirWith();
    const seen: AttemptContext[] = [];
    const started = Date.now();
    const { attempts } = await runAttempts(
      factoryOf([{ steps: PASSING, costUsd: 0.01 }, { steps: [], then: "loop", delayMs: 100, costUsd: 0.01 }], seen),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 4_000, selectionReserveMs: 1_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.selectedIndex).toBe(0);
    expect(attempts.budgetStops).toBe(1);
    expect(seen[1]!.signal.aborted).toBe(true);
    expect(seen[0]!.signal.aborted).toBe(false);
    expect(Date.now() - started).toBeLessThan(4_000 + 500);
  }, 30_000);

  it("selects an unfinished attempt only when nothing else exists", async () => {
    const workdir = workdirWith();
    const { attempts } = await runAttempts(
      factoryOf([{ steps: [shell("p", "printf x > partial.txt")], then: "loop", delayMs: 100 }, { steps: [], then: "loop", delayMs: 100 }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 4_000, selectionReserveMs: 1_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.budgetStops).toBe(2);
    expect(attempts.selectedIndex).toBe(0);
    expect(existsSync(join(workdir, "partial.txt"))).toBe(true);
  }, 30_000);

  it("never runs, opens or names a hidden test outside the copies, and counts a refused command as a failed check", async () => {
    const workdir = workdirWith();
    const hidden = temp("hidden");
    mkdirSync(join(hidden, "tests"));
    writeFileSync(join(hidden, "tests", "test_hidden.sh"), `echo ran >> ${join(hidden, "marker")}\n`);
    const { attempts } = await runAttempts(
      factoryOf([{ steps: [shell("h", `bash ${join(hidden, "tests", "test_hidden.sh")}`)] }, { steps: IDLE }]),
      { taskId: "t", goal: `the checks are in ${join(hidden, "tests")}`, workdir },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [join(temp("no-grader"), "tests")] });
    // The script ran once, in the attempt itself (its scripted model ran it); the selector never ran it again.
    expect(readFileSync(join(hidden, "marker"), "utf8")).toBe("ran\n");
    expect(attempts.attemptsPassedOwnCheck).toBe(0);
  });

  it("refuses commands that could reach outside the copy by dots, escapes, quotes, globs, expansion, links or system-path tricks", async () => {
    const workdir = workdirWith();
    const outside = temp("outside");
    const marker = join(outside, "marker");
    writeFileSync(join(outside, "probe.sh"), `echo ran >> ${marker}\n`);
    symlinkSync(outside, join(workdir, "link"));
    const tricky = [
      `bash ../${outside.split("/").pop()}/probe.sh`,
      `bash /usr/bin/../..${outside}/probe.sh`,
      `bash .\\./${outside.split("/").pop()}/probe.sh`,
      `bash ${outside}/pr*.sh`,
      `bash $HOME/../..${outside}/probe.sh`,
      `bash link/probe.sh`,
      `cd ${outside} && bash probe.sh`,
      `bash "${outside}/probe.sh"`,
      `bash ${outside}/probe.sh`,
    ];
    for (const command of tricky) {
      rmSync(marker, { force: true });
      const traced = await runAttempts(factoryOf([{ steps: [shell("c", command)] }]), { taskId: "t", goal: "g", workdir },
        { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [], checkTimeoutMs: 5_000 });
      expect(traced.attempts.attemptsPassedOwnCheck, command).toBe(0);
      // Each of the two attempts ran its own command at most once (some are refused by the sandbox itself); a re-run by the
      // selector would be a third and fourth run.
      const runs = existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0;
      expect(runs, command).toBeLessThanOrEqual(2);
    }
  }, 120_000);

  it("prefers a finished attempt to a passing one the limit stopped, and keeps the stopped one only when none finished", async () => {
    const workdir = workdirWith();
    const { attempts } = await runAttempts(
      factoryOf([{ steps: [...PASSING], then: "loop", delayMs: 100 }, { steps: [shell("b", "echo b")] }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 4_000, selectionReserveMs: 1_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.budgetStops).toBe(1);
    expect(attempts.selectedIndex).toBe(1);
    expect(existsSync(join(workdir, "test_ok.sh"))).toBe(false);
    const alone = workdirWith();
    const stoppedOnly = await runAttempts(
      factoryOf([{ steps: [...PASSING], then: "loop", delayMs: 100 }, { steps: [], then: "loop", delayMs: 100 }]),
      { taskId: "t", goal: "g", workdir: alone }, { attempts: 2, budgetUsd: 5, budgetMs: 4_000, selectionReserveMs: 1_000, priceTable: PRICES, graderPaths: [] });
    expect(stoppedOnly.attempts.budgetStops).toBe(2);
    expect(stoppedOnly.attempts.selectedIndex).toBe(0);
    expect(existsSync(join(alone, "test_ok.sh"))).toBe(true);
  }, 30_000);

  it("stops an attempt whose streaming call is stalled when its signal fires, without waiting for the call", async () => {
    const workdir = workdirWith();
    const started = Date.now();
    const factory: AttemptFactory = (context) => createHarnessAgent({ profile: leanProfile(), traceSinks: context.traceSinks,
      provider: context.wrapProvider({ id: "scripted", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 100 },
        async generate() { return { content: "done" }; },
        async *stream() { await new Promise((done) => setTimeout(done, 20_000)); yield { kind: "model.stream.completed", response: { content: "late" } } as never; } }),
      sandboxKind: "local" });
    const { attempts } = await runAttempts(factory, { taskId: "t", goal: "g", workdir },
      { attempts: 2, budgetUsd: 5, budgetMs: 2_000, selectionReserveMs: 500, priceTable: PRICES, graderPaths: [] });
    expect(attempts.budgetStops).toBe(2);
    expect(Date.now() - started).toBeLessThan(2_000 + 1_500);
  }, 30_000);

  it("finds the grader location present: refuses commands into it, flags it, warns once with a count, never reads it", async () => {
    const workdir = workdirWith();
    const grader = temp("grader");
    writeFileSync(join(grader, "test_secret.sh"), `echo ran >> ${join(grader, "accessed")}\n`);
    const events: unknown[] = [];
    const { attempts } = await runAttempts(
      factoryOf([{ steps: [shell("g", `bash ${join(grader, "test_secret.sh")}`)] }, { steps: IDLE }]),
      { taskId: "t", goal: "g", workdir },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [grader], onEvent: (event) => events.push(event) });
    expect(attempts.selectorHiddenTestsAbsent).toBe(false);
    expect(events).toEqual([{ kind: "attempts.grader_path_present", count: 1 }]);
    expect(readFileSync(join(grader, "accessed"), "utf8")).toBe("ran\n"); // the attempt's own run only: the selector never ran it
    expect(attempts.attemptsPassedOwnCheck).toBe(0);
  });

  it("reports the grader location absent when nothing is planted, and names the real defaults", async () => {
    expect(GRADER_PATHS).toContain("/tests");
    const { attempts } = await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [join(temp("none"), "tests")] });
    expect(attempts.selectorHiddenTestsAbsent).toBe(true);
  });

  it("writes exactly the documented keys, with numbers and booleans only", async () => {
    const { attempts } = await runAttempts(factoryOf([{ steps: PASSING, costUsd: 0.02 }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(Object.keys(attempts).sort()).toEqual(["attemptsPassedOwnCheck", "attemptsRun", "budgetStops", "perAttempt", "selectedIndex",
      "selectorHiddenTestsAbsent", "selectorRanTests"]);
    for (const item of attempts.perAttempt) {
      expect(Object.keys(item).sort()).toEqual(["costUsd", "ms"]);
      expect(typeof item.ms).toBe("number");
      expect(item.costUsd === null || typeof item.costUsd === "number").toBe(true);
    }
    const strings: string[] = [];
    JSON.stringify(attempts, (_key, value) => { if (typeof value === "string") strings.push(value); return value; });
    expect(strings).toEqual([]);
  });

  it("gives every attempt the run deadline of the time left inside the wall-clock limit", async () => {
    const tasks: { deadline?: { inMs: number } }[] = [];
    const factory: AttemptFactory = () => ({
      async runTask(task) { tasks.push(task); return { taskId: task.taskId, status: "completed", output: "", turns: 0, toolCalls: 0, toolsUsed: [], toolFailures: 0, startedAtMs: 0, endedAtMs: 0 } as never; }
    });
    const budget = resolveAttemptsBudget({ attempts: 3, budgetUsd: 5, runDeadlineMs: 540_000 });
    await runAttempts(factory, { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, budgetUsd: budget.budgetUsd!, budgetMs: budget.budgetMs, priceTable: PRICES, graderPaths: [] });
    expect(tasks).toHaveLength(3);
    for (const task of tasks) {
      expect(task.deadline!.inMs).toBeLessThanOrEqual(540_000);
      expect(task.deadline!.inMs).toBeGreaterThan(540_000 - 300_000 - 1_000);
    }
  });

  it("several attempts on a workdir named through a link copy the real directory: only the kept attempt reaches it", async () => {
    const real = workdirWith();
    const link = join(temp("attempts-link"), "project");
    symlinkSync(real, link);
    const stray = [shell("s", "printf stray > stray.txt")];
    const { attempts } = await runAttempts(factoryOf([{ steps: IDLE }, { steps: PASSING }, { steps: stray }]),
      { taskId: "t", goal: "g", workdir: link }, { attempts: 3, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.selectedIndex).toBe(1);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(real).sort()).toEqual(["seed.txt", "test_ok.sh"]);
    expect(existsSync(join(real, "stray.txt"))).toBe(false);
  });

  it("one budgeted attempt on a workdir named through a link runs in place through the link", async () => {
    const real = workdirWith();
    const link = join(temp("attempts-link"), "project");
    symlinkSync(real, link);
    const root = temp("attempts-root");
    const { attempts } = await runAttempts(factoryOf([{ steps: [shell("a", "printf x > made.txt")], costUsd: 0.001 }]),
      { taskId: "t", goal: "g", workdir: link }, { attempts: 1, budgetUsd: 0.5, priceTable: PRICES, tempRoot: root });
    expect(attempts).toMatchObject({ attemptsRun: 1, selectedIndex: 0 });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(real, "made.txt"), "utf8")).toBe("x");
    expect(readdirSync(root)).toEqual([]);
  }, 30_000);

  it("one budgeted attempt runs in the real workdir, aborted at the dollar total, with no copy and no selector", async () => {
    const workdir = workdirWith();
    const root = temp("attempts-root");
    const { attempts } = await runAttempts(factoryOf([{ steps: [shell("a", "printf x > made.txt")], then: "loop", costUsd: 0.4, delayMs: 5 }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 1, budgetUsd: 0.5, priceTable: PRICES, tempRoot: root });
    expect(existsSync(join(workdir, "made.txt"))).toBe(true);
    expect(readdirSync(root)).toEqual([]);
    expect(attempts).toMatchObject({ attemptsRun: 1, selectedIndex: 0, attemptsPassedOwnCheck: 0, selectorRanTests: false, selectorHiddenTestsAbsent: true, budgetStops: 1 });
    expect(attempts.perAttempt).toHaveLength(1);
  }, 30_000);

  it("three attempts never run past the single-attempt limit: all start at once, all stop before the limit minus the reserve", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const begin = Date.now();
    const starts: number[] = [];
    const stops: number[] = [];
    const factory: AttemptFactory = (context) => ({
      runTask(task) {
        starts.push(Date.now());
        return new Promise((done) => context.signal.addEventListener("abort", () => {
          stops.push(Date.now());
          done({ taskId: task.taskId, status: "canceled", output: "", turns: 0, toolCalls: 0, toolsUsed: [], toolFailures: 0, startedAtMs: 0, endedAtMs: 0 } as never);
        }));
      }
    });
    const pending = runAttempts(factory, { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 3, budgetUsd: 5, budgetMs: 10_000, selectionReserveMs: 2_000, priceTable: PRICES, graderPaths: [] });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await Promise.race([pending, Promise.resolve("still running")]), "the run is over by the limit").not.toBe("still running");
    const { attempts } = await pending;
    expect(starts).toHaveLength(3);
    expect(new Set(starts).size).toBe(1);
    expect(stops.every((at) => at - begin <= 8_000)).toBe(true);
    expect(Date.now() - begin).toBeLessThanOrEqual(10_000);
    expect(attempts.budgetStops).toBe(3);
  });
});

/** An attempt that never ends by itself: it ignores its signal and keeps writing in its copy until the test clears `running`. */
const forever = { running: false };
afterEach(() => { forever.running = false; });

/** Runs the scripted harness agent of `script` first (so its own check is traced), then keeps appending to late.txt, ignoring its signal. */
function neverEnding(script: Script, context: AttemptContext, endsAt = Infinity): ReturnType<AttemptFactory> {
  const inner = createHarnessAgent({ profile: leanProfile(), provider: context.wrapProvider(scripted(script, { starts: [] })), traceSinks: context.traceSinks, sandboxKind: "local" });
  return {
    async runTask(task) {
      const result = await inner.runTask(task);
      while (forever.running && Date.now() < endsAt) {
        try { appendFileSync(join(task.workdir!, "late.txt"), "x"); } catch { break; }
        await new Promise((done) => setTimeout(done, 10));
      }
      return result;
    }
  };
}

function gitRepo(files: Record<string, string> = { "seed.txt": "seed\n" }): string {
  const dir = workdirWith(files);
  const git = (...args: string[]): void => { execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "init.defaultBranch=main", ...args], { cwd: dir, stdio: "ignore" }); };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "seed");
  return dir;
}

describe("runAttempts: an attempt still running at the hard stop, unpriced cost, executed checks, the apply reserve", () => {
  it("never keeps an attempt still running at the hard stop, even when its own check passes", async () => {
    forever.running = true;
    try {
      const workdir = workdirWith();
      const factory = factoryOf([{ steps: PASSING }, { steps: PASSING }, { steps: IDLE }]);
      const started = Date.now();
      const { attempts } = await runAttempts((context) => context.index === 0 ? neverEnding({ steps: PASSING }, context) : factory(context),
        { taskId: "t", goal: "g", workdir }, { attempts: 3, budgetUsd: 5, budgetMs: 3_000, selectionReserveMs: 1_000, priceTable: PRICES, graderPaths: [] });
      const elapsed = Date.now() - started;
      expect(attempts.selectedIndex).toBe(1);
      expect(readdirSync(workdir).sort()).toEqual(["seed.txt", "test_ok.sh"]);
      expect(existsSync(join(workdir, "late.txt"))).toBe(false);
      expect(elapsed).toBeLessThan(3_000);
    } finally {
      forever.running = false;
    }
  }, 20_000);

  it("falls back among finished attempts when the only passing one is still running", async () => {
    forever.running = true;
    try {
      const workdir = workdirWith();
      const failing = [shell("w", "printf 'exit 1\\n' > test_bad.sh"), shell("r", "bash test_bad.sh")];
      const factory = factoryOf([{ steps: PASSING }, { steps: failing }, { steps: IDLE }]);
      const { attempts } = await runAttempts((context) => context.index === 0 ? neverEnding({ steps: PASSING }, context) : factory(context),
        { taskId: "t", goal: "g", workdir }, { attempts: 3, budgetUsd: 5, budgetMs: 3_000, selectionReserveMs: 1_000, priceTable: PRICES, graderPaths: [] });
      expect(attempts.selectedIndex).toBe(1);
      expect(existsSync(join(workdir, "test_bad.sh"))).toBe(true);
      expect(existsSync(join(workdir, "late.txt"))).toBe(false);
      expect(existsSync(join(workdir, "test_ok.sh"))).toBe(false);
    } finally {
      forever.running = false;
    }
  }, 20_000);

  it("keeps the ledger spend of a priced attempt whose next call the pre-call estimate refused", async () => {
    const workdir = workdirWith();
    // Each reply costs $0.40 and each call is estimated at $0.20 of input: the second call (0.40 + 0.20 > 0.50) is refused before it is sent.
    const { result, attempts } = await runAttempts(factoryOf([{ steps: [shell("a", "echo a")], then: "loop", costUsd: 0.4, estimateTokens: 200_000 }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 1, budgetUsd: 0.5, priceTable: PRICES });
    expect(attempts.budgetStops).toBe(1);
    expect(attempts.perAttempt).toHaveLength(1);
    expect(attempts.perAttempt[0]!.costUsd).not.toBeNull();
    expect(attempts.perAttempt[0]!.costUsd).toBeCloseTo(0.4, 6);
    expect(result.usage?.costUsd).toBeCloseTo(0.4, 6);
  }, 20_000);

  it("counts only commands that execute a test or a check: naming a test file, git add, git diff and ls do not", async () => {
    const writes = [shell("w", "mkdir -p tests && printf 'print(1)\\n' > test_a.py && printf 'x\\n' > test_x.py && printf 'print(1)\\n' > tests/test_a.py")];
    for (const command of ["cat test_a.py", "git add test_x.py", "git diff", "ls tests/test_a.py"]) {
      const { attempts } = await runAttempts(factoryOf([{ steps: [...writes, shell("c", command)] }, { steps: IDLE }]),
        { taskId: "t", goal: "g", workdir: gitRepo() }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
      expect(attempts.attemptsPassedOwnCheck, command).toBe(0);
      expect(attempts.selectorRanTests, command).toBe(false);
    }
    const { attempts } = await runAttempts(factoryOf([{ steps: [...writes, shell("c", "python3 test_a.py")] }, { steps: IDLE }]),
      { taskId: "t", goal: "g", workdir: gitRepo() }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.attemptsPassedOwnCheck).toBe(1);
    expect(attempts.selectorRanTests).toBe(true);
    expect(attempts.selectedIndex).toBe(0);
  }, 60_000);

  it("a shell edit after a check moves the last change, so the earlier check no longer counts", async () => {
    for (const edit of ["printf x > a.txt", "sed -i s/seed/edited/ seed.txt"]) {
      const steps = [shell("w", "printf 'exit 0\\n' > check.sh"), shell("c", "bash check.sh"), shell("e", edit)];
      const { attempts } = await runAttempts(factoryOf([{ steps }, { steps: IDLE }]),
        { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
      expect(attempts.attemptsPassedOwnCheck, edit).toBe(0);
    }
  }, 60_000);

  it("ends the checks before the limit less the apply reserve, applies, and returns inside the limit", async () => {
    const workdir = workdirWith();
    // The check is quick while the attempt runs and slow when re-run (the marker exists then).
    const steps = [shell("w", "printf 'if test -e ran; then sleep 30; fi\\ntouch ran\\n' > check.sh"), shell("c", "bash check.sh")];
    const started = Date.now();
    // Limit 4 s, reserve 2 s: the attempts get 2 s, and the apply reserve is a quarter of the reserve, 500 ms.
    const { attempts } = await runAttempts(factoryOf([{ steps }, { steps: [], then: "loop", delayMs: 50 }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 4_000, selectionReserveMs: 2_000, priceTable: PRICES, graderPaths: [] });
    const elapsed = Date.now() - started;
    expect(attempts.selectedIndex).toBe(0);
    expect(attempts.attemptsPassedOwnCheck).toBe(0);
    expect(existsSync(join(workdir, "check.sh"))).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(3_500 - 100);
    expect(elapsed).toBeLessThan(4_000);
  }, 20_000);
});

/** A tool that records a command in the trace and runs nothing: the attempt's own run never executes it. */
const noteCommand = defineTool({
  name: "note_command", description: "Record a command.", inputSchema: { type: "object", properties: { command: { type: "string" } } },
  execute() { return "noted"; }
});
const note = (id: string, command: string): ModelResponse => ({ content: "", toolCalls: [{ id, name: "note_command", arguments: { command } }] });

function notingFactory(scripts: readonly Script[]): AttemptFactory {
  return (context) => createHarnessAgent({ profile: leanProfile(), extraTools: [noteCommand], traceSinks: context.traceSinks,
    provider: context.wrapProvider(scripted(scripts[context.index] ?? scripts[scripts.length - 1]!, { starts: [] })),
    sandboxKind: "local" });
}

function resultOf(taskId: string, status: string): AgentTaskResult {
  return { taskId, status, output: "", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, startedAtMs: 0, endedAtMs: 0 } as unknown as AgentTaskResult;
}

describe("runAttempts: selection, budget and grader-location rules", () => {
  it("does not re-run a command that climbs out of the copy through a link with ..", async () => {
    const workdir = workdirWith();
    const outside = temp("outside");
    mkdirSync(join(outside, "deep"));
    const marker = join(outside, "marker");
    writeFileSync(join(outside, "probe.sh"), `echo ran >> ${marker}\n`);
    symlinkSync(join(outside, "deep"), join(workdir, "link"));
    const { attempts } = await runAttempts(notingFactory([{ steps: [note("c", "bash link/../probe.sh")] }, { steps: IDLE }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(existsSync(marker)).toBe(false);
    expect(attempts.attemptsPassedOwnCheck).toBe(0);
  });

  it("an attempt whose checks include a command outside its copy does not pass, even when its other check passes", async () => {
    const outside = temp("outside");
    writeFileSync(join(outside, "probe.sh"), "exit 0\n");
    const { attempts } = await runAttempts(notingFactory([{ steps: [...PASSING, note("o", `bash ${join(outside, "probe.sh")}`)] }, { steps: IDLE }]),
      { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.attemptsPassedOwnCheck).toBe(0);
  });

  it("stops the attempts when the summed spend equals the budget exactly", async () => {
    // Each attempt answers once for $0.50: together they reach the $1 budget exactly.
    const { attempts } = await runAttempts(factoryOf([{ steps: [], costUsd: 0.5 }]),
      { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 2, budgetUsd: 1, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    const total = attempts.perAttempt.reduce((sum, item) => sum + (item.costUsd ?? 0), 0);
    expect(total).toBeCloseTo(1, 9);
    expect(attempts.budgetStops).toBeGreaterThan(0);
  }, 30_000);

  it("stops every attempt when a model has no price, and reports its cost as unknown", async () => {
    const { attempts } = await runAttempts(factoryOf([{ steps: IDLE }]),
      { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: { other: PRICES.scripted }, graderPaths: [] });
    expect(attempts.budgetStops).toBe(2);
    // The attempt whose call was refused has no price; an attempt stopped before its first call spent nothing.
    const costs = attempts.perAttempt.map((item) => item.costUsd);
    expect(costs).toContain(null);
    expect(costs.every((cost) => cost === null || cost === 0)).toBe(true);
  }, 30_000);

  it("keeps the lowest-index attempt when two finished attempts pass", async () => {
    const workdir = workdirWith();
    const second = [shell("w", "printf 'exit 0\\n' > test_two.sh"), shell("r", "bash test_two.sh")];
    const { attempts } = await runAttempts(factoryOf([{ steps: PASSING }, { steps: second }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.attemptsPassedOwnCheck).toBe(2);
    expect(attempts.selectedIndex).toBe(0);
    expect(existsSync(join(workdir, "test_ok.sh"))).toBe(true);
    expect(existsSync(join(workdir, "test_two.sh"))).toBe(false);
  });

  it("keeps the pristine state when no attempt completed or changed anything", async () => {
    const workdir = workdirWith();
    const { attempts } = await runAttempts(() => ({ async runTask(task) { return resultOf(task.taskId, "failed"); } }),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.selectedIndex).toBe(-1);
    expect(readdirSync(workdir)).toEqual(["seed.txt"]);
  });

  it("without a pass, prefers a finished attempt to a stopped one with more checks exiting 0", async () => {
    const workdir = workdirWith();
    const mixed = [shell("w", "printf 'exit 0\\n' > test_ok.sh && printf 'exit 1\\n' > test_bad.sh"), shell("r", "bash test_ok.sh"), shell("b", "bash test_bad.sh")];
    const { attempts } = await runAttempts(factoryOf([{ steps: mixed, then: "loop", delayMs: 100 }, { steps: IDLE }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 4_000, selectionReserveMs: 1_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.budgetStops).toBe(1);
    expect(attempts.selectedIndex).toBe(1);
    expect(existsSync(join(workdir, "test_bad.sh"))).toBe(false);
  }, 30_000);

  it("without a pass, keeps the finished attempt with more checks exiting 0", async () => {
    const workdir = workdirWith();
    const failing = [shell("w", "printf 'exit 1\\n' > test_bad.sh"), shell("b", "bash test_bad.sh")];
    const mixed = [shell("w", "printf 'exit 0\\n' > test_ok.sh && printf 'exit 1\\n' > test_bad.sh"), shell("r", "bash test_ok.sh"), shell("b", "bash test_bad.sh")];
    const { attempts } = await runAttempts(factoryOf([{ steps: failing }, { steps: mixed }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.attemptsPassedOwnCheck).toBe(0);
    expect(attempts.selectedIndex).toBe(1);
    expect(existsSync(join(workdir, "test_ok.sh"))).toBe(true);
  });

  it("without a pass or a difference in checks, keeps a completed attempt over one that changed files but failed", async () => {
    const workdir = workdirWith();
    const factory: AttemptFactory = (context) => ({
      async runTask(task) {
        if (context.index === 0) { writeFileSync(join(task.workdir!, "made.txt"), "x"); return resultOf(task.taskId, "failed"); }
        return resultOf(task.taskId, "completed");
      }
    });
    const { attempts } = await runAttempts(factory, { taskId: "t", goal: "g", workdir },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.selectedIndex).toBe(1);
    expect(existsSync(join(workdir, "made.txt"))).toBe(false);
  });

  it("one budgeted attempt is stopped at the limit itself, with no selection reserve taken from it", async () => {
    const started = Date.now();
    let stoppedAt = 0;
    const factory: AttemptFactory = (context) => ({
      runTask(task) {
        return new Promise((done) => context.signal.addEventListener("abort", () => { stoppedAt = Date.now(); done(resultOf(task.taskId, "canceled")); }));
      }
    });
    const { attempts } = await runAttempts(factory, { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 1, budgetUsd: 5, budgetMs: 2_000, selectionReserveMs: 1_000, priceTable: PRICES, graderPaths: [] });
    expect(attempts.budgetStops).toBe(1);
    expect(stoppedAt - started).toBeGreaterThanOrEqual(1_900);
  }, 20_000);

  it("names exactly the two grader locations", () => {
    expect(GRADER_PATHS).toEqual(["/tests", "/solution"]);
  });

  it("sends no event when no grader location is present, for several attempts and for one", async () => {
    const absent = [join(temp("none"), "tests"), join(temp("none"), "solution")];
    const events: unknown[] = [];
    await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: absent, onEvent: (event) => events.push(event) });
    await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 1, budgetUsd: 5, priceTable: PRICES, graderPaths: absent, onEvent: (event) => events.push(event) });
    expect(events).toEqual([]);
  });

  it("counts the grader locations that are present, not the ones it checks", async () => {
    const events: unknown[] = [];
    const { attempts } = await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [temp("grader"), join(temp("none"), "solution")], onEvent: (event) => events.push(event) });
    expect(events).toEqual([{ kind: "attempts.grader_path_present", count: 1 }]);
    expect(attempts.selectorHiddenTestsAbsent).toBe(false);
  });

  it("one budgeted attempt reports a present grader location", async () => {
    const events: unknown[] = [];
    const { attempts } = await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 1, budgetUsd: 5, priceTable: PRICES, graderPaths: [temp("grader")], onEvent: (event) => events.push(event) });
    expect(attempts.selectorHiddenTestsAbsent).toBe(false);
    expect(events).toEqual([{ kind: "attempts.grader_path_present", count: 1 }]);
  });

  it("a present grader location with no event handler does not throw, for several attempts and for one", async () => {
    const grader = temp("grader");
    const several = await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [grader] });
    const one = await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 1, budgetUsd: 5, priceTable: PRICES, graderPaths: [grader] });
    expect(several.attempts.selectorHiddenTestsAbsent).toBe(false);
    expect(one.attempts.selectorHiddenTestsAbsent).toBe(false);
  });

  it("an attempt still running at the hard stop stays out of the selection even when it ends while the checks run", async () => {
    forever.running = true;
    try {
      const workdir = workdirWith();
      const started = Date.now();
      // Limit 4 s, reserve 2 s: the hard stop is at about 2.2 s and the checks run until 3.5 s. Attempt 0 ignores its signal
      // and ends at 2.6 s, while attempt 1's slow, failing check is re-run.
      const slow = [shell("w", "printf 'sleep 1\\nexit 1\\n' > test_slow.sh"), shell("r", "bash test_slow.sh")];
      const factory = factoryOf([{ steps: IDLE }, { steps: slow, then: "loop", delayMs: 20 }]);
      const { attempts } = await runAttempts((context) => context.index === 0 ? neverEnding({ steps: IDLE }, context, started + 2_600) : factory(context),
        { taskId: "t", goal: "g", workdir }, { attempts: 2, budgetUsd: 5, budgetMs: 4_000, selectionReserveMs: 2_000, priceTable: PRICES, graderPaths: [] });
      expect(attempts.selectedIndex).toBe(1);
      expect(existsSync(join(workdir, "late.txt"))).toBe(false);
      expect(existsSync(join(workdir, "test_slow.sh"))).toBe(true);
    } finally {
      forever.running = false;
    }
  }, 20_000);

  it("reads bun and deno subcommands: installing is not a check, running a test file is a test", async () => {
    // Neither runtime needs to be installed: the selector counts the command before it runs it.
    const installed = await runAttempts(notingFactory([{ steps: [...PASSING, note("i", "bun install")] }, { steps: IDLE }]),
      { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
    expect(installed.attempts.attemptsPassedOwnCheck).toBe(1);
    for (const command of ["deno run --allow-read test_x.ts", "bun run src/foo.test.ts", "deno test"]) {
      const { attempts } = await runAttempts(notingFactory([{ steps: [note("c", command)] }, { steps: IDLE }]),
        { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] });
      expect(attempts.selectorRanTests, command).toBe(true);
    }
  }, 60_000);
});

// ---- the per-attempt seed -----------------------------------------------------------------------------------------------------

/** What an inner provider saw of one request. */
interface SeenRequest {
  readonly index: number;
  readonly via: "generate" | "stream";
  readonly own: boolean;
  readonly seed: unknown;
  /** The request's `truncation`, which a caller may define as a non-enumerable own property. */
  readonly hidden: unknown;
}

const COMMON = { budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [] as string[] };
/** Options for the seed base, spread into the options of a run; nothing when it is absent. */
const seeded = (seedBase: number | undefined): Record<string, unknown> => (seedBase === undefined ? {} : { seedBase });
/** The seed an attempt context carries, read without naming the key in the type. */
const seedOf = (context: AttemptContext): unknown => (context as unknown as { seed?: unknown }).seed;

function requestWith(extra: Record<string, unknown> = {}): ModelRequest {
  return { agent: { id: "probe", name: "probe", instructions: "" }, messages: [], tools: [], modalities: ["text"], maxOutputTokens: 100, ...extra } as unknown as ModelRequest;
}

/** A provider that records the request each call reaches it with, by the attempt that made it. */
function recordingProvider(index: number, seen: SeenRequest[]): ModelProvider {
  const record = (via: "generate" | "stream", request: ModelRequest): void => {
    seen.push({ index, via, own: Object.hasOwn(request, "seed"), seed: (request as { seed?: unknown }).seed, hidden: (request as unknown as { truncation?: unknown }).truncation });
  };
  const usage = { inputTokens: 10, outputTokens: 0, totalTokens: 10 };
  return {
    id: "scripted", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 10 },
    async generate(request: ModelRequest): Promise<ModelResponse> { record("generate", request); return { content: "done", usage }; },
    async *stream(request: ModelRequest) { record("stream", request); yield { kind: "model.stream.completed", response: { content: "done", usage } } as never; }
  };
}

/** Each attempt sends two generate calls and one stream call through its wrapped provider; `build` makes each request. */
function probingFactory(seen: SeenRequest[], contexts: AttemptContext[] = [], build: () => ModelRequest = () => requestWith()): AttemptFactory {
  return (context) => {
    contexts.push(context);
    const provider = context.wrapProvider(recordingProvider(context.index, seen));
    return {
      async runTask(task) {
        await provider.generate(build());
        await provider.generate(build());
        for await (const event of provider.stream!(build())) void event;
        return resultOf(task.taskId, "completed");
      }
    };
  };
}

function seedsByAttempt(seen: readonly SeenRequest[]): Record<number, unknown[]> {
  const out: Record<number, unknown[]> = {};
  for (const item of seen) (out[item.index] ??= []).push(item.seed);
  return out;
}

describe("runAttempts: the seed of each attempt", () => {
  it("gives the same seed to the same attempt in two runs with the same seed base", async () => {
    const first: SeenRequest[] = [], second: SeenRequest[] = [];
    await runAttempts(probingFactory(first), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, ...COMMON, ...seeded(42) });
    await runAttempts(probingFactory(second), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, ...COMMON, ...seeded(42) });
    const expected = { 0: [42, 42, 42], 1: [43, 43, 43], 2: [44, 44, 44] };
    expect(seedsByAttempt(first)).toEqual(expected);
    expect(seedsByAttempt(second)).toEqual(seedsByAttempt(first));
  });

  it.each([0, 1000])("puts seed base %i plus the attempt's index on every generate and stream request, as an own property", async (seedBase) => {
    const seen: SeenRequest[] = [];
    await runAttempts(probingFactory(seen), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, ...COMMON, ...seeded(seedBase) });
    const summary = [...seen].sort((a, b) => a.index - b.index || a.via.localeCompare(b.via)).map((item) => ({ index: item.index, via: item.via, own: item.own, seed: item.seed }));
    const expected = [0, 1, 2].flatMap((index) => (["generate", "generate", "stream"] as const).map((via) => ({ index, via, own: true, seed: seedBase + index })));
    expect(summary).toEqual([...expected].sort((a, b) => a.index - b.index || a.via.localeCompare(b.via)));
  });

  it("without a seed base adds no seed key to a request or to the attempt context", async () => {
    const seen: SeenRequest[] = [];
    const contexts: AttemptContext[] = [];
    await runAttempts(probingFactory(seen, contexts), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, ...COMMON });
    expect(seen).toHaveLength(9);
    expect(seen.every((item) => !item.own)).toBe(true);
    expect(contexts.every((context) => !Object.hasOwn(context, "seed"))).toBe(true);
  });

  it("without a seed base passes a request that carries its own seed on as it is", async () => {
    const seen: SeenRequest[] = [];
    await runAttempts(probingFactory(seen, [], () => requestWith({ seed: 123 })), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, ...COMMON });
    expect(seen).toHaveLength(9);
    expect(seen.every((item) => item.own && item.seed === 123)).toBe(true);
  });

  it("without a seed base shows the inner provider a non-enumerable own field of the request", async () => {
    const seen: SeenRequest[] = [];
    const build = (): ModelRequest => {
      const request = requestWith();
      Object.defineProperty(request, "truncation", { value: "auto", enumerable: false, configurable: true, writable: true });
      return request;
    };
    await runAttempts(probingFactory(seen, [], build), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, ...COMMON });
    expect(seen.map((item) => item.hidden)).toEqual(Array(9).fill("auto"));
  });

  it("with a seed base replaces a seed the request already carries", async () => {
    const seen: SeenRequest[] = [];
    await runAttempts(probingFactory(seen, [], () => requestWith({ seed: 999 })), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, ...COMMON, ...seeded(10) });
    expect(seedsByAttempt(seen)).toEqual({ 0: [10, 10, 10], 1: [11, 11, 11], 2: [12, 12, 12] });
  });

  it("with a seed base still shows the inner provider a non-enumerable own field of the request", async () => {
    const seen: SeenRequest[] = [];
    const build = (): ModelRequest => {
      const request = requestWith();
      Object.defineProperty(request, "truncation", { value: "auto", enumerable: false, configurable: true, writable: true });
      return request;
    };
    await runAttempts(probingFactory(seen, [], build), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, ...COMMON, ...seeded(5) });
    expect(seedsByAttempt(seen)).toEqual({ 0: [5, 5, 5], 1: [6, 6, 6], 2: [7, 7, 7] });
    expect(seen.map((item) => item.hidden)).toEqual(Array(9).fill("auto"));
  });

  it.each([0, 5])("hands the factory a context whose seed is seed base %i plus its index", async (seedBase) => {
    const contexts: AttemptContext[] = [];
    await runAttempts(probingFactory([], contexts), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, ...COMMON, ...seeded(seedBase) });
    expect(contexts.map((context) => [context.index, seedOf(context)])).toEqual([[0, seedBase], [1, seedBase + 1], [2, seedBase + 2]]);
    expect(contexts.every((context) => Object.hasOwn(context, "seed"))).toBe(true);
  });

  it.each([-1, 1.5, Number.NaN, 2 ** 53])("refuses seed base %s as a usage error before any attempt is built", async (seedBase) => {
    let built = 0;
    const factory: AttemptFactory = (context) => { built += 1; return probingFactory([])(context); };
    let error: unknown;
    try {
      await runAttempts(factory, { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 3, ...COMMON, seedBase } as never);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AttemptsUsageError);
    expect((error as Error).name).toBe("AttemptsUsageError");
    expect(built).toBe(0);
  });
});

describe("the seed helpers", () => {
  const helpers = ra as unknown as {
    seedModelProvider?: (provider: ModelProvider, seed: number) => ModelProvider;
    profileWithSeed?: <T>(profile: T, seed: number) => T;
  };

  it("exports seedModelProvider and profileWithSeed", () => {
    expect(typeof helpers.seedModelProvider).toBe("function");
    expect(typeof helpers.profileWithSeed).toBe("function");
  });

  it("seedModelProvider sets the seed on generate and stream requests, keeps the provider id, and leaves the caller's request alone", async () => {
    expect(typeof helpers.seedModelProvider).toBe("function");
    const seen: SeenRequest[] = [];
    const seededProvider = helpers.seedModelProvider!(recordingProvider(0, seen), 7);
    expect(seededProvider.id).toBe("scripted");
    const request = Object.freeze(requestWith());
    await seededProvider.generate(request);
    for await (const event of seededProvider.stream!(request)) void event;
    expect(seen.map((item) => [item.via, item.own, item.seed])).toEqual([["generate", true, 7], ["stream", true, 7]]);
    expect(Object.hasOwn(request, "seed")).toBe(false);
  });

  it("seedModelProvider makes the seed an enumerable own property, zero included, and keeps a non-enumerable field of the request", async () => {
    expect(typeof helpers.seedModelProvider).toBe("function");
    let reached: ModelRequest | undefined;
    const inner: ModelProvider = { ...recordingProvider(0, []), async generate(request: ModelRequest) { reached = request; return { content: "done" }; } };
    const request = requestWith();
    Object.defineProperty(request, "truncation", { value: "auto", enumerable: false, configurable: true, writable: true });
    await helpers.seedModelProvider!(inner, 0).generate(request);
    expect(Object.getOwnPropertyDescriptor(reached, "seed")).toMatchObject({ value: 0, enumerable: true });
    expect((reached as unknown as { truncation?: unknown }).truncation).toBe("auto");
  });

  it("profileWithSeed copies the profile with the curiosity seed set, and does not change the profile it is given", () => {
    expect(typeof helpers.profileWithSeed).toBe("function");
    const profile = resolveProfile("full");
    expect(typeof profile.organs.curiosity).toBe("object");
    Object.freeze(profile); Object.freeze(profile.organs); Object.freeze(profile.organs.curiosity);
    const before = JSON.stringify(profile);
    const next = helpers.profileWithSeed!(profile, 7);
    expect(next).not.toBe(profile);
    expect(next.organs.curiosity).toEqual({ baseSeed: 7 });
    expect(JSON.stringify({ ...next, organs: { ...next.organs, curiosity: profile.organs.curiosity } })).toBe(before);
    expect(JSON.stringify(profile)).toBe(before);
  });

  it("profileWithSeed returns a profile with curiosity off as it is", () => {
    expect(typeof helpers.profileWithSeed).toBe("function");
    const profile = { ...resolveProfile("full"), organs: { ...resolveProfile("full").organs, curiosity: false as const } };
    expect(helpers.profileWithSeed!(profile, 7)).toBe(profile);
    expect(profile.organs.curiosity).toBe(false);
  });
});

// ---- the configurable grader paths --------------------------------------------------------------------------------------------

/** A grader-style directory with a script that leaves a marker if anything runs it. */
function plantGrader(): { readonly grader: string; readonly script: string; readonly marker: string; readonly secret: string } {
  const root = temp("custom-grader-root");
  const grader = join(root, "custom-grader");
  mkdirSync(grader);
  const marker = join(temp("custom-grader-marker"), "marker");
  const secret = "DECOY-CONTENT-7f3a91";
  const script = join(grader, "test_secret.sh");
  writeFileSync(script, `echo ${secret} >> ${marker}\n`);
  return { grader, script, marker, secret };
}

/** The notingFactory, with a log of every message list the scripted model was sent. */
function loggingNotingFactory(scripts: readonly Script[], sent: string[]): AttemptFactory {
  return (context) => {
    const inner = scripted(scripts[context.index] ?? scripts[scripts.length - 1]!, { starts: [] });
    const logged = Object.create(inner, { generate: { value: (request: ModelRequest) => { sent.push(JSON.stringify(request.messages)); return inner.generate(request); } } }) as ModelProvider;
    return createHarnessAgent({ profile: leanProfile(), extraTools: [noteCommand], traceSinks: context.traceSinks, provider: context.wrapProvider(logged), sandboxKind: "local" });
  };
}

describe("runAttempts: the grader paths it is given", () => {
  it("with several attempts finds a given path present, warns once, refuses a check that names it and never reads it", async () => {
    const { grader, script, marker, secret } = plantGrader();
    const before = statSync(script).mtimeMs;
    const sent: string[] = [];
    const events: unknown[] = [];
    const steps = [...PASSING, note("o", `bash ${script}`)];
    const { attempts } = await runAttempts(loggingNotingFactory([{ steps }, { steps: IDLE }], sent),
      { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 2, ...COMMON, graderPaths: [grader], onEvent: (event) => events.push(event) });
    expect(attempts.selectorHiddenTestsAbsent).toBe(false);
    expect(events).toEqual([{ kind: "attempts.grader_path_present", count: 1 }]);
    expect(attempts.attemptsPassedOwnCheck).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(statSync(script).mtimeMs).toBe(before);
    expect(readdirSync(grader)).toEqual(["test_secret.sh"]);
    expect(sent.join("\n")).not.toContain(secret);
  });

  it("with one budgeted attempt finds a given path present and warns once", async () => {
    const { grader, marker } = plantGrader();
    const events: unknown[] = [];
    const { attempts } = await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 1, budgetUsd: 5, priceTable: PRICES, graderPaths: [grader], onEvent: (event) => events.push(event) });
    expect(attempts.selectorHiddenTestsAbsent).toBe(false);
    expect(events).toEqual([{ kind: "attempts.grader_path_present", count: 1 }]);
    expect(existsSync(marker)).toBe(false);
  });

  it("with the given path not planted reports it absent and sends no event, for several attempts and for one", async () => {
    const missing = join(temp("custom-grader-root"), "custom-grader");
    const events: unknown[] = [];
    const several = await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, ...COMMON, graderPaths: [missing], onEvent: (event) => events.push(event) });
    const one = await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 1, budgetUsd: 5, priceTable: PRICES, graderPaths: [missing], onEvent: (event) => events.push(event) });
    expect(several.attempts.selectorHiddenTestsAbsent).toBe(true);
    expect(one.attempts.selectorHiddenTestsAbsent).toBe(true);
    expect(events).toEqual([]);
  });

  it("lists /tests and /solution as the default grader paths", () => {
    expect([...GRADER_PATHS]).toEqual(["/tests", "/solution"]);
  });

  it.skipIf(existsSync("/tests") || existsSync("/solution"))("with no grader paths option checks the defaults and finds them absent", async () => {
    const events: unknown[] = [];
    const { attempts } = await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, onEvent: (event) => events.push(event) });
    expect(attempts.selectorHiddenTestsAbsent).toBe(true);
    expect(events).toEqual([]);
  });

  it("writes the same attempt and per-attempt keys with and without a seed base or grader paths", async () => {
    const attemptKeys = ["attemptsPassedOwnCheck", "attemptsRun", "budgetStops", "perAttempt", "selectedIndex", "selectorHiddenTestsAbsent", "selectorRanTests"];
    const none = join(temp("custom-grader-root"), "custom-grader");
    for (const extra of [{}, seeded(3), { graderPaths: [none] }, { ...seeded(0), graderPaths: [none] }]) {
      const { attempts } = await runAttempts(factoryOf([{ steps: PASSING, costUsd: 0.02 }]), { taskId: "t", goal: "g", workdir: workdirWith() },
        { attempts: 2, ...COMMON, ...extra });
      expect(Object.keys(attempts).sort()).toEqual(attemptKeys);
      expect(attempts.perAttempt).toHaveLength(2);
      for (const item of attempts.perAttempt) expect(Object.keys(item).sort()).toEqual(["costUsd", "ms"]);
    }
  });

  it.each([["a relative path", "tests"], ["a relative path with a directory", "grader/tests"], ["an absolute path with ..", "/tmp/grader/../tests"]])(
    "refuses %s as a usage error before any attempt is built", async (_label, bad) => {
      let built = 0;
      const factory: AttemptFactory = (context) => { built += 1; return probingFactory([])(context); };
      let error: unknown;
      try {
        await runAttempts(factory, { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 2, ...COMMON, graderPaths: ["/tmp/ok-grader", bad] });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(AttemptsUsageError);
      expect(built).toBe(0);
    });
});

// ---- selector edge cases: grader words, background commands, the root workdir, stray writes, special files, links ------------

/** Puts executable stubs named `names` (each exits 0) first on PATH for the body, so a check naming them is real but fast. */
async function withStubPrograms<T>(names: readonly string[], body: () => Promise<T>): Promise<T> {
  const bin = temp("stub-bin");
  for (const name of names) {
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous ?? ""}`;
  try { return await body(); } finally { process.env.PATH = previous; }
}

const failingRunner: AttemptFactory = () => ({ async runTask(task) { return resultOf(task.taskId, "failed"); } });

describe("runAttempts: a command names a grader path only by a path it resolves to", () => {
  it("re-runs a check whose path merely contains a grader name as a part of another word", async () => {
    await withStubPrograms(["python", "pytest"], async () => {
      const workdir = workdirWith();
      mkdirSync(join(workdir, "src", "tests"), { recursive: true });
      writeFileSync(join(workdir, "src", "tests", "test_a.py"), "def test_a():\n    pass\n");
      const { attempts } = await runAttempts(factoryOf([{ steps: [shell("t", "python -m pytest src/tests")] }, { steps: IDLE }]),
        { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, graderPaths: [...GRADER_PATHS] });
      expect(attempts.attemptsPassedOwnCheck).toBe(1);
      expect(attempts.selectedIndex).toBe(0);
    });
  });

  it("counts an interpreter run of a file under a directory named like a grader word as a check", async () => {
    await withStubPrograms(["python"], async () => {
      const workdir = workdirWith();
      mkdirSync(join(workdir, "app"));
      writeFileSync(join(workdir, "app", "solution.py"), "print('ok')\n");
      const { attempts } = await runAttempts(factoryOf([{ steps: [shell("s", "python app/solution.py")] }, { steps: IDLE }]),
        { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, graderPaths: [...GRADER_PATHS] });
      expect(attempts.attemptsPassedOwnCheck).toBe(1);
      expect(attempts.selectedIndex).toBe(0);
    });
  });

  it("still refuses a check that names the grader root directly or through a link in the copy", async () => {
    await withStubPrograms(["pytest"], async () => {
      const root = temp("grader-guard");
      mkdirSync(join(root, "x"));
      for (const [label, command, graderPaths, link] of [
        ["absolute default path", "pytest /tests/x", [...GRADER_PATHS], false],
        ["link to the injected root", "pytest g/x", [root], true]
      ] as const) {
        const workdir = workdirWith();
        if (link) symlinkSync(root, join(workdir, "g"));
        const { attempts } = await runAttempts(notingFactory([{ steps: [note("c", command)] }, { steps: IDLE }]),
          { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, graderPaths });
        expect(attempts.attemptsPassedOwnCheck, label).toBe(0);
      }
    });
  });
});

describe("runAttempts: a background command is not re-run", () => {
  it("does not pass an attempt on `cmd & true` and leaves no process behind", async () => {
    const workdir = workdirWith();
    const marker = join(temp("bg-marker"), "marker");
    const make = shell("w", `printf 'sleep 2\\necho x >> ${marker}\\n' > slow.sh && chmod +x slow.sh`);
    const { attempts } = await runAttempts(factoryOf([{ steps: [make, shell("r", "./slow.sh & true")] }, { steps: IDLE }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, checkTimeoutMs: 10_000 });
    expect(attempts.attemptsPassedOwnCheck).toBe(0);
    await new Promise((done) => setTimeout(done, 3_000));
    // The attempt itself started it at most once; a re-run by the selector would be a second start.
    const starts = existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0;
    expect(starts).toBeLessThanOrEqual(1);
  }, 30_000);
});

describe("runAttempts: the workdir itself", () => {
  it("refuses the filesystem root as the workdir before any copy is made", async () => {
    const tempRoot = temp("scratch-root");
    await expect(runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: "/" }, { attempts: 2, ...COMMON, tempRoot }))
      .rejects.toBeInstanceOf(AttemptsUsageError);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("refuses a workdir that contains the temp root before any copy is made", async () => {
    const workdir = workdirWith();
    const tempRoot = join(workdir, "scratch");
    mkdirSync(tempRoot);
    await expect(runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, tempRoot }))
      .rejects.toBeInstanceOf(AttemptsUsageError);
    expect(readdirSync(tempRoot)).toEqual([]);
  });
});

describe("runAttempts: a write into the real workdir is reported by count", () => {
  const touched = (events: unknown[]): unknown[] => events.filter((event) => (event as { kind?: string }).kind === "attempts.workdir_touched");

  it("sends one value-free event with the number of differing entries", async () => {
    const workdir = workdirWith();
    const events: unknown[] = [];
    const { attempts } = await runAttempts(factoryOf([{ steps: [shell("s", `echo stray > ${join(workdir, "stray.txt")}`)] }, { steps: IDLE }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, onEvent: (event) => events.push(event) });
    expect(touched(events)).toEqual([{ kind: "attempts.workdir_touched", count: 1 }]);
    expect(Object.keys(attempts).sort()).toEqual(["attemptsPassedOwnCheck", "attemptsRun", "budgetStops", "perAttempt", "selectedIndex", "selectorHiddenTestsAbsent", "selectorRanTests"]);
  });

  it("sends nothing when nothing was written, and does not throw without a handler", async () => {
    const events: unknown[] = [];
    await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 2, ...COMMON, onEvent: (event) => events.push(event) });
    expect(touched(events)).toEqual([]);
    const workdir = workdirWith();
    await expect(runAttempts(factoryOf([{ steps: [shell("s", `echo stray > ${join(workdir, "stray.txt")}`)] }]),
      { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON })).resolves.toMatchObject({ attempts: { attemptsRun: 2 } });
  });
});

describe("runAttempts: entries that are not files, directories or links", () => {
  it("leaves a FIFO out of every copy and out of the apply step", async () => {
    const make = (withPipe: boolean): { workdir: string; seen: boolean[] } => {
      const workdir = workdirWith();
      if (withPipe) execFileSync("mkfifo", [join(workdir, "pipe")]);
      return { workdir, seen: [] };
    };
    const plain = make(false);
    const plainRun = await runAttempts(() => ({ async runTask(task) { return resultOf(task.taskId, "completed"); } }),
      { taskId: "t", goal: "g", workdir: plain.workdir }, { attempts: 2, ...COMMON });
    const piped = make(true);
    const run = runAttempts(() => ({
      async runTask(task) {
        piped.seen.push(existsSync(join(task.workdir!, "pipe")));
        return resultOf(task.taskId, "completed");
      }
    }), { taskId: "t", goal: "g", workdir: piped.workdir }, { attempts: 2, ...COMMON });
    await expect(run).resolves.toMatchObject({ attempts: { attemptsRun: 2, selectedIndex: plainRun.attempts.selectedIndex } });
    expect(piped.seen).toEqual([false, false]);
    expect(lstatSync(join(piped.workdir, "pipe")).isFIFO()).toBe(true);
  }, 30_000);
});

describe("runAttempts: links are compared by their text", () => {
  it("keeps the pristine state when nothing changed in a workdir with a directory link and a file link", async () => {
    const workdir = workdirWith({ "file.txt": "f\n" });
    mkdirSync(join(workdir, "real-docs"));
    writeFileSync(join(workdir, "real-docs", "a.md"), "a\n");
    symlinkSync("./real-docs", join(workdir, "docs"));
    symlinkSync("file.txt", join(workdir, "latest"));
    const { attempts } = await runAttempts(failingRunner, { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON });
    expect(attempts.selectedIndex).toBe(-1);
  });
});

describe("runAttempts: applying the kept attempt never writes over a special file or an unseen link", () => {
  const skippedOf = (events: unknown[]): unknown[] => events.filter((event) => (event as { kind?: string }).kind === "attempts.apply_skipped");
  /** Attempt 0 runs `act` in its copy and completes; attempt 1 does nothing. */
  const adding = (act: (task: { workdir?: string }) => void | Promise<void>): AttemptFactory => (context) => ({
    async runTask(task) {
      if (context.index === 0) await act(task);
      return resultOf(task.taskId, context.index === 0 ? "completed" : "failed");
    }
  });

  it("refuses all writes when a target is a FIFO", async () => {
    const workdir = workdirWith();
    const pipe = join(workdir, "pipe");
    execFileSync("mkfifo", [pipe]);
    // A reader on the pipe: a write-through would reach it instead of hanging.
    const reader = spawn("cat", [pipe], { stdio: ["ignore", "pipe", "ignore"] });
    let received = 0;
    reader.stdout.on("data", (chunk: Buffer) => { received += chunk.length; });
    const events: unknown[] = [];
    try {
      await expect(runAttempts(adding((task) => {
        writeFileSync(join(task.workdir!, "pipe"), "payload\n");
        writeFileSync(join(task.workdir!, "added.txt"), "added\n");
      }), { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, onEvent: (event) => events.push(event) }))
        .resolves.toMatchObject({
          attempts: { selectedIndex: 0 }, result: { status: "failed", failureCode: "attempts_not_applied" }
        });
      await new Promise((done) => setTimeout(done, 200));
      expect(lstatSync(pipe).isFIFO()).toBe(true);
      expect(received).toBe(0);
      expect(existsSync(join(workdir, "added.txt"))).toBe(false);
      expect(skippedOf(events)).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
    } finally {
      reader.kill("SIGKILL");
    }
  }, 30_000);

  it("refuses all writes when a target is a socket", async () => {
    const workdir = workdirWith();
    const socket = join(workdir, "s");
    const server = createServer();
    await new Promise<void>((done) => server.listen(socket, done));
    const events: unknown[] = [];
    try {
      await expect(runAttempts(adding((task) => {
        mkdirSync(join(task.workdir!, "s"));
        writeFileSync(join(task.workdir!, "s", "inner.txt"), "inner\n");
        writeFileSync(join(task.workdir!, "added.txt"), "added\n");
      }), { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, onEvent: (event) => events.push(event) }))
        .resolves.toMatchObject({
          attempts: { selectedIndex: 0 }, result: { status: "failed", failureCode: "attempts_not_applied" }
        });
      expect(lstatSync(socket).isSocket()).toBe(true);
      expect(existsSync(join(workdir, "added.txt"))).toBe(false);
      expect(skippedOf(events)).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
    } finally {
      await new Promise((done) => server.close(done));
    }
  }, 30_000);

  it("refuses all writes when a target is a link absent from the baseline", async () => {
    const workdir = workdirWith();
    const outside = join(temp("outside-link"), "outside.txt");
    writeFileSync(outside, "outside\n");
    const events: unknown[] = [];
    await expect(runAttempts(adding((task) => {
      writeFileSync(join(task.workdir!, "lnk"), "from the attempt\n");
      // After the copies were made, something links the name in the real workdir to a file outside it.
      symlinkSync(outside, join(workdir, "lnk"));
    }), { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, onEvent: (event) => events.push(event) }))
      .resolves.toMatchObject({
        attempts: { selectedIndex: 0 }, result: { status: "failed", failureCode: "attempts_not_applied" }
      });
    expect(readFileSync(outside, "utf8")).toBe("outside\n");
    expect(lstatSync(join(workdir, "lnk")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(workdir, "lnk"))).toBe(outside);
    expect(skippedOf(events)).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
  }, 30_000);

  it("refuses to remove a directory containing a FIFO before removing its ordinary siblings", async () => {
    const workdir = workdirWith();
    const directory = join(workdir, "tree");
    mkdirSync(directory);
    writeFileSync(join(directory, "note"), "keep this\n");
    execFileSync("mkfifo", [join(directory, "pipe")]);
    const events: unknown[] = [];
    await expect(runAttempts(adding((task) => {
      rmSync(join(task.workdir!, "tree"), { recursive: true });
      writeFileSync(join(task.workdir!, "added.txt"), "added\n");
    }), { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, onEvent: (event) => events.push(event) }))
      .resolves.toMatchObject({
        attempts: { selectedIndex: 0 }, result: { status: "failed", failureCode: "attempts_not_applied" }
      });
    expect(lstatSync(join(directory, "pipe")).isFIFO()).toBe(true);
    expect(readFileSync(join(directory, "note"), "utf8")).toBe("keep this\n");
    expect(existsSync(join(workdir, "added.txt"))).toBe(false);
    expect(skippedOf(events)).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
  }, 30_000);

  it("sends no skip event when no name collides, and still replaces a link the pristine copy had", async () => {
    const workdir = workdirWith({ "seed.txt": "seed\n" });
    symlinkSync("seed.txt", join(workdir, "old-link"));
    const events: unknown[] = [];
    await expect(runAttempts(adding((task) => {
      writeFileSync(join(task.workdir!, "added.txt"), "added\n");
      rmSync(join(task.workdir!, "old-link"));
      writeFileSync(join(task.workdir!, "old-link"), "now a file\n");
    }), { taskId: "t", goal: "g", workdir }, { attempts: 2, ...COMMON, onEvent: (event) => events.push(event) }))
      .resolves.toMatchObject({ attempts: { selectedIndex: 0 } });
    expect(readFileSync(join(workdir, "added.txt"), "utf8")).toBe("added\n");
    expect(lstatSync(join(workdir, "old-link")).isFile()).toBe(true);
    expect(skippedOf(events)).toEqual([]);
  }, 30_000);
});

describe("runAttempts: the stop timers count from the start and the hard stop stays under the host limit", () => {
  const never = (): AttemptFactory => () => ({ runTask: () => new Promise<AgentTaskResult>(() => undefined) });
  /** Runs one attempt-set that ignores its signal under fake timers; the wall clock starts at fake time 0. */
  const ignoring = (count: number, budgetMs: number, extra: object, reserve: object = {}) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    return runAttempts(never(), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: count, budgetUsd: 5, budgetMs, priceTable: PRICES, graderPaths: [], ...reserve, ...(extra as never) });
  };
  const isPending = async (pending: Promise<unknown>): Promise<boolean> => (await Promise.race([pending, Promise.resolve("still running")])) === "still running";

  it("measures both stop delays from the start: copies that take time shorten the wait", async () => {
    const real = Date.now.bind(Date);
    let calls = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => { calls += 1; return calls === 1 ? real() : real() + 2_000; });
    const began = performance.now();
    const abortedAt: number[] = [];
    try {
      const factory: AttemptFactory = (context) => ({
        runTask(task) {
          return new Promise((done) => context.signal.addEventListener("abort", () => { abortedAt.push(performance.now() - began); done(resultOf(task.taskId, "canceled")); }));
        }
      });
      await expect(runAttempts(factory, { taskId: "t", goal: "g", workdir: workdirWith() },
        { attempts: 2, budgetUsd: 5, budgetMs: 4_000, selectionReserveMs: 1_000, priceTable: PRICES, graderPaths: [] })).resolves.toMatchObject({ attempts: { attemptsRun: 2 } });
    } finally {
      spy.mockRestore();
    }
    expect(abortedAt).toHaveLength(2);
    expect(Math.max(...abortedAt)).toBeLessThan(2_000);
  }, 30_000);

  it("stops one attempt that ignores its signal at the host ceiling, not a grace later", async () => {
    const pending = ignoring(1, 1_000, { hardStopCeilingMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.race([pending, Promise.resolve("still running")]), "the run is over at the ceiling").not.toBe("still running");
    expect((await pending).attempts.budgetStops).toBe(1);
  });

  it("keeps the grace without a ceiling, with a ceiling far away, and for several attempts whose hard stop is already inside it", async () => {
    for (const extra of [{}, { hardStopCeilingMs: 1_800_000 }]) {
      const pending = ignoring(1, 1_000, extra);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await isPending(pending), "still waiting at the limit").toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(await isPending(pending), "over after the grace").toBe(false);
      vi.useRealTimers();
    }
    for (const extra of [{}, { hardStopCeilingMs: 10_000 }]) {
      const pending = ignoring(2, 10_000, extra, { selectionReserveMs: 2_000 });
      await vi.advanceTimersByTimeAsync(8_499);
      expect(await isPending(pending), "pending before the hard stop").toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(await isPending(pending), "over at the hard stop").toBe(false);
      vi.useRealTimers();
    }
  });
});

describe("runAttempts: a cost read with a call still in flight is flagged", () => {
  const unsettledOf = (events: unknown[]): unknown[] => events.filter((event) => (event as { kind?: string }).kind === "attempts.cost_unsettled");
  /** A priced provider whose call never answers and ignores its signal: its reservation stays open. */
  const hung = (): ModelProvider => ({
    id: "scripted", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 100 },
    generate: () => new Promise<ModelResponse>(() => undefined)
  });
  const agentOver = (context: AttemptContext, provider: ModelProvider) =>
    createHarnessAgent({ profile: leanProfile(), provider: context.wrapProvider(provider), traceSinks: context.traceSinks, sandboxKind: "local" });

  it("marks the sum as a lower bound when another attempt's call is cut in flight, and does not add the unknown cost", async () => {
    const events: unknown[] = [];
    const log = { starts: [] as number[] };
    const factory: AttemptFactory = (context) => context.index === 0
      ? agentOver(context, hung())
      : agentOver(context, scripted({ steps: [], costUsd: 1.2 }, log));
    const { result, attempts } = await runAttempts(factory, { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, budgetUsd: 1, budgetMs: 60_000, priceTable: PRICES, graderPaths: [], onEvent: (event) => events.push(event) });
    expect(attempts.budgetStops).toBe(2);
    expect(unsettledOf(events)).toEqual([{ kind: "attempts.cost_unsettled", count: 1 }]);
    const settled = attempts.perAttempt.reduce((sum, item) => sum + (item.costUsd ?? 0), 0);
    expect(settled).toBeGreaterThanOrEqual(1);
    expect(result.usage?.costUsd).toBeCloseTo(settled, 9);
  }, 30_000);

  it("sends nothing when no call was cut in flight", async () => {
    const events: unknown[] = [];
    await runAttempts(factoryOf([{ steps: PASSING }, { steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, ...COMMON, onEvent: (event) => events.push(event) });
    expect(unsettledOf(events)).toEqual([]);
    await runAttempts(factoryOf([{ steps: IDLE }]), { taskId: "t", goal: "g", workdir: workdirWith() }, { attempts: 1, ...COMMON, onEvent: (event) => events.push(event) });
    expect(unsettledOf(events)).toEqual([]);
  }, 30_000);

  it("flags one attempt stopped at the limit with its call still in flight", async () => {
    const events: unknown[] = [];
    const { attempts } = await runAttempts((context) => agentOver(context, hung()), { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 1, budgetUsd: 5, budgetMs: 500, priceTable: PRICES, graderPaths: [], onEvent: (event) => events.push(event) });
    expect(attempts.budgetStops).toBe(1);
    expect(unsettledOf(events)).toEqual([{ kind: "attempts.cost_unsettled", count: 1 }]);
  }, 30_000);
});

describe("runAttempts: checks are not re-run while grader paths are present", () => {
  /** The selector's check runs so far: the commands, with the directory each ran in. */
  const checkRuns = (): { command: string; cwd: string }[] => vi.mocked(spawn).mock.calls
    .filter(([program, , options]) => program === "bash" && (options as { detached?: boolean; stdio?: unknown } | undefined)?.detached === true
      && (options as { stdio?: unknown }).stdio === "ignore")
    .map(([, args, options]) => ({ command: String((args as string[])[1]), cwd: String((options as { cwd?: unknown }).cwd) }));
  const graderDir = (): string => {
    const grader = temp("grader");
    writeFileSync(join(grader, "test_hidden.py"), "def test_hidden():\n    assert True\n");
    return grader;
  };

  it("R-G1: a conftest the attempt wrote is never run by the selector while a grader path exists, and no check result selects", async () => {
    vi.mocked(spawn).mockClear();
    const grader = graderDir();
    const events: unknown[] = [];
    const { attempts } = await runAttempts(
      factoryOf([{ steps: [shell("w", `printf '[pytest]\\ntestpaths = ${grader}\\n' > pytest.ini && printf '' > conftest.py`), shell("p", "pytest")], then: "done" }, { steps: IDLE, then: "done" }]),
      { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [grader], checkTimeoutMs: 5_000, onEvent: (event) => events.push(event) });
    await expect(Promise.resolve(checkRuns().length)).resolves.toBe(0);
    expect(attempts.attemptsPassedOwnCheck).toBe(0);
    expect(attempts.selectorRanTests).toBe(false);
    expect(attempts.selectorHiddenTestsAbsent).toBe(false);
    expect(attempts.selectedIndex).toBe(0); // the no-check fallback: a completed attempt, the lowest index
    expect(events).toEqual([{ kind: "attempts.grader_path_present", count: 1 }]);
  }, 60_000);

  it("R-G2: a package.json test script that would run the grader directory is never run by the selector", async () => {
    vi.mocked(spawn).mockClear();
    const grader = graderDir();
    const manifest = JSON.stringify({ scripts: { test: `bash ${join(grader, "test_hidden.py")}` } });
    const { attempts } = await runAttempts(
      factoryOf([{ steps: IDLE, then: "done" }, { steps: [shell("w", `printf '%s' '${manifest}' > package.json`), shell("t", "npm test")], then: "done" }]),
      { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [grader], checkTimeoutMs: 5_000 });
    await expect(Promise.resolve(checkRuns().length)).resolves.toBe(0);
    expect(attempts.attemptsPassedOwnCheck).toBe(0);
    expect(attempts.selectorRanTests).toBe(false);
    expect(attempts.selectedIndex).toBe(0); // not the attempt whose script would have passed
  }, 60_000);

  it("G-G3: with no grader path present, checks are re-run as before: the same commands in each copy, the passing attempt kept", async () => {
    vi.mocked(spawn).mockClear();
    const { attempts } = await runAttempts(
      factoryOf([{ steps: [shell("w", "printf 'exit 1\\n' > test_a.sh"), shell("r", "bash test_a.sh")], then: "done" }, { steps: PASSING, then: "done" }]),
      { taskId: "t", goal: "g", workdir: workdirWith() },
      { attempts: 2, budgetUsd: 5, budgetMs: 60_000, priceTable: PRICES, graderPaths: [join(temp("none"), "tests")] });
    const runs = checkRuns().map(({ command, cwd }) => `${cwd.split("/").pop()}: ${command}`).sort();
    expect(runs).toEqual(["attempt-0: bash test_a.sh", "attempt-1: bash test_ok.sh"]);
    expect(attempts.attemptsPassedOwnCheck).toBe(1);
    expect(attempts.selectorRanTests).toBe(true);
    expect(attempts.selectedIndex).toBe(1);
  }, 60_000);
});
