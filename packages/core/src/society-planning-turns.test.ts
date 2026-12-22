/**
 * The run-wide limit counts every model call of a society run, not only its members' calls: proposing roles, bids,
 * plans, the integrating step and a grown helper's naming each take a turn of the same limiter (`runLimiter`). Each
 * test counts the calls in flight at the provider, so nothing the run sends can pass uncounted.
 */
import { describe, expect, it } from "vitest";
import { createDelegateSocietyTool } from "./delegate-society-tool.js";
import { createSocietyRunLimiter } from "./society-run-limiter.js";
import { runSociety } from "./society-runtime.js";
import {
  createSocietyTreeControl,
  runSocietyTree,
  type RunSocietyTreeOptions,
} from "./society-tree.js";
import type { ModelProvider, ModelRequest, ToolExecutionContext } from "./types.js";

const candidates = [
  { id: "ada", name: "ada", capabilities: "general work" },
  { id: "bo", name: "bo", capabilities: "general work" },
  { id: "cy", name: "cy", capabilities: "general work" },
];
const textOf = (request: ModelRequest): string =>
  request.messages
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Kind = "plan" | "bid" | "other";

/** A provider that plans `parts` parts for every goal and records each call by kind and how many ran at once. */
function countedProvider(
  parts: number,
  onCall?: (kind: Kind, nth: number) => void | Promise<void>,
) {
  let now = 0;
  const seen = { peak: 0, calls: { plan: 0, bid: 0, other: 0 }, now: () => now };
  const provider: ModelProvider = {
    id: "counted",
    supports: ["text"],
    async generate(request) {
      const kind: Kind = /planner/.test(request.agent.id ?? "")
        ? "plan"
        : request.agent.id === "society-emergence-orchestrator"
          ? "bid"
          : "other";
      now += 1;
      seen.calls[kind] += 1;
      seen.peak = Math.max(seen.peak, now);
      try {
        await onCall?.(kind, seen.calls[kind]);
        await sleep(3);
      } finally {
        now -= 1;
      }
      if (kind === "bid") return { content: '{"fitScore": 80, "rationale": "fits"}' };
      if (kind === "other") return { content: "a finished piece of work" };
      const goal = /Society goal: (\S+)/.exec(textOf(request))?.[1] ?? "root";
      return {
        content: JSON.stringify({
          mode: "society",
          rationale: "independent parts",
          subtasks: Array.from({ length: parts }, (_, i) => ({
            id: `s${i + 1}`,
            objective: `write section ${i + 1} about ${goal}`,
            role: "implement",
            dependsOn: [],
            successCriterion: `section ${i + 1} is written`,
          })),
        }),
      };
    },
  };
  return { provider, seen };
}
const teamsRun = (
  teams: number,
  runtimeOptions: RunSocietyTreeOptions["runtimeOptions"],
  tree: Partial<RunSocietyTreeOptions> = {},
) =>
  runSocietyTree(
    {
      goal: "root",
      successCriteria: ["done"],
      budget: { steps: 20, depthRemaining: 2 },
      authorityScope: ["inspect"],
    },
    candidates,
    {},
    {
      initialSubSocietyCharters: Array.from({ length: teams }, (_, i) => ({
        goal: `team-${i + 1}`,
        successCriteria: ["done"],
        budget: { steps: 20, depthRemaining: 1 },
        authorityScope: ["inspect"],
      })),
      spanOfControl: teams,
      ...tree,
      runtimeOptions,
    },
  );

describe("a run-wide limit covers the society's own model calls", () => {
  for (const width of [1, 4]) {
    it(`30 teams at width ${width}: at most ${width} model calls at once, and every part of every team runs`, async () => {
      const { provider, seen } = countedProvider(2);
      const limiter = createSocietyRunLimiter(width);
      const result = await teamsRun(30, {
        workerProvider: provider,
        runLimiter: limiter,
        maxConcurrentSubtasks: 4,
        askMember: false,
        integrate: true,
      });
      expect(seen.peak).toBe(width);
      expect(seen.calls.plan).toBe(31);
      expect(result.rootResult.subResults.size).toBe(30);
      for (const team of result.rootResult.subResults.values()) {
        expect(team.runResult.planSubstituted).toBeUndefined();
        expect(team.runResult.subtaskExecution?.map((lane) => lane.state)).toEqual([
          "done",
          "done",
        ]);
        expect(team.runResult.integration?.outcome).toBe("integrated");
      }
      expect(limiter.active()).toBe(0);
      expect(limiter.waiting()).toBe(0);
    }, 60_000);
  }

  it("a society a member starts bids and plans within the same limit", async () => {
    const { provider, seen } = countedProvider(2);
    const delegate = createDelegateSocietyTool({
      workerProvider: provider,
      emergenceProvider: provider,
      decompositionProvider: provider,
    });
    const result = await teamsRun(6, {
      workerExecutor: async ({ signal }) => {
        const out = await delegate.execute({ task: "nested work", depth: 1 }, {
          sessionId: "s",
          ...(signal !== undefined ? { signal } : {}),
        } as unknown as ToolExecutionContext);
        return JSON.stringify(out).slice(0, 200);
      },
      decompositionProvider: provider,
      runLimiter: createSocietyRunLimiter(3),
      maxConcurrentSubtasks: 4,
    });
    expect(seen.calls.bid).toBeGreaterThan(0);
    expect(seen.peak).toBe(3);
    expect(result.rootResult.subResults.size).toBe(6);
  }, 60_000);

  it("a hold keeps the teams that wait to plan from planning, and a release lets them all go on", async () => {
    const control = createSocietyTreeControl();
    let heldAt: number | undefined;
    const { provider, seen } = countedProvider(1, (kind, nth) => {
      if (kind === "plan" && nth === 2) {
        control.hold("look first");
        heldAt = seen.calls.plan + seen.calls.other;
      }
    });
    const running = teamsRun(
      10,
      {
        workerProvider: provider,
        runLimiter: createSocietyRunLimiter(2),
        askMember: false,
        roleSource: "fixed",
      },
      { control },
    );
    await sleep(80);
    expect(heldAt).toBeDefined();
    expect(seen.now()).toBe(0);
    expect(seen.calls.plan + seen.calls.other).toBe(heldAt);
    control.release();
    const result = await running;
    expect([...result.rootResult.subResults.values()].map((team) => team.runResult.status)).toEqual(
      Array.from({ length: 10 }, () => "completed"),
    );
  }, 60_000);

  it("a spent budget stops the teams that wait to plan before they ask the model", async () => {
    const { provider, seen } = countedProvider(1);
    const total = () => seen.calls.plan + seen.calls.bid + seen.calls.other;
    const result = await teamsRun(
      40,
      {
        workerProvider: provider,
        runLimiter: createSocietyRunLimiter(2),
        askMember: false,
        roleSource: "fixed",
      },
      { getWorkBlockReason: () => (total() >= 6 ? "budget spent" : undefined) },
    );
    expect(total()).toBeLessThanOrEqual(8);
    const stopped = [...result.rootResult.subResults.values()].filter(
      (team) => team.runResult.terminatedBy === "budget spent",
    );
    expect(stopped.length).toBeGreaterThanOrEqual(35);
    expect(result.rootResult.succeeded).toBe(false);
  }, 60_000);

  it("a cancel while teams wait to plan ends the run at once, starts no further call and leaves no turn taken", async () => {
    const stop = new AbortController();
    const { provider, seen } = countedProvider(1, (kind, nth) => {
      if (kind === "plan" && nth === 3) stop.abort(new Error("stop now"));
    });
    const limiter = createSocietyRunLimiter(2);
    await expect(
      teamsRun(
        20,
        { workerProvider: provider, runLimiter: limiter, askMember: false, roleSource: "fixed" },
        { signal: stop.signal },
      ),
    ).rejects.toThrow("stop now");
    const calls = seen.calls.plan;
    await sleep(30);
    expect(seen.calls.plan).toBe(calls);
    expect(calls).toBeLessThanOrEqual(4);
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  }, 60_000);

  it("without a run-wide limit nothing waits: every team plans at once, as before", async () => {
    const { provider, seen } = countedProvider(1);
    await teamsRun(12, { workerProvider: provider, askMember: false, roleSource: "fixed" });
    expect(seen.peak).toBe(12);
  }, 60_000);
});

describe("a planning call that fails is on the record", () => {
  it("says why in planningFailure, and has none when the model declines to split", async () => {
    const run = (generate: ModelProvider["generate"]) =>
      runSociety(
        "split this",
        [{ id: "a", name: "A", capabilities: "general" }],
        {},
        {
          roleSource: "fixed",
          decompositionProvider: { id: "planner", supports: ["text"], generate },
          workerExecutor: async ({ subtaskId }) => `made ${subtaskId}`,
          durableDispatch: { inMemory: true },
        },
      );
    const refused = await run(async () => {
      throw new Error("429 too many requests");
    });
    expect(refused.planSubstituted).toBe(true);
    expect(refused.planningFailure).toBe("the planning call failed: 429 too many requests");
    const declined = await run(async () => ({ content: '{"mode":"single"}' }));
    expect(declined.planSubstituted).toBe(true);
    expect(declined.planningFailure).toBeUndefined();
  });
});
