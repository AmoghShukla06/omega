/**
 * The run-wide member limit, measured on real society runs: a run-wide limiter (`runLimiter`, from
 * `createSocietyRunLimiter(n)`) bounds how many members work at once across the WHOLE run (every node, the teams
 * seeded under the root, and every society a member starts from inside its own work, such as `delegate_to_society`),
 * not per node. Each test sums the members working at once across every node of a three-level run and expects the
 * peak to be exactly the configured width. Without one, every society keeps its own `maxConcurrentSubtasks`, as before.
 *
 * Also: a member that starts a society gives its turn back while that society runs (a width of 1 nested three levels
 * finishes instead of deadlocking); a spent budget stops admission at every depth, delegated societies included;
 * cancellation and a member past its time limit hold no turn afterwards.
 */
import { describe, expect, it } from "vitest";
import { createDelegateSocietyTool } from "./delegate-society-tool.js";
import {
  runSocietyTree,
  createMockDecompositionProvider,
  type RunSocietyTreeOptions,
} from "./society-tree.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ToolExecutionContext } from "./types.js";
import { createSocietyRunLimiter } from "./society-run-limiter.js";

/** A width for the whole run: the run-wide limiter, and the same width for the root's own waves. */
const runWide = (width: number) => ({
  maxConcurrentSubtasks: width,
  runLimiter: createSocietyRunLimiter(width),
});

const candidates = [
  { id: "researcher", name: "researcher", capabilities: "research explore" },
  { id: "implementer", name: "implementer", capabilities: "implement build" },
  { id: "critic", name: "critic", capabilities: "review verify" },
];
const PARTS = 3;
const plan = () =>
  createMockDecompositionProvider(
    Array.from({ length: PARTS }, (_, i) => ({
      id: `part-${i + 1}`,
      objective: `Part ${i + 1}`,
      role: "explore",
      dependsOn: [],
      successCriterion: "done",
    })),
  );
const noModel: ModelProvider = {
  id: "no-model",
  supports: ["text"],
  generate: async () => ({ content: "done" }),
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Members working right now, summed over every node of every society of the run, and the highest it reached. */
function gauge() {
  let now = 0;
  let peak = 0;
  let started = 0;
  return {
    async work(ms: number) {
      now += 1;
      started += 1;
      peak = Math.max(peak, now);
      try {
        await sleep(ms);
      } finally {
        now -= 1;
      }
    },
    get peak() {
      return peak;
    },
    get now() {
      return now;
    },
    get started() {
      return started;
    },
  };
}

type Gauge = ReturnType<typeof gauge>;

/**
 * A tree whose root seeds two parallel teams (level 1); every member of a level below `levels` starts a society of
 * its own from inside its work (level + 1), as `delegate_to_society` does, and works before and after it.
 */
async function nestedTree(
  level: number,
  levels: number,
  meter: Gauge,
  extra: Partial<RunSocietyTreeOptions["runtimeOptions"]> = {},
  tree: Partial<RunSocietyTreeOptions> = {},
): Promise<void> {
  await runSocietyTree(
    {
      goal: `level ${level}`,
      successCriteria: ["done"],
      budget: { steps: 20, depthRemaining: 2 },
      authorityScope: ["inspect"],
    },
    candidates,
    {},
    {
      ...(level === 1
        ? {
            initialSubSocietyCharters: ["team a", "team b"].map((goal) => ({
              goal,
              successCriteria: ["done"],
              budget: { steps: 20, depthRemaining: 1 },
              authorityScope: ["inspect"],
            })),
          }
        : {}),
      ...tree,
      runtimeOptions: {
        // Every nested society asks for a width of 8 of its own; the run's limit still decides.
        maxConcurrentSubtasks: 8,
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: plan(),
        workerExecutor: async () => {
          await meter.work(4);
          if (level < levels) await nestedTree(level + 1, levels, meter);
          await meter.work(4);
          return "done";
        },
        ...extra,
      },
    },
  );
}

describe("the run-wide member limit", () => {
  for (const width of [1, 4, 8]) {
    it(`three nested levels at width ${width}: the summed peak across every node is exactly ${width}`, async () => {
      const meter = gauge();
      await nestedTree(1, 3, meter, runWide(width));
      expect(meter.peak).toBe(width);
      expect(meter.now).toBe(0);
    }, 60_000);
  }

  it("a delegate_to_society society started inside a member takes its turns from the run", async () => {
    const meter = gauge();
    const delegate = createDelegateSocietyTool({
      workerProvider: noModel,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: plan(),
      maxConcurrentSubtasks: 8,
      fanOutAdmission: false,
      workerExecutor: async () => {
        await meter.work(4);
        return "done";
      },
    });
    await nestedTree(1, 1, meter, {
      ...runWide(2),
      workerExecutor: async () => {
        await meter.work(4);
        await delegate.execute({ task: "check every part" }, {} as unknown as ToolExecutionContext);
        return "done";
      },
    });
    expect(meter.started).toBeGreaterThan(9); // the delegated societies' members ran too
    expect(meter.peak).toBe(2);
  }, 60_000);

  it("a spent budget starts no further member at any depth, delegated societies included", async () => {
    const meter = gauge();
    let spentAt: number | undefined;
    const budget = () => (spentAt !== undefined ? "tokens:100" : undefined);
    const delegate = createDelegateSocietyTool({
      workerProvider: noModel,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: plan(),
      maxConcurrentSubtasks: 8,
      fanOutAdmission: false,
      workerExecutor: async () => {
        await meter.work(4);
        if (meter.started >= 6) spentAt ??= meter.started;
        return "done";
      },
    });
    await nestedTree(
      1,
      1,
      meter,
      {
        ...runWide(2),
        workerExecutor: async () => {
          await meter.work(4);
          if (meter.started >= 6) spentAt ??= meter.started;
          await delegate.execute(
            { task: "check every part" },
            {} as unknown as ToolExecutionContext,
          );
          return "done";
        },
      },
      { getWorkBlockReason: budget },
    );
    expect(spentAt).toBeDefined();
    // Only the members already working when it was spent finish (at most the width); nothing new starts anywhere.
    expect(meter.started - spentAt!).toBeLessThanOrEqual(2);
  }, 60_000);

  it("a canceled run gives back every turn and starts nothing more", async () => {
    const { createSocietyRunLimiter } = await import("./society-run-limiter.js");
    const limiter = createSocietyRunLimiter(1);
    const meter = gauge();
    const controller = new AbortController();
    const run = nestedTree(
      1,
      3,
      meter,
      {
        maxConcurrentSubtasks: 1,
        runLimiter: limiter,
        workerExecutor: async () => {
          await meter.work(4);
          if (meter.started === 3) controller.abort(new Error("canceled"));
          return "done";
        },
      },
      { signal: controller.signal },
    );
    await expect(run).rejects.toThrow();
    const startedAtCancel = meter.started;
    await sleep(50);
    expect(meter.started).toBe(startedAtCancel);
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  }, 20_000);

  it("a member past its time limit gives its turn back to the next one", async () => {
    const { createSocietyRunLimiter } = await import("./society-run-limiter.js");
    const limiter = createSocietyRunLimiter(1);
    let members = 0;
    await nestedTree(1, 1, gauge(), {
      maxConcurrentSubtasks: 1,
      runLimiter: limiter,
      termination: { perSubtaskMs: 30 },
      // Never answers; stops only when its time limit aborts it.
      workerExecutor: (input) =>
        new Promise<string>((_, reject) => {
          members += 1;
          input.signal?.addEventListener("abort", () => reject(new Error("timed out")), {
            once: true,
          });
        }),
    });
    expect(members).toBeGreaterThan(1);
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  }, 20_000);

  for (const width of [1, 4]) {
    it(`a member that starts two societies at once: both take turns from the run (width ${width}, summed peak ${width})`, async () => {
      const meter = gauge();
      await nestedTree(1, 1, meter, {
        ...runWide(width),
        workerExecutor: async () => {
          await meter.work(4);
          await Promise.all([nestedTree(2, 2, meter), nestedTree(2, 2, meter)]);
          return "done";
        },
      });
      expect(meter.started).toBeGreaterThan(9 * 3);
      expect(meter.peak).toBe(width);
    }, 60_000);
  }

  it("a member that starts a second society while the first waits to take its turn back: no stall, summed peak 1", async () => {
    const { createSocietyRunLimiter, societyRunTurnHeld } = await import(
      "./society-run-limiter.js"
    );
    const limiter = createSocietyRunLimiter(1);
    const meter = gauge();
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    let caughtTheWindow = 0;
    await nestedTree(1, 1, meter, {
      maxConcurrentSubtasks: 1,
      runLimiter: limiter,
      termination: { perSubtaskMs: 5_000 },
      workerExecutor: async () => {
        await meter.work(4);
        let aDone = 0;
        const a = nestedTree(2, 2, meter, {
          workerExecutor: async () => {
            await meter.work(4);
            aDone += 1;
            return "done";
          },
        });
        // B starts once A's members are done and A waits in the queue to take the member's turn back.
        const b = (async () => {
          const until = Date.now() + 200;
          while (
            !(aDone === PARTS && !societyRunTurnHeld() && limiter.waiting() > 0) &&
            Date.now() < until
          )
            await tick();
          if (Date.now() < until) caughtTheWindow += 1;
          await nestedTree(2, 2, meter);
        })();
        await Promise.all([a, b]);
        return "done";
      },
    });
    expect(caughtTheWindow).toBeGreaterThan(0);
    expect(meter.peak).toBe(1);
    // 9 members in the run; each starts A (3 members, one work each) and B (3 members, two works each).
    expect(meter.started).toBe(9 + 9 * PARTS + 9 * PARTS * 2);
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  }, 60_000);

  it("a member whose own society is canceled by that society's signal still works on a turn afterwards", async () => {
    const meter = gauge();
    let canceledSocieties = 0;
    await nestedTree(1, 1, meter, {
      ...runWide(1),
      workerExecutor: async () => {
        await meter.work(4);
        // A society with a signal of its own (a tool's time limit, a caller's controller) is canceled mid-run; the
        // member goes on working.
        const controller = new AbortController();
        await nestedTree(
          2,
          2,
          meter,
          {
            workerExecutor: async () => {
              await meter.work(4);
              controller.abort(new Error("the society's own time limit"));
              return "done";
            },
          },
          { signal: controller.signal },
        ).catch(() => {
          canceledSocieties += 1;
        });
        await meter.work(4);
        await nestedTree(2, 2, meter);
        return "done";
      },
    });
    expect(canceledSocieties).toBe(9);
    expect(meter.peak).toBe(1);
  }, 60_000);

  it("seeded teams that grow helpers on struggle keep to the run's width", async () => {
    const meter = gauge();
    await nestedTree(1, 1, meter, runWide(2), {
      verifyNode: async () => ({ ok: false, reason: "not proven yet" }),
    });
    expect(meter.started).toBeGreaterThan(9); // helpers grew and ran
    expect(meter.peak).toBe(2);
  }, 60_000);

  it("a parent past its time limit while its society waits: no child starts afterwards and no turn is held", async () => {
    const { createSocietyRunLimiter } = await import("./society-run-limiter.js");
    const limiter = createSocietyRunLimiter(1);
    let childStarts = 0;
    const child = (signal: AbortSignal | undefined) =>
      runSocietyTree(
        {
          goal: "child",
          successCriteria: ["done"],
          budget: { steps: 20, depthRemaining: 1 },
          authorityScope: ["inspect"],
        },
        candidates,
        {},
        {
          ...(signal !== undefined ? { signal } : {}),
          runtimeOptions: {
            maxConcurrentSubtasks: 8,
            emergenceProvider: createMockEmergenceProvider(),
            decompositionProvider: plan(),
            workerExecutor: async () => {
              childStarts += 1;
              await sleep(40);
              return "done";
            },
          },
        },
      );
    await runSocietyTree(
      {
        goal: "parent",
        successCriteria: ["done"],
        budget: { steps: 20, depthRemaining: 1 },
        authorityScope: ["inspect"],
      },
      candidates,
      {},
      {
        runtimeOptions: {
          maxConcurrentSubtasks: 1,
          runLimiter: limiter,
          termination: { perSubtaskMs: 60 },
          emergenceProvider: createMockEmergenceProvider(),
          decompositionProvider: plan(),
          workerExecutor: async (input) => {
            await child(input.signal);
            return "done";
          },
        },
      },
    );
    const afterParent = childStarts;
    await sleep(150);
    expect(childStarts).toBe(afterParent);
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  }, 60_000);

  it("spanOfControl and maxDepth take any value: a tree with spanOfControl Infinity runs, and helpers grow past depth 8 when the charter allows it", async () => {
    const wide = await runSocietyTree(
      {
        goal: "wide",
        successCriteria: ["done"],
        budget: { steps: 20, depthRemaining: 2 },
        authorityScope: ["inspect"],
      },
      candidates,
      {},
      {
        spanOfControl: Number.POSITIVE_INFINITY,
        initialSubSocietyCharters: Array.from({ length: 7 }, (_, i) => ({
          goal: `team ${i + 1}`,
          successCriteria: ["done"],
          budget: { steps: 4, depthRemaining: 1 },
          authorityScope: ["inspect"],
        })),
        runtimeOptions: {
          maxConcurrentSubtasks: 4,
          emergenceProvider: createMockEmergenceProvider(),
          decompositionProvider: plan(),
          workerExecutor: async () => "done",
        },
      },
    );
    expect(wide.rootNode.subSocieties.length).toBe(7); // the old default refused more than 5 teams
    const deep = await runSocietyTree(
      {
        goal: "deep",
        successCriteria: ["done"],
        budget: { steps: 3, depthRemaining: 12 },
        authorityScope: ["inspect"],
      },
      candidates,
      {},
      {
        runtimeOptions: {
          maxConcurrentSubtasks: 2,
          emergenceProvider: createMockEmergenceProvider(),
          decompositionProvider: plan(),
          workerExecutor: async () => "done",
        },
        verifyNode: async () => ({ ok: false, reason: "not proven yet" }),
      },
    );
    expect(JSON.stringify(deep.events)).not.toContain("maxDepth exceeded");
    expect(deep.metrics.maxDepthReached).toBeGreaterThan(8);
  }, 120_000);

  it("a delegation storm: every model call, planners included, keeps to the run's width", async () => {
    let now = 0;
    let peak = 0;
    const counted =
      <T>(work: () => Promise<T>) =>
      async () => {
        now += 1;
        peak = Math.max(peak, now);
        try {
          return await work();
        } finally {
          now -= 1;
        }
      };
    const mockPlan = plan();
    const planner = {
      ...mockPlan,
      generate: (request: Parameters<typeof mockPlan.generate>[0]) =>
        counted(async () => {
          await sleep(2);
          return mockPlan.generate(request);
        })(),
    };
    const storm = async (level: number): Promise<void> => {
      await runSocietyTree(
        {
          goal: `level ${level}`,
          successCriteria: ["done"],
          budget: { steps: 20, depthRemaining: 1 },
          authorityScope: ["inspect"],
        },
        candidates,
        {},
        {
          runtimeOptions: {
            maxConcurrentSubtasks: 8,
            emergenceProvider: createMockEmergenceProvider(),
            decompositionProvider: planner,
            workerExecutor: async () => {
              await counted(() => sleep(3))();
              if (level < 4) await storm(level + 1); // every member delegates, four levels deep
              return "done";
            },
          },
        },
      );
    };
    const { createSocietyRunLimiter } = await import("./society-run-limiter.js");
    const limiter = createSocietyRunLimiter(2);
    await runSocietyTree(
      {
        goal: "storm",
        successCriteria: ["done"],
        budget: { steps: 20, depthRemaining: 1 },
        authorityScope: ["inspect"],
      },
      candidates,
      {},
      {
        runtimeOptions: {
          maxConcurrentSubtasks: 2,
          runLimiter: limiter,
          emergenceProvider: createMockEmergenceProvider(),
          decompositionProvider: plan(),
          workerExecutor: async () => {
            await counted(() => sleep(3))();
            await storm(2);
            return "done";
          },
        },
      },
    );
    expect(peak).toBe(2);
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  }, 120_000);

  it("a member that passes its own run's limiter to the society it starts does not deadlock at width 1", async () => {
    const { createSocietyRunLimiter } = await import("./society-run-limiter.js");
    const limiter = createSocietyRunLimiter(1);
    const meter = gauge();
    await nestedTree(1, 1, meter, {
      maxConcurrentSubtasks: 1,
      runLimiter: limiter,
      workerExecutor: async () => {
        await meter.work(2);
        await runSocietyTree(
          {
            goal: "same limiter",
            successCriteria: ["done"],
            budget: { steps: 20, depthRemaining: 1 },
            authorityScope: ["inspect"],
          },
          candidates,
          {},
          {
            runtimeOptions: {
              maxConcurrentSubtasks: 1,
              runLimiter: limiter,
              emergenceProvider: createMockEmergenceProvider(),
              decompositionProvider: plan(),
              workerExecutor: async () => {
                await meter.work(2);
                return "done";
              },
            },
          },
        );
        return "done";
      },
    });
    expect(meter.peak).toBe(1);
    expect(meter.started).toBeGreaterThan(9);
    expect(limiter.active()).toBe(0);
  }, 60_000);

  it("a society whose member's work has ended admits no further member, even without the member's signal", async () => {
    // The member starts a society and returns without waiting for it, as a member the runtime gave up on (past its
    // time limit and the abort drain) has ended: the society may finish what it started but starts nothing new.
    const { createSocietyRunLimiter } = await import("./society-run-limiter.js");
    const limiter = createSocietyRunLimiter(1);
    let childStarts = 0;
    const children: Promise<unknown>[] = [];
    await runSocietyTree(
      {
        goal: "parent",
        successCriteria: ["done"],
        budget: { steps: 20, depthRemaining: 1 },
        authorityScope: ["inspect"],
      },
      candidates,
      {},
      {
        runtimeOptions: {
          maxConcurrentSubtasks: 1,
          runLimiter: limiter,
          emergenceProvider: createMockEmergenceProvider(),
          decompositionProvider: plan(),
          workerExecutor: async () => {
            children.push(
              runSocietyTree(
                {
                  goal: "child",
                  successCriteria: ["done"],
                  budget: { steps: 20, depthRemaining: 1 },
                  authorityScope: ["inspect"],
                },
                candidates,
                {},
                {
                  runtimeOptions: {
                    maxConcurrentSubtasks: 8,
                    emergenceProvider: createMockEmergenceProvider(),
                    decompositionProvider: plan(),
                    workerExecutor: async () => {
                      childStarts += 1;
                      await sleep(20);
                      return "done";
                    },
                  },
                },
              ).catch(() => undefined),
            );
            return "done"; // returns before its society has formed
          },
        },
      },
    );
    await Promise.all(children);
    await sleep(50);
    expect(childStarts).toBe(0);
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  }, 60_000);

  it("without a run-wide limiter every society keeps its own width, as before: a nested society asking for 8 runs 8 under a parent at width 1", async () => {
    const parent = gauge();
    const inner = gauge();
    await runSocietyTree(
      {
        goal: "parent",
        successCriteria: ["done"],
        budget: { steps: 20, depthRemaining: 1 },
        authorityScope: ["inspect"],
      },
      candidates,
      {},
      {
        runtimeOptions: {
          // No maxConcurrentSubtasks and no runLimiter: the parent runs its members one at a time.
          emergenceProvider: createMockEmergenceProvider(),
          decompositionProvider: partsPlan(2),
          workerExecutor: async () => {
            await parent.work(2);
            await runSocietyTree(
              {
                goal: "inner",
                successCriteria: ["done"],
                budget: { steps: 20, depthRemaining: 1 },
                authorityScope: ["inspect"],
              },
              candidates,
              {},
              {
                runtimeOptions: {
                  maxConcurrentSubtasks: 8,
                  emergenceProvider: createMockEmergenceProvider(),
                  decompositionProvider: partsPlan(8),
                  workerExecutor: async () => {
                    await inner.work(20);
                    return "done";
                  },
                },
              },
            );
            return "done";
          },
        },
      },
    );
    expect(parent.peak).toBe(1);
    expect(inner.started).toBe(16);
    expect(inner.peak).toBe(8);
  }, 60_000);

  it("with no depth limit, a 20-level chain at width 1 stops at a spent token budget and starts no member after it", async () => {
    const limiter = createSocietyRunLimiter(1);
    const BUDGET = 1_000;
    let tokens = 0;
    let started = 0;
    let deepest = 0;
    let startedAtStop: number | undefined;
    const level = async (n: number): Promise<void> => {
      await runSocietyTree(
        {
          goal: `level ${n}`,
          successCriteria: ["done"],
          budget: { steps: 20, depthRemaining: 1 },
          authorityScope: ["inspect"],
        },
        candidates,
        {},
        {
          ...(n === 1
            ? { getWorkBlockReason: () => (tokens >= BUDGET ? `tokens:${BUDGET}` : undefined) }
            : {}),
          runtimeOptions: {
            ...(n === 1 ? { maxConcurrentSubtasks: 1, runLimiter: limiter } : {}),
            emergenceProvider: createMockEmergenceProvider(),
            decompositionProvider: partsPlan(1),
            workerExecutor: async () => {
              started += 1;
              deepest = Math.max(deepest, n);
              await sleep(1);
              tokens += 100; // each member spends 100 tokens
              if (tokens >= BUDGET) startedAtStop ??= started;
              if (n < 20) await level(n + 1);
              return "done";
            },
          },
        },
      );
    };
    await level(1);
    expect(startedAtStop).toBe(10);
    expect(started).toBe(startedAtStop); // 0 member starts after the stop
    expect(deepest).toBe(10);
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  }, 60_000);

  it("with no depth limit, a delegation cycle stops at the run's time limit and starts nothing afterwards", async () => {
    let starts = 0;
    const context = {} as unknown as ToolExecutionContext;
    // Every member of every delegated society delegates again: only the run's time limit ends it.
    const delegate = createDelegateSocietyTool({
      workerProvider: noModel,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: partsPlan(1),
      fanOutAdmission: false,
      maxDepth: Number.POSITIVE_INFINITY,
      workerExecutor: async () => {
        starts += 1;
        await sleep(2);
        await delegate.execute({ task: "delegate again" }, context);
        return "done";
      },
    });
    await runSocietyTree(
      {
        goal: "cycle",
        successCriteria: ["done"],
        budget: { steps: 20, depthRemaining: 1 },
        authorityScope: ["inspect"],
      },
      candidates,
      {},
      {
        runtimeOptions: {
          termination: { maxWallClockMs: 300 },
          emergenceProvider: createMockEmergenceProvider(),
          decompositionProvider: partsPlan(1),
          workerExecutor: async () => {
            starts += 1;
            await delegate.execute({ task: "delegate" }, context);
            return "done";
          },
        },
      },
    );
    const atStop = starts;
    expect(atStop).toBeGreaterThan(3); // the cycle ran several levels deep
    await sleep(300);
    expect(starts).toBe(atStop);
  }, 60_000);
});

/** A plan of `count` independent parts. */
function partsPlan(count: number) {
  return createMockDecompositionProvider(
    Array.from({ length: count }, (_, i) => ({
      id: `part-${i + 1}`,
      objective: `Part ${i + 1}`,
      role: "explore",
      dependsOn: [],
      successCriterion: "done",
    })),
  );
}

/**
 * A member dispatched while the run still admitted members, whose start comes after the run's time limit (its setup,
 * held here by `beforeMemberTask`, ran past it), does not start: the run's admission is checked again right before
 * each member starts, on the default path (no run-wide limiter) as on a run-wide one.
 */
describe("no member starts after the run's time limit, though it was dispatched before it", () => {
  const LIMIT_MS = 250;
  /** Holds each member that reaches its start before the stop until well after it (`at` is when the run began). */
  const holdPastStop = (at: () => number) => async () => {
    const wait = at() + LIMIT_MS + 60 - Date.now();
    if (wait > 0) await sleep(wait);
  };

  it.each([10, 30])(
    "a nested society of %i members, with no run-wide limiter: none starts after the stop",
    async (width) => {
      let nestedStarts = 0;
      let rootStarts = 0;
      const t0 = Date.now();
      await runSocietyTree(
        {
          goal: "parent",
          successCriteria: ["done"],
          budget: { steps: 20, depthRemaining: 1 },
          authorityScope: ["inspect"],
        },
        candidates,
        {},
        {
          runtimeOptions: {
            termination: { maxWallClockMs: LIMIT_MS },
            emergenceProvider: createMockEmergenceProvider(),
            decompositionProvider: partsPlan(1),
            workerExecutor: async () => {
              rootStarts += 1;
              await runSocietyTree(
                {
                  goal: "inner",
                  successCriteria: ["done"],
                  budget: { steps: 200, depthRemaining: 1 },
                  authorityScope: ["inspect"],
                },
                candidates,
                {},
                {
                  beforeMemberTask: holdPastStop(() => t0),
                  runtimeOptions: {
                    maxConcurrentSubtasks: width,
                    emergenceProvider: createMockEmergenceProvider(),
                    decompositionProvider: partsPlan(width),
                    workerExecutor: async () => {
                      nestedStarts += 1;
                      return "done";
                    },
                  },
                },
              );
              return "done";
            },
          },
        },
      );
      expect(rootStarts).toBe(1);
      expect(nestedStarts).toBe(0);
    },
    60_000,
  );

  it("a delegation cycle: a delegated member whose start comes after the stop does not start", async () => {
    let t0 = 0;
    const startsAfterStop: number[] = [];
    let starts = 0;
    const context = {} as unknown as ToolExecutionContext;
    const delegate = createDelegateSocietyTool({
      workerProvider: noModel,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: partsPlan(3),
      fanOutAdmission: false,
      maxDepth: Number.POSITIVE_INFINITY,
      beforeMemberTask: holdPastStop(() => t0),
      workerExecutor: async () => {
        starts += 1;
        if (Date.now() >= t0 + LIMIT_MS + 60) startsAfterStop.push(Date.now() - t0);
        await delegate.execute({ task: "delegate again" }, context);
        return "done";
      },
    });
    t0 = Date.now();
    await runSocietyTree(
      {
        goal: "cycle",
        successCriteria: ["done"],
        budget: { steps: 20, depthRemaining: 1 },
        authorityScope: ["inspect"],
      },
      candidates,
      {},
      {
        runtimeOptions: {
          termination: { maxWallClockMs: LIMIT_MS },
          emergenceProvider: createMockEmergenceProvider(),
          decompositionProvider: partsPlan(1),
          workerExecutor: async () => {
            await delegate.execute({ task: "delegate" }, context);
            return "done";
          },
        },
      },
    );
    expect(startsAfterStop).toEqual([]);
    expect(starts).toBe(0); // every delegated member reached its start only after the stop
  }, 60_000);
});
