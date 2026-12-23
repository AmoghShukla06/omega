// Studio's connection to the file shared with core's audit store. It reads rows in storage (rowid) order, inserts
// reserved receipts under its writer lock, and reads the chain's head: the row count and newest receipt's hash. A trigger
// writes the head inside the same transaction as each row core inserts, so the head can never lag an append, and a
// row removed from the end, or anywhere, leaves the stored rows disagreeing with it. Both are put back, as Studio
// writes them, when the file is opened and before every append (`ensureHeadSchema`), whatever replaced or removed
// them: SQLite names are case-insensitive, so anything named like either in any case is theirs to replace, and the
// file is Studio's alone, so any other trigger on its two tables is dropped. An edit of those objects never stops
// receipting; an edit of the rest of the schema (the log table itself, its constraints or indexes) is outside what
// Studio repairs. Nothing here decides what a break is (`receipt-verify.ts` does).

import { makeEntry, type OmegaOperationAuthorization } from "@omega/core";
import type { StudioReceipt } from "@omega/studio-protocol";
import { explainLockedStore, openStudioSqlite, sqliteTransaction, sqliteWrite, type SqliteConnection } from "../store/sqlite.js";
import type { StudioReceiptRow } from "./receipt-chain.js";
import { checkReceiptChain, type StudioReceiptHead, type StudioReceiptPlace } from "./receipt-verify.js";

// Keep both statements' text as it is: `ensureHeadSchema` compares it with what each file stores, so any edit (even
// whitespace) makes every existing head look replaced, and its first append rebuilds the head and starts a new segment.
const HEAD_TABLE = `CREATE TABLE IF NOT EXISTS studio_receipt_head (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  height INTEGER NOT NULL,
  last_hash TEXT
) STRICT;`;

// Upsert, so the head comes back (anchored at the rows as they are) with the first append after it went missing.
const HEAD_TRIGGER = `CREATE TRIGGER IF NOT EXISTS studio_receipt_head_on_append AFTER INSERT ON omega_audit_log BEGIN
  INSERT INTO studio_receipt_head (id, height, last_hash)
  VALUES (1, (SELECT COUNT(*) FROM omega_audit_log), json_extract(NEW.authorization_json, '$.metadata.studioReceipt.hash'))
  ON CONFLICT(id) DO UPDATE SET height = excluded.height, last_hash = excluded.last_hash;
END;`;

/** What `sqlite_master` keeps of each statement: without `IF NOT EXISTS` and the closing semicolon. */
const stored = (statement: string): string => statement.replace(" IF NOT EXISTS", "").replace(/;\s*$/, "");
const HEAD_COLUMNS = JSON.stringify([["id", "INTEGER", 0, 1], ["height", "INTEGER", 1, 0], ["last_hash", "TEXT", 0, 0]]);
const DROP: Readonly<Record<string, string>> = { table: "TABLE", view: "VIEW", index: "INDEX", trigger: "TRIGGER" };

const NEWEST_HASH = `SELECT CASE WHEN json_valid(authorization_json) THEN json_extract(authorization_json, '$.metadata.studioReceipt.hash') END AS hash
  FROM omega_audit_log ORDER BY rowid DESC LIMIT 1`;

/** The exact three columns core would persist for an authorization. */
export interface SealedAuditRow { readonly entryId: string; readonly recordedAt: string; readonly authorizationJson: string }

export class StudioAuditFile {
  private constructor(private readonly db: SqliteConnection) {}

  /**
   * Opens Studio's connection to an audit file core has already opened (so its table exists) and makes sure the
   * head table and its trigger exist. Only an empty log gets a head here (0 rows, no hash). A log with rows and no
   * head (its head deleted or dropped, or written before the head existed) keeps it missing: verify reports that as a
   * break, and the next append, which starts a new segment, writes the head again.
   */
  static async open(location: string, storeSuffix?: string): Promise<StudioAuditFile> {
    const db = await openStudioSqlite(location);
    try {
      sqliteTransaction(db, () => {
        if (location === ":memory:") db.exec("CREATE TABLE omega_audit_log (entry_id TEXT PRIMARY KEY, recorded_at TEXT NOT NULL, authorization_json TEXT NOT NULL) STRICT");
        if (storeSuffix !== undefined && location !== ":memory:") {
          // runs.db and runs.sqlite historically resolve to the same audit name but cannot share a writer lock.
          db.exec("CREATE TABLE IF NOT EXISTS studio_receipt_owner (id INTEGER PRIMARY KEY CHECK(id=1), suffix TEXT NOT NULL)");
          db.prepare("INSERT OR IGNORE INTO studio_receipt_owner VALUES (1, ?)").run(storeSuffix);
          if (db.prepare("SELECT suffix FROM studio_receipt_owner WHERE id=1").get()?.suffix !== storeSuffix) throw new Error("Audit file belongs to another dev store; use a separate directory");
        }
        repairHeadSchema(db);
        const count = Number(db.prepare("SELECT COUNT(*) AS n FROM omega_audit_log").get()?.n ?? 0);
        if (count === 0) db.exec("INSERT INTO studio_receipt_head (id, height, last_hash) VALUES (1, 0, NULL) ON CONFLICT(id) DO NOTHING;");
      });
    } catch (error) { db.close(); throw explainLockedStore(error, location); }
    return new StudioAuditFile(db);
  }

  /** Inserts the sealed bytes; the head trigger runs with the insert. */
  insert({ entryId, recordedAt, authorizationJson }: SealedAuditRow): { entryId: string } {
    this.db.prepare("INSERT INTO omega_audit_log (entry_id, recorded_at, authorization_json) VALUES (?, ?, ?)").run(entryId, recordedAt, authorizationJson);
    return { entryId };
  }

  /**
   * Compare, verify placement and append under one audit writer lock. Only this row's identity or placement
   * disagreeing with the stored chain returns false (permanent); every storage error, a constraint included, throws
   * (retryable), whichever path delivers.
   */
  deliver(row: SealedAuditRow, receipt: StudioReceipt): boolean {
    const invalid = Symbol("inconsistent sealed deletion");
    try {
      return sqliteTransaction(this.db, () => {
        const matches = this.db.prepare(`SELECT entry_id = ? AND recorded_at = ? AND authorization_json = ? AS exact FROM omega_audit_log
          WHERE entry_id = ? OR CASE WHEN json_valid(authorization_json) THEN
            json_extract(authorization_json, '$.metadata.studioReceipt.id') = ? OR json_extract(authorization_json, '$.authorizationId') = ? END`)
          .all(row.entryId, row.recordedAt, row.authorizationJson, row.entryId, receipt.id, receipt.id);
        if (matches.length && !(matches.length === 1 && matches[0]!.exact === 1)) return false;
        repairHeadSchema(this.db);
        const rows = this.rows();
        const index = matches.length ? rows.findIndex(r => r.entryId === row.entryId) : rows.length;
        if (index < 0 || makeEntry(JSON.parse(row.authorizationJson) as OmegaOperationAuthorization, index, { recordedAt: row.recordedAt }).entryId !== row.entryId) return false;
        if (!matches.length) {
          const { next } = checkReceiptChain(rows, this.head(true), receipt.at);
          if (receipt.segment !== next.segment || receipt.previousHash !== next.previousHash ||
              (next.opens === null ? receipt.seq !== next.seq || receipt.opens !== null :
                receipt.seq < next.seq || receipt.opens?.afterSeq !== next.opens.afterSeq || receipt.opens.reason !== next.opens.reason)) return false;
          this.insert(row);
        }
        // Verify through THIS row, not a later tail or an already-broken prior segment. On a lost acknowledgement
        // the exact row may already be in the middle. Never cache or complete a row at an invalid chain position.
        const persisted = matches.length ? rows : this.rows();
        const prefix = persisted.slice(0, index + 1);
        const { next } = checkReceiptChain(prefix, prefix.length === persisted.length ? this.head(true) : undefined, receipt.at);
        if (prefix[index]?.entryId !== row.entryId || next.previousHash !== receipt.hash || next.seq !== receipt.seq + 1 || next.segment !== receipt.segment) throw invalid;
        return true;
      });
    } catch (error) {
      if (error === invalid) return false; // sqliteTransaction rolled back the tentative insert and its head.
      throw error;
    }
  }

  /** Serializes an identity check and insert with writers on other connections to this audit file. */
  withWriter<T>(write: () => T): T { return sqliteTransaction(this.db, write); }

  /** Every stored row in storage order, or just the rows carrying `id` in either copy of the receipt identity. */
  rows(id?: string): StudioReceiptRow[] {
    const select = "SELECT entry_id, authorization_json FROM omega_audit_log";
    const rows = id === undefined ? this.db.prepare(`${select} ORDER BY rowid ASC`).all()
      : this.db.prepare(`${select} WHERE CASE WHEN json_valid(authorization_json) THEN
        json_extract(authorization_json, '$.metadata.studioReceipt.id') = ? OR json_extract(authorization_json, '$.authorizationId') = ? END`).all(id, id);
    return rows.map((row): StudioReceiptRow => {
      const entryId = String(row.entry_id);
      try {
        const authorization: unknown = JSON.parse(String(row.authorization_json));
        if (typeof authorization !== "object" || authorization === null || Array.isArray(authorization)) {
          return { entryId, unreadable: "its audit record is not an authorization" };
        }
        return { entryId, authorization: authorization as OmegaOperationAuthorization };
      } catch (error) {
        return { entryId, unreadable: error instanceof Error ? error.message : String(error) };
      }
    });
  }

  /** The stored head, or null when it is missing or not a head. */
  head(strict = false): StudioReceiptHead | null {
    try {
      const row = this.db.prepare("SELECT height, last_hash FROM studio_receipt_head WHERE id = 1").get();
      if (row === undefined) return null;
      const height = Number(row.height);
      const lastHash = row.last_hash === null ? null : typeof row.last_hash === "string" ? row.last_hash : undefined;
      return Number.isSafeInteger(height) && height >= 0 && lastHash !== undefined ? { height, lastHash } : null;
    } catch (error) { if (strict) throw error; return null; }
  }

  /**
   * Puts the head table and its trigger back as Studio writes them when either is missing or is not what Studio
   * wrote (another table, a view or an index under its name in any case, a trigger that does something else), drops
   * any other trigger on the log or the head, and says whether it had to. Called before every append, so core's
   * insert can always write the head; it changes the schema only when something is wrong. A head table put back is
   * empty: the walk then finds no head and starts a new segment, which writes it again.
   */
  ensureHeadSchema(): boolean {
    if (headSchema(this.db).holds) return false;
    return sqliteWrite(this.db, () => repairHeadSchema(this.db));
  }

  /**
   * Whether the stored end of the chain is still where this process left it: the head is there, the file holds as
   * many rows as it says with its newest hash, and that is the hash `next` links to. A cheap check before each
   * append; when it fails, the caller walks the chain again.
   */
  endIsWhereLeft(next: StudioReceiptPlace): boolean {
    const head = this.head();
    const count = Number(this.db.prepare("SELECT COUNT(*) AS n FROM omega_audit_log").get()?.n ?? 0);
    const newest = count === 0 ? null : this.db.prepare(NEWEST_HASH).get()?.hash;
    return head !== null && head.height === count && newest === head.lastHash && (next.opens !== null || next.previousHash === head.lastHash);
  }

  close(): void { this.db.close(); }
}

/** A schema object that bears on the head: the one holding the head table's or the trigger's name, or a trigger on either table. */
interface SchemaObject { readonly type: string; readonly name: string; readonly target: string; readonly sql: unknown }

// Tables, views and indexes share one namespace and triggers another (a trigger named like the head table blocks
// nothing). Names are compared with lower(): SQLite folds only ASCII case in names, and so does lower() without ICU.
const HEAD_OBJECTS = `SELECT type, name, tbl_name AS target, sql FROM sqlite_master
  WHERE (type <> 'trigger' AND lower(name) = 'studio_receipt_head')
     OR (type = 'trigger' AND (lower(name) = 'studio_receipt_head_on_append' OR lower(tbl_name) IN ('omega_audit_log', 'studio_receipt_head')))`;

/**
 * Whether the head table and trigger are exactly what Studio writes, and the objects to drop when they are not: one
 * holding either name in any case that is not Studio's (a table of another shape, a view, an index, another trigger),
 * and every trigger on either table that Studio did not write. Triggers come first: dropping a table drops its own.
 */
function headSchema(db: SqliteConnection): { readonly holds: boolean; readonly drop: readonly SchemaObject[] } {
  const objects = db.prepare(HEAD_OBJECTS).all().map((row): SchemaObject =>
    ({ type: String(row.type), name: String(row.name), target: String(row.target), sql: row.sql }));
  const columns = JSON.stringify(db.prepare("PRAGMA table_info(studio_receipt_head)").all()
    .map((column) => [column.name, column.type, Number(column.notnull), Number(column.pk)]));
  const ours = (object: SchemaObject): boolean => object.type === "table"
    ? object.name === "studio_receipt_head" && object.sql === stored(HEAD_TABLE) && columns === HEAD_COLUMNS
    : object.type === "trigger" && object.name === "studio_receipt_head_on_append" && object.target === "omega_audit_log"
      && object.sql === stored(HEAD_TRIGGER);
  const drop = objects.filter((object) => !ours(object)).sort((a, b) => Number(a.type !== "trigger") - Number(b.type !== "trigger"));
  const holds = drop.length === 0 && objects.filter(ours).length === 2;
  return { holds, drop };
}

/** Makes the head table and trigger exactly Studio's (inside the caller's transaction); true when anything changed. */
function repairHeadSchema(db: SqliteConnection): boolean {
  const { holds, drop } = headSchema(db);
  if (holds) return false;
  for (const object of drop) db.exec(`DROP ${DROP[object.type] ?? "TABLE"} IF EXISTS "${object.name.replaceAll("\"", "\"\"")}"`);
  db.exec(HEAD_TABLE);
  db.exec(HEAD_TRIGGER);
  return true;
}
