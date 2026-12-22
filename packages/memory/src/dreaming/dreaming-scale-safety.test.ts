import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileMemoryStore, InMemoryMemoryStore } from "../stores/memory.js";
import { MEMORY_RETENTION_CLASS_METADATA_KEY, recordOperationalLesson } from "../index.js";
import { computeRecordsStateSha256, DreamingEngine, FileDreamReceiptStore } from "./engine.js";
import type { DreamReceipt, DreamReceiptStore } from "./types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-dream-safety-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe("cross-session dreaming scope resolution (multi-session chat projects)", () => {
  it("completes dry-run and real dream identically for 2+ session-scoped chat sessions and writes durable cross-session lessons", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "session",
      sessionId: "chat-session-1",
      workspaceId: "proj-1",
      agentId: "chat-agent",
      content: "Team note: the deploy window is Tuesday morning at 09:00 UTC.",
      tags: ["conversation"],
      importance: 0.6,
    });
    await store.put({
      scope: "session",
      sessionId: "chat-session-2",
      workspaceId: "proj-1",
      agentId: "chat-agent",
      content: "Team note 2: the deploy window is Wednesday morning at 09:00 UTC.",
      tags: ["conversation"],
      importance: 0.6,
    });
    await store.put({
      scope: "session",
      sessionId: "chat-session-1",
      workspaceId: "proj-1",
      agentId: "chat-agent",
      kind: "episodic",
      content: "Always run database migration dry-run before applying schema changes.",
      tags: ["db-ops"],
      importance: 0.7,
    });
    await store.put({
      scope: "session",
      sessionId: "chat-session-2",
      workspaceId: "proj-1",
      agentId: "chat-agent",
      kind: "episodic",
      content: "Verify database migration rollback script before applying schema changes.",
      tags: ["db-ops"],
      importance: 0.75,
    });

    const engine = new DreamingEngine({ store });
    const preview = await engine.runDreamCycle({ dryRun: true });
    const applied = await engine.runDreamCycle({ dryRun: false });

    expect(applied.status).toBe("applied");
    expect(applied.lessons.length).toBeGreaterThanOrEqual(1);
    expect(applied.lessons.length).toBe(preview.lessons.length);

    const all = await store.list();
    const dreamLessons = all.filter((r) => r.tags.includes("dream-lesson"));
    expect(dreamLessons.length).toBe(applied.lessons.length);
    for (const lesson of dreamLessons) {
      expect(lesson.scope).toBe("workspace");
      expect(lesson.sessionId).toBeUndefined();
      expect(lesson.workspaceId).toBe("proj-1");
    }
  });

  it("lifts owner-bound session records to user scope and never merges across distinct owners", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "session",
      sessionId: "s-a1",
      ownerId: "alice",
      workspaceId: "shared-ws",
      agentId: "agent-1",
      content: "Alice note: prefer compact JSON responses in CLI output.",
      tags: ["conversation"],
      importance: 0.7,
    });
    await store.put({
      scope: "session",
      sessionId: "s-a2",
      ownerId: "alice",
      workspaceId: "shared-ws",
      agentId: "agent-1",
      content: "Alice note 2: always format CLI output as compact JSON.",
      tags: ["conversation"],
      importance: 0.75,
    });

    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle();
    expect(receipt.status).toBe("applied");
    const lessons = (await store.list()).filter((r) => r.tags.includes("dream-lesson"));
    expect(lessons.length).toBeGreaterThanOrEqual(1);
    for (const lesson of lessons) {
      expect(lesson.scope).toBe("user");
      expect(lesson.ownerId).toBe("alice");
      expect(lesson.sessionId).toBeUndefined();
    }
  });
});

describe("selective, lock-safe dream rollback (preserves post-dream writes and erasures)", () => {
  it("preserves 500 records written after the dream, undoes dream changes, restores dream purges, and keeps post-dream erasures erased", async () => {
    const baseMs = Date.now();
    const dreamIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000).toISOString();
    const rollbackIso = new Date(baseMs + 60 * 24 * 60 * 60 * 1000 + 60_000).toISOString();
    const store = new InMemoryMemoryStore();

    await store.put({
      scope: "workspace",
      workspaceId: "ws-rb-scale",
      kind: "episodic",
      content: "Deploy migration safely with dry run first",
      tags: ["db", "migration"],
      importance: 0.6,
      sessionId: "s1",
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws-rb-scale",
      kind: "episodic",
      content: "Check migration rollback plan before applying",
      tags: ["db", "migration"],
      importance: 0.7,
      sessionId: "s2",
    });
    const toEraseLater = await store.put({
      scope: "workspace",
      workspaceId: "ws-rb-scale",
      kind: "semantic",
      content: "CONFIDENTIAL-ERASE-CANARY-991188",
      tags: ["secret-note"],
      importance: 0.8,
    });
    const dreamPurged = await recordOperationalLesson(
      store,
      {
        agentId: "agent-rb",
        workspaceId: "ws-rb-scale",
        content: "AVOID: expired operational lesson purged by dream",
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
    expect(receipt.lessons.length + receipt.abstractions.length).toBeGreaterThanOrEqual(1);

    // 1. Write 500 new records AFTER the dream.
    const postDreamIds: string[] = [];
    for (let i = 0; i < 500; i += 1) {
      const rec = await store.put({
        scope: "workspace",
        workspaceId: "ws-rb-scale",
        content: `Post-dream concurrent write #${i}`,
        tags: ["post-dream"],
        importance: 0.5,
      });
      postDreamIds.push(rec.id);
    }

    // 2. Erase a record with redactContent: true AFTER the dream.
    const erased = await store.delete(toEraseLater.id, { redactContent: true });
    expect(erased).toBe(true);

    // 3. Roll back the dream.
    const rb = await engine.rollbackDreamCycle(receipt.dreamId, { now: () => rollbackIso });
    expect(rb.restored).toBe(true);
    expect(rb.byteExact).toBe(false); // Later writes & erasure exist, so byteExact MUST be false!

    const afterRb = await store.list(undefined, { allTenants: true });
    const afterIds = new Set(afterRb.map((r) => r.id));

    // All 500 post-dream writes survived!
    for (const id of postDreamIds) {
      expect(afterIds.has(id)).toBe(true);
    }
    // Dream-added records were undone!
    for (const addedId of receipt.undo?.addedRecordIds ?? []) {
      expect(afterIds.has(addedId)).toBe(false);
    }
    // The record purged BY the dream came back!
    expect(afterIds.has(dreamPurged.record.id)).toBe(true);
    // The record erased AFTER the dream stayed erased (0 rows, 0 search hits)!
    expect(afterIds.has(toEraseLater.id)).toBe(false);
    expect(afterRb.some((r) => r.content.includes("CONFIDENTIAL-ERASE-CANARY-991188"))).toBe(false);
    const hits = await store.search({
      text: "CONFIDENTIAL-ERASE-CANARY-991188",
      scopes: ["workspace"],
      workspaceId: "ws-rb-scale",
    });
    expect(hits).toHaveLength(0);
  });
});

describe("encrypted, erasure-aware, bounded dream receipts", () => {
  it("writes no plaintext canary to any file for an encrypted FileMemoryStore and scrubs erased content from all files", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    const canary = "SUPER-SECRET-DREAM-CANARY-774422";

    const rec = await store.put({
      scope: "workspace",
      workspaceId: "ws-enc",
      kind: "procedural",
      content: `Keep ${canary} out of plaintext receipts`,
      tags: ["ops-canary"],
      importance: 0.2,
      metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" },
    });

    const engine = new DreamingEngine({ store, storeFilePath: storeFile });
    const baseMs = Date.now();
    const dreamIso = new Date(baseMs + 30 * 24 * 60 * 60 * 1000).toISOString();
    await engine.runDreamCycle({ now: () => dreamIso, decayConfig: { maxUnusedDays: 14 } });

    // No file on disk may contain the canary in plaintext!
    for (const file of await walkFiles(dir)) {
      const raw = await readFile(file, "utf8");
      expect(raw.includes(canary), `plaintext canary leaked in ${file}`).toBe(false);
    }

    // Now erase the record with redactContent: true -> even decrypted undo must no longer hold it!
    await store.delete(rec.id, { redactContent: true });
    const history = await engine.history({ includeUndo: true });
    expect(JSON.stringify(history).includes(canary)).toBe(false);
    for (const file of await walkFiles(dir)) {
      const raw = await readFile(file, "utf8");
      expect(raw.includes(canary), `erased canary remained in ${file}`).toBe(false);
    }
  });

  it("seals receipts with the store's own data key from an off-box keyFile: no key file beside the receipts, history readable, erasure scrubbed", async () => {
    const dir = await makeTempDir();
    const keyDir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const keyFile = path.join(keyDir, "memory.key");
    const store = new FileMemoryStore(storeFile, { encryption: { keyFile } });
    const canary = "OFF-BOX-KEY-DREAM-CANARY-5521";
    const rec = await store.put({
      scope: "workspace",
      workspaceId: "ws-offbox",
      kind: "procedural",
      content: `Keep ${canary} sealed`,
      tags: ["ops-canary"],
      importance: 0.2,
      metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" },
    });
    const engine = new DreamingEngine({ store, storeFilePath: storeFile });
    const dreamIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    await engine.runDreamCycle({ now: () => dreamIso, decayConfig: { maxUnusedDays: 14 } });

    // The only key on disk is the off-box one: nothing beside the store or the receipts holds a key.
    const files = await walkFiles(dir);
    expect(files.filter((file) => file.endsWith(".key"))).toEqual([]);
    expect(files.some((file) => file.endsWith(".dreams.json"))).toBe(true);
    expect((await engine.history()).length).toBeGreaterThan(0);
    for (const file of files)
      expect((await readFile(file, "utf8")).includes(canary), `plaintext canary in ${file}`).toBe(
        false,
      );

    // A fresh store over the same file (the process-wide erasure scrubber) still opens the receipts with the store key.
    const reopened = new FileMemoryStore(storeFile, { encryption: { keyFile } });
    await reopened.delete(rec.id, { redactContent: true });
    const history = await new DreamingEngine({ store: reopened, storeFilePath: storeFile }).history(
      { includeUndo: true },
    );
    expect(history.length).toBeGreaterThan(0);
    expect(JSON.stringify(history).includes(canary)).toBe(false);
    expect((await walkFiles(dir)).filter((file) => file.endsWith(".key"))).toEqual([]);
  });

  it("bounds receipt storage across 20 dreams on a 5k-record store and keeps history() under 50ms", async () => {
    const dir = await makeTempDir();
    const receiptFile = path.join(dir, "memory.dreams.json");
    const store = new InMemoryMemoryStore();
    const map = (store as unknown as { records: Map<string, unknown> }).records;
    const now = new Date().toISOString();
    for (let i = 0; i < 5_000; i += 1) {
      const id = `rec_${i}`;
      map.set(id, {
        id,
        scope: "workspace",
        workspaceId: `ws-${i % 500}`,
        content: `Stored operational memory record number ${i} with payload padding for size measurement.`,
        tags: [`tag_${i % 50}`],
        importance: 0.5,
        createdAt: now,
        updatedAt: now,
      });
    }

    const receiptStore = new FileDreamReceiptStore(receiptFile);
    const engine = new DreamingEngine({ store, receiptStore });

    for (let cycle = 0; cycle < 20; cycle += 1) {
      await engine.runDreamCycle({ maxTokens: 500 });
    }

    // At most 2 encrypted undo files retained!
    const undoDir = `${receiptFile}.undo`;
    let undoFiles: string[] = [];
    try {
      undoFiles = (await readdir(undoDir)).filter((f) => f.endsWith(".undo.enc"));
    } catch {
      undoFiles = [];
    }
    expect(undoFiles.length).toBeLessThanOrEqual(2);

    // Header index stays tiny (well under 500 KB, vs 115+ MB before!).
    const indexStat = await stat(receiptFile);
    expect(indexStat.size).toBeLessThan(500 * 1024);

    // history() stays well under 50 ms!
    const t0 = performance.now();
    const listed = await engine.history({ limit: 20 });
    const elapsedMs = performance.now() - t0;
    expect(listed).toHaveLength(20);
    expect(elapsedMs).toBeLessThan(50);
  }, 120_000);

  it("rolls back applied dream changes when saving the receipt fails", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: "ws-fail-save",
      kind: "episodic",
      content: "Run schema migration dry run before production deploy",
      tags: ["db", "migration"],
      importance: 0.7,
      sessionId: "s1",
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws-fail-save",
      kind: "episodic",
      content: "Check schema migration rollback script before production deploy",
      tags: ["db", "migration"],
      importance: 0.75,
      sessionId: "s2",
    });
    const beforeSha = computeRecordsStateSha256(await store.list(undefined, { allTenants: true }));

    const failingStore: DreamReceiptStore = {
      async save(_receipt: DreamReceipt): Promise<void> {
        throw new Error("Simulated ENOSPC while saving dream receipt");
      },
      async get(): Promise<DreamReceipt | undefined> {
        return undefined;
      },
      async list(): Promise<readonly DreamReceipt[]> {
        return [];
      },
    };

    const engine = new DreamingEngine({ store, receiptStore: failingStore });
    await expect(engine.runDreamCycle()).rejects.toThrow(/ENOSPC/);

    const afterSha = computeRecordsStateSha256(await store.list(undefined, { allTenants: true }));
    expect(afterSha).toBe(beforeSha);
  });

  it("upgrades legacy v1.0.x inline-undo receipts on save/prune and scrubs erased records with OMEGA_MEMORY_FILE_KEY", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-dream-legacy-"));
    const receiptFile = path.join(dir, "store.json.dreams.json");
    const envKey = Buffer.alloc(32, 0x42).toString("base64");
    const prevEnvKey = process.env["OMEGA_MEMORY_FILE_KEY"];
    process.env["OMEGA_MEMORY_FILE_KEY"] = envKey;
    try {
      const legacySecret = "TOP_SECRET_LEGACY_USER_TEXT_991";
      const legacyReceipt: DreamReceipt = {
        protocol: "omega-memory-dreaming/v1",
        dreamId: "dream_legacy_v10",
        status: "applied",
        reversible: true,
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:01.000Z",
        durationMs: 1000,
        storeStateBeforeSha256: "aaa",
        storeStateAfterSha256: "bbb",
        scannedCount: 1,
        abstractions: [],
        lessons: [],
        diff: [
          { action: "update", recordId: "rec_erased_legacy", summary: `Updated ${legacySecret}` },
        ],
        undo: {
          priorFileBytesBase64: Buffer.from(legacySecret, "utf8").toString("base64"),
          priorRecords: [
            {
              id: "rec_erased_legacy",
              scope: "user",
              ownerId: "alice",
              content: legacySecret,
              tags: [],
              importance: 0.5,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          addedRecordIds: [],
          updatedRecordIds: ["rec_erased_legacy"],
          tombstonedRecordIds: [],
          purgedRecordIds: [],
        },
      };
      // Seed plaintext legacy v1.0.x receipt file containing inline whole-store undo bytes.
      const { writeFile, readFile, stat } = await import("node:fs/promises");
      await writeFile(
        receiptFile,
        JSON.stringify({ protocol: "omega-memory-dreaming/v1", receipts: [legacyReceipt] }),
        "utf8",
      );

      const receiptStore = new FileDreamReceiptStore(receiptFile);
      const scrubSymbol = Symbol.for("omega.dream.scrubErasedRecord");
      await (receiptStore as unknown as Record<symbol, (id: string) => Promise<void>>)[
        scrubSymbol
      ]!("rec_erased_legacy");

      // Sealed with OMEGA_MEMORY_FILE_KEY: no plaintext secret on disk AND no .undo.key beside receipts.
      const rawAfterScrub = await readFile(receiptFile, "utf8");
      expect(rawAfterScrub).not.toContain(legacySecret);
      expect(rawAfterScrub).not.toContain("priorFileBytesBase64");
      await expect(stat(`${receiptFile}.undo.key`)).rejects.toThrow();

      // Legacy receipt is now stripped of inline undo and marked non-reversible.
      const loaded = await receiptStore.get("dream_legacy_v10");
      expect(loaded).toBeDefined();
      expect(loaded?.undo).toBeUndefined();
      expect(loaded?.reversible).toBe(false);
      expect(loaded?.diff[0]?.summary).toBe("[redacted]");
    } finally {
      if (prevEnvKey === undefined) {
        delete process.env["OMEGA_MEMORY_FILE_KEY"];
      } else {
        process.env["OMEGA_MEMORY_FILE_KEY"] = prevEnvKey;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("seals dream receipts with FileMemoryStore off-box keyFile without creating a sibling .undo.key", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-dream-offbox-"));
    const keyDir = await mkdtemp(path.join(os.tmpdir(), "omega-dream-keydir-"));
    const storePath = path.join(dir, "memory.json");
    const offBoxKeyPath = path.join(keyDir, "offbox.key");
    const prevEnvKey = process.env["OMEGA_MEMORY_FILE_KEY"];
    delete process.env["OMEGA_MEMORY_FILE_KEY"];
    try {
      const store = new FileMemoryStore(storePath, { encryption: { keyFile: offBoxKeyPath } });
      const rec = await store.put({
        scope: "workspace",
        workspaceId: "ws-offbox",
        kind: "episodic",
        content: "OFFBOX_KEY_CANARY_SECRET_7721",
        tags: ["sec"],
        importance: 0.8,
        sessionId: "s1",
      });
      await store.put({
        scope: "workspace",
        workspaceId: "ws-offbox",
        kind: "episodic",
        content: "OFFBOX_KEY_CANARY_SECRET_7721 companion note",
        tags: ["sec"],
        importance: 0.8,
        sessionId: "s2",
      });
      const engine = new DreamingEngine({ store });
      const receipt = await engine.runDreamCycle();
      expect(receipt.status).toBe("applied");

      const { readFile, stat } = await import("node:fs/promises");
      const receiptPath = `${storePath}.dreams.json`;
      const raw = await readFile(receiptPath, "utf8");
      expect(raw).not.toContain("OFFBOX_KEY_CANARY_SECRET_7721");
      // Must use off-box keyFile and NEVER create a sibling .undo.key next to receipts.
      await expect(stat(`${receiptPath}.undo.key`)).rejects.toThrow();
      await expect(stat(offBoxKeyPath)).resolves.toBeDefined();

      // Erasure scrub works seamlessly using the registered off-box key resolver.
      await store.delete(rec.id, { redactContent: true, actor: { userId: "admin" } });
      const loaded = await engine.receiptStore.get(receipt.dreamId);
      expect(loaded).toBeDefined();
    } finally {
      if (prevEnvKey !== undefined) {
        process.env["OMEGA_MEMORY_FILE_KEY"] = prevEnvKey;
      }
      await rm(dir, { recursive: true, force: true });
      await rm(keyDir, { recursive: true, force: true });
    }
  });
});
