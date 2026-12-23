/**
 * Members on their own copies (`/society-config member-copies on`, `omega society run --member-copies`): each society
 * then has a step that joins its finished parts. A run that stops while teams wait for that step (`--token-budget`,
 * `--cost-budget-usd`, the turn's tool allowance, a time limit) asks no model again, keeps every finished part, and
 * says which teams' parts were not joined and why.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { SOCIETY_GOAL_PLANNER_AGENT_ID, type JsonObject, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createChatAutonomyTools,
  type CreateChatAutonomyToolsOptions,
} from "../chat/chat-autonomy-tools.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "../chat/task-tree-dispatch-tool.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "../chat/task-tree-tool.js";
import { createChatSessionSpend } from "../chat/turn-cost.js";
import { societyCommand } from "../society-command.js";
import { runSocietyChatTurn } from "./society-turn.js";
import {
  SOCIETY_JOINING_PARTS,
  societyUnfinishedNote,
  type SocietyUnfinishedPart,
} from "./unfinished-parts.js";

const TEAMS = Array.from({ length: 20 }, (_, i) => `team-${String(i + 1).padStart(2, "0")}`);
const usage = { inputTokens: 1_000, outputTokens: 10, totalTokens: 1_010 };
const NOT_JOINED = "Finished, but not joined into one answer";

let workspace: string;
beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-joining-"));
  await writeFile(path.join(workspace, "a.txt"), "hello\n");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(workspace, { recursive: true, force: true });
});

/** Two parts for each team (and for a run with no teams), one for the root over them. Joins hang when `joinHangs`. */
function surveyModel(
  spent: (seen: { answered: number; members: number }) => boolean,
  joinHangs = false,
) {
  const seen = { answered: 0, members: 0, joins: 0, late: 0, done: [] as string[] };
  const provider: ModelProvider = {
    id: "survey-model",
    supports: ["text"],
    async generate(request) {
      const prompt = request.messages
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      const plans = request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID;
      const join = /integrator/iu.test(request.agent.name);
      const own = /survey ((?:team-\d+|request) area \d+)/u.exec(prompt)?.[1];
      const part = plans || join ? undefined : own;
      if (spent(seen)) seen.late += 1;
      if (join) seen.joins += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, join && joinHangs ? 120_000 : 4);
        request.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
      seen.answered += 1;
      if (plans) {
        const over = prompt.includes("omega-society-child-handoff");
        const team = /Parallel team \d+: (team-\d+)/u.exec(prompt)?.[1] ?? "request";
        const parts = over ? ["put it together"] : [1, 2].map((n) => `survey ${team} area ${n}`);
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
      if (part === undefined) return { content: "checker-one, checker-two", usage };
      seen.members += 1;
      seen.done.push(part);
      return { content: `Surveyed ${part}: it is in order.`, usage };
    },
  };
  return { provider, seen };
}

/** The chat's society tool as the chat wires it once `/society-config member-copies on` was given. */
async function chatSurvey(
  provider: ModelProvider,
  options: Partial<CreateChatAutonomyToolsOptions>,
): Promise<string> {
  vi.stubEnv("OMEGA_SOCIETY_FAN_OUT_CONCURRENCY", "2");
  const autonomy = createChatAutonomyTools({
    provider,
    getSocietyMemberCopies: () => ({
      memberCopies: true,
      workspaceRoot: workspace,
      confirmMemberCopies: async () => false,
    }),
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
  const tool = autonomy.tools.find((entry) => entry.name === "run_task_tree_society")!;
  const result = await tool.execute({ dispatch, depth: 2, parallelTeams: TEAMS }, {} as never);
  return JSON.stringify(result as JsonObject);
}

function expectNothingLost(answer: string, done: readonly string[], reason: string): void {
  expect(done.length).toBeGreaterThan(0);
  for (const part of done) expect(answer).toContain(`Surveyed ${part}: it is in order.`);
  for (const area of TEAMS.flatMap((team) => [1, 2].map((n) => `${team} area ${n}`)))
    if (!done.includes(area)) expect(answer).toContain(`survey ${area}`);
  expect(answer).toContain(NOT_JOINED);
  expect(answer).toContain(reason);
}

describe("a chat society on member copies, stopped while 20 teams at width 2 wait to join their parts", () => {
  // The roster, 20 plans and 40 members make 61 calls; each stops the run with many finished teams still waiting.
  it.each([
    ["session token budget", { tokenBudget: 55_000 }],
    ["session cost budget", { costBudgetUsd: 0.055 }],
  ] as const)(
    "at the %s: no call starts after it, and nothing finished is lost",
    async (reason, budget) => {
      const { provider, seen } = surveyModel(({ answered }) => answered * 1_010 >= 55_000);
      const spend = createChatSessionSpend({
        cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
        getModel: () => provider.id,
        priceUsage: (used) => ({
          usd: ((used.inputTokens ?? 0) + (used.outputTokens ?? 0)) / 1_000_000,
        }),
        ...budget,
      });
      const answer = await chatSurvey(provider, { getSessionSpend: () => spend });
      expect(spend.takeSocietyStops()).toEqual([reason]);
      expect(seen.late).toBe(0);
      expectNothingLost(answer, seen.done, `the run starts no more work: ${reason}`);
    },
    60_000,
  );

  it("at the end of the turn's tool allowance: the same", async () => {
    const { provider, seen } = surveyModel(({ members }) => members >= 34);
    const answer = await chatSurvey(provider, {
      getElasticToolCallBudget: () => ({
        claim: () => ({ admitted: 0, remaining: Math.max(0, 34 - seen.members) }),
      }),
    });
    expect(answer).toContain("tool_budget_exhausted");
    expect(seen.late).toBe(0);
    expectNothingLost(answer, seen.done, "the run starts no more work: ");
  }, 60_000);

  it("at the turn's time limit: the same", async () => {
    const { provider, seen } = surveyModel(() => false, true);
    const result = await runSocietyChatTurn({
      text: "Survey the areas",
      provider,
      parallelTeams: TEAMS,
      depth: 2,
      maxConcurrentSubtasks: 2,
      maxWallClockMs: 6_000,
      memberCopies: true,
      workspaceRoot: workspace,
      confirmMemberCopies: async () => false,
    });
    expect(result.deliverable).toBe(false);
    // Two joins held the width until the limit; no other started.
    expect(seen.joins).toBe(2);
    expectNothingLost(result.text + JSON.stringify(result.unfinished), seen.done, NOT_JOINED);
    const joins = (result.unfinished ?? []).filter((entry) => entry.part === SOCIETY_JOINING_PARTS);
    expect(joins.length).toBeGreaterThan(0);
    for (const entry of joins) expect(entry.reason).not.toBe("");
  }, 60_000);
});

describe("omega society run --member-copies", () => {
  const societyRun = async (provider: ModelProvider, ...extra: readonly string[]) => {
    let out = "";
    const code = await societyCommand(
      ["run", "--goal", "Survey the areas", "--member-copies", "--json", ...extra],
      {
        stdout: {
          write: (chunk: string) => {
            out += chunk;
            return true;
          },
        },
        stderr: { write: () => true },
        env: { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega-home") },
        workspaceRoot: workspace,
        resolveModel: async () => ({ ok: true, provider }),
      },
    );
    const report = JSON.parse(out) as {
      result: string;
      deliverable: boolean;
      unfinished?: SocietyUnfinishedPart[];
    };
    return { code, report };
  };
  const width = ["--max-concurrent-subtasks", "2"];

  it("--token-budget spent by the last part: exit 3, the parts are the answer and it says they were not joined", async () => {
    // The roster, two bids, the plan and two members: six calls.
    const { provider, seen } = surveyModel(({ answered }) => answered >= 6);
    const { code, report } = await societyRun(provider, ...width, "--token-budget", "6000");
    expect(code).toBe(3);
    expect(seen.late).toBe(0);
    expect(seen.joins).toBe(0);
    expect([...seen.done].sort()).toEqual(["request area 1", "request area 2"]);
    for (const part of seen.done)
      expect(report.result).toContain(`Surveyed ${part}: it is in order.`);
    expect(report.deliverable).toBe(false);
    expect(report.result).toContain(`${NOT_JOINED}: the parts are as each member wrote them (`);
    expect(report.unfinished).toEqual([
      {
        part: SOCIETY_JOINING_PARTS,
        reason: expect.stringContaining("the run starts no more work: "),
      },
    ]);
  }, 60_000);

  it("with budget left, the parts are joined and the run is delivered", async () => {
    const { provider, seen } = surveyModel(() => false);
    const { code, report } = await societyRun(provider, ...width, "--token-budget", "60000");
    expect(code).toBe(0);
    expect(seen.joins).toBe(1);
    expect(report.deliverable).toBe(true);
    expect(report.unfinished).toBeUndefined();
  }, 60_000);
});

describe("the note under a stopped answer", () => {
  it("names the undone parts, then the teams whose finished parts were not joined, with the reason once", () => {
    const joins = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        team: `team ${i + 1}`,
        part: SOCIETY_JOINING_PARTS,
        reason: "the run starts no more work: session token budget",
      }));
    const why =
      "the parts are as each member wrote them (the run starts no more work: session token budget).";
    expect(
      societyUnfinishedNote([
        { team: "team 1", part: "area 2", reason: "not started" },
        ...joins(2),
      ]),
    ).toBe(`Not done (1 part):\n- team 1: "area 2"\n\n${NOT_JOINED} for team 1, team 2: ${why}`);
    expect(societyUnfinishedNote(joins(33))).toContain("team 29, team 30, and 3 more: the parts");
    expect(societyUnfinishedNote(joins(1).map(({ part, reason }) => ({ part, reason })))).toBe(
      `${NOT_JOINED}: ${why}`,
    );
  });
});
