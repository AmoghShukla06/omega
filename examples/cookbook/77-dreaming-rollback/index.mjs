// Cookbook 77: Omega Memory 4-phase Dreaming consolidation + byte-exact O(1) rollback.
// Keyless and deterministic: run with `node examples/cookbook/77-dreaming-rollback/index.mjs`.
import { InMemoryMemoryStore, recordOperationalLesson } from "@omega/memory";
import {
  DreamingEngine,
  OMEGA_MEMORY_DREAMING_PROTOCOL,
  computeRecordsStateSha256
} from "@omega/memory/dreaming";
import { MEMORY_RETENTION_CLASS_METADATA_KEY } from "@omega/memory/temporal";
import { isMain } from "../_shared/fixtures.mjs";

export async function runDreamingRollbackDemo() {
  const baseMs = Date.now();
  const t0 = new Date(baseMs).toISOString();
  const tDream = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();
  const tRollback = new Date(baseMs + 60 * 24 * 60 * 60 * 1000 + 300_000).toISOString();

  let nowCursor = t0;
  const store = new InMemoryMemoryStore({ now: () => nowCursor });

  // 1. Seed related episodic memories, an unused operational note, and an expiring lesson.
  await store.put({
    scope: "workspace",
    workspaceId: "ws_dream",
    kind: "episodic",
    content: "Production deploy pipeline uses blue green rollout on kubernetes cluster",
    tags: ["deploy", "kubernetes", "rollout"],
    importance: 0.6,
    sessionId: "sess_1"
  });
  await store.put({
    scope: "workspace",
    workspaceId: "ws_dream",
    kind: "episodic",
    content: "Verified blue green rollout canary checks on kubernetes cluster during deploy",
    tags: ["deploy", "kubernetes", "canary"],
    importance: 0.7,
    sessionId: "sess_2"
  });
  await store.put({
    scope: "workspace",
    workspaceId: "ws_dream",
    kind: "episodic",
    content: "Rollout script automatically rolls back failed kubernetes deploy",
    tags: ["deploy", "kubernetes", "rollout"],
    importance: 0.65,
    sessionId: "sess_3"
  });
  await store.put({
    scope: "workspace",
    workspaceId: "ws_dream",
    kind: "procedural",
    content: "Temporary retry diagnostic note from earlier incident",
    tags: ["tmp-diag"],
    importance: 0.2,
    metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" }
  });
  await recordOperationalLesson(
    store,
    {
      agentId: "agent_dream",
      workspaceId: "ws_dream",
      content: "AVOID: stale transient rate-limit workaround",
      tags: ["retry"],
      importance: 0.5
    },
    { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 }
  );

  // 2. Snapshot pre-dream SHA-256 state hash.
  const beforeRecords = await store.list(undefined, { allTenants: true });
  const beforeSha = computeRecordsStateSha256(beforeRecords);

  // 3. Advance clock by 60 days and execute 4-phase governed sleep consolidation.
  nowCursor = tDream;
  const engine = new DreamingEngine({ store });
  const receipt = await engine.runDreamCycle({
    now: () => tDream,
    decayConfig: { maxUnusedDays: 14 }
  });

  const afterDreamRecords = await store.list(undefined, { allTenants: true });
  const afterDreamSha = computeRecordsStateSha256(afterDreamRecords);

  // 4. Execute O(1) rollback from the signed dream receipt and verify byte-exact SHA-256 parity.
  nowCursor = tRollback;
  const rollback = await engine.rollbackDreamCycle(receipt.dreamId, { now: () => tRollback });
  const restoredRecords = await store.list(undefined, { allTenants: true });
  const restoredSha = computeRecordsStateSha256(restoredRecords);

  return {
    protocol: receipt.protocol,
    expectedProtocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
    status: receipt.status,
    reversible: receipt.reversible,
    phases: receipt.phases.length,
    beforeCount: beforeRecords.length,
    afterDreamCount: afterDreamRecords.length,
    abstractedCount: receipt.metrics.abstractedCreated ?? 0,
    decayedEvicted: receipt.metrics.decayedEvicted ?? 0,
    expiredPurged: receipt.metrics.expiredPurged ?? 0,
    stateChangedDuringDream: beforeSha !== afterDreamSha,
    rollbackRestored: rollback.restored,
    rollbackByteExact: rollback.byteExact,
    shaMatchesPreDream: restoredSha === beforeSha && rollback.actualStateSha256 === beforeSha,
    restoredCount: restoredRecords.length
  };
}

if (isMain(import.meta.url)) {
  const r = await runDreamingRollbackDemo();
  console.log(`dream protocol: ${r.protocol} | status: ${r.status} | phases: ${r.phases} | reversible: ${r.reversible}`);
  console.log(`records before: ${r.beforeCount} | after dream: ${r.afterDreamCount} | decayed evicted: ${r.decayedEvicted} | expired purged: ${r.expiredPurged}`);
  console.log(`rollback restored: ${r.rollbackRestored} | byteExact: ${r.rollbackByteExact} | shaMatchesPreDream: ${r.shaMatchesPreDream} | records restored: ${r.restoredCount}`);
}
