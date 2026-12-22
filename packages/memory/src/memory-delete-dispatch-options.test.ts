import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, readlink, realpath, rm, symlink, unlink } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FileMemoryStore, type FileMemoryStoreWriteOptions, type MemoryDeleteOptions } from "./stores/memory.js";

type DeleteOptions = FileMemoryStoreWriteOptions & MemoryDeleteOptions;
const hooks = vi.hoisted(() => ({
  dispatchPath: "",
  publicationPath: "",
  acquired: 0,
  contended: undefined as undefined | (() => void),
  beforeOwnershipCheck: undefined as undefined | (() => void)
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  return {
    ...actual,
    async symlink(...args: Parameters<typeof actual.symlink>) {
      const target = storePathOf(args[1]);
      try {
        await actual.symlink(...args);
        if (target === hooks.dispatchPath) hooks.acquired += 1;
      } catch (error) {
        if (target === hooks.dispatchPath && (error as NodeJS.ErrnoException).code === "EEXIST") hooks.contended?.();
        throw error;
      }
    },
    async readFile(...args: Parameters<typeof actual.readFile>) {
      const target = storePathOf(args[0]);
      const bytes = await actual.readFile(...args);
      if (target === hooks.publicationPath && hooks.beforeOwnershipCheck !== undefined) {
        const notify = hooks.beforeOwnershipCheck;
        hooks.beforeOwnershipCheck = undefined;
        notify();
      }
      return bytes;
    }
  };
});

afterEach(() => {
  hooks.dispatchPath = "";
  hooks.publicationPath = "";
  hooks.acquired = 0;
  hooks.contended = undefined;
  hooks.beforeOwnershipCheck = undefined;
});

function gate() {
  let open: () => void = () => { throw new Error("uninitialized gate"); };
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}
async function localDomain(): Promise<string> {
  let domain = hostname();
  if (process.platform === "linux") domain += `:${await readlink("/proc/self/ns/pid")}:${await readFile("/proc/sys/kernel/random/boot_id", "utf8")}`;
  return createHash("sha256").update(domain).digest("hex").slice(0, 16);
}
async function seed(file: string) {
  const store = new FileMemoryStore(file, { selector: null, embedder: null, lexical: null });
  const target = await store.put({ scope: "user", ownerId: "ada", orgId: "globex", content: "read-once ada", tags: [], importance: 0.5 });
  const survivor = await store.put({ scope: "user", ownerId: "bob", orgId: "globex", content: "read-once bob", tags: [], importance: 0.5 });
  return { store, target, survivor };
}

describe("file delete snapshots options before the dispatch lease", () => {
  it.each(["own", "non-enumerable", "inherited", "proxy"] as const)("keeps first values through real lease contention: %s", async (shape) => {
    const directory = await mkdtemp(join(tmpdir(), "delete-dispatch-options-"));
    const controller = new AbortController();
    const replacement = new AbortController();
    const contended = gate();
    let held: string | undefined;
    let pending: Promise<unknown> | undefined;
    try {
      const file = join(directory, "memory.json");
      const { store, target, survivor } = await seed(file);
      const reads = { allTenants: 0, actor: 0, identity: 0, redactContent: 0, signal: 0, lockTimeoutMs: 0, userId: 0, ownerId: 0 };
      let userId = "administrator";
      let ownerId = "ada";
      const actor = { get userId() { reads.userId += 1; return userId; } };
      const identity = { get ownerId() { reads.ownerId += 1; return ownerId; } };
      // Intentionally returns explicit undefined on a forbidden second actor read (as the inherited
      // read-once regression does); keep that adversarial accessor despite exactOptionalPropertyTypes.
      const given = {
        get allTenants() { return ++reads.allTenants === 1; },
        get actor() { return ++reads.actor === 1 ? actor : undefined; },
        get identity() { return ++reads.identity === 1 ? identity : { ownerId: "bob" }; },
        get redactContent() { return ++reads.redactContent !== 1; },
        get signal() { return ++reads.signal === 1 ? controller.signal : replacement.signal; },
        get lockTimeoutMs() { return ++reads.lockTimeoutMs === 1 ? 2_000 : 0; }
      } as DeleteOptions;
      if (shape === "non-enumerable") {
        for (const key of Object.keys(given)) Object.defineProperty(given, key, { enumerable: false });
      }
      const options: DeleteOptions = shape === "inherited" ? Object.create(given) as DeleteOptions
        : shape === "proxy" ? new Proxy(given, {}) : given;
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      await symlink(`omega-memory-dispatch-v1-${await localDomain()}-${process.pid}-00000000-0000-0000-0000-000000000000`, lock);
      held = lock;
      hooks.dispatchPath = lock;
      hooks.contended = contended.open;
      const deletion = store.delete(target.id, options);
      // Capture before yielding, but assert after cleanup-relevant work so RED also releases its fixture.
      const atEntry = { ...reads };
      const outcome = deletion.then((value) => ({ value }), (error: unknown) => ({ error }));
      pending = outcome;
      const first = await Promise.race([contended.promise.then(() => "contended"), outcome.then(() => "settled")]);
      expect(first).toBe("contended");
      expect(hooks.acquired).toBe(0);
      expect((await store.list()).map((row) => row.id)).toContain(target.id);
      userId = "changed-administrator";
      ownerId = "bob";
      await unlink(lock);
      held = undefined;
      expect(await outcome).toEqual({ value: true });
      expect(hooks.acquired).toBe(1);
      await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
      const fresh = new FileMemoryStore(file, { selector: null, embedder: null });
      expect((await fresh.list()).map((row) => row.id)).toEqual([survivor.id]);
      const entries = (await fresh.listOperations()).filter((entry) => entry.kind === "record.delete" && entry.memoryId === target.id);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ actorUserId: "administrator", before: { content: target.content },
        metadata: { allTenants: true, deletedCount: 1, identity: { ownerId: "ada" } } });
      const once = { allTenants: 1, actor: 1, identity: 1, redactContent: 1, signal: 1, lockTimeoutMs: 1, userId: 1, ownerId: 1 };
      expect(atEntry).toEqual(once);
      expect(reads).toEqual(once);
    } finally {
      controller.abort();
      replacement.abort();
      if (held !== undefined) await unlink(held);
      await pending;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([false, true])("captures redactContent=%s before the first await", async (redactContent) => {
    const directory = await mkdtemp(join(tmpdir(), "delete-dispatch-redaction-"));
    let pending: Promise<unknown> | undefined;
    try {
      const file = join(directory, "memory.json");
      const { store, target, survivor } = await seed(file);
      let current = redactContent;
      let reads = 0;
      const options: DeleteOptions = { identity: { ownerId: "ada", orgId: "globex" }, actor: { userId: "administrator" },
        get redactContent() { reads += 1; return current; } };
      const deletion = store.delete(target.id, options);
      pending = deletion;
      const atEntry = reads;
      current = !redactContent;
      expect(await deletion).toBe(true);
      const fresh = new FileMemoryStore(file, { selector: null, embedder: null });
      expect((await fresh.list()).map((row) => row.id)).toEqual([survivor.id]);
      const entries = (await fresh.listOperations()).filter((entry) => entry.kind === "record.delete" && entry.memoryId === target.id);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.actorUserId).toBe("administrator");
      if (redactContent) {
        expect(entries[0]?.before).toBeUndefined();
        expect(entries[0]?.metadata?.beforeSha256).toMatch(/^[a-f0-9]{64}$/);
      } else {
        expect(entries[0]?.before?.content).toBe(target.content);
        expect(entries[0]?.metadata?.beforeSha256).toBeUndefined();
      }
      expect(atEntry).toBe(1);
      expect(reads).toBe(1);
    } finally {
      await pending?.catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["original", "replacement"] as const)("uses only the captured signal at publication when %s is aborted", async (which) => {
    const directory = await mkdtemp(join(tmpdir(), "delete-dispatch-signal-"));
    let pending: Promise<unknown> | undefined;
    try {
      const file = join(directory, "memory.json");
      const { store, target, survivor } = await seed(file);
      const original = new AbortController();
      const replacement = new AbortController();
      let reads = 0;
      let ownershipChecks = 0;
      const key = await realpath(file);
      hooks.dispatchPath = `${key}.selection-dispatch.lock`;
      hooks.publicationPath = `${key}.lock`;
      hooks.beforeOwnershipCheck = () => {
        ownershipChecks += 1;
        expect(hooks.acquired).toBe(1);
        (which === "original" ? original : replacement).abort();
      };
      const before = await readFile(file, "utf8");
      const deletion = store.delete(target.id, { get signal() { return ++reads === 1 ? original.signal : replacement.signal; } });
      const atEntry = reads;
      const outcome = deletion.then((value) => ({ value }), (error: unknown) => ({ error }));
      pending = outcome;
      const result = await outcome;
      expect(ownershipChecks).toBe(1);
      if (which === "original") {
        expect(result).toMatchObject({ error: { code: "MEMORY_WRITE_ABORTED" } });
        expect(await readFile(file, "utf8")).toBe(before);
      } else {
        expect(result).toEqual({ value: true });
      }
      const fresh = new FileMemoryStore(file, { selector: null, embedder: null });
      expect((await fresh.list()).map((row) => row.id).sort()).toEqual(
        (which === "original" ? [target.id, survivor.id] : [survivor.id]).sort());
      const entries = (await fresh.listOperations()).filter((entry) => entry.kind === "record.delete" && entry.memoryId === target.id);
      expect(entries).toHaveLength(which === "original" ? 0 : 1);
      await expect(lstat(hooks.dispatchPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(atEntry).toBe(1);
      expect(reads).toBe(1);
    } finally {
      await pending;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
