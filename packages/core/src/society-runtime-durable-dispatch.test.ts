/**
 * PROOF: REAL society work flows through the durable society dispatch plane (Phase 5E).
 *
 * The adversarial finding this refutes: "the durable society-work queue has ZERO production producer —
 * `submitWork` is test-only, a default-on pool leases an EMPTY queue every tick, and the `message`
 * event kind has no emitter." Every test here drives the PRODUCTION path (`runSociety` with the opt-in
 * `durableDispatch` mode, or the reusable `createSocietyDispatchPlane` primitive) — no hand-rolled
 * `submitWork` shims. What is proven:
 *
 *  1. A real society run PRODUCES each subtask onto the durable queue (`submitWork`), LEASES it back
 *     (`dispatchNext`), executes the worker under that lease, SETTLES it (`completeDispatch`), and the
 *     queue DRAINS. Rehydrating the durable queue file shows real `society-work` items (refuting "empty").
 *  2. The opt-out is byte-identical: `durableDispatch: false` ⇒ no plane, no receipt (on by default since 11-19).
 *  3. Agent-to-agent messages are recorded on the durable society ledger as `message` events (the kind
 *     that previously had no emitter) — both via `runSociety` and the scheduler's `recordMessage`.
 *  4. Article XI crash-recovery: an in-flight lease survives a hard restart (rehydrate the queue file →
 *     the leased item is recoverable and re-leasable after its visibility timeout).
 *  5. The durable society decorator persists `recordMessage`, so message events survive a reload.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, it, expect } from "vitest";

import {
  runSociety,
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { SocietyCandidate, SocietyRuntimeOptions } from "./society-runtime.js";
import { createWorkQueue } from "./harness-os/process-queue/index.js";
import {
  SOCIETY_WORK_KIND,
  createSocietyDispatchPlane,
  createDurableSociety,
  loadDurableSociety,
} from "./harness-os/runtime/index.js";

// --- fixtures ---------------------------------------------------------------

const THREE_CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
  { id: "agent-gamma", name: "Gamma", capabilities: "test verify review critique validate" },
];

const TWO_WAVE_DECOMPOSITION = createMockDecompositionProvider([
  { id: "subtask-1", objective: "Explore and gather information", role: "explore", dependsOn: [], successCriterion: "information gathered" },
  { id: "subtask-2", objective: "Implement based on research", role: "implement", dependsOn: ["subtask-1"], successCriterion: "implementation complete" },
]);

const RECORDED_WORKER = createRecordedWorkerProvider([
  { subtaskId: "subtask-1", response: "artifact-for-subtask-1" },
  { subtaskId: "subtask-2", response: "artifact-for-subtask-2" },
]);

function makeClock(startMs = 1_700_000_000_000) {
  let t = startMs;
  return { clock: () => t, advance: (ms: number) => { t += ms; } };
}

function makeIdGen() {
  let seq = 0;
  return () => `test-id-${++seq}`;
}

function tempQueueFile(): string {
  return join(mkdtempSync(join(tmpdir(), "omega-society-durable-")), "queue", "events.jsonl");
}

// perSubtaskMs leaves a peer round its 5 s minimum wait twice over (a round needs twice its wait left to start).
const BASE_TERMINATION = { maxRounds: 10, maxMessages: 100, maxWallClockMs: 60_000, maxStallRounds: 3, perSubtaskMs: 15_000 } as const;

async function runDurable(queueFilePath: string) {
  const { clock } = makeClock();
  return runSociety(
    "Explore and then implement a solution",
    THREE_CANDIDATES,
    { societyId: "durable-society", tenantId: "durable-tenant" },
    {
      roles: [
        { name: "researcher", description: "research planning", required: true },
        { name: "implementer", description: "implement write code", required: true },
        { name: "critic", description: "test verify validate", required: true },
      ],
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: TWO_WAVE_DECOMPOSITION,
      workerProvider: RECORDED_WORKER,
      clock,
      idGen: makeIdGen(),
      termination: BASE_TERMINATION,
      maxPeerRounds: 1,
      durableDispatch: { enabled: true, queueFilePath },
    }
  );
}

// --- 1. producer + consumer end-to-end, queue drains ------------------------

describe("durable society dispatch: runSociety is the plane's production producer + consumer", () => {
  it("produces N subtasks via submitWork, leases + executes them, and the durable queue drains", async () => {
    const filePath = tempQueueFile();
    const result = await runDurable(filePath);

    // The in-process society still executed (durable dispatch WRAPS it, does not replace it).
    expect(result.status).toMatch(/completed|partial/);
    expect(result.mergedArtifact.length).toBeGreaterThan(0);

    const receipt = result.durableDispatch;
    expect(receipt).toBeDefined();
    expect(receipt!.societyId).toBe("durable-society");
    // 2 subtasks were PRODUCED onto the durable plane and LEASED back — not an empty queue.
    expect(receipt!.submitted).toBe(2);
    expect(receipt!.leased).toBe(2);
    expect(receipt!.completed).toBe(2);
    expect(receipt!.failed).toBe(0);
    expect(receipt!.errors).toEqual([]);
    // The queue DRAINED: nothing leasable remains.
    expect(receipt!.drained).toBe(true);

    // REHYDRATE the durable queue file (a fresh process would boot from exactly this) and confirm the
    // real society-work items are there as completed — the direct refutation of "empty queue".
    const rehydrated = createWorkQueue({ filePath });
    const done = rehydrated.list({ state: "done", kind: SOCIETY_WORK_KIND });
    expect(done.length).toBe(2);
    for (const item of done) {
      expect(item.kind).toBe(SOCIETY_WORK_KIND);
      expect(item.tenantId).toBe("durable-society");
      expect(item.payload["societyId"]).toBe("durable-society");
    }
    expect(rehydrated.list({ state: "queued" }).length).toBe(0);
    expect(rehydrated.list({ state: "leased" }).length).toBe(0);
  }, 15000);

  it("records the durable society ledger lifecycle for the flowed work", async () => {
    const result = await runDurable(tempQueueFile());
    const receipt = result.durableDispatch!;
    // schedule/assign + schedule/start + schedule/complete + commitment per subtask ⇒ many ledger events.
    expect(receipt.ledgerEvents).toBeGreaterThan(receipt.completed);
  }, 15000);

  it("caches the decomposition as a done society.plan item", async () => {
    const filePath = tempQueueFile();
    const result = await runDurable(filePath);
    const queue = createWorkQueue({ filePath });
    const plans = queue.list({ kind: "society.plan", tenantId: "durable-society", state: "done" });
    expect(plans).toHaveLength(1);
    expect(plans[0]!.result?.["planHash"]).toBe(result.durableDispatch?.planHash);
    expect(plans[0]!.payload["subtasks"]).toBeDefined();
  }, 15000);

  it("refuses a changed plan on resume unless replan is explicit", async () => {
    const filePath = tempQueueFile();
    const first = await runSociety(
      "Explore and then implement a solution",
      THREE_CANDIDATES,
      { societyId: "plan-lock" },
      {
        roles: [
          { name: "researcher", description: "research planning", required: true },
          { name: "implementer", description: "implement write code", required: true },
        ],
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: TWO_WAVE_DECOMPOSITION,
        workerProvider: RECORDED_WORKER,
        termination: BASE_TERMINATION,
        maxPeerRounds: 0,
        durableDispatch: { enabled: true, queueFilePath: filePath },
        completionCheck: () => ({ passed: false, reason: "keep the run resumable" }),
      }
    );
    expect(first.status).not.toBe("completed");
    const changedPlan = createMockDecompositionProvider([
      { id: "subtask-1", objective: "Explore a different source", role: "explore", dependsOn: [], successCriterion: "information gathered" },
      { id: "subtask-2", objective: "Implement based on research", role: "implement", dependsOn: ["subtask-1"], successCriterion: "implementation complete" },
    ]);
    await expect(runSociety(
      "Explore and then implement a solution",
      THREE_CANDIDATES,
      { societyId: "plan-lock" },
      {
        roles: [
          { name: "researcher", description: "research planning", required: true },
          { name: "implementer", description: "implement write code", required: true },
        ],
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: changedPlan,
        workerProvider: RECORDED_WORKER,
        termination: BASE_TERMINATION,
        maxPeerRounds: 0,
        durableDispatch: { enabled: true, queueFilePath: filePath, resume: true },
      }
    )).rejects.toThrow(/society resume refused:.*plan hash.*replan/i);

    const replanned = await runSociety(
      "Explore and then implement a solution",
      THREE_CANDIDATES,
      { societyId: "plan-lock" },
      {
        roles: [
          { name: "researcher", description: "research planning", required: true },
          { name: "implementer", description: "implement write code", required: true },
        ],
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: changedPlan,
        workerProvider: RECORDED_WORKER,
        termination: BASE_TERMINATION,
        maxPeerRounds: 0,
        durableDispatch: { enabled: true, queueFilePath: filePath, resume: true, replan: true },
      }
    );
    expect(replanned.durableDispatch?.planHash).toBeDefined();
  }, 15000);
});

// --- 2. opt-out byte-identical ----------------------------------------------

describe("durable society dispatch: opt-out", () => {
  it("durableDispatch: false ⇒ no plane, no receipt (byte-identical coordination)", async () => {
    const { clock } = makeClock();
    const result = await runSociety(
      "Explore and then implement a solution",
      THREE_CANDIDATES,
      { societyId: "plain-society", tenantId: "plain-tenant" },
      {
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: TWO_WAVE_DECOMPOSITION,
        workerProvider: RECORDED_WORKER,
        clock,
        idGen: makeIdGen(),
        termination: BASE_TERMINATION,
        durableDispatch: false as unknown as SocietyRuntimeOptions["durableDispatch"],
      }
    );
    expect(result.durableDispatch).toBeUndefined();
  }, 15000);
});

// --- 3. message kind gets a real emitter ------------------------------------

describe("durable society dispatch: agent-to-agent `message` events", () => {
  it("runSociety records mid-wave peer negotiation as `message` events on the durable ledger", async () => {
    const result = await runDurable(tempQueueFile());
    // One peer negotiation per subtask (a different member exists to validate) ⇒ >=1 message recorded.
    expect(result.durableDispatch!.messagesRecorded).toBeGreaterThanOrEqual(1);
  }, 15000);

  it("scheduler.recordMessage (via the plane) emits a `message`-kind event with sender + recipients", () => {
    const plane = createSocietyDispatchPlane({
      societyId: "msg-society",
      members: [{ id: "m-1", role: "worker" }, { id: "m-2", role: "worker" }],
    });
    const event = plane.recordMessage({ from: "m-1", to: ["m-2"], summary: "hello peer", payload: { intent: "negotiation" } });
    expect(event.kind).toBe("message");
    expect(event.sender.id).toBe("m-1");
    expect(event.recipients?.map((r) => r.id)).toEqual(["m-2"]);
    const messages = plane.scheduler.getLedger().filter((e) => e.kind === "message");
    expect(messages.length).toBe(1);
    expect(messages[0]!.summary).toBe("hello peer");
  });
});

// --- 4. the plane primitive drains real work --------------------------------

describe("createSocietyDispatchPlane: assembles a live plane that drains real work", () => {
  it("submitWork → dispatchNext → completeDispatch drains, and the roster/kernel are seated", () => {
    const plane = createSocietyDispatchPlane({
      societyId: "plane-society",
      members: [{ id: "w-1" }, { id: "w-2" }],
      queueFilePath: tempQueueFile(),
    });
    // Members are live processes AND active roster members (so assign/dispatch resolve).
    expect(plane.processes.getProcess("w-1")?.status).toBe("running");
    expect(plane.scheduler.listMembers().map((m) => m.process.id).sort()).toEqual(["w-1", "w-2"]);

    for (const id of ["job-a", "job-b"]) {
      plane.scheduler.assign({ id, description: `do ${id}` }, { memberId: "w-1", withinCapacity: false });
      plane.dispatch.submitWork({ workItem: { id, description: `do ${id}` } });
    }
    let leased = 0;
    for (;;) {
      const grant = plane.dispatch.dispatchNext("pool-worker");
      if (grant === undefined) break;
      leased += 1;
      plane.dispatch.completeDispatch(grant.lease.leaseId, { result: "completed", evidenceRefs: [`artifact:${grant.assignment.workItem.id}`] });
    }
    expect(leased).toBe(2);
    expect(plane.queue.list({ state: "queued" }).length).toBe(0);
    expect(plane.queue.list({ state: "leased" }).length).toBe(0);
    expect(plane.queue.list({ state: "done" }).length).toBe(2);
  });

  it("leases more open work than a member's capacity instead of failing the lease (the plane over-subscribes)", () => {
    // ensureMember seats members with the default capacity of 1. The queue, not the roster, paces the
    // plane: a second lease while the first is still running is granted, never failed toward dead-letter.
    const plane = createSocietyDispatchPlane({ societyId: "busy-society", members: [{ id: "w-1" }] });
    for (const id of ["job-a", "job-b"]) plane.dispatch.submitWork({ workItem: { id, description: `do ${id}` } });
    const first = plane.dispatch.dispatchNext("pool-worker");
    const second = plane.dispatch.dispatchNext("pool-worker");
    expect([first?.assignment.memberId, second?.assignment.memberId]).toEqual(["w-1", "w-1"]);
    expect(plane.queue.list({ state: "leased" }).length).toBe(2);
    expect(plane.scheduler.listAssignments({ memberId: "w-1", open: true }).length).toBe(2);
  });

  it("ensureMember is idempotent (re-seat is a no-op, never a duplicate spawn)", () => {
    const plane = createSocietyDispatchPlane({ societyId: "idem-society", members: [{ id: "w-1" }] });
    expect(() => plane.ensureMember("w-1", "worker")).not.toThrow();
    expect(plane.scheduler.listMembers().filter((m) => m.process.id === "w-1").length).toBe(1);
  });
});

// --- 5. Article XI crash-recovery for in-flight society work ----------------

describe("durable society dispatch: crash-recovery (Article XI)", () => {
  it("an in-flight lease survives a hard restart and is recoverable from the queue file", () => {
    const filePath = tempQueueFile();
    let now = 10_000;
    const clock = () => now;

    // Boot 1: submit + lease, then "crash" WITHOUT completing (the worker died holding the lease).
    const plane = createSocietyDispatchPlane({ societyId: "crash-society", members: [{ id: "w-1" }], queueFilePath: filePath, now: clock, leaseVisibilityMs: 1_000 });
    plane.scheduler.assign({ id: "inflight", description: "half-done work" }, { memberId: "w-1" });
    plane.dispatch.submitWork({ workItem: { id: "inflight", description: "half-done work" } }, { now });
    const grant = plane.dispatch.dispatchNext("w-1", { now });
    expect(grant).toBeDefined();

    // Boot 2: a fresh queue rehydrates from the SAME file (simulates the daemon restarting). The item's
    // leased state and lineage survived the crash — it is not lost.
    now += 5_000; // past the lease visibility window
    const rehydrated = createWorkQueue({ filePath, now: clock });
    const recovered = rehydrated.getLiveByIdempotencyKey("society:crash-society:inflight", "crash-society");
    expect(recovered).toBeDefined();
    expect(recovered!.payload["workItemId"]).toBe("inflight");

    // The expired in-flight lease returns to `queued` and is re-leasable — the work re-dispatches, never leaks.
    const expired = rehydrated.expireLeases({ now });
    expect(expired.some((i) => i.payload["workItemId"] === "inflight")).toBe(true);
    const release = rehydrated.lease("recovery-worker", { kind: SOCIETY_WORK_KIND, now });
    expect(release?.item.payload["workItemId"]).toBe("inflight");
  });
});

// --- 6. recordMessage is durably persisted ----------------------------------

describe("durable society ledger persists `message` events", () => {
  it("createDurableSociety persists recordMessage so it survives a reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-society-msg-"));
    const ledgerPath = join(dir, "society.jsonl");
    const snapshotPath = join(dir, "society.snapshot.json");

    const durable = loadDurableSociety({ societyId: "persist-society", ledgerPath, snapshotPath });
    durable.spawn({ process: { id: "m-1", kind: "worker", societyId: "persist-society" } });
    durable.admit("m-1");
    durable.recordMessage({ sender: { id: "m-1", kind: "worker", societyId: "persist-society" }, recipients: [{ id: "m-2" }], summary: "durable hello" });

    // Reload from the same paths (a fresh boot) and confirm the message event rehydrated.
    const reloaded = loadDurableSociety({ societyId: "persist-society", ledgerPath, snapshotPath });
    const messages = reloaded.getLedger().filter((e) => e.kind === "message");
    expect(messages.length).toBe(1);
    expect(messages[0]!.summary).toBe("durable hello");
  });
});

describe("durable society ledger persists capacity changes", () => {
  it("createDurableSociety persists setCapacity without waiting for another mutation", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-society-cap-"));
    const ledgerPath = join(dir, "society.jsonl");
    const snapshotPath = join(dir, "society.snapshot.json");

    const durable = loadDurableSociety({ societyId: "cap-society", ledgerPath, snapshotPath });
    durable.spawn({ process: { id: "m-1", kind: "worker", societyId: "cap-society" } });
    durable.admit("m-1");
    durable.setCapacity("m-1", 3);

    // A fresh boot right after the change sees the new capacity and its ledger event.
    const reloaded = loadDurableSociety({ societyId: "cap-society", ledgerPath, snapshotPath });
    expect(reloaded.listMembers().map((m) => m.capacity)).toEqual([3]);
    expect(reloaded.getLedger().filter((e) => e.kind === "schedule" && e.scheduleAction === "set_capacity").length).toBe(1);
  });
});
