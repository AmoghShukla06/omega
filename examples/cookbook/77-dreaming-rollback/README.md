# 77 · Omega Memory dreaming and O(1) rollback
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/77-dreaming-rollback/index.test.mjs applies-to=sdk -->

Demonstrates: [Memory concepts](../../../docs/public-docs/memory/concepts.md) · [Time-travel and expiring lessons](../32-time-travel-and-expiring-lessons/README.md)

This recipe runs Omega Memory's governed 4-phase sleep consolidation (`DreamingEngine.runDreamCycle`) over episodic deployment records, an unused operational note, and an expired operational lesson, then executes an O(1) `rollbackDreamCycle` from the dream receipt and proves byte-exact SHA-256 state restoration (`computeRecordsStateSha256`).

## When to use

- **Long-lived agents accumulate noisy episodic records and expired lessons that need periodic consolidation.** See [1. Run the 4-phase dream cycle](#1-run-the-4-phase-dream-cycle).
- **Operators require a deterministic, reversible rollback receipt before enabling background consolidation.** See [2. Byte-exact rollback](#2-byte-exact-rollback).

## When not to use

- **You need permanent cryptographic erasure of user data (GDPR).** Use [30 · GDPR erasure](../30-gdpr-erasure/README.md).
- **You only want causal quarantine of individual poisoned records.** Use [76 · BAR-Mem multi-hop retrieval and causal credit](../76-bar-mem-causal-credit/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root ([Installation](../../../docs/public-docs/get-started/installation.md)). Run every command from the repository root.

<!-- verified-by: examples/cookbook/77-dreaming-rollback/index.test.mjs -->
```bash
node examples/cookbook/77-dreaming-rollback/index.mjs
```

<!-- output-of: node examples/cookbook/77-dreaming-rollback/index.mjs -->
```text
dream protocol: omega-memory-dreaming/v1 | status: applied | phases: 4 | reversible: true
records before: 5 | after dream: 5 | decayed evicted: 1 | expired purged: 1
rollback restored: true | byteExact: true | shaMatchesPreDream: true | records restored: 5
```

## How it works

### 1. Run the 4-phase dream cycle

<!-- include: examples/cookbook/77-dreaming-rollback/index.mjs#L1-L79 -->
```js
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
```

### 2. Byte-exact rollback

<!-- include: examples/cookbook/77-dreaming-rollback/index.mjs#L80-L115 -->
```js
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
```

## Try this

- Lower `decayConfig.maxUnusedDays` from `14` to `1` or add a pinned semantic record (`metadata: { pinned: true }`) and verify pinned records survive consolidation untouched.
- Swap `InMemoryMemoryStore` for `FileMemoryStore` to verify on-disk byte-exact rollback across process restarts.

## Next steps

- [76 · BAR-Mem multi-hop retrieval and causal credit](../76-bar-mem-causal-credit/README.md) — score recalled memories causally and quarantine poisoned records.
- [32 · Time-travel and expiring lessons](../32-time-travel-and-expiring-lessons/README.md) — query bi-temporal history and TTL-bounded lessons.
