/**
 * `omega memory audit-global --tenancy multi-tenant [--store <file>] [--json]` (S4b, ruling 58(a)): a read-only listing of the
 * `global` records a shared store already holds, with each one's id, `orgId`, created time and recorded writer, so an operator
 * can review the ones written before a multi-tenant `put` stopped writing them. It never writes to the store or its
 * directory: the store file's sha256 and size are unchanged after it runs, on a JSON memory file and on a SQLite memory
 * database, which it opens read-only. A database with a `-wal` or `-shm` file beside it (a writer has it open, or a crashed
 * writer left them) is read as a private copy in a temporary directory, deleted after (ruling 58 repair, the q16 check's
 * H2): at 5d407f756 a read in place changed the `-shm` index, or created it beside a `-wal` alone.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, SqliteMemoryStore } from "@omega/core";
import { openMemoryDatabaseReadOnly } from "./memory-audit-global-command.js";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratch(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-global-"));
  dirs.push(dir);
  return path.join(dir, name);
}
function captureIo(): { io: MemoryCommandIo; out: () => string; err: () => string } {
  const chunks: string[] = [];
  const errChunks: string[] = [];
  return {
    io: { stdout: { write: (chunk: string) => chunks.push(chunk) }, stderr: { write: (chunk: string) => errChunks.push(chunk) }, stdin: (async function* () {})() },
    out: () => chunks.join(""),
    err: () => errChunks.join("")
  };
}
const fingerprint = (file: string) => {
  const bytes = readFileSync(file);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length, mtimeMs: statSync(file).mtimeMs };
};
const global = (orgId?: string) => ({
  scope: "global" as const,
  ...(orgId !== undefined ? { orgId } : {}),
  content: `shared handbook from ${orgId ?? "no organization"}`,
  tags: ["handbook"],
  importance: 0.5
});
async function audit(args: string[]): Promise<{ code: number; text: string; err: string }> {
  const { io, out, err } = captureIo();
  const code = await memoryCommand(["audit-global", ...args], io);
  return { code, text: out(), err: err() };
}
type Listed = { id: string; orgId?: unknown; createdAt: string; writes: Array<{ kind: string; at: string; actorUserId?: string; metadata?: Record<string, unknown> }> };

describe("omega memory audit-global: arguments", () => {
  it("refuses without --tenancy multi-tenant, with single-org, an unknown flag, a flag with no value, or two different stores, before it reads", async () => {
    const file = await scratch("memory.json");
    for (const args of [
      ["--store", file],
      ["--store", file, "--tenancy", "single-org"],
      ["--store", file, "--store", `${file}.other`, "--tenancy", "multi-tenant"],
      ["--store", file, "--tenancy", "multi-tenant", "--tenancy", "single-org"],
      ["--store", file, "--tenancy=multi-tenant", "--tenancy", "single-org"]
    ]) {
      await expect(audit(args), args.join(" ")).rejects.toThrow(/omega memory audit-global/);
    }
    // A flag the command does not take, or one with no value, is refused with exit code 2 and the reason on stderr.
    for (const [args, reason] of [
      [["--store", file, "--tenancy", "multi-tenant", "--org-id", "acme"], "omega memory audit-global: unknown flag --org-id."],
      [["--tenancy"], "omega memory audit-global: --tenancy needs a value."]
    ] as [string[], string][]) {
      const refused = await audit(args);
      expect(refused.code, args.join(" ")).toBe(2);
      expect(refused.err, args.join(" ")).toContain(reason);
      expect(refused.text, args.join(" ")).toBe("");
    }
    await expect(audit(["--store", file, "--tenancy", "single-org"])).rejects.toThrow(/pass --tenancy multi-tenant, not single-org.*omega memory list --scope global/);
    // The strict flag parser reads --tenancy=<mode> as --tenancy <mode>, so it gets as far as the store check.
    await expect(audit(["--store", file, "--tenancy=multi-tenant"])).rejects.toThrow(/no memory store at .*memory\.json; nothing was read/);
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a path with no store, and creates nothing there", async () => {
    const file = await scratch("missing.json");
    await expect(audit(["--tenancy", "multi-tenant", "--store", file])).rejects.toThrow(/no memory store at .*missing\.json; nothing was read/);
    expect(existsSync(file)).toBe(false);
  });

  it("--help prints the usage and reads nothing", async () => {
    const { code, text } = await audit(["--help"]);
    expect(code).toBe(0);
    expect(text).toContain("omega memory audit-global --tenancy multi-tenant");
    expect(text).toContain("Nothing in the store's directory is written.");
  });
});

describe("omega memory audit-global on a JSON memory file", () => {
  it("lists every global record (id, orgId, created time, the put entry's actor) and leaves the file byte for byte as it was", async () => {
    const file = await scratch("memory.json");
    const writer = new FileMemoryStore(file, { embedder: null });
    const acme = await writer.put(global("acme"), { actor: { userId: "ada" } });
    const none = await writer.put(global());
    await writer.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ada's own note", tags: [], importance: 0.5 });
    const before = fingerprint(file);
    const { code, text } = await audit(["--tenancy", "multi-tenant", "--store", file, "--json"]);
    expect(code).toBe(0);
    const report = JSON.parse(text) as { format: string; tenancy: string; readOnly: boolean; count: number; records: Listed[] };
    expect([report.format, report.tenancy, report.readOnly, report.count]).toEqual(["json", "multi-tenant", true, 2]);
    const byId = new Map(report.records.map((record) => [record.id, record]));
    expect(byId.get(acme.id)).toMatchObject({ orgId: "acme", createdAt: acme.createdAt, writes: [{ kind: "record.put", actorUserId: "ada" }] });
    expect(byId.get(none.id)).toMatchObject({ createdAt: none.createdAt, writes: [{ kind: "record.put" }] });
    expect(byId.get(none.id)?.orgId).toBeUndefined();
    expect(fingerprint(file)).toEqual(before);
    // The human listing names each record and its organization.
    const human = await audit(["--tenancy", "multi-tenant", "--store", file]);
    expect(human.text).toContain("2 global records");
    expect(human.text).toContain(`${acme.id}  orgId "acme"`);
    expect(human.text).toContain(`${none.id}  no orgId`);
    expect(human.text).toContain("put at");
    expect(fingerprint(file)).toEqual(before);
  });

  it("names the administrator's restore of global records on a multi-tenant store (the snapshot.restore entry's globalRecordIds)", async () => {
    const source = new InMemoryMemoryStore({ embedder: null });
    const shared = await source.put(global());
    const file = await scratch("memory.json");
    const store = new FileMemoryStore(file, { embedder: null, tenancy: "multi-tenant" });
    await store.restoreSnapshot(await source.exportSnapshot(), { actor: { userId: "platform-admin" } });
    const before = fingerprint(file);
    const report = JSON.parse((await audit(["--tenancy", "multi-tenant", "--store", file, "--json"])).text) as { records: Listed[] };
    expect(report.records.map((record) => record.id)).toEqual([shared.id]);
    expect(report.records[0]?.writes).toEqual([expect.objectContaining({ kind: "snapshot.restore", actorUserId: "platform-admin" })]);
    expect(fingerprint(file)).toEqual(before);
  });
});

describe("omega memory audit-global on a SQLite memory database", () => {
  async function seeded(): Promise<{ file: string; ids: string[] }> {
    const file = await scratch("memory.db");
    const store = await SqliteMemoryStore.open(file);
    const acme = await store.put(global("acme"), { actor: { userId: "ada", agentId: "clerk" } });
    const none = await store.put(global());
    await store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ada's own note", tags: [], importance: 0.5 });
    store.close();
    return { file, ids: [acme.id, none.id] };
  }

  it("lists every global record and leaves the database file byte for byte as it was", async () => {
    const { file, ids } = await seeded();
    const before = fingerprint(file);
    const { code, text } = await audit(["--tenancy", "multi-tenant", "--store", file, "--json"]);
    expect(code).toBe(0);
    const report = JSON.parse(text) as { format: string; count: number; records: Listed[] };
    expect([report.format, report.count]).toEqual(["sqlite", 2]);
    expect(report.records.map((record) => record.id).sort()).toEqual([...ids].sort());
    const acme = report.records.find((record) => record.id === ids[0]);
    expect(acme).toMatchObject({ orgId: "acme", writes: [{ kind: "record.put", actorUserId: "ada" }] });
    expect(fingerprint(file).sha256).toBe(before.sha256);
    expect(fingerprint(file).size).toBe(before.size);
    // A second run, human output, still changes nothing, and leaves no -wal or -shm file beside the closed database.
    expect((await audit(["--tenancy", "multi-tenant", "--store", file])).text).toContain("(sqlite, read-only)");
    expect(fingerprint(file).sha256).toBe(before.sha256);
    expect(readdirSync(path.dirname(file))).toEqual(["memory.db"]);
  });

  /** Every file in `dir`, by name: its sha256, size and mtime. A new, changed or missing file changes it. */
  const directory = (dir: string) => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, fingerprint(path.join(dir, name))]));
  /** The private copies the audit makes in the temporary directory: none may be left after a run. */
  const leftCopies = () => readdirSync(tmpdir()).filter((name) => name.startsWith("omega-audit-global-copy-"));
  /** Audit `file` twice (--json, then the human listing) and return what it listed and the directory before and after. */
  async function auditUntouched(file: string) {
    const dir = path.dirname(file);
    const before = directory(dir);
    const copiesBefore = leftCopies();
    const report = JSON.parse((await audit(["--tenancy", "multi-tenant", "--store", file, "--json"])).text) as { format: string; records: Listed[] };
    const human = await audit(["--tenancy", "multi-tenant", "--store", file]);
    return { ids: report.records.map((record) => record.id), format: report.format, human: human.text, before, after: directory(dir), leftCopies: leftCopies().filter((name) => !copiesBefore.includes(name)) };
  }

  it("a database a writer still has open: the audit reads its write-ahead log too, and leaves the database, its -wal and its -shm unchanged (sha256 and mtime), with no new file", async () => {
    const file = await scratch("memory.db");
    const writer = await SqliteMemoryStore.open(file);
    try {
      const late = await writer.put(global("acme"), { actor: { userId: "ada" } });
      expect([existsSync(`${file}-wal`), existsSync(`${file}-shm`)]).toEqual([true, true]);
      const run = await auditUntouched(file);
      expect(run.ids).toEqual([late.id]);
      expect(Object.keys(run.before)).toEqual(["memory.db", "memory.db-shm", "memory.db-wal"]);
      expect(run.after).toEqual(run.before);
      expect(run.leftCopies).toEqual([]);
    } finally {
      writer.close();
    }
  });

  /** The files a writer killed while it holds the database leaves: the database, its -wal and its -shm as they are on disk. */
  async function crashLeftovers(withShm: boolean): Promise<{ file: string; id: string }> {
    const live = await scratch("memory.db");
    const writer = await SqliteMemoryStore.open(live);
    try {
      const late = await writer.put(global("acme"), { actor: { userId: "ada" } });
      const dir = path.join(path.dirname(live), withShm ? "crashed" : "wal-only");
      mkdirSync(dir);
      for (const suffix of ["", "-wal", ...(withShm ? ["-shm"] : [])]) copyFileSync(`${live}${suffix}`, path.join(dir, `memory.db${suffix}`));
      return { file: path.join(dir, "memory.db"), id: late.id };
    } finally {
      writer.close();
    }
  }

  it("a crashed writer's leftovers (database, -wal and -shm, no writer): listed, and all three unchanged (sha256 and mtime), with no new file", async () => {
    const { file, id } = await crashLeftovers(true);
    const run = await auditUntouched(file);
    expect(run.ids).toEqual([id]);
    expect(Object.keys(run.before)).toEqual(["memory.db", "memory.db-shm", "memory.db-wal"]);
    expect(run.after).toEqual(run.before);
    expect(run.leftCopies).toEqual([]);
  });

  it("a -wal alone beside the database: listed, both unchanged (sha256 and mtime), and no -shm (or any other file) created", async () => {
    const { file, id } = await crashLeftovers(false);
    const run = await auditUntouched(file);
    expect(run.ids).toEqual([id]);
    expect(Object.keys(run.before)).toEqual(["memory.db", "memory.db-wal"]);
    expect(run.after).toEqual(run.before);
    expect(run.leftCopies).toEqual([]);
  });

  it("the private copy is opened read-only too, and its close deletes it", async () => {
    const { file } = await crashLeftovers(true);
    const before = directory(path.dirname(file));
    const copiesBefore = leftCopies();
    const db = await openMemoryDatabaseReadOnly(file);
    const copies = leftCopies().filter((name) => !copiesBefore.includes(name));
    try {
      expect(copies).toHaveLength(1);
      expect(() => db.exec("CREATE TABLE audit_probe (x INTEGER)")).toThrow(/readonly|read-only/i);
      expect(db.prepare("SELECT COUNT(*) AS n FROM omega_memory WHERE scope = 'global'").all()).toEqual([{ n: 1 }]);
    } finally {
      await db.close();
    }
    expect(leftCopies().filter((name) => copies.includes(name))).toEqual([]);
    expect(directory(path.dirname(file))).toEqual(before);
  });

  it("opens the database read-only: a write through its connection fails, and the file is unchanged", async () => {
    const { file } = await seeded();
    const before = fingerprint(file);
    const db = await openMemoryDatabaseReadOnly(file);
    try {
      expect(() => db.exec("CREATE TABLE audit_probe (x INTEGER)")).toThrow(/readonly|read-only/i);
      expect(() => db.exec("DELETE FROM omega_memory")).toThrow(/readonly|read-only/i);
      expect(db.prepare("SELECT COUNT(*) AS n FROM omega_memory WHERE scope = 'global'").all()).toEqual([{ n: 2 }]);
    } finally {
      db.close();
    }
    expect(fingerprint(file).sha256).toBe(before.sha256);
  });

  it("refuses a SQLite file that is not an Omega memory database, writing nothing", async () => {
    const file = await scratch("other.db");
    const { DatabaseSync } = (await import("node:sqlite" as string)) as { DatabaseSync: new (file: string) => { exec(sql: string): void; close(): void } };
    const other = new DatabaseSync(file);
    other.exec("CREATE TABLE notes (x TEXT)");
    other.close();
    const before = fingerprint(file);
    await expect(audit(["--tenancy", "multi-tenant", "--store", file])).rejects.toThrow(/not an Omega memory database/);
    expect(fingerprint(file).sha256).toBe(before.sha256);
  });
});
