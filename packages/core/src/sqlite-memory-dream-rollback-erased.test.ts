import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import {
  DreamingEngine,
  InMemoryDreamReceiptStore,
  type DreamReceipt,
} from "@omega/memory/dreaming";
import { recordOperationalLesson } from "@omega/memory/machinery";
import { SqliteMemoryStore } from "./index.js";

const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const baseMs = Date.now();
const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();
const rollbackIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000 + 300_000).toISOString();

const tempDirs: string[] = [];
const openStores: SqliteMemoryStore[] = [];

afterEach(async () => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function openSqliteFixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-dream-erase-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "memory.db");
  const openHandle = async () => {
    const store = await SqliteMemoryStore.open(dbPath);
    openStores.push(store);
    return store;
  };
  return { dir, dbPath, store: await openHandle(), openHandle };
}

describe("SqliteMemoryStore purge-then-erase-then-rollback and receipt scrubbing", () => {
  it("expired purge + post-dream delete({ redactContent: true }) stays absent and listed on rollback", async () => {
    const { store } = await openSqliteFixture();
    const kept = await store.put({
      scope: "workspace",
      workspaceId: "ws-sql",
      content: "KEPT_SQLITE_NOTE",
      tags: [],
      importance: 0.7,
    });
    const expired = await recordOperationalLesson(
      store,
      {
        agentId: "agent-sql",
        workspaceId: "ws-sql",
        content: "AVOID: SQLITE_EXPIRED_THEN_DELETE_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );

    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.metrics.expiredPurged).toBe(1);
    expect(receipt.undo?.erasedByDreamRecordIds).toEqual([expired.record.id]);
    expect(await store.erasedIds()).toContain(expired.record.id);

    expect(await store.delete(expired.record.id, { redactContent: true })).toBe(false);
    await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });

    const after = await store.list(undefined, { allTenants: true });
    expect(after.some((entry) => entry.id === kept.id)).toBe(true);
    expect(after.some((entry) => entry.id === expired.record.id)).toBe(false);
    expect(JSON.stringify(after)).not.toContain("SQLITE_EXPIRED_THEN_DELETE_CANARY");
    expect(await store.erasedIds()).toContain(expired.record.id);
  });

  it("expired purge + verifiablyDeleteMemory stays absent and listed on rollback", async () => {
    const { store } = await openSqliteFixture();
    const expired = await recordOperationalLesson(
      store,
      {
        agentId: "agent-sql",
        workspaceId: "ws-sql",
        content: "AVOID: SQLITE_EXPIRED_THEN_VDELETE_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );
    await store.put({
      scope: "workspace",
      workspaceId: "ws-sql",
      content: "KEPT_SQLITE_VDELETE_NOTE",
      tags: [],
      importance: 0.7,
    });

    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.metrics.expiredPurged).toBe(1);

    await verifiablyDeleteMemory(store, expired.record.id, FAST);
    await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });

    const after = await store.list(undefined, { allTenants: true });
    expect(after.some((entry) => entry.id === expired.record.id)).toBe(false);
    expect(JSON.stringify(after)).not.toContain("SQLITE_EXPIRED_THEN_VDELETE_CANARY");
    expect(await store.erasedIds()).toContain(expired.record.id);
  });

  it("expired purge WITHOUT a later user erase restores cleanly and leaves erasedIds()", async () => {
    const { store } = await openSqliteFixture();
    const expired = await recordOperationalLesson(
      store,
      {
        agentId: "agent-sql",
        workspaceId: "ws-sql",
        content: "AVOID: SQLITE_EXPIRED_RESTORABLE_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );
    await store.put({
      scope: "workspace",
      workspaceId: "ws-sql",
      content: "KEPT_SQLITE_NOTE",
      tags: [],
      importance: 0.7,
    });

    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.metrics.expiredPurged).toBe(1);
    expect(await store.erasedIds()).toContain(expired.record.id);

    await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });

    expect(
      (await store.list(undefined, { allTenants: true })).some(
        (entry) => entry.id === expired.record.id,
      ),
    ).toBe(true);
    expect(await store.erasedIds()).not.toContain(expired.record.id);
  });

  it("persisted SQLite erasure count blocks un-notified rollback across fresh handles, and duplicate-prune / legacy fail closed", async () => {
    const { store, openHandle } = await openSqliteFixture();
    const kept = await store.put({
      scope: "workspace",
      workspaceId: "ws-sql-reopen",
      content: "KEPT_REOPEN_SQLITE",
      tags: [],
      importance: 0.7,
    });
    const expired = await recordOperationalLesson(
      store,
      {
        agentId: "agent-sql-reopen",
        workspaceId: "ws-sql-reopen",
        content: "AVOID: SQLITE_CROSS_HANDLE_EXPIRED_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );

    const isolatedReceipts = new InMemoryDreamReceiptStore();
    const receipt = await new DreamingEngine({
      store,
      receiptStore: isolatedReceipts,
    }).runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    const frozenPreEraseReceipt = structuredClone(receipt);

    // Erase on a separate SqliteMemoryStore handle (simulating another process).
    const handle2 = await openHandle();
    expect(await handle2.delete(expired.record.id, { redactContent: true })).toBe(false);

    const handle3 = await openHandle();
    const staleReceipts = new InMemoryDreamReceiptStore();
    await staleReceipts.save(frozenPreEraseReceipt);
    const engine3 = new DreamingEngine({ store: handle3, receiptStore: staleReceipts });
    await engine3.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });

    const after = await handle3.list(undefined, { allTenants: true });
    expect(after.some((entry) => entry.id === kept.id)).toBe(true);
    expect(after.some((entry) => entry.id === expired.record.id)).toBe(false);
    expect(await handle3.erasedIds()).toContain(expired.record.id);

    // Duplicate prune without user erase restores cleanly; with user erase it stays absent and listed.
    const dupA = await handle3.put({
      scope: "workspace",
      workspaceId: "ws-sql-dup",
      content: "SQLite duplicate note canary",
      tags: [],
      importance: 0.9,
    });
    const dupB = await handle3.put({
      scope: "workspace",
      workspaceId: "ws-sql-dup",
      content: "SQLite duplicate note canary",
      tags: [],
      importance: 0.4,
    });
    const dupReceipts = new InMemoryDreamReceiptStore();
    const dupEngine = new DreamingEngine({ store: handle3, receiptStore: dupReceipts });
    const dupR1 = await dupEngine.runDreamCycle({ now: () => dreamIso, decayEviction: false });
    expect(dupR1.metrics.duplicatesPruned).toBe(1);
    await dupEngine.rollbackDreamCycle(dupR1.dreamId, { now: () => rollbackIso });
    expect(
      (await handle3.list(undefined, { allTenants: true })).some((entry) => entry.id === dupB.id),
    ).toBe(true);

    const dupR2 = await dupEngine.runDreamCycle({ now: () => dreamIso, decayEviction: false });
    expect(dupR2.metrics.duplicatesPruned).toBe(1);
    await handle3.delete(dupB.id, { redactContent: true });
    await dupEngine.rollbackDreamCycle(dupR2.dreamId, { now: () => rollbackIso });
    const afterDup = await handle3.list(undefined, { allTenants: true });
    expect(afterDup.some((entry) => entry.id === dupA.id)).toBe(true);
    expect(afterDup.some((entry) => entry.id === dupB.id)).toBe(false);
    expect(await handle3.erasedIds()).toContain(dupB.id);

    // Legacy receipt without erasedByDreamRecordIds lifts no erased-list entry (fails closed).
    const legacyExpired = await recordOperationalLesson(
      handle3,
      {
        agentId: "agent-sql-legacy",
        workspaceId: "ws-sql-reopen",
        content: "AVOID: SQLITE_LEGACY_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );
    const receipts2 = new InMemoryDreamReceiptStore();
    const engine4 = new DreamingEngine({ store: handle3, receiptStore: receipts2 });
    const receipt2 = await engine4.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    const {
      erasedByDreamRecordIds: _omitIds,
      erasedByDreamCounts: _omitCounts,
      ...legacyUndo
    } = receipt2.undo!;
    const legacyReceipt: DreamReceipt = { ...receipt2, undo: legacyUndo };
    await receipts2.save(legacyReceipt);
    await engine4.rollbackDreamCycle(receipt2.dreamId, { now: () => rollbackIso });
    expect(
      (await handle3.list(undefined, { allTenants: true })).some(
        (entry) => entry.id === legacyExpired.record.id,
      ),
    ).toBe(false);
    expect(await handle3.erasedIds()).toContain(legacyExpired.record.id);
  });

  it("scrubs erased record content from priorBundle, priorRecords, header fields, and stateDir receipt file on SQLite erase", async () => {
    const { dir, store, openHandle } = await openSqliteFixture();
    const stateDir = path.join(dir, "dream-state");
    const kept = await store.put({
      scope: "workspace",
      workspaceId: "ws-sql-scrub",
      kind: "semantic",
      content: "KEPT_SQLITE_REMAINING_FACT",
      tags: ["keep"],
      importance: 0.8,
    });
    const secret = await store.put({
      scope: "workspace",
      workspaceId: "ws-sql-scrub",
      kind: "semantic",
      content: "The badge policy uses SQLITE_SECRET_BUNDLE_CANARY",
      tags: ["policy"],
      importance: 0.9,
    });
    const peer = await store.put({
      scope: "workspace",
      workspaceId: "ws-sql-scrub",
      kind: "semantic",
      content: "The badge policy uses SQLITE_PEER_ORANGE_LABEL",
      tags: ["policy"],
      importance: 0.9,
    });
    const expired = await recordOperationalLesson(
      store,
      {
        agentId: "agent-sql-scrub",
        workspaceId: "ws-sql-scrub",
        content: "AVOID: SQLITE_EXPIRED_BUNDLE_SCRUB_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );
    const secretLink = await store.createLink({
      sourceId: kept.id,
      targetId: secret.id,
      kind: "supports",
      label: "SQLITE_SECRET_LINK_CANARY",
    });
    const keptLink = await store.createLink({
      sourceId: kept.id,
      targetId: peer.id,
      kind: "supports",
      label: "SQLITE_KEPT_LINK_LABEL",
    });

    const engine = new DreamingEngine({ store, stateDir });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      conflictPolicy: "flag-only",
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.flaggedConflicts.length).toBeGreaterThanOrEqual(1);
    expect(receipt.metrics.expiredPurged).toBe(1);

    // Erase on a second handle referencing the same dbPath -> path scrubber updates stateDir/memory-dreams.json.
    const handle2 = await openHandle();
    await verifiablyDeleteMemory(handle2, secret.id, FAST);
    await handle2.delete(expired.record.id, { redactContent: true });

    const receiptFile = path.join(stateDir, "memory-dreams.json");
    const diskRaw = await readFile(receiptFile, "utf8");
    expect(diskRaw).not.toContain("SQLITE_SECRET_BUNDLE_CANARY");
    expect(diskRaw).not.toContain("SQLITE_SECRET_LINK_CANARY");
    expect(diskRaw).not.toContain("SQLITE_EXPIRED_BUNDLE_SCRUB_CANARY");

    const updated = await engine.getReceipt(receipt.dreamId);
    expect(
      updated?.undo?.priorRecords.some((r) => r.id === secret.id || r.id === expired.record.id),
    ).toBe(false);
    expect(
      updated?.undo?.priorBundle?.records.some(
        (r) => r.id === secret.id || r.id === expired.record.id,
      ),
    ).toBe(false);
    expect(updated?.undo?.priorBundle?.records.some((r) => r.id === kept.id)).toBe(true);
    expect(
      updated?.undo?.priorBundle?.snapshot.records.some(
        (ref) => ref.id === secret.id || ref.id === expired.record.id,
      ),
    ).toBe(false);
    expect(updated?.undo?.priorBundle?.links.some((l) => l.id === secretLink.id)).toBe(false);
    expect(updated?.undo?.priorBundle?.links.some((l) => l.id === keptLink.id)).toBe(true);

    await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
    const after = await store.list(undefined, { allTenants: true });
    expect(after.some((r) => r.id === kept.id)).toBe(true);
    expect(after.some((r) => r.id === peer.id)).toBe(true);
    expect(after.some((r) => r.id === secret.id || r.id === expired.record.id)).toBe(false);
    expect(await store.erasedIds()).toContain(secret.id);
    expect(await store.erasedIds()).toContain(expired.record.id);
  });

  it("forgetErasedIds and restoreSnapshot(allowErased) reset SQLite erasure count before a new dream purge", async () => {
    const { store, openHandle } = await openSqliteFixture();
    const expired = await recordOperationalLesson(
      store,
      {
        agentId: "agent-sql-reset",
        workspaceId: "ws-sql-reset",
        content: "AVOID: SQLITE_RESET_EXP_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );
    const bundle = await store.exportSnapshot();

    await verifiablyDeleteMemory(store, expired.record.id, FAST);
    await store.forgetErasedIds([expired.record.id]);
    await store.restoreSnapshot(bundle);

    await verifiablyDeleteMemory(store, expired.record.id, FAST);
    await store.restoreSnapshot(bundle, { allowErased: true });

    const engine = new DreamingEngine({ store, receiptStore: new InMemoryDreamReceiptStore() });
    const r1 = await engine.runDreamCycle({ now: () => dreamIso, decayEviction: false });
    expect(r1.undo?.erasedByDreamCounts?.[expired.record.id]).toBe(1);
    await engine.rollbackDreamCycle(r1.dreamId, { now: () => rollbackIso });
    expect(
      (await store.list(undefined, { allTenants: true })).some((r) => r.id === expired.record.id),
    ).toBe(true);

    const r2 = await engine.runDreamCycle({ now: () => dreamIso, decayEviction: false });
    expect(r2.undo?.erasedByDreamCounts?.[expired.record.id]).toBe(1);
    const staleReceipts = new InMemoryDreamReceiptStore();
    await staleReceipts.save(structuredClone(r2));

    const handle2 = await openHandle();
    expect(await handle2.delete(expired.record.id, { redactContent: true })).toBe(false);

    const handle3 = await openHandle();
    await new DreamingEngine({ store: handle3, receiptStore: staleReceipts }).rollbackDreamCycle(
      r2.dreamId,
      { now: () => rollbackIso },
    );
    expect(
      (await handle3.list(undefined, { allTenants: true })).some((r) => r.id === expired.record.id),
    ).toBe(false);
    expect(await handle3.erasedIds()).toContain(expired.record.id);
  });
});
