/**
 * Lens round 3 (security), P3b: a damaged, truncated or zero-length tombstone sidecar blocked every locked write (put, delete, tombstone,
 * purge, exportSnapshot, redactMemoryOperations) with the value-free error, and after an interrupted erase left erased text with no API remedy.
 *
 * - A clear store quarantines a damaged clear sidecar to a value-free named file (`<sidecar>.damaged-<16 hex>`) in the locked step that finds
 *   it, and goes on with no tombstones.
 * - A sealed store keeps refusing a damaged sidecar and never reads it as plain text; `redactMemoryOperations` and an erase run without it.
 * - The sidecar's publish is durable: temp write, fsync, rename, fsync of the directory.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ documentRename: 0, documentPasses: 0, events: [] as string[], fds: new Map<number, string>() }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  return {
    ...actual,
    // The publish of the sidecar leaves a trace: which file was synced, and which was renamed into place.
    openSync: ((target: string, ...rest: unknown[]) => {
      const fd = (actual.openSync as (...args: unknown[]) => number)(target, ...rest);
      inject.fds.set(fd, storePathOf(target));
      return fd;
    }) as typeof actual.openSync,
    fsyncSync: (fd: number) => {
      inject.events.push(`fsync:${inject.fds.get(fd) ?? "unknown"}`);
      return actual.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      inject.events.push(`rename:${storePathOf(to)}`);
      return actual.renameSync(from, to);
    }
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // The record document's publish fails with EIO `documentRename` times, after `documentPasses` publishes that land.
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (inject.documentRename > 0 && String(to).endsWith("memory.json")) {
        if (inject.documentPasses > 0) { inject.documentPasses -= 1; return actual.rename(from, to); }
        inject.documentRename -= 1;
        throw Object.assign(new Error("injected EIO on the document rename"), { code: "EIO" });
      }
      return actual.rename(from, to);
    }
  };
});

const { FileMemoryStore } = await import("./stores/memory.js");
const { verifiablyDeleteMemory } = await import("./memory-deletion.js");

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.documentRename = 0; inject.documentPasses = 0; inject.events.length = 0; });

const ANA = "Ana waters the ferns ERASURE_CANARY_91";
const BO = "Bo keeps the spare key ERASURE_CANARY_92";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

async function fresh(options: object) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r2-damaged-sidecar-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, file, sidecar: `${file}.tombstones.json`, open: () => new FileMemoryStore(file, { embedder: null, ...options }) };
}
const clear = { encryption: false };

const quarantined = async (dir: string) => (await readdir(dir)).filter((name) => /^memory\.json\.tombstones\.json\.damaged-[0-9a-f]{16}$/.test(name));

/** An erase that published the erased id and failed in its operation-log redaction: Ana's text is still in the log. */
async function interruptedErase(at: Awaited<ReturnType<typeof fresh>>) {
  const store = at.open();
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  inject.documentPasses = 1; // the delete's publish lands, the redaction's does not
  inject.documentRename = 1;
  await expect(verifiablyDeleteMemory(store, ana.id, FAST)).rejects.toThrow(/injected EIO on the document rename/);
  inject.documentRename = 0;
  inject.documentPasses = 0;
  expect(JSON.stringify(await at.open().listOperations()), "the state under test: Ana's text is still in the log").toContain("ERASURE_CANARY_91");
  return ana;
}

describe("R2-P3b: a damaged clear sidecar is quarantined", () => {
  it("R2-P3b-zero-length: a put after the sidecar was truncated to zero bytes resolves, and the sidecar moves to a value-free name", async () => {
    const at = await fresh(clear);
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await writeFile(at.sidecar, "");
    await at.open().put({ ...base, content: BO, tags: [] });
    expect(await quarantined(at.dir), "one quarantined file").toHaveLength(1);
    expect((await readdir(at.dir)).filter((name) => name === "memory.json.tombstones.json"), "no sidecar stays under the live name").toEqual([]);
    expect(await at.open().listTombstones()).toEqual([]);
  });

  it("R2-P3b-truncated: exportSnapshot and listTombstones after the sidecar was cut in half resolve, and one file is quarantined", async () => {
    const at = await fresh(clear);
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const bytes = await readFile(at.sidecar, "utf8");
    await writeFile(at.sidecar, bytes.slice(0, Math.floor(bytes.length / 2)));
    await expect(at.open().exportSnapshot()).resolves.toBeDefined();
    expect(await at.open().listTombstones()).toEqual([]);
    expect(await quarantined(at.dir)).toHaveLength(1);
  });

  it("R2-P3b-list-first: listTombstones alone, as the first call after the damage, resolves and quarantines", async () => {
    const at = await fresh(clear);
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await writeFile(at.sidecar, "{ \"version\": 1, \"tombstones\": [ ");
    expect(await at.open().listTombstones()).toEqual([]);
    expect(await quarantined(at.dir)).toHaveLength(1);
  });

  it("R2-P3b-remedy: after an interrupted erase and a zero-length sidecar, redactMemoryOperations removes the erased text", async () => {
    const at = await fresh(clear);
    const ana = await interruptedErase(at);
    await writeFile(at.sidecar, "");
    expect(await at.open().redactMemoryOperations(ana.id)).toBeGreaterThan(0);
    expect(JSON.stringify(await at.open().listOperations())).not.toContain("ERASURE_CANARY_91");
  });

  it("R2-P3b-guard: a valid sidecar is not quarantined", async () => {
    const at = await fresh(clear);
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await at.open().put({ ...base, content: BO, tags: [] });
    expect(await quarantined(at.dir)).toEqual([]);
    expect(await at.open().listTombstones()).toHaveLength(1);
  });
});

describe("R2-P3b: a sealed store keeps refusing a damaged sidecar, and redaction and erase run without it", () => {
  it("R2-P3b-sealed-redact: redactMemoryOperations resolves and removes the erased text; a put still refuses with the value-free error; the file is untouched", async () => {
    const at = await fresh({});
    const ana = await interruptedErase(at);
    await writeFile(at.sidecar, "");
    expect(await at.open().redactMemoryOperations(ana.id)).toBeGreaterThan(0);
    expect(JSON.stringify(await at.open().listOperations())).not.toContain("ERASURE_CANARY_91");
    const error = await at.open().put({ ...base, content: BO, tags: [] }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ code: "MEM_TOMBSTONE_SIDECAR_DAMAGED" });
    expect(await quarantined(at.dir), "a sealed store does not quarantine").toEqual([]);
    expect((await readFile(at.sidecar)).length, "the damaged file is left as it was").toBe(0);
  });

  it("R2-P3b-sealed-erase: an erase of a live record runs with a zero-length sidecar and lists the id", async () => {
    const at = await fresh({});
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await writeFile(at.sidecar, "");
    await expect(store.delete(ana.id, { redactContent: true })).resolves.toBe(true);
    expect(await at.open().erasedIds()).toContain(ana.id);
    expect(await at.open().redactMemoryOperations(ana.id)).toBeGreaterThan(0);
    expect(JSON.stringify(await at.open().listOperations())).not.toContain("ERASURE_CANARY_91");
  });
});

describe("R2-P3b: the sidecar's publish is durable", () => {
  it("R2-P3b-fsync: the temp file is synced before its rename, and the directory after it", async () => {
    const at = await fresh(clear);
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    inject.events.length = 0;
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const events = inject.events.filter((event) => event.includes("tombstones.json") || event === `fsync:${at.dir}`);
    const temp = events.findIndex((event) => event.startsWith(`fsync:${at.sidecar}.`));
    const rename = events.findIndex((event) => event === `rename:${at.sidecar}`);
    const directory = events.findIndex((event, index) => index > rename && event === `fsync:${at.dir}`);
    expect(temp, `the temp file is synced (${events.join(", ")})`).toBeGreaterThanOrEqual(0);
    expect(rename, "the temp file is renamed into place").toBeGreaterThan(temp);
    expect(directory, "the directory is synced after the rename").toBeGreaterThan(rename);
  });
});
