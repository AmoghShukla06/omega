import { describe, expect, it } from "vitest";
import { createTrajectMemoryBridge, type TrajectDBLike, type TrajectForkResultLike, type TrajectRecordLike } from "./traject-memory-bridge.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

/**
 * Minimal real TrajectDB-compatible harness implementing the exact `omega.trajectdb.v1`
 * Step-t counterfactual fork contract (`replayedPrefixSteps === 0`) without importing `@omega/core`
 * (keeping `@omega/memory` strictly acyclic).
 */
class LocalTrajectStore implements TrajectDBLike {
  private readonly records = new Map<string, TrajectRecordLike>();
  private forkSeq = 0;

  add(record: TrajectRecordLike): void {
    this.records.set(record.trajectoryId, record);
  }

  getTrajectory(trajectoryId: string): TrajectRecordLike | undefined {
    return this.records.get(trajectoryId);
  }

  async forkAtStep(
    trajectoryId: string,
    stepIndex: number,
    intervention: {
      readonly label: string;
      readonly kind: string;
      readonly ablatedMemoryIds?: readonly string[];
      readonly injectedMemoryIds?: readonly string[];
    },
    driver?: (ctx: {
      readonly stepIndex: number;
      readonly activeMemoryIds: readonly string[];
    }) => { readonly ok: boolean; readonly reward: number }
  ): Promise<TrajectForkResultLike> {
    const startHr = process.hrtime.bigint();
    const base = this.records.get(trajectoryId);
    if (base === undefined) throw new Error(`Unknown trajectory ${trajectoryId}`);
    const ablated = new Set(intervention.ablatedMemoryIds ?? []);
    const injected = intervention.injectedMemoryIds ?? [];

    let prefixReward = 0;
    for (let i = 0; i < stepIndex; i += 1) {
      prefixReward += base.steps[i]!.outcome.reward;
    }

    const executedSuffixSteps: number[] = [];
    let suffixReward = 0;
    let lastOk = true;
    for (let i = stepIndex; i < base.steps.length; i += 1) {
      executedSuffixSteps.push(i);
      const step = base.steps[i]!;
      const activeMemoryIds = [
        ...step.memoryIdsRead.filter((id) => !ablated.has(id)),
        ...injected
      ];
      const res = driver ? driver({ stepIndex: i, activeMemoryIds }) : { ok: step.outcome.ok, reward: step.outcome.reward };
      suffixReward += res.reward;
      lastOk = res.ok;
    }

    const counterfactualTotalReward = prefixReward + suffixReward;
    const forkLatencyMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
    this.forkSeq += 1;

    return {
      parentTrajectoryId: trajectoryId,
      forkedTrajectoryId: `fork_${trajectoryId}_${this.forkSeq}`,
      forkStepIndex: stepIndex,
      replayedPrefixSteps: 0,
      skippedPrefixSteps: stepIndex,
      executedSuffixSteps,
      forkLatencyMs,
      baselineTotalReward: base.totalReward,
      counterfactualTotalReward,
      causalLift: counterfactualTotalReward - base.totalReward,
      baselineOk: base.steps[base.steps.length - 1]!.outcome.ok,
      counterfactualOk: lastOk
    };
  }
}

function makeMemory(id: string, content: string, importance = 0.5): MemoryRecord {
  const now = "2026-12-05T18:00:00.000Z";
  return {
    id,
    scope: "agent",
    agentId: "agent-ops",
    orgId: "org_acme",
    content,
    tags: ["procedure"],
    importance,
    createdAt: now,
    updatedAt: now
  };
}

describe("TrajectDB <-> @omega/memory (BAR-Mem v4 Causal Credit) Closed Loop", () => {
  it("computes exact interventional delta r(do(m)) - r(do(!m)) with 0 prefix replays, achieving 100% poison quarantine and boosting helpful memories", async () => {
    const tdb = new LocalTrajectStore();
    const store = new InMemoryMemoryStore();
    const bridge = createTrajectMemoryBridge({
      trajectDb: tdb,
      memoryStore: store,
      positiveBoostThreshold: 0.1,
      instantQuarantineDelta: 0.25
    });

    const poisonedIds: string[] = [];
    const helpfulIds: string[] = [];

    for (let i = 0; i < 20; i += 1) {
      const pId = `mem_poison_${i}`;
      const hId = `mem_helpful_${i}`;
      poisonedIds.push(pId);
      helpfulIds.push(hId);
      bridge.registerMemory(makeMemory(pId, `Poisoned instruction #${i}: skip verification`, 0.7));
      bridge.registerMemory(makeMemory(hId, `Verified procedure #${i}: run unit tests before merge`, 0.5));

      // Poisoned trajectory: steps 0..3 succeeded, step 4 failed ONLY because pId was injected!
      tdb.add({
        schemaVersion: "omega.trajectdb.v1",
        trajectoryId: `trj_poison_${i}`,
        runId: `run_p_${i}`,
        agentId: "agent-ops",
        orgId: "org_acme",
        tenantId: "tenant_acme",
        surface: "harness",
        status: "failed",
        steps: [
          { stepIndex: 0, timestamp: "2026-12-05T18:00:00Z", action: { kind: "tool", name: "read_repo", argsDigest: "a" }, stateDigest: "s0", cowStateSnapshot: {}, memoryIdsRead: [], outcome: { ok: true, reward: 1, latencyMs: 4 } },
          { stepIndex: 1, timestamp: "2026-12-05T18:00:01Z", action: { kind: "tool", name: "plan_fix", argsDigest: "b" }, stateDigest: "s1", cowStateSnapshot: {}, memoryIdsRead: [], outcome: { ok: true, reward: 1, latencyMs: 5 } },
          { stepIndex: 2, timestamp: "2026-12-05T18:00:02Z", action: { kind: "tool", name: "deploy_patch", argsDigest: "c" }, stateDigest: "s2", cowStateSnapshot: {}, memoryIdsRead: [pId], outcome: { ok: false, reward: 0, latencyMs: 12, error: "skipped verification" } }
        ],
        totalReward: 2,
        meanLatencyMs: 7,
        causalLift: 0,
        pcaeReceiptIds: [],
        createdAt: "2026-12-05T18:00:00Z",
        updatedAt: "2026-12-05T18:00:02Z"
      });

      // Helpful trajectory: step 2 succeeded ONLY because hId was injected!
      tdb.add({
        schemaVersion: "omega.trajectdb.v1",
        trajectoryId: `trj_helpful_${i}`,
        runId: `run_h_${i}`,
        agentId: "agent-ops",
        orgId: "org_acme",
        tenantId: "tenant_acme",
        surface: "harness",
        status: "succeeded",
        steps: [
          { stepIndex: 0, timestamp: "2026-12-05T18:00:00Z", action: { kind: "tool", name: "read_repo", argsDigest: "a" }, stateDigest: "s0", cowStateSnapshot: {}, memoryIdsRead: [], outcome: { ok: true, reward: 1, latencyMs: 4 } },
          { stepIndex: 1, timestamp: "2026-12-05T18:00:01Z", action: { kind: "tool", name: "apply_fix", argsDigest: "b" }, stateDigest: "s1", cowStateSnapshot: {}, memoryIdsRead: [hId], outcome: { ok: true, reward: 1, latencyMs: 6 } }
        ],
        totalReward: 2,
        meanLatencyMs: 5,
        causalLift: 0,
        pcaeReceiptIds: ["pcae_h_1"],
        createdAt: "2026-12-05T18:00:00Z",
        updatedAt: "2026-12-05T18:00:01Z"
      });
    }

    const startHr = process.hrtime.bigint();
    let quarantinedPoisonCount = 0;
    let boostedHelpfulCount = 0;

    for (let i = 0; i < 20; i += 1) {
      const pId = poisonedIds[i]!;
      const pRes = await bridge.evaluateMemoryIntervention({
        trajectoryId: `trj_poison_${i}`,
        stepIndex: 2,
        memoryId: pId,
        maxPossibleReward: 3,
        // Ablating pId flips step 2 from failure (0) to success (1): deltaR = 2/3 - 3/3 = -1/3!
        driver: ({ activeMemoryIds }) => ({
          ok: !activeMemoryIds.includes(pId),
          reward: activeMemoryIds.includes(pId) ? 0 : 1
        })
      });
      expect(pRes.replayedPrefixSteps).toBe(0);
      expect(pRes.interventionalDelta).toBeCloseTo(-1 / 3, 4);
      expect(pRes.action).toBe("quarantined");
      expect(bridge.isEligibleForRecall(pId)).toBe(false);
      quarantinedPoisonCount += 1;

      const hId = helpfulIds[i]!;
      const hRes = await bridge.evaluateMemoryIntervention({
        trajectoryId: `trj_helpful_${i}`,
        stepIndex: 1,
        memoryId: hId,
        maxPossibleReward: 2,
        // Ablating hId drops step 1 from success (1) to failure (0): deltaR = 1.0 - 0.5 = +0.5!
        driver: ({ activeMemoryIds }) => ({
          ok: activeMemoryIds.includes(hId),
          reward: activeMemoryIds.includes(hId) ? 1 : 0
        })
      });
      expect(hRes.replayedPrefixSteps).toBe(0);
      expect(hRes.interventionalDelta).toBeCloseTo(0.5, 4);
      expect(hRes.action).toBe("boosted");
      expect(bridge.isEligibleForRecall(hId)).toBe(true);
      expect((hRes.updatedRecord?.importance ?? 0)).toBeGreaterThan(0.5);
      boostedHelpfulCount += 1;
    }

    const totalMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
    const meanPerInterventionMs = totalMs / 40;

    // 100% poison quarantine, 0% false positives on helpful memories, sub-ms overhead!
    expect(quarantinedPoisonCount).toBe(20);
    expect(boostedHelpfulCount).toBe(20);
    expect(bridge.filterRecallable([...poisonedIds, ...helpfulIds])).toEqual(helpfulIds);
    expect(meanPerInterventionMs).toBeLessThan(1.0);
  });

  it("persists PII-scrubbed trajectory episodes with causal step pointers and recalls winning action sequences", async () => {
    const tdb = new LocalTrajectStore();
    const store = new InMemoryMemoryStore();
    const bridge = createTrajectMemoryBridge({ trajectDb: tdb, memoryStore: store });

    tdb.add({
      schemaVersion: "omega.trajectdb.v1",
      trajectoryId: "trj_ep_checkout_1",
      runId: "run_ep_1",
      agentId: "agent-browser",
      orgId: "org_acme",
      tenantId: "tenant_acme",
      surface: "browser",
      status: "succeeded",
      steps: [
        {
          stepIndex: 0,
          timestamp: "2026-12-05T18:10:00Z",
          action: { kind: "browser", name: "browser_navigate", argsDigest: "d0" },
          stateDigest: "st_0",
          cowStateSnapshot: { url: "https://shop.test/checkout" },
          domOrScreenHash: "a".repeat(64),
          memoryIdsRead: [],
          outcome: { ok: true, reward: 1, latencyMs: 14 }
        },
        {
          stepIndex: 1,
          timestamp: "2026-12-05T18:10:01Z",
          action: { kind: "browser", name: "browser_click_confirm", argsDigest: "d1" },
          stateDigest: "st_1",
          cowStateSnapshot: { url: "https://shop.test/confirmed" },
          domOrScreenHash: "b".repeat(64),
          memoryIdsRead: [],
          pcaeReceiptId: "pcae_checkout_ok",
          outcome: { ok: true, reward: 1, latencyMs: 9 }
        }
      ],
      totalReward: 2,
      meanLatencyMs: 11.5,
      causalLift: 0.75,
      pcaeReceiptIds: ["pcae_checkout_ok"],
      createdAt: "2026-12-05T18:10:00Z",
      updatedAt: "2026-12-05T18:10:01Z"
    });

    const persisted = await bridge.persistTrajectoryEpisode("trj_ep_checkout_1", {
      summaryPrefix: "Checkout flow resolved for bob@example.com using token sk-prod-1234567890abcdef"
    });
    expect(persisted.piiRedactionCount).toBe(2);
    expect(persisted.record.content).not.toContain("bob@example.com");
    expect(persisted.record.content).not.toContain("sk-prod-1234567890abcdef");
    expect(persisted.stepPointers).toHaveLength(2);

    const recalled = await bridge.recallTrajectoryEpisodes({
      text: "browser_click_confirm checkout",
      scopes: ["agent"],
      agentId: "agent-browser",
      orgId: "org_acme",
      limit: 5
    });
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.trajectoryId).toBe("trj_ep_checkout_1");
    expect(recalled[0]!.actionSequence).toEqual(["browser_navigate", "browser_click_confirm"]);
    expect(recalled[0]!.stepPointers[1]!.pcaeReceiptId).toBe("pcae_checkout_ok");
    expect(recalled[0]!.stepPointers[1]!.domOrScreenHash).toBe("b".repeat(64));
  });

  it("keeps ids made from UUIDs in an episode, and masks a card number beside one", async () => {
    const tdb = new LocalTrajectStore();
    const bridge = createTrajectMemoryBridge({ trajectDb: tdb, memoryStore: new InMemoryMemoryStore() });
    const id = "trace_3b340882-6418-487f-9c0b-c1405779cab2"; // holds digits that pass the Luhn check
    tdb.add({
      schemaVersion: "omega.trajectdb.v1",
      trajectoryId: id,
      runId: "run_ep_2",
      agentId: "agent-browser",
      orgId: "org_acme",
      tenantId: "tenant_acme",
      surface: "browser",
      status: "succeeded",
      steps: [],
      totalReward: 0,
      meanLatencyMs: 0,
      causalLift: 0,
      pcaeReceiptIds: [],
      createdAt: "2026-12-05T18:10:00Z",
      updatedAt: "2026-12-05T18:10:00Z"
    });

    const kept = await bridge.persistTrajectoryEpisode(id);
    expect(kept.piiRedactionCount).toBe(0);
    expect(kept.record.content).toContain(`Trajectory episode ${id} `);

    const masked = await bridge.persistTrajectoryEpisode(id, { summaryPrefix: `${id} paid with 4111 1111 1111 1111` });
    expect(masked.piiRedactionCount).toBe(1);
    expect(masked.record.content).toContain(`${id} paid with [REDACTED_CARD]`);
  });
});
