/**
 * Erasing a record must scrub the read access log, or fail loudly. A sidecar that cannot be rewritten makes `delete()`
 * reject with `MemoryReadLogEraseError`; the erased id is never served meanwhile; the next call scrubs the file.
 * Faults are injected on the sidecar's paths only, through a partial mock of `node:fs/promises`.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const faults = vi.hoisted(() => ({ rewrite: false, read: false, append: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const side = (file: unknown): boolean => typeof file === "string" && file.includes(".reads.jsonl");
  return {
    ...real,
    writeFile: (async (file: never, ...rest: never[]) => {
      if (faults.rewrite && side(file)) throw Object.assign(new Error("EIO write"), { code: "EIO" });
      return (real.writeFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
    }) as typeof real.writeFile,
    rename: (async (from: never, to: never) => {
      if (faults.rewrite && side(to)) throw Object.assign(new Error("EIO rename"), { code: "EIO" });
      return real.rename(from, to);
    }) as typeof real.rename,
    appendFile: (async (file: never, ...rest: never[]) => {
      if (faults.append && side(file)) throw Object.assign(new Error("EIO append"), { code: "EIO" });
      return (real.appendFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
    }) as typeof real.appendFile,
    readFile: (async (file: never, ...rest: never[]) => {
      if (faults.read && side(file)) throw Object.assign(new Error("EACCES read"), { code: "EACCES" });
      return (real.readFile as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof real.readFile,
    open: (async (file: never, flags?: never, ...rest: never[]) => { // the read log is read through a no-follow descriptor (R6 R5-2)
      const writes = typeof flags === "number" && (flags & (real.constants.O_WRONLY | real.constants.O_RDWR)) !== 0;
      if (faults.read && side(file) && !writes) throw Object.assign(new Error("EACCES read"), { code: "EACCES" });
      return (real.open as (...a: unknown[]) => Promise<unknown>)(file, flags, ...rest);
    }) as typeof real.open
  };
});

import { verifiablyDeleteMemory } from "../memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, MemoryReadLogEraseError, type MemoryConnector } from "./memory.js";

type Store = MemoryConnector & { readAccessLog(options?: Record<string, unknown>): Promise<Array<Record<string, unknown>>> };
const dirs: string[] = [];
afterEach(async () => {
  faults.rewrite = faults.read = faults.append = false;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const base = { scope: "workspace", kind: "semantic", workspaceId: "w1", tags: [], importance: 0.5 } as const;

async function openFile(): Promise<{ store: Store; sidecar: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-readlog-erase-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { store: new FileMemoryStore(file, { embedder: null, selector: null, encryption: false /* (fi-security ruling 12-01): "on an encrypted store the read log is OFF by default"; this cell tests the read-log sidecar, so the store is clear */ }) as unknown as Store, sidecar: `${file}.reads.jsonl` };
}

async function seeded(): Promise<{ store: Store; sidecar: string; keep: string; gone: string }> {
  const { store, sidecar } = await openFile();
  const keep = await store.put({ ...base, content: "keep me" });
  const gone = await store.put({ ...base, content: "erase me" });
  await store.get(gone.id);
  await store.search({ text: "erase me", scopes: ["workspace"], workspaceId: "w1", limit: 5 });
  await store.get(keep.id);
  return { store, sidecar, keep: keep.id, gone: gone.id };
}

describe("read log erase: file store", () => {
  it("(a) a sidecar whose rewrite fails makes delete() reject with MemoryReadLogEraseError, the record stays deleted", async () => {
    const { store, sidecar, gone } = await seeded();
    faults.rewrite = true;
    const failure = await store.delete(gone).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(MemoryReadLogEraseError);
    const error = failure as MemoryReadLogEraseError;
    expect(error.code).toBe("MEMORY_READ_LOG_ERASE_FAILED");
    expect(error.sidecarPath).toBe(sidecar);
    expect(error.idCount).toBe(1);
    expect(error.message).not.toContain(gone);
    faults.rewrite = false;
    expect((await store.list()).some((record) => record.id === gone)).toBe(false);
  });

  it("(a2) verifiablyDeleteMemory rejects instead of returning a clean receipt", async () => {
    const { store, gone } = await seeded();
    faults.rewrite = true;
    await expect(verifiablyDeleteMemory(store, gone, { verifyAttempts: 1 })).rejects.toBeInstanceOf(MemoryReadLogEraseError);
  });

  it("(b) after a failed erase, readAccessLog never returns the erased id", async () => {
    const { store, sidecar, keep, gone } = await seeded();
    faults.rewrite = true;
    await store.delete(gone).catch(() => undefined);
    const entries = await store.readAccessLog();
    expect(JSON.stringify(entries)).not.toContain(gone);
    expect(JSON.stringify(entries)).toContain(keep);
    expect(await readFile(sidecar, "utf8")).toContain(gone); // still on disk while the fault lasts
  });

  it("(c) after the fault clears, the next call scrubs the sidecar file", async () => {
    const { store, sidecar, gone } = await seeded();
    faults.rewrite = true;
    await store.delete(gone).catch(() => undefined);
    faults.rewrite = false;
    await store.readAccessLog();
    expect(await readFile(sidecar, "utf8")).not.toContain(gone);
  });

  it("(c2) the next append also retries the pending scrub", async () => {
    const { store, sidecar, keep, gone } = await seeded();
    faults.rewrite = true;
    await store.delete(gone).catch(() => undefined);
    faults.rewrite = false;
    await store.get(keep);
    expect(await readFile(sidecar, "utf8")).not.toContain(gone);
  });

  it("(d) a non-ENOENT read error during erase is a failure, not a no-op", async () => {
    const { store, gone } = await seeded();
    faults.read = true;
    await expect(store.delete(gone)).rejects.toBeInstanceOf(MemoryReadLogEraseError);
  });

  it("(d2) an absent sidecar (ENOENT) is nothing to erase, not a failure", async () => {
    const { store, sidecar, gone } = await seeded();
    await rm(sidecar);
    await expect(store.delete(gone)).resolves.toBe(true);
  });

  it("(e) an entry that held an erased id loses its queryHash, in the sidecar", async () => {
    const { store, sidecar, gone } = await seeded();
    await store.delete(gone);
    const entries = (await readFile(sidecar, "utf8")).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.some((entry) => entry["kind"] === "search")).toBe(true);
    for (const entry of entries) expect(entry).not.toHaveProperty("queryHash");
  });

  it("(f) append still never throws under the same faults", async () => {
    const { store, keep } = await seeded();
    faults.rewrite = faults.append = faults.read = true;
    await expect(store.get(keep)).resolves.toBeDefined();
    await expect(store.list()).resolves.toBeDefined();
  });

  it("(g) a healthy erase is unchanged: resolves true, scrubs the id, keeps the other entries", async () => {
    const { store, sidecar, keep, gone } = await seeded();
    await expect(store.delete(gone)).resolves.toBe(true);
    const text = await readFile(sidecar, "utf8");
    expect(text).not.toContain(gone);
    expect(text).toContain(keep);
    expect(JSON.stringify(await store.readAccessLog())).not.toContain(gone);
  });

  it("a record whose id is in no entry still erases cleanly", async () => {
    const { store } = await openFile();
    const lone = await store.put({ ...base, content: "never read" });
    await expect(store.delete(lone.id)).resolves.toBe(true);
  });
});

describe("read log erase: in-memory store", () => {
  it("(e) an entry that held an erased id loses its queryHash in the ring", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null }) as unknown as Store;
    const keep = await store.put({ ...base, content: "keep me" });
    const gone = await store.put({ ...base, content: "erase me" });
    await store.search({ text: "erase me", scopes: ["workspace"], workspaceId: "w1", limit: 5 });
    await store.get(keep.id);
    await store.delete(gone.id);
    const entries = await store.readAccessLog();
    expect(entries.some((entry) => entry["kind"] === "search")).toBe(true);
    expect(JSON.stringify(entries)).not.toContain(gone.id);
    for (const entry of entries) expect(entry).not.toHaveProperty("queryHash");
  });

  it("(g) a healthy erase leaves an entry that held no erased id, queryHash included", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null }) as unknown as Store;
    const keep = await store.put({ ...base, content: "keep me" });
    const gone = await store.put({ ...base, content: "other thing" });
    await store.search({ text: "keep me", scopes: ["workspace"], workspaceId: "w1", limit: 1 });
    await store.delete(gone.id);
    const entries = await store.readAccessLog();
    expect(entries.find((entry) => entry["kind"] === "search")?.["ids"]).toEqual([keep.id]);
    expect(entries.find((entry) => entry["kind"] === "search")).toHaveProperty("queryHash");
  });
});
