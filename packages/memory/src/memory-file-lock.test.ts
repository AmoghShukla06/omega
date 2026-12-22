/**
 * Durability and hygiene of the memory file lock: the temp file and its directory are synced around the
 * rename, orphaned temp files from dead writers are swept, and a store reached through a symlinked root
 * directory shares one lock with the real path (the link stays a link, and the write lands in the real
 * directory). A store resolves its root once in the constructor. A symlink at the document name is refused,
 * dangling or not: a write rejects with StoreFileRefusedError (MEM_STORE_FILE_REFUSED) and nothing is written
 * to the link target or anywhere outside the store.
 */
import { lstat, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { StoreFileRefusedError } from "./store-file-write.js";

const events: string[] = [];
let directorySyncError: string | undefined;

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  const wrappedOpen = async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const target = storePathOf(args[0]);
    const originalSync = handle.sync.bind(handle);
    handle.sync = async () => {
      events.push(`sync:${path.basename(target)}`);
      if ((await handle.stat()).isDirectory() && directorySyncError !== undefined) {
        throw Object.assign(new Error("injected directory sync failure"), { code: directorySyncError });
      }
      await originalSync();
    };
    return handle;
  };
  const wrappedRename = async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
    events.push(`rename:${path.basename(String(to))}`);
    await actual.rename(from, to);
  };
  return { ...actual, default: { ...actual, open: wrappedOpen, rename: wrappedRename }, open: wrappedOpen, rename: wrappedRename };
});

const { writeFileAtomically, writeFileExclusively, MEMORY_FILE_LOCK_STALE_MS } = await import("./memory-file-lock.js");
const { FileMemoryStore } = await import("./stores/memory.js");

const dirs: string[] = [];
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-memory-lock-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  events.length = 0;
  directorySyncError = undefined;
});
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const fact = (content: string) =>
  ({ scope: "workspace" as const, workspaceId: "acme", content, tags: [], importance: 0.5 });

describe("fsync around the publication rename", () => {
  it.each(["EIO", "ENOSPC", "EACCES", "EBADF"])("propagates directory sync storage failure %s", async (code) => {
    const dir = await scratchDir();
    directorySyncError = code;
    await expect(writeFileAtomically(path.join(dir, "plain.json"), "x")).rejects.toMatchObject({ code });
    await expect(new FileMemoryStore(path.join(dir, "memory.json")).put(fact("one"))).rejects.toMatchObject({ code });
  });

  it("allows a filesystem that explicitly does not support directory fsync", async () => {
    const dir = await scratchDir();
    directorySyncError = "EINVAL";
    await expect(writeFileAtomically(path.join(dir, "plain.json"), "x")).resolves.toBeUndefined();
  });

  it("writeFileExclusively syncs the temp file before the rename and the directory after it", async () => {
    const dir = await scratchDir();
    const file = path.join(dir, "memory.json");
    await writeFileExclusively(file, async () => "{}\n");
    const renameAt = events.indexOf("rename:memory.json");
    expect(renameAt).toBeGreaterThan(-1);
    const tmpSync = events.findIndex((event) => /^sync:memory\.json\..*\.tmp$/.test(event));
    expect(tmpSync).toBeGreaterThan(-1);
    expect(tmpSync).toBeLessThan(renameAt);
    expect(events.slice(renameAt + 1)).toContain(`sync:${path.basename(dir)}`);
    expect(await readFile(file, "utf8")).toBe("{}\n");
  });

  it("writeFileAtomically syncs the same way", async () => {
    const dir = await scratchDir();
    const file = path.join(dir, "plain.json");
    await writeFileAtomically(file, "x");
    const renameAt = events.indexOf("rename:plain.json");
    const tmpSync = events.findIndex((event) => /^sync:plain\.json\..*\.tmp$/.test(event));
    expect(tmpSync).toBeGreaterThan(-1);
    expect(tmpSync).toBeLessThan(renameAt);
    expect(events.slice(renameAt + 1)).toContain(`sync:${path.basename(dir)}`);
  });
});

describe("orphaned temp files", () => {
  it("removes a temp file whose writer process is gone", async () => {
    const dir = await scratchDir();
    const file = path.join(dir, "memory.json");
    // pid 2^22+1 is above every platform's pid_max default, so no live process can own it.
    const leaked = `${file}.4194305.1.deadbeef.tmp`;
    await writeFile(leaked, "half a document", "utf8");
    await new FileMemoryStore(file, { encryption: false }).put(fact("one"));
    expect((await readdir(dir)).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
  });

  it("removes a temp file older than the stale window even if its pid is alive", async () => {
    const dir = await scratchDir();
    const file = path.join(dir, "memory.json");
    const leaked = `${file}.${process.pid}.999.cafebabe.tmp`;
    await writeFile(leaked, "half a document", "utf8");
    const old = new Date(Date.now() - MEMORY_FILE_LOCK_STALE_MS * 3);
    await utimes(leaked, old, old);
    await new FileMemoryStore(file, { encryption: false }).put(fact("one"));
    expect((await readdir(dir)).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps a fresh temp file of a live process and files that only look similar", async () => {
    const dir = await scratchDir();
    const file = path.join(dir, "memory.json");
    const live = `${file}.${process.ppid}.999.cafebabe.tmp`; // a live process other than this one: a temp of this process that no writer holds is swept
    const other = path.join(dir, "other.json.4194305.1.deadbeef.tmp");
    await writeFile(live, "in flight", "utf8");
    await writeFile(other, "not ours", "utf8");
    await new FileMemoryStore(file, { encryption: false }).put(fact("one"));
    const left = (await readdir(dir)).filter((entry) => entry.endsWith(".tmp")).sort();
    expect(left).toEqual([path.basename(live), path.basename(other)].sort());
  });
});

describe("symlinked store paths", () => {
  it("two stores, one through a symlinked root directory, share one lock and lose no write", async () => {
    const dir = await scratchDir();
    const real = path.join(dir, "real.json");
    const linkDir = await scratchDir();
    const rootLink = path.join(linkDir, "root-link");
    await new FileMemoryStore(real, { encryption: false }).put(fact("seed"));
    await symlink(dir, rootLink);

    const viaReal = new FileMemoryStore(real, { encryption: false });
    const viaLink = new FileMemoryStore(path.join(rootLink, "real.json"), { encryption: false });
    // Load both before the race: concurrent FIRST loads of one instance are a separate hazard, and this
    // test isolates the lock's path resolution.
    await viaReal.list();
    await viaLink.list();
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 10; i += 1) {
      writes.push(viaReal.put(fact(`real-${i}`)));
      writes.push(viaLink.put(fact(`link-${i}`)));
    }
    await Promise.all(writes);

    const stored = JSON.parse(await readFile(real, "utf8")) as { records: { content: string }[] };
    expect(stored.records.length).toBe(21);
    // The root link is still a link: the publication went to the real directory.
    expect((await lstat(rootLink)).isSymbolicLink()).toBe(true);
  });

  it("a store opened on a symlink at the document name refuses every write and leaves the target bytes unchanged", async () => {
    const dir = await scratchDir();
    const real = path.join(dir, "real.json");
    const linkDir = await scratchDir();
    const link = path.join(linkDir, "alias.json");
    await new FileMemoryStore(real, { encryption: false }).put(fact("seed"));
    await symlink(real, link);
    const held = await readFile(real, "utf8");

    const viaLink = new FileMemoryStore(link, { encryption: false });
    const writes = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => viaLink.put(fact(`link-${i}`))));
    for (const write of writes) {
      expect(write.status).toBe("rejected");
      expect((write as PromiseRejectedResult).reason).toBeInstanceOf(StoreFileRefusedError);
    }
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(real, "utf8")).toBe(held);
    expect(await readdir(linkDir)).toEqual(["alias.json"]);
    expect((await readdir(dir)).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
  });

  it("a write through a dangling symlink at the document name is refused and creates nothing at the target", async () => {
    const dir = await scratchDir();
    const real = path.join(dir, "later.json");
    const link = path.join(dir, "alias.json");
    await symlink(real, link);
    await expect(writeFileExclusively(link, async () => "first\n")).rejects.toBeInstanceOf(StoreFileRefusedError);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    await expect(lstat(real)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(dir)).sort()).toEqual(["alias.json"]);
  });
});
