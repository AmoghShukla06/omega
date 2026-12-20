/**
 * Durable dispatch makes a society run durable (audit F-L07-10), through the public SDK.
 *
 *  - p1b: run 1 (queue file, societyId `durable-desk`) completes `s1`, then dies in `s2`. A re-run with
 *    `durableDispatch.resume: true` runs only `s2` and reuses `s1`'s recorded artifact, whose digest the
 *    queue log recorded when `s1` settled. It used to execute `s1` again, with no lease.
 *  - A lane whose lease was not granted never executes: a re-run without `resume` fails `s1` with a reason
 *    instead of running it outside the queue.
 *  - p1c: two unrelated runs with default ids on one queue file get distinct random society ids and do not
 *    merge. Both used to be `sr-1`, and the second run's lanes deduplicated against the first run's items.
 *  - Work items are keyed `societyId/subtaskId`.
 *  - `resume` reuses an artifact only for the same work: a changed plan that reuses a subtask id, or a
 *    subtask whose dependency now hands it a different artifact, is not reused (verify HIGH-2), and a
 *    recorded artifact that no longer matches its digest is not reused either (verify MEDIUM-3).
 *  - Changed work runs again under its own item, `societyId/subtaskId#workSha256`, and the receipt names it
 *    with the parts that changed (`rerunSubtasks`); a dependent that now receives a different artifact runs
 *    again too, and a later resume of the same work reuses those items. At c1cc26894 a
 *    resumed run whose plan reworded a subtask under the same id failed that subtask unrun.
 *  - A done item that records no work digest is refused, fail-closed, with its own reason.
 *
 * Zero spend: executor members only.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createCapabilityScorerProvider,
  createMockDecompositionProvider,
  createWorkQueue,
  runSociety,
  type SocietyCandidate,
  type SocietyRuntimeOptions
} from "./index.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
];
const ROLES = [
  { name: "researcher", description: "gathers facts from primary sources", required: true },
  { name: "reviewer", description: "checks claims for errors and gaps", required: true }
];
const PLAN = [
  { id: "s1", objective: "step one", role: "explore", dependsOn: [], successCriterion: "x" },
  { id: "s2", objective: "step two", role: "review", dependsOn: ["s1"], successCriterion: "y" }
];

function queueFile(): string {
  return join(mkdtempSync(join(tmpdir(), "omega-society-resume-")), "queue.jsonl");
}

function options(queueFilePath: string, extra: Partial<SocietyRuntimeOptions>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createCapabilityScorerProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    maxPeerRounds: 0,
    ...extra,
    durableDispatch: { enabled: true, queueFilePath, ...extra.durableDispatch }
  };
}

/** Run 1: `s1` completes, then the run is aborted while `s2` executes (the process dies in lane 2). */
async function crashAfterFirstLane(queueFilePath: string): Promise<string[]> {
  const executed: string[] = [];
  const controller = new AbortController();
  await expect(runSociety("two step goal", CANDIDATES, { societyId: "durable-desk" }, options(queueFilePath, {
    signal: controller.signal,
    workerExecutor: async ({ subtaskId }) => {
      executed.push(subtaskId);
      if (subtaskId === "s2") controller.abort();
      return `run-1 artifact for ${subtaskId}`;
    }
  }))).rejects.toThrow();
  return executed;
}

describe("a durable society re-run (audit p1b)", () => {
  it("with resume: true skips the lane the log shows completed and reuses its recorded artifact", async () => {
    const queueFilePath = queueFile();
    expect(await crashAfterFirstLane(queueFilePath)).toEqual(["s1", "s2"]);

    const executed: string[] = [];
    const result = await runSociety("two step goal", CANDIDATES, { societyId: "durable-desk" }, options(queueFilePath, {
      durableDispatch: { enabled: true, queueFilePath, resume: true },
      workerExecutor: async ({ subtaskId, context }) => {
        executed.push(subtaskId);
        return `run-2 artifact for ${subtaskId} after ${context.dependencyContext.includes("run-1 artifact for s1") ? "s1" : "nothing"}`;
      }
    }));

    expect(executed).toEqual(["s2"]);
    expect(result.status).toBe("completed");
    expect(result.mergedArtifact).toContain("run-1 artifact for s1");
    expect(result.mergedArtifact).toContain("run-2 artifact for s2 after s1");
    expect(result.durableDispatch).toMatchObject({ resumed: 1, resumedSubtaskIds: ["s1"], leased: 1, completed: 1, errors: [] });

    const done = createWorkQueue({ filePath: queueFilePath }).list({ state: "done" });
    const s1 = done.find((item) => item.payload["workItemId"] === "durable-desk/s1");
    expect(s1?.result).toMatchObject({
      artifact: "run-1 artifact for s1",
      artifactSha256: createHash("sha256").update("run-1 artifact for s1").digest("hex"),
      workSha256: expect.stringMatching(/^[0-9a-f]{64}$/)
    });
  });

  it("records the digest of each part of the work on the done item, and names no re-run when the work is the same", async () => {
    const queueFilePath = queueFile();
    await crashAfterFirstLane(queueFilePath);
    const result = await runSociety("two step goal", CANDIDATES, { societyId: "durable-desk" }, options(queueFilePath, {
      durableDispatch: { enabled: true, queueFilePath, resume: true },
      workerExecutor: async ({ subtaskId }) => `run-2 artifact for ${subtaskId}`
    }));
    expect(result.durableDispatch?.rerunSubtasks).toEqual([]);
    const hex = expect.stringMatching(/^[0-9a-f]{64}$/);
    const s1 = createWorkQueue({ filePath: queueFilePath }).list({ state: "done" })
      .find((item) => item.payload["workItemId"] === "durable-desk/s1");
    expect(s1?.result).toEqual({
      artifact: "run-1 artifact for s1",
      artifactSha256: createHash("sha256").update("run-1 artifact for s1").digest("hex"),
      workSha256: hex,
      workPartsSha256: { objective: hex, role: hex, successCriterion: hex, dependsOn: hex, dependencyArtifactSha256: hex }
    });
  });

  it("with resume: true runs a subtask whose work changed under its own item, keyed on the work, never on the old artifact (the verify's P1)", async () => {
    const queueFilePath = queueFile();
    expect(await crashAfterFirstLane(queueFilePath)).toEqual(["s1", "s2"]);

    // Same society id, goal B: a new plan whose first subtask is other work under the same id.
    const changed = [
      { id: "s1", objective: "summarise the weather in Oslo", role: "explore", dependsOn: [], successCriterion: "x" },
      { id: "s2", objective: "step two", role: "review", dependsOn: ["s1"], successCriterion: "y" }
    ];
    const resumeB = (executed: string[]) => runSociety("weather goal", CANDIDATES, { societyId: "durable-desk" }, {
      ...options(queueFilePath, { durableDispatch: { enabled: true, queueFilePath, resume: true, replan: true } }),
      decompositionProvider: createMockDecompositionProvider(changed),
      workerExecutor: async ({ subtaskId }) => { executed.push(subtaskId); return `weather artifact for ${subtaskId}`; }
    });
    const executed: string[] = [];
    const result = await resumeB(executed);

    // s1 ran under a fresh item key with the reason; A's artifact is never reused, and both lanes ran.
    expect(executed).toEqual(["s1", "s2"]);
    expect(result.status).toBe("completed");
    expect(result.mergedArtifact).not.toContain("run-1 artifact for s1");
    expect(result.mergedArtifact).toContain("weather artifact for s1");
    expect(result.durableDispatch).toMatchObject({ resumed: 0, resumedSubtaskIds: [], leased: 2, completed: 2, errors: [] });
    expect(result.durableDispatch?.rerunSubtasks).toEqual([
      { subtaskId: "s1", workItemId: expect.stringMatching(/^durable-desk\/s1#[0-9a-f]{64}$/), reason: "work changed: objective" }
    ]);
    const freshKey = result.durableDispatch!.rerunSubtasks[0]!.workItemId;
    const done = createWorkQueue({ filePath: queueFilePath }).list({ state: "done" });
    const byKey = (key: string) => done.find((item) => item.payload["workItemId"] === key);
    expect(byKey("durable-desk/s1")?.result?.["artifact"]).toBe("run-1 artifact for s1");
    expect(byKey(freshKey)?.result?.["artifact"]).toBe("weather artifact for s1");
    expect(freshKey.endsWith(`#${String(byKey(freshKey)?.result?.["workSha256"])}`)).toBe(true);
    expect(JSON.stringify(result.trace)).toContain('"kind":"durable-rerun"');

    // A later resume of the same goal B reuses the changed work's own item, and runs nothing.
    const again: string[] = [];
    const third = await resumeB(again);
    expect(again).toEqual([]);
    expect(third.status).toBe("completed");
    expect(third.durableDispatch).toMatchObject({ resumedSubtaskIds: ["s1", "s2"], rerunSubtasks: [], errors: [] });
    expect(third.mergedArtifact).toContain("weather artifact for s1");
    expect(third.mergedArtifact).not.toContain("run-1 artifact for s1");
  });

  it("with resume: true runs again a dependent whose re-run dependency now hands it a different artifact", async () => {
    const queueFilePath = queueFile();
    const plan = (first: string) => [
      { id: "s1", objective: first, role: "explore", dependsOn: [], successCriterion: "x" },
      { id: "s2", objective: "step two", role: "review", dependsOn: ["s1"], successCriterion: "y" },
      { id: "s3", objective: "step three", role: "review", dependsOn: ["s2"], successCriterion: "z" }
    ];
    // Run 1: s1 and s2 complete, then the process dies in s3.
    const controller = new AbortController();
    await expect(runSociety("three step goal", CANDIDATES, { societyId: "chain-desk" }, {
      ...options(queueFilePath, { signal: controller.signal }),
      decompositionProvider: createMockDecompositionProvider(plan("step one")),
      workerExecutor: async ({ subtaskId }) => {
        if (subtaskId === "s3") controller.abort();
        return `run-1 artifact for ${subtaskId}`;
      }
    })).rejects.toThrow();

    // Run 2 rewords s1: s1 runs again, so s2 receives a different artifact and runs again too.
    const executed: string[] = [];
    const result = await runSociety("three step goal", CANDIDATES, { societyId: "chain-desk" }, {
      ...options(queueFilePath, { durableDispatch: { enabled: true, queueFilePath, resume: true, replan: true } }),
      decompositionProvider: createMockDecompositionProvider(plan("step one, reworded")),
      workerExecutor: async ({ subtaskId }) => { executed.push(subtaskId); return `run-2 artifact for ${subtaskId}`; }
    });

    expect(executed).toEqual(["s1", "s2", "s3"]);
    expect(result.status).toBe("completed");
    expect(result.mergedArtifact).not.toContain("run-1 artifact");
    expect(result.durableDispatch?.resumedSubtaskIds).toEqual([]);
    expect(result.durableDispatch?.rerunSubtasks.map(({ subtaskId, reason }) => ({ subtaskId, reason }))).toEqual([
      { subtaskId: "s1", reason: "work changed: objective" },
      { subtaskId: "s2", reason: "work changed: dependency artifacts" }
    ]);
    expect(result.durableDispatch?.errors).toEqual([]);
  });

  it("with resume: true runs again a subtask whose dependency now hands it a different artifact", async () => {
    const queueFilePath = queueFile();
    // s1's quoted criterion is unmet in run 1, so s1 is degraded (its item settles failed) and still feeds s2,
    // which completes; the run then dies in s3.
    const plan = [
      { id: "s1", objective: "step one", role: "explore", dependsOn: [], successCriterion: 'names exactly "READY"' },
      { id: "s2", objective: "step two", role: "review", dependsOn: ["s1"], successCriterion: "y" },
      { id: "s3", objective: "step three", role: "review", dependsOn: ["s2"], successCriterion: "z" }
    ];
    const controller = new AbortController();
    await expect(runSociety("three step goal", CANDIDATES, { societyId: "dep-desk" }, {
      ...options(queueFilePath, { signal: controller.signal }),
      decompositionProvider: createMockDecompositionProvider(plan),
      workerExecutor: async ({ subtaskId }) => {
        if (subtaskId === "s3") controller.abort();
        return subtaskId === "s1" ? "not yet" : `run-1 artifact for ${subtaskId}`;
      }
    })).rejects.toThrow();

    const executed: string[] = [];
    const result = await runSociety("three step goal", CANDIDATES, { societyId: "dep-desk" }, {
      ...options(queueFilePath, { durableDispatch: { enabled: true, queueFilePath, resume: true } }),
      decompositionProvider: createMockDecompositionProvider(plan),
      workerExecutor: async ({ subtaskId }) => { executed.push(subtaskId); return `READY: run-2 artifact for ${subtaskId}`; }
    });

    // s1 runs again (its item failed, so it is not a resume re-run) and now hands s2 a different artifact:
    // s2's recorded work no longer matches, so its run-1 artifact is not reused and it runs again.
    expect(executed).toEqual(["s1", "s2", "s3"]);
    expect(result.status).toBe("completed");
    expect(result.durableDispatch?.resumedSubtaskIds).toEqual([]);
    expect(result.mergedArtifact).not.toContain("run-1 artifact for s2");
    expect(result.durableDispatch?.rerunSubtasks).toEqual([
      { subtaskId: "s2", workItemId: expect.stringMatching(/^dep-desk\/s2#[0-9a-f]{64}$/), reason: "work changed: dependency artifacts" }
    ]);
  });

  it("with resume: true refuses, fail-closed, a done item that records no work digest", async () => {
    const queueFilePath = queueFile();
    await crashAfterFirstLane(queueFilePath);
    const log = readFileSync(queueFilePath, "utf8");
    expect(log).toMatch(/"workSha256":"[0-9a-f]{64}"/);
    // Drop the work digest from the done item, keeping the JSON valid wherever the key sits in the object.
    writeFileSync(queueFilePath, log.replace(/,?"workSha256":"[0-9a-f]{64}",?/g, (key) => (key.startsWith(",") && key.endsWith(",") ? "," : "")));

    const executed: string[] = [];
    const result = await runSociety("two step goal", CANDIDATES, { societyId: "durable-desk" }, options(queueFilePath, {
      durableDispatch: { enabled: true, queueFilePath, resume: true },
      workerExecutor: async ({ subtaskId }) => { executed.push(subtaskId); return `run-2 artifact for ${subtaskId}`; }
    }));

    expect(executed).not.toContain("s1");
    expect((result.subtaskExecution ?? []).find((lane) => lane.subtaskId === "s1")?.state).toBe("failed");
    // Its own reason (at c1cc26894 it read "made for different work"), and fail-closed: not run again either.
    expect(result.durableDispatch?.errors).toContain(
      "durable lease not granted for s1: the queue log shows it completed by an earlier run of society durable-desk; " +
      "its item has no recorded work digest (workSha256), so it cannot be reused"
    );
    expect(result.durableDispatch).toMatchObject({ resumedSubtaskIds: [], rerunSubtasks: [] });
  });

  it("with resume: true names a re-run's reason as just 'work changed' when the done item records no part digests", async () => {
    const queueFilePath = queueFile();
    await crashAfterFirstLane(queueFilePath);
    const log = readFileSync(queueFilePath, "utf8");
    writeFileSync(queueFilePath, log.replace(/,"workPartsSha256":\{[^}]*\}/g, ""));

    const result = await runSociety("two step goal", CANDIDATES, { societyId: "durable-desk" }, {
      ...options(queueFilePath, { durableDispatch: { enabled: true, queueFilePath, resume: true, replan: true } }),
      decompositionProvider: createMockDecompositionProvider([
        { id: "s1", objective: "step one, reworded", role: "explore", dependsOn: [], successCriterion: "x" },
        { id: "s2", objective: "step two", role: "review", dependsOn: ["s1"], successCriterion: "y" }
      ]),
      workerExecutor: async ({ subtaskId }) => `run-2 artifact for ${subtaskId}`
    });
    expect(result.durableDispatch?.rerunSubtasks.map((rerun) => rerun.reason)).toEqual(["work changed"]);
  });

  it("with resume: true never reuses a recorded artifact that no longer matches its digest", async () => {
    const queueFilePath = queueFile();
    await crashAfterFirstLane(queueFilePath);
    const log = readFileSync(queueFilePath, "utf8");
    expect(log).toContain("run-1 artifact for s1");
    writeFileSync(queueFilePath, log.split("run-1 artifact for s1").join("EDITED artifact for s1"));

    const executed: string[] = [];
    const result = await runSociety("two step goal", CANDIDATES, { societyId: "durable-desk" }, options(queueFilePath, {
      durableDispatch: { enabled: true, queueFilePath, resume: true },
      workerExecutor: async ({ subtaskId }) => { executed.push(subtaskId); return `run-2 artifact for ${subtaskId}`; }
    }));

    expect(executed).not.toContain("s1");
    expect(result.durableDispatch?.resumedSubtaskIds).toEqual([]);
    expect(result.mergedArtifact).not.toContain("EDITED");
    expect((result.subtaskExecution ?? []).find((lane) => lane.subtaskId === "s1")?.state).toBe("failed");
    expect(result.durableDispatch?.errors).toContain(
      "durable lease not granted for s1: the queue log shows it completed by an earlier run of society durable-desk; " +
      "its recorded artifact is missing or does not match its digest, so it cannot be reused"
    );
  });

  it("without resume, never executes a lane whose lease was not granted", async () => {
    const queueFilePath = queueFile();
    await crashAfterFirstLane(queueFilePath);

    const executed: string[] = [];
    const result = await runSociety("two step goal", CANDIDATES, { societyId: "durable-desk" }, options(queueFilePath, {
      workerExecutor: async ({ subtaskId }) => { executed.push(subtaskId); return `run-2 artifact for ${subtaskId}`; }
    }));

    expect(executed).not.toContain("s1");
    expect(result.status).not.toBe("completed");
    const s1 = (result.subtaskExecution ?? []).find((lane) => lane.subtaskId === "s1");
    expect(s1?.state).toBe("failed");
    expect(result.durableDispatch?.leased).toBe(0);
  });
});

describe("two default-id society runs on one queue file (audit p1c)", () => {
  it("get distinct random society ids and do not merge", async () => {
    const queueFilePath = queueFile();
    const run = (goal: string) => runSociety(goal, CANDIDATES, {}, options(queueFilePath, {
      workerExecutor: async ({ subtaskId }) => `done ${subtaskId} for ${goal}`
    }));
    const a = await run("goal A: payroll");
    const b = await run("goal B: weather");

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(a.societyId).toMatch(uuid);
    expect(b.societyId).toMatch(uuid);
    expect(a.societyId).not.toBe(b.societyId);
    for (const result of [a, b]) {
      expect(result.status).toBe("completed");
      expect(result.durableDispatch).toMatchObject({ submitted: 2, deduped: 0, leased: 2, completed: 2, errors: [] });
    }
    const keys = createWorkQueue({ filePath: queueFilePath }).list({ state: "done", kind: "society-work" })
      .map((item) => item.payload["workItemId"]).sort();
    expect(keys).toEqual([`${a.societyId}/s1`, `${a.societyId}/s2`, `${b.societyId}/s1`, `${b.societyId}/s2`].sort());
  });
});

describe("WorkQueue.complete(leaseId, { result })", () => {
  it("records the result on the done item, in the log too, and refuses a result that is not a JSON object", () => {
    const filePath = queueFile();
    const queue = createWorkQueue({ filePath });
    queue.enqueue({ idempotencyKey: "job-1", kind: "work", payload: {} });
    const lease = queue.lease("w")!;
    expect(() => queue.complete(lease.leaseId, { result: ["not", "an", "object"] as never })).toThrow("complete() result must be a JSON object.");
    const done = queue.complete(lease.leaseId, { result: { artifact: "a", artifactSha256: "b" } });
    expect(done).toMatchObject({ state: "done", result: { artifact: "a", artifactSha256: "b" } });
    expect(createWorkQueue({ filePath }).list({ state: "done" })[0]?.result).toEqual({ artifact: "a", artifactSha256: "b" });
  });
});

describe("durableDispatch.resume", () => {
  // Without a queueFilePath, resume reopens the society's default queue file (society-durable-dispatch-default-on.test.ts).
  it("is refused without a societyId, before any member runs", async () => {
    const executed: string[] = [];
    const workerExecutor = async ({ subtaskId }: { subtaskId: string }) => { executed.push(subtaskId); return "x"; };
    await expect(runSociety("goal", CANDIDATES, {}, options(queueFile(), {
      workerExecutor, durableDispatch: { enabled: true, queueFilePath: queueFile(), resume: true }
    }))).rejects.toThrow("durableDispatch.resume needs the societyId of the run to resume");
    expect(executed).toEqual([]);
  });
});
