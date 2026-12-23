/**
 * `run_task_tree_society` with many named teams, stopped while teams wait for a place in the run's width to name a
 * helper: by the session's `--token-budget`, by its `--cost-budget-usd`, and by the turn's tool allowance. The tool
 * returns the finished parts and names the undone ones; none of the three makes it fail with nothing.
 */
import { SOCIETY_GOAL_PLANNER_AGENT_ID, type JsonObject, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createChatAutonomyTools,
  type CreateChatAutonomyToolsOptions,
} from "./chat-autonomy-tools.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "./task-tree-tool.js";
import { createChatSessionSpend } from "./turn-cost.js";

const TEAMS = Array.from({ length: 8 }, (_, i) => `team-${i + 1}`);
const usage = { inputTokens: 1_000, outputTokens: 10, totalTokens: 1_010 };
const dispatch = {
  ok: true,
  protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  mode: "tree",
  task: "Survey the areas",
  rationale: "One society",
  nodes: [
    {
      id: "survey",
      title: "Survey",
      role: "critic",
      lane: "society",
      objective: "Survey every area",
      dependsOn: [],
      successCriteria: ["Every area is surveyed"],
      expectedEvidence: ["Survey"],
    },
  ],
};

/** Each team plans two parts; the first is done and the second fails, so every team then asks for a helper. */
function surveyModel() {
  const seen = { started: 0, done: [] as string[] };
  const provider: ModelProvider = {
    id: "survey-model",
    supports: ["text"],
    async generate(request) {
      const prompt = request.messages
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
        const team = prompt.includes("omega-society-child-handoff")
          ? undefined
          : /Parallel team \d+: (team-\d+)/u.exec(prompt)?.[1];
        const parts =
          team === undefined
            ? ["put the areas together"]
            : [1, 2].map((n) => `survey ${team} area ${n}`);
        const subtasks = parts.map((objective, i) => ({
          id: `s${i + 1}`,
          objective,
          role: "research",
          dependsOn: [],
          successCriterion: `${objective}: done`,
        }));
        return {
          content: JSON.stringify({ mode: "society", rationale: "areas", subtasks }),
          usage,
        };
      }
      const part = /Complete subtask s\d+: survey (team-\d+ area \d+)/u.exec(prompt)?.[1];
      if (part === undefined) return { content: "checker-one, checker-two", usage };
      seen.started += 1;
      if (part.endsWith("area 2")) throw new Error("this area cannot be surveyed");
      seen.done.push(part);
      return { content: `Surveyed ${part}: it is in order.`, usage };
    },
  };
  return { provider, seen };
}

async function runSurvey(
  provider: ModelProvider,
  options: Partial<CreateChatAutonomyToolsOptions>,
): Promise<string> {
  vi.stubEnv("OMEGA_SOCIETY_FAN_OUT_CONCURRENCY", "2");
  const autonomy = createChatAutonomyTools({
    provider,
    ...options,
  } as CreateChatAutonomyToolsOptions);
  autonomy.attachBackgroundRuntime({
    getBackgroundTasks: () => [],
    startBackgroundTaskFromTool: async () => ({ ok: false }),
    waitForRunningBackgroundTasks: async () => {},
    prepareMergeTask: () => ({ id: "missing" }),
    recordTaskTreeNodeArtifact: async (input) => ({
      ok: true,
      status: input.status ?? "done",
      taskId: "bg-survey",
      artifactId: "survey",
    }),
  });
  const tool = autonomy.tools.find((entry) => entry.name === "run_task_tree_society")!;
  const result = await tool.execute({ dispatch, depth: 3, parallelTeams: TEAMS }, {} as never);
  return JSON.stringify(result as JsonObject);
}
afterEach(() => vi.unstubAllEnvs());

describe("a society of a chat turn stopped while its teams wait to name a helper", () => {
  // 1 roster call, 8 plans and 7 members of 1,010 tokens each reach either budget.
  it.each([
    ["session token budget", { tokenBudget: 14_000 }],
    ["session cost budget", { costBudgetUsd: 0.014 }],
  ] as const)(
    "at the %s: the finished parts are kept and the undone ones named",
    async (reason, budget) => {
      const { provider, seen } = surveyModel();
      const spend = createChatSessionSpend({
        cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
        getModel: () => provider.id,
        priceUsage: (used) => ({
          usd: ((used.inputTokens ?? 0) + (used.outputTokens ?? 0)) / 1_000_000,
        }),
        ...budget,
      });
      const answer = await runSurvey(provider, { getSessionSpend: () => spend });
      expect(spend.takeSocietyStops()).toEqual([reason]);
      expectFinishedWork(answer, seen.done);
    },
    60_000,
  );

  it("at the end of the turn's tool allowance: the same", async () => {
    const { provider, seen } = surveyModel();
    const answer = await runSurvey(provider, {
      getElasticToolCallBudget: () => ({
        claim: () => ({ admitted: 0, remaining: Math.max(0, 6 - seen.started) }),
      }),
    });
    expect(answer).toContain("tool_budget_exhausted");
    expectFinishedWork(answer, seen.done);
  }, 60_000);
});

function expectFinishedWork(answer: string, done: readonly string[]): void {
  expect(done.length).toBeGreaterThan(0);
  expect(done.length).toBeLessThan(TEAMS.length);
  for (const part of done) expect(answer).toContain(`Surveyed ${part}: it is in order.`);
  for (const team of TEAMS) expect(answer).toContain(`survey ${team} area 2`);
}
