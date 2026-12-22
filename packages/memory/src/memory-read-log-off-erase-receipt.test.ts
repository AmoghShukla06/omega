/**
 * #16541: the erase receipt of a file store whose read log is off (or was cleared) still answers for the read log on disk.
 * A `FileMemoryStore` opened with `{ readLog: false }` has no read log of its own, but the file `<file>.reads.jsonl` that
 * an earlier open (with the log on) wrote is still next to the document and still names the ids it served. An erase of
 * such an id must either scrub that file (and keep every unrelated entry) and be verified, or say verified: false with a
 * named `physicalResidualReason`: a receipt that is verified while `reads.jsonl` still names the erased id is a false
 * proof of erasure. The same holds when the store object's read log is cleared after a read (deleted, set undefined, or
 * replaced by an object with no `sidecarPath`, or with a `sidecarPath` naming another file), and through a forwarding Proxy of a
 * store opened with `{ readLog: false }` (the erase and the receipt answer for one read log). Controls pin the read-log-on erase and a store that never had a log.
 * Each case runs on a clear store and on a sealed store. Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, openSync, readFileSync } from "node:fs";
import { link, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { OMEGA_MEMORY_DELETION_PROTOCOL, verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { createProvenanceStampingMemoryStore } from "./memory-provenance.js";
import { FileMemoryStore, isSealedMemoryFile } from "./stores/memory.js";
import { MemoryReadLogSidecar, memoryReadAccessIdentityEntry, memoryReadAccessSearchEntry } from "./stores/memory-read-log.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_91";
const BO = "Bo keeps the spare key ERASURE_CANARY_92";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

type Entry = { readonly ids: readonly string[]; readonly queryHash?: string };

/** The two flavours: a clear document, and a document sealed under a key of its own (reopened with the same key). */
const FLAVOURS = [
  { name: "clear", options: () => ({ encryption: false }) as Record<string, unknown>, sealed: false },
  { name: "sealed", options: (() => { const key = randomBytes(32); return () => ({ encryption: { key } }) as Record<string, unknown>; })(), sealed: true }
] as const;
type Flavour = (typeof FLAVOURS)[number];

/** The receipt's field set at C for a read-log-on erase, per flavour: a sealed store has a data key, so its receipt carries `contentSha256`. */
const RECEIPT_KEYS: Record<Flavour["name"], string[]> = {
  clear: ["auditContentResidual", "auditEntriesRedacted", "cascadedLinkIds", "danglingLinkIds", "deleted", "deletedAt", "found", "physicalResidual", "protocol", "recordId", "scope", "tombstonesErased", "verified"],
  sealed: ["auditContentResidual", "auditEntriesRedacted", "cascadedLinkIds", "contentSha256", "danglingLinkIds", "deleted", "deletedAt", "found", "physicalResidual", "protocol", "recordId", "scope", "tombstonesErased", "verified"]
};

const open = (file: string, flavour: Flavour, extra: Record<string, unknown> = {}) =>
  new FileMemoryStore(file, { embedder: null, selector: null, ...flavour.options(), ...extra } as never);

/** The raw read log, read without following a link at its name; a missing file is no entries. */
function scanReadLog(file: string): Entry[] {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    return readFileSync(fd, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as Entry);
  } finally {
    closeSync(fd);
  }
}
const naming = (entries: readonly Entry[], id: string): Entry[] => entries.filter((entry) => entry.ids.includes(id));

async function freshFile(flavour: Flavour) {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), `omega-16541-${flavour.name}-`)));
  dirs.push(top);
  const file = path.join(top, "memory.json");
  return { file, reads: `${file}.reads.jsonl` };
}

/** A store (read log on, the default) holding Ana and Bo whose read log names Ana (a get and a search) and Bo (a get). */
async function seeded(flavour: Flavour) {
  const { file, reads } = await freshFile(flavour);
  const store = open(file, flavour);
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
  await store.get(ana.id);
  await store.search({ text: "Ana waters the ferns", scopes: ["workspace"], workspaceId: "w", limit: 5 } as never);
  await store.get(bo.id);
  if (flavour.sealed) {
    // (fi-security ruling 12-01: "on an encrypted store the read log is OFF by default; an explicit opt-in on an
    // encrypted store is REFUSED"): a sealed store keeps no read log, so the sealed flavour's reads.jsonl is the one an older
    // release left beside the sealed document (its read log was on); it is planted with that release's writer and entries.
    const left = new MemoryReadLogSidecar(reads, 10_000, file);
    await left.append(memoryReadAccessIdentityEntry("get", {}, [ana.id]));
    await left.append(memoryReadAccessSearchEntry({ text: "Ana waters the ferns", scopes: ["workspace"], workspaceId: "w", limit: 5 }, [ana.id]));
    await left.append(memoryReadAccessIdentityEntry("get", {}, [bo.id]));
  }
  const raw = readFileSync(file, "utf8");
  if (flavour.sealed) {
    expect(isSealedMemoryFile(raw), "the sealed flavour's document is sealed").toBe(true);
    expect(raw, "the sealed document holds no canary").not.toContain("ERASURE_CANARY_");
  } else {
    expect(isSealedMemoryFile(raw), "the clear flavour's document is not sealed").toBe(false);
    expect(raw, "the clear document holds the canary").toContain("ERASURE_CANARY_91");
  }
  const held = scanReadLog(reads);
  expect(naming(held, ana.id).length, "the seeded read log names Ana (a get and a search)").toBeGreaterThanOrEqual(2);
  expect(naming(held, bo.id).length, "the seeded read log names Bo").toBeGreaterThanOrEqual(1);
  return { file, reads, store, ana: ana.id, bo: bo.id };
}

/** Either the read log no longer names the erased id and the receipt is verified, or the receipt is not verified and names why. */
function expectHonest(receipt: MemoryDeletionReceipt, reads: string, erased: string, kept: string): void {
  expect(receipt.deleted, "the record is deleted").toBe(true);
  const entries = scanReadLog(reads);
  const residualEntries = naming(entries, erased).length;
  if (receipt.verified) {
    expect(
      { verified: receipt.verified, residualEntries },
      "receipt says verified:true while reads.jsonl still names the erased id"
    ).toEqual({ verified: true, residualEntries: 0 });
    expect(naming(entries, kept).length, "the erase kept the unrelated entries (Bo) in reads.jsonl").toBeGreaterThanOrEqual(1);
  } else {
    const reason: unknown = receipt.physicalResidualReason;
    expect(typeof reason === "string" && reason !== "", "an unverified receipt names a physicalResidualReason").toBe(true);
  }
}

/** Ways to clear the read log of a store object after it has read with the log on; the stand-in object has the methods the store calls (so the erase runs) but no `sidecarPath`. */
const TAMPERS: ReadonlyArray<readonly [string, (store: FileMemoryStore) => void]> = [
  ["the read log deleted", (store) => { delete (store as unknown as { readLog?: unknown }).readLog; }],
  ["the read log set undefined", (store) => { (store as unknown as { readLog?: unknown }).readLog = undefined; }],
  ["the read log replaced by an object with no sidecarPath", (store) => { (store as unknown as { readLog?: unknown }).readLog = { append: async () => {}, entries: async () => [], erase: async () => {} }; }],
  ["the read log replaced by an object whose sidecarPath names another file", (store) => { (store as unknown as { readLog?: unknown }).readLog = { sidecarPath: path.join(path.dirname((store as unknown as { filePath: string }).filePath), "decoy.reads.jsonl"), append: async () => {}, entries: async () => [], erase: async () => {} }; }]
];

for (const flavour of FLAVOURS) {
  describe(`#16541 (${flavour.name}): an erase with the read log off answers for reads.jsonl`, () => {
    it("(a) reopened with { readLog: false }: the receipt is not verified while reads.jsonl names the erased id", async () => {
      const at = await seeded(flavour);
      const off = open(at.file, flavour, { readLog: false });
      const receipt = await verifiablyDeleteMemory(off, at.ana, FAST);
      expectHonest(receipt, at.reads, at.ana, at.bo);
    });

    for (const [name, tamper] of TAMPERS) {
      it(`(b) ${name} after a read: the receipt is not verified while reads.jsonl names the erased id`, async () => {
        const at = await seeded(flavour);
        tamper(at.store);
        const receipt = await verifiablyDeleteMemory(at.store, at.ana, FAST);
        expectHonest(receipt, at.reads, at.ana, at.bo);
      });
    }

    it("(d) a Proxy of a { readLog: false } store, with a hard-linked read log at another spelling of the document: the receipt is not verified", async () => {
      const at = await seeded(flavour);
      const dir = path.dirname(at.file), alias = path.join(dir, "alias.json");
      await symlink("memory.json", alias);
      await writeFile(`${alias}.reads.jsonl`, readFileSync(at.reads, "utf8"), { mode: 0o600 });
      await link(`${alias}.reads.jsonl`, path.join(dir, "kept-reads.log"));
      const off = createProvenanceStampingMemoryStore(open(at.file, flavour, { readLog: false }));
      const receipt = await verifiablyDeleteMemory(off, at.ana, FAST);
      expect(receipt.deleted, "the record is deleted").toBe(true);
      expect(naming(scanReadLog(`${alias}.reads.jsonl`), at.ana).length, "the hard-linked log at the other spelling still names Ana").toBeGreaterThan(0);
      expect({ verified: receipt.verified, reason: receipt.physicalResidualReason }, "receipt says verified:true while another spelling's read log still names the erased id")
        .toEqual({ verified: false, reason: "read_log_outside_store" });
    });

    // a sealed store's read log is off (an opt-in is refused), so the sealed control erases with the default store over the read log an older release left.
    it(flavour.sealed ? "(c) control: with the read log off by default, the erase scrubs Ana from the read log an older release left, keeps Bo, and the receipt is verified" : "(c) control: with the read log on, the erase scrubs Ana, keeps Bo, and the receipt is verified", async () => {
      const at = await seeded(flavour);
      const receipt = await verifiablyDeleteMemory(at.store, at.ana, FAST);
      const entries = scanReadLog(at.reads);
      expect(naming(entries, at.ana), "the read log no longer names Ana").toEqual([]);
      expect(naming(entries, at.bo).length, "the read log keeps Bo").toBeGreaterThanOrEqual(1);
      expect(Object.keys(receipt).sort(), "the receipt's field set").toEqual(RECEIPT_KEYS[flavour.name]);
      expect({
        recordId: receipt.recordId, found: receipt.found, deleted: receipt.deleted, verified: receipt.verified,
        physicalResidual: receipt.physicalResidual, physicalResidualReason: receipt.physicalResidualReason, physicalResidualReasons: receipt.physicalResidualReasons,
        auditContentResidual: receipt.auditContentResidual, auditEntriesRedacted: receipt.auditEntriesRedacted, tombstonesErased: receipt.tombstonesErased, protocol: receipt.protocol,
        cascadedLinkIds: receipt.cascadedLinkIds, danglingLinkIds: receipt.danglingLinkIds, scope: receipt.scope
      }, "the receipt's deterministic values").toEqual({
        recordId: at.ana, found: true, deleted: true, verified: true,
        physicalResidual: false, physicalResidualReason: undefined, physicalResidualReasons: undefined,
        auditContentResidual: false, auditEntriesRedacted: 1, tombstonesErased: 0, protocol: OMEGA_MEMORY_DELETION_PROTOCOL,
        cascadedLinkIds: [], danglingLinkIds: [], scope: "workspace"
      });
    });

    it("(c) control: a store that never had a read log ({ readLog: false } on a fresh file) erases verified and writes no reads.jsonl", async () => {
      const { file, reads } = await freshFile(flavour);
      const store = open(file, flavour, { readLog: false });
      const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
      await store.put({ ...base, content: BO, tags: ["Bo"] });
      await store.get(ana.id);
      await store.search({ text: "Ana waters the ferns", scopes: ["workspace"], workspaceId: "w", limit: 5 } as never);
      const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
      expect(receipt.deleted, "the record is deleted").toBe(true);
      expect(receipt.verified, "the erase of a store with no read log is verified").toBe(true);
      expect(receipt.physicalResidual, "no physical residual").toBe(false);
      expect(existsSync(reads), "no reads.jsonl exists for a store that never had a read log").toBe(false);
    });
  });
}
