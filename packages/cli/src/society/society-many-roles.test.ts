/**
 * More named roles than the default five members: every role is seated, every planned part runs, and the members take
 * turns within the run's width. Before, a sixth role ended the run with "flat role phase exceeds spanOfControl".
 */
import { SOCIETY_GOAL_PLANNER_AGENT_ID, type ModelProvider, type ModelRequest } from "@omega/core";
import { describe, expect, it } from "vitest";

import { parseTaskTreeAdvanceInput } from "../chat/task-tree-advance/input.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "../chat/task-tree-dispatch/types.js";
import { parseTaskTreeDriveInput } from "../chat/task-tree-drive/input.js";
import { parseTaskTreeRunInput } from "../chat/task-tree-run/input.js";
import { parseTaskTreeSocietyInput } from "../chat/task-tree-society/input.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "../chat/task-tree-tool.js";
import { runSocietyChatTurn } from "./society-turn.js";

const rolesOf = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `area-${String(i + 1).padStart(2, "0")}-reader`);

/** Plans one part per role and counts the calls in flight. */
function rolesModel(roles: readonly string[]) {
  const stats = { inFlight: 0, peak: 0, done: [] as string[] };
  const usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
  const answer = (request: ModelRequest): string => {
    if (request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
      return JSON.stringify({
        mode: "society",
        rationale: "one part per role",
        subtasks: roles.map((role, i) => ({
          id: `s${i + 1}`,
          objective: `read ${role} notes`,
          role: "research",
          dependsOn: [],
          successCriterion: `${role} notes are read`,
        })),
      });
    }
    const prompt = request.messages
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    const own = /Complete subtask s\d+: read (area-\d+-reader) notes/u.exec(prompt)?.[1];
    if (own === undefined) return "All notes are read.";
    stats.done.push(own);
    return `The ${own} notes are in order.`;
  };
  const provider: ModelProvider = {
    id: "scripted-roles",
    supports: ["text"],
    async generate(request) {
      stats.inFlight += 1;
      stats.peak = Math.max(stats.peak, stats.inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 3));
        return { content: answer(request), usage };
      } finally {
        stats.inFlight -= 1;
      }
    },
  };
  return { provider, stats };
}

describe("a society named more roles than five", () => {
  it.each([
    [5, 2],
    [6, 2],
    [12, 3],
    [30, 4],
  ])("%s roles at a width of %s: every part runs, and they take turns", async (count, width) => {
    const roles = rolesOf(count);
    const { provider, stats } = rolesModel(roles);
    const result = await runSocietyChatTurn({
      text: "read every area's notes",
      provider,
      roles,
      depth: 0,
      maxConcurrentSubtasks: width,
    });
    expect([...stats.done].sort()).toEqual(roles);
    expect(stats.peak).toBeLessThanOrEqual(width);
    expect(result.unfinished ?? []).toEqual([]);
  });

  it("a member limit the user set still decides how many roles are seated", async () => {
    const roles = rolesOf(8);
    const { provider, stats } = rolesModel(roles.slice(0, 3));
    await runSocietyChatTurn({
      text: "read every area's notes",
      provider,
      roles,
      depth: 0,
      budget: { maxAgents: 3 },
      maxConcurrentSubtasks: 2,
    });
    expect([...stats.done].sort()).toEqual(roles.slice(0, 3));
  });
});

describe("the task-tree tools", () => {
  it("run, drive, advance and society pass on every role that was named", () => {
    const roles = rolesOf(20);
    const task = "read every area's notes";
    const dispatch = {
      protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
      planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
      mode: "tree",
      task,
      nodes: [
        {
          id: "read",
          title: "Read the notes",
          objective: task,
          role: "researcher",
          lane: "society",
          dependsOn: [],
          successCriteria: ["The notes are read."],
          expectedEvidence: ["A summary."],
        },
      ],
    };
    for (const parsed of [
      parseTaskTreeRunInput({ task, roles }),
      parseTaskTreeDriveInput({ dispatch, roles }),
      parseTaskTreeAdvanceInput({ dispatch, roles }),
      parseTaskTreeSocietyInput({ dispatch, roles }),
    ]) {
      expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
      if (parsed.ok) expect(parsed.request.roles).toEqual(roles);
    }
  });
});
