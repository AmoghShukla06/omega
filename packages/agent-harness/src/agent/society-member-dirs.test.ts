// Members of a harness society that work at the same time, each in its own copy of the task's workdir, on the shipped
// path with core's REAL runSociety (as in society-width-guard.test.ts). Core makes the copies, merges them after each
// wave and records what collided (society-work-directory.ts); the harness only wires it in:
//   - at a width above 1 with a task workdir the members run at the width asked, each part in its own copy, and what
//     they wrote is in the task's workdir at the end;
//   - core makes the copies, and keeps the members' versions of a conflicted path, in a folder beside the task's workdir
//     (`<workdir>.society`), never inside it; with no conflict nothing is left there;
//   - two parts that change one path differently end the run failed, naming the path and both parts, and each part's
//     version is readable after the run in core's folder beside the workdir, which the answer names in exactly one line;
//   - a conflict the integrating run settles: with no required outputs, the completion check applies core's own rule to
//     core's record of what that run wrote (a path held back under a conflicted path goes with that path; a path the
//     workdir itself changed during the wave is never settled), passes only when every conflict is settled, names each
//     path that is not, and decides as core resolves each path; one line says how many distinct paths were settled and
//     where their versions are; with required outputs, the task's own check decides;
//   - the task's seed files are in the task's workdir before any copy is made, so every copy holds them;
//   - a part that depends on others sees their files; the task's required outputs are the run's completion check;
//   - each member-run row says its wave and the copy and merge costs core's merge record gives;
//   - a seed file that cannot be written fails the run before any member runs;
//   - a host sandbox still keeps the members one at a time, and at a width of 1 every member task, the options core
//     receives and the result are what they were before members got copies (fixed expectations captured at the base).
// Only the model and the member runner are scripted: the runner writes real files in its task's workdir, in real
// temporary directories removed after each test. No test sleeps: a part's run is held open on a deferred promise.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type ModelRequest, type SocietyCompletionCheckDecision, type SocietyCompletionCheckInput, type SocietyRunResult } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import type { SocietyConfig } from "./profiles.js";

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  // Core's own engine, called through a spy so a test can read the arguments it received.
  return { ...actual, runSociety: vi.fn((...args: Parameters<typeof actual.runSociety>) => actual.runSociety(...args)) };
});

// Imported after the mock, so the harness reaches core's engine through the spy.
const { runSociety } = await import("@omega/core");
const { runSocietyTask } = await import("./society.js");
const { createHarnessAgent } = await import("./create-harness-agent.js");
const { leanProfile } = await import("./profiles.js");
// Core's engine itself, for a test that reads what the harness's completion check was given and decided.
const { runSociety: coreRunSociety } = await vi.importActual<typeof import("@omega/core")>("@omega/core");

/** One call of the harness's completion check: what core gave it, and what it decided. */
interface CheckCall {
  readonly input: SocietyCompletionCheckInput;
  readonly decision: SocietyCompletionCheckDecision;
}

/**
 * For the next society run only: core's engine with the harness's completion check wrapped, so the test reads each call's
 * input (core's record of the conflicts) and the harness's decision. The run is otherwise core's own.
 */
function watchCheck(): readonly CheckCall[] {
  const calls: CheckCall[] = [];
  vi.mocked(runSociety).mockImplementationOnce((goal, candidates, policy, options) => {
    const check = options?.completionCheck;
    return coreRunSociety(goal, candidates, policy, check === undefined ? options : {
      ...options,
      completionCheck: async (input) => {
        const decision = await check(input);
        calls.push({ input, decision });
        return decision;
      }
    });
  });
  return calls;
}

/** Each conflict a check was given, as [wave, path, the path it is held under, taskDirectoryChanged, writtenByIntegratingStep]. */
const flagsOf = (input: SocietyCompletionCheckInput): unknown[] => (input.workDirectoryConflicts ?? []).map((conflict) =>
  [conflict.waveIndex, conflict.path, conflict.underConflict, conflict.taskDirectoryChanged, conflict.writtenByIntegratingStep]);

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";

// Two parts with no dependency between them, owned by two members of the default roster: core puts them in one wave.
const LEFT = {
  id: "left", objective: "Write left.txt with the first half of the notes", role: "implement",
  owner: "harness:researcher", dependsOn: [], successCriterion: "left.txt written"
};
const RIGHT = {
  id: "right", objective: "Write right.txt with the second half of the notes", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "right.txt written"
};
// A part that needs both: the next wave.
const JOIN = {
  id: "join", objective: "Join left.txt and right.txt into notes.md", role: "implement",
  owner: "harness:critic", dependsOn: ["left", "right"], successCriterion: "notes.md written"
};
// Two parts that each need both halves: the next wave, two parts at the same time.
const AGAIN_A = {
  id: "again-a", objective: "Rewrite notes.md from left.txt and right.txt, one way", role: "implement",
  owner: "harness:critic", dependsOn: ["left", "right"], successCriterion: "notes.md written"
};
const AGAIN_B = {
  id: "again-b", objective: "Rewrite notes.md from left.txt and right.txt, another way", role: "implement",
  owner: "harness:researcher", dependsOn: ["left", "right"], successCriterion: "notes.md written"
};
// A part whose objective names the task's required output.
const REPORT = {
  id: "report", objective: "Write report.md with a summary of the notes", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "report.md written"
};
const GOAL = "Write the notes in two halves, then join them";

/** The scripted planner. `seen` collects the text of every request the planner gets. */
function planner(subtasks: readonly object[], seen: string[] = []) {
  const plan = JSON.stringify({ mode: "society", rationale: "split the work into lanes", subtasks });
  return functionModel({
    id: "society-member-dirs",
    respond: (request: ModelRequest) => {
      const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      if (!text.includes(SOCIETY_PLANNER)) return "ok";
      seen.push(text);
      return plan;
    }
  });
}

/** A seed file the tests give their task. */
const SEED = { path: "fixtures/input.txt", contents: "2026-11-12T09:00:00Z\n" } as const;

/** Where one member run started: its subtask, its workdir, and the seed file's text there when it started. */
interface Started {
  readonly subtask: string;
  readonly workdir: string | undefined;
  readonly seedAtStart: string | undefined;
}

const subtaskOf = (task: AgentTaskInput): string => String(task.metadata?.["subtaskId"]);
const isFixCall = (task: AgentTaskInput): boolean => task.goal.includes("THE COMPLETION CHECK DID NOT PASS");

/** What the harness's runner reports for a task's required outputs (completionContract), from the files in `dir`. */
function receiptFor(dir: string, requiredOutputs: readonly string[]): Readonly<Record<string, unknown>> {
  const missingOutputs = requiredOutputs.filter((path) => !existsSync(join(dir, path)));
  return {
    protocol: "omega-completion-contract/v1", status: missingOutputs.length > 0 ? "unmet" : "met", continuations: 0,
    missingOutputs, missingClaimedFiles: [], uncheckedPaths: []
  };
}

/**
 * A member runner that works in its task's workdir, as the harness's own runner does: it first writes the task's seed
 * files there (create-harness-agent.ts), then does what `work` says for its subtask, and answers `<subtask> done`, with
 * a completion receipt when the task has required outputs. A part in `hold` (not a fix call) stays open on a deferred
 * promise until a second held run is open beside it (every open held run is then released: the runs overlapped) or
 * core's member deadline aborts its signal. Every other run (the integrating run, a fix call) answers at once.
 */
function workingRunner(options: {
  readonly work?: Readonly<Record<string, (dir: string, task: AgentTaskInput) => void>>;
  readonly hold?: readonly string[];
} = {}) {
  const tasks: AgentTaskInput[] = [];
  const started: Started[] = [];
  const open = new Map<string, () => void>();
  let mostAtOnce = 0;
  const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
    const subtask = subtaskOf(task);
    const dir = task.workdir;
    tasks.push(task);
    const seedPath = dir === undefined ? undefined : join(dir, SEED.path);
    started.push({ subtask, workdir: dir, seedAtStart: seedPath !== undefined && existsSync(seedPath) ? readFileSync(seedPath, "utf8") : undefined });
    if (dir !== undefined) {
      for (const file of task.seedFiles ?? []) {
        mkdirSync(dirname(join(dir, file.path)), { recursive: true });
        writeFileSync(join(dir, file.path), file.contents);
      }
      options.work?.[subtask]?.(dir, task);
    }
    if (options.hold?.includes(subtask) === true && !isFixCall(task)) {
      const released = new Promise<void>((resolve) => open.set(subtask, resolve));
      mostAtOnce = Math.max(mostAtOnce, open.size);
      if (open.size > 1) for (const releaseOne of open.values()) releaseOne();
      if (task.signal?.aborted === true) open.get(subtask)?.();
      task.signal?.addEventListener("abort", () => open.get(subtask)?.(), { once: true });
      await released;
      open.delete(subtask);
    }
    return {
      taskId: task.taskId, status: "completed", output: `${subtask} done`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1,
      ...(task.requiredOutputs !== undefined && dir !== undefined ? { completionContract: receiptFor(dir, task.requiredOutputs) } : {})
    };
  };
  return { runner, tasks, started, mostAtOnce: (): number => mostAtOnce };
}

/** A deadline only bounds a run that never overlaps: runs that overlap release each other before any timer fires. */
const TWO: SocietyConfig = { maxConcurrentSubtasks: 2, maxWallClockMs: 60_000, perSubtaskMs: 2_000 };
/** The same team with the rewriting integrator: one integrating run in the merged workdir, which can settle a conflict. */
const TWO_REWRITE: SocietyConfig = { ...TWO, integratorMode: "rewrite" };

const scratchDirectories: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-member-dirs-"));
  scratchDirectories.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of scratchDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
    // The folder beside a task's workdir that core makes the copies and keeps the members' versions in.
    rmSync(`${dir}.society`, { recursive: true, force: true });
  }
});

/** The start of the one line of the answer that names the folder the members' versions of conflicted paths are in. */
const FOLDER_LINE = "The members' versions of these paths are saved in ";
/** The lines of an answer that start with FOLDER_LINE. */
const folderLines = (output: string): string[] => output.split("\n").filter((line) => line.startsWith(FOLDER_LINE));
/** The integrating run's subtask id, in its member task's metadata. */
const INTEGRATE = "(integrate)";

/** Core's own result, as the harness keeps it in the transcript. */
const coreResultOf = (result: AgentTaskResult): SocietyRunResult => (result.transcriptRef as { readonly society: SocietyRunResult }).society;

describe("runSocietyTask: members with a task workdir work at the same time, each part in its own copy", () => {
  it("two independent parts at a width of 2 overlap, each in its own copy, and both files are in the task's workdir at the end", async () => {
    const dir = scratch();
    const probe = workingRunner({
      work: { left: (d) => writeFileSync(join(d, "left.txt"), "first half\n"), right: (d) => writeFileSync(join(d, "right.txt"), "second half\n") },
      hold: ["left", "right"]
    });
    const result = await runSocietyTask({ taskId: "two-copies", goal: GOAL, workdir: dir }, { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO });
    expect({ mostAtOnce: probe.mostAtOnce(), societyWidth: result.societyWidth, status: result.status, error: result.error })
      .toStrictEqual({ mostAtOnce: 2, societyWidth: { asked: 2, ran: 2 }, status: "completed", error: undefined });
    const partDirs = probe.tasks.filter((task) => ["left", "right"].includes(subtaskOf(task))).map((task) => task.workdir);
    expect(partDirs).toHaveLength(2);
    expect(new Set(partDirs).size).toBe(2);
    for (const partDir of partDirs) {
      expect(partDir).not.toBe(dir);
      // Core removes each copy after its wave's merge.
      expect(existsSync(partDir!)).toBe(false);
    }
    // Core made each copy in the folder beside the task's workdir that the harness gave it. With no conflict nothing
    // is left there, so the folder the harness made for the run is gone too.
    const beside = `${dir}.society`;
    expect(vi.mocked(runSociety).mock.calls.at(-1)?.[3]?.memberWorkDirectories).toStrictEqual({ parentDirectory: beside });
    for (const partDir of partDirs) expect(dirname(partDir!)).toBe(beside);
    expect(existsSync(beside)).toBe(false);
    expect(readFileSync(join(dir, "left.txt"), "utf8")).toBe("first half\n");
    expect(readFileSync(join(dir, "right.txt"), "utf8")).toBe("second half\n");
    // No integrating run (the verifier-only default): the answer is core's, the parts joined, with both parts in it.
    const integrating = probe.tasks.filter((task) => !["left", "right"].includes(subtaskOf(task)));
    expect(integrating).toEqual([]);
    expect(result.output).toBe(coreResultOf(result).finalAnswer);
    expect(result.output).toContain("left done");
    expect(result.output).toContain("right done");
    expect(result.societyWork?.integration).toMatchObject({ outcome: "integrated", mode: "verifier-only" });
    // The task names no required outputs and no path was held back: the completion check passes and says so.
    expect(result.societyWork?.completionCheck).toStrictEqual({
      passed: true, reason: "the task names no required outputs, and no path was held back as a conflict"
    });
  }, 20_000);

  it("two parts that write one path differently: the run fails naming the path and both parts, the task's workdir keeps the wave-start bytes, and both versions stay readable in core's folder beside the workdir, which the answer names in one line", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "notes.md"), "wave start\n");
    const probe = workingRunner({
      work: { left: (d) => writeFileSync(join(d, "notes.md"), "left's notes\n"), right: (d) => writeFileSync(join(d, "notes.md"), "right's notes\n") },
      hold: ["left", "right"]
    });
    const result = await runSocietyTask({ taskId: "collide", goal: GOAL, workdir: dir }, { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO });
    expect(probe.mostAtOnce()).toBe(2);
    expect(result.status).toBe("failed");
    expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("wave start\n");

    // Core kept the versions where the harness asked: a folder of its own in `<workdir>.society`, beside the task's
    // workdir and never inside it. Nothing is copied or moved: the result names core's own folder, which is still there.
    const kept = result.societyWork?.workDirectory?.conflictsDirectory;
    expect(kept).toBeDefined();
    expect(dirname(kept!)).toBe(`${dir}.society`);
    expect(basename(kept!)).toMatch(/^omega-society-conflicts-/);
    expect(coreResultOf(result).workDirectory?.conflictsDirectory).toBe(kept);
    expect(existsSync(kept!)).toBe(true);
    expect(readdirSync(dir).filter((name) => name.includes("omega-society"))).toEqual([]);
    // The error is built from what core recorded: the path, that it was not settled, and where the versions are; the parts
    // are in the record below, not the sentence; it says nothing of what the workdir holds now.
    expect(result.error).toBe(`Members changed notes.md in different ways and the team did not settle them, so the run stopped. Each member's version is saved in ${kept}. To continue, compare the members' versions in that folder, put the one you want in place, and run again.`);
    expect(result.societyWork?.conflictsSettledWithoutCheck).toBe(0);
    // Core's line of the answer names that folder once, as a folder the host chose (never "temporary"), and the closing
    // sentence names it again; the answer names no copy, since core removes every copy after its wave.
    expect(folderLines(result.output)).toEqual([`${FOLDER_LINE}${kept}, by wave (wave-0 first) and then by part.`]);
    expect(result.output).not.toContain("temporary");
    expect(result.output).not.toContain("omega-society-copy-");
    // Each part's version is readable where the result says it is.
    const [conflict, ...others] = result.societyWork?.workDirectory?.conflicts ?? [];
    expect(others).toEqual([]);
    expect(conflict?.path).toBe("notes.md");
    const versions = [...(conflict?.members ?? [])].sort((a, b) => (a.subtaskId < b.subtaskId ? -1 : 1));
    expect(versions.map((member) => [member.subtaskId, member.savedPath])).toEqual([
      ["left", join(kept!, "wave-0", "left", "notes.md")],
      ["right", join(kept!, "wave-0", "right", "notes.md")]
    ]);
    expect(readFileSync(join(kept!, "wave-0", "left", "notes.md"), "utf8")).toBe("left's notes\n");
    expect(readFileSync(join(kept!, "wave-0", "right", "notes.md"), "utf8")).toBe("right's notes\n");
  }, 20_000);

  it("a part that depends on two others sees both their files in its workdir", async () => {
    const dir = scratch();
    const seen: Record<string, unknown> = {};
    const probe = workingRunner({
      work: {
        left: (d) => writeFileSync(join(d, "left.txt"), "first half\n"),
        right: (d) => writeFileSync(join(d, "right.txt"), "second half\n"),
        join: (d) => {
          seen["workdir"] = d;
          seen["left"] = existsSync(join(d, "left.txt")) ? readFileSync(join(d, "left.txt"), "utf8") : undefined;
          seen["right"] = existsSync(join(d, "right.txt")) ? readFileSync(join(d, "right.txt"), "utf8") : undefined;
        }
      },
      hold: ["left", "right"]
    });
    const result = await runSocietyTask({ taskId: "dependent", goal: GOAL, workdir: dir }, { runner: probe.runner, provider: planner([LEFT, RIGHT, JOIN]), config: TWO });
    expect(probe.mostAtOnce()).toBe(2);
    // A wave of one part works in the task's workdir itself.
    expect(seen).toStrictEqual({ workdir: dir, left: "first half\n", right: "second half\n" });
    expect(result.status).toBe("completed");
  }, 20_000);

  it("the task's seed files are in its workdir before any copy is made, so every first-wave copy holds them, and no member task carries them", async () => {
    const dir = scratch();
    const probe = workingRunner({ hold: ["left", "right"] });
    const result = await runSocietyTask(
      { taskId: "seeded", goal: GOAL, workdir: dir, seedFiles: [SEED] },
      { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO }
    );
    // Only the first member run used to carry the seed files, so a sibling started beside it in a copy of its own
    // would find none.
    expect(probe.tasks.map((task) => [subtaskOf(task), task.seedFiles])).toEqual(probe.tasks.map((task) => [subtaskOf(task), undefined]));
    const firstWave = probe.started.filter((run) => ["left", "right"].includes(run.subtask));
    expect(firstWave).toHaveLength(2);
    for (const run of firstWave) {
      expect(run.workdir).not.toBe(dir);
      expect(run.seedAtStart).toBe(SEED.contents);
    }
    expect(probe.mostAtOnce()).toBe(2);
    expect(readFileSync(join(dir, SEED.path), "utf8")).toBe(SEED.contents);
    expect(result.status).toBe("completed");
  }, 20_000);

  it("each member-run row says its wave and the copy and merge costs core's merge record gives for that part's copy", async () => {
    const dir = scratch();
    // 11 bytes: each part's copy holds this one file.
    writeFileSync(join(dir, "notes.md"), "wave start\n");
    const probe = workingRunner({ hold: ["left", "right"] });
    const result = await runSocietyTask({ taskId: "rows", goal: GOAL, workdir: dir }, { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO });
    expect(probe.mostAtOnce()).toBe(2);
    // Core's merge record of each copy is on the result, with what the copy cost.
    const merges = result.societyWork?.workDirectory?.merges ?? [];
    expect(merges.map((merge) => [merge.waveIndex, merge.subtaskId, merge.copyBytes, typeof merge.copyMs, typeof merge.mergeMs]))
      .toEqual([[0, "left", 11, "number", "number"], [0, "right", 11, "number", "number"]]);
    const costsOf = (subtaskId: string) => {
      const merge = merges.find((record) => record.subtaskId === subtaskId)!;
      return { copyBytes: merge.copyBytes, copyMs: merge.copyMs, mergeMs: merge.mergeMs };
    };
    expect(result.societyMemberRuns?.map(({ subtaskId, waveIndex, copyBytes, copyMs, mergeMs }) => ({ subtaskId, waveIndex, copyBytes, copyMs, mergeMs }))).toStrictEqual([
      // No integrating run (the verifier-only default), so only the parts' rows. Rows that start at one time are in subtask-id order.
      { subtaskId: "left", waveIndex: 0, ...costsOf("left") },
      { subtaskId: "right", waveIndex: 0, ...costsOf("right") }
    ]);
  }, 20_000);

  it("with no required outputs, a conflict the integrating run settles by writing the path completes the run, and one line says how many paths were settled and where the members' versions are", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "notes.md"), "wave start\n");
    const probe = workingRunner({
      work: {
        left: (d) => writeFileSync(join(d, "notes.md"), "left's notes\n"),
        right: (d) => writeFileSync(join(d, "notes.md"), "right's notes\n"),
        [INTEGRATE]: (d) => writeFileSync(join(d, "notes.md"), "both halves\n")
      },
      hold: ["left", "right"]
    });
    const result = await runSocietyTask({ taskId: "settled", goal: GOAL, workdir: dir }, { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO_REWRITE });
    expect(probe.mostAtOnce()).toBe(2);
    expect({ status: result.status, error: result.error }).toStrictEqual({ status: "completed", error: undefined });
    expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("both halves\n");
    // Core counts the conflict settled from its own record of what the integrating run wrote.
    expect(result.societyWork?.workDirectory?.conflicts.map((conflict) => [conflict.path, conflict.resolved])).toEqual([["notes.md", true]]);
    expect(result.societyWork?.conflictsSettledWithoutCheck).toBe(1);
    // One line, not a second: how many paths had differing versions, that the integrating step settled them, and where
    // the members' versions are kept.
    const kept = result.societyWork?.workDirectory?.conflictsDirectory;
    expect(dirname(kept!)).toBe(`${dir}.society`);
    expect(folderLines(result.output)).toEqual([
      `${FOLDER_LINE}${kept}, by wave (wave-0 first) and then by part: 1 path had differing versions from members (notes.md), ` +
        "and the integrating step settled it; the task names no required outputs to check it against."
    ]);
    expect(readFileSync(join(kept!, "wave-0", "left", "notes.md"), "utf8")).toBe("left's notes\n");
    expect(readFileSync(join(kept!, "wave-0", "right", "notes.md"), "utf8")).toBe("right's notes\n");
  }, 20_000);

  it("with no required outputs, a run whose integrating run writes only one of two conflicted paths fails, naming the path it did not write, and counts nothing settled", async () => {
    const dir = scratch();
    const probe = workingRunner({
      work: {
        left: (d) => { writeFileSync(join(d, "notes.md"), "left's notes\n"); writeFileSync(join(d, "todo.md"), "left's todo\n"); },
        right: (d) => { writeFileSync(join(d, "notes.md"), "right's notes\n"); writeFileSync(join(d, "todo.md"), "right's todo\n"); },
        [INTEGRATE]: (d) => writeFileSync(join(d, "notes.md"), "both halves\n")
      },
      hold: ["left", "right"]
    });
    const checks = watchCheck();
    const result = await runSocietyTask({ taskId: "half-settled", goal: GOAL, workdir: dir }, { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO_REWRITE });
    expect(probe.mostAtOnce()).toBe(2);
    expect(result.status).toBe("failed");
    const kept = result.societyWork?.workDirectory?.conflictsDirectory;
    expect(dirname(kept!)).toBe(`${dir}.society`);
    // Core's record, as the check was given it: the integrating run wrote notes.md and never todo.md.
    expect(checks.map((call) => flagsOf(call.input))).toEqual([[[0, "notes.md", undefined, undefined, true], [0, "todo.md", undefined, undefined, false]]]);
    // The check fails, naming the one path not settled.
    const reason = "the task names no required outputs, and the integrating step did not settle this path held back as a conflict: todo.md " +
      "(a path counts as settled only when the integrating step itself wrote it, or the path it was held back under, and the workdir did not change there during its wave)";
    expect(checks.map((call) => call.decision)).toEqual([{ passed: false, reason }]);
    expect(result.societyWork?.completionCheck).toStrictEqual({ passed: false, reason });
    // The check did not pass, so core resolves no path, the written one included, and the error names both.
    expect(result.societyWork?.workDirectory?.conflicts.map((conflict) => [conflict.path, conflict.resolved])).toEqual([["notes.md", undefined], ["todo.md", undefined]]);
    expect(result.error).toBe(`Members changed notes.md and todo.md in different ways and the team did not settle them, so the run stopped. Each member's version is saved in ${kept}. To continue, compare the members' versions in that folder, put the one you want in place, and run again.`);
    expect(result.societyWork?.conflictsSettledWithoutCheck).toBe(0);
    // The check names no part, so no fix round runs.
    expect(result.societyWork?.fixRound).toStrictEqual({ outcome: "not-run", parts: [], reason: "the completion check named no failing part" });
    expect(folderLines(result.output)).toEqual([`${FOLDER_LINE}${kept}, by wave (wave-0 first) and then by part.`]);
    expect(readFileSync(join(kept!, "wave-0", "left", "todo.md"), "utf8")).toBe("left's todo\n");
    expect(readFileSync(join(kept!, "wave-0", "right", "todo.md"), "utf8")).toBe("right's todo\n");
  }, 20_000);

  it("with required outputs, the task's own check decides: a conflict the integrating run settles completes the run with no error and no added line, and nothing counts as settled without a check", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "notes.md"), "wave start\n");
    const probe = workingRunner({
      work: {
        left: (d) => writeFileSync(join(d, "notes.md"), "left's notes\n"),
        right: (d) => writeFileSync(join(d, "notes.md"), "right's notes\n"),
        [INTEGRATE]: (d) => writeFileSync(join(d, "notes.md"), "both halves\n")
      },
      hold: ["left", "right"]
    });
    const result = await runSocietyTask(
      { taskId: "settled-checked", goal: GOAL, workdir: dir, requiredOutputs: ["notes.md"] },
      { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO_REWRITE }
    );
    expect(probe.mostAtOnce()).toBe(2);
    expect({ status: result.status, error: result.error }).toStrictEqual({ status: "completed", error: undefined });
    expect(result.societyWork?.completionCheck).toStrictEqual({ passed: true });
    expect(result.societyWork?.workDirectory?.conflicts.map((conflict) => [conflict.path, conflict.resolved])).toEqual([["notes.md", true]]);
    expect(result.societyWork?.conflictsSettledWithoutCheck).toBe(0);
    expect(result.output).toBe(`${INTEGRATE} done`);
  }, 20_000);

  it("with no required outputs, a path held back under a conflicted path is settled with that path: the integrating run wrote docs, not docs/guide.md, and the check passes as core resolves both", async () => {
    const dir = scratch();
    const probe = workingRunner({
      work: {
        left: (d) => writeFileSync(join(d, "docs"), "docs as one file\n"),
        right: (d) => { mkdirSync(join(d, "docs")); writeFileSync(join(d, "docs", "guide.md"), "# Guide\n"); },
        [INTEGRATE]: (d) => writeFileSync(join(d, "docs"), "the joined docs, as one file\n")
      },
      hold: ["left", "right"]
    });
    const checks = watchCheck();
    const result = await runSocietyTask({ taskId: "held-under", goal: GOAL, workdir: dir }, { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO_REWRITE });
    expect(probe.mostAtOnce()).toBe(2);
    // Core's record, as the check was given it: docs is a conflict (a file and a directory) the integrating run wrote;
    // docs/guide.md was held back under docs and is not written. A check that wanted every flag true would fail here.
    expect(checks.map((call) => flagsOf(call.input))).toEqual([[[0, "docs", undefined, undefined, true], [0, "docs/guide.md", "docs", undefined, false]]]);
    const reason = "the task names no required outputs, and the integrating step settled every path held back as a conflict: docs and docs/guide.md";
    expect(checks.map((call) => call.decision)).toEqual([{ passed: true, reason }]);
    expect(result.societyWork?.completionCheck).toStrictEqual({ passed: true, reason });
    // The check's verdict for each path is core's: both resolved, and the run completes.
    expect(result.societyWork?.workDirectory?.conflicts.map((conflict) => [conflict.path, conflict.resolved])).toEqual([["docs", true], ["docs/guide.md", true]]);
    expect({ status: result.status, error: result.error }).toStrictEqual({ status: "completed", error: undefined });
    expect(result.societyWork?.conflictsSettledWithoutCheck).toBe(2);
    expect(readFileSync(join(dir, "docs"), "utf8")).toBe("the joined docs, as one file\n");
  }, 20_000);

  it("with no required outputs, a path the workdir itself changed during the wave is not settled although the integrating run wrote it: the check fails naming it, and core resolves nothing", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "notes.md"), "wave start\n");
    const probe = workingRunner({
      work: {
        // left changes notes.md in its copy, and notes.md in the task's workdir changes while the wave runs.
        left: (d) => { writeFileSync(join(d, "notes.md"), "left's notes\n"); writeFileSync(join(dir, "notes.md"), "changed in the workdir\n"); },
        right: (d) => writeFileSync(join(d, "right.txt"), "second half\n"),
        [INTEGRATE]: (d) => writeFileSync(join(d, "notes.md"), "both halves\n")
      },
      hold: ["left", "right"]
    });
    const checks = watchCheck();
    const result = await runSocietyTask({ taskId: "changed-in-workdir", goal: GOAL, workdir: dir }, { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO_REWRITE });
    expect(probe.mostAtOnce()).toBe(2);
    // Core's record, as the check was given it: held back because the workdir changed there, and written by the
    // integrating run. A check that wanted every flag true would pass here.
    expect(checks.map((call) => flagsOf(call.input))).toEqual([[[0, "notes.md", undefined, true, true]]]);
    const reason = "the task names no required outputs, and the integrating step did not settle this path held back as a conflict: notes.md " +
      "(a path counts as settled only when the integrating step itself wrote it, or the path it was held back under, and the workdir did not change there during its wave)";
    expect(checks.map((call) => call.decision)).toEqual([{ passed: false, reason }]);
    expect(result.societyWork?.completionCheck).toStrictEqual({ passed: false, reason });
    // The check's verdict for the path is core's: not resolved, and the run fails, saying the check did not pass.
    expect(result.societyWork?.workDirectory?.conflicts.map((conflict) => [conflict.path, conflict.resolved])).toEqual([["notes.md", undefined]]);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("notes.md");
    expect(result.output).toContain(`The completion check did not pass: ${reason}`);
    expect(result.societyWork?.conflictsSettledWithoutCheck).toBe(0);
    expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("both halves\n");
  }, 20_000);

  it("with no required outputs, one path that conflicted in two waves and was settled counts once in the answer's line, and twice in conflictsSettledWithoutCheck (core's records)", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "notes.md"), "wave start\n");
    const probe = workingRunner({
      work: {
        left: (d) => writeFileSync(join(d, "notes.md"), "left's notes\n"),
        right: (d) => writeFileSync(join(d, "notes.md"), "right's notes\n"),
        "again-a": (d) => writeFileSync(join(d, "notes.md"), "one way\n"),
        "again-b": (d) => writeFileSync(join(d, "notes.md"), "another way\n"),
        [INTEGRATE]: (d) => writeFileSync(join(d, "notes.md"), "both halves\n")
      },
      hold: ["left", "right", "again-a", "again-b"]
    });
    const checks = watchCheck();
    const result = await runSocietyTask({ taskId: "two-waves", goal: GOAL, workdir: dir }, { runner: probe.runner, provider: planner([LEFT, RIGHT, AGAIN_A, AGAIN_B]), config: TWO_REWRITE });
    expect(probe.mostAtOnce()).toBe(2);
    // Core's record: notes.md conflicted in wave 0 and again in wave 1, and the integrating run wrote it.
    expect(checks.map((call) => flagsOf(call.input))).toEqual([[[0, "notes.md", undefined, undefined, true], [1, "notes.md", undefined, undefined, true]]]);
    const reason = "the task names no required outputs, and the integrating step settled every path held back as a conflict: notes.md";
    expect(result.societyWork?.completionCheck).toStrictEqual({ passed: true, reason });
    expect(result.societyWork?.workDirectory?.conflicts.map((conflict) => [conflict.waveIndex, conflict.path, conflict.resolved])).toEqual([[0, "notes.md", true], [1, "notes.md", true]]);
    expect({ status: result.status, error: result.error }).toStrictEqual({ status: "completed", error: undefined });
    expect(result.societyWork?.conflictsSettledWithoutCheck).toBe(2);
    const kept = result.societyWork?.workDirectory?.conflictsDirectory;
    expect(folderLines(result.output)).toEqual([
      `${FOLDER_LINE}${kept}, by wave (wave-0 first) and then by part: 1 path had differing versions from members (notes.md), ` +
        "and the integrating step settled it; the task names no required outputs to check it against."
    ]);
  }, 20_000);

  it("a seed file that cannot be written into the task's workdir fails the run before any member runs or core is called", async () => {
    vi.mocked(runSociety).mockClear();
    const dir = scratch();
    const outside = `${basename(dir)}-outside.txt`;
    const probe = workingRunner();
    const result = await runSocietyTask(
      { taskId: "seed-fails", goal: GOAL, workdir: dir, seedFiles: [{ path: `../${outside}`, contents: "out of bounds\n" }] },
      { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO }
    );
    expect({ status: result.status, error: result.error, output: result.output, turns: result.turns }).toStrictEqual({
      status: "failed", error: "workspace seeding failed", output: "", turns: 0
    });
    expect(result.societyMemberRuns).toEqual([]);
    expect(probe.tasks).toEqual([]);
    expect(vi.mocked(runSociety)).not.toHaveBeenCalled();
    // The path outside the workdir was refused, and no folder was made beside the workdir.
    expect(existsSync(join(dirname(dir), outside))).toBe(false);
    expect(existsSync(`${dir}.society`)).toBe(false);
  }, 20_000);

  it("the task's required outputs are the completion check: a missing file sends the part that names it to one fix round, and the run completes once it is written", async () => {
    const dir = scratch();
    const probe = workingRunner({
      work: { report: (d, task) => { if (isFixCall(task)) writeFileSync(join(d, "report.md"), "# Notes\n"); } }
    });
    const result = await runSocietyTask(
      { taskId: "required", goal: GOAL, workdir: dir, requiredOutputs: ["report.md"] },
      { runner: probe.runner, provider: planner([LEFT, REPORT]), config: TWO }
    );
    expect(result.status).toBe("completed");
    expect(readFileSync(join(dir, "report.md"), "utf8")).toBe("# Notes\n");
    expect(result.societyWork?.completionCheck).toStrictEqual({ passed: true });
    expect(result.societyWork?.fixRound).toMatchObject({ outcome: "ran", parts: [{ subtaskId: "report", fixed: true }], checkPassed: true });
    // The fix call ran in the task's workdir and was told which file is missing.
    const fixes = probe.tasks.filter(isFixCall);
    expect(fixes.map((task) => [subtaskOf(task), task.workdir])).toEqual([["report", dir]]);
    expect(fixes[0]!.goal).toContain("report.md");
    // No integrating run (the verifier-only default): the verifier checked the required outputs before and after the
    // fix, listing only the workdir itself, where report.md is.
    expect(probe.tasks.filter((task) => !["left", "report"].includes(subtaskOf(task)))).toEqual([]);
    expect(result.societyTelemetry?.integrator).toMatchObject({ integratorMode: "verifier-only", integratorVerifyCalls: 2, integratorRewriteCalls: 0 });
    expect(result.societyWork?.integration).toMatchObject({ outcome: "integrated", mode: "verifier-only", verifierInputPaths: ["."] });
  }, 20_000);

  it("a wave core cannot copy runs one member at a time, and the result says why", async () => {
    // The workdir does not exist, so core cannot snapshot it; the fake runner writes nothing there.
    const missing = join(scratch(), "missing");
    const probe = workingRunner();
    const result = await runSocietyTask({ taskId: "no-copy", goal: GOAL, workdir: missing }, { runner: probe.runner, provider: planner([LEFT, RIGHT]), config: TWO });
    expect(result.societyWidth).toStrictEqual({ asked: 2, ran: 2 });
    expect(result.societyWork?.workDirectory?.sequentialWaves).toEqual([{ waveIndex: 0, reason: expect.stringContaining("one at a time") }]);
    expect(probe.tasks.filter((task) => ["left", "right"].includes(subtaskOf(task))).map((task) => task.workdir)).toEqual([missing, missing]);
  }, 20_000);
});

describe("createHarnessAgent: a host sandbox keeps its members one at a time, with a task workdir too", () => {
  it("a flat society with a sandboxFor and a task workdir runs its members one at a time at a width of 3, and says why", async () => {
    // Each member's workdir goes under a root of this test's own in the repository's .omega/tmp (git ignores it).
    const scratchBase = fileURLToPath(new URL("../../../../.omega/tmp/", import.meta.url));
    mkdirSync(scratchBase, { recursive: true });
    const workdirRoot = mkdtempSync(join(scratchBase, "harness-member-dirs-"));
    try {
      const sandboxFor = (_task: unknown, root: string) => new LocalSandbox({ mode: "local", root, inheritEnv: true, tempDirectory: "shared" });
      const result = await createHarnessAgent({
        profile: { ...leanProfile(), society: { maxConcurrentSubtasks: 3 } },
        provider: planner([LEFT, RIGHT]),
        sandboxFor,
        workdirRoot
      }).runTask({ taskId: "host-sandbox-workdir", goal: GOAL, workdir: join(workdirRoot, "task") });
      expect(result.societyWidth).toStrictEqual({ asked: 3, ran: 1, reason: "sharedWorkdir" });
      expect(result).not.toHaveProperty("societyWork");
    } finally {
      rmSync(workdirRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// WIDTH-1 PIN, in the style of the r5 pin file (runtime-unwritten-implementation-other-turns.test.ts): each case runs a
// society with a task workdir, seed files, tools, turns and metadata, and puts in canonical form (the workdir's path,
// functions, signals, the provider, generated ids and times replaced by placeholders) each member task (taskId, goal,
// workdir, seedFiles, maxTurns, sessionId, allowedTools, metadata), the arguments runSociety receives, the planner's
// requests, where each member started and the result without its transcript and clock. Each form is hashed. Each case
// runs twice first, and must not change between the two runs; the hashes must equal the ones captured at the base,
// before members got copies of the task's workdir.
//
// runSociety's options also carry both society planes passed off (core turns society learning and the capability plane
// on by default; the harness, an ablation surface, passes `{ enabled: false }` for each). Those two options are checked
// to be exactly that, and the rest of runSociety's arguments are hashed without them, so every other argument is still
// held to the base hash.
//
// The words of core's SHARED MEMORY RECALL block in a member's goal are put in order: core orders recalled items of
// equal score by their memory ids, which are random, so a part that depends on two others gets their results in
// either order (seen at the base). What is recalled is still pinned; only its order is not.
// ---------------------------------------------------------------------------------------------------------------------

const GATHER = {
  id: "gather", objective: "List the date formats the log files use", role: "explore",
  owner: "harness:researcher", dependsOn: [], successCriterion: "every format listed"
};
const BUILD = {
  id: "build", objective: "Write parseDate for ISO 8601 and RFC 2822 dates", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "parseDate written"
};
const CHECK = {
  id: "check", objective: "Check parseDate against every listed format", role: "review",
  owner: "harness:critic", dependsOn: ["gather", "build"], successCriterion: "every format parsed"
};
const PIN_GOAL = "Support the date formats in our logs: list them, write parseDate and check it";

const GENERATED_ID = /\b(?:[a-z][a-z0-9-]*_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|(?<![0-9A-Za-z])[0-9a-f]{16,}(?![0-9A-Za-z])/g;
const ISO_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
/** Core's shared-memory recall block in a member's goal: its heading and the recalled text, up to the next block. */
const MEMORY_RECALL = /SHARED MEMORY RECALL:\n([\s\S]*?)(?=\n\n|$)/g;

/** The value with the workdir's path, functions, signals, the provider, generated ids and times replaced; key order kept. */
function canonical(value: unknown, workdir: string, provider: unknown, path = new WeakSet<object>()): unknown {
  if (value === provider) return "<provider>";
  if (typeof value === "string") {
    return value.split(workdir).join("<workdir>").replace(GENERATED_ID, "<id>").replace(ISO_TIME, "<time>")
      .replace(MEMORY_RECALL, (_block, recalled: string) => `SHARED MEMORY RECALL:\n${recalled.split(/\s+/).filter((word) => word.length > 0).sort().join(" ")}`);
  }
  if (typeof value === "function") return "<function>";
  if (value === null || typeof value !== "object") return value;
  if (value instanceof AbortSignal) return "<signal>";
  if (path.has(value)) return "<cycle>";
  path.add(value);
  const out = Array.isArray(value)
    ? value.map((item) => canonical(item, workdir, provider, path))
    : Object.fromEntries(Object.entries(value).map(([name, item]) => [name, canonical(item, workdir, provider, path)]));
  path.delete(value);
  return out;
}

/** One society run's canonical forms: each label with the first 16 hex characters of its sha256, and each form's text. */
async function pinnedRun(config: SocietyConfig, membersShareWorkspace: boolean): Promise<{ readonly hashes: string[]; readonly texts: Map<string, string> }> {
  vi.mocked(runSociety).mockClear();
  const dir = scratch();
  const seen: string[] = [];
  const provider = planner([GATHER, BUILD, CHECK], seen);
  const probe = workingRunner();
  const task: AgentTaskInput = {
    taskId: "pin", goal: PIN_GOAL, workdir: dir, seedFiles: [SEED], allowedTools: ["read_file", "write_file"], maxTurns: 7,
    metadata: { run: "pin" }
  };
  const result = await runSocietyTask(task, { runner: probe.runner, provider, config, ...(membersShareWorkspace ? { membersShareWorkspace: true } : {}) });
  const calls = vi.mocked(runSociety).mock.calls;
  expect(calls).toHaveLength(1);
  const [goal, candidates, policy, given] = calls[0]!;
  // Both society planes passed off; every other option is hashed below, held to the base.
  const { capabilityPlane, societyLearning, ...options } = (given ?? {}) as Record<string, unknown>;
  expect(capabilityPlane).toStrictEqual({ enabled: false });
  expect(societyLearning).toStrictEqual({ enabled: false });
  const form = (value: unknown): string => JSON.stringify(canonical(value, dir, provider));
  const { transcriptRef: _transcript, startedAtMs: _started, endedAtMs: _ended, ...recorded } = result;
  const forms: (readonly [string, string])[] = [
    ...probe.tasks.map((member, index) => [`task ${index}`, form({
      taskId: member.taskId, goal: member.goal, workdir: member.workdir, seedFiles: member.seedFiles, maxTurns: member.maxTurns,
      sessionId: member.sessionId, allowedTools: member.allowedTools, metadata: member.metadata
    })] as const),
    ["runSociety", form({ goal, candidates, policy, options })],
    ["planner", form(seen)],
    ["started", form(probe.started)],
    ["result", form(recorded)]
  ];
  return {
    hashes: forms.map(([label, text]) => `${label} ${createHash("sha256").update(text).digest("hex").slice(0, 16)}`),
    texts: new Map(forms)
  };
}

// askMember false: the pins are of a run with no ask, as these were captured (members are offered ask_member by default).
const PIN_CASES: Readonly<Record<string, readonly [SocietyConfig, boolean]>> = {
  "a task workdir, width unset": [{ askMember: false }, false],
  "a task workdir, width 1": [{ maxConcurrentSubtasks: 1, askMember: false }, false],
  "a task workdir in a workspace the caller declares shared, width 3": [{ maxConcurrentSubtasks: 3, askMember: false }, true]
};

/** Captured at the base, before members got copies of the task's workdir (printed by this test with no values pinned). The
 * runSociety hash is of its arguments without the two society-plane options, which the base did not pass. The planner hash
 * is of the base's planner requests plus the two goal-size rules core's planner prompt gained in #169; every
 * other line of those requests, and every other hash, is the base's. */
const PINNED: Readonly<Record<string, readonly string[]>> = {
  "a task workdir, width unset": [
    "task 0 d07025b481eee41c", "task 1 9b604f6c62a61d48", "task 2 0a44fed2f7afabf0", "runSociety d147aaec07d2068f",
    "planner 5ff13badf5e2066a", "started abd6a3dbadf44f07", "result 4d55fa0b254fcd35"
  ],
  "a task workdir, width 1": [
    "task 0 d07025b481eee41c", "task 1 9b604f6c62a61d48", "task 2 0a44fed2f7afabf0", "runSociety 3d5f6d5b0c622484",
    "planner 5ff13badf5e2066a", "started abd6a3dbadf44f07", "result 85f73fb2fbb99118"
  ],
  "a task workdir in a workspace the caller declares shared, width 3": [
    "task 0 d07025b481eee41c", "task 1 9b604f6c62a61d48", "task 2 0a44fed2f7afabf0", "runSociety 3d5f6d5b0c622484",
    "planner 5ff13badf5e2066a", "started abd6a3dbadf44f07", "result 238b28b59917216c"
  ]
};

describe("at a width of 1, or held at 1, every member task and the result are as they were, and runSociety's arguments are as they were plus both society planes passed off", () => {
  it.each(Object.keys(PIN_CASES))("%s", async (name) => {
    const [config, membersShareWorkspace] = PIN_CASES[name]!;
    const { hashes: first, texts } = await pinnedRun(config, membersShareWorkspace);
    const { hashes: again, texts: againTexts } = await pinnedRun(config, membersShareWorkspace);
    // A form that changed between the two runs is printed in full, both times.
    for (const [label, text] of texts) if (againTexts.get(label) !== text) console.log(`UNSTABLE ${label}:\n${text}\n--- again:\n${againTexts.get(label)}`);
    expect(again).toEqual(first);
    const capture = `PINNED ${JSON.stringify(name)}: ${JSON.stringify(first)},`;
    if (JSON.stringify(first) !== JSON.stringify(PINNED[name])) console.log(capture);
    expect(first, capture).toEqual(PINNED[name]);
  }, 20_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// A CHAIN WITH NO REASON: the planner answers a chain (each step needs the one before it) and gives no chainReason. At a
// width above 1 with a task workdir and `society.requireChainReason: false` it runs as a team: each step on its own member,
// in chain order, in the task's workdir (a wave of one part works there itself), the planner's chain is the plan that
// runs, and core records the plan's shape as a chain with no reason. By default (core's requireChainReason, on above a
// width of 1) core does not accept such a chain and runs its own fallback lanes instead, and says why.
// ---------------------------------------------------------------------------------------------------------------------

/** Three steps, each needing the one before it, each owned by a different member of the default roster. */
const FIND = {
  id: "find", objective: "Find the cause of the failing import in build.log", role: "explore",
  owner: "harness:researcher", dependsOn: [], successCriterion: "the cause is named"
};
const FIX = {
  id: "fix", objective: "Fix the import the cause points to", role: "implement",
  owner: "harness:implementer", dependsOn: ["find"], successCriterion: "the import resolves"
};
const REVIEW = {
  id: "review", objective: "Review the fix against build.log", role: "review",
  owner: "harness:critic", dependsOn: ["fix"], successCriterion: "one review of the fix"
};
const CHAIN = [FIND, FIX, REVIEW] as const;
const CHAIN_GOAL = "Find why the build fails, fix it and review the fix";

describe("a chain the planner gives without its reason, at a width of 3 with a task workdir and society.requireChainReason false", () => {
  it("runs as a team: each step on its own member, in chain order, the planner's chain is the plan that ran, and core records a chain with no reason", async () => {
    vi.mocked(runSociety).mockClear();
    const dir = scratch();
    const probe = workingRunner();
    const result = await runSocietyTask(
      { taskId: "chain", goal: CHAIN_GOAL, workdir: dir },
      { runner: probe.runner, provider: planner(CHAIN), config: { maxConcurrentSubtasks: 3, requireChainReason: false } }
    );
    // Each step ran once, on the member the planner named for it, in chain order, in the task's workdir.
    const steps = probe.tasks.filter((task) => subtaskOf(task) !== INTEGRATE);
    expect(steps.map((task) => [subtaskOf(task), task.metadata?.["societyMember"], task.workdir])).toEqual([
      ["find", "harness:researcher", dir],
      ["fix", "harness:implementer", dir],
      ["review", "harness:critic", dir]
    ]);
    // Each step after the first is given the answer of the step before it.
    expect(steps[1]!.goal).toContain("find done");
    expect(steps[2]!.goal).toContain("fix done");
    // The planner's chain is the plan that ran, not the fallback lanes.
    const core = coreResultOf(result);
    expect(core.planSubstituted).toBeUndefined();
    expect(core.dispatchedSubtasks.map((subtask) => subtask.objective)).toEqual(CHAIN.map((subtask) => subtask.objective));
    const codes = (core.decompositionDiagnostics ?? []).map((diagnostic) => diagnostic.code as string);
    expect(codes).not.toContain("chain-without-reason");
    expect(codes).not.toContain("decomposition-substituted");
    // Core records the plan's shape as a chain with no reason, and the result carries it.
    expect(core.planShape).toStrictEqual({ shape: "chain" });
    expect(result.societyWork?.planShape).toStrictEqual({ shape: "chain" });
    expect({ status: result.status, error: result.error, societyWidth: result.societyWidth })
      .toStrictEqual({ status: "completed", error: undefined, societyWidth: { asked: 3, ran: 3 } });
    // The harness passes the opt-out to core (core's default is on above width 1).
    expect(vi.mocked(runSociety).mock.calls).toHaveLength(1);
    expect(vi.mocked(runSociety).mock.calls[0]?.[3]?.requireChainReason).toBe(false);
  }, 20_000);
});

describe("a chain the planner gives without its reason, at a width of 3 with a task workdir and no option set", () => {
  it("core's defaults apply: runSociety gets neither askMember nor requireChainReason, the chain is not accepted, core's fallback lanes run, and core says why", async () => {
    vi.mocked(runSociety).mockClear();
    const dir = scratch();
    const probe = workingRunner();
    const result = await runSocietyTask(
      { taskId: "chain-default", goal: CHAIN_GOAL, workdir: dir },
      { runner: probe.runner, provider: planner(CHAIN), config: { maxConcurrentSubtasks: 3 } }
    );
    expect(vi.mocked(runSociety).mock.calls).toHaveLength(1);
    const options = vi.mocked(runSociety).mock.calls[0]?.[3] ?? {};
    expect(Object.keys(options)).not.toContain("askMember");
    expect(Object.keys(options)).not.toContain("requireChainReason");
    // The planner's chain is not the plan that ran: core's fallback lanes ran, and its diagnostics say why.
    const core = coreResultOf(result);
    expect(core.planSubstituted).toBe(true);
    const codes = (core.decompositionDiagnostics ?? []).map((diagnostic) => diagnostic.code as string);
    expect(codes).toContain("chain-without-reason");
    expect(codes).toContain("decomposition-substituted");
    expect(probe.tasks.map((task) => subtaskOf(task))).not.toContain("find");
    // The run is not failed for it: the team did the task on the fallback lanes, and the record keeps that it did not split it.
    expect(result.societyWork?.planSubstituted).toBe(true);
    expect(result.status).not.toBe("failed");
  }, 20_000);
});
