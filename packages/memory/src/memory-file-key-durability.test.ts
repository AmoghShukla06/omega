/**
 * The keyfile of a sealed file store is durable before the store it seals is published, and is not created
 * over an existing sealed store.
 */
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ log: [] as string[], failKeyWrites: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  const isKeyPath = (p: unknown): boolean => String(p).includes(".key");
  const enospc = (): Error => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  const wrapHandle = (handle: Awaited<ReturnType<typeof actual.open>>, target: string) => new Proxy(handle, {
    get(inner, property) {
      const value = Reflect.get(inner, property, inner) as unknown;
      if (property === "sync") return async () => { io.log.push(`sync ${target}`); return inner.sync(); };
      if (property === "writeFile") {
        return async (...args: Parameters<typeof inner.writeFile>) => {
          if (io.failKeyWrites && isKeyPath(target)) throw enospc();
          return inner.writeFile(...args);
        };
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(inner) : value;
    }
  });
  return {
    ...actual,
    open: async (target: Parameters<typeof actual.open>[0], ...rest: unknown[]) =>
      wrapHandle(await (actual.open as (...a: unknown[]) => ReturnType<typeof actual.open>)(target, ...rest), storePathOf(target)),
    rename: async (from: string, to: string) => { io.log.push(`rename ${storePathOf(to)}`); return actual.rename(from, to); },
    link: async (from: string, to: string) => { io.log.push(`link ${storePathOf(to)}`); return actual.link(from, to); },
    writeFile: async (target: Parameters<typeof actual.writeFile>[0], ...rest: unknown[]) => {
      io.log.push(`writeFile ${storePathOf(target)}`);
      if (io.failKeyWrites && isKeyPath(target)) {
        await (actual.writeFile as (...a: unknown[]) => Promise<void>)(target, "", rest[1]);
        throw enospc();
      }
      return (actual.writeFile as (...a: unknown[]) => Promise<void>)(target, ...rest);
    }
  };
});

const { FileMemoryStore } = await import("./stores/memory.js");
const { MemoryFileCipher } = await import("./stores/memory-file-encryption.js");

const dirs: string[] = [];
beforeEach(() => { io.log.length = 0; io.failKeyWrites = false; });
afterEach(async () => {
  io.failKeyWrites = false;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await realpathTmp();
  dirs.push(dir);
  return dir;
}
async function realpathTmp(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "omega-file-key-dur-"));
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };

/** Index of the rename that publishes the store file, or -1. */
function storeRename(file: string): number {
  return io.log.indexOf(`rename ${file}`);
}

describe("the keyfile is durable before the store it seals is published", () => {
  it("syncs the keyfile's bytes and its directory before the first sealed save is renamed into place", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file).put({ ...base, content: "first" });
    const published = storeRename(file);
    expect(published).toBeGreaterThan(-1);
    const before = io.log.slice(0, published);
    expect(before.some((entry) => entry.startsWith("sync ") && entry.includes(".key"))).toBe(true);
    expect(before).toContain(`sync ${dir}`);
  });

  it("migratePlaintext replaces the clear-text file only after the keyfile's bytes and directory are synced", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file, { encryption: false }).put({ ...base, content: "old" });
    io.log.length = 0;
    await new FileMemoryStore(file, { migratePlaintext: true }).put({ ...base, content: "newer" });
    const published = storeRename(file);
    expect(published).toBeGreaterThan(-1);
    const before = io.log.slice(0, published);
    expect(before.some((entry) => entry.startsWith("sync ") && entry.includes(".key"))).toBe(true);
    expect(before).toContain(`sync ${dir}`);
  });

  it("syncs the directory of a keyFile kept in another directory", async () => {
    const dir = await tmp();
    const keyDir = await tmp();
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file, { encryption: { keyFile: path.join(keyDir, "store.key") } }).put({ ...base, content: "x" });
    expect(io.log.slice(0, storeRename(file))).toContain(`sync ${keyDir}`);
  });

  it("refuses to create a key over a sealed store whose keyfile is gone, and leaves the file unchanged", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file).put({ ...base, content: "first" });
    const sealed = await readFile(file, "utf8");
    await rm(`${file}.key`);
    await expect(new MemoryFileCipher(file).seal("{}")).rejects.toMatchObject({ name: "MemoryFileKeyError", code: "key_missing" });
    await expect(stat(`${file}.key`)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(file, "utf8")).toBe(sealed);
  });
});

describe("the keyfile is created whole", () => {
  it("a failed keyfile write leaves no empty keyfile behind, and the next save succeeds", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    io.failKeyWrites = true;
    await expect(new FileMemoryStore(file).put({ ...base, content: "first" })).rejects.toThrow(/ENOSPC/);
    io.failKeyWrites = false;
    const leftovers = (await readdir(dir)).filter((name) => name.includes(".key"));
    expect(leftovers).toEqual([]);
    const store = new FileMemoryStore(file);
    const saved = await store.put({ ...base, content: "second" });
    expect((await new FileMemoryStore(file).get(saved.id))?.content).toBe("second");
  });

  it("a keyfile is never written in place: it appears by link or rename of a finished temp file", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file).put({ ...base, content: "x" });
    expect(io.log).not.toContain(`writeFile ${file}.key`);
    expect(io.log.some((entry) => entry === `link ${file}.key` || entry === `rename ${file}.key`)).toBe(true);
    expect((await readFile(`${file}.key`, "utf8")).trim()).toHaveLength(44);
  });
});
