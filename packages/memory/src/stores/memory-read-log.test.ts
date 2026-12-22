/**
 * The read access log: every search, get and list on the record stores appends one value-free entry to a bounded ring
 * (default 10 000). `readLog: false` turns it off, `readLog: { maxEntries }` resizes it. The file store keeps the ring in a
 * sidecar `<file>.reads.jsonl`, never inside the record document.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "../memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConnector } from "./memory.js";
import { MemoryIdentityRequiredError } from "./memory-tenant-refusals.js";

type ReadLogStore = MemoryConnector & {
  readAccessLog(options?: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
};

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-readlog-"));
  dirs.push(dir);
  return dir;
}

type Kind = "memory" | "file";
const KINDS: Kind[] = ["memory", "file"];

async function open(kind: Kind, options: Record<string, unknown> = {}): Promise<{ store: ReadLogStore; file?: string }> {
  const base = { embedder: null, selector: null, ...options };
  if (kind === "memory") return { store: new InMemoryMemoryStore(base) as unknown as ReadLogStore };
  const file = path.join(await scratch(), "memory.json");
  // These tests read the document's bytes, so the file is plain JSON (a sealed one would be an envelope).
  return { store: new FileMemoryStore(file, { ...base, encryption: false }) as unknown as ReadLogStore, file };
}

const base = { scope: "workspace", kind: "semantic", workspaceId: "w1", tags: [], importance: 0.5 } as const;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

describe.each(KINDS)("read access log (%s store)", (kind) => {
  it("a search appends one value-free entry: no content and no query text anywhere in it", async () => {
    const { store } = await open(kind);
    const saved = await store.put({ ...base, content: "The zebra password rotation happens quarterly." });
    await store.search({ text: "  Zebra   PASSWORD rotation ", scopes: ["workspace"], workspaceId: "w1", limit: 5 });
    const entries = await store.readAccessLog();
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry["kind"]).toBe("search");
    expect(entry["caller"]).toBe("anonymous");
    expect(entry["ids"]).toEqual([saved.id]);
    expect(Number.isNaN(Date.parse(String(entry["at"])))).toBe(false);
    expect(entry["queryHash"]).toBe(sha("zebra password rotation"));
    const text = JSON.stringify(entry).toLowerCase();
    for (const leaked of ["zebra", "password", "rotation", "quarterly"]) expect(text).not.toContain(leaked);
  });

  it("a get and a list each append one entry naming the ids they returned, with the caller's identity", async () => {
    const { store } = await open(kind);
    const saved = await store.put({ ...base, content: "alpha" });
    await store.get(saved.id, { identity: { ownerId: "u1", workspaceId: "w1" } });
    await store.list("workspace");
    const entries = await store.readAccessLog();
    expect(entries.map((entry) => entry["kind"])).toEqual(["get", "list"]);
    expect(entries[0]!["caller"]).toBe("u1");
    expect(entries[1]!["caller"]).toBe("anonymous");
    expect(entries.map((entry) => entry["ids"])).toEqual([[saved.id], [saved.id]]);
    expect(entries[0]!["queryHash"]).toBeUndefined();
  });

  it("caps the returned ids at 100 and counts the rest as truncated", async () => {
    const { store } = await open(kind);
    for (let i = 0; i < 105; i += 1) await store.put({ ...base, content: `row ${i}` });
    await store.list();
    const [entry] = await store.readAccessLog();
    expect((entry!["ids"] as string[]).length).toBe(100);
    expect(entry!["truncated"]).toBe(5);
  });

  it("is a ring: readLog { maxEntries } keeps only the newest entries", async () => {
    const { store, file } = await open(kind, { readLog: { maxEntries: 3 } });
    const saved = await store.put({ ...base, content: "alpha" });
    for (let i = 0; i < 8; i += 1) await store.get(saved.id);
    await store.search({ text: "alpha", scopes: ["workspace"], limit: 1 });
    const entries = await store.readAccessLog();
    expect(entries).toHaveLength(3);
    expect(entries.at(-1)!["kind"]).toBe("search");
    if (file !== undefined) {
      const lines = (await readFile(`${file}.reads.jsonl`, "utf8")).split("\n").filter((line) => line !== "");
      expect(lines.length).toBeLessThanOrEqual(4);
    }
  });

  it("readLog: false records nothing, and an inherited or accessor readLog does not turn it off", async () => {
    const off = await open(kind, { readLog: false });
    const saved = await off.store.put({ ...base, content: "alpha" });
    await off.store.get(saved.id);
    await off.store.search({ text: "alpha", scopes: ["workspace"], limit: 1 });
    expect(await off.store.readAccessLog()).toEqual([]);
    if (off.file !== undefined) expect(await readdir(path.dirname(off.file))).not.toContain("memory.json.reads.jsonl");

    let getterCalls = 0;
    const accessor = Object.defineProperty({ embedder: null, selector: null }, "readLog", { enumerable: true, get() { getterCalls += 1; return false; } });
    const inherited = Object.create({ readLog: false }) as Record<string, unknown>;
    inherited["embedder"] = null;
    inherited["selector"] = null;
    for (const options of [accessor, inherited]) {
      const store = (kind === "memory"
        ? new InMemoryMemoryStore(options)
        : new FileMemoryStore(path.join(await scratch(), "memory.json"), Object.assign(options, { encryption: false }))) as unknown as ReadLogStore; // (fi-security ruling 12-01): "on an encrypted store the read log is OFF by default"; the file case is a clear store, as open() builds
      const one = await store.put({ ...base, content: "alpha" });
      await store.get(one.id);
      expect(await store.readAccessLog()).toHaveLength(1);
    }
    expect(getterCalls).toBe(0);
  });

  it("refuses a readLog that is not false, true or { maxEntries: positive integer }", async () => {
    for (const bad of ["false", 0, null, { maxEntries: 0 }, { maxEntries: 1.5 }, { maxEntries: "5" }]) {
      expect(() => (kind === "memory"
        ? new InMemoryMemoryStore({ readLog: bad } as never)
        : new FileMemoryStore("/nonexistent/readlog.json", { readLog: bad } as never))).toThrow(TypeError);
    }
  });

  it("readAccessLog is tenant-scoped like list(): a caller sees its own tenant; an administrator across tenants sees all", async () => {
    const { store } = await open(kind, { tenancy: "multi-tenant" });
    const acme = await store.put({ ...base, orgId: "acme", content: "acme note" });
    const globex = await store.put({ ...base, orgId: "globex", content: "globex note" });
    await store.search({ text: "note", orgId: "acme", workspaceId: "w1", scopes: ["workspace"], limit: 5 });
    await store.search({ text: "note", orgId: "globex", workspaceId: "w1", scopes: ["workspace"], limit: 5 });
    await store.get(globex.id, { identity: { orgId: "globex", workspaceId: "w1" } });
    const seenByAcme = await store.readAccessLog({ identity: { orgId: "acme", workspaceId: "w1" } });
    expect(seenByAcme).toHaveLength(1);
    expect(seenByAcme[0]!["ids"]).toEqual([acme.id]);
    expect(JSON.stringify(seenByAcme)).not.toContain(globex.id);
    const all = await store.readAccessLog({ allTenants: true });
    expect(all).toHaveLength(3);
    await expect(store.readAccessLog()).rejects.toBeInstanceOf(MemoryIdentityRequiredError);
  });

  it("filters by since, caller and limit", async () => {
    const { store } = await open(kind);
    const saved = await store.put({ ...base, content: "alpha" });
    await store.get(saved.id, { identity: { ownerId: "u1", workspaceId: "w1" } });
    await store.get(saved.id, { identity: { ownerId: "u2", workspaceId: "w1" } });
    await store.get(saved.id, { identity: { ownerId: "u2", workspaceId: "w1" } });
    expect(await store.readAccessLog({ caller: "u2" })).toHaveLength(2);
    expect(await store.readAccessLog({ limit: 1 })).toHaveLength(1);
    expect(await store.readAccessLog({ since: "2999-01-01T00:00:00.000Z" })).toEqual([]);
  });

  it("verifiablyDeleteMemory removes the erased id from the read log, and from the sidecar file", async () => {
    const { store, file } = await open(kind);
    const keep = await store.put({ ...base, content: "keep me" });
    const gone = await store.put({ ...base, content: "erase me" });
    await store.list();
    await store.get(gone.id);
    await store.search({ text: "erase", scopes: ["workspace"], workspaceId: "w1", limit: 5 });
    await verifiablyDeleteMemory(store, gone.id, { verifyAttempts: 1 });
    const entries = await store.readAccessLog();
    expect(entries.length).toBeGreaterThan(0);
    expect(JSON.stringify(entries)).not.toContain(gone.id);
    expect(JSON.stringify(entries)).toContain(keep.id);
    if (file !== undefined) expect(await readFile(`${file}.reads.jsonl`, "utf8")).not.toContain(gone.id);
  });

  it("changes neither the record bytes, the operation log nor the snapshot: reads add nothing a fingerprint covers", async () => {
    const { store, file } = await open(kind);
    const saved = await store.put({ ...base, content: "alpha beta" });
    type Bundle = { records: unknown[]; operations: Array<{ id: string; kind: string }>; fingerprint: string };
    const snapshotOf = async (): Promise<Bundle> => (store as unknown as { exportSnapshot(): Promise<Bundle> }).exportSnapshot();
    // An export records one `snapshot.create` entry itself, so compare the exports around a block of reads.
    const before = await snapshotOf();
    for (let i = 0; i < 4; i += 1) {
      await store.get(saved.id);
      await store.list();
      await store.search({ text: "alpha", scopes: ["workspace"], workspaceId: "w1", limit: 3 });
    }
    const documentBefore = file === undefined ? undefined : await readFile(file, "utf8");
    const after = await snapshotOf();
    expect((await store.readAccessLog()).length).toBe(12);
    expect(JSON.stringify(after.records)).toBe(JSON.stringify(before.records));
    expect(after.operations.map((op) => op.kind)).toEqual([...before.operations.map((op) => op.kind), "snapshot.create"]);
    expect(after.operations.slice(0, before.operations.length).map((op) => op.id)).toEqual(before.operations.map((op) => op.id));
    if (file !== undefined) {
      const document = JSON.parse(documentBefore!) as Record<string, unknown>;
      expect(Object.keys(document).sort()).toEqual(["blocks", "links", "operations", "operationsInMutationOrder", "records", "version"]);
      expect(documentBefore).not.toContain("queryHash");
      expect(await readdir(path.dirname(file))).toContain("memory.json.reads.jsonl");
    }
  });

  it.runIf(kind === "file")("a store with the log off and one with it on write the same record bytes for the same writes", async () => {
    const quiet = await open("file", { readLog: false }), logging = await open("file");
    const strip = (text: string, id: string): string => text.replaceAll(id, "ID").replace(/"(createdAt|updatedAt)":"[^"]*"/g, '"$1":"T"');
    const a = await quiet.store.put({ ...base, content: "alpha beta" });
    const b = await logging.store.put({ ...base, content: "alpha beta" });
    for (const store of [quiet.store, logging.store]) {
      await store.list();
      await store.search({ text: "alpha", scopes: ["workspace"], workspaceId: "w1", limit: 3 });
    }
    const operationKinds = async (file: string): Promise<string[]> => (JSON.parse(await readFile(file, "utf8")) as { operations: Array<{ kind: string }> }).operations.map((op) => op.kind);
    expect(await operationKinds(logging.file!)).toEqual(await operationKinds(quiet.file!));
    const recordsOf = async (file: string): Promise<unknown> => (JSON.parse(await readFile(file, "utf8")) as { records: unknown }).records;
    expect(strip(JSON.stringify(await recordsOf(logging.file!)), b.id)).toBe(strip(JSON.stringify(await recordsOf(quiet.file!)), a.id));
  });
});
