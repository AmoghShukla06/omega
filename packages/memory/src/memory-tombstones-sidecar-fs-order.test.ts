/**
 * The migration's file-system calls happen in the order that makes it crash-safe (condition C4 of the sidecar migration): the merged
 * sidecar is written to a random exclusive temp (mode 0600 at open), synced, renamed into place, its directory is synced, and only then are the
 * crash temps and the legacy sidecar removed. A change that drops the fsync, or moves a removal before the publish, fails this test.
 *
 * The store is opened through the real document path (memory.json): a store resolves its root once, in the constructor, and a symlink at the document name is refused
 * (StoreFileRefusedError, MEM_STORE_FILE_REFUSED). The legacy sidecar sits under the name an earlier release gave it from a symlink spelling (link.json), a leftover
 * beside the document that the migration finds, publishes under the real name and removes.
 *
 * The calls are recorded by wrapping `node:fs`; the work is a real migration on real files. Synthetic records (Ana, Bo, Cy).
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { storePathOf } from "./held-directory.test-support.js";
import { FileMemoryStore } from "./stores/memory.js";

const recorded: string[] = [];
const state = { on: false, dir: "" };
const fds = new Map<number, string>();
const shown = (file: unknown): string => {
  const name = path.relative(state.dir, storePathOf(file)) || ".";
  return name.replace(/\.[0-9a-f]{16}$/, ".<temp>");
};
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const note = (line: string): void => { if (state.on) recorded.push(line); };
  return {
    ...actual,
    writeFileSync: ((file: string, ...rest: unknown[]) => { note(`write ${shown(file)}`); return (actual.writeFileSync as (...args: unknown[]) => unknown)(file, ...rest); }) as typeof actual.writeFileSync,
    chmodSync: ((file: string, ...rest: unknown[]) => { note(`chmod ${shown(file)}`); return (actual.chmodSync as (...args: unknown[]) => unknown)(file, ...rest); }) as typeof actual.chmodSync,
    renameSync: ((from: string, to: string) => { note(`rename ${shown(from)} -> ${shown(to)}`); return actual.renameSync(from, to); }) as typeof actual.renameSync,
    unlinkSync: ((file: string) => { note(`unlink ${shown(file)}`); return actual.unlinkSync(file); }) as typeof actual.unlinkSync,
    openSync: ((file: string, ...rest: unknown[]) => {
      const fd = (actual.openSync as (...args: unknown[]) => number)(file, ...rest);
      fds.set(fd, shown(file));
      return fd;
    }) as typeof actual.openSync,
    fsyncSync: ((fd: number) => { note(`fsync ${fds.get(fd) ?? "?"}`); return actual.fsyncSync(fd); }) as typeof actual.fsyncSync
  };
});

const NO_LEGS = { embedder: null } as const;
const base = { scope: "workspace" as const, workspaceId: "w", kind: "working" as const, tags: [], importance: 0.5 };
const dirs: string[] = [];
afterEach(async () => {
  state.on = false;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("F8: the migration's file-system calls run in the crash-safe order", () => {
  for (const sealed of [true, false] as const) {
    it(`F8: ${sealed ? "sealed" : "clear-text"}: write, fsync of the file, rename, fsync of the directory, then the crash temp and the legacy sidecar go`, async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-sidecar-fs-order-"));
      dirs.push(dir);
      const key = sealed ? randomBytes(32) : false;
      const options = { ...NO_LEGS, ...(key === false ? { encryption: false as const } : { encryption: { key } }) };
      const alias = path.join(dir, "link.json"), real = path.join(dir, "memory.json");
      const old = new FileMemoryStore(alias, options); // an earlier release's store under the name link.json, before that file is renamed to memory.json
      await old.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
      const bo = await old.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
      expect(await old.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
      await rename(alias, real);
      await symlink("memory.json", alias);
      await writeFile(`${alias}.tombstones.json.0123456789abcdef`, "{}\n"); // a crash temp beside the legacy name
      state.dir = await (await import("node:fs/promises")).realpath(dir);
      state.on = true;
      const store = new FileMemoryStore(real, options);
      expect((await store.listTombstones()).map((entry) => entry.id)).toEqual([bo.id]);
      state.on = false;
      const interesting = recorded.filter((line) => /tombstones\.json|^fsync \.$/.test(line));
      recorded.length = 0;
      // The sidecar the migration publishes, and what follows it. Anything the store writes to its document in the same locked call comes after.
      const start = interesting.findIndex((line) => line === "fsync memory.json.tombstones.json.<temp>");
      expect(start, interesting.join("\n")).toBeGreaterThanOrEqual(0);
      expect(interesting.slice(start, start + 7)).toEqual([
        "fsync memory.json.tombstones.json.<temp>",
        "rename memory.json.tombstones.json.<temp> -> memory.json.tombstones.json",
        "fsync .",
        "fsync memory.json.tombstones.json", // the migration's own sync of the published file and its directory, kept after the writer's
        "fsync .",
        "unlink link.json.tombstones.json.<temp>",
        "unlink link.json.tombstones.json"
      ]);
      expect(await readdir(dir)).not.toContain("link.json.tombstones.json");
    });
  }
});
