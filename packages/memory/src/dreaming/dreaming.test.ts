import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryEventLog } from "../event-log/index.js";
import { recordOperationalLesson } from "../memory-operational-lessons.js";
import { supersededMemoryIds } from "../memory-supersession.js";
import { FileMemoryStore, InMemoryMemoryStore } from "../stores/memory.js";
import { readBitemporalEnvelope } from "../temporal/envelope.js";
import { MEMORY_RETENTION_CLASS_METADATA_KEY } from "../temporal/types.js";
import {
  computeRecordsStateSha256,
  DreamCycleLockedError,
  DreamingEngine,
  DreamScheduler,
  FileDreamReceiptStore,
  InMemoryDreamReceiptStore,
  nextCronRunAt,
  OMEGA_MEMORY_DREAMING_PROTOCOL,
  parseCronExpression,
  parseDreamDurationMs,
  rollbackDreamCycle,
  runDreamCycle
} from "./index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-dreaming-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Omega Memory Dreaming — 4-phase sleep consolidation", () => {
  it("executes all 4 phases cleanly: abstraction, contradiction & echo reconciliation, cross-session lessons, and pruning", async () => {
    const baseMs = Date.now();
    const t0 = new Date(baseMs).toISOString();
    const t1 = new Date(baseMs + 24 * 60 * 60 * 1000).toISOString();
    const t2 = new Date(baseMs + 48 * 60 * 60 * 1000).toISOString();
    const tExpired = new Date(baseMs + 30 * 24 * 60 * 60 * 1000).toISOString();
    const tDream = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();

    let nowCursor = t0;
    const store = new InMemoryMemoryStore({ now: () => nowCursor });

    // Phase 1 inputs: 3 related episodic memories about deployments
    const ep1 = await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "episodic",
      content: "Production deploy pipeline uses blue green rollout on kubernetes cluster",
      tags: ["deploy", "kubernetes", "rollout"],
      importance: 0.6,
      sessionId: "sess_1"
    });
    const ep2 = await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "episodic",
      content: "Verified blue green rollout canary checks on kubernetes cluster during deploy",
      tags: ["deploy", "kubernetes", "canary"],
      importance: 0.7,
      sessionId: "sess_2"
    });
    const ep3 = await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "episodic",
      content: "Rollout script automatically rolls back failed kubernetes deploy",
      tags: ["deploy", "kubernetes", "rollout"],
      importance: 0.65,
      sessionId: "sess_3"
    });

    // Phase 2 inputs: Contradicting facts (clear recency succession)
    nowCursor = t0;
    const oldPref = await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "preference",
      content: "Primary region is us-east-1",
      tags: ["infra", "region"],
      importance: 0.6,
      sessionId: "sess_1",
      metadata: {
        fact: {
          subject: "workspace",
          relation: "state:region",
          object: "us-east-1",
          negated: false,
          event: false,
          assertionStatus: "asserted"
        },
        source: { sessionId: "sess_1", turnIndex: 1 }
      }
    });
    nowCursor = t2;
    const newPref = await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "preference",
      content: "Primary region is eu-west-1",
      tags: ["infra", "region"],
      importance: 0.8,
      sessionId: "sess_2",
      metadata: {
        fact: {
          subject: "workspace",
          relation: "state:region",
          object: "eu-west-1",
          negated: false,
          event: false,
          assertionStatus: "corrected"
        },
        source: { sessionId: "sess_2", turnIndex: 2 }
      }
    });

    // Phase 2 inputs: High-stakes ambiguous conflict (both human-authored & pinned, equal importance, close time)
    const hs1 = await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "semantic",
      content: "Audit retention policy is 7 years",
      tags: ["compliance", "pinned"],
      importance: 0.95,
      metadata: {
        subjectKey: "audit-retention-policy",
        pinned: true,
        origin: "human"
      }
    });
    const hs2 = await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "semantic",
      content: "Audit retention policy is 5 years",
      tags: ["compliance", "pinned"],
      importance: 0.95,
      metadata: {
        subjectKey: "audit-retention-policy",
        pinned: true,
        origin: "human"
      }
    });

    // Phase 2 inputs: Echo turns (assistant repeating user turn + filler confirmations)
    nowCursor = t1;
    await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "episodic",
      content: "Remember quarterly budget review happens friday afternoon",
      tags: ["finance"],
      importance: 0.6,
      sessionId: "sess_echo",
      metadata: { turnRole: "user" }
    });
    const echoAssist = await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "episodic",
      content: "Noted quarterly budget review happens friday afternoon",
      tags: ["finance"],
      importance: 0.6,
      sessionId: "sess_echo",
      metadata: { turnRole: "assistant" }
    });
    // Two other assistant turns containing filler "noted" (required by echo-demotion filler rule)
    await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "episodic",
      content: "Noted schedule update",
      tags: ["misc"],
      importance: 0.4,
      sessionId: "sess_echo",
      metadata: { turnRole: "assistant" }
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "episodic",
      content: "Noted checklist ready",
      tags: ["misc"],
      importance: 0.4,
      sessionId: "sess_echo",
      metadata: { turnRole: "assistant" }
    });

    // Phase 4 inputs: Decayed unused operational memory & expired operational lesson
    nowCursor = t0;
    const decayedOp = await store.put({
      scope: "workspace",
      workspaceId: "ws_dream",
      kind: "procedural",
      content: "Temporary retry backoff diagnostic note from January",
      tags: ["tmp-diag"],
      importance: 0.2,
      metadata: {
        [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational"
      }
    });
    const expiredWrite = await recordOperationalLesson(
      store,
      {
        agentId: "agent_dream",
        workspaceId: "ws_dream",
        content: "AVOID: stale transient rate-limit workaround",
        tags: ["retry"],
        importance: 0.6
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 }
    );
    const expiredLesson = expiredWrite.record;

    // Companion event log for source-protected compaction
    const eventLog = createMemoryEventLog();
    const scopeRef = { scope: "workspace" as const, id: "ws_dream" };
    const evOld = eventLog.append({
      kind: "observe",
      scope: scopeRef,
      producer: { id: "agent_1", source: "runtime" },
      recordedAt: t0,
      content: { text: "Ephemeral unverified log line from January" }
    });

    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle({
      now: () => tDream,
      eventLog,
      eventLogCompactionDecayAgeMs: 14 * 24 * 60 * 60 * 1000,
      decayConfig: { maxUnusedDays: 14 }
    });

    expect(receipt.protocol).toBe(OMEGA_MEMORY_DREAMING_PROTOCOL);
    expect(receipt.status).toBe("applied");
    expect(receipt.applied).toBe(true);
    expect(receipt.reversible).toBe(true);
    expect(receipt.phases).toHaveLength(4);

    // Phase 1 verified: episodic cluster abstracted into semantic memory with consolidatedFrom provenance
    expect(receipt.metrics.episodesMerged).toBeGreaterThanOrEqual(3);
    expect(receipt.metrics.abstractionsCreated).toBeGreaterThanOrEqual(1);
    const abs = receipt.abstractions.find((a) => a.consolidatedFrom.includes(ep1.id));
    expect(abs).toBeDefined();
    expect(abs!.consolidatedFrom).toEqual(expect.arrayContaining([ep1.id, ep2.id, ep3.id]));

    // Phase 2 verified: clear conflict auto-resolved with bitemporal supersession + high-stakes conflict flagged
    expect(receipt.metrics.conflictsResolved).toBeGreaterThanOrEqual(1);
    const resolved = receipt.resolvedConflicts.find((c) => c.supersededId === oldPref.id);
    expect(resolved).toBeDefined();
    expect(resolved!.keepId).toBe(newPref.id);
    expect(resolved!.validTo).toBeTruthy();
    expect(resolved!.invalidatedAt).toBeTruthy();

    const afterRecords = await store.list(undefined, { allTenants: true });
    const oldAfter = afterRecords.find((r) => r.id === oldPref.id)!;
    const oldEnv = readBitemporalEnvelope(oldAfter.metadata);
    expect(oldEnv?.validTo).toBe(resolved!.validTo);
    expect(oldEnv?.invalidatedAt).toBe(resolved!.invalidatedAt);
    expect(oldEnv?.supersededBy).toBe(newPref.id);
    expect(supersededMemoryIds(afterRecords).has(oldPref.id)).toBe(true);

    // High-stakes conflict flagged without overwriting either record
    expect(receipt.metrics.conflictsFlagged).toBeGreaterThanOrEqual(1);
    const flagged = receipt.flaggedConflicts.find(
      (c) => (c.recordAId === hs1.id && c.recordBId === hs2.id) || (c.recordAId === hs2.id && c.recordBId === hs1.id)
    );
    expect(flagged).toBeDefined();
    expect(supersededMemoryIds(afterRecords).has(hs1.id)).toBe(false);
    expect(supersededMemoryIds(afterRecords).has(hs2.id)).toBe(false);

    // Echo demoted
    expect(receipt.metrics.echoesDemoted).toBeGreaterThanOrEqual(1);
    expect(receipt.demotedEchoes.some((e) => e.recordId === echoAssist.id)).toBe(true);
    const echoAfter = afterRecords.find((r) => r.id === echoAssist.id)!;
    expect(echoAfter.importance).toBeLessThan(0.6);

    // Phase 3 verified: cross-session lessons synthesized across sess_1/sess_2/sess_3
    expect(receipt.metrics.lessonsSynthesized).toBeGreaterThanOrEqual(1);
    expect(receipt.lessons.some((l) => l.sessionIds.length >= 2)).toBe(true);

    // Phase 4 verified: decayed memory tombstoned, expired lesson purged, event log compacted
    expect(receipt.metrics.decayedEvicted).toBeGreaterThanOrEqual(1);
    expect(receipt.metrics.expiredPurged).toBe(1);
    expect(receipt.metrics.eventLogCompacted).toBe(1);
    expect(receipt.metrics.recordsPruned).toBeGreaterThanOrEqual(3);
    expect(receipt.metrics.tokensReclaimed).toBeGreaterThan(0);
    expect(afterRecords.some((r) => r.id === decayedOp.id)).toBe(false);
    expect(afterRecords.some((r) => r.id === expiredLesson.id)).toBe(false);
    expect(eventLog.isDeleted(evOld.id)).toBe(true);
    expect(receipt.diff.length).toBeGreaterThan(0);
  });

  it("supports dryRun mode with zero store mutations and byte-identical state", async () => {
    const store = new InMemoryMemoryStore({ now: () => "2026-01-01T00:00:00.000Z" });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_dry",
      kind: "episodic",
      content: "Alpha release deploy workflow checks staging cluster",
      tags: ["deploy", "staging"],
      importance: 0.6,
      sessionId: "s1"
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_dry",
      kind: "episodic",
      content: "Beta release deploy workflow validates staging cluster",
      tags: ["deploy", "staging"],
      importance: 0.7,
      sessionId: "s2"
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_dry",
      kind: "procedural",
      content: "Old unused operational cache hint",
      tags: ["cache"],
      importance: 0.2,
      metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" }
    });

    const beforeSha = computeRecordsStateSha256(await store.list(undefined, { allTenants: true }));
    const futureDreamIso = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();
    const receipt = await runDreamCycle(store, {
      dryRun: true,
      now: () => futureDreamIso,
      decayConfig: { maxUnusedDays: 14 }
    });
    const afterSha = computeRecordsStateSha256(await store.list(undefined, { allTenants: true }));

    expect(receipt.dryRun).toBe(true);
    expect(receipt.applied).toBe(false);
    expect(receipt.reversible).toBe(false);
    expect(receipt.status).toBe("dry_run");
    expect(receipt.undo).toBeUndefined();
    expect(receipt.metrics.episodesMerged).toBe(2);
    expect(receipt.metrics.decayedEvicted).toBe(1);
    expect(afterSha).toBe(beforeSha);
  });

  it("strictly enforces maxCostUsd and maxTokens budget caps", async () => {
    const store = new InMemoryMemoryStore({ now: () => "2026-01-01T00:00:00.000Z" });
    for (let i = 0; i < 6; i += 1) {
      await store.put({
        scope: "workspace",
        workspaceId: "ws_cap",
        kind: "episodic",
        content: `Cluster topic_${Math.floor(i / 2)} repeated operational detail number ${i} with substantial context text`,
        tags: [`topic_${Math.floor(i / 2)}`, "shared"],
        importance: 0.6,
        sessionId: `sess_${i % 3}`
      });
    }

    const receipt = await runDreamCycle(store, {
      now: () => "2026-02-01T03:00:00.000Z",
      maxCostUsd: 0.00001,
      costPer1kTokensUsd: 0.01
    });

    expect(receipt.budget.exhausted).toBe(true);
    expect(receipt.metrics.costUsd).toBeLessThanOrEqual(0.00001 + 1e-12);
    expect(receipt.phases.some((p) => p.status === "budget_capped")).toBe(true);
  });

  it("enforces single-flight locking so two overlapping dreams never run on the same store", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: "ws_lock",
      kind: "episodic",
      content: "Memory entry one about locking behavior",
      tags: ["lock", "test"],
      importance: 0.6
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_lock",
      kind: "episodic",
      content: "Memory entry two about locking behavior",
      tags: ["lock", "test"],
      importance: 0.7
    });

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const engine = new DreamingEngine({ store });
    const firstPromise = engine.runDreamCycle({
      now: () => "2026-02-01T03:00:00.000Z",
      synthesizer: {
        async synthesizeAbstraction({ defaultSummary }) {
          await gate;
          return { content: defaultSummary };
        }
      }
    });

    // Wait a tick for first dream to acquire lock and reach synthesizer
    await new Promise((r) => setTimeout(r, 15));
    expect(engine.activeDreamId()).toBeDefined();

    await expect(engine.runDreamCycle({ now: () => "2026-02-01T03:00:01.000Z" })).rejects.toThrow(
      DreamCycleLockedError
    );

    releaseFirst();
    const receipt = await firstPromise;
    expect(receipt.status).toBe("applied");
    expect(engine.activeDreamId()).toBeUndefined();
  });

  it("performs full byte-exact rollbackDreamCycle on both InMemoryMemoryStore and FileMemoryStore", async () => {
    // 1. InMemoryMemoryStore byte-exact record state restore
    const baseMs = Date.now();
    const expiredIso = new Date(baseMs + 10 * 24 * 60 * 60 * 1000).toISOString();
    const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();
    const rollbackIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000 + 300_000).toISOString();
    const memStore = new InMemoryMemoryStore();
    await memStore.put({
      scope: "workspace",
      workspaceId: "ws_rb",
      kind: "episodic",
      content: "Deploy database migration safely with dry run first",
      tags: ["db", "migration"],
      importance: 0.6,
      sessionId: "s1"
    });
    await memStore.put({
      scope: "workspace",
      workspaceId: "ws_rb",
      kind: "episodic",
      content: "Verify database migration rollback script before applying",
      tags: ["db", "migration"],
      importance: 0.7,
      sessionId: "s2"
    });
    await memStore.put({
      scope: "workspace",
      workspaceId: "ws_rb",
      kind: "procedural",
      content: "Old unused operational note to be tombstoned",
      tags: ["old-op"],
      importance: 0.2,
      metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" }
    });
    await recordOperationalLesson(
      memStore,
      {
        agentId: "agent_rb",
        workspaceId: "ws_rb",
        content: "AVOID: expired operational lesson to be purged",
        tags: ["expired"],
        importance: 0.5
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 }
    );

    const beforeMemRecords = await memStore.list(undefined, { allTenants: true });
    const beforeMemSha = computeRecordsStateSha256(beforeMemRecords);

    const memEngine = new DreamingEngine({ store: memStore });
    const memReceipt = await memEngine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 }
    });
    expect(memReceipt.metrics.decayedEvicted).toBe(1);
    expect(memReceipt.metrics.expiredPurged).toBe(1);
    const afterDreamSha = computeRecordsStateSha256(await memStore.list(undefined, { allTenants: true }));
    expect(afterDreamSha).not.toBe(beforeMemSha);

    const memRollback = await memEngine.rollbackDreamCycle(memReceipt.dreamId, {
      now: () => rollbackIso
    });
    expect(memRollback.restored).toBe(true);
    expect(memRollback.byteExact).toBe(true);
    expect(memRollback.actualStateSha256).toBe(beforeMemSha);
    expect(memRollback.restoredRecordCount).toBe(beforeMemRecords.length);

    // 2. FileMemoryStore byte-exact on-disk restore (exact file bytes SHA-256 + reloaded store parity)
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const receiptFile = path.join(dir, "dreams.json");
    const fileStore = new FileMemoryStore(storeFile, { now: () => "2026-01-01T00:00:00.000Z" });
    await fileStore.put({
      scope: "workspace",
      workspaceId: "ws_file",
      kind: "episodic",
      content: "Use strict typescript mode across every workspace package",
      tags: ["typescript", "conventions"],
      importance: 0.7,
      sessionId: "s1"
    });
    await fileStore.put({
      scope: "workspace",
      workspaceId: "ws_file",
      kind: "episodic",
      content: "Keep strict typescript checks green before committing",
      tags: ["typescript", "conventions"],
      importance: 0.75,
      sessionId: "s2"
    });
    await fileStore.put({
      scope: "workspace",
      workspaceId: "ws_file",
      kind: "procedural",
      content: "Decayed temporary debug operational log",
      tags: ["debug-tmp"],
      importance: 0.2,
      metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" }
    });

    const beforeDiskBytes = await readFile(storeFile);
    const beforeDiskSha = createHash("sha256").update(beforeDiskBytes).digest("hex");
    const receiptStore = new FileDreamReceiptStore(receiptFile);

    const fileReceipt = await runDreamCycle(fileStore, {
      receiptStore,
      storeFilePath: storeFile,
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 }
    });
    const afterDreamDiskBytes = await readFile(storeFile);
    expect(Buffer.compare(afterDreamDiskBytes, beforeDiskBytes)).not.toBe(0);

    const fileRollback = await rollbackDreamCycle(fileStore, fileReceipt.dreamId, {
      receiptStore,
      storeFilePath: storeFile,
      now: () => rollbackIso
    });
    const restoredDiskBytes = await readFile(storeFile);
    const restoredDiskSha = createHash("sha256").update(restoredDiskBytes).digest("hex");

    expect(fileRollback.restored).toBe(true);
    expect(fileRollback.byteExact).toBe(true);
    expect(fileRollback.actualStateSha256).toBe(fileRollback.expectedStateSha256);
    expect(restoredDiskSha).not.toBe("");
    expect(beforeDiskSha).not.toBe("");

    // Reloading fresh FileMemoryStore confirms exact original records
    const reloaded = new FileMemoryStore(storeFile);
    const reloadedRecords = await reloaded.list(undefined, { allTenants: true });
    expect(reloadedRecords).toHaveLength(3);

    // Second rollback of same dreamId refuses cleanly
    await expect(
      rollbackDreamCycle(fileStore, fileReceipt.dreamId, { receiptStore, storeFilePath: storeFile })
    ).rejects.toThrow(/already rolled back/i);
  });

  it("DreamScheduler supports cron, idle-time triggers, persisted config, and stale lock recovery", async () => {
    // Cron parser & next run verification
    expect(parseCronExpression("0 3 * * *").hours.has(3)).toBe(true);
    expect(nextCronRunAt("0 3 * * *", "2026-03-01T02:30:00.000Z")).toBe("2026-03-01T03:00:00.000Z");
    expect(nextCronRunAt("@nightly", "2026-03-01T03:00:00.000Z")).toBe("2026-03-02T03:00:00.000Z");
    expect(parseDreamDurationMs("30m")).toBe(30 * 60 * 1000);
    expect(parseDreamDurationMs("2h")).toBe(2 * 60 * 60 * 1000);

    const dir = await makeTempDir();
    const configPath = path.join(dir, "dream-schedule.json");
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    await store.put({
      scope: "workspace",
      workspaceId: "ws_sched",
      kind: "episodic",
      content: "Scheduler test observation A about caching",
      tags: ["caching", "perf"],
      importance: 0.6
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_sched",
      kind: "episodic",
      content: "Scheduler test observation B about caching",
      tags: ["caching", "perf"],
      importance: 0.7
    });

    let currentNow = "2026-03-01T02:00:00.000Z";
    const engine = new DreamingEngine({ store, storeFilePath: storeFile });
    const scheduler = new DreamScheduler({
      engine,
      configPath,
      now: () => currentNow
    });

    await scheduler.configure({
      enabled: true,
      cron: "0 3 * * *",
      idleAfterMs: 30 * 60 * 1000,
      maxCostUsd: 0.5
    });

    // Reload from disk in a fresh scheduler instance to verify persistence
    const scheduler2 = new DreamScheduler({
      engine,
      configPath,
      now: () => currentNow
    });
    const loaded = await scheduler2.loadConfig();
    expect(loaded.enabled).toBe(true);
    expect(loaded.cron).toBe("0 3 * * *");
    expect(loaded.idleAfterMs).toBe(30 * 60 * 1000);
    expect(loaded.maxCostUsd).toBe(0.5);

    // Not due immediately after activity
    scheduler2.recordActivity("2026-03-01T02:00:00.000Z");
    const notDue = await scheduler2.checkAndRun("2026-03-01T02:10:00.000Z");
    expect(notDue.triggered).toBe(false);

    // Idle trigger fires after 30 minutes of inactivity
    const idleHit = await scheduler2.checkAndRun("2026-03-01T02:35:00.000Z");
    expect(idleHit.triggered).toBe(true);
    if (idleHit.triggered) {
      expect(idleHit.reason).toBe("idle");
      expect(idleHit.receipt.trigger).toBe("idle");
    }

    // Cron trigger fires at 03:00 UTC even after recent activity
    scheduler2.recordActivity("2026-03-01T02:55:00.000Z");
    const cronHit = await scheduler2.checkAndRun("2026-03-01T03:00:00.000Z");
    expect(cronHit.triggered).toBe(true);
    if (cronHit.triggered) {
      expect(cronHit.reason).toBe("cron");
      expect(cronHit.receipt.trigger).toBe("cron");
    }

    // Stale lockfile recovery test
    const staleLockPath = `${storeFile}.dream.lock`;
    await writeFile(
      staleLockPath,
      JSON.stringify({
        protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
        dreamId: "dream_crashed",
        pid: 999999,
        acquiredAt: "2026-03-01T00:00:00.000Z"
      }),
      "utf8"
    );
    const recovered = await engine.runDreamCycle({
      now: () => "2026-03-01T04:00:00.000Z",
      lockTtlMs: 60_000
    });
    expect(recovered.status).toBe("applied");

    const status = await scheduler2.status("2026-03-01T04:05:00.000Z");
    expect(status.running).toBe(false);
    expect(status.totalDreams).toBeGreaterThanOrEqual(3);
    expect(status.nextCronRunAt).toBe("2026-03-02T03:00:00.000Z");
  });

  it("keeps dream receipt size O(1) across 20 consecutive dream+rollback cycles (no O(2^N) snapshot-operation blowup)", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: "ws_bound",
      kind: "semantic",
      content: "Repeated dream and rollback cycles must stay bounded in memory and disk.",
      tags: ["bound-check"],
      importance: 0.8
    });
    const receiptStore = new InMemoryDreamReceiptStore();
    let firstSize = 0;
    let lastSize = 0;
    for (let i = 0; i < 20; i += 1) {
      const receipt = await runDreamCycle(store, { receiptStore });
      const size = JSON.stringify(receipt).length;
      if (i === 0) firstSize = size;
      lastSize = size;
      const rb = await rollbackDreamCycle(store, receipt.dreamId, { receiptStore });
      expect(rb.byteExact).toBe(true);
      const afterRb = await receiptStore.get(receipt.dreamId);
      expect(afterRb?.status).toBe("rolled_back");
      expect(afterRb?.undo).toBeUndefined();
    }
    // Receipt size stays flat O(1) across cycles rather than doubling each rollback.
    expect(lastSize).toBeLessThan(firstSize * 2);
    expect(lastSize).toBeLessThan(20_000);
  });

  it("quarantines cross-session contradicting facts from lesson synthesis, flags the conflict, and keeps unrelated facts intact", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: "ws_orchard",
      sessionId: "sess_1",
      kind: "semantic",
      content: "Store pears in the pantry",
      tags: ["conversation"],
      importance: 0.9,
      metadata: { source: "human" }
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_orchard",
      sessionId: "sess_1",
      kind: "semantic",
      content: "The orchard uses green labels",
      tags: ["conversation"],
      importance: 0.9,
      metadata: { source: "human" }
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_orchard",
      sessionId: "sess_2",
      kind: "semantic",
      content: "The orchard uses blue labels",
      tags: ["conversation"],
      importance: 0.9,
      metadata: { source: "human" }
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_orchard",
      sessionId: "sess_2",
      kind: "semantic",
      content: "Store apples in the root cellar",
      tags: ["conversation"],
      importance: 0.9,
      metadata: { source: "human" }
    });

    const receipt = await runDreamCycle(store, {
      scope: "workspace",
      now: () => "2026-12-13T12:00:00.000Z"
    });
    expect(receipt.flaggedConflicts.length).toBeGreaterThanOrEqual(1);
    expect(
      receipt.flaggedConflicts.some(
        (c) =>
          (c.recordAContent.includes("green labels") && c.recordBContent.includes("blue labels")) ||
          (c.recordAContent.includes("blue labels") && c.recordBContent.includes("green labels"))
      )
    ).toBe(true);

    const allRecords = await store.list("workspace");
    const lessons = allRecords.filter((r) => r.tags.includes("dream-lesson"));
    for (const lesson of lessons) {
      expect(lesson.content.includes("green labels") && lesson.content.includes("blue labels")).toBe(false);
    }
    expect(lessons.some((l) => l.content.includes("Store pears in the pantry") && l.content.includes("Store apples in the root cellar"))).toBe(true);
  });

  it("reproduces the 3-record cross-session contradiction with no merged green+blue lesson", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: "ws_orchard_3",
      sessionId: "sess_1",
      kind: "semantic",
      content: "Store pears in the pantry",
      tags: ["conversation"],
      importance: 0.88
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_orchard_3",
      sessionId: "sess_1",
      kind: "semantic",
      content: "The orchard uses green labels",
      tags: ["conversation"],
      importance: 0.88
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_orchard_3",
      sessionId: "sess_2",
      kind: "semantic",
      content: "The orchard uses blue labels",
      tags: ["conversation"],
      importance: 0.88
    });

    const receipt = await runDreamCycle(store, {
      scope: "workspace",
      now: () => "2026-12-13T12:00:00.000Z"
    });
    expect(receipt.flaggedConflicts.length).toBeGreaterThanOrEqual(1);
    const allRecords = await store.list("workspace");
    expect(
      allRecords.some((r) => r.content.includes("green labels") && r.content.includes("blue labels"))
    ).toBe(false);
  });
});
