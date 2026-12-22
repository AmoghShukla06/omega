import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, RunSocietyTreeOptions, SocietyTreeResult, SocietyTreeStreamEvent, runSocietyTree } from "@omega/core";
import { runSociety } from "./run-society.js";
import type { SocietyEvent } from "./contract.js";

const engine = vi.hoisted(() => ({ run: vi.fn<typeof runSocietyTree>() }));
vi.mock("@omega/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/core")>(),
  runSocietyTree: engine.run,
  resolveSocietyFanOutConcurrency: () => 4,
}));

const provider: ModelProvider = {
  id: "unused-protocol-replay",
  supports: ["text"],
  generate: async () => { throw new Error("Protocol replay must not call a model"); },
};

function replay(events: readonly Pick<SocietyTreeStreamEvent, "kind" | "nodeId" | "metadata">[]): void {
  engine.run.mockImplementation(async (_charter, _candidates, _policy, options: RunSocietyTreeOptions = {}): Promise<SocietyTreeResult> => {
    events.forEach((event, sequence) => options.onEvent?.({
      protocol: "omega-society-tree-event/v0", runId: "replay", sequence,
      timestamp: "2026-09-10T00:00:00.000Z", ...event,
    }));
    // Keep the real terminal result contract, including leaf subResults and canonical receipts.
    // Only the chosen events above reach the adapter; this fixture uses no model or external tools.
    const core = await vi.importActual<typeof import("@omega/core")>("@omega/core");
    return core.runSocietyTree({
      goal: "Protocol replay", successCriteria: ["Protocol replay complete"],
      budget: { steps: 3, depthRemaining: 0 }, authorityScope: ["inspect"],
    }, [{ id: "replay-worker", name: "Replay worker", capabilities: "explore" }], { societyId: "root" }, {
      runId: "replay",
      runtimeOptions: {
        maxPeerRounds: 0,
        decompositionAuthority: "fixed",
        decompositionProvider: core.createMockDecompositionProvider([
          { id: "replay-task", objective: "Replay events", role: "explore", dependsOn: [], successCriterion: "Protocol replay complete" },
        ]),
        workerExecutor: async () => "Protocol replay complete",
        roles: [{ name: "explore", description: "Replay events", required: true }],
      },
    });
  });
}

describe("society member event identity", () => {
  beforeEach(() => { engine.run.mockReset(); });

  it("preserves child society nodes without counting their delegation edges as members", async () => {
    replay([
      { kind: "agent.society.expanded", nodeId: "root", metadata: { goal: "Review" } },
      { kind: "agent.society.expanded", nodeId: "child", metadata: { parentId: "root", goal: "Inspect" } },
      // Core child-node delegation: taskId/fromId identify an edge, not a member assignment.
      { kind: "agent.task.delegated", nodeId: "child", metadata: { fromId: "manager", taskId: "child-task", depthRemaining: 1 } },
      { kind: "agent.task.delegated", nodeId: "child", metadata: { memberId: "researcher-1", subtaskId: "s1", objective: "Read evidence" } },
      { kind: "agent.task.completed", nodeId: "child", metadata: { memberId: "researcher-1", subtaskId: "s1", ok: true, summary: "Read" } },
    ]);
    const events: SocietyEvent[] = [];
    const result = await runSociety({ text: "Review" }, { provider }, (event) => events.push(event));

    expect(result.tree.nodes.get("root")?.childIds).toEqual(["child"]);
    expect(result.tree.nodes.get("child")?.title).toBe("Inspect");
    expect(result.tree.totalAgents).toBe(1);
    expect(result.tree.nodes.get("child")?.agents).toEqual([
      expect.objectContaining({ id: "researcher-1", status: "ok" }),
    ]);
    expect(events.filter((event) => event.kind === "agent.start")).toHaveLength(1);
  });

  it("retains an explicitly named agent and ignores unattributed progress and completion", async () => {
    replay([
      { kind: "agent.task.delegated", nodeId: "root", metadata: { memberId: "agent", subtaskId: "s1", objective: "Inspect" } },
      { kind: "agent.task.progress", nodeId: "root", metadata: { memberId: "agent", text: "Reading" } },
      { kind: "agent.task.progress", nodeId: "root", metadata: { text: "Unattributed" } },
      { kind: "agent.task.completed", nodeId: "root", metadata: { ok: true, summary: "Unattributed" } },
      { kind: "agent.task.completed", nodeId: "root", metadata: { memberId: "agent", ok: false, summary: "Evidence unavailable" } },
      { kind: "agent.control", nodeId: "root", metadata: { action: "steered", actor: "user:operator", taskId: "s1", scope: "member", reason: "add evidence" } },
      { kind: "agent.mesh.message", nodeId: "root", metadata: { from: "agent", to: "reviewer", content: "Evidence unavailable" } },
    ]);
    const events: SocietyEvent[] = [];
    const result = await runSociety({ text: "Review" }, { provider }, (event) => events.push(event));

    expect(result.tree.totalAgents).toBe(1);
    expect(result.tree.nodes.get("root")?.agents).toEqual([
      expect.objectContaining({ id: "agent", status: "failed", activity: "Evidence unavailable" }),
    ]);
    expect(events.filter((event) => event.kind === "agent.delta")).toEqual([
      { kind: "agent.delta", nodeId: "root", agentId: "agent", text: "Reading" },
    ]);
    expect(events.filter((event) => event.kind === "agent.end")).toHaveLength(1);
    expect(events.filter((event) => event.kind === "agent.control")).toEqual([
      expect.objectContaining({ kind: "agent.control", nodeId: "root", action: "steered", actor: "user:operator",
        taskId: "s1", scope: "member", reason: "add evidence" }),
    ]);
    expect(result.tree.messages).toEqual([
      expect.objectContaining({ from: "agent", to: "reviewer", content: "Evidence unavailable" }),
    ]);
  });
});
