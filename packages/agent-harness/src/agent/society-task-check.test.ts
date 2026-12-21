// A task's own completion check (AgentTaskInput.completionCheck) on the team route, through createHarnessAgent with a society
// profile: the single route's one repair, as core's one fix round, at a width of 3 (members in copies of the workdir, an
// integrating run) and at a width of 1 (no copies, no integrating run):
//   (t1) the check names a failing part: only that part's member gets ONE fix call; the parts are integrated again and the
//        check runs once more; it passes and the run completes;
//   (t2) the check names no part: every part gets the fix call;
//   (t3) the check names an id the plan does not have: every part gets the fix call, and the receipt lists the unknown id;
//   (t4) after the fix round the integrating run runs again, and the check judges that run's answer;
//   (t5) the check fails again after the fix round: that verdict is final, the run fails with its reason, and no part got a
//        second fix call;
//   (t6) at a width of 1 the check applies the same way: a named part gets one fix call;
//   (t6b) at a width of 1 a check that still fails after the fix round ends the run failed, with its reason;
//   (t7) the check is given the plan's parts (each id with its objective) and the task's workdir; a check that passes
//        leaves the run completed, and `taskCheck` records one passing check;
//   (t8) a part that never finishes beside a check that still fails: the run's error names the part not done and keeps the
//        check's reason;
//   (t9) a check that throws has not passed, at a width of 1: the run fails with what it threw;
//   (t10) with no check the team runs as before: completed, no `taskCheck`;
//   (t11) two members change one path differently, the integrating run settles it, and the task's check fails: core
//         leaves the conflict open only because of that check, so the error is the check's, not an open conflict's.
// And the failure a person reads:
//   (u2) a team run whose check still fails after the fix round: `status` failed, `failureCode` task_check_failed, and
//        `error` is one sentence with the check's reason and what to do next, which the bench's failure report does not
//        file as an environment error;
//   (u2b) a team check that fails with no reason, at a width of 1: the sentence says it gave no reason, and still gives
//         the next step.
// (t4), (u2) and (t11) are about the integrating run's answer, so they set `integratorMode: "rewrite"`: under the
// verifier-only default a team has no integrating run, its answer is the parts joined, and no conflict is settled.
// Core's real society engine, file tools and sandboxes run; only the model is scripted: the planner gets the plan, the
// society's own calls (no tools) get "ok", the integrating run answers with its count, a member answers its part (and says
// "fixed" when its goal carries core's fix message). Every folder is under a temporary root of this test's own.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { classifyAttempt } from "../bench/failure-patterns.js";
import type { AttemptRecord } from "../bench/types.js";
import type { AgentTaskCompletionCheckContext, AgentTaskCompletionVerdict, AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { runSocietyTask } from "./society.js";
import { leanProfile, societyProfile, type HarnessProfile } from "./profiles.js";

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";
// How the goal of the run that integrates the members' merged work starts (society.ts, integratingGoal).
const INTEGRATING = "Integrate the work of a society of agents into one final answer";
// How core's fix call tells a part's owner that the check did not pass (society-runtime.ts, runFixRound's fixBlock).
const FIX_CALL = "THE COMPLETION CHECK DID NOT PASS";
const GOAL = "Write the meeting notes in parts";

interface Part {
  readonly id: string;
  readonly objective: string;
  readonly owner: string;
}
const PARTS: readonly Part[] = [
  { id: "agenda", objective: "Write the agenda to agenda.md", owner: "harness:researcher" },
  { id: "owners", objective: "Write the owners to owners.md", owner: "harness:implementer" },
  { id: "risks", objective: "Write the risks to risks.md", owner: "harness:critic" }
];

const textOf = (message: ModelRequest["messages"][number]): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/** The scripted team: it counts each part's member calls and fix calls, and the integrating runs. `silent` names a part whose member never answers. */
function teamModel(silent?: string) {
  const plan = JSON.stringify({
    mode: "society",
    rationale: "split the notes into parts",
    subtasks: PARTS.map((part) => ({
      id: part.id, objective: part.objective, role: "implement", owner: part.owner, dependsOn: [], successCriterion: `${part.id} written`
    }))
  });
  const fixCalls = new Map<string, number>();
  let integrations = 0;
  const model = functionModel({
    id: "society-task-check",
    respond: async (request: ModelRequest) => {
      if (request.messages.map(textOf).join("\n").includes(SOCIETY_PLANNER)) return plan;
      if ((request.tools ?? []).length === 0) return "ok";
      const asked = request.messages.filter((message) => message.role === "user").map(textOf).join("\n");
      if (asked.includes(INTEGRATING)) {
        integrations += 1;
        return `The notes are integrated (${integrations}).`;
      }
      const part = PARTS.find((candidate) => asked.includes(candidate.objective));
      if (part === undefined) return "ok";
      if (part.id === silent) return "";
      if (asked.includes(FIX_CALL)) {
        fixCalls.set(part.id, (fixCalls.get(part.id) ?? 0) + 1);
        return `The ${part.id} part is fixed.`;
      }
      return `The ${part.id} part is written.`;
    }
  });
  return { model, fixCalls: () => Object.fromEntries([...fixCalls].sort()), integrations: () => integrations };
}

/** A check that records what it is given and answers each verdict in turn (its last answer repeats). */
function scriptedCheck(...verdicts: AgentTaskCompletionVerdict[]) {
  const inputs: AgentTaskCompletionCheckContext[] = [];
  const check = async (input: AgentTaskCompletionCheckContext): Promise<AgentTaskCompletionVerdict> => {
    inputs.push(input);
    return verdicts[Math.min(inputs.length, verdicts.length) - 1]!;
  };
  return { check, inputs };
}

const PASS: AgentTaskCompletionVerdict = { passed: true };
const REASON = "The owners are not named.";
const fail = (failedParts?: readonly string[]): AgentTaskCompletionVerdict => ({
  passed: false, reason: REASON, ...(failedParts !== undefined ? { failedParts } : {})
});

/** A society profile whose components make no model calls of their own (the lean set), at `width` members at a time; `rewrite` sets the integrating run. */
const teamProfile = (width: number, rewrite = false): HarnessProfile =>
  societyProfile({ organs: leanProfile().organs, webSearch: false, society: { maxConcurrentSubtasks: width, ...(rewrite ? { integratorMode: "rewrite" as const } : {}) } });

const roots: string[] = [];
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "harness-society-task-check-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function run(width: number, check: ((input: AgentTaskCompletionCheckContext) => Promise<AgentTaskCompletionVerdict>) | undefined, taskId: string, silent?: string, rewrite = false) {
  const team = teamModel(silent);
  const root = scratch();
  const workdir = join(root, "given");
  mkdirSync(workdir);
  const result: AgentTaskResult = await createHarnessAgent({ profile: teamProfile(width, rewrite), provider: team.model, workdirRoot: root, sandboxKind: "local" })
    .runTask({ taskId, goal: GOAL, workdir, ...(check !== undefined ? { completionCheck: check } : {}) });
  return { result, team, workdir };
}

describe("createHarnessAgent with a society profile at a width of 3: the task's completion check gets core's one fix round", () => {
  it("(t1) a check that names a failing part sends only that part back once, and the run completes when it then passes", async () => {
    const check = scriptedCheck(fail(["owners"]), PASS);
    const { result, team } = await run(3, check.check, "named-part");
    expect(team.fixCalls()).toStrictEqual({ owners: 1 });
    expect(check.inputs).toHaveLength(2);
    expect(result.status, result.error).toBe("completed");
    expect(result.taskCheck).toStrictEqual({ status: "passed", checks: 2, repairs: 1 });
  }, 60_000);

  it("(t2) a check that names no part sends every part back once", async () => {
    const check = scriptedCheck(fail(), PASS);
    const { result, team } = await run(3, check.check, "no-part-named");
    expect(team.fixCalls()).toStrictEqual({ agenda: 1, owners: 1, risks: 1 });
    expect(result.status, result.error).toBe("completed");
  }, 60_000);

  it("(t3) a check that names an id the plan does not have sends every part back once, and the receipt lists the id", async () => {
    const check = scriptedCheck(fail(["minutes"]), PASS);
    const { result, team } = await run(3, check.check, "unknown-part");
    expect(team.fixCalls()).toStrictEqual({ agenda: 1, owners: 1, risks: 1 });
    expect(result.status, result.error).toBe("completed");
    expect(result.taskCheck).toMatchObject({ unknownParts: ["minutes"] });
  }, 60_000);

  it("(t4) after the fix round the parts are integrated again, and the check judges the new answer", async () => {
    const check = scriptedCheck(fail(["owners"]), PASS);
    const { team } = await run(3, check.check, "integrated-again", undefined, true);
    expect(team.integrations()).toBe(2);
    expect(check.inputs.map((input) => input.answer)).toStrictEqual([
      expect.stringContaining("The notes are integrated (1)."),
      expect.stringContaining("The notes are integrated (2).")
    ]);
  }, 60_000);

  it("(t5) a check that still fails after the fix round is final: the run fails with its reason, and no part is sent back twice", async () => {
    const check = scriptedCheck(fail(["owners", "risks"]));
    const { result, team } = await run(3, check.check, "final-verdict");
    expect(team.fixCalls()).toStrictEqual({ owners: 1, risks: 1 });
    expect(check.inputs).toHaveLength(2);
    expect(result.status).toBe("failed");
    expect(result.error).toContain(REASON);
    expect(result.taskCheck).toStrictEqual({ status: "failed", checks: 2, repairs: 1, reason: REASON });
  }, 60_000);

  it("(t7) the check is given the plan's parts and the task's workdir; a check that passes leaves the run completed", async () => {
    const check = scriptedCheck(PASS);
    const { result, workdir } = await run(3, check.check, "parts-given");
    expect(result.status, result.error).toBe("completed");
    expect(result.error).toBeUndefined();
    expect(check.inputs).toHaveLength(1);
    expect(check.inputs[0]?.workdir).toBe(workdir);
    expect(check.inputs[0]?.signal).toBeInstanceOf(AbortSignal);
    expect([...(check.inputs[0]?.parts ?? [])].sort((a, b) => a.id.localeCompare(b.id)))
      .toStrictEqual(PARTS.map((part) => ({ id: part.id, objective: part.objective })).sort((a, b) => a.id.localeCompare(b.id)));
    expect(result.taskCheck).toStrictEqual({ status: "passed", checks: 1, repairs: 0 });
  }, 60_000);

  it("(t8) a part that never finishes and a check that still fails: the error keeps both, the part not done and the check's reason", async () => {
    const check = scriptedCheck(fail());
    const { result } = await run(3, check.check, "not-done-and-check", "owners");
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/^Not done/);
    expect(result.error).toContain(REASON);
  }, 60_000);

  it("(t10) with no check the team runs as before: completed, with no taskCheck", async () => {
    const { result, team } = await run(3, undefined, "no-check");
    expect(result.status, result.error).toBe("completed");
    expect(team.fixCalls()).toStrictEqual({});
    expect(result.taskCheck).toBeUndefined();
  }, 60_000);
});

describe("createHarnessAgent with a society profile at a width of 1: the task's completion check applies the same way", () => {
  it("(t6) a named part gets one fix call, and the run completes when the check then passes", async () => {
    const check = scriptedCheck(fail(["agenda"]), PASS);
    const { result, team } = await run(1, check.check, "width-one");
    expect(team.fixCalls()).toStrictEqual({ agenda: 1 });
    expect(check.inputs).toHaveLength(2);
    expect(result.status, result.error).toBe("completed");
    expect(result.taskCheck).toStrictEqual({ status: "passed", checks: 2, repairs: 1 });
  }, 60_000);

  it("(t6b) a check that still fails after the fix round ends the run failed, with its reason", async () => {
    const check = scriptedCheck(fail(["agenda"]));
    const { result, team } = await run(1, check.check, "width-one-final");
    expect(team.fixCalls()).toStrictEqual({ agenda: 1 });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(REASON);
    expect(result.taskCheck).toStrictEqual({ status: "failed", checks: 2, repairs: 1, reason: REASON });
  }, 60_000);

  it("(t9) a check that throws has not passed: the run fails with what it threw", async () => {
    const check = async (): Promise<AgentTaskCompletionVerdict> => {
      throw new Error("the grader script is missing");
    };
    const { result } = await run(1, check, "width-one-throws");
    expect(result.status).toBe("failed");
    expect(result.error).toContain("the check threw: the grader script is missing");
    expect(result.taskCheck).toMatchObject({ status: "failed" });
  }, 60_000);
});

describe("what a person reads when a team's task check still fails", () => {
  it("(u2) status failed, failureCode task_check_failed, and one sentence with the check's reason and the next step", async () => {
    const check = scriptedCheck(fail(["owners"]));
    const { result } = await run(3, check.check, "user-visible-team", undefined, true);
    expect(result.status).toBe("failed");
    expect(result.failureCode).toBe("task_check_failed");
    expect(result.output).toContain("The notes are integrated (2).");
    expect(result.error).toBe(
      "The task's completion check did not pass after the team's one fix round: The owners are not named. " +
        "The team's answer is kept in output; fix what the check reports, then run the task again."
    );
    const record: AttemptRecord = {
      runId: "synthetic-run", benchId: "synthetic-bench", category: "smoke", taskId: result.taskId, trialIndex: 0,
      profileId: "society", model: "society-task-check", goal: GOAL, result,
      score: { pass: false, grader: "synthetic-grader", ...(result.error !== undefined ? { reason: result.error } : {}) }
    };
    const filed = classifyAttempt(record);
    expect(filed?.category).not.toBe("env_error");
    expect(filed?.excluded).toBe(false);
  }, 60_000);
});

describe("what a person reads when a team's task check fails with no reason", () => {
  it("(u2b) the sentence says the check gave no reason, and gives the next step", async () => {
    const check = scriptedCheck({ passed: false });
    const { result } = await run(1, check.check, "user-visible-team-no-reason");
    expect(result.status).toBe("failed");
    expect(result.failureCode).toBe("task_check_failed");
    expect(result.error).toBe(
      "The task's completion check did not pass after the team's one fix round, and it gave no reason. " +
        "The team's answer is kept in output; fix what the check reports, then run the task again."
    );
  }, 60_000);
});

describe("runSocietyTask with members in copies: a conflict the team settled, and a task check that fails", () => {
  it("(t11) the error is the check's, with failureCode task_check_failed, not an open conflict's", async () => {
    const root = scratch();
    const workdir = join(root, "given");
    mkdirSync(workdir);
    writeFileSync(join(workdir, "notes.md"), "wave start\n");
    const halves = [
      { id: "left", objective: "Write the first half of notes.md", role: "implement", owner: "harness:researcher", dependsOn: [], successCriterion: "notes.md written" },
      { id: "right", objective: "Write the second half of notes.md", role: "implement", owner: "harness:implementer", dependsOn: [], successCriterion: "notes.md written" }
    ];
    const plan = JSON.stringify({ mode: "society", rationale: "split the notes into halves", subtasks: halves });
    const planner = functionModel({
      id: "society-task-check-conflict",
      respond: (request: ModelRequest) => (request.messages.map(textOf).join("\n").includes(SOCIETY_PLANNER) ? plan : "ok")
    });
    let integrations = 0;
    // A member runner that writes in its task's workdir as the harness's runner does: each half writes notes.md its own
    // way (not on a fix call), and each integrating run writes it once more, differently each time.
    const runner = async (memberTask: AgentTaskInput): Promise<AgentTaskResult> => {
      const subtask = String(memberTask.metadata?.["subtaskId"]);
      const dir = memberTask.workdir!;
      if (subtask === "(integrate)") writeFileSync(join(dir, "notes.md"), `both halves (${(integrations += 1)})\n`);
      else if (!memberTask.goal.includes(FIX_CALL)) writeFileSync(join(dir, "notes.md"), `${subtask}'s notes\n`);
      return {
        taskId: memberTask.taskId, status: "completed", output: `${subtask} done`,
        turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1
      };
    };
    const check = scriptedCheck(fail());
    const result = await runSocietyTask(
      { taskId: "settled-but-check-fails", goal: GOAL, workdir, completionCheck: check.check },
      { runner, provider: planner, config: { maxConcurrentSubtasks: 2, maxWallClockMs: 60_000, perSubtaskMs: 2_000, integratorMode: "rewrite" } }
    );
    rmSync(`${workdir}.society`, { recursive: true, force: true });
    expect(check.inputs.length).toBeGreaterThan(0);
    expect(result.status).toBe("failed");
    expect(result.failureCode).toBe("task_check_failed");
    expect(result.error).toMatch(/^The task's completion check did not pass/);
    expect(result.error).toContain(REASON);
    expect(result.error).not.toContain("Members changed");
    expect(result.output).not.toContain("Members changed");
  }, 60_000);
});
