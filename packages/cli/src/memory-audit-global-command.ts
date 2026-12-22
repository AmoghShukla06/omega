/**
 * `omega memory audit-global`: a read-only review of the `global` records a store several organizations share already holds
 * (S4b, ruling 58(a) of the release-line lead, 2026-10-22). Every organization reads a `global` record. Since the ruling a
 * `multi-tenant` store's `put` writes none, whatever `orgId` it names, so new ones are the platform administrator's (a
 * restore, a portable import, a driver's `putExact`); one written before it may be any tenant's. This lists each one with its
 * id, its `orgId` if it names one, when it was created, and what the store recorded about its writer: the operation log's
 * `record.put` entries for it (actor, and a portable import's provenance), the `snapshot.restore` entries that name it, and
 * the record's own provenance header. The store file records no tenancy, so the operator states it: `--tenancy multi-tenant`.
 *
 * It never writes to the store or its directory. A JSON memory file is read as `FileMemoryStore` reads it. A SQLite memory
 * database (the core `SqliteMemoryStore` file, told by its header) is opened read-only (`node:sqlite`, `readOnly: true`), with
 * no pragma or schema step, in place when it is closed and as a private copy when a writer has it open or left it: see
 * {@link openMemoryDatabaseReadOnly}. A path with no file is refused, not created.
 */
import { access, copyFile, mkdtemp, open as openFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FileMemoryStore, readMemoryProvenance, type JsonObject, type JsonValue, type MemoryOperation, type MemoryRecord } from "@omega/core";
import { requestsHelp } from "./cli-command-help.js";
import { MEMORY_AUDIT_GLOBAL_USAGE } from "./memory-audit-global-usage.js";
import type { MemoryCommandIo } from "./memory-command.js";

const DEFAULT_STORE = ".omega/memory.json";
const SQLITE_HEADER = "SQLite format 3\u0000";
const USAGE = `Usage:
  ${MEMORY_AUDIT_GLOBAL_USAGE}

Lists, read-only, the global records a multi-tenant store holds: each one's id, orgId (if it names one), created time,
and what the store recorded about its writer (record.put and snapshot.restore entries, and its provenance header).
Every organization reads a global record. Multi-tenant put rejects global writes; review existing records, including
administrator restores and imports. --store is a JSON memory file (the default ${DEFAULT_STORE}) or a SQLite memory database, opened read-only
(as a private copy when a -wal or -shm file is beside it). Nothing in the store's directory is written.
`;

/** One write the store recorded for a `global` record. */
export interface MemoryGlobalRecordWrite {
  readonly kind: "record.put" | "snapshot.restore";
  readonly at: string;
  readonly actorUserId?: string;
  readonly actorAgentId?: string;
  /** A `record.put` entry's metadata, such as a portable import's `portableImport` provenance. */
  readonly metadata?: JsonObject;
}

/** One `global` record, as the audit lists it. */
export interface MemoryGlobalRecordAudit {
  readonly id: string;
  /** The record's `orgId` as stored, when it has one (absent or `null` is left out). */
  readonly orgId?: JsonValue;
  readonly createdAt: string;
  readonly writes: readonly MemoryGlobalRecordWrite[];
  /** The record's provenance header (`metadata.provenance`), when it carries a valid one. */
  readonly provenance?: JsonObject;
}

/** What one read of a store yields: its `global` records and the operation-log entries that can name a writer. */
interface StoreRead {
  readonly format: "json" | "sqlite";
  readonly records: readonly MemoryRecord[];
  readonly operations: readonly MemoryOperation[];
}

/**
 * The connection the audit reads a SQLite memory database through: the read-only subset of `node:sqlite`'s `DatabaseSync`.
 * `close` also deletes the private copy the connection reads, when there is one.
 */
export interface MemoryAuditDatabase {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  exec(sql: string): void;
  close(): void | Promise<void>;
}

export async function memoryAuditGlobalCommand(args: string[], io: MemoryCommandIo): Promise<number> {
  if (requestsHelp(args)) {
    io.stdout.write(USAGE);
    return 0;
  }
  const { store, json } = auditArgs(args);
  const read = await readStore(store);
  const audits = read.records.map((record) => auditRecord(record, read.operations));
  if (json) {
    io.stdout.write(`${JSON.stringify({ store, format: read.format, tenancy: "multi-tenant", readOnly: true, count: audits.length, records: audits }, null, 2)}\n`);
    return 0;
  }
  const lines = [
    `omega memory audit-global: ${audits.length} global record${audits.length === 1 ? "" : "s"} in ${store} (${read.format}, read-only). ` +
      "Every organization reads each one. Multi-tenant put rejects global writes; administrator restores and imports may add them."
  ];
  for (const audit of audits) {
    const org = audit.orgId === undefined ? "no orgId" : `orgId ${JSON.stringify(audit.orgId)}`;
    const writes = audit.writes.length === 0 ? "writer not recorded" : audit.writes.map(describeWrite).join("; ");
    const source = audit.provenance !== undefined ? `, provenance ${String(audit.provenance["source"])}` : "";
    lines.push(`  ${audit.id}  ${org}  created ${audit.createdAt}  ${writes}${source}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** `--tenancy multi-tenant` (required, once), `--store <path>` (once), `--json`; anything else is refused. */
function auditArgs(args: readonly string[]): { readonly store: string; readonly json: boolean } {
  const tenancies: string[] = [];
  const stores: string[] = [];
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--tenancy" || arg === "--store") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--") || value.length === 0) throw new Error(`omega memory audit-global: ${arg} needs a value.`);
      (arg === "--tenancy" ? tenancies : stores).push(value);
      index += 1;
      continue;
    }
    throw new Error(`omega memory audit-global takes --tenancy, --store and --json, not ${arg}. Usage: ${MEMORY_AUDIT_GLOBAL_USAGE}`);
  }
  for (const [flag, values] of [["--tenancy", tenancies], ["--store", stores]] as const) {
    if (new Set(values).size > 1) throw new Error(`omega memory audit-global reads one ${flag}: it was given two different values.`);
  }
  if (tenancies[0] !== "multi-tenant") {
    throw new Error(
      "omega memory audit-global reviews the global records of a store several organizations share: pass --tenancy multi-tenant" +
        (tenancies[0] === undefined ? "." : `, not ${tenancies[0]}.`) +
        " In a single-org store a global record is the administrator's; omega memory list --scope global lists them."
    );
  }
  return { store: stores[0] ?? DEFAULT_STORE, json };
}

async function readStore(file: string): Promise<StoreRead> {
  const header = await fileHeader(file);
  if (header === undefined) throw noReadRefusal(new Error(`omega memory audit-global: no memory store at ${file}; nothing was read.`));
  if (header === SQLITE_HEADER) {
    const db = await openMemoryDatabaseReadOnly(file);
    try {
      return { format: "sqlite", ...readSqliteGlobals(db) };
    } finally {
      await db.close();
    }
  }
  const store = openMemoryFile(file);
  const records = await store.list("global", { allTenants: true });
  return { format: "json", records, operations: await store.listOperations() };
}

/** The file's first 16 bytes as Latin-1, or `undefined` when there is no file. Read through a read-only handle. */
async function fileHeader(file: string): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof openFile>>;
  try {
    handle = await openFile(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, 16, 0);
    return buffer.subarray(0, bytesRead).toString("latin1");
  } finally {
    await handle.close();
  }
}

/**
 * Open a core `SqliteMemoryStore` database read-only (`node:sqlite`, `readOnly: true`), with no pragma or schema step, so a
 * write through the connection fails with SQLite's read-only error. A closed database (no `-wal` or `-shm` file beside it) is
 * opened in place, `immutable=1`: SQLite then takes no lock and creates no file, so nothing in its directory changes. One a
 * writer has open, or left behind when it stopped (a `-wal` or `-shm` file is there), is not opened in place: a reader there
 * would record its read position in the `-shm` index, or create that file. The database and its `-wal` and `-shm` files are
 * copied into a private temporary directory, and the copy is read, through its write-ahead log, so the last writes are listed
 * too; `close` deletes the copy. A file that changes while it is copied is copied again (three tries, then an error).
 */
export async function openMemoryDatabaseReadOnly(file: string): Promise<MemoryAuditDatabase> {
  const moduleName = "node:sqlite";
  const sqlite = (await import(moduleName)) as { DatabaseSync: new (path: string | URL, options: { readOnly: boolean; timeout: number }) => MemoryAuditDatabase };
  const beside = async (suffix: string) => access(`${file}${suffix}`).then(() => true, () => false);
  const companions = [(await beside("-wal")) ? "-wal" : "", (await beside("-shm")) ? "-shm" : ""].filter(Boolean);
  if (companions.length === 0) {
    const closed = pathToFileURL(path.resolve(file));
    closed.searchParams.set("immutable", "1");
    return new sqlite.DatabaseSync(closed, { readOnly: true, timeout: 5_000 });
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-global-copy-"));
  try {
    const copy = path.join(dir, "memory.db");
    await copyStoreFiles(file, copy, companions);
    const db = new sqlite.DatabaseSync(copy, { readOnly: true, timeout: 5_000 });
    return {
      prepare: (sql) => db.prepare(sql),
      exec: (sql) => db.exec(sql),
      close: async () => {
        try {
          await db.close();
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Copy the database and its `-wal`/`-shm` files to `copy`, again when one of them changed (size or mtime) meanwhile. */
async function copyStoreFiles(file: string, copy: string, companions: readonly string[]): Promise<void> {
  const sources = ["", ...companions];
  const stamp = async () => (await Promise.all(sources.map((suffix) => stat(`${file}${suffix}`).then((s) => `${s.size}:${s.mtimeMs}`, () => "gone")))).join("|");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await stamp();
    for (const suffix of sources) {
      await rm(`${copy}${suffix}`, { force: true });
      await copyFile(`${file}${suffix}`, `${copy}${suffix}`).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" || suffix === "") throw error; // a -wal or -shm the writer removed meanwhile: the stamp differs
      });
    }
    if ((await stamp()) === before) return;
  }
  throw new Error(`omega memory audit-global: ${file} kept changing while it was copied; run it again. Nothing was written to the store.`);
}

function readSqliteGlobals(db: MemoryAuditDatabase): { readonly records: MemoryRecord[]; readonly operations: MemoryOperation[] } {
  let rows: unknown[];
  try {
    rows = db.prepare("SELECT id, org_id, created_at, metadata_json, record_json FROM omega_memory WHERE scope = 'global' ORDER BY created_at ASC, rowid ASC").all();
  } catch (error) {
    throw new Error(`omega memory audit-global: not an Omega memory database (${error instanceof Error ? error.message : String(error)}); nothing was written.`);
  }
  const records = rows.map((row) => sqliteRecord(row as Record<string, unknown>));
  const operations = db
    .prepare("SELECT kind, created_at, actor_agent_id, actor_user_id, memory_id, metadata_json FROM omega_memory_operations WHERE kind IN ('record.put', 'snapshot.restore') ORDER BY created_at ASC, rowid ASC")
    .all()
    .map((row) => sqliteOperation(row as Record<string, unknown>));
  return { records, operations };
}

/** A row as the store reads it: the verbatim `record_json` when it parses, else the columns. */
function sqliteRecord(row: Record<string, unknown>): MemoryRecord {
  const verbatim = typeof row["record_json"] === "string" ? parseObject(row["record_json"]) : undefined;
  if (verbatim !== undefined && typeof verbatim["id"] === "string") return verbatim as unknown as MemoryRecord;
  const metadata = typeof row["metadata_json"] === "string" ? parseObject(row["metadata_json"]) : undefined;
  return {
    id: String(row["id"]),
    scope: "global",
    ...(typeof row["org_id"] === "string" ? { orgId: row["org_id"] } : {}),
    createdAt: String(row["created_at"]),
    ...(metadata !== undefined ? { metadata } : {})
  } as unknown as MemoryRecord;
}

function sqliteOperation(row: Record<string, unknown>): MemoryOperation {
  const metadata = typeof row["metadata_json"] === "string" ? parseObject(row["metadata_json"]) : undefined;
  const text = (key: string) => (typeof row[key] === "string" ? (row[key] as string) : undefined);
  return {
    kind: String(row["kind"]),
    createdAt: String(row["created_at"]),
    ...(text("actor_agent_id") !== undefined ? { actorAgentId: text("actor_agent_id") } : {}),
    ...(text("actor_user_id") !== undefined ? { actorUserId: text("actor_user_id") } : {}),
    ...(text("memory_id") !== undefined ? { memoryId: text("memory_id") } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  } as unknown as MemoryOperation;
}

function parseObject(text: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
  } catch {
    return undefined;
  }
}

/** One record's audit: its own fields, the `record.put` entries about it, and the `snapshot.restore` entries naming it. */
function auditRecord(record: MemoryRecord, operations: readonly MemoryOperation[]): MemoryGlobalRecordAudit {
  const orgId = (record as { readonly orgId?: unknown }).orgId;
  const writes = operations.flatMap((entry): MemoryGlobalRecordWrite[] => {
    const named = entry.kind === "record.put" ? entry.memoryId === record.id : entry.kind === "snapshot.restore" && restoreNames(entry, record.id);
    if (!named) return [];
    return [{
      kind: entry.kind as MemoryGlobalRecordWrite["kind"],
      at: entry.createdAt,
      ...(entry.actorUserId !== undefined ? { actorUserId: entry.actorUserId } : {}),
      ...(entry.actorAgentId !== undefined ? { actorAgentId: entry.actorAgentId } : {}),
      ...(entry.kind === "record.put" && entry.metadata !== undefined ? { metadata: entry.metadata } : {})
    }];
  });
  const provenance = readMemoryProvenance(record);
  return {
    id: record.id,
    ...(orgId !== undefined && orgId !== null ? { orgId: orgId as JsonValue } : {}),
    createdAt: record.createdAt,
    writes,
    ...(provenance !== undefined ? { provenance: provenance as unknown as JsonObject } : {})
  };
}

/** Whether a `snapshot.restore` entry names `id` among the `global` records it restored (`metadata.globalRecordIds`). */
function restoreNames(entry: MemoryOperation, id: string): boolean {
  const ids = entry.metadata?.["globalRecordIds"];
  return Array.isArray(ids) && ids.includes(id);
}

function describeWrite(write: MemoryGlobalRecordWrite): string {
  const actor = [write.actorUserId !== undefined ? `user ${write.actorUserId}` : "", write.actorAgentId !== undefined ? `agent ${write.actorAgentId}` : ""].filter(Boolean).join(", ");
  const how = write.kind === "snapshot.restore" ? "restored" : write.metadata?.["portableImport"] !== undefined ? "imported" : "put";
  return `${how} at ${write.at}${actor !== "" ? ` by ${actor}` : ""}`;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { noReadRefusal } from "./environment-variable-name.js"; import { openMemoryFile } from "./project-memory-store.js";
