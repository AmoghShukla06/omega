// Parts the caller gives a team (SocietyConfig.parts), through createHarnessAgent itself:
//   - ten parts at a width of three: the planner is never asked, each part runs as one member run that is given its goal,
//     and no more than three members run at once;
//   - a part's owner, a member of the team, runs that part;
//   - an empty list, a part with no goal, two parts with one goal, an owner who is not a member, and more parts than
//     core's default maxSubtaskRuns of 20 fail the task with a RangeError before the society plans or calls a model.
// Core's real society engine, the real file tools and real sandboxes run; only the model is scripted. Every folder is under
// a temporary root of this test's own, removed after each test.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, societyProfile, type HarnessProfile, type SocietyConfig } from "./profiles.js";

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";
// How the goal of the run that integrates the members' merged work starts (society.ts, integratingGoal).
const INTEGRATING = "Integrate the work of a society of agents into one final answer";
const GOAL = "Implement the ten functions";
const PART_COUNT = 10;
const PART_IDS = Array.from({ length: PART_COUNT }, (_, index) => `part-${index + 1}`);
const PARTS = Array.from({ length: PART_COUNT }, (_, index) => {
  const nn = String(index + 1).padStart(2, "0");
  return { goal: `Implement f_${nn} in part_${nn}.py so that it meets its docstring` };
});
const MEMBERS = ["harness:researcher", "harness:implementer", "harness:critic"] as const;

const textOf = (message: ModelRequest["messages"][number]): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/**
 * The scripted model of a team. Asked to plan, it plans two parts of its own, so a run that asks it does not run the
 * caller's parts. The society's own calls (no tools) get "ok"; the integrating run and every member run answer at once,
 * with no tool call, a member after a short wait so that members at the same time overlap. `calls` counts every
 * request, `plannerCalls` the planner's, and `memberGoals` keeps what each member request was asked.
 */
function teamModel() {
  const plan = JSON.stringify({
    mode: "society",
    rationale: "two parts of the planner's own",
    subtasks: ["planned-1", "planned-2"].map((id) => ({
      id, objective: `Do ${id} of the work`, role: "implement", dependsOn: [], successCriterion: `${id} done`
    }))
  });
  const seen = { calls: 0, plannerCalls: 0, memberGoals: [] as string[] };
  const provider = functionModel({
    id: "society-given-parts",
    respond: async (request: ModelRequest) => {
      seen.calls += 1;
      if (request.messages.map(textOf).join("\n").includes(SOCIETY_PLANNER)) {
        seen.plannerCalls += 1;
        return plan;
      }
      if ((request.tools ?? []).length === 0) return "ok";
      const asked = request.messages.filter((message) => message.role === "user").map(textOf).join("\n");
      if (asked.includes(INTEGRATING)) return "The functions are integrated.";
      seen.memberGoals.push(asked);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return "The part is written.";
    }
  });
  return { provider, seen };
}

/** A society profile whose components make no model calls of their own (the lean set), at a width of three. */
const teamProfile = (society: SocietyConfig = {}): HarnessProfile =>
  societyProfile({ organs: leanProfile().organs, webSearch: false, society: { maxConcurrentSubtasks: 3, ...society } });

/** The member runs of the caller's parts (the integrating run is not a part). */
const partRuns = (result: AgentTaskResult) =>
  (result.societyMemberRuns ?? []).filter((row) => PART_IDS.includes(row.subtaskId));

/** The most part runs that were running at one time, from their rows' start and end times. */
function mostInFlight(rows: readonly { readonly startedAtMs: number; readonly endedAtMs: number }[]): number {
  return Math.max(0, ...rows.map((row) => rows.filter((other) => other.startedAtMs <= row.startedAtMs && row.startedAtMs < other.endedAtMs).length));
}

const roots: string[] = [];
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "harness-given-parts-"));
  roots.push(root);
  return root;
}
/** A folder the caller gives as the task's workdir, under `root`, so core's folder beside it is under `root` too. */
function givenWorkdir(root: string): string {
  const workdir = join(root, "given");
  mkdirSync(workdir);
  return workdir;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("createHarnessAgent: SocietyConfig.parts runs the caller's parts without the planner", () => {
  it("ten parts at a width of three: no planner call, one member run per part with its goal, at most three at once", async () => {
    const root = scratch();
    const model = teamModel();
    const result = await createHarnessAgent({ profile: teamProfile({ parts: PARTS }), provider: model.provider, workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "given-parts", goal: GOAL, workdir: givenWorkdir(root) });
    const runs = partRuns(result);
    expect({
      status: result.status,
      plannerCalls: model.seen.plannerCalls,
      parts: runs.map((row) => row.subtaskId).sort(),
      partsWithTheirGoal: PARTS.filter((part) => model.seen.memberGoals.some((asked) => asked.includes(part.goal))).length
    }).toStrictEqual({ status: "completed", plannerCalls: 0, parts: [...PART_IDS].sort(), partsWithTheirGoal: PART_COUNT });
    expect(result.societyWidth?.ran).toBe(3);
    expect(mostInFlight(runs)).toBeGreaterThan(1);
    expect(mostInFlight(runs)).toBeLessThanOrEqual(3);
  }, 180_000);

  it("a part's owner, a member of the team, runs that part", async () => {
    const root = scratch();
    const model = teamModel();
    const parts = [{ goal: PARTS[0]!.goal, owner: "harness:critic" }, { goal: PARTS[1]!.goal, owner: "harness:researcher" }];
    const result = await createHarnessAgent({ profile: teamProfile({ parts }), provider: model.provider, workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "given-owners", goal: GOAL, workdir: givenWorkdir(root) });
    const owners = Object.fromEntries(partRuns(result).map((row) => [row.subtaskId, row.memberId]));
    expect({ status: result.status, plannerCalls: model.seen.plannerCalls, owners })
      .toStrictEqual({ status: "completed", plannerCalls: 0, owners: { "part-1": "harness:critic", "part-2": "harness:researcher" } });
  }, 180_000);

  const tooMany = Array.from({ length: 21 }, (_, index) => ({ goal: `Write section ${index + 1} of the handbook` }));
  it.each([
    ["an empty list", {}, [], "parts must list at least one part."],
    ["a part with no goal", {}, [{ goal: "  " }], "Part 1 of parts has no goal."],
    ["two parts with one goal", {}, [{ goal: "Write a.md" }, { goal: "write A.md" }], "Parts 1 and 2 of parts have the same goal."],
    ["an owner who is not a member", {}, [{ goal: "Write a.md", owner: "harness:nobody" }],
      `Part 1 of parts names the owner harness:nobody, who is not a member of the team (${MEMBERS.join(", ")}).`],
    ["21 parts, more than core's default maxSubtaskRuns", {}, tooMany, "parts lists 21 parts, more than maxSubtaskRuns (20)."]
  ] as const)("%s fails the task with a RangeError before the society plans", async (_label, config, parts, message) => {
    const root = scratch();
    const model = teamModel();
    const error = await createHarnessAgent({ profile: teamProfile({ ...config, parts }), provider: model.provider, workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "given-refused", goal: GOAL, workdir: givenWorkdir(root) })
      .then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe(message);
    // Checked before the society plans: no model call was made.
    expect(model.seen.calls).toBe(0);
  });

  it("a part that is not an object fails the task with a RangeError before the society plans", async () => {
    const root = scratch();
    const model = teamModel();
    // A JavaScript caller can put null in the list; the types do not let a TypeScript caller.
    const parts = [{ goal: "Write a.md" }, null] as unknown as SocietyConfig["parts"];
    const error = await createHarnessAgent({ profile: teamProfile({ parts }), provider: model.provider, workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "given-null", goal: GOAL, workdir: givenWorkdir(root) })
      .then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe("Part 2 of parts has no goal.");
    expect(model.seen.calls).toBe(0);
  });
});
