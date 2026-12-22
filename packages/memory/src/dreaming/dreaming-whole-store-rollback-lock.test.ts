import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MEMORY_RETENTION_CLASS_METADATA_KEY, recordOperationalLesson } from "../index.js";
import { writeFileExclusively } from "../memory-file-lock.js";
import { StoreFileRefusedError } from "../store-file-write.js";
import { FileMemoryStore, InMemoryMemoryStore } from "../stores/memory.js";
import { computeRecordsStateSha256, DreamingEngine, InMemoryDreamReceiptStore } from "./engine.js";
import type { DreamReceipt } from "./types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-dream-rb-lock-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function deferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function seedDreamableStore(
  store: FileMemoryStore | InMemoryMemoryStore,
  baseMs: number,
): Promise<{ readonly keptId: string; readonly expiredId: string }> {
  const kept = await store.put({
    scope: "workspace",
    workspaceId: "ws-lock-rb",
    kind: "episodic",
    content: "Always run strict typecheck before publishing workspace packages",
    tags: ["engineering", "ci"],
    importance: 0.75,
    sessionId: "sess-1",
  });
  await store.put({
    scope: "workspace",
    workspaceId: "ws-lock-rb",
    kind: "episodic",
    content: "Always run strict typecheck and unit tests before publishing packages",
    tags: ["engineering", "ci"],
    importance: 0.8,
    sessionId: "sess-2",
  });
  const expired = await recordOperationalLesson(
    store,
    {
      agentId: "agent-lock-rb",
      workspaceId: "ws-lock-rb",
      content: "AVOID: stale operational lesson purged by dream cycle",
      tags: ["ops-expired"],
      importance: 0.4,
    },
    { now: () => baseMs, ttlMs: 10 * 24 * 60 * 60 * 1000 },
  );
  await store.put({
    scope: "workspace",
    workspaceId: "ws-lock-rb",
    kind: "procedural",
    content: "Decayed low-value temporary debug log",
    tags: ["tmp-debug"],
    importance: 0.2,
    metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" },
  });
  return { keptId: kept.id, expiredId: expired.record.id };
}

describe("whole-store dream rollback locking and crash-safe atomic replacement", () => {
  it("serializes behind an active FileMemoryStore file lock, detects a concurrent write inside the lock, and preserves it via selective fallback", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile, { encryption: false });
    const baseMs = Date.now();
    const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();
    const rollbackIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000 + 60_000).toISOString();

    const { keptId, expiredId } = await seedDreamableStore(store, baseMs);
    const engine = new DreamingEngine({ store, storeFilePath: storeFile });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.status).toBe("applied");
    expect(receipt.metrics.expiredPurged).toBe(1);
    expect(receipt.lessons.length + receipt.abstractions.length).toBeGreaterThanOrEqual(1);

    const postDreamRaw = await readFile(storeFile, "utf8");
    const lockHeld = deferred<void>();
    const releaseLock = deferred<void>();

    // Hold the exact store file lock before starting whole-store rollback, then commit a concurrent record
    // before releasing the lock. Whole-store rollback MUST wait for the lock and MUST NOT clobber the write.
    const concurrentRecId = "mem_concurrent_under_lock";
    const externalWriter = writeFileExclusively(storeFile, async () => {
      lockHeld.resolve();
      await releaseLock.promise;
      const doc = JSON.parse(await readFile(storeFile, "utf8")) as {
        records: Array<Record<string, unknown>>;
      };
      doc.records.push({
        id: concurrentRecId,
        scope: "workspace",
        workspaceId: "ws-lock-rb",
        kind: "semantic",
        content: "CONCURRENT_WRITER_RECORD_MUST_SURVIVE",
        tags: ["concurrent"],
        importance: 0.9,
        createdAt: rollbackIso,
        updatedAt: rollbackIso,
      });
      return `${JSON.stringify(doc, null, 2)}\n`;
    });

    await lockHeld.promise;

    let rollbackSettled = false;
    const rollbackPromise = engine
      .rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso })
      .finally(() => {
        rollbackSettled = true;
      });

    // Give the event loop time: rollback must stay blocked behind the held file lock and not touch the file.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(rollbackSettled).toBe(false);
    expect(await readFile(storeFile, "utf8")).toBe(postDreamRaw);

    // Release the external writer so it publishes concurrentRecId, then let rollback finish.
    releaseLock.resolve();
    await externalWriter;
    const result = await rollbackPromise;

    expect(result.restored).toBe(true);
    expect(result.byteExact).toBe(false);

    const reopened = new FileMemoryStore(storeFile, { encryption: false });
    const records = await reopened.list(undefined, { allTenants: true });
    const ids = new Set(records.map((r) => r.id));

    // Concurrent writer's record survived untouched!
    expect(ids.has(concurrentRecId)).toBe(true);
    // Original records + dream-purged record were restored!
    expect(ids.has(keptId)).toBe(true);
    expect(ids.has(expiredId)).toBe(true);
    // Dream-added records were removed!
    for (const addedId of receipt.undo?.addedRecordIds ?? []) {
      expect(ids.has(addedId)).toBe(false);
    }

    // No stray lock or temp files left in directory.
    const entries = await readdir(dir);
    expect(entries.filter((name) => name.includes(".tmp") || name.endsWith(".lock"))).toEqual([]);
  });

  it("serializes concurrent FileMemoryStore.put() writers racing with whole-store rollback without losing updates", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    const secondHandle = new FileMemoryStore(storeFile);
    const baseMs = Date.now();
    const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();
    const rollbackIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000 + 60_000).toISOString();

    const { keptId, expiredId } = await seedDreamableStore(store, baseMs);
    const engine = new DreamingEngine({ store, storeFilePath: storeFile });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });

    const [rbResult, ...concurrentWrites] = await Promise.all([
      engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso }),
      ...Array.from({ length: 6 }, (_, i) =>
        secondHandle.put({
          scope: "workspace",
          workspaceId: "ws-lock-rb",
          content: `CONCURRENT_HANDLE_WRITE_${i}`,
          tags: ["concurrent-race"],
          importance: 0.7,
        }),
      ),
    ]);

    expect(rbResult.restored).toBe(true);

    const reopened = new FileMemoryStore(storeFile);
    const records = await reopened.list(undefined, { allTenants: true });
    const ids = new Set(records.map((r) => r.id));

    expect(ids.has(keptId)).toBe(true);
    expect(ids.has(expiredId)).toBe(true);
    for (const written of concurrentWrites) {
      expect(ids.has(written.id), `lost concurrent write ${written.id}`).toBe(true);
    }
    for (const addedId of receipt.undo?.addedRecordIds ?? []) {
      expect(ids.has(addedId)).toBe(false);
    }

    const entries = await readdir(dir);
    expect(entries.filter((name) => name.includes(".tmp") || name.endsWith(".lock"))).toEqual([]);
  });

  it("detects a concurrent post-dream erase of a dream-purged record inside the store lock and never resurrects it", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile, { encryption: false });
    const baseMs = Date.now();
    const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();
    const rollbackIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000 + 60_000).toISOString();

    const { keptId, expiredId } = await seedDreamableStore(store, baseMs);
    const engine = new DreamingEngine({ store, storeFilePath: storeFile });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.metrics.expiredPurged).toBe(1);

    const lockHeld = deferred<void>();
    const releaseLock = deferred<void>();

    // Hold the store lock and increment expiredId's erasure count (simulating a user erase arriving
    // after rollback passed its pre-lock check while live records stayed identical).
    const concurrentEraser = writeFileExclusively(storeFile, async () => {
      lockHeld.resolve();
      await releaseLock.promise;
      const doc = JSON.parse(await readFile(storeFile, "utf8")) as {
        erased?: Array<{ id: string; at: string; count?: number; dream?: boolean }>;
      };
      for (const entry of doc.erased ?? []) {
        if (entry.id === expiredId) {
          entry.count = (entry.count ?? 1) + 1;
          delete entry.dream;
        }
      }
      return `${JSON.stringify(doc, null, 2)}\n`;
    });

    await lockHeld.promise;
    const rollbackPromise = engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseLock.resolve();
    await concurrentEraser;

    const result = await rollbackPromise;
    expect(result.restored).toBe(true);
    expect(result.byteExact).toBe(false);

    const reopened = new FileMemoryStore(storeFile, { encryption: false });
    const ids = new Set((await reopened.list(undefined, { allTenants: true })).map((r) => r.id));
    expect(ids.has(keptId)).toBe(true);
    expect(ids.has(expiredId)).toBe(false);
    expect(await reopened.erasedIds()).toContain(expiredId);
  });

  it("cleans up staged artifacts, preserves the live store uncorrupted, and releases all locks when rollback fails on corrupt prior bytes", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    const receiptStore = new InMemoryDreamReceiptStore();
    const baseMs = Date.now();
    const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();

    await seedDreamableStore(store, baseMs);
    const engine = new DreamingEngine({ store, receiptStore, storeFilePath: storeFile });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });

    const postDreamBytes = await readFile(storeFile);
    const postDreamRecords = await store.list(undefined, { allTenants: true });

    // Tamper with the stored priorFileBytesBase64 so rollback validation fails inside the lock.
    const stored = await receiptStore.get(receipt.dreamId);
    expect(stored?.undo?.priorFileBytesBase64).toBeDefined();
    const tampered: DreamReceipt = {
      ...stored!,
      undo: {
        ...stored!.undo!,
        priorFileBytesBase64: Buffer.from("{{{corrupted-not-valid-json", "utf8").toString("base64"),
      },
    };
    await receiptStore.save(tampered);

    await expect(engine.rollbackDreamCycle(receipt.dreamId)).rejects.toThrow();

    // Live store on disk must be byte-for-byte intact and readable.
    const afterFailureBytes = await readFile(storeFile);
    expect(Buffer.compare(afterFailureBytes, postDreamBytes)).toBe(0);
    const reopened = new FileMemoryStore(storeFile);
    expect(computeRecordsStateSha256(await reopened.list(undefined, { allTenants: true }))).toBe(
      computeRecordsStateSha256(postDreamRecords),
    );

    // Receipt must remain un-consumed, locks released, and zero temp/lock artifacts left behind.
    expect((await receiptStore.get(receipt.dreamId))?.status).toBe("applied");
    expect(engine.activeDreamId()).toBeUndefined();
    const entries = await readdir(dir);
    expect(entries.filter((name) => name.includes(".tmp") || name.endsWith(".lock"))).toEqual([]);

    // Store remains completely writable (locks were released cleanly in finally).
    const afterWrite = await store.put({
      scope: "workspace",
      workspaceId: "ws-lock-rb",
      content: "Post-failure write succeeds cleanly",
      tags: ["after-failure"],
      importance: 0.6,
    });
    expect((await new FileMemoryStore(storeFile).get(afterWrite.id))?.content).toBe(
      "Post-failure write succeeds cleanly",
    );
  });

  it("refuses a planted symlink at the store target during whole-store rollback without modifying the link target or wedging locks", async () => {
    const dir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const outsideFile = path.join(outsideDir, "outside.json");
    await writeFile(outsideFile, '{"outside":"sentinel"}\n', "utf8");

    const store = new FileMemoryStore(storeFile, { encryption: false });
    const baseMs = Date.now();
    const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();

    await seedDreamableStore(store, baseMs);
    const engine = new DreamingEngine({ store, storeFilePath: storeFile });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });

    // Replace the live store file with a symlink pointing outside the store root.
    await unlink(storeFile);
    await symlink(outsideFile, storeFile);

    await expect(engine.rollbackDreamCycle(receipt.dreamId)).rejects.toBeInstanceOf(
      StoreFileRefusedError,
    );

    // Outside file untouched, locks released, no temp files left behind.
    expect(await readFile(outsideFile, "utf8")).toBe('{"outside":"sentinel"}\n');
    expect(engine.activeDreamId()).toBeUndefined();
    const entries = await readdir(dir);
    expect(entries.filter((name) => name.includes(".tmp") || name.endsWith(".lock"))).toEqual([]);
  });

  it("happy-path whole-store rollback atomically restores exact pre-dream state both with byte-exact snapshot and with bundle-only snapshot", async () => {
    const baseMs = Date.now();
    const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();
    const rollbackIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000 + 60_000).toISOString();

    // 1. Byte-exact encrypted FileMemoryStore rollback
    const dirExact = await makeTempDir();
    const fileExact = path.join(dirExact, "memory.json");
    const storeExact = new FileMemoryStore(fileExact);
    await seedDreamableStore(storeExact, baseMs);
    const beforeBytes = await readFile(fileExact);
    const beforeSha = createHash("sha256").update(beforeBytes).digest("hex");
    const beforeStateSha = computeRecordsStateSha256(
      await storeExact.list(undefined, { allTenants: true }),
    );

    const engineExact = new DreamingEngine({ store: storeExact, storeFilePath: fileExact });
    const receiptExact = await engineExact.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    const rbExact = await engineExact.rollbackDreamCycle(receiptExact.dreamId, {
      now: () => rollbackIso,
    });

    expect(rbExact.restored).toBe(true);
    expect(rbExact.byteExact).toBe(true);
    expect(rbExact.actualStateSha256).toBe(beforeStateSha);
    expect(rbExact.actualFileSha256).toBe(beforeSha);
    expect(Buffer.compare(await readFile(fileExact), beforeBytes)).toBe(0);
    expect(computeRecordsStateSha256(await storeExact.list(undefined, { allTenants: true }))).toBe(
      beforeStateSha,
    );
    expect(
      computeRecordsStateSha256(
        await new FileMemoryStore(fileExact).list(undefined, { allTenants: true }),
      ),
    ).toBe(beforeStateSha);
    expect(
      (await readdir(dirExact)).filter((name) => name.includes(".tmp") || name.endsWith(".lock")),
    ).toEqual([]);

    // 2. Bundle-only locked whole-store rollback (priorFileBytesBase64 omitted)
    const dirBundle = await makeTempDir();
    const fileBundle = path.join(dirBundle, "memory.json");
    const storeBundle = new FileMemoryStore(fileBundle);
    const receiptsBundle = new InMemoryDreamReceiptStore();
    await seedDreamableStore(storeBundle, baseMs);
    const beforeBundleStateSha = computeRecordsStateSha256(
      await storeBundle.list(undefined, { allTenants: true }),
    );

    const engineBundle = new DreamingEngine({
      store: storeBundle,
      receiptStore: receiptsBundle,
      storeFilePath: fileBundle,
    });
    const receiptBundle = await engineBundle.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });
    const storedBundleReceipt = await receiptsBundle.get(receiptBundle.dreamId);
    const { priorFileBytesBase64: _removed, ...undoWithoutRawBytes } = storedBundleReceipt!.undo!;
    await receiptsBundle.save({
      ...storedBundleReceipt!,
      undo: undoWithoutRawBytes,
    });

    const rbBundle = await engineBundle.rollbackDreamCycle(receiptBundle.dreamId, {
      now: () => rollbackIso,
    });
    expect(rbBundle.restored).toBe(true);
    expect(rbBundle.byteExact).toBe(true);
    expect(rbBundle.actualStateSha256).toBe(beforeBundleStateSha);
    expect(computeRecordsStateSha256(await storeBundle.list(undefined, { allTenants: true }))).toBe(
      beforeBundleStateSha,
    );
    expect(
      computeRecordsStateSha256(
        await new FileMemoryStore(fileBundle).list(undefined, { allTenants: true }),
      ),
    ).toBe(beforeBundleStateSha);
    expect(
      (await readdir(dirBundle)).filter((name) => name.includes(".tmp") || name.endsWith(".lock")),
    ).toEqual([]);
  });

  it("fences InMemoryMemoryStore whole-store rollback with expectedStateFingerprint and falls back to selective undo on concurrent write", async () => {
    const store = new InMemoryMemoryStore();
    const baseMs = Date.now();
    const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();
    const rollbackIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000 + 60_000).toISOString();

    const { keptId, expiredId } = await seedDreamableStore(store, baseMs);
    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle({
      now: () => dreamIso,
      decayConfig: { maxUnusedDays: 14 },
    });

    // Inject a concurrent write right after rollback takes its pre-restore snapshot so restoreSnapshot
    // must fail its expectedStateFingerprint CAS check and trigger selective fallback.
    const origExport = store.exportSnapshot.bind(store);
    let injectedId: string | undefined;
    store.exportSnapshot = async (options) => {
      const snap = await origExport(options);
      if (injectedId === undefined) {
        const added = await store.put({
          scope: "workspace",
          workspaceId: "ws-lock-rb",
          content: "IN_MEMORY_CONCURRENT_RACE_WRITE",
          tags: ["race"],
          importance: 0.9,
        });
        injectedId = added.id;
      }
      return snap;
    };

    const rb = await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
    expect(rb.restored).toBe(true);
    expect(rb.byteExact).toBe(false);
    expect(injectedId).toBeDefined();

    const ids = new Set((await store.list(undefined, { allTenants: true })).map((r) => r.id));
    expect(ids.has(injectedId!)).toBe(true);
    expect(ids.has(keptId)).toBe(true);
    expect(ids.has(expiredId)).toBe(true);
    for (const addedId of receipt.undo?.addedRecordIds ?? []) {
      expect(ids.has(addedId)).toBe(false);
    }
  });
});
