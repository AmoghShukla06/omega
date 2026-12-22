// A dream rollback restores the pre-dream state, but never a record the user erased after the dream; and the receipt
// file, which holds the pre-dream records, is sealed under a key derived from the memory store's own data key.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "../memory-deletion.js";
import { recordOperationalLesson } from "../memory-operational-lessons.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import { MemoryFileKeyError } from "../stores/memory-file-encryption.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConnector } from "../stores/memory.js";
import { MEMORY_RETENTION_CLASS_METADATA_KEY } from "../temporal/types.js";
import {
  DreamingEngine,
  runDreamCycle,
  FileDreamReceiptStore,
  InMemoryDreamReceiptStore,
  OMEGA_MEMORY_DREAMING_PROTOCOL,
  type DreamReceipt,
} from "./index.js";

const SECRET = "Private note: my bank PIN hint is the dog's birthday";
const DECAYED = "Decayed temporary debug operational log";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const baseMs = Date.now(); // decay eviction measures disuse against the wall clock
const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();
const rollbackIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000 + 300_000).toISOString();

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-dream-erase-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function seed(store: MemoryConnector): Promise<{ secretId: string; decayedId: string }> {
  const secret = await store.put({
    scope: "workspace",
    workspaceId: "ws",
    kind: "episodic",
    content: SECRET,
    tags: ["personal"],
    importance: 0.9,
  });
  const decayed = await store.put({
    scope: "workspace",
    workspaceId: "ws",
    kind: "procedural",
    content: DECAYED,
    tags: ["debug-tmp"],
    importance: 0.2,
    metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" },
  });
  return { secretId: secret.id, decayedId: decayed.id };
}

describe("dream rollback after an erase", () => {
  it("FileMemoryStore: the record erased after the dream stays erased; the dream's own change is undone", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    const { secretId, decayedId } = await seed(store);

    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.metrics.decayedEvicted).toBe(1);
    expect((await store.list(undefined, { allTenants: true })).map((r) => r.id)).not.toContain(
      decayedId,
    );

    const erased = await verifiablyDeleteMemory(store, secretId, FAST);
    expect(erased.deleted).toBe(true);

    const result = await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
    expect(result.restored).toBe(true);
    expect(result.byteExact).toBe(false);

    const reloaded = new FileMemoryStore(storeFile);
    const ids = (await reloaded.list(undefined, { allTenants: true })).map((r) => r.id);
    expect(ids).not.toContain(secretId);
    expect(ids).toContain(decayedId);
    expect(await reloaded.erasedIds()).toContain(secretId);
  });

  it("InMemoryMemoryStore: the record erased after the dream stays erased", async () => {
    const store = new InMemoryMemoryStore();
    const { secretId, decayedId } = await seed(store);
    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    await verifiablyDeleteMemory(store, secretId, FAST);
    expect(await store.erasedIds()).toContain(secretId);

    expect(receipt.metrics.decayedEvicted).toBe(1);
    await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
    const ids = (await store.list(undefined, { allTenants: true })).map((r) => r.id);
    expect(ids).not.toContain(secretId);
    expect(ids).toContain(decayedId);
  });

  it("a rollback with no erase since the dream is still byte-exact", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    await seed(store);
    const before = await readFile(storeFile);
    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    const result = await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
    expect(result.byteExact).toBe(true);
    expect(Buffer.compare(await readFile(storeFile), before)).toBe(0);
  });
});

describe("dream receipt file encryption", () => {
  it("is sealed under the store's key, holds no record text, and opens again for a new engine", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    const { decayedId } = await seed(store);
    const receipt = await new DreamingEngine({ store }).runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });

    const raw = await readFile(`${storeFile}.dreams.json`, "utf8");
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain(DECAYED);
    expect(raw).not.toContain(decayedId);
    expect(JSON.parse(raw)).toHaveProperty("omegaDreamReceiptsEncrypted", 1);

    const reopened = new FileMemoryStore(storeFile);
    const engine = new DreamingEngine({ store: reopened });
    expect((await engine.history()).map((r) => r.dreamId)).toEqual([receipt.dreamId]);
    const result = await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
    expect(result.restored).toBe(true);
    expect((await reopened.list(undefined, { allTenants: true })).map((r) => r.id)).toContain(
      decayedId,
    );
  });

  it("a receipt store keyed by a tenant view seals under the view's store's key", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    await seed(store);
    const view = createTenantScopedMemoryStore(
      store,
      { orgId: "org_a", workspaceId: "ws" },
      { tenancy: "multi-tenant" },
    );
    const receiptFile = path.join(dir, "view-dreams.json");
    const viaView = new FileDreamReceiptStore(receiptFile, { keyStore: view });
    const receipt = await new DreamingEngine({
      store,
      receiptStore: new FileDreamReceiptStore(receiptFile, { keyStore: store }),
    }).runDreamCycle({ now: () => dreamIso, decayConfig: { maxUnusedDays: 14 } });
    expect(JSON.parse(await readFile(receiptFile, "utf8"))).toHaveProperty(
      "omegaDreamReceiptsEncrypted",
      1,
    );
    expect((await viaView.list()).map((r) => r.dreamId)).toEqual([receipt.dreamId]);
  });

  it("does not open under another store's key", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    await seed(store);
    await new DreamingEngine({ store }).runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });

    const other = new FileMemoryStore(path.join(dir, "other.json"));
    await other.put({
      scope: "workspace",
      workspaceId: "ws",
      content: "other store",
      tags: [],
      importance: 0.5,
    });
    const foreign = new FileDreamReceiptStore(`${storeFile}.dreams.json`, { keyStore: other });
    await expect(foreign.list()).rejects.toMatchObject({
      name: "MemoryFileKeyError",
      code: "key_mismatch",
    });
    await expect(
      new FileDreamReceiptStore(`${storeFile}.dreams.json`).list(),
    ).rejects.toMatchObject({ code: "key_missing" });
  });

  it("reads a clear-text receipt file from an earlier release and seals it on the next save", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    await seed(store);
    const receiptFile = `${storeFile}.dreams.json`;
    const legacy = new FileDreamReceiptStore(receiptFile);
    const receipt = await new DreamingEngine({ store, receiptStore: legacy }).runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(await readFile(receiptFile, "utf8")).toContain(
      `"protocol": "${OMEGA_MEMORY_DREAMING_PROTOCOL}"`,
    );

    const sealed = new FileDreamReceiptStore(receiptFile, { keyStore: store });
    expect((await sealed.list()).map((r) => r.dreamId)).toEqual([receipt.dreamId]);
    await sealed.save((await sealed.get(receipt.dreamId))!);
    const raw = await readFile(receiptFile, "utf8");
    expect(JSON.parse(raw)).toHaveProperty("omegaDreamReceiptsEncrypted", 1);
    expect(raw).not.toContain(DECAYED);
    expect((await sealed.get(receipt.dreamId))?.dreamId).toBe(receipt.dreamId);
  });

  it("a store with encryption off keeps a clear-text receipt file", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile, { encryption: false });
    await seed(store);
    await new DreamingEngine({ store }).runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    const parsed = JSON.parse(await readFile(`${storeFile}.dreams.json`, "utf8")) as {
      protocol?: string;
    };
    expect(parsed.protocol).toBe(OMEGA_MEMORY_DREAMING_PROTOCOL);
  });
});

describe("purge-then-erase-then-rollback across FileMemoryStore and InMemoryMemoryStore", () => {
  const storeBuilders: readonly [
    string,
    () => Promise<{
      readonly store: FileMemoryStore | InMemoryMemoryStore;
      readonly reopen?: () => FileMemoryStore;
      readonly receiptFile?: string;
    }>,
  ][] = [
    [
      "FileMemoryStore",
      async () => {
        const dir = await makeTempDir();
        const storeFile = path.join(dir, "memory.json");
        return {
          store: new FileMemoryStore(storeFile),
          reopen: () => new FileMemoryStore(storeFile),
          receiptFile: `${storeFile}.dreams.json`,
        };
      },
    ],
    [
      "InMemoryMemoryStore",
      async () => ({
        store: new InMemoryMemoryStore(),
      }),
    ],
  ];

  for (const [label, openStore] of storeBuilders) {
    it(`${label}: expired purge + user delete({ redactContent: true }) stays erased and listed across rollback`, async () => {
      const { store, reopen } = await openStore();
      const kept = await store.put({
        scope: "workspace",
        workspaceId: "ws-exp",
        content: "KEPT_EXPIRED_SIBLING_NOTE",
        tags: [],
        importance: 0.7,
      });
      const expired = await recordOperationalLesson(
        store,
        {
          agentId: "agent-exp",
          workspaceId: "ws-exp",
          content: "AVOID: EXPIRED_THEN_DELETE_CANARY",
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

      // Re-erase an already-absent, already-listed id after the dream.
      expect(await store.delete(expired.record.id, { redactContent: true })).toBe(false);
      await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });

      const activeStore = reopen !== undefined ? reopen() : store;
      const after = await activeStore.list(undefined, { allTenants: true });
      expect(after.some((entry) => entry.id === kept.id)).toBe(true);
      expect(after.some((entry) => entry.id === expired.record.id)).toBe(false);
      expect(JSON.stringify(after)).not.toContain("EXPIRED_THEN_DELETE_CANARY");
      expect(await activeStore.erasedIds()).toContain(expired.record.id);
    });

    it(`${label}: expired purge + verifiablyDeleteMemory stays erased and listed across rollback`, async () => {
      const { store, reopen } = await openStore();
      await store.put({
        scope: "workspace",
        workspaceId: "ws-exp",
        content: "KEPT_VDELETE_SIBLING_NOTE",
        tags: [],
        importance: 0.7,
      });
      const expired = await recordOperationalLesson(
        store,
        {
          agentId: "agent-exp",
          workspaceId: "ws-exp",
          content: "AVOID: EXPIRED_THEN_VDELETE_CANARY",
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

      await verifiablyDeleteMemory(store, expired.record.id, FAST);
      await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });

      const activeStore = reopen !== undefined ? reopen() : store;
      const after = await activeStore.list(undefined, { allTenants: true });
      expect(after.some((entry) => entry.id === expired.record.id)).toBe(false);
      expect(JSON.stringify(after)).not.toContain("EXPIRED_THEN_VDELETE_CANARY");
      expect(await activeStore.erasedIds()).toContain(expired.record.id);
    });

    it(`${label}: expired purge WITHOUT subsequent user erase restores and un-lists cleanly on rollback`, async () => {
      const { store, reopen } = await openStore();
      const expired = await recordOperationalLesson(
        store,
        {
          agentId: "agent-exp",
          workspaceId: "ws-exp",
          content: "AVOID: EXPIRED_RESTORABLE_CANARY",
          tags: ["expired"],
          importance: 0.5,
        },
        { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
      );
      await store.put({
        scope: "workspace",
        workspaceId: "ws-exp",
        content: "KEPT_NOTE",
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

      const result = await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
      expect(result.restored).toBe(true);
      if (store instanceof FileMemoryStore) expect(result.byteExact).toBe(true);

      const activeStore = reopen !== undefined ? reopen() : store;
      expect(
        (await activeStore.list(undefined, { allTenants: true })).some(
          (entry) => entry.id === expired.record.id,
        ),
      ).toBe(true);
      expect(await activeStore.erasedIds()).not.toContain(expired.record.id);
    });

    it(`${label}: duplicate prune + post-dream erase stays erased on rollback; un-erased duplicate restores; legacy receipt fails closed`, async () => {
      const { store } = await openStore();
      const dupA = await store.put({
        scope: "workspace",
        workspaceId: "ws-dup",
        content: "Duplicate dream note canary",
        tags: [],
        importance: 0.8,
      });
      const dupB = await store.put({
        scope: "workspace",
        workspaceId: "ws-dup",
        content: "Duplicate dream note canary",
        tags: [],
        importance: 0.4,
      });

      const receipts = new InMemoryDreamReceiptStore();
      const engine = new DreamingEngine({ store, receiptStore: receipts });
      const rUnErased = await engine.runDreamCycle({
        now: () => dreamIso,
        decayEviction: false,
      });
      expect(rUnErased.metrics.duplicatesPruned).toBe(1);
      await engine.rollbackDreamCycle(rUnErased.dreamId, { now: () => rollbackIso });
      expect(
        (await store.list(undefined, { allTenants: true })).map((entry) => entry.id),
      ).toContain(dupB.id);

      const receipt = await engine.runDreamCycle({
        now: () => dreamIso,
        decayEviction: false,
      });
      expect(receipt.metrics.duplicatesPruned).toBe(1);
      expect(await store.erasedIds()).not.toContain(dupB.id);

      await store.delete(dupB.id, { redactContent: true });
      await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
      const afterIds = (await store.list(undefined, { allTenants: true })).map((entry) => entry.id);
      expect(afterIds).toContain(dupA.id);
      expect(afterIds).not.toContain(dupB.id);
      expect(await store.erasedIds()).toContain(dupB.id);

      // Legacy receipt without erasedByDreamRecordIds lifts no erased-list entry (fails closed).
      const expired = await recordOperationalLesson(
        store,
        {
          agentId: "agent-legacy",
          workspaceId: "ws-dup",
          content: "AVOID: LEGACY_RECEIPT_CANARY",
          tags: ["expired"],
          importance: 0.5,
        },
        { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
      );
      const receipt2 = await engine.runDreamCycle({
        now: () => dreamIso,
        decayConfig: { maxUnusedDays: 14 },
      });
      expect(receipt2.metrics.expiredPurged).toBe(1);
      const {
        erasedByDreamRecordIds: _omitIds,
        erasedByDreamCounts: _omitCounts,
        ...legacyUndo
      } = receipt2.undo!;
      const legacyReceipt: DreamReceipt = { ...receipt2, undo: legacyUndo };
      await receipts.save(legacyReceipt);
      await engine.rollbackDreamCycle(receipt2.dreamId, { now: () => rollbackIso });
      expect(
        (await store.list(undefined, { allTenants: true })).some(
          (entry) => entry.id === expired.record.id,
        ),
      ).toBe(false);
      expect(await store.erasedIds()).toContain(expired.record.id);
    });
  }

  it("FileMemoryStore: persisted erasure count keeps expired purge erased even when an isolated un-notified receipt rolls back on a fresh handle", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store1 = new FileMemoryStore(storeFile);
    const kept = await store1.put({
      scope: "workspace",
      workspaceId: "ws-reopen",
      content: "KEPT_REOPEN_NOTE",
      tags: [],
      importance: 0.8,
    });
    const expired = await recordOperationalLesson(
      store1,
      {
        agentId: "agent-reopen",
        workspaceId: "ws-reopen",
        content: "AVOID: CROSS_HANDLE_EXPIRED_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );

    const isolatedReceipts = new InMemoryDreamReceiptStore();
    const receipt = await new DreamingEngine({
      store: store1,
      receiptStore: isolatedReceipts,
    }).runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    // Snapshot a pre-erase copy of the receipt as another OS process would hold.
    const frozenPreEraseReceipt = structuredClone(receipt);

    // Erase on a separate store handle with no shared engine or receipt listener.
    const store2 = new FileMemoryStore(storeFile);
    expect(await store2.delete(expired.record.id, { redactContent: true })).toBe(false);

    const store3 = new FileMemoryStore(storeFile);
    const staleReceipts = new InMemoryDreamReceiptStore();
    await staleReceipts.save(frozenPreEraseReceipt);
    const engine3 = new DreamingEngine({ store: store3, receiptStore: staleReceipts });
    const rollback = await engine3.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
    expect(rollback.restored).toBe(true);
    expect(rollback.byteExact).toBe(false);

    const reopened = new FileMemoryStore(storeFile);
    const records = await reopened.list(undefined, { allTenants: true });
    expect(records.some((entry) => entry.id === kept.id)).toBe(true);
    expect(records.some((entry) => entry.id === expired.record.id)).toBe(false);
    expect(await reopened.erasedIds()).toContain(expired.record.id);
  });
});

describe("dream receipt priorBundle & header scrubbing on user erase", () => {
  it("FileMemoryStore (encrypted & clear-text) and InMemoryMemoryStore: scrubbing removes erased content from priorBundle, priorRecords, priorFileBytesBase64, and header fields while keeping rollback intact for remaining records", async () => {
    for (const mode of ["file-encrypted", "file-plaintext", "in-memory"] as const) {
      const dir = mode === "in-memory" ? undefined : await makeTempDir();
      const storeFile = dir === undefined ? undefined : path.join(dir, "memory.json");
      const store =
        mode === "in-memory"
          ? new InMemoryMemoryStore()
          : new FileMemoryStore(storeFile!, mode === "file-plaintext" ? { encryption: false } : {});

      const kept = await store.put({
        scope: "workspace",
        workspaceId: "ws-scrub",
        kind: "semantic",
        content: "KEPT_SCRUB_REMAINING_FACT",
        tags: ["keep"],
        importance: 0.8,
      });
      const secret = await store.put({
        scope: "workspace",
        workspaceId: "ws-scrub",
        kind: "semantic",
        content: "The badge policy uses TOP_SECRET_BUNDLE_CANARY",
        tags: ["policy"],
        importance: 0.9,
      });
      const conflicting = await store.put({
        scope: "workspace",
        workspaceId: "ws-scrub",
        kind: "semantic",
        content: "The badge policy uses PEER_GREEN_LABEL",
        tags: ["policy"],
        importance: 0.9,
      });
      const expired = await recordOperationalLesson(
        store,
        {
          agentId: "agent-scrub",
          workspaceId: "ws-scrub",
          content: "AVOID: EXPIRED_BUNDLE_SCRUB_CANARY",
          tags: ["expired"],
          importance: 0.5,
        },
        { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
      );
      const linkToSecret = await store.createLink({
        sourceId: kept.id,
        targetId: secret.id,
        kind: "supports",
        label: "SECRET_LINK_LABEL_CANARY",
      });
      const unrelatedLink = await store.createLink({
        sourceId: kept.id,
        targetId: conflicting.id,
        kind: "supports",
        label: "KEPT_LINK_LABEL",
      });

      const engine = new DreamingEngine({ store });
      const receipt = await engine.runDreamCycle({
        now: () => dreamIso,
        conflictPolicy: "flag-only",
        decayConfig: { maxUnusedDays: 14 },
      });
      expect(receipt.flaggedConflicts.length).toBeGreaterThanOrEqual(1);
      expect(receipt.metrics.expiredPurged).toBe(1);
      expect(receipt.undo?.priorBundle?.records.some((r) => r.id === secret.id)).toBe(true);
      expect(receipt.undo?.priorBundle?.links.some((l) => l.id === linkToSecret.id)).toBe(true);

      // User erases both the live secret record (on a reopened handle for file store!) and the already-purged expired lesson.
      const eraseHandle =
        mode === "file-plaintext"
          ? new FileMemoryStore(storeFile!, { encryption: false })
          : mode === "file-encrypted"
            ? new FileMemoryStore(storeFile!)
            : store;
      await verifiablyDeleteMemory(eraseHandle, secret.id, FAST);
      await eraseHandle.delete(expired.record.id, { redactContent: true });

      const readEngine =
        storeFile === undefined
          ? engine
          : new DreamingEngine({
              store:
                mode === "file-plaintext"
                  ? new FileMemoryStore(storeFile, { encryption: false })
                  : new FileMemoryStore(storeFile),
            });
      const scrubbed = await readEngine.getReceipt(receipt.dreamId);

      expect(scrubbed).toBeDefined();
      expect(scrubbed?.undo?.priorFileBytesBase64).toBeUndefined();
      expect(
        scrubbed?.undo?.priorRecords.some((r) => r.id === secret.id || r.id === expired.record.id),
      ).toBe(false);
      expect(scrubbed?.undo?.priorBundle).toBeDefined();
      expect(
        scrubbed?.undo?.priorBundle?.records.some(
          (r) => r.id === secret.id || r.id === expired.record.id,
        ),
      ).toBe(false);
      expect(scrubbed?.undo?.priorBundle?.records.some((r) => r.id === kept.id)).toBe(true);
      expect(
        scrubbed?.undo?.priorBundle?.snapshot.records.some(
          (ref) => ref.id === secret.id || ref.id === expired.record.id,
        ),
      ).toBe(false);
      expect(scrubbed?.undo?.priorBundle?.links.some((l) => l.id === linkToSecret.id)).toBe(false);
      expect(scrubbed?.undo?.priorBundle?.links.some((l) => l.id === unrelatedLink.id)).toBe(true);
      expect(scrubbed?.undo?.priorBundle?.erasedIds).toContain(secret.id);
      expect(scrubbed?.undo?.priorBundle?.erasedIds).toContain(expired.record.id);

      const serializedReceipt = JSON.stringify(scrubbed);
      expect(serializedReceipt).not.toContain("TOP_SECRET_BUNDLE_CANARY");
      expect(serializedReceipt).not.toContain("SECRET_LINK_LABEL_CANARY");
      expect(serializedReceipt).not.toContain("EXPIRED_BUNDLE_SCRUB_CANARY");

      if (storeFile !== undefined) {
        const diskRaw = await readFile(`${storeFile}.dreams.json`, "utf8");
        expect(diskRaw).not.toContain("TOP_SECRET_BUNDLE_CANARY");
        expect(diskRaw).not.toContain("SECRET_LINK_LABEL_CANARY");
        expect(diskRaw).not.toContain("EXPIRED_BUNDLE_SCRUB_CANARY");
        if (mode === "file-encrypted") {
          expect(JSON.parse(diskRaw)).toHaveProperty("omegaDreamReceiptsEncrypted", 1);
        }
      }

      // Rollback still succeeds cleanly using the scrubbed priorBundle: keeps secret/expired erased, keeps remaining records.
      const rollbackResult = await engine.rollbackDreamCycle(receipt.dreamId, {
        now: () => rollbackIso,
      });
      expect(rollbackResult.restored).toBe(true);
      const finalRecords = await store.list(undefined, { allTenants: true });
      expect(finalRecords.some((r) => r.id === kept.id)).toBe(true);
      expect(finalRecords.some((r) => r.id === conflicting.id)).toBe(true);
      expect(finalRecords.some((r) => r.id === secret.id || r.id === expired.record.id)).toBe(
        false,
      );
      expect(await store.erasedIds()).toContain(secret.id);
      expect(await store.erasedIds()).toContain(expired.record.id);
    }
  });

  it("tenant-scoped view erasure scrubs sealed receipt files on disk", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    const owned = await store.put({
      scope: "user",
      ownerId: "ana",
      content: "ANA_TENANT_VIEW_ERASE_CANARY",
      tags: ["personal"],
      importance: 0.9,
    });
    const decayed = await store.put({
      scope: "user",
      ownerId: "ana",
      kind: "procedural",
      content: "ANA_TENANT_DECAYED_NOTE",
      tags: ["tmp"],
      importance: 0.2,
      metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" },
    });

    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.undo?.priorBundle?.records.some((r) => r.id === owned.id)).toBe(true);

    const anaView = createTenantScopedMemoryStore(store, { ownerId: "ana" });
    await verifiablyDeleteMemory(anaView, owned.id, FAST);

    const scrubbed = await new DreamingEngine({ store: new FileMemoryStore(storeFile) }).getReceipt(
      receipt.dreamId,
    );
    expect(scrubbed?.undo?.priorBundle?.records.some((r) => r.id === owned.id)).toBe(false);
    expect(scrubbed?.undo?.priorBundle?.records.some((r) => r.id === decayed.id)).toBe(true);
    expect(JSON.stringify(scrubbed)).not.toContain("ANA_TENANT_VIEW_ERASE_CANARY");

    await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
    const after = await store.list(undefined, { allTenants: true });
    expect(after.some((r) => r.id === decayed.id)).toBe(true);
    expect(after.some((r) => r.id === owned.id)).toBe(false);
    expect(await store.erasedIds()).toContain(owned.id);
  });
});

describe("erasure count resets and tenant-scoped dream purges", () => {
  it("FileMemoryStore: forgetErasedIds and importPortableState(allowErased) reset erasure count before a new dream purge", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    const expired = await recordOperationalLesson(
      store,
      {
        agentId: "agent-reset",
        workspaceId: "ws-reset",
        content: "AVOID: FILE_RESET_EXP_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );
    const bundle = await store.exportSnapshot();
    const expRecord = bundle.records.find((r) => r.id === expired.record.id)!;

    // 1. User erases -> count=1; forgetErasedIds resets count -> import re-adds live record cleanly.
    await verifiablyDeleteMemory(store, expired.record.id, FAST);
    await store.forgetErasedIds([expired.record.id]);
    await store.importPortableState({
      records: [expRecord],
      blocks: [],
      links: [],
      operations: [],
    });

    // 2. Erase again -> count=1; importPortableState(allowErased) resets count too.
    await verifiablyDeleteMemory(store, expired.record.id, FAST);
    await store.importPortableState(
      { records: [expRecord], blocks: [], links: [], operations: [] },
      { allowErased: true },
    );

    // 3. Dream purges expired record -> rollback without user re-erase restores it; after second dream + cross-handle erase it stays gone.
    const engine = new DreamingEngine({ store, receiptStore: new InMemoryDreamReceiptStore() });
    const r1 = await engine.runDreamCycle({ now: () => dreamIso, decayEviction: false });
    expect(r1.metrics.expiredPurged).toBe(1);
    expect(r1.undo?.erasedByDreamCounts?.[expired.record.id]).toBe(1);
    await engine.rollbackDreamCycle(r1.dreamId, { now: () => rollbackIso });
    expect(
      (await store.list(undefined, { allTenants: true })).some((r) => r.id === expired.record.id),
    ).toBe(true);

    const r2 = await engine.runDreamCycle({ now: () => dreamIso, decayEviction: false });
    expect(r2.undo?.erasedByDreamCounts?.[expired.record.id]).toBe(1);
    const staleReceipts = new InMemoryDreamReceiptStore();
    await staleReceipts.save(structuredClone(r2));

    const handle2 = new FileMemoryStore(storeFile);
    expect(await handle2.delete(expired.record.id, { redactContent: true })).toBe(false);

    const engineReopened = new DreamingEngine({
      store: new FileMemoryStore(storeFile),
      receiptStore: staleReceipts,
    });
    await engineReopened.rollbackDreamCycle(r2.dreamId, { now: () => rollbackIso });
    const after = await new FileMemoryStore(storeFile).list(undefined, { allTenants: true });
    expect(after.some((r) => r.id === expired.record.id)).toBe(false);
    expect(await new FileMemoryStore(storeFile).erasedIds()).toContain(expired.record.id);
  });

  it("InMemoryMemoryStore: restoreSnapshot/importPortableState(allowErased) reset erasure count across dream cycles", async () => {
    const store = new InMemoryMemoryStore();
    const expired = await recordOperationalLesson(
      store,
      {
        agentId: "agent-mem-reset",
        workspaceId: "ws-mem-reset",
        content: "AVOID: MEM_RESET_EXP_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );
    const bundle = await store.exportSnapshot();
    const expRecord = bundle.records.find((r) => r.id === expired.record.id)!;

    await verifiablyDeleteMemory(store, expired.record.id, FAST);
    await store.importPortableState(
      { records: [expRecord], blocks: [], links: [], operations: [] },
      { allowErased: true },
    );

    const engine = new DreamingEngine({ store, receiptStore: new InMemoryDreamReceiptStore() });
    const r1 = await engine.runDreamCycle({ now: () => dreamIso, decayEviction: false });
    expect(r1.undo?.erasedByDreamCounts?.[expired.record.id]).toBe(1);
    await engine.rollbackDreamCycle(r1.dreamId, { now: () => rollbackIso });
    expect(
      (await store.list(undefined, { allTenants: true })).some((r) => r.id === expired.record.id),
    ).toBe(true);

    const r2 = await engine.runDreamCycle({ now: () => dreamIso, decayEviction: false });
    expect(r2.undo?.erasedByDreamCounts?.[expired.record.id]).toBe(1);
    await store.delete(expired.record.id, { redactContent: true });
    await engine.rollbackDreamCycle(r2.dreamId, { now: () => rollbackIso });
    expect(
      (await store.list(undefined, { allTenants: true })).some((r) => r.id === expired.record.id),
    ).toBe(false);
    expect(await store.erasedIds()).toContain(expired.record.id);
  });

  it("tenant-scoped FileMemoryStore wrapper preserves durable dream-purge repeat detection across handles", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const backing = new FileMemoryStore(storeFile, { tenancy: "multi-tenant" });
    const tenantView = createTenantScopedMemoryStore(
      backing,
      { orgId: "org_dream", workspaceId: "ws_dream", agentId: "agent-tv" },
      { tenancy: "multi-tenant" },
    );
    const expired = await recordOperationalLesson(
      tenantView,
      {
        agentId: "agent-tv",
        orgId: "org_dream",
        workspaceId: "ws_dream",
        content: "AVOID: TENANT_VIEW_PURGE_CANARY",
        tags: ["expired"],
        importance: 0.5,
      },
      { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
    );

    const isolatedReceipts = new InMemoryDreamReceiptStore();
    const receipt = await new DreamingEngine({
      store: tenantView,
      receiptStore: isolatedReceipts,
    }).runDreamCycle({
      now: () => dreamIso,
      decayEviction: false,
    });
    expect(receipt.metrics.expiredPurged).toBe(1);
    const frozenPreErase = structuredClone(receipt);

    const handle2 = new FileMemoryStore(storeFile, { tenancy: "multi-tenant" });
    expect(
      await handle2.delete(expired.record.id, {
        redactContent: true,
        allTenants: true,
        actor: { agentId: "admin" },
      }),
    ).toBe(false);

    const handle3 = new FileMemoryStore(storeFile, { tenancy: "multi-tenant" });
    const staleReceipts = new InMemoryDreamReceiptStore();
    await staleReceipts.save(frozenPreErase);
    await new DreamingEngine({ store: handle3, receiptStore: staleReceipts }).rollbackDreamCycle(
      receipt.dreamId,
      { now: () => rollbackIso },
    );
    expect(
      (await handle3.list(undefined, { allTenants: true })).some((r) => r.id === expired.record.id),
    ).toBe(false);
    expect(await handle3.erasedIds()).toContain(expired.record.id);
  });
});

describe("dream receipt scrub ordering and scrubber lifecycle", () => {
  it("finishes store op-log redaction and read-log erasure before failing on a damaged clear-text receipt file", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile, { encryption: false });
    const { secretId } = await seed(store);
    await store.get(secretId); // record in read log
    const readLogBefore = await readFile(`${storeFile}.reads.jsonl`, "utf8");
    expect(readLogBefore).toContain(secretId);

    await new DreamingEngine({ store }).runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    await writeFile(`${storeFile}.dreams.json`, "{corrupted json", "utf8");

    let caught: unknown;
    try {
      await verifiablyDeleteMemory(store, secretId, { verifyAttempts: 1, verifyRetryDelayMs: 0 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("DreamReceiptScrubError");
    expect((caught as { code?: unknown }).code).toBe("MEMORY_DREAM_RECEIPT_SCRUB_FAILED");
    expect((caught as { cause?: unknown }).cause).toBeInstanceOf(SyntaxError);

    expect(await store.get(secretId)).toBeUndefined();
    const storeRaw = await readFile(storeFile, "utf8");
    expect(storeRaw).not.toContain(SECRET);
    const readLogAfter = await readFile(`${storeFile}.reads.jsonl`, "utf8");
    expect(readLogAfter).not.toContain(secretId);
  });

  it("finishes store op-log redaction before failing on a receipt file sealed under a different key", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    const { secretId } = await seed(store);
    await new DreamingEngine({ store }).runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });

    await rm(`${storeFile}.dreams.json`);
    const otherFile = path.join(dir, "other.json");
    const other = new FileMemoryStore(otherFile);
    await seed(other);
    await new DreamingEngine({
      store: other,
      receiptStore: new FileDreamReceiptStore(`${storeFile}.dreams.json`, { keyStore: other }),
    }).runDreamCycle({ now: () => dreamIso, decayConfig: { maxUnusedDays: 14 } });

    let caught: unknown;
    try {
      await verifiablyDeleteMemory(store, secretId, { verifyAttempts: 1, verifyRetryDelayMs: 0 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("DreamReceiptScrubError");
    expect((caught as { code?: unknown }).code).toBe("MEMORY_DREAM_RECEIPT_SCRUB_FAILED");
    expect((caught as { cause?: unknown }).cause).toBeInstanceOf(MemoryFileKeyError);
    expect((caught as { cause?: MemoryFileKeyError }).cause?.code).toBe("key_mismatch");
    expect(JSON.stringify(await store.listOperations())).not.toContain(SECRET);
  });

  it("erases the read log before failing on direct delete with a damaged receipt file", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile, { encryption: false });
    const { secretId } = await seed(store);
    await store.get(secretId);
    await writeFile(`${storeFile}.dreams.json`, "{not-json", "utf8");

    await expect(store.delete(secretId, { redactContent: true })).rejects.toMatchObject({
      name: "DreamReceiptScrubError",
      code: "MEMORY_DREAM_RECEIPT_SCRUB_FAILED",
    });
    const readLogAfter = await readFile(`${storeFile}.reads.jsonl`, "utf8");
    expect(readLogAfter).not.toContain(secretId);
  });

  it("does not accumulate listeners or path map entries across many DreamingEngine instances", async () => {
    const mem = new InMemoryMemoryStore();
    await seed(mem);
    const listenerSym = Symbol.for("omega.memory.erasureListeners");
    for (let i = 0; i < 60; i++) {
      const engine = new DreamingEngine({ store: mem });
      await engine.runDreamCycle({ now: () => dreamIso, dryRun: true });
      const listeners = (mem as unknown as Record<symbol, Set<unknown> | undefined>)[listenerSym];
      expect(listeners?.size ?? 0).toBeLessThanOrEqual(1);
      engine.dispose();
    }
    const afterDispose = (mem as unknown as Record<symbol, Set<unknown> | undefined>)[listenerSym];
    expect(afterDispose?.size ?? 0).toBe(0);

    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const fileStore = new FileMemoryStore(storeFile, { encryption: false });
    await seed(fileStore);
    const pathSym = Symbol.for("omega.memory.pathReceiptScrubbers");
    const stateDir = path.join(dir, "custom-state");
    for (let i = 0; i < 60; i++) {
      new DreamingEngine({ store: fileStore });
      new DreamingEngine({
        store: fileStore,
        receiptStore: new FileDreamReceiptStore(path.join(stateDir, "memory-dreams.json"), {
          keyStore: fileStore,
        }),
      });
    }
    const fileListeners = (fileStore as unknown as Record<symbol, Set<unknown> | undefined>)[
      listenerSym
    ];
    expect(fileListeners?.size ?? 0).toBe(0);
    const pathMap = (
      globalThis as unknown as Record<symbol, Map<string, Set<unknown>> | undefined>
    )[pathSym];
    const entries = pathMap?.get(path.resolve(storeFile));
    expect(entries?.size).toBe(1);
  });

  it("functional runDreamCycle disposes owned in-memory store listeners while still scrubbing caller-supplied receiptStore", async () => {
    const mem = new InMemoryMemoryStore();
    const { secretId } = await seed(mem);
    const listenerSym = Symbol.for("omega.memory.erasureListeners");
    for (let i = 0; i < 60; i++) {
      await runDreamCycle(mem, { now: () => dreamIso, dryRun: true });
    }
    expect(
      (mem as unknown as Record<symbol, Set<unknown> | undefined>)[listenerSym]?.size ?? 0,
    ).toBe(0);

    const receipts = new InMemoryDreamReceiptStore();
    const receipt = await runDreamCycle(mem, {
      now: () => dreamIso,
      receiptStore: receipts,
      decayConfig: { maxUnusedDays: 14 },
    });
    await verifiablyDeleteMemory(mem, secretId, FAST);
    const stored = await receipts.get(receipt.dreamId);
    expect(JSON.stringify(stored)).not.toContain(SECRET);
  });
});
