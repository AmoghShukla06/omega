/**
 * A society run that stops (budget, cost, tool allowance or time) while a step waits for its place in the run's width:
 * the step that joins finished parts (`integrate`) and a waiting bid ask no model once their turn comes. The finished
 * parts stay the answer, and the joining step is on the record as not run, with the reason.
 */
import { describe, expect, it } from "vitest";
import { createSocietyRunLimiter } from "./society-run-limiter.js";
import {
  runSociety,
  type SocietyRunResult,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { runSocietyTree, type RunSocietyTreeOptions } from "./society-tree.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const candidates = ["ada", "bo", "cy"].map((id) => ({
  id,
  name: id,
  capabilities: "general work",
}));
const textOf = (request: ModelRequest): string =>
  request.messages
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Kind = "plan" | "bid" | "member" | "join" | "other";

/**
 * Plans `parts` parts for every goal, and does and joins them. The budget is `budget` answered calls; `late` is every
 * call, of any kind, that started once it was spent. `hangs` calls are answered only by their cancel.
 */
function meteredModel({
  parts = 2,
  budget = Infinity,
  hangs = (_kind: Kind): boolean => false,
} = {}) {
  const seen = {
    answered: 0,
    started: { plan: 0, bid: 0, member: 0, join: 0, other: 0 },
    late: [] as Kind[],
    done: [] as string[],
  };
  const spent = (): boolean => seen.answered >= budget;
  const provider: ModelProvider = {
    id: "metered",
    supports: ["text"],
    async generate(request) {
      const id = request.agent.id ?? "";
      const text = textOf(request);
      const part = /Complete subtask s\d+: write (part \d+ of \S+)/.exec(text)?.[1];
      const kind: Kind = /planner/.test(id)
        ? "plan"
        : id === "society-emergence-orchestrator"
          ? "bid"
          : part !== undefined
            ? "member"
            : /integrat/i.test(request.agent.name + text)
              ? "join"
              : "other";
      seen.started[kind] += 1;
      if (spent()) seen.late.push(kind);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, hangs(kind) ? 120_000 : 3);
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
      if (kind === "bid") return { content: '{"fitScore": 80, "rationale": "fits"}' };
      if (part !== undefined) {
        seen.done.push(part);
        return { content: `WROTE ${part}.` };
      }
      if (kind !== "plan") return { content: "every part in one answer" };
      const goal = /Society goal: (\S+)/.exec(text)?.[1] ?? "root";
      const subtasks = Array.from({ length: parts }, (_, i) => ({
        id: `s${i + 1}`,
        objective: `write part ${i + 1} of ${goal}`,
        role: "implement",
        dependsOn: [],
        successCriterion: `part ${i + 1} is written`,
      }));
      return {
        content: JSON.stringify({ mode: "society", rationale: "independent parts", subtasks }),
      };
    },
  };
  return { provider, seen, spent };
}

function teamsRun(
  teams: number,
  provider: ModelProvider,
  runtimeOptions: Partial<SocietyRuntimeOptions>,
  tree: Partial<RunSocietyTreeOptions>,
) {
  const team = (goal: string, depthRemaining: number) => ({
    goal,
    successCriteria: ["done"],
    budget: { steps: 20, depthRemaining },
    authorityScope: ["inspect"],
  });
  return runSocietyTree(
    team("root", 2),
    candidates,
    {},
    {
      initialSubSocietyCharters: Array.from({ length: teams }, (_, i) => team(`team-${i + 1}`, 1)),
      spanOfControl: teams,
      ...tree,
      runtimeOptions: {
        workerProvider: provider,
        askMember: false,
        roleSource: "fixed",
        maxPeerRounds: 0,
        maxConcurrentSubtasks: 4,
        ...runtimeOptions,
      },
    },
  );
}
const lanesDone = (run: SocietyRunResult): number =>
  (run.subtaskExecution ?? []).filter((lane) => lane.state === "done").length;

describe("a run that stops while teams wait to join their finished parts", () => {
  // 20 plans, 40 members and 20 joins at width 2: these budgets end while many finished teams wait to join.
  for (const budget of [36, 48, 58, 62, 70]) {
    it(`20 teams at width 2, a budget of ${budget} calls: no call starts once it is spent, and every finished part is kept`, async () => {
      const { provider, seen, spent } = meteredModel({ budget });
      const limiter = createSocietyRunLimiter(2);
      const { rootResult } = await teamsRun(
        20,
        provider,
        { runLimiter: limiter, integrate: true },
        { getWorkBlockReason: () => (spent() ? "budget spent" : undefined) },
      );
      expect(seen.late).toEqual([]);
      expect(rootResult.terminationReason).toBe("terminated: budget spent");
      expect(seen.done.length).toBeGreaterThan(0);
      for (const part of seen.done) expect(rootResult.mergedArtifact).toContain(`WROTE ${part}.`);
      let waited = 0;
      for (const { runResult } of rootResult.subResults.values()) {
        const { integration } = runResult;
        if (lanesDone(runResult) === 0 || integration?.outcome === "integrated") continue;
        waited += 1;
        expect(integration).toEqual({
          outcome: "not-run",
          readSubtaskIds: [],
          reason: "the run starts no more work: budget spent",
        });
        expect(runResult.status).toBe("partial");
        expect(runResult.finalAnswer).toContain("WROTE part");
        expect(runResult.finalAnswer).toContain(
          "The parts were not integrated: the run starts no more work: budget spent",
        );
      }
      expect(waited).toBeGreaterThan(2);
      expect(limiter.active() + limiter.waiting()).toBe(0);
    }, 60_000);
  }

  it("the run's own time limit: the teams that waited say so, and their finished parts are kept", async () => {
    const { provider, seen } = meteredModel({ hangs: (kind) => kind === "join" });
    const limiter = createSocietyRunLimiter(2);
    const { rootResult } = await teamsRun(
      8,
      provider,
      { runLimiter: limiter, integrate: true },
      { maxWallClockMs: 3_000 },
    );
    expect(rootResult.terminationReason).toBe("terminated: maxWallClockMs:3000");
    expect(seen.started.join).toBe(2);
    expect(seen.done.length).toBe(16);
    for (const part of seen.done) expect(rootResult.mergedArtifact).toContain(`WROTE ${part}.`);
    const records = [...rootResult.subResults.values()].map((team) => team.runResult.integration);
    expect(records.filter((record) => record?.outcome === "not-run")).toHaveLength(6);
    for (const record of records) expect(record?.reason).toBeTruthy();
    expect(limiter.active() + limiter.waiting()).toBe(0);
  }, 60_000);

  it("without a run-wide limit nothing waits, and the joining step runs as before", async () => {
    const { provider, seen, spent } = meteredModel({ budget: 8 });
    const { rootResult } = await teamsRun(
      2,
      provider,
      { integrate: true },
      { getWorkBlockReason: () => (spent() ? "budget spent" : undefined) },
    );
    expect(seen.started.join).toBeGreaterThan(0);
    for (const team of rootResult.subResults.values())
      expect(team.runResult.integration?.outcome).toBe("integrated");
  }, 60_000);
});

describe("one society whose joining step waits for its turn", () => {
  /** Two parts at width 1, with another holder in the way of the joining step; `during` runs while the step waits. */
  async function joinedLate(options: Partial<SocietyRuntimeOptions>, during: () => void) {
    const limiter = createSocietyRunLimiter(1);
    let ended = 0;
    const calls: string[] = [];
    const run = await runSociety(
      "two notes",
      candidates,
      {},
      {
        roleSource: "fixed",
        askMember: false,
        maxPeerRounds: 0,
        maxConcurrentSubtasks: 2,
        durableDispatch: { inMemory: true },
        runLimiter: limiter,
        decompositionProvider: {
          id: "planner",
          supports: ["text"],
          generate: async () => ({
            content: JSON.stringify({
              mode: "society",
              rationale: "two notes",
              subtasks: ["s1", "s2"].map((id) => ({
                id,
                objective: `write ${id}`,
                role: "implement",
                dependsOn: [],
                successCriterion: `${id} is written`,
              })),
            }),
          }),
        },
        workerExecutor: async ({ subtaskId, context }) => {
          calls.push(context?.fixRound !== undefined ? `fix ${subtaskId}` : subtaskId);
          ended += 1;
          if (ended === (options.completionCheck !== undefined ? 3 : 2)) {
            // Asked for now, so it is ahead of the joining step in the queue.
            void limiter.run(async () => {
              await sleep(20);
              during();
            });
          }
          return `WROTE ${subtaskId}${context?.fixRound !== undefined ? " again" : ""}.`;
        },
        integrate: async () => {
          calls.push("join");
          return "both notes in one answer";
        },
        ...options,
      },
    );
    return { run, calls };
  }

  it("the budget is spent during the wait: the parts are the answer", async () => {
    let spent = false;
    const { run, calls } = await joinedLate(
      { getWorkBlockReason: () => (spent ? "budget spent" : undefined) },
      () => (spent = true),
    );
    expect(calls).toEqual(["s1", "s2"]);
    expect(run.integration).toEqual({
      outcome: "not-run",
      readSubtaskIds: [],
      reason: "the run starts no more work: budget spent",
    });
    expect(run.status).toBe("partial");
    for (const id of ["s1", "s2"]) expect(run.finalAnswer).toContain(`WROTE ${id}.`);
  });

  it("the society's clock runs out during the wait: the same, with the clock as the reason", async () => {
    let now = 0;
    const { run, calls } = await joinedLate(
      { clock: () => now, termination: { maxWallClockMs: 60_000 } },
      () => (now = 60_000),
    );
    expect(calls).toEqual(["s1", "s2"]);
    expect(run.integration?.outcome).toBe("not-run");
    expect(run.integration?.reason).toBe("no time was left on the run's clock");
    for (const id of ["s1", "s2"]) expect(run.finalAnswer).toContain(`WROTE ${id}.`);
  });

  it("the budget is spent after the fix round, before the parts are joined again: the fixed parts are the answer", async () => {
    let spent = false;
    let checks = 0;
    const { run, calls } = await joinedLate(
      {
        getWorkBlockReason: () => (spent ? "budget spent" : undefined),
        completionCheck: () => {
          checks += 1;
          return checks === 1
            ? { passed: false, reason: "s1 is too short", failedSubtaskIds: ["s1"] }
            : { passed: true };
        },
      },
      () => (spent = true),
    );
    expect(calls).toEqual(["s1", "s2", "join", "fix s1"]);
    expect(run.fixRound?.outcome).toBe("ran");
    expect(run.integration?.reason).toBe("the run starts no more work: budget spent");
    expect(run.finalAnswer).toContain("WROTE s1 again.");
    expect(run.finalAnswer).toContain("WROTE s2.");
  });

  it("verifier-only: a verifier is not asked, and parts that nothing checks are joined all the same", async () => {
    for (const verified of [true, false]) {
      let spent = false;
      let asked = 0;
      const { run } = await joinedLate(
        {
          getWorkBlockReason: () => (spent ? "budget spent" : undefined),
          integratorMode: "verifier-only",
          ...(verified
            ? {
                integrationVerifier: () => {
                  asked += 1;
                  return { passed: true, checksRun: 1 };
                },
              }
            : {}),
        },
        () => (spent = true),
      );
      expect(asked).toBe(0);
      expect(run.integration?.outcome).toBe(verified ? "not-run" : "integrated");
      for (const id of ["s1", "s2"]) expect(run.finalAnswer).toContain(`WROTE ${id}.`);
    }
  });
});

describe("a run that stops while bids wait", () => {
  it("20 teams at width 2: no bid is sent once the budget is spent, and every team says what stopped it", async () => {
    for (const budget of [45, 90]) {
      const { provider, seen, spent } = meteredModel({ budget });
      const limiter = createSocietyRunLimiter(2);
      const { rootResult } = await teamsRun(
        20,
        provider,
        { runLimiter: limiter, emergenceProvider: provider, roleMinimumFitScore: 70 },
        { getWorkBlockReason: () => (spent() ? "budget spent" : undefined) },
      );
      expect(seen.started.bid).toBeGreaterThan(0);
      expect(seen.late).toEqual([]);
      expect(rootResult.subResults.size).toBe(20);
      for (const team of rootResult.subResults.values())
        expect(team.terminationReason).toBe("terminated: budget spent");
      for (const part of seen.done) expect(rootResult.mergedArtifact).toContain(`WROTE ${part}.`);
      expect(limiter.active() + limiter.waiting()).toBe(0);
    }
  }, 60_000);
});
