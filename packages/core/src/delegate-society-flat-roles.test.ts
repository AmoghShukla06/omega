import { describe, expect, it, vi } from "vitest";
import { createDelegateSocietyTool, type DelegateSocietyOptions } from "./delegate-society-tool.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import { createMockDecompositionProvider, createRecordedWorkerProvider } from "./society-runtime.js";
import { runSocietyTree, type Charter, type RunSocietyTreeOptions } from "./society-tree.js";
import * as societyTree from "./society-tree.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const context = {} as ToolExecutionContext;
const charter: Charter = {
  goal: "Review release evidence",
  successCriteria: ["Read and independently verify the evidence"],
  budget: { steps: 8, depthRemaining: 2 },
  authorityScope: ["read"],
};
const roles = Array.from({ length: 8 }, (_, index) => ({
  name: `specialist-${index}`, description: `Inspect evidence area ${index}`, required: true,
}));
const candidates = roles.map((role) => ({ id: role.name, name: role.name, capabilities: role.description }));
const decompositionProvider = createMockDecompositionProvider([
  { id: "inspect", objective: "Inspect the input evidence", role: "explore", dependsOn: [], successCriterion: "Evidence inspected" },
  { id: "verify", objective: "Independently check the inspection", role: "review", dependsOn: ["inspect"], successCriterion: "Inspection checked" },
]);
const workerProvider = createRecordedWorkerProvider([
  { subtaskId: "inspect", response: "The input evidence was inspected." },
  { subtaskId: "verify", response: "The inspection was independently checked." },
]);

function runtimeOptions(): NonNullable<RunSocietyTreeOptions["runtimeOptions"]> {
  return {
    workerProvider,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider,
    maxPeerRounds: 0,
    workerExecutor: async ({ subtaskId }) => `${subtaskId}: controlled evidence`,
  };
}

/** Observe the real engine receipt; the tool's public replay stream omits learning decisions. */
async function runAdaptiveTool(input: JsonObject, host: Partial<DelegateSocietyOptions> = {}): Promise<{ result: JsonObject; capacities: number[]; seats: number[]; tree: RunSocietyTreeOptions | undefined }> {
  const actualRun = societyTree.runSocietyTree;
  const capacities: number[] = [];
  const seats: number[] = [];
  let tree: RunSocietyTreeOptions | undefined;
  const observation = vi.spyOn(societyTree, "runSocietyTree").mockImplementation(async (...args) => {
    tree ??= args[3];
    const actual = await actualRun(...args);
    for (const application of actual.rootResult.runResult.societyEvolutionApplications ?? []) {
      const selection = application.survivalSelectionApplied;
      if (selection === undefined) continue;
      capacities.push(selection.carryingCapacity);
      seats.push(selection.survivors.length + selection.offspring.length);
    }
    return actual;
  });
  try {
    const result = await createDelegateSocietyTool({ ...runtimeOptions(), workerProvider, ...host })
      .execute(input, context) as JsonObject;
    return { result, capacities, seats, tree };
  } finally {
    observation.mockRestore();
  }
}

describe("explicit delegate flat roles remain separate from child-team width", () => {
  it("runs eight validated roles without inventing a recursive charter", async () => {
    const tool = createDelegateSocietyTool({ ...runtimeOptions(), workerProvider, includeReplayEvents: true });
    const result = await tool.execute({ task: charter.goal, roles: roles.map((role) => role.name) }, context) as JsonObject;
    expect(result["ok"]).toBe(true);
    expect(result["totalNodes"]).toBe(1);
    expect(result["subSocietyCount"]).toBe(0);
    expect((result["events"] as JsonObject[]).filter((event) => event["kind"] === "agent.society.expanded")).toEqual([]);
    expect(result["completedMemberCount"]).toBe(2);
  });

  it("refuses a ninth declared role before provider or member work", async () => {
    let calls = 0;
    const provider = { id: "must-not-run", supports: ["text"] as const, generate: async () => {
      calls += 1;
      return { content: "unexpected" };
    } };
    const tool = createDelegateSocietyTool({ workerProvider: provider, emergenceProvider: provider, decompositionProvider: provider });
    const result = await tool.execute({ task: charter.goal, roles: [...roles.map((role) => role.name), "ninth"] }, context) as JsonObject;
    expect(result["ok"]).toBe(false);
    expect(result["message"]).toContain("1-8");
    expect(calls).toBe(0);
  });

  it.each([2, 5, 6.9, 12, 50])("treats maxAgents=%s as a bounded ceiling rather than a required initial population", async (maxAgents) => {
    const { result, capacities } = await runAdaptiveTool({
      task: charter.goal, maxAgents,
    });
    expect(result["ok"]).toBe(true);
    expect(result["totalNodes"]).toBe(1);
    expect(result["completedMemberCount"]).toBe(2);
    expect(capacities.length).toBeGreaterThan(0);
    expect(new Set(capacities)).toEqual(new Set([Math.min(5, Math.max(2, Math.floor(maxAgents)))]));
  });

  it.each([[3, 5], [8, 8]])("retains adaptive capacity %s roles → %s slots through the tool", async (roleCount, capacity) => {
    const { result, capacities } = await runAdaptiveTool({
      task: charter.goal, roles: roles.slice(0, roleCount).map((role) => role.name), maxAgents: 12,
    });
    expect(result["ok"]).toBe(true);
    expect(result["totalNodes"]).toBe(1);
    expect(capacities.length).toBeGreaterThan(0);
    expect(new Set(capacities)).toEqual(new Set([capacity]));
  });

  it("admits eight explicit flat slots while retaining a child span of five", async () => {
    const result = await runSocietyTree(charter, candidates, {}, {
      spanOfControl: 5,
      maxFlatRoleSlots: 8,
      runtimeOptions: { ...runtimeOptions(), roles },
    });
    expect(result.rootResult.succeeded).toBe(true);
    expect(result.rootNode.base.members).toHaveLength(8);
    expect(result.rootNode.subSocieties).toEqual([]);
  });

  it("a larger flat limit cannot admit a sixth child team", async () => {
    let calls = 0;
    await expect(runSocietyTree(charter, candidates, {}, {
      spanOfControl: 5,
      maxFlatRoleSlots: 8,
      initialSubSocietyCharters: Array.from({ length: 6 }, (_, index) => ({
        ...charter, goal: `Distinct evidence ${index}`, budget: { steps: 2, depthRemaining: 1 },
      })),
      runtimeOptions: { ...runtimeOptions(), roles, workerExecutor: async () => { calls += 1; return "unexpected"; } },
    })).rejects.toThrow(/initial child phase exceeds spanOfControl/);
    expect(calls).toBe(0);
  });

  it("retains default headroom for three formed role slots to grow to five", async () => {
    const result = await runSocietyTree(charter, candidates, {}, {
      runtimeOptions: {
        ...runtimeOptions(),
        roles: roles.slice(0, 3),
        societyLearning: {
          enabled: true,
          survivalPressure: { enabled: true, carryingCapacity: 5, selection: { cullAtRisk: false } },
        },
      },
    });
    expect(result.rootResult.succeeded).toBe(true);
    expect(result.rootNode.base.members).toHaveLength(3);
    const selections = result.rootResult.runResult.societyEvolutionApplications
      ?.flatMap((application) => application.survivalSelectionApplied ? [application.survivalSelectionApplied] : []) ?? [];
    expect(selections.length).toBeGreaterThan(0);
    expect(selections[0]!.carryingCapacity).toBe(5);
    expect(selections[0]!.offspring).toHaveLength(2);
  });

  it.each([0, 1.5, Infinity, NaN])("refuses invalid explicit flat limit %s before formation", async (limit) => {
    await expect(runSocietyTree(charter, candidates, {}, {
      maxFlatRoleSlots: limit,
      runtimeOptions: runtimeOptions(),
    })).rejects.toThrow(/maxFlatRoleSlots must be a positive safe integer/);
  });
});

describe("a host's maxAgents is also how many members a delegated team seats: no hard limit of 5", () => {
  const threeRoles = roles.slice(0, 3).map((role) => role.name);

  it("host maxAgents 50, a call with 3 roles asking for 50: the team seats 50 and may run 50 child teams", async () => {
    const { result, capacities, seats, tree } = await runAdaptiveTool({ task: charter.goal, roles: threeRoles, maxAgents: 50 }, { maxAgents: 50 });
    expect(result["ok"]).toBe(true);
    expect(new Set(capacities)).toEqual(new Set([50]));
    expect(Math.max(...seats)).toBe(50);
    expect(tree).toMatchObject({ spanOfControl: 50, maxFlatRoleSlots: 50 });
  });

  it("host maxAgents Infinity: a call's maxAgents is not capped and child teams are unbounded", async () => {
    const { result, capacities, seats, tree } = await runAdaptiveTool({ task: charter.goal, roles: threeRoles, maxAgents: 200 }, { maxAgents: Number.POSITIVE_INFINITY });
    expect(result["ok"]).toBe(true);
    expect(new Set(capacities)).toEqual(new Set([200]));
    expect(Math.max(...seats)).toBe(200);
    expect(tree).toMatchObject({ spanOfControl: Number.POSITIVE_INFINITY, maxFlatRoleSlots: 200 });
  });

  it("unset, the defaults hold: 3 roles asking for 12 seat 5, and at most 5 child teams", async () => {
    const { capacities, tree } = await runAdaptiveTool({ task: charter.goal, roles: threeRoles, maxAgents: 12 });
    expect(new Set(capacities)).toEqual(new Set([5]));
    expect(tree).toMatchObject({ spanOfControl: 5, maxFlatRoleSlots: 5 });
  });
});
