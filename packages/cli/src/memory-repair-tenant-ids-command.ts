/**
 * `omega memory repair-tenant-ids`: the administrator's review and repair of the records a store already holds with a scope or
 * tenant id that is not a primitive (S4c round 2). No write path makes one now; a record written before (for example a
 * single-org `put` whose `orgId` was `["acme"]`, as `JSON.parse` gives for a request body) is still in the store, owned by no
 * one: no tenant identity sees, searches or deletes it, and the store's own backup refuses to restore it. Since the S4c polish
 * it also repairs a record whose metadata holds such an id at a position memory code reads (`metadata.supersedes[0]`), which
 * a restore or an import of its export refuses, naming this command.
 *
 * A dry run by default: it lists each such record (its id, its scope and each held field as JSON writes it) and writes
 * nothing. `--set <memoryId>.<field>=<value>` names the string a held field becomes, once per field; with `--set` alone the
 * command checks each one and prints the plan. Only `--apply --actor <userId>` writes: every rewrite is checked first (each
 * named record held, a target for each of its held fields and no other), so one bad `--set` writes nothing; then each record
 * is rewritten in place through the one boundary, as one `record.put` entry in the store's operation log whose
 * `metadata.tenantIdRepair` names each field, what it held and its target, with the actor (`repairMemoryHeldTenantIds`).
 *
 * `--store` is a JSON memory file (the default `.omega/memory.json`) or a core SQLite memory database (told by its header). A
 * dry run reads a JSON file as `FileMemoryStore` reads it (a record the file store cannot load is not listed) and a database
 * read-only (`openMemoryDatabaseReadOnly`), each row's `record_json` as written, so it lists a held row the store cannot load
 * too; `--apply` opens the store and reads records as it loads them, so naming such a row refuses the whole batch ("there is no
 * record <id>"). It changes nothing in the store's directory. A path with no file is refused, not created.
 */
import { open as openFile } from "node:fs/promises";
import {
  FileMemoryStore,
  SqliteMemoryStore,
  repairMemoryHeldTenantIds,
  type MemoryHeldTenantIdRepairReport,
  type MemoryHeldTenantIdTargets,
  type MemoryRecord
} from "@omega/core";
import { requestsHelp } from "./cli-command-help.js";
import { openMemoryDatabaseReadOnly } from "./memory-audit-global-command.js";
import type { MemoryCommandIo } from "./memory-command.js";
import { MEMORY_REPAIR_TENANT_IDS_USAGE } from "./memory-repair-tenant-ids-usage.js"; import { openMemoryFile } from "./project-memory-store.js";

const DEFAULT_STORE = ".omega/memory.json";
const SQLITE_HEADER = "SQLite format 3\u0000";
const NAME = "omega memory repair-tenant-ids";
const USAGE = `Usage:
  ${MEMORY_REPAIR_TENANT_IDS_USAGE}

Lists the records a store holds with a scope or tenant id (orgId, ownerId, workspaceId, agentId, sessionId) that is not a
primitive, such as an orgId of ["acme"] written before S4c: no tenant identity sees, searches or deletes such a record, and
the store's export of it does not restore. It also lists a record whose metadata holds such an id where memory code reads
one (metadata.supersedes[0], metadata.provenance.writerAgentId and the rest of MEMORY_RECORD_METADATA_ID_POSITIONS): a
restore or an import of an export holding it refuses it. A dry run unless --apply: nothing is written.
--set <memoryId>.<field>=<value> names the string a held field becomes (one per held field of a record); with --apply
--actor <userId> each named record is rewritten in place, one audited record.put entry per record
(metadata.tenantIdRepair). --store is a JSON memory file (the default ${DEFAULT_STORE}) or a SQLite memory database; a
dry run opens it read-only and reads each row's record_json as written, so it also lists a row the store cannot load.
`;

interface RepairArgs {
  readonly store: string;
  readonly rewrites: Readonly<Record<string, MemoryHeldTenantIdTargets>> | undefined;
  readonly apply: boolean;
  readonly actor: string | undefined;
  readonly json: boolean;
}

export async function memoryRepairTenantIdsCommand(args: string[], io: MemoryCommandIo): Promise<number> {
  if (requestsHelp(args)) {
    io.stdout.write(USAGE);
    return 0;
  }
  const parsed = repairArgs(args);
  const header = await fileHeader(parsed.store);
  if (header === undefined) throw noReadRefusal(new Error(`${NAME}: no memory store at ${parsed.store}; nothing was read.`));
  const format = header === SQLITE_HEADER ? "sqlite" : "json";
  const options = {
    ...(parsed.rewrites !== undefined ? { rewrites: parsed.rewrites } : {}),
    ...(parsed.apply ? { apply: true, actor: { userId: parsed.actor! } } : {})
  };
  let report: MemoryHeldTenantIdRepairReport;
  if (format === "json") {
    report = await repairMemoryHeldTenantIds(openMemoryFile(parsed.store), options);
  } else if (parsed.apply) {
    const store = await SqliteMemoryStore.open(parsed.store);
    try {
      report = await repairMemoryHeldTenantIds(store, options);
    } finally {
      store.close();
    }
  } else {
    const records = await readSqliteRecords(parsed.store);
    report = await repairMemoryHeldTenantIds({ list: async () => records }, options);
  }
  if (parsed.json) {
    io.stdout.write(`${JSON.stringify({ store: parsed.store, format, ...report }, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(`${describeReport(parsed.store, format, report).join("\n")}\n`);
  return 0;
}

/** `--store <path>` (once), `--set <memoryId>.<field>=<value>` (repeatable), `--apply`, `--actor <userId>`, `--json`. */
function repairArgs(args: readonly string[]): RepairArgs {
  const stores: string[] = [];
  const actors: string[] = [];
  const rewrites: Record<string, Record<string, string>> = {};
  let apply = false;
  let json = false;
  let sets = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json" || arg === "--apply") {
      if (arg === "--json") json = true;
      else apply = true;
      continue;
    }
    if (arg === "--store" || arg === "--actor" || arg === "--set") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--") || value.length === 0) throw new Error(`${NAME}: ${arg} needs a value.`);
      index += 1;
      if (arg === "--store") stores.push(value);
      else if (arg === "--actor") actors.push(value);
      else {
        const [id, field, target] = parseSet(value);
        const targets = (rewrites[id] ??= {});
        if (Object.hasOwn(targets, field) && targets[field] !== target) throw new Error(`${NAME}: --set names ${id}.${field} twice, with two different values.`);
        targets[field] = target;
        sets += 1;
      }
      continue;
    }
    throw new Error(`${NAME} takes --store, --set, --apply, --actor and --json, not ${arg}. Usage: ${MEMORY_REPAIR_TENANT_IDS_USAGE}`);
  }
  for (const [flag, values] of [["--store", stores], ["--actor", actors]] as const) {
    if (new Set(values).size > 1) throw new Error(`${NAME} reads one ${flag}: it was given two different values.`);
  }
  if (apply && sets === 0) throw new Error(`${NAME}: --apply rewrites the records --set names; name each held field's target with --set <memoryId>.<field>=<value>. Nothing was written.`);
  if (apply && actors[0] === undefined) throw new Error(`${NAME}: --apply needs --actor <userId>: each record's audit entry names who repaired it. Nothing was written.`);
  return { store: stores[0] ?? DEFAULT_STORE, rewrites: sets > 0 ? rewrites : undefined, apply, actor: actors[0], json };
}

/**
 * `<memoryId>.<field>=<value>`: the id is everything before the last `.` ahead of the first `=`, or, for a metadata id
 * (`<memoryId>.metadata.supersedes[0]=<value>`, S4c polish), everything before the first `.metadata.`.
 */
function parseSet(value: string): readonly [string, string, string] {
  const eq = value.indexOf("=");
  const left = eq === -1 ? "" : value.slice(0, eq);
  const metadataAt = left.indexOf(".metadata.");
  const dot = metadataAt > 0 ? metadataAt : left.lastIndexOf(".");
  if (eq === -1 || dot <= 0 || dot === left.length - 1) {
    throw new Error(`${NAME}: --set takes <memoryId>.<field>=<value>, such as mem_1.orgId=acme; it was given ${JSON.stringify(value)}.`);
  }
  return [left.slice(0, dot), left.slice(dot + 1), value.slice(eq + 1)];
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
 * Every record of a core SQLite memory database, opened read-only: each row's verbatim `record_json`, as written. That is not
 * always the record the store loads: `SqliteMemoryStore` reads a held `scope` from its column and cannot load a held
 * `workspaceId` (`memoryRowReadable`), so the dry run lists such a row, and `--apply`, which reads through the store, refuses it.
 */
async function readSqliteRecords(file: string): Promise<MemoryRecord[]> {
  const db = await openMemoryDatabaseReadOnly(file);
  try {
    let rows: unknown[];
    try {
      rows = db.prepare("SELECT record_json FROM omega_memory ORDER BY created_at ASC, rowid ASC").all();
    } catch (error) {
      throw new Error(`${NAME}: not an Omega memory database (${error instanceof Error ? error.message : String(error)}); nothing was written.`);
    }
    return rows.flatMap((row) => {
      const text = (row as { readonly record_json?: unknown }).record_json;
      if (typeof text !== "string") return [];
      try {
        const value: unknown = JSON.parse(text);
        return value !== null && typeof value === "object" && !Array.isArray(value) ? [value as MemoryRecord] : [];
      } catch {
        return [];
      }
    });
  } finally {
    await db.close();
  }
}

function describeReport(store: string, format: string, report: MemoryHeldTenantIdRepairReport): string[] {
  const count = report.held.length;
  const lines = [
    `${NAME}: ${count} record${count === 1 ? "" : "s"} in ${store} (${format}) hold${count === 1 ? "s" : ""} a scope, tenant id or metadata id that is not a primitive` +
      (report.dryRun ? "; dry run, nothing was written." : ".")
  ];
  for (const record of report.held) {
    lines.push(`  ${record.id}  scope ${record.scope}  ${record.fields.map((value) => `${value.field} ${value.held}`).join("  ")}`);
  }
  const plan = report.dryRun ? report.planned : report.rewritten;
  for (const item of plan) {
    const changes = item.changes.map((change) => `${change.field} ${change.held} -> ${JSON.stringify(change.to)}`).join(", ");
    lines.push(`  ${report.dryRun ? "would rewrite" : "rewrote"} ${item.id}: ${changes}${item.audit === "operation-log" ? " (record.put entry logged)" : ""}`);
  }
  if (report.dryRun && count > 0) {
    lines.push(
      report.planned.length === 0
        ? "Name the string each held field becomes with --set <memoryId>.<field>=<value>; add --apply --actor <userId> to rewrite (one audited record.put entry per record)."
        : "Add --apply --actor <userId> to rewrite these records (one audited record.put entry per record)."
    );
  }
  return lines;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { noReadRefusal } from "./environment-variable-name.js";
