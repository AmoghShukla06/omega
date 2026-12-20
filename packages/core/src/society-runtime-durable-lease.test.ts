import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createWorkQueue } from "./harness-os/process-queue/index.js";
import { createMockDecompositionProvider, runSociety } from "./society-runtime.js";
import { runSocietyTree } from "./society-tree.js";
import * as dispatchPlane from "./harness-os/runtime/society-dispatch-plane.js";

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const candidates = [{ id: "analysis", name: "Analysis", capabilities: "explore inspect" },
  { id: "review", name: "Review", capabilities: "review test" }];
const tasks = [
  { id: "analysis-lane", objective: "Inspect workspace constraints", role: "explore", dependsOn: [], successCriterion: "Constraints cited" },
  { id: "review-lane", objective: "Review test coverage gaps", role: "review", dependsOn: [], successCriterion: "Coverage gaps cited" },
];
const roles = [{ name: "explore", description: "inspect", required: true },
  { name: "review", description: "review", required: true }];
const evidence = [{ toolResultId: "readme-result", toolName: "file_read", resultSha256: "a".repeat(64) }];

function queueFile() {
  const root = mkdtempSync(join(tmpdir(), "omega-society-lease-"));
  roots.push(root);
  return join(root, "queue.jsonl");
}

it("keeps the default 30-second lease live for a verified 45-second member", async () => {
  vi.useFakeTimers();
  const queueFilePath = queueFile();
  const pending = runSociety("Inspect workspace constraints", candidates, { societyId: "long-member" }, {
    decompositionProvider: createMockDecompositionProvider(tasks), decompositionAuthority: "fixed",
    roles, maxConcurrentSubtasks: 2, maxPeerRounds: 0, durableDispatch: { enabled: true, queueFilePath },
    workerExecutor: async (input) => {
      if (input.subtaskId === "analysis-lane") await new Promise((resolve) => setTimeout(resolve, 45_000));
      return "Constraints and coverage cited from README.";
    },
    workerCriterionVerifier: () => ({ satisfied: true, evidence, reason: "Observed exact source evidence" }),
  });
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(45_000);
  const result = await pending;
  expect(result.durableDispatch).toMatchObject({ completed: 2, failed: 0, drained: true, errors: [] });
  const queue = createWorkQueue({ filePath: queueFilePath });
  const lease = queue.listEvents().find((event) => event.type === "leased")!;
  expect(lease.item.leaseExpiresAt! - lease.at).toBe(30_000);
  expect(queue.list({ state: "done", kind: "society-work" })).toHaveLength(2);
  const finished = readFileSync(queueFilePath, "utf8");
  await vi.advanceTimersByTimeAsync(90_000);
  expect(readFileSync(queueFilePath, "utf8")).toBe(finished);
  expect(vi.getTimerCount()).toBe(0);
});

it("settles a 60-second deadline as one completed and one failed durable item", async () => {
  vi.useFakeTimers();
  const queueFilePath = queueFile();
  let canceled = false;
  const pending = runSocietyTree({ goal: "Inspect independent workspace evidence",
    successCriteria: ["Both scopes verified"], budget: { steps: 5, depthRemaining: 0 }, authorityScope: ["inspect"] },
  candidates, { quorum: 1 }, {
    maxWallClockMs: 60_000,
    runtimeOptions: {
      decompositionProvider: createMockDecompositionProvider(tasks), decompositionAuthority: "fixed",
      roles, maxConcurrentSubtasks: 2, maxPeerRounds: 0,
      termination: { perSubtaskMs: 60_000 }, durableDispatch: { enabled: true, queueFilePath },
      workerExecutor: async (input) => {
        if (input.subtaskId === "analysis-lane") return "Constraints cited from README.";
        return new Promise<string>((_resolve, reject) => input.signal!.addEventListener("abort", () => {
          canceled = true; reject(input.signal!.reason);
        }, { once: true }));
      },
      workerCriterionVerifier: (input) => ({ satisfied: input.subtaskId === "analysis-lane",
        evidence: input.subtaskId === "analysis-lane" ? evidence : [], reason: "Exact observed source evidence only" }),
    },
  });
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(60_000);
  const result = await pending;
  expect(canceled).toBe(true);
  expect(result.rootResult.runResult.durableDispatch).toMatchObject({ completed: 1, failed: 1, drained: true, errors: [] });
  const queue = createWorkQueue({ filePath: queueFilePath });
  expect(queue.list({ state: "done", kind: "society-work" })).toHaveLength(1);
  expect(queue.list({ state: "failed" })).toHaveLength(1);
  const finished = readFileSync(queueFilePath, "utf8");
  await vi.advanceTimersByTimeAsync(90_000);
  expect(readFileSync(queueFilePath, "utf8")).toBe(finished);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([true, false])("cancels lost-lease work without stale settlement or late publication (cooperative=%s)", async (cooperative) => {
  vi.useFakeTimers();
  const queueFilePath = queueFile();
  const createPlane = dispatchPlane.createSocietyDispatchPlane;
  let plane!: dispatchPlane.SocietyDispatchPlane;
  let queueClockOffset = 0;
  vi.spyOn(dispatchPlane, "createSocietyDispatchPlane").mockImplementation((input) => {
    plane = createPlane({ ...input, now: () => Date.now() + queueClockOffset });
    return plane;
  });
  let workerSignal!: AbortSignal;
  let release!: (artifact: string) => void;
  const terminals: Array<{ subtaskId: string; outcome: string; evidenceSummary: string }> = [];
  const pending = runSocietyTree({ goal: "Inspect independent workspace evidence",
    successCriteria: ["Both scopes verified"], budget: { steps: 5, depthRemaining: 0 }, authorityScope: ["inspect"] },
  candidates, { quorum: 1 }, {
    maxWallClockMs: 60_000,
    afterMemberTask: (input) => { terminals.push({ subtaskId: input.subtaskId, outcome: input.outcome, evidenceSummary: input.evidenceSummary }); },
    runtimeOptions: {
      decompositionProvider: createMockDecompositionProvider(tasks), decompositionAuthority: "fixed",
      roles, maxConcurrentSubtasks: 2, maxPeerRounds: 0, durableDispatch: { enabled: true, queueFilePath },
      workerExecutor: async (input) => {
        if (input.subtaskId === "analysis-lane") return "Constraints cited from README.";
        workerSignal = input.signal!;
        return new Promise<string>((resolve, reject) => {
          release = resolve;
          workerSignal.addEventListener("abort", () => { if (cooperative) reject(workerSignal.reason); }, { once: true });
        });
      },
      workerCriterionVerifier: (input) => ({ satisfied: input.subtaskId === "analysis-lane",
        evidence: input.subtaskId === "analysis-lane" ? evidence : [], reason: "Observed source evidence only" }),
    },
  });
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(terminals.map((terminal) => terminal.outcome)).toEqual(["completed"]);
  const held = plane.queue.list({ state: "leased" })[0]!;
  // Model a clock jump / missed heartbeat with the real queue's clock, not a fabricated renewal error.
  queueClockOffset = 31_000;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(workerSignal.aborted).toBe(true);
  expect(String(workerSignal.reason)).toContain("durable lease renewal failed");
  await vi.advanceTimersByTimeAsync(11_000);
  const result = await pending;
  expect(result.rootResult.runResult.durableDispatch).toMatchObject({ completed: 1, failed: 0, drained: false });
  expect(result.rootResult.runResult.durableDispatch!.errors).toHaveLength(1);
  expect(result.rootResult.runResult.durableDispatch!.errors[0]).toContain("expired");
  expect(plane.queue.get(held.id)).toMatchObject({ state: "queued", attempts: 1, lastError: expect.stringContaining("durable lease renewal failed") });
  // Durable work items are keyed `societyId/subtaskId`.
  expect(plane.scheduler.listAssignments({ workItemId: `${plane.societyId}/review-lane`, open: true })[0]?.status).toBe("in_progress");
  expect(terminals).toHaveLength(2);
  expect(terminals[1]).toMatchObject({ subtaskId: "review-lane", outcome: "canceled" });
  expect(terminals[1]!.evidenceSummary).toContain("durable lease renewal failed");
  const snapshot = JSON.stringify(result);
  const finished = readFileSync(queueFilePath, "utf8");
  release("A late unverified result must never become completed");
  await vi.advanceTimersByTimeAsync(90_000);
  expect(JSON.stringify(result)).toBe(snapshot);
  expect(readFileSync(queueFilePath, "utf8")).toBe(finished);
  expect(vi.getTimerCount()).toBe(0);
  // Recovery retains the old failed attempt, then grants a different fencing token.
  const recovered = createWorkQueue({ filePath: queueFilePath });
  expect(recovered.get(held.id)).toMatchObject({ id: held.id, state: "queued", attempts: 1 });
  expect(recovered.lease("recovery-worker")!.leaseId).not.toBe(held.leaseId);
});

it("refuses expired settlement before advancing the society even when no heartbeat had a turn", async () => {
  vi.useFakeTimers();
  const createPlane = dispatchPlane.createSocietyDispatchPlane;
  let plane!: dispatchPlane.SocietyDispatchPlane;
  let queueClockOffset = 0;
  vi.spyOn(dispatchPlane, "createSocietyDispatchPlane").mockImplementation((input) => {
    plane = createPlane({ ...input, now: () => Date.now() + queueClockOffset });
    return plane;
  });
  const pending = runSociety("Inspect workspace constraints", candidates, { societyId: "late-settlement" }, {
    decompositionProvider: createMockDecompositionProvider(tasks), decompositionAuthority: "fixed",
    roles, maxConcurrentSubtasks: 2, maxPeerRounds: 0, durableDispatch: { enabled: true },
    workerExecutor: async () => {
      // Simulate a synchronous operation / clock jump before the event loop can run a heartbeat.
      queueClockOffset = 31_000;
      return "Constraints and coverage cited from README.";
    },
    workerCriterionVerifier: () => ({ satisfied: true, evidence, reason: "Observed exact source evidence" }),
  });
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  const result = await pending;
  expect(result.durableDispatch).toMatchObject({ completed: 0, failed: 0, drained: false });
  expect(result.durableDispatch!.errors).toHaveLength(2);
  expect(result.durableDispatch!.errors.every((error) => error.includes("expired"))).toBe(true);
  expect(plane.scheduler.listAssignments({ open: true })).toHaveLength(2);
  expect(plane.queue.list({ state: "leased" })).toHaveLength(2);
  expect(plane.queue.listEvents().some((event) => event.type === "lease_renewed")).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels a renewal loss during the completion tail and preserves its terminal cause", async () => {
  vi.useFakeTimers();
  const createPlane = dispatchPlane.createSocietyDispatchPlane;
  let queueClockOffset = 0;
  vi.spyOn(dispatchPlane, "createSocietyDispatchPlane").mockImplementation((input) =>
    createPlane({ ...input, now: () => Date.now() + queueClockOffset }));
  const terminals: Array<{ subtaskId: string; outcome: string; evidenceSummary: string }> = [];
  const pending = runSocietyTree({ goal: "Inspect independent workspace evidence",
    successCriteria: ["Both scopes verified"], budget: { steps: 5, depthRemaining: 0 }, authorityScope: ["inspect"] },
  candidates, { quorum: 1 }, {
    maxWallClockMs: 60_000,
    afterMemberTask: (input) => { terminals.push({ subtaskId: input.subtaskId, outcome: input.outcome, evidenceSummary: input.evidenceSummary }); },
    runtimeOptions: {
      decompositionProvider: createMockDecompositionProvider(tasks), decompositionAuthority: "fixed",
      roles, maxConcurrentSubtasks: 2, maxPeerRounds: 0, durableDispatch: { enabled: true },
      workerExecutor: async () => "Constraints and coverage cited from README.",
      workerCriterionVerifier: async (input) => {
        if (input.subtaskId === "review-lane") await new Promise((resolve) => setTimeout(resolve, 20_000));
        return { satisfied: true, evidence, reason: "Observed exact source evidence" };
      },
    },
  });
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  queueClockOffset = 31_000;
  await vi.advanceTimersByTimeAsync(21_000);
  const result = await pending;
  expect(result.rootResult.runResult.durableDispatch).toMatchObject({ completed: 1, failed: 0, drained: false });
  expect(terminals.map(({ subtaskId, outcome }) => ({ subtaskId, outcome }))).toEqual([
    { subtaskId: "analysis-lane", outcome: "completed" }, { subtaskId: "review-lane", outcome: "canceled" },
  ]);
  expect(terminals[1]!.evidenceSummary).toContain("durable lease renewal failed");
  expect(result.rootResult.runResult.status).toBe("partial");
  expect(vi.getTimerCount()).toBe(0);
});

it("a re-run settles a crashed run's expired item only with that subtask's own outcome", async () => {
  const queueFilePath = queueFile();
  // Run 1 "crashes" while holding review-lane's lease: produced and leased, never settled.
  const crashed = dispatchPlane.createSocietyDispatchPlane({ societyId: "rerun", queueFilePath });
  crashed.ensureMember("review", "review");
  // The earlier run's item, keyed `societyId/subtaskId` as runSociety keys it.
  const reviewItem = { id: "rerun/review-lane", description: "Review test coverage gaps" };
  crashed.scheduler.assign(reviewItem, { memberId: "review" });
  crashed.dispatch.submitWork({ workItem: reviewItem });
  expect(crashed.dispatch.dispatchNext("crashed-worker")?.assignment.workItem.id).toBe("rerun/review-lane");

  // Run 2, past the 30-second lease: analysis-lane fails its check, review-lane passes.
  const createPlane = dispatchPlane.createSocietyDispatchPlane;
  vi.spyOn(dispatchPlane, "createSocietyDispatchPlane").mockImplementation((input) =>
    createPlane({ ...input, now: () => Date.now() + 120_000 }));
  const leasedFor: Array<[string, string]> = [];
  const result = await runSociety("Inspect workspace constraints", candidates, { societyId: "rerun" }, {
    decompositionProvider: createMockDecompositionProvider(tasks), decompositionAuthority: "fixed",
    roles, maxConcurrentSubtasks: 1, maxPeerRounds: 0, durableDispatch: { enabled: true, queueFilePath },
    workerExecutor: async (input) => `${input.subtaskId} done`,
    workerCriterionVerifier: (input) => {
      leasedFor.push([input.subtaskId, "verified"]);
      return { satisfied: input.subtaskId === "review-lane", evidence: input.subtaskId === "review-lane" ? evidence : [],
        reason: "Exact observed source evidence only" };
    },
  });
  expect(result.durableDispatch?.errors).toEqual([]);
  const queue = createWorkQueue({ filePath: queueFilePath });
  const byWorkItem = (state: "done" | "failed") => queue.list({ state, kind: "society-work" })
    .map((item) => (item.payload as { workItemId: string }).workItemId).sort();
  expect(byWorkItem("done")).toEqual(["rerun/review-lane"]);
  expect(byWorkItem("failed")).toEqual(["rerun/analysis-lane"]);
  expect(queue.list({ state: "queued" })).toEqual([]);
  expect(leasedFor.map(([id]) => id)).toEqual(["analysis-lane", "review-lane"]);
});
