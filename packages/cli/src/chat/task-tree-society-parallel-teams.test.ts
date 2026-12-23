import { describe, expect, it } from "vitest";
import type { ParsedTaskTreeDispatchReceipt } from "./task-tree-continuation-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type { ChatTaskPlanNode, ChatTaskPlanRole } from "./task-tree-tool.js";
import {
  deriveTaskTreeSocietyParallelTeams,
  selectTaskTreeSocietyParallelTeamNode,
} from "./task-tree-society-parallel-teams.js";

function planNode(input: {
  readonly id: string;
  readonly title: string;
  readonly objective?: string;
  readonly role?: ChatTaskPlanRole;
  readonly lane?: ChatTaskPlanNode["lane"];
  readonly dependsOn?: readonly string[];
}): ChatTaskPlanNode {
  return {
    id: input.id,
    title: input.title,
    objective: input.objective ?? input.title,
    role: input.role ?? "coder",
    lane: input.lane ?? "coder",
    dependsOn: input.dependsOn ?? [],
    successCriteria: [`${input.id} has evidence.`],
    expectedEvidence: [`${input.id} receipt`],
  };
}

function dispatch(nodes: readonly ChatTaskPlanNode[], withContract = true): ParsedTaskTreeDispatchReceipt {
  return {
    task: "Build the autonomous Omega organism from distributed workstreams.",
    nodes,
    ...(withContract ? {
      planningContext: {
        planningIntent: "organism_entry",
        workstreamContract: organismEntryWorkstreamContract(),
      },
    } : {}),
  };
}

const integrateNode = planNode({
  id: "integrate",
  title: "Integrate workstream evidence",
  objective: "Integrate finished lane evidence into the final Omega response.",
  role: "integrator",
  lane: "society",
  dependsOn: ["roadmap-workstream", "memory-workstream", "runtime-workstream"],
});

// The plan's own non-integrator society node over the workstreams: the node that may fan out (SURF-01).
const reviewNode = planNode({
  id: "review-workstreams",
  title: "Review the parallel workstreams",
  objective: "Review each finished workstream's evidence.",
  role: "critic",
  lane: "society",
  dependsOn: ["roadmap-workstream", "memory-workstream", "runtime-workstream"],
});

describe("task-tree society parallel team derivation", () => {
  it.each(["objective", "criteria"])("does not turn capability evidence mentioning integration into an integration owner (%s)", (location) => {
    const capabilityNode = {
      ...planNode({ id: "capabilities", title: "Map capability stack", role: "memory_steward", lane: "society" }),
      objective: location === "objective"
        ? "Map society tools, then report component integration boundaries."
        : "Map the current capability stack.",
      successCriteria: location === "criteria"
        ? ["Relevant organs and tools are named before final synthesis."]
        : ["Capability evidence is mapped."],
    };
    const plan = dispatch([
      capabilityNode,
      planNode({ id: "roadmap-workstream", title: "Advance roadmap workstream" }),
      planNode({ id: "memory-workstream", title: "Advance memory workstream" }),
      planNode({ id: "runtime-workstream", title: "Advance runtime workstream" }),
      integrateNode,
    ]);
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: plan, node: capabilityNode })).toBeUndefined();
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: plan, node: capabilityNode, explicitParallelTeams: ["memory", "runtime"] }))
      .toEqual(["memory", "runtime"]);
    // An integrator joins the plan's answer once: it never fans out, whatever its id or title.
    const integrationOwner = { ...integrateNode, id: "finish", title: "Consolidate findings" };
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: plan, node: integrationOwner })).toBeUndefined();
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: { ...plan, nodes: [...plan.nodes, reviewNode] }, node: reviewNode })).toHaveLength(3);
  });

  it("derives distributed organism workstreams into fixed-society root teams", () => {
    const teams = deriveTaskTreeSocietyParallelTeams({
      dispatch: dispatch([
        planNode({ id: "roadmap-workstream", title: "Advance roadmap workstream" }),
        planNode({ id: "memory-workstream", title: "Advance memory workstream" }),
        planNode({ id: "runtime-workstream", title: "Advance runtime workstream" }),
        reviewNode,
        integrateNode,
      ]),
      node: reviewNode,
    });

    expect(teams).toEqual([
      "roadmap/component workstream evidence synthesis",
      "memory workstream evidence synthesis",
      "runtime/framework/realtime workstream evidence synthesis",
    ]);
  });

  it("derives parallel roadmap and run-status workstreams into two teams", () => {
    const node = {
      ...reviewNode,
      dependsOn: ["roadmap-workstream", "benchmark-workstream"],
    };

    const teams = deriveTaskTreeSocietyParallelTeams({
      dispatch: dispatch([
        planNode({ id: "roadmap-workstream", title: "Advance roadmap workstream" }),
        planNode({ id: "benchmark-workstream", title: "Advance benchmark workstream" }),
        node,
      ]),
      node,
    });

    expect(teams).toEqual([
      "roadmap/component workstream evidence synthesis",
      "benchmark/run-status workstream evidence synthesis",
    ]);
  });

  it("does not derive workstream teams for earlier capability-map society nodes", () => {
    const capabilityNode = planNode({
      id: "capabilities",
      title: "Map capability stack",
      objective: "Map memory, tools, society, runtime, and safety components.",
      role: "memory_steward",
      lane: "society",
    });

    const teams = deriveTaskTreeSocietyParallelTeams({
      dispatch: dispatch([
        capabilityNode,
        planNode({ id: "roadmap-workstream", title: "Advance roadmap workstream", dependsOn: ["capabilities"] }),
        planNode({ id: "memory-workstream", title: "Advance memory workstream", dependsOn: ["capabilities"] }),
        planNode({ id: "runtime-workstream", title: "Advance runtime workstream", dependsOn: ["capabilities"] }),
        integrateNode,
      ]),
      node: capabilityNode,
    });

    expect(teams).toBeUndefined();
  });

  it("derives no teams from workstreams the node does not depend on, or from words in an objective", () => {
    const loose = planNode({ id: "review", title: "Review findings", role: "critic", lane: "society", dependsOn: ["notes"] });
    const teams = deriveTaskTreeSocietyParallelTeams({
      dispatch: dispatch([
        planNode({ id: "roadmap-workstream", title: "Advance roadmap workstream" }),
        planNode({ id: "notes", title: "Collect notes", objective: "Collect memory workstream and runtime workstream notes." }),
        loose,
      ]),
      node: loose,
    });
    expect(teams).toBeUndefined();
  });

  it("fans Omega's own integration out over Omega's own workstream steps, through the steps between", () => {
    const omega = (node: ChatTaskPlanNode): ChatTaskPlanNode => ({ ...node, addedByOmega: "added by Omega: Omega's organism-entry coverage for a request about Omega" } as ChatTaskPlanNode);
    const capabilities = omega(planNode({ id: "capabilities", title: "Map capability stack", role: "memory_steward", lane: "society" }));
    const own = [
      omega(planNode({ id: "roadmap-workstream", title: "Advance roadmap workstream", dependsOn: ["capabilities"] })),
      omega(planNode({ id: "benchmark-workstream", title: "Advance benchmark/run workstream", role: "researcher", lane: "researcher", dependsOn: ["capabilities"] })),
    ];
    const review = omega(planNode({ id: "review", title: "Review parallel workstream evidence", role: "reviewer", dependsOn: own.map((node) => node.id) }));
    const coordinate = omega(planNode({ id: "coordinate", title: "Coordinate parallel workstreams", role: "owner", lane: "direct", dependsOn: ["review"] }));
    const integrate = omega({ ...integrateNode, dependsOn: ["coordinate"] });
    const plan = dispatch([capabilities, ...own, review, coordinate, integrate]);

    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: plan, node: integrate })).toEqual([
      "roadmap/component workstream evidence synthesis",
      "benchmark/run-status workstream evidence synthesis",
    ]);
    // The capability map comes before the workstreams; without the contract nothing derives.
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: plan, node: capabilities })).toBeUndefined();
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: dispatch(plan.nodes, false), node: integrate })).toBeUndefined();
    // A planner's integrator over the same workstream steps never fans out.
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: plan, node: { ...integrateNode, dependsOn: ["coordinate"] } })).toBeUndefined();
  });

  it("honors explicit teams before deriving from the contract", () => {
    const teams = deriveTaskTreeSocietyParallelTeams({
      dispatch: dispatch([integrateNode], false),
      node: integrateNode,
      explicitParallelTeams: ["memory", "runtime", "memory", "roadmap", "ignored"],
    });

    expect(teams).toEqual(["memory", "runtime", "roadmap", "ignored"]);
  });

  it("derives one team per workstream step however many the plan has", () => {
    const names = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
    const node = planNode({
      id: "compare-results",
      title: "Compare the results",
      role: "critic",
      lane: "society",
      dependsOn: names.map((name) => `${name}-workstream`),
    });
    const plan = dispatch([
      ...names.map((name) => planNode({ id: `${name}-workstream`, title: `Check ${name}` })),
      node,
    ]);
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: plan, node })).toEqual(
      names.map((name) => `Check ${name} evidence synthesis`),
    );
  });
  it("selects the first ready society node that can seed parallel teams", () => {
    const capabilityNode = planNode({
      id: "capabilities",
      title: "Map capability stack",
      role: "memory_steward",
      lane: "society",
    });
    const selected = selectTaskTreeSocietyParallelTeamNode({
      dispatch: dispatch([
        capabilityNode,
        planNode({ id: "roadmap-workstream", title: "Advance roadmap workstream" }),
        planNode({ id: "memory-workstream", title: "Advance memory workstream" }),
        planNode({ id: "runtime-workstream", title: "Advance runtime workstream" }),
        integrateNode,
        reviewNode,
      ]),
      readyNodeIds: ["capabilities", "integrate", "review-workstreams"],
    });

    expect(selected).toMatchObject({
      node: { id: "review-workstreams" },
      parallelTeams: [
        "roadmap/component workstream evidence synthesis",
        "memory workstream evidence synthesis",
        "runtime/framework/realtime workstream evidence synthesis",
      ],
    });
  });
});
