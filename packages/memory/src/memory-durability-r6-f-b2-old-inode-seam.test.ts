/**
 * R6 durability line, F-B2 (P2, repair of F-B, fi-security I1): F-B held the old document across each publish, but not the other store files an
 * erase replaces or removes. A second name linked to the tombstone sidecar (which parks the record's full text) right before the erase unlinks or
 * renames over it, or a second name of the read log (which names the erased id, its caller and org) made before the erase or right before the scrub's
 * rename, kept those bytes under the other name while the receipt said verified. Each such name gives `hardlinked_store_file`.
 * The seam: `node:fs` and `node:fs/promises` are wrapped so the link is made right before the watched rename or unlink, after the step's check.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { existsSync, linkSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ watch: "", linkName: "", op: "" as "" | "unlink" | "rename", done: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  const before = (op: "unlink" | "rename", target: unknown): void => {
    if (inject.done || inject.op !== op || inject.watch === "" || storePathOf(target) !== inject.watch) return;
    inject.done = true;
    actual.linkSync(inject.watch, inject.linkName);
  };
  const wrapped = {
    ...actual,
    unlinkSync: (target: Parameters<typeof actual.unlinkSync>[0]) => { before("unlink", target); return actual.unlinkSync(target); },
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => { before("rename", to); return actual.renameSync(from, to); }
  };
  return { ...wrapped, default: wrapped };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const wrapped = {
    ...actual,
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (!inject.done && inject.op === "rename" && inject.watch !== "" && storePathOf(to) === inject.watch) { inject.done = true; fs.linkSync(inject.watch, inject.linkName); }
      return actual.rename(from, to);
    }
  };
  return { ...wrapped, default: wrapped };
});

const { FileMemoryStore } = await import("./stores/memory.js");
const { verifiablyDeleteMemory } = await import("./memory-deletion.js");

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.watch = ""; inject.linkName = ""; inject.op = ""; inject.done = false; });

const CANARY = "ERASURE_CANARY_121";
const ANA = `Ana waters the ferns ${CANARY}`;
const BO = "Bo keeps the spare key";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

async function fresh() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r6-fb2-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, { embedder: null, encryption: false } as never);
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
  return { dir, file, store, ana, bo, sidecar: `${file}.tombstones.json`, readLog: `${file}.reads.jsonl` };
}

type Receipt = { verified: boolean; physicalResidual?: boolean; physicalResidualReason?: unknown };
const outcome = (receipt: Receipt) => ({ verified: receipt.verified, residual: receipt.physicalResidual, reason: receipt.physicalResidualReason });
const HARDLINKED = { verified: false, residual: true, reason: "hardlinked_store_file" };

describe("R6 F-B2: another name of an old sidecar or read-log inode keeps the receipt unverified", () => {
  it("a link to the sidecar made right before the erase unlinks it (its last parked copy) gives hardlinked_store_file", async () => {
    const at = await fresh();
    await at.store.tombstone(at.ana.id, { reason: "decay-eviction" });
    expect(readFileSync(at.sidecar, "utf8"), "the state under test: the sidecar parks Ana's text").toContain(CANARY);
    Object.assign(inject, { watch: at.sidecar, linkName: path.join(at.dir, "held-sidecar.json"), op: "unlink" });
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(inject.done, "the erase unlinked the sidecar").toBe(true);
    expect(readFileSync(path.join(at.dir, "held-sidecar.json"), "utf8"), "the other name holds the parked text").toContain(CANARY);
    expect(outcome(receipt as Receipt)).toEqual(HARDLINKED);
  });

  it("a link to the sidecar made right before the erase renames a new sidecar over it gives hardlinked_store_file", async () => {
    const at = await fresh();
    await at.store.tombstone(at.bo.id, { reason: "decay-eviction" });
    await at.store.tombstone(at.ana.id, { reason: "decay-eviction" });
    Object.assign(inject, { watch: at.sidecar, linkName: path.join(at.dir, "held-sidecar.json"), op: "rename" });
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(inject.done, "the erase renamed a new sidecar over the old").toBe(true);
    expect(readFileSync(path.join(at.dir, "held-sidecar.json"), "utf8"), "the other name holds the parked text").toContain(CANARY);
    expect(outcome(receipt as Receipt)).toEqual(HARDLINKED);
  });

  it("a second name of the read log made before the erase, in the store directory, gives hardlinked_store_file", async () => {
    const at = await fresh();
    await at.store.get(at.ana.id);
    linkSync(at.readLog, path.join(at.dir, "reads-backup.jsonl"));
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(readFileSync(path.join(at.dir, "reads-backup.jsonl"), "utf8"), "the other name holds the erased id").toContain(at.ana.id);
    expect(outcome(receipt as Receipt)).toEqual(HARDLINKED);
  });

  it("a second name of the read log outside the store directory gives hardlinked_store_file", async () => {
    const at = await fresh();
    await at.store.get(at.ana.id);
    const outside = path.join(`${at.dir}-outside`);
    mkdirSync(outside);
    dirs.push(outside);
    linkSync(at.readLog, path.join(outside, "reads.jsonl"));
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(readFileSync(path.join(outside, "reads.jsonl"), "utf8"), "the other name holds the erased id").toContain(at.ana.id);
    expect(outcome(receipt as Receipt)).toEqual(HARDLINKED);
  });

  it("a link to the read log made right before the erase's scrub renames over it gives hardlinked_store_file", async () => {
    const at = await fresh();
    await at.store.get(at.ana.id);
    Object.assign(inject, { watch: at.readLog, linkName: path.join(at.dir, "held-reads.jsonl"), op: "rename" });
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(inject.done, "the scrub renamed a new read log over the old").toBe(true);
    expect(readFileSync(path.join(at.dir, "held-reads.jsonl"), "utf8"), "the other name holds the erased id").toContain(at.ana.id);
    expect(outcome(receipt as Receipt)).toEqual(HARDLINKED);
  });

  it("an erase with no link anywhere still verifies, and the store files hold no canary", async () => {
    const at = await fresh();
    await at.store.tombstone(at.bo.id, { reason: "decay-eviction" });
    await at.store.tombstone(at.ana.id, { reason: "decay-eviction" });
    await at.store.get(at.bo.id);
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(outcome(receipt as Receipt)).toEqual({ verified: true, residual: false, reason: undefined });
    expect(existsSync(at.sidecar) ? readFileSync(at.sidecar, "utf8") : "").not.toContain(CANARY);
  });
});
