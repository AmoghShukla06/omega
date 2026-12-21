// A team task with no workdir, run through createHarnessAgent itself: the members must work in one task folder, as a
// single run works in the one it makes for itself. Before, each member run made an empty folder of its own, so a part
// could not read the file the part before it wrote, at any width. Now the society route makes ONE task folder, as a
// single run makes its own (`omega-harness-` under `workdirRoot`, else the OS temp directory), and gives it to the team:
//   - at a width of 1 the members share it: the part that depends on another reads the file that part wrote;
//   - at a width above 1, parts of one wave each work in core's copy of it and core merges the copies after the wave,
//     so the part that depends on both reads both files (`societyWork.workDirectory` says the copies were used);
//   - unchanged: a task with a workdir works in that folder and no other folder is made; a host `sandboxFor` still runs
//     its members one at a time and gets no task folder from the team; a single run still makes its own folder.
// Core's real society engine, the real file tools and real sandboxes run; only the model is scripted. Every folder is
// under a root of this test's own in the repository's .omega/tmp (git ignores it), removed after each test.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, societyProfile, type HarnessProfile, type SocietyConfig } from "./profiles.js";

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";
// How the goal of the run that integrates the members' merged work starts (society.ts, integratingGoal).
const INTEGRATING = "Integrate the work of a society of agents into one final answer";

/** One part of the plan, and the files its member writes and reads. */
interface Part {
  readonly id: string;
  readonly objective: string;
  readonly role: string;
  readonly owner: string;
  readonly dependsOn: readonly string[];
  readonly successCriterion: string;
  readonly writes?: { readonly path: string; readonly content: string };
  readonly reads?: readonly string[];
}

const NOTES = "Decided: ship the team folder on Friday";
const NOTES_GOAL = "Write the meeting notes and check them";
// Two parts, the second needing the first: core runs them one after the other.
const DRAFT: Part = {
  id: "draft", objective: "Write the meeting notes to notes.txt", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "notes.txt written",
  writes: { path: "notes.txt", content: NOTES }
};
const REVIEW: Part = {
  id: "review", objective: "Read notes.txt and check the decisions in it", role: "review",
  owner: "harness:critic", dependsOn: ["draft"], successCriterion: "every decision checked",
  reads: ["notes.txt"]
};

const LEFT_TEXT = "First half: agenda and owners";
const RIGHT_TEXT = "Second half: dates and risks";
// Two parts with no dependency between them (one wave), then a part that needs both (the next wave).
const LEFT: Part = {
  id: "left", objective: "Write the first half of the notes to left.txt", role: "implement",
  owner: "harness:researcher", dependsOn: [], successCriterion: "left.txt written",
  writes: { path: "left.txt", content: LEFT_TEXT }
};
const RIGHT: Part = {
  id: "right", objective: "Write the second half of the notes to right.txt", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "right.txt written",
  writes: { path: "right.txt", content: RIGHT_TEXT }
};
const JOIN: Part = {
  id: "join", objective: "Read left.txt and right.txt and check that the notes are whole", role: "review",
  owner: "harness:critic", dependsOn: ["left", "right"], successCriterion: "both halves checked",
  reads: ["left.txt", "right.txt"]
};

const textOf = (message: ModelRequest["messages"][number]): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/**
 * The scripted model of a team: the planner gets the plan; the society's own calls (no tools) get "ok"; the integrating
 * run answers at once; a member run calls the real file tools its part names (`file_write`, then `file_read` for each
 * path), and once their results are back, answers. `seen[part]` keeps the text of the tool results the part's member got.
 * A part is known by its objective in the member's goal, a part that depends on others first (its goal carries their
 * results, never their objectives).
 */
function teamModel(parts: readonly Part[]) {
  const plan = JSON.stringify({
    mode: "society",
    rationale: "split the notes into parts",
    subtasks: parts.map((part) => ({
      id: part.id, objective: part.objective, role: part.role, owner: part.owner,
      dependsOn: part.dependsOn, successCriterion: part.successCriterion
    }))
  });
  const dependentsFirst = [...parts].sort((a, b) => b.dependsOn.length - a.dependsOn.length);
  const seen: Record<string, string[]> = {};
  const provider = functionModel({
    id: "society-team-folder",
    respond: (request: ModelRequest) => {
      if (request.messages.map(textOf).join("\n").includes(SOCIETY_PLANNER)) return plan;
      if ((request.tools ?? []).length === 0) return "ok";
      const asked = request.messages.filter((message) => message.role === "user").map(textOf).join("\n");
      if (asked.includes(INTEGRATING)) return "The notes are integrated.";
      const part = dependentsFirst.find((candidate) => asked.includes(candidate.objective));
      if (part === undefined) return "ok";
      const results = request.messages.filter((message) => message.role === "tool").map(textOf);
      if (results.length > 0) {
        seen[part.id] = results;
        return `${part.id} done.`;
      }
      return {
        content: "",
        toolCalls: [
          ...(part.writes !== undefined
            ? [{ id: `${part.id}-write`, name: "file_write", arguments: { path: part.writes.path, content: part.writes.content } }]
            : []),
          ...(part.reads ?? []).map((path, index) => ({ id: `${part.id}-read-${index}`, name: "file_read", arguments: { path } }))
        ]
      };
    }
  });
  return { provider, seen };
}

/** A society profile whose components make no model calls of their own (the lean set), so only the team's calls are scripted. */
const teamProfile = (society: SocietyConfig = {}): HarnessProfile =>
  societyProfile({ organs: leanProfile().organs, webSearch: false, society });

/** The task folders a run made under `root`: `omega-harness-` and the random part, not the `.society`/`.audit` folders beside one. */
const TASK_FOLDER = /^omega-harness-[A-Za-z0-9]+$/;
const taskFolders = (root: string): string[] => readdirSync(root).filter((name) => TASK_FOLDER.test(name));

const SCRATCH_BASE = fileURLToPath(new URL("../../../../.omega/tmp/", import.meta.url));
const roots: string[] = [];
function scratch(): string {
  mkdirSync(SCRATCH_BASE, { recursive: true });
  const root = mkdtempSync(join(SCRATCH_BASE, "harness-team-folder-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("createHarnessAgent: a team task with no workdir gets one task folder, which its members share", () => {
  it("at a width of 1, the part that depends on another reads the file that part wrote, in the one task folder, kept after the run", async () => {
    const root = scratch();
    const model = teamModel([DRAFT, REVIEW]);
    const result = await createHarnessAgent({ profile: teamProfile(), provider: model.provider, workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "team-folder-width-1", goal: NOTES_GOAL });
    // What the reviewing member's file_read returned: the notes the drafting member wrote.
    expect(model.seen["review"]).toEqual([expect.stringContaining(NOTES)]);
    expect(result.status).toBe("completed");
    const folders = taskFolders(root);
    expect(folders).toHaveLength(1);
    expect(readFileSync(join(root, folders[0]!, "notes.txt"), "utf8")).toContain(NOTES);
    expect(result.artifacts.map((artifact) => artifact.path)).toContain("notes.txt");
    expect(result).not.toHaveProperty("societyWork");
  }, 60_000);

  it("at a width of 3, two parts work at the same time in core's copies, the copies are merged, and the part that needs both reads both files", async () => {
    const root = scratch();
    const model = teamModel([LEFT, RIGHT, JOIN]);
    const result = await createHarnessAgent({ profile: teamProfile({ maxConcurrentSubtasks: 3 }), provider: model.provider, workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "team-folder-width-3", goal: NOTES_GOAL });
    const joined = (model.seen["join"] ?? []).join("\n");
    expect(joined).toContain(LEFT_TEXT);
    expect(joined).toContain(RIGHT_TEXT);
    expect({ societyWidth: result.societyWidth, status: result.status, error: result.error })
      .toStrictEqual({ societyWidth: { asked: 3, ran: 3 }, status: "completed", error: undefined });
    expect(result.societyWork?.workDirectory).toBeDefined();
    const folders = taskFolders(root);
    expect(folders).toHaveLength(1);
    expect(readFileSync(join(root, folders[0]!, "left.txt"), "utf8")).toContain(LEFT_TEXT);
    expect(readFileSync(join(root, folders[0]!, "right.txt"), "utf8")).toContain(RIGHT_TEXT);
  }, 60_000);
});

describe("createHarnessAgent: what a team task folder does not change", () => {
  it("a team task with a workdir works in that folder, and no other task folder is made", async () => {
    const root = scratch();
    const given = join(root, "given");
    const model = teamModel([DRAFT, REVIEW]);
    const result = await createHarnessAgent({ profile: teamProfile(), provider: model.provider, workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "team-given-workdir", goal: NOTES_GOAL, workdir: given });
    expect(model.seen["review"]).toEqual([expect.stringContaining(NOTES)]);
    expect(result.status).toBe("completed");
    expect(readFileSync(join(given, "notes.txt"), "utf8")).toContain(NOTES);
    expect(taskFolders(root)).toEqual([]);
  }, 60_000);

  it("a team with a host sandbox and no workdir still runs one member at a time at a width of 3, says why, and its members get no task folder from the team", async () => {
    const root = scratch();
    const handed: (string | undefined)[] = [];
    const sandboxFor = (task: AgentTaskInput, workdir: string) => {
      handed.push(task.workdir);
      return new LocalSandbox({ mode: "local", root: workdir, inheritEnv: true, tempDirectory: "shared" });
    };
    const model = teamModel([DRAFT, REVIEW]);
    const result = await createHarnessAgent({ profile: teamProfile({ maxConcurrentSubtasks: 3 }), provider: model.provider, sandboxFor, workdirRoot: root })
      .runTask({ taskId: "team-host-sandbox", goal: NOTES_GOAL });
    expect(result.societyWidth).toStrictEqual({ asked: 3, ran: 1, reason: "sharedWorkdir" });
    expect(result).not.toHaveProperty("societyWork");
    expect(handed).toEqual([undefined, undefined]);
  }, 60_000);

  it("a single run with no workdir still makes its own task folder under the root, keeps it, and lists what it wrote", async () => {
    const root = scratch();
    const provider = functionModel({
      id: "single-run",
      respond: (request: ModelRequest) => request.messages.some((message) => message.role === "tool")
        ? "notes.txt written."
        : { content: "", toolCalls: [{ id: "single-write", name: "file_write", arguments: { path: "notes.txt", content: NOTES } }] }
    });
    const result = await createHarnessAgent({ profile: leanProfile({ webSearch: false }), provider, workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "single-run", goal: "Write the meeting notes to notes.txt" });
    expect(result.status).toBe("completed");
    const folders = taskFolders(root);
    expect(folders).toHaveLength(1);
    expect(readFileSync(join(root, folders[0]!, "notes.txt"), "utf8")).toContain(NOTES);
    expect(result.artifacts.map((artifact) => artifact.path)).toContain("notes.txt");
  }, 60_000);
});
