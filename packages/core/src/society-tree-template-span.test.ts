import { describe, expect, it, vi } from "vitest";
import { addSubSociety, expand, runSocietyTree, type Charter, type RunSocietyTreeOptions } from "./society-tree.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { SocietyCandidate } from "./society-emergence.js";
import { createMockDecompositionProvider } from "./society-runtime.js";

const candidates: readonly SocietyCandidate[] = Array.from({ length: 8 }, (_, index) => ({
  id: `template-${index}`,
  name: `Template ${index}`,
  capabilities: "Gathers information explores problem space Implements solution research Reviews critiques correctness",
}));

function charter(goal: string, depthRemaining = 2): Charter {
  return {
    goal,
    successCriteria: [`Verified result for ${goal}`],
    authorityScope: ["read"],
    budget: { steps: 8, depthRemaining },
  };
}

function fixture() {
  let sequence = 0;
  let bids = 0;
  const workerSocieties: string[] = [];
  const emergence = createMockEmergenceProvider();
  const options: RunSocietyTreeOptions = {
    idGen: () => `span-${++sequence}`,
    spanOfControl: 5,
    runtimeOptions: {
      emergenceProvider: {
        ...emergence,
        generate: async (request) => {
          bids += 1;
          return emergence.generate(request);
        },
      },
      decompositionProvider: createMockDecompositionProvider([
        { id: "inspect", objective: "Inspect the requested evidence", role: "explore", dependsOn: [], successCriterion: "Inspection complete" },
        { id: "verify", objective: "Check the inspection independently", role: "review", dependsOn: ["inspect"], successCriterion: "Verification complete" },
      ]),
      maxPeerRounds: 0,
      workerExecutor: async ({ societyId, subtaskId }) => {
        workerSocieties.push(societyId);
        return `${societyId}:${subtaskId}: verified evidence`;
      },
    },
  };
  return { options, workerSocieties, bids: () => bids };
}

describe("society-tree candidate templates and direct-report span", () => {
  it("executes exactly the three explicit child charters with an eight-template pool", async () => {
    const f = fixture();
    const seeds = ["Inspect files", "Inspect processes", "Inspect release gates"].map((goal) => charter(goal, 1));
    const result = await runSocietyTree(charter("Review release posture"), candidates, { societyId: "root" }, {
      ...f.options,
      initialSubSocietyCharters: seeds,
    });

    expect(result.rootResult.succeeded).toBe(true);
    expect(result.events.filter((event) => event.kind === "agent.society.expanded").map((event) => event.metadata?.["goal"]))
      .toEqual(seeds.map((seed) => seed.goal));
    expect(new Set(f.workerSocieties).size).toBe(4);
    expect(f.workerSocieties).toHaveLength(8);
    // Every role can still bid against all templates at every node; none are truncated to fit width.
    expect(f.bids()).toBe(4 * 3 * candidates.length);
  });

  it("does not manufacture another charter for a large unassigned pool", async () => {
    const f = fixture();
    const result = await runSocietyTree(charter("A single review"), candidates, { societyId: "root" }, f.options);
    expect(result.rootResult.succeeded).toBe(true);
    expect(result.events.filter((event) => event.kind === "agent.society.expanded")).toEqual([]);
    expect(new Set(f.workerSocieties)).toEqual(new Set(["root"]));
    expect(f.bids()).toBe(3 * candidates.length);
  });

  it("allows spanOfControl=2 with undeclared default roles and runs bounded child societies at depth >= 1", async () => {
    const f = fixture();
    const seeds = ["Component A", "Component B"].map((goal) => charter(goal, 1));
    const result = await runSocietyTree(charter("Composite deliverable", 2), candidates, { societyId: "root" }, {
      ...f.options,
      spanOfControl: 2,
      initialSubSocietyCharters: seeds,
    });
    expect(result.rootResult.succeeded).toBe(true);
    expect(result.metrics.maxDepthReached).toBeGreaterThanOrEqual(1);
    expect(result.rootResult.subResults.size).toBe(2);
  });

  it("refuses six direct child charters before any formation or worker call", async () => {
    const f = fixture();
    await expect(runSocietyTree(charter("Review"), candidates, { societyId: "root" }, {
      ...f.options,
      initialSubSocietyCharters: Array.from({ length: 6 }, (_, index) => charter(`Independent lane ${index}`, 1)),
    })).rejects.toThrow(/spanOfControl/);
    expect(f.bids()).toBe(0);
    expect(f.workerSocieties).toEqual([]);
  });

  it.each([6, 20])("seats %s declared roles past the span, and their members take turns", async (count) => {
    const f = fixture();
    let working = 0;
    let peak = 0;
    const done: string[] = [];
    const result = await runSocietyTree({ ...charter("Review"), budget: { steps: 2 * count, depthRemaining: 2 } }, candidates, { societyId: "root" }, {
      ...f.options,
      runtimeOptions: {
        ...f.options.runtimeOptions,
        roles: Array.from({ length: count }, (_, index) => ({ name: `role-${index}`, description: `Review evidence area ${index}`, required: true })),
        maxConcurrentSubtasks: 2,
        termination: { maxSubtaskRuns: 2 * count, maxRounds: 2 * count },
        decompositionProvider: createMockDecompositionProvider(Array.from({ length: count }, (_, index) => ({
          id: `area-${index}`, objective: `Review evidence area ${index}`, role: "explore", dependsOn: [], successCriterion: `Area ${index} is reviewed`,
        }))),
        workerExecutor: async ({ subtaskId }) => {
          working += 1;
          peak = Math.max(peak, working);
          await new Promise((resolve) => setTimeout(resolve, 2));
          working -= 1;
          done.push(subtaskId);
          return `${subtaskId}: verified evidence`;
        },
      },
    });
    expect(result.rootResult.succeeded).toBe(true);
    expect(result.rootNode.base.members).toHaveLength(count);
    expect(new Set(done).size).toBe(count);
    expect(peak).toBe(2);
  });

  it("refuses more roles than a limit the host set itself, before any formation or worker call", async () => {
    const f = fixture();
    await expect(runSocietyTree(charter("Review"), candidates, { societyId: "root" }, {
      ...f.options,
      maxFlatRoleSlots: 5,
      runtimeOptions: {
        ...f.options.runtimeOptions,
        roles: Array.from({ length: 6 }, (_, index) => ({ name: `role-${index}`, description: "Review evidence", required: true })),
      },
    })).rejects.toThrow("Society tree flat role phase exceeds maxFlatRoleSlots.");
    expect(f.bids()).toBe(0);
    expect(f.workerSocieties).toEqual([]);
  });

  it("records formed assignments instead of presenting every candidate as an assigned member", async () => {
    const f = fixture();
    const result = await runSocietyTree(charter("Review"), candidates, { societyId: "root" }, f.options);
    const formed = result.trace.events.find((event) => event.kind === "agent.society.formed")?.society;
    expect(formed).toBeDefined();
    expect(result.rootNode.base).toEqual(formed);
    expect(result.rootNode.members).toEqual(formed!.members);
    expect(result.rootNode.members).toHaveLength(3);
  });

  it("allows a candidate beyond the span boundary to win all configured roles", async () => {
    const f = fixture();
    const result = await runSocietyTree(charter("Review"), candidates, { societyId: "root" }, {
      ...f.options,
      runtimeOptions: {
        ...f.options.runtimeOptions,
        emergenceProvider: {
          id: "last-template-wins",
          supports: ["text"],
          billing: "free",
          generate: async (request) => ({
            content: JSON.stringify({ fitScore: String(request.messages[0]?.content).includes("CANDIDATE: Template 7") ? 99 : 1 }),
          }),
        },
      },
    });
    expect(result.rootNode.base.members.map((member) => member.endpoint.id))
      .toEqual(["template-7", "template-7", "template-7"]);
  });

  it("refuses an enabled survival capacity above span before provider work", async () => {
    const f = fixture();
    await expect(runSocietyTree(charter("Review"), candidates, {}, {
      ...f.options,
      runtimeOptions: {
        ...f.options.runtimeOptions,
        societyLearning: { enabled: true, survivalPressure: { enabled: true, carryingCapacity: 6 } },
      },
    })).rejects.toThrow(/survival capacity exceeds spanOfControl/);
    expect(f.bids()).toBe(0);
    expect(f.workerSocieties).toEqual([]);
  });

  it("refuses a survival capacity above span when societyLearning omits enabled (learning is on by default)", async () => {
    const f = fixture();
    await expect(runSocietyTree(charter("Review"), candidates, {}, {
      ...f.options,
      runtimeOptions: {
        ...f.options.runtimeOptions,
        societyLearning: { survivalPressure: { enabled: true, carryingCapacity: 6 } },
      },
    })).rejects.toThrow(/survival capacity exceeds spanOfControl/);
    expect(f.bids()).toBe(0);
    expect(f.workerSocieties).toEqual([]);
  });

  it("keeps unassigned topology empty when formation fails", async () => {
    const f = fixture();
    const result = await runSocietyTree(charter("Review"), candidates, { societyId: "root" }, {
      ...f.options,
      runtimeOptions: {
        ...f.options.runtimeOptions,
        emergenceProvider: {
          id: "unavailable-formation",
          supports: ["text"],
          billing: "free",
          generate: async () => { throw new Error("formation unavailable"); },
        },
      },
    });
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootResult.terminationReason).toContain("formSociety blocked");
    expect(result.rootNode.base.members).toEqual([]);
    expect(result.rootNode.members).toEqual([]);
    expect(f.workerSocieties).toEqual([]);
    expect(result.events.filter((event) => event.kind === "agent.society.expanded")).toEqual([]);
  });

  it("keeps assignments empty when the deadline expires before formation", async () => {
    const f = fixture();
    const result = await runSocietyTree(charter("Review"), candidates, {}, { ...f.options, maxWallClockMs: 0 });
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootResult.terminationReason).toContain("maxWallClockMs");
    expect(result.rootNode.base.members).toEqual([]);
    expect(result.rootNode.members).toEqual([]);
    expect(f.bids()).toBe(0);
    expect(f.workerSocieties).toEqual([]);
  });

  it("retains real formation after a member deadline without inventing overflow or repair work", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      let started!: () => void;
      const startedPromise = new Promise<void>((resolve) => { started = resolve; });
      const run = runSocietyTree(charter("Review"), candidates, { societyId: "root" }, {
        ...f.options,
        maxWallClockMs: 100,
        runtimeOptions: {
          ...f.options.runtimeOptions,
          workerExecutor: async ({ signal }) => {
            started();
            return new Promise<string>((_resolve, reject) => {
              if (signal?.aborted) reject(signal.reason);
              else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          },
        },
      });
      await startedPromise;
      await vi.advanceTimersByTimeAsync(100);
      const result = await run;
      const formed = result.trace.events.find((event) => event.kind === "agent.society.formed")?.society;
      expect(formed).toBeDefined();
      expect(result.rootResult.succeeded).toBe(false);
      expect(result.rootResult.terminationReason).toContain("maxWallClockMs");
      expect(result.rootNode.base).toEqual(formed);
      expect(result.rootNode.members).toEqual(formed!.members);
      expect(result.events.filter((event) => event.kind === "agent.society.expanded")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves five settled teams and admits measured repair in its later execution phase", async () => {
    const f = fixture();
    const seeds = Array.from({ length: 5 }, (_, index) => charter(`Independent lane ${index}`, 1));
    let rootVerifications = 0;
    const liveChildren = new Set<string>();
    let peakChildren = 0;
    const rootMemberChildCounts: number[] = [];
    const result = await runSocietyTree(charter("Review"), candidates, { societyId: "root" }, {
      ...f.options,
      initialSubSocietyCharters: seeds,
      beforeNode: ({ nodeId }) => {
        if (nodeId === "root") return;
        liveChildren.add(nodeId);
        peakChildren = Math.max(peakChildren, liveChildren.size);
      },
      afterNode: ({ nodeId }) => { liveChildren.delete(nodeId); },
      beforeMemberTask: ({ nodeId }) => {
        if (nodeId === "root") rootMemberChildCounts.push(liveChildren.size);
      },
      verifyNode: async ({ nodeId }) => ({ ok: nodeId !== "root" || ++rootVerifications > 1 }),
    });
    expect(result.rootResult.succeeded).toBe(true);
    expect(result.rootNode.subSocieties).toHaveLength(6);
    expect(result.rootNode.subSocieties.slice(0, 5).map((child) => child.charter))
      .toEqual(seeds.map((seed) => ({ ...seed, parentEscalation: result.rootNode.manager.endpoint })));
    expect(result.rootNode.subSocieties.every((child) => child.status === "returning")).toBe(true);
    expect(result.rootNode.members.filter((member) => member.duties?.some((duty) => duty.startsWith("sub-society:"))))
      .toHaveLength(6);
    expect(result.rootNode.members.filter((member) => member.duties === undefined)).toHaveLength(3);
    expect(result.events.filter((event) => event.metadata?.["trigger"] === "grow-on-struggle"
      && event.kind === "agent.society.expanded")).toHaveLength(1);
    expect(new Set(f.workerSocieties).size).toBe(7);
    expect(peakChildren).toBe(5);
    expect(rootMemberChildCounts).toEqual([0, 0]);
    expect(liveChildren.size).toBe(0);
  });

  it("cannot add a sixth pending child but settled history frees a live slot", async () => {
    const f = fixture();
    const result = await runSocietyTree(charter("Review"), candidates, { societyId: "root" }, f.options);
    let parent = result.rootNode;
    for (let index = 0; index < 5; index++) {
      const child = expand(parent, charter(`Child ${index}`, 1), candidates, f.options);
      expect(child).not.toBeNull();
      expect(child!.members).toEqual([]);
      parent = addSubSociety(parent, child!);
    }
    expect(expand(parent, charter("Sixth child", 1), candidates, f.options)).toBeNull();
    const settled = { ...parent, subSocieties: parent.subSocieties.map((child, index) =>
      index === 0 ? { ...child, status: "returning" as const } : child) };
    expect(expand(settled, charter("Replacement child", 1), candidates, f.options)).not.toBeNull();
  });
});
