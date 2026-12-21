import { mkdtemp, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createOmegaDelegatedWorkArtifactRecord,
  createOmegaWorktreeLease,
  FileOmegaDelegatedWorkArtifactStore,
} from "@omega/core";
import { createTaskTreeClaimCoordinator, loadTaskTreeClaims } from "./task-tree-claims.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";

const node = {
  id: "implement",
  title: "Implement",
  objective: "Edit the migration.",
  role: "coder" as const,
  lane: "coder" as const,
  dependsOn: [],
  successCriteria: ["done"],
  expectedEvidence: ["test"],
  writeScope: ["packages/core/src/migrations/0042.ts"],
  resourceClaims: ["migration:0042"],
};

describe("task-tree claims", () => {
  it("persists a path/resource lease and rejects a conflicting lane", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "omega-task-tree-claims-"));
    try {
      await mkdir(path.join(workspace, ".omega"), { recursive: true });
      const coordinator = createTaskTreeClaimCoordinator(workspace)!;
      const first = await coordinator.admit(originForTaskPlanNode("ship", node));
      expect(first.ok).toBe(true);
      expect(first.claim).toMatchObject({
        paths: ["packages/core/src/migrations/0042.ts"],
        resources: ["migration:0042"],
      });

      const conflicting = await coordinator.admit(
        originForTaskPlanNode("other", {
          ...node,
          id: "other-implement",
        }),
      );
      expect(conflicting.ok).toBe(false);
      expect(conflicting.reason).toContain("claim_conflict");

      const snapshot = await loadTaskTreeClaims(workspace);
      expect(snapshot.active).toHaveLength(1);
      expect(snapshot.active[0]?.paths).toEqual([
        "packages/core/src/migrations/0042.ts",
        "resource:migration:0042",
      ]);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("releases a lane's claim when it settles or never starts, so a dependent lane on the same files starts", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "omega-task-tree-claims-"));
    try {
      await mkdir(path.join(workspace, ".omega"), { recursive: true });
      const running = new Set<string>();
      const coordinator = createTaskTreeClaimCoordinator(workspace, {
        laneRunning: (taskId) => running.has(taskId),
      })!;
      const dependent = { ...node, id: "verify", dependsOn: ["implement"] };

      const first = await coordinator.admit(originForTaskPlanNode("ship", node));
      expect(first.ok).toBe(true);
      running.add("lane-a");
      coordinator.hold!(first.claim!, "lane-a");
      expect((await coordinator.admit(originForTaskPlanNode("ship", dependent))).ok).toBe(false);

      running.delete("lane-a"); // the lane settled
      const second = await coordinator.admit(originForTaskPlanNode("ship", dependent));
      expect(second.ok).toBe(true);
      expect(
        (await loadTaskTreeClaims(workspace)).latest.find(
          (lease) => lease.leaseId === first.claim!.leaseIds[0],
        )?.status,
      ).toBe("released");

      // A lane refused after admission (for example the runtime was not ready) gives the claim back at once.
      await coordinator.release!(second.claim!, "task-tree lane did not start");
      expect((await coordinator.admit(originForTaskPlanNode("ship", node))).ok).toBe(true);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("shows existing delegated-work leases in the same claims view", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "omega-task-tree-claims-"));
    try {
      const store = new FileOmegaDelegatedWorkArtifactStore(
        path.join(workspace, ".omega/delegated-work.json"),
      );
      await store.save(
        createOmegaDelegatedWorkArtifactRecord({
          artifact: createOmegaWorktreeLease({
            owner: { id: "other-lane", kind: "workflow_node" },
            paths: ["packages/cli/src/chat/tui/App.tsx"],
          }),
        }),
      );
      const snapshot = await loadTaskTreeClaims(workspace);
      expect(snapshot.active[0]).toMatchObject({ owner: { id: "other-lane" } });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
