// A society's spend is the team's:
//   - each member run's row carries that run's own spend: core's own total for the run, its components' calls (a
//     skeptic's) included, else the replies it received when core returned no output; the society's own model calls have
//     a number of their own (`societyOwnUsage`); under a spend budget the rows and that number add up to the budget's total;
//   - no member starts once the team's spend budget is spent or its model-call limit (`maxModelCalls`) is reached, and
//     the run then reads budget_exhausted, with an error that names the limit, what was spent and core's terminatedBy;
//   - the run reads budget_exhausted too whenever the budget or the call limit refused a call during the run, at any member;
//   - at a width above 1, a call refused only because a sibling's call in flight holds the room does not stop the team;
//   - a member's turn limit can be a share of the task's (`memberTurnShares`).
// Core's REAL runSociety plans and dispatches. Only the model and, where a test names one, the member runner are
// scripted. runSociety is wrapped, not replaced, so a test can read the options the harness gave it and what each
// member's executor handed core.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "@omega/core";
import type { AgentTaskInput, AgentTaskResult, AgentUsage } from "./contract.js";
import type { SocietyConfig } from "./profiles.js";

const { runSocietyOptions, memberAnswers } = vi.hoisted(() => ({ runSocietyOptions: [] as Record<string, unknown>[], memberAnswers: [] as string[] }));

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return {
    ...actual,
    runSociety: (...args: Parameters<typeof actual.runSociety>) => {
      runSocietyOptions.push((args[3] ?? {}) as Record<string, unknown>);
      // Each member executor's answer as core receives it (a member that ended without output, in core's worker-error form).
      const [goal, candidates, policy, options] = args;
      const executor = options?.workerExecutor;
      if (executor === undefined) return actual.runSociety(...args);
      return actual.runSociety(goal, candidates, policy, {
        ...options,
        workerExecutor: async (input) => {
          const answer = await executor(input);
          memberAnswers.push(answer);
          return answer;
        }
      });
    }
  };
});

// Imported AFTER the mock, as society.test.ts does, so society.ts and create-harness-agent.ts reach the wrapped runSociety.
const { createSpendBudgetLedger, createSpendBudgetedModelProvider } = await import("@omega/core");
const { runSocietyTask } = await import("./society.js");
const { createHarnessAgent } = await import("./create-harness-agent.js");
const { fullProfile, leanProfile } = await import("./profiles.js");

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";

// Subtasks that depend on no other: core puts them in one wave and, with no width set, starts them one after another.
// (A subtask that depends on a failed one is never started, which would hide a dispatch that should not happen.)
const ONE = {
  id: "one", objective: "Summarize chapter one of the report", role: "explore",
  owner: "harness:researcher", dependsOn: [], successCriterion: "chapter one summarized"
};
const TWO = {
  id: "two", objective: "Summarize chapter two of the report", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "chapter two summarized"
};
const THREE = {
  id: "three", objective: "Summarize chapter three of the report", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "chapter three summarized"
};
const SUBTASKS = [ONE, TWO, THREE] as const;
const GOAL = "Summarize chapters one, two and three of the report";
// Part three owned by the critic: at a width above 1 each part of the wave then has a member of its own.
const THREE_BY_CRITIC = { ...THREE, owner: "harness:critic" };
const objectiveOf = (subtask: string): string => SUBTASKS.find((part) => part.id === subtask)!.objective;

// The full profile's model skeptic (organs.ts), which reviews a member's final answer.
const SKEPTIC = "harness-skeptic";

type Usage = { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number };
const usage = (inputTokens: number, outputTokens: number): Usage => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
/** A usage priced at $1 a token, as `ONE_DOLLAR_A_TOKEN` charges it: every charge is a whole number of dollars, so sums are exact in any order. */
const priced = (spent: Usage): AgentUsage => ({ ...spent, costUsd: spent.totalTokens });
const ONE_DOLLAR_A_TOKEN = { inputPerMillionUsd: 1_000_000, outputPerMillionUsd: 1_000_000 };

function sum(usages: readonly AgentUsage[]): AgentUsage {
  return usages.reduce<AgentUsage>((a, b) => ({
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(a.costUsd !== undefined || b.costUsd !== undefined ? { costUsd: (a.costUsd ?? 0) + (b.costUsd ?? 0) } : {})
  }), { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
}

const textOf = (request: ModelRequest): string =>
  request.messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");

/**
 * Who a model request is for: the planner, a member working on a subtask (named by its objective), the skeptic reviewing
 * a member's answer (`skeptic:<subtask>`; its prompt holds the member's task, so its agent id is read first), or another
 * call of the society's.
 */
function callerOf(request: ModelRequest): string {
  const text = textOf(request);
  if (text.includes(SOCIETY_PLANNER)) return "planner";
  const subtask = SUBTASKS.find((part) => text.includes(part.objective))?.id;
  if (request.agent.id === SKEPTIC) return `skeptic:${subtask ?? "society"}`;
  return subtask ?? "society";
}

/**
 * A scripted model that a hard spend ledger accepts: it declares that it honors maxOutputTokens and bounds a request's
 * input at `inputEstimate` tokens. The planner gets a plan of `plan`; a member's nth request (from 1) gets
 * `answer(subtask, nth, servedTokens)`, where `servedTokens` is every reply's tokens so far; the skeptic's review of a
 * member's answer gets `review(subtask)` (by default a verdict that accepts it); any other call of the society's gets
 * "ok". With `stream`, the model also streams: one completed event carrying the same reply. `requests` keeps every
 * request with its caller and how it was sent, and `served` the usage of every reply by caller.
 */
function scriptedTeamModel(options: {
  readonly plan: readonly object[];
  readonly answer: (subtask: string, nth: number, servedTokens: number) => ModelResponse | Promise<ModelResponse>;
  readonly review?: (subtask: string) => ModelResponse;
  readonly billing?: "free" | "paid";
  readonly inputEstimate?: (request: ModelRequest) => number;
  readonly stream?: boolean;
}) {
  const requests: { readonly caller: string; readonly request: ModelRequest; readonly via: "generate" | "stream" }[] = [];
  const served: Record<string, Usage[]> = {};
  const nth: Record<string, number> = {};
  let servedTokens = 0;
  const respond = async (request: ModelRequest, via: "generate" | "stream"): Promise<ModelResponse> => {
    const caller = callerOf(request);
    requests.push({ caller, request, via });
    const response: ModelResponse = caller === "planner"
      ? { content: JSON.stringify({ mode: "society", rationale: "one chapter each", subtasks: options.plan }), usage: usage(40, 10) }
      : caller.startsWith("skeptic:")
        ? options.review?.(caller.slice("skeptic:".length)) ?? { content: "VERDICT: CORRECT", usage: usage(700, 40) }
        : caller === "society"
          ? { content: "ok", usage: usage(2, 1) }
          : await options.answer(caller, (nth[caller] = (nth[caller] ?? 0) + 1), servedTokens);
    if (response.usage !== undefined) {
      (served[caller] ??= []).push(response.usage as Usage);
      servedTokens += (response.usage as Usage).totalTokens;
    }
    return response;
  };
  async function* streamed(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const completed: ModelStreamEvent = { kind: "model.stream.completed", response: await respond(request, "stream") };
    yield completed;
  }
  const provider: ModelProvider = {
    id: "society-budget-model",
    supports: ["text"],
    billing: options.billing ?? "free",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: options.inputEstimate ?? (() => 5) },
    generate: (request) => respond(request, "generate"),
    ...(options.stream === true ? { stream: streamed } : {})
  };
  return { provider, requests, served };
}

/** A promise a test settles by hand, to order members' calls without sleeping. */
interface Deferred { readonly promise: Promise<void>; readonly resolve: () => void }
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/** What the society's own calls were served: the planner's and any other call of the society's. */
const societyServed = (served: Record<string, Usage[]>): Usage[] => [...(served["planner"] ?? []), ...(served["society"] ?? [])];

function memberResult(task: AgentTaskInput, output: string, extra: Partial<AgentTaskResult> = {}): AgentTaskResult {
  return {
    taskId: task.taskId, status: "completed", output,
    turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1,
    ...extra
  };
}

const subtaskIdOf = (task: AgentTaskInput): string => String(task.metadata?.["subtaskId"]);
const terminatedByOf = (result: AgentTaskResult): string | undefined =>
  (result.transcriptRef as { society?: { terminatedBy?: string } | null }).society?.terminatedBy;
const lastRunSocietyOptions = (): Record<string, unknown> => runSocietyOptions[runSocietyOptions.length - 1] ?? {};

/** A lean profile (no organ makes a model call) running a flat society, with the profile spend budget given. */
function teamProfile(society: SocietyConfig, spendBudget?: { readonly maxRunTokens: number }, maxTurns?: number) {
  const base = leanProfile();
  return leanProfile({
    id: "society-budget",
    webSearch: false,
    society,
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(spendBudget !== undefined ? { governance: { ...base.governance, spendBudget } } : {})
  });
}

/** The full profile (its model skeptic reviews each member's answer) running a flat society, with the profile spend budget given. */
function fullTeamProfile(spendBudget?: { readonly maxRunTokens: number }) {
  const base = fullProfile();
  return fullProfile({
    id: "society-budget-full",
    webSearch: false,
    society: {},
    ...(spendBudget !== undefined ? { governance: { ...base.governance, spendBudget } } : {})
  });
}

/** A member's call through `provider`: the planner's request with the member's objective as its only message. */
function memberCall(provider: ModelProvider, planned: ModelRequest, subtask: string): Promise<ModelResponse> {
  return provider.generate({ ...planned, maxOutputTokens: 1_000, messages: [{ role: "user", content: objectiveOf(subtask) }] });
}

const answerChapters = (subtask: string): ModelResponse =>
  subtask === "one"
    ? { content: "chapter one summary", usage: usage(100, 20) }
    : { content: `chapter ${subtask} summary`, usage: usage(200, 30) };

describe("each member run's row is that run's own spend, and the society's own calls have their own number", () => {
  it("under a spend budget, each member run's row is that run's own spend, and the rows plus societyOwnUsage equal the budget's total exactly (tokens and dollars; lean profile, whose members make no organ calls)", async () => {
    const model = scriptedTeamModel({ plan: [ONE, TWO], billing: "paid", answer: answerChapters });
    const result = await createHarnessAgent({
      profile: teamProfile({}, { maxRunTokens: 100_000 }),
      provider: model.provider,
      modelPriceTable: { [model.provider.id]: ONE_DOLLAR_A_TOKEN },
      sandboxKind: "local"
    }).runTask({ taskId: "own-spend", goal: GOAL });

    expect(result.status).toBe("completed");
    expect(result.societyMemberRuns?.map((row) => [row.subtaskId, row.usage])).toStrictEqual([
      ["one", priced(usage(100, 20))],
      ["two", priced(usage(200, 30))]
    ]);
    const society = sum(societyServed(model.served).map(priced));
    expect(society.totalTokens).toBeGreaterThan(0);
    expect(result.societyOwnUsage).toStrictEqual(society);
    // The budget's total is the result's usage, as before; the rows and the society's own number add up to it.
    expect(result.usage).toStrictEqual(sum([society, priced(usage(100, 20)), priced(usage(200, 30))]));
    expect(sum([...(result.societyMemberRuns ?? []).map((row) => row.usage!), result.societyOwnUsage!])).toStrictEqual(result.usage);
  });

  it("with no spend budget, societyOwnUsage gives the society's own calls, which the top-level usage (the members' sum, as before) leaves out", async () => {
    const model = scriptedTeamModel({ plan: [ONE, TWO], answer: answerChapters });
    const result = await createHarnessAgent({ profile: teamProfile({}), provider: model.provider, sandboxKind: "local" }).runTask({ taskId: "own-usage", goal: GOAL });

    expect(result.societyMemberRuns?.map((row) => [row.subtaskId, row.usage])).toStrictEqual([["one", usage(100, 20)], ["two", usage(200, 30)]]);
    expect(result.usage).toStrictEqual(usage(300, 50));
    expect(result.societyOwnUsage).toStrictEqual(sum(societyServed(model.served)));
  });
});

describe("no member starts once the team's spend budget is spent", () => {
  it("when the first member spends the whole budget, the other two are not started; the run is budget_exhausted, not completed, its error names the budget, the spend and the limit, terminatedBy is core's, and the finished work is kept", async () => {
    const LIMIT = 100;
    const ledger = createSpendBudgetLedger({ id: "team-budget", policy: { maxRunTokens: LIMIT } });
    // Member one's reply takes what is left of the budget, so the budget is spent exactly when it ends.
    const model = scriptedTeamModel({
      plan: SUBTASKS,
      answer: () => {
        const left = LIMIT - ledger.snapshot().totalTokens;
        return { content: "chapter one summary", usage: usage(left - 1, 1) };
      }
    });
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);
    const started: string[] = [];
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      const subtask = subtaskIdOf(task);
      started.push(subtask);
      if (subtask !== "one") return memberResult(task, `chapter ${subtask} summary`);
      const planned = model.requests[0]!.request;
      const reply = await budgeted.generate({ ...planned, messages: [{ role: "user", content: ONE.objective }] });
      return memberResult(task, String(reply.content));
    };

    const result = await runSocietyTask({ taskId: "team-budget", goal: GOAL }, { runner, provider: budgeted, spendLedger: ledger, config: {} });

    expect(started).toEqual(["one"]);
    expect(ledger.snapshot().totalTokens).toBe(LIMIT);
    expect(result.status).toBe("budget_exhausted");
    expect(typeof lastRunSocietyOptions()["getWorkBlockReason"]).toBe("function");
    expect(terminatedByOf(result)).toBe(`spendBudget:maxRunTokens:${LIMIT}`);
    expect(result.error).toBe(`society stopped at its spend budget: ${LIMIT} of ${LIMIT} tokens spent (spendBudget:maxRunTokens:${LIMIT})`);
    expect(result.output).toContain("chapter one summary");
    expect(result.societyMemberRuns?.map((row) => [row.subtaskId, row.status])).toEqual([["one", "completed"]]);
    expect(result.usage).toMatchObject({ totalTokens: LIMIT });
  });

  it("once the budget has refused a member's call, no further member is started, even with a few tokens left", async () => {
    const LIMIT = 100;
    const ledger = createSpendBudgetLedger({ id: "team-budget-margin", policy: { maxRunTokens: LIMIT } });
    // Member one leaves 10 tokens; member two's call would need 50 tokens of input, so the budget refuses it before it is sent.
    const model = scriptedTeamModel({
      plan: SUBTASKS,
      inputEstimate: (request) => (textOf(request).includes(TWO.objective) ? 50 : 5),
      answer: (subtask) => {
        const left = LIMIT - ledger.snapshot().totalTokens;
        return { content: `chapter ${subtask} summary`, usage: usage(left - 11, 1) };
      }
    });
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);
    const started: string[] = [];
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      const subtask = subtaskIdOf(task);
      started.push(subtask);
      if (subtask === "three") return memberResult(task, "chapter three summary");
      const planned = model.requests[0]!.request;
      const objective = subtask === "one" ? ONE.objective : TWO.objective;
      try {
        const reply = await budgeted.generate({ ...planned, messages: [{ role: "user", content: objective }] });
        return memberResult(task, String(reply.content));
      } catch (error) {
        return memberResult(task, "", { status: "budget_exhausted", error: error instanceof Error ? error.message : String(error) });
      }
    };

    const result = await runSocietyTask({ taskId: "team-budget-margin", goal: GOAL }, { runner, provider: budgeted, spendLedger: ledger, config: {} });

    expect(started).toEqual(["one", "two"]);
    expect(ledger.snapshot().totalTokens).toBe(LIMIT - 10);
    expect(model.requests.map((entry) => entry.caller)).toEqual(["planner", "one"]);
    expect(terminatedByOf(result)).toBe(`spendBudget:maxRunTokens:${LIMIT}`);
    expect(result.status).toBe("budget_exhausted");
    expect(result.error).toBe(`society stopped at its spend budget: ${LIMIT - 10} of ${LIMIT} tokens spent (spendBudget:maxRunTokens:${LIMIT})`);
    expect(result.output).toContain("chapter one summary");
  });
});

describe("a team-wide model-call limit (SocietyConfig.maxModelCalls)", () => {
  it("counts the planner's call and every member's, refuses a call past the limit before it is sent (the member ends budget_exhausted), and starts no member once it is reached", async () => {
    // Each member lists its workspace, then answers: two calls a member.
    const model = scriptedTeamModel({
      plan: [ONE, TWO],
      answer: (subtask, nth) => nth === 1
        ? { content: "", toolCalls: [{ id: `${subtask}-list`, name: "file_list", arguments: { dir: "." } }], usage: usage(10, 2) }
        : { content: `chapter ${subtask} summary`, usage: usage(10, 2) }
    });
    const result = await createHarnessAgent({ profile: teamProfile({ maxModelCalls: 2 }), provider: model.provider, sandboxKind: "local" }).runTask({ taskId: "call-limit", goal: GOAL });

    // The planner's call and member one's first; member one's second call is refused before it is sent.
    expect(model.requests.map((entry) => entry.caller)).toEqual(["planner", "one"]);
    expect(result.societyMemberRuns?.map((row) => [row.subtaskId, row.status])).toEqual([["one", "budget_exhausted"]]);
    expect(terminatedByOf(result)).toBe("maxModelCalls:2");
    expect(result.status).toBe("budget_exhausted");
    expect(result.error).toBe("society stopped at its model-call limit: 2 of 2 calls made (maxModelCalls:2)");
  });
});

describe("a member's turn limit as a share of the task's (SocietyConfig.memberTurnShares)", () => {
  /** A runner that records the turn limit each member run is given, and how many model calls the society made before the first. */
  function recordingRun(model: ReturnType<typeof scriptedTeamModel>) {
    const given: Record<string, number | undefined> = {};
    let societyCallsFirst: number | undefined;
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      societyCallsFirst ??= model.requests.length;
      given[subtaskIdOf(task)] = task.maxTurns;
      return memberResult(task, `chapter ${subtaskIdOf(task)} summary`);
    };
    return { runner, given, societyCallsFirst: (): number | undefined => societyCallsFirst };
  }

  it("takes the society's own calls (the planner's) from the task's turns first, divides the rest into equal whole shares, one per member run, and leaves the remainder unused", async () => {
    const model = scriptedTeamModel({ plan: SUBTASKS, answer: () => ({ content: "unused" }) });
    const probe = recordingRun(model);
    const result = await runSocietyTask({ taskId: "turn-share", goal: GOAL, maxTurns: 24 }, { runner: probe.runner, provider: model.provider, config: { memberTurnShares: 3 } });

    expect(result.status).toBe("completed");
    // The planner's one call is the only call the society made before the first member started: 24 - 1 = 23 turns
    // are divided into 3 shares of 7 (21 turns), and the remainder of 2 turns is given to no one.
    expect(model.requests.slice(0, probe.societyCallsFirst()).map((entry) => entry.caller)).toEqual(["planner"]);
    expect(probe.given).toStrictEqual({ one: 7, two: 7, three: 7 });
  });

  it("divides the profile's turns (defaultMaxTurns) when the task sets none", async () => {
    const model = scriptedTeamModel({ plan: SUBTASKS, answer: () => ({ content: "unused" }) });
    const probe = recordingRun(model);
    await runSocietyTask({ taskId: "turn-share-default", goal: GOAL }, { runner: probe.runner, provider: model.provider, config: { memberTurnShares: 3 }, defaultMaxTurns: 24 });

    expect(probe.given).toStrictEqual({ one: 7, two: 7, three: 7 });
  });

  it("through createHarnessAgent, a member that never answers stops at its share of the profile's turns", async () => {
    // A model that never answers: every reply lists the workspace again.
    const listAgain = (caller: string, nth: number): ModelResponse =>
      ({ content: "", toolCalls: [{ id: `${caller}-${nth}`, name: "file_list", arguments: { dir: "." } }] });
    // How many model requests a single run given 2 turns sends before it stops.
    let singleCalls = 0;
    const single: ModelProvider = { id: "single-list-again", supports: ["text"], generate: async () => listAgain("single", ++singleCalls) };
    const alone = await createHarnessAgent({ profile: leanProfile({ id: "single-two-turns", webSearch: false, maxTurns: 2 }), provider: single, sandboxKind: "local" })
      .runTask({ taskId: "two-turns", goal: "List the files." });
    expect(alone.status).toBe("budget_exhausted");

    // Profile turns 5, one planner call, 2 shares: (5 - 1) / 2 = 2 turns a member, so each member sends what that run sent.
    const model = scriptedTeamModel({ plan: [ONE, TWO], answer: listAgain });
    const result = await createHarnessAgent({ profile: teamProfile({ memberTurnShares: 2 }, undefined, 5), provider: model.provider, sandboxKind: "local" }).runTask({ taskId: "turn-share-agent", goal: GOAL });

    expect(result.societyMemberRuns?.map((row) => [row.subtaskId, row.status])).toEqual([["one", "budget_exhausted"], ["two", "budget_exhausted"]]);
    const callsOf = (subtask: string): number => model.requests.filter((entry) => entry.caller === subtask).length;
    expect({ one: callsOf("one"), two: callsOf("two") }).toStrictEqual({ one: singleCalls, two: singleCalls });
  });
});

describe("pins: what does not move", () => {
  it("a single-agent run, with and without a profile spend budget, reports the status, output and usage it always did", async () => {
    const run = async (spendBudget?: { readonly maxRunTokens: number }) => {
      const requests: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "single-model",
        supports: ["text"],
        billing: "free",
        honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => 5 },
        generate: async (request) => {
          requests.push(request);
          return { content: "the answer", usage: usage(5, 1) };
        }
      };
      const base = leanProfile();
      const profile = leanProfile({ id: "single", webSearch: false, ...(spendBudget !== undefined ? { governance: { ...base.governance, spendBudget } } : {}) });
      const result = await createHarnessAgent({ profile, provider, sandboxKind: "local" }).runTask({ taskId: "single", goal: "answer once" });
      const { status, output, turns, toolCalls, toolsUsed, toolFailures, usage: used } = result;
      return { requests, result, seen: { status, output, turns, toolCalls, toolsUsed, toolFailures, usage: used } };
    };

    const plain = await run();
    expect(plain.requests).toHaveLength(1);
    expect(plain.seen).toStrictEqual({ status: "completed", output: "the answer", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, usage: usage(5, 1) });
    for (const key of ["error", "societyOwnUsage", "societyMemberRuns", "societyWidth"]) expect(plain.result).not.toHaveProperty(key);

    // The budget's snapshot is a single run's own spend: 6 tokens, $0 on a free route; the call is capped at what is left.
    const budgeted = await run({ maxRunTokens: 11 });
    expect(budgeted.requests).toHaveLength(1);
    expect(budgeted.requests[0]?.maxOutputTokens).toBe(6);
    expect(budgeted.seen).toStrictEqual({ status: "completed", output: "the answer", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, usage: { ...usage(5, 1), costUsd: 0 } });
    for (const key of ["error", "societyOwnUsage", "societyMemberRuns", "societyWidth"]) expect(budgeted.result).not.toHaveProperty(key);
  });

  it("with no spend budget and no new field, runSociety gets the options it always did plus both society planes passed off, and each row is its member's own usage, as before", async () => {
    const model = scriptedTeamModel({ plan: [ONE, TWO], answer: () => ({ content: "unused" }) });
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> =>
      memberResult(task, `chapter ${subtaskIdOf(task)} summary`, { usage: subtaskIdOf(task) === "one" ? usage(100, 20) : usage(200, 30) });
    const result = await runSocietyTask({ taskId: "no-budget", goal: GOAL }, { runner, provider: model.provider, config: {} });

    const options = lastRunSocietyOptions();
    // Core turns society learning and the capability plane on by default; the harness passes both off (its control arm).
    // No askMember: core's default (on) holds.
    expect(Object.keys(options).sort()).toEqual([
      "capabilityPlane", "decompositionProvider", "roleSource", "societyLearning", "termination", "workerExecutor", "workerProvider"
    ]);
    expect(options["capabilityPlane"]).toStrictEqual({ enabled: false });
    expect(options["societyLearning"]).toStrictEqual({ enabled: false });
    expect(options["workerProvider"]).toBe(model.provider);
    expect(options["decompositionProvider"]).toBe(model.provider);
    expect(result.status).toBe("completed");
    expect(result.societyMemberRuns?.map((row) => [row.subtaskId, row.usage])).toStrictEqual([["one", usage(100, 20)], ["two", usage(200, 30)]]);
    expect(result.usage).toStrictEqual(usage(300, 50));
    expect(Object.keys(result).sort()).toEqual([
      "artifacts", "endedAtMs", "output", "societyMemberRuns", "startedAtMs", "status", "taskId", "toolCalls", "toolFailures",
      "toolsUsed", "transcriptRef", "turns", "usage"
    ]);

    // Through createHarnessAgent: the same option names, with the profile's provider itself or a layer that counts the
    // society's own calls over it (every other property read through to it); each row is its member's own usage.
    const agentModel = scriptedTeamModel({ plan: [ONE, TWO], answer: answerChapters });
    const agentResult = await createHarnessAgent({ profile: teamProfile({}), provider: agentModel.provider, sandboxKind: "local" }).runTask({ taskId: "no-budget-agent", goal: GOAL });
    const agentOptions = lastRunSocietyOptions();
    // No askMember: core's default (on) holds.
    expect(Object.keys(agentOptions).sort()).toEqual([
      "capabilityPlane", "decompositionProvider", "roleSource", "societyLearning", "termination", "workerExecutor", "workerProvider"
    ]);
    expect(agentOptions["capabilityPlane"]).toStrictEqual({ enabled: false });
    expect(agentOptions["societyLearning"]).toStrictEqual({ enabled: false });
    const given = agentOptions["workerProvider"] as ModelProvider;
    expect(agentOptions["decompositionProvider"]).toBe(given);
    expect(given === agentModel.provider || Object.getPrototypeOf(given) === agentModel.provider).toBe(true);
    expect(given.id).toBe(agentModel.provider.id);
    expect(agentResult.status).toBe("completed");
    expect(agentResult.societyMemberRuns?.map((row) => [row.subtaskId, row.status, row.usage])).toStrictEqual([
      ["one", "completed", usage(100, 20)],
      ["two", "completed", usage(200, 30)]
    ]);
    expect(agentResult.usage).toStrictEqual(usage(300, 50));
  });

  it("at a width of 1, runSociety gets the options it always did plus both society planes passed off, and each member keeps its one session", async () => {
    const model = scriptedTeamModel({ plan: SUBTASKS, answer: () => ({ content: "unused" }) });
    const sessions: Record<string, string | undefined> = {};
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      sessions[subtaskIdOf(task)] = task.sessionId;
      return memberResult(task, `chapter ${subtaskIdOf(task)} summary`);
    };
    const result = await runSocietyTask({ taskId: "width-one", goal: GOAL }, { runner, provider: model.provider, config: { maxConcurrentSubtasks: 1 } });

    const options = lastRunSocietyOptions();
    expect(Object.keys(options).sort()).toEqual([
      "capabilityPlane", "decompositionProvider", "maxConcurrentSubtasks", "roleSource", "societyLearning", "termination", "workerExecutor",
      "workerProvider"
    ]);
    expect(options["capabilityPlane"]).toStrictEqual({ enabled: false });
    expect(options["societyLearning"]).toStrictEqual({ enabled: false });
    expect(options["maxConcurrentSubtasks"]).toBe(1);
    expect(options["workerProvider"]).toBe(model.provider);
    expect(result.status).toBe("completed");
    expect(result.societyWidth).toStrictEqual({ asked: 1, ran: 1 });
    expect(sessions).toStrictEqual({
      one: "width-one:harness:researcher",
      two: "width-one:harness:implementer",
      three: "width-one:harness:implementer"
    });
    expect(result).not.toHaveProperty("societyOwnUsage");
  });
});

describe("a run in which the team's budget or call limit refused a call reads budget_exhausted, not only one whose member was refused a start", () => {
  it("a team whose spend budget refuses a call during its LAST member reads budget_exhausted: core started every member and recorded no terminatedBy, the error names the budget, what was spent and the limit, and the finished work is kept", async () => {
    const LIMIT = 1_000;
    // Member two, the last, lists its workspace with a reply that leaves 2 tokens of the budget; its next call needs 5
    // tokens of input, so the budget refuses it before it is sent.
    const model = scriptedTeamModel({
      plan: [ONE, TWO],
      answer: (subtask, _nth, servedTokens) => subtask === "one"
        ? { content: "chapter one summary", usage: usage(100, 20) }
        : { content: "", toolCalls: [{ id: "two-list", name: "file_list", arguments: { dir: "." } }], usage: usage(LIMIT - 2 - servedTokens - 1, 1) }
    });
    const result = await createHarnessAgent({ profile: teamProfile({}, { maxRunTokens: LIMIT }), provider: model.provider, sandboxKind: "local" }).runTask({ taskId: "last-member-budget", goal: GOAL });

    expect(model.requests.map((entry) => entry.caller)).toEqual(["planner", "one", "two"]);
    expect(result.societyMemberRuns?.map((row) => [row.subtaskId, row.status])).toEqual([["one", "completed"], ["two", "budget_exhausted"]]);
    expect(terminatedByOf(result)).toBeUndefined();
    expect(result.status).toBe("budget_exhausted");
    expect(result.error).toBe(`society stopped at its spend budget: ${LIMIT - 2} of ${LIMIT} tokens spent (spendBudget:maxRunTokens:${LIMIT})`);
    expect(result.output).toContain("chapter one summary");
    // Core returned no output for the refused run, so its row is the replies it received (the tally): what it spent.
    expect(result.societyMemberRuns?.[1]?.usage).toStrictEqual({ ...model.served["two"]![0]!, costUsd: 0 });
    expect(sum([...(result.societyMemberRuns ?? []).map((row) => row.usage!), result.societyOwnUsage!])).toStrictEqual(result.usage);
  });

  it("a team whose call limit refuses a call during its LAST member reads budget_exhausted in the same way, naming the limit and the calls made", async () => {
    // The planner's call, member one's answer and member two's first call make 3; member two's second call is refused before it is sent.
    const model = scriptedTeamModel({
      plan: [ONE, TWO],
      answer: (subtask) => subtask === "one"
        ? { content: "chapter one summary", usage: usage(10, 2) }
        : { content: "", toolCalls: [{ id: "two-list", name: "file_list", arguments: { dir: "." } }], usage: usage(10, 2) }
    });
    const result = await createHarnessAgent({ profile: teamProfile({ maxModelCalls: 3 }), provider: model.provider, sandboxKind: "local" }).runTask({ taskId: "last-member-calls", goal: GOAL });

    expect(model.requests.map((entry) => entry.caller)).toEqual(["planner", "one", "two"]);
    expect(result.societyMemberRuns?.map((row) => [row.subtaskId, row.status])).toEqual([["one", "completed"], ["two", "budget_exhausted"]]);
    expect(terminatedByOf(result)).toBeUndefined();
    expect(result.status).toBe("budget_exhausted");
    expect(result.error).toBe("society stopped at its model-call limit: 3 of 3 calls made (maxModelCalls:3)");
    expect(result.output).toContain("chapter one summary");
  });

  it("at a width of at least the wave's size every member starts before any member's call is spent, and a call the budget refuses afterwards still makes the run budget_exhausted", async () => {
    const LIMIT = 100;
    const ledger = createSpendBudgetLedger({ id: "team-budget-wide", policy: { maxRunTokens: LIMIT } });
    // Member three's call needs 30 tokens of input; after the planner (50) and members one and two (15 each) 20 are left.
    const model = scriptedTeamModel({
      plan: [ONE, TWO, THREE_BY_CRITIC],
      inputEstimate: (request) => (textOf(request).includes(THREE.objective) ? 30 : 5),
      answer: (subtask) => ({ content: `chapter ${subtask} summary`, usage: usage(10, 5) })
    });
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);
    const started: string[] = [];
    const spentAtStart: Record<string, number> = {};
    const allStarted = deferred();
    const settled: Record<string, Deferred> = { one: deferred(), two: deferred(), three: deferred() };
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      const subtask = subtaskIdOf(task);
      started.push(subtask);
      spentAtStart[subtask] = ledger.snapshot().totalTokens;
      if (started.length === 3) allStarted.resolve();
      await allStarted.promise;
      // One call at a time, in plan order, so each settles before the next is reserved.
      if (subtask === "two") await settled["one"]!.promise;
      if (subtask === "three") await settled["two"]!.promise;
      try {
        const reply = await memberCall(budgeted, model.requests[0]!.request, subtask);
        return memberResult(task, String(reply.content));
      } catch (error) {
        return memberResult(task, "", { status: "budget_exhausted", error: error instanceof Error ? error.message : String(error) });
      } finally {
        settled[subtask]?.resolve();
      }
    };

    const result = await runSocietyTask({ taskId: "team-budget-wide", goal: GOAL }, { runner, provider: budgeted, spendLedger: ledger, config: { maxConcurrentSubtasks: 3 } });

    expect([...started].sort()).toEqual(["one", "three", "two"]);
    expect(spentAtStart).toStrictEqual({ one: 50, two: 50, three: 50 });
    expect(model.requests.map((entry) => entry.caller)).toEqual(["planner", "one", "two"]);
    expect(terminatedByOf(result)).toBeUndefined();
    expect(result.status).toBe("budget_exhausted");
    expect(result.error).toBe(`society stopped at its spend budget: 80 of ${LIMIT} tokens spent (spendBudget:maxRunTokens:${LIMIT})`);
    expect(result.output).toContain("chapter one summary");
    expect(result.output).toContain("chapter two summary");
  });
});

describe("at a width above 1, a sibling's call in flight does not latch the team's budget as spent", () => {
  it("a call refused only because a sibling's call in flight holds the room stops no further member: once that call settles below its reservation the next member starts and its call is sent (the refused member still makes the run budget_exhausted)", async () => {
    const LIMIT = 200;
    const ledger = createSpendBudgetLedger({ id: "team-budget-in-flight", policy: { maxRunTokens: LIMIT } });
    const oneAtModel = deferred(), releaseOne = deferred(), oneSettled = deferred();
    // Member one's call is held at the model (its reservation open) until member two's call has been refused.
    const model = scriptedTeamModel({
      plan: [ONE, TWO, THREE_BY_CRITIC],
      answer: async (subtask) => {
        if (subtask === "one") {
          oneAtModel.resolve();
          await releaseOne.promise;
        }
        return { content: `chapter ${subtask} summary`, usage: usage(10, 5) };
      }
    });
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);
    const started: string[] = [];
    let refused: { readonly committed: number; readonly held: number; readonly error: string } | undefined;
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      const subtask = subtaskIdOf(task);
      started.push(subtask);
      // The integrating run core asks for after the wave, in the merged workdir.
      if (subtask === "(integrate)") return memberResult(task, "chapters one and three summarized");
      if (subtask !== "two") {
        const reply = await memberCall(budgeted, model.requests[0]!.request, subtask);
        if (subtask === "one") oneSettled.resolve();
        return memberResult(task, String(reply.content));
      }
      await oneAtModel.promise;
      try {
        await memberCall(budgeted, model.requests[0]!.request, subtask);
      } catch (error) {
        refused = { committed: ledger.snapshot().totalTokens, held: ledger.reservedSnapshot().totalTokens, error: error instanceof Error ? error.message : String(error) };
      }
      // Member two ends only once member one's call has settled, so the next dispatch is checked after it.
      releaseOne.resolve();
      await oneSettled.promise;
      return memberResult(task, "", { status: "budget_exhausted", error: refused?.error ?? "not refused" });
    };
    const workdir = mkdtempSync(join(tmpdir(), "society-budget-in-flight-"));

    const result = await runSocietyTask({ taskId: "team-budget-in-flight", goal: GOAL, workdir }, { runner, provider: budgeted, spendLedger: ledger, config: { maxConcurrentSubtasks: 2 } });

    // Refused with 50 committed and member one's reservation (5 input + 145 output) holding the rest: without that
    // reservation the call (5 input + at least 1 output) fits, 56 of 200.
    expect(refused).toMatchObject({ committed: 50, held: 150 });
    expect(started).toContain("three");
    expect(model.requests.map((entry) => entry.caller)).toEqual(["planner", "one", "three"]);
    expect(terminatedByOf(result)).toBeUndefined();
    expect(result.status).toBe("budget_exhausted");
    expect(result.error).toBe(`society stopped at its spend budget: 80 of ${LIMIT} tokens spent (spendBudget:maxRunTokens:${LIMIT})`);
  });
});

describe("a member run's row is core's own total for that run, its components' calls included", () => {
  it("on the FULL profile, whose skeptic reviews each member's answer, the rows plus societyOwnUsage equal the budget's total exactly, tokens and dollars, each skeptic call counted once: core's own total wins over the reply tally, which never sees a component's call, and a row reads the same with and without a budget", async () => {
    const review = (subtask: string): ModelResponse => ({ content: "VERDICT: CORRECT", usage: subtask === "one" ? usage(700, 40) : usage(800, 60) });
    const run = async (budget: boolean) => {
      const model = scriptedTeamModel({ plan: [ONE, TWO], billing: "paid", answer: answerChapters, review });
      const result = await createHarnessAgent({
        profile: fullTeamProfile(budget ? { maxRunTokens: 100_000 } : undefined),
        provider: model.provider,
        env: {},
        ...(budget ? { modelPriceTable: { [model.provider.id]: ONE_DOLLAR_A_TOKEN } } : {}),
        sandboxKind: "local"
      }).runTask({ taskId: budget ? "full-own-spend" : "full-own-usage", goal: GOAL });
      return { model, result };
    };
    const { model, result } = await run(true);

    expect(result.status).toBe("completed");
    // Only the members' own loop and the skeptic called the model, once for each member's answer: no other component did.
    expect(new Set(model.requests.filter((entry) => entry.caller !== "planner").map((entry) => entry.request.agent.id))).toStrictEqual(new Set(["harness-society-budget-full", SKEPTIC]));
    expect(Object.keys(model.served).sort()).toEqual(["one", "planner", "skeptic:one", "skeptic:two", "two"]);
    expect([model.served["skeptic:one"]?.length, model.served["skeptic:two"]?.length]).toEqual([1, 1]);
    expect(result.societyMemberRuns?.map((row) => [row.subtaskId, row.usage])).toStrictEqual([
      ["one", priced(usage(100 + 700, 20 + 40))],
      ["two", priced(usage(200 + 800, 30 + 60))]
    ]);
    expect(result.societyOwnUsage).toStrictEqual(sum(societyServed(model.served).map(priced)));
    // The budget's total is every reply the model served, charged once; the rows and the society's own number add up to it.
    expect(result.usage).toStrictEqual(sum(Object.values(model.served).flat().map(priced)));
    expect(sum([...(result.societyMemberRuns ?? []).map((row) => row.usage!), result.societyOwnUsage!])).toStrictEqual(result.usage);

    // Without a budget a row is the same core total (the path rows always took there): the same tokens, no dollars.
    const plain = await run(false);
    expect(plain.result.societyMemberRuns?.map((row) => [row.subtaskId, row.usage])).toStrictEqual([
      ["one", usage(800, 60)],
      ["two", usage(1_000, 90)]
    ]);
  });
});

describe("the three new messages, word for word", () => {
  it("a count that is not a positive integer, a turn share with no turns to divide, and a call refused at the team's call limit", async () => {
    const model = scriptedTeamModel({ plan: [ONE], answer: () => ({ content: "unused" }) });
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => memberResult(task, "unused");
    const failure = (config: SocietyConfig): Promise<unknown> =>
      runSocietyTask({ taskId: "messages", goal: GOAL }, { runner, provider: model.provider, config }).then(() => undefined, (error: unknown) => error);

    const zero = await failure({ maxModelCalls: 0 });
    expect(zero).toBeInstanceOf(RangeError);
    expect((zero as Error).message).toBe("maxModelCalls must be a positive integer, got 0.");
    expect(((await failure({ memberTurnShares: 2.5 })) as Error).message).toBe("memberTurnShares must be a positive integer, got 2.5.");
    const noTurns = await failure({ memberTurnShares: 2 });
    expect(noTurns).toBeInstanceOf(RangeError);
    expect((noTurns as Error).message).toBe("memberTurnShares needs the task's turns: set the task's maxTurns, or defaultMaxTurns.");
    // Each is checked before the society plans: no model call was made.
    expect(model.requests).toHaveLength(0);

    // A call past the team's call limit: the member that asked ends budget_exhausted with this error, which reaches core
    // in its worker-error form.
    memberAnswers.length = 0;
    const limited = scriptedTeamModel({
      plan: [ONE],
      answer: (subtask, nth) => nth === 1
        ? { content: "", toolCalls: [{ id: `${subtask}-list`, name: "file_list", arguments: { dir: "." } }], usage: usage(10, 2) }
        : { content: `chapter ${subtask} summary`, usage: usage(10, 2) }
    });
    await createHarnessAgent({ profile: teamProfile({ maxModelCalls: 2 }), provider: limited.provider, sandboxKind: "local" }).runTask({ taskId: "refused-call", goal: GOAL });
    expect(memberAnswers).toEqual(["worker-error:one:harness:researcher:member ended budget_exhausted: Team model-call limit 2 reached: call refused before it was sent."]);
  });
});

describe("paths the first round left untested", () => {
  it("a priced dollar budget: when member one spends what is left of it no other member starts, and the error gives the dollars spent and the limit to four places", async () => {
    const LIMIT_USD = 100;
    // At $1 a token: the planner's call costs $50, and member one's reply costs the $50 left.
    const model = scriptedTeamModel({
      plan: SUBTASKS,
      billing: "paid",
      answer: (_subtask, _nth, servedTokens) => ({ content: "chapter one summary", usage: usage(LIMIT_USD - servedTokens - 1, 1) })
    });
    const ledger = createSpendBudgetLedger({ id: "team-budget-usd", policy: { maxRunUsd: LIMIT_USD, priceTable: { [model.provider.id]: ONE_DOLLAR_A_TOKEN } } });
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);
    const started: string[] = [];
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      const subtask = subtaskIdOf(task);
      started.push(subtask);
      const reply = await memberCall(budgeted, model.requests[0]!.request, subtask);
      return memberResult(task, String(reply.content));
    };

    const result = await runSocietyTask({ taskId: "team-budget-usd", goal: GOAL }, { runner, provider: budgeted, spendLedger: ledger, config: {} });

    expect(started).toEqual(["one"]);
    expect(ledger.snapshot().usd).toBe(LIMIT_USD);
    expect(terminatedByOf(result)).toBe(`spendBudget:maxRunUsd:${LIMIT_USD}`);
    expect(result.status).toBe("budget_exhausted");
    expect(result.error).toBe(`society stopped at its spend budget: $100.0000 of $100.0000 spent (spendBudget:maxRunUsd:${LIMIT_USD})`);
    expect(result.output).toContain("chapter one summary");
  });

  it("a streaming provider goes through the team's call limit and the society's meter: streamed calls are counted, one past the limit is refused before it is sent, and a streamed call of the society's own is summed in societyOwnUsage", async () => {
    // Through createHarnessAgent: the members' runtime streams, and so does core's society planner.
    const model = scriptedTeamModel({
      plan: [ONE, TWO],
      stream: true,
      answer: (subtask, nth) => nth === 1
        ? { content: "", toolCalls: [{ id: `${subtask}-list`, name: "file_list", arguments: { dir: "." } }], usage: usage(10, 2) }
        : { content: `chapter ${subtask} summary`, usage: usage(10, 2) }
    });
    const result = await createHarnessAgent({ profile: teamProfile({ maxModelCalls: 2 }), provider: model.provider, sandboxKind: "local" }).runTask({ taskId: "streamed-calls", goal: GOAL });

    expect(model.requests.map((entry) => [entry.caller, entry.via])).toEqual([["planner", "stream"], ["one", "stream"]]);
    expect(result.societyMemberRuns?.map((row) => [row.subtaskId, row.status])).toEqual([["one", "budget_exhausted"]]);
    expect(terminatedByOf(result)).toBe("maxModelCalls:2");
    expect(result.error).toBe("society stopped at its model-call limit: 2 of 2 calls made (maxModelCalls:2)");

    // Directly: a call sent by stream through the provider core was given (the society's meter) is counted, its events
    // pass through as they came, and its usage is summed.
    const own = scriptedTeamModel({ plan: SUBTASKS, stream: true, answer: (subtask) => ({ content: `chapter ${subtask} summary`, usage: usage(7, 3) }) });
    const started: string[] = [];
    const seen: ModelStreamEvent[] = [];
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      started.push(subtaskIdOf(task));
      const societyProvider = lastRunSocietyOptions()["workerProvider"] as ModelProvider;
      for await (const event of societyProvider.stream!({ ...own.requests[0]!.request, messages: [{ role: "user", content: ONE.objective }] })) seen.push(event);
      return memberResult(task, "chapter one summary");
    };
    const direct = await runSocietyTask({ taskId: "streamed-own", goal: GOAL }, { runner, provider: own.provider, config: { maxModelCalls: 2 } });

    expect(seen).toEqual([{ kind: "model.stream.completed", response: { content: "chapter one summary", usage: usage(7, 3) } }]);
    expect(own.requests.map((entry) => [entry.caller, entry.via])).toEqual([["planner", "stream"], ["one", "stream"]]);
    expect(started).toEqual(["one"]);
    expect(terminatedByOf(direct)).toBe("maxModelCalls:2");
    expect(direct.error).toBe("society stopped at its model-call limit: 2 of 2 calls made (maxModelCalls:2)");
    expect(direct.societyOwnUsage).toStrictEqual(sum([usage(40, 10), usage(7, 3)]));
  });

  it("runSocietyTask called directly with maxModelCalls and no modelCalls counts only the calls sent through its provider (the society's own) and refuses none; with a limit of 1 the planner's call reaches it and no member starts", async () => {
    const model = scriptedTeamModel({ plan: SUBTASKS, answer: (subtask) => ({ content: `chapter ${subtask} summary`, usage: usage(10, 2) }) });
    // Each member makes two calls through the caller's own provider, not through the one the society was given.
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      await memberCall(model.provider, model.requests[0]!.request, subtaskIdOf(task));
      const reply = await memberCall(model.provider, model.requests[0]!.request, subtaskIdOf(task));
      return memberResult(task, String(reply.content));
    };
    const result = await runSocietyTask({ taskId: "direct-call-limit", goal: GOAL }, { runner, provider: model.provider, config: { maxModelCalls: 2 } });

    expect(model.requests.map((entry) => entry.caller)).toEqual(["planner", "one", "one", "two", "two", "three", "three"]);
    expect(result.status).toBe("completed");
    expect(terminatedByOf(result)).toBeUndefined();
    expect(result).not.toHaveProperty("error");
    expect(result.societyOwnUsage).toStrictEqual(usage(40, 10));

    const first = scriptedTeamModel({ plan: SUBTASKS, answer: () => ({ content: "unused" }) });
    const none = await runSocietyTask({ taskId: "direct-call-limit-one", goal: GOAL }, { runner: async (task) => memberResult(task, "unused"), provider: first.provider, config: { maxModelCalls: 1 } });

    expect(none.societyMemberRuns).toEqual([]);
    expect(terminatedByOf(none)).toBe("maxModelCalls:1");
    expect(none.status).toBe("budget_exhausted");
    expect(none.error).toBe("society stopped at its model-call limit: 1 of 1 calls made (maxModelCalls:1)");
  });
});
