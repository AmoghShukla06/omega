/**
 * (interim, fi-security ruling 12-01): the read log of an encrypted `FileMemoryStore`. The sidecar
 * `<file>.reads.jsonl` is written as clear JSON lines and is not sealed with the store key, so on an encrypted store
 * (the default, or `encryption: { key }`) the read log is off unless asked for, and asking for it (`readLog: true` or
 * `readLog: { maxEntries }`) is refused when the store is built. A store built with `encryption: false` keeps the read
 * log on by default, in the sidecar. An erase on an encrypted store returns the receipt of a store whose read log is off.
 * Synthetic fixtures (Ana, Bo); canaries READLOG_SEALED_CANARY_<n>; no network.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { FileMemoryStore, isSealedMemoryFile } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns READLOG_SEALED_CANARY_11";
const BO = "Bo keeps the spare key READLOG_SEALED_CANARY_12";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

type ReadLogStore = FileMemoryStore & { readAccessLog(options?: Record<string, unknown>): Promise<Array<Record<string, unknown>>> };

async function freshFile(label: string) {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), `omega-1037-${label}-`)));
  dirs.push(top);
  const file = path.join(top, "memory.json");
  return { top, file, reads: `${file}.reads.jsonl` };
}

const open = (file: string, extra: Record<string, unknown> = {}): ReadLogStore =>
  new FileMemoryStore(file, { embedder: null, selector: null, ...extra } as never) as ReadLogStore;

/** The two encrypted flavours: the default (a keyfile beside the store) and a key given in the options. */
const ENCRYPTED = [
  { name: "default encryption (keyfile beside the store)", options: (): Record<string, unknown> => ({}) },
  { name: "encryption: { key }", options: (() => { const key = randomBytes(32); return (): Record<string, unknown> => ({ encryption: { key } }); })() }
] as const;

/** A put of Ana and Bo, then a get, a search and a list: every read kind that appends an entry when the log is on. */
async function readEveryWay(store: ReadLogStore) {
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
  await store.get(ana.id);
  await store.search({ text: "Ana waters the ferns", scopes: ["workspace"], workspaceId: "w", limit: 5 } as never);
  await store.list("workspace", { workspaceId: "w" } as never);
  return { ana: ana.id, bo: bo.id };
}

/** The receipt fields a run can compare across two stores (no ids or times). */
const receiptShape = (receipt: MemoryDeletionReceipt) => ({
  keys: Object.keys(receipt).sort(),
  found: receipt.found, deleted: receipt.deleted, verified: receipt.verified,
  physicalResidual: receipt.physicalResidual, physicalResidualReason: receipt.physicalResidualReason, physicalResidualReasons: receipt.physicalResidualReasons,
  auditContentResidual: receipt.auditContentResidual, auditEntriesRedacted: receipt.auditEntriesRedacted, tombstonesErased: receipt.tombstonesErased,
  cascadedLinkIds: receipt.cascadedLinkIds, danglingLinkIds: receipt.danglingLinkIds, scope: receipt.scope
});

describe("the read log of an encrypted FileMemoryStore is off by default and an opt-in is refused", () => {
  for (const flavour of ENCRYPTED) {
    it(`RED-1 (${flavour.name}): put, get, search and list write no <file>.reads.jsonl and the log reads empty`, async () => {
      const { top, file, reads } = await freshFile("default-off");
      const store = open(file, flavour.options());
      await readEveryWay(store);
      expect(isSealedMemoryFile(readFileSync(file, "utf8")), "the document is sealed").toBe(true);
      expect(existsSync(reads), "an encrypted store writes no clear read-log sidecar").toBe(false);
      expect((await readdir(top)).filter((name) => name.includes("reads")), "no read-log file of any name beside the store").toEqual([]);
      expect(await store.readAccessLog(), "the read log of an encrypted store is empty").toEqual([]);
    });

    for (const [label, readLog] of [["readLog: true", true], ["readLog: { maxEntries: 5 }", { maxEntries: 5 }], ["readLog: {}", {}]] as const) {
      it(`RED-2 (${flavour.name}): ${label} is refused when the store is built, naming the setting and the reason`, async () => {
        const { top, file } = await freshFile("opt-in");
        let thrown: unknown;
        try { open(file, { ...flavour.options(), readLog }); } catch (error) { thrown = error; }
        expect(thrown, "the opt-in throws").toBeInstanceOf(Error);
        const error = thrown as Error & { code?: unknown };
        expect(error.code, "the refusal's code").toBe("MEMORY_READ_LOG_ENCRYPTED_STORE");
        expect(error.message, "the message names the setting").toContain("readLog");
        expect(error.message, "the message names the encryption setting").toContain("encryption: false");
        expect(error.message, "the message gives the reason: the sidecar is clear text").toMatch(/reads\.jsonl.*clear text/u);
        expect(error.message, "the message names no path").not.toContain(top);
        expect(await readdir(top), "a refused open writes nothing").toEqual([]);
      });
    }

    it(`RED-2b (${flavour.name}): readLog: false is accepted and an invalid readLog keeps its TypeError`, async () => {
      const { file, reads } = await freshFile("explicit-off");
      const store = open(file, { ...flavour.options(), readLog: false });
      await readEveryWay(store);
      expect(existsSync(reads), "readLog: false writes no sidecar").toBe(false);
      expect(() => open(file, { ...flavour.options(), readLog: "true" }), "an invalid value is a TypeError, as on any store").toThrow(TypeError);
    });

    it(`RED-4 (${flavour.name}): an erase returns the receipt of a store with the read log off and leaves no sidecar`, async () => {
      const off = await freshFile("erase-off");
      const offStore = open(off.file, { ...flavour.options(), readLog: false });
      const offIds = await readEveryWay(offStore);
      const offReceipt = await verifiablyDeleteMemory(offStore, offIds.ana, FAST);

      const dflt = await freshFile("erase-default");
      const store = open(dflt.file, flavour.options());
      const ids = await readEveryWay(store);
      const receipt = await verifiablyDeleteMemory(store, ids.ana, FAST);

      expect(existsSync(dflt.reads), "no read-log sidecar after the erase").toBe(false);
      expect(receipt.verified, "the erase is verified").toBe(true);
      expect(receipt.physicalResidual, "no physical residual").toBe(false);
      expect(receiptShape(receipt), "the receipt matches the readLog: false store's receipt").toEqual(receiptShape(offReceipt));
    });
  }

  it("RED-3 (control, encryption: false): the read log is on by default and the sidecar holds one entry per read", async () => {
    const { file, reads } = await freshFile("clear-default");
    const store = open(file, { encryption: false });
    const { ana, bo } = await readEveryWay(store);
    expect(existsSync(reads), "a clear store writes the sidecar").toBe(true);
    const lines = readFileSync(reads, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as { kind: string; ids: string[] });
    expect(lines.map((entry) => entry.kind), "one entry per read").toEqual(["get", "search", "list"]);
    expect(lines[0]?.ids, "the get names Ana").toEqual([ana]);
    expect(lines[2]?.ids.slice().sort(), "the list names Ana and Bo").toEqual([ana, bo].sort());
    expect((await store.readAccessLog()).length, "the log reads three entries").toBe(3);
    expect(() => open(file, { encryption: false, readLog: true }), "readLog: true on a clear store is accepted").not.toThrow();
  });
});
