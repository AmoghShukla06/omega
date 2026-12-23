/**
 * SQLite persistence backend for durable society schedulers.
 *
 * One DB stores all society ledgers and latest live snapshots. The scheduler still owns legal
 * transitions, event sequencing, and snapshot shape; this store only persists already-created events
 * plus the matching scheduler snapshot in one transaction.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import {
  OMEGA_SOCIETY_EVENT_PROTOCOL,
  SOCIETY_SCHEDULER_SCHEMA_VERSION,
  type SocietyEvent,
  type SocietySchedulerSnapshot,
} from "../../harness-os-society-scheduler.js";
import type { SocietyPersistenceStore, SocietyPersistenceSummary } from "./society-persistence.js";

export interface SocietySqliteStoreOptions {
  readonly databasePath: string;
  readonly timeoutMs?: number;
}

export type SocietySqliteStoreErrorCode = "invalid_argument" | "sqlite_unavailable" | "corrupt_store";

export class SocietySqliteStoreError extends Error {
  readonly code: SocietySqliteStoreErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: SocietySqliteStoreErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "SocietySqliteStoreError";
    this.code = code;
    this.details = details;
  }
}

/** Open a synchronous SQLite store for society ledger events and live snapshots. */
export function createSocietySqliteStore(options: SocietySqliteStoreOptions): SocietyPersistenceStore {
  return SocietySqliteStore.open(options);
}

interface SocietySqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SocietySqliteStatement;
  close(): void;
}

interface SocietySqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SocietySqliteModule {
  readonly DatabaseSync: new (databasePath: string, options?: { timeout?: number; defensive?: boolean }) => SocietySqliteDatabase;
}

class SocietySqliteStore implements SocietyPersistenceStore {
  private closed = false;

  private constructor(
    private readonly db: SocietySqliteDatabase,
    private readonly databasePath: string,
  ) {}

  static open(options: SocietySqliteStoreOptions): SocietySqliteStore {
    const databasePath = requireNonEmptyText(options.databasePath, "databasePath");
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    const sqlite = importSocietyNodeSqlite();
    const db = new sqlite.DatabaseSync(databasePath, {
      timeout: options.timeoutMs ?? 5_000,
      defensive: true,
    });
    db.exec("PRAGMA foreign_keys = ON;");
    if (databasePath !== ":memory:") {
      switchToWal(db, "society", options.timeoutMs ?? 5_000);
    }
    setupSocietySchema(db);
    return new SocietySqliteStore(db, databasePath);
  }

  loadSnapshot(societyId: string): SocietySchedulerSnapshot | undefined {
    const id = requireNonEmptyText(societyId, "societyId");
    const row = this.db
      .prepare("SELECT payload_json FROM omega_society_snapshots WHERE society_id = ?")
      .get(id) as { readonly payload_json?: unknown } | undefined;
    if (row === undefined) {
      return undefined;
    }
    const raw = String(row.payload_json ?? "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw this.corrupt("snapshot payload is not valid JSON", { societyId: id });
    }
    if (!isSocietySnapshot(parsed, id)) {
      throw this.corrupt("snapshot payload is not a well-formed SocietySchedulerSnapshot", { societyId: id });
    }
    return parsed;
  }

  loadLedger(societyId: string): readonly SocietyEvent[] {
    const id = requireNonEmptyText(societyId, "societyId");
    const rows = this.db
      .prepare("SELECT event_seq, payload_json FROM omega_society_events WHERE society_id = ? ORDER BY event_seq ASC")
      .all(id) as readonly { readonly event_seq?: unknown; readonly payload_json?: unknown }[];
    const events: SocietyEvent[] = [];
    for (const [index, row] of rows.entries()) {
      const raw = String(row.payload_json ?? "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw this.corrupt("event payload is not valid JSON", { societyId: id, rowIndex: index, eventSeq: row.event_seq });
      }
      if (!isSocietyEvent(parsed, id)) {
        throw this.corrupt("event payload is not a well-formed SocietyEvent", { societyId: id, rowIndex: index, eventSeq: row.event_seq });
      }
      events.push(parsed);
    }
    return events;
  }

  listSummaries(): readonly SocietyPersistenceSummary[] {
    const rows = this.db.prepare(`
      SELECT
        e.society_id AS society_id,
        COUNT(*) AS events,
        (
          SELECT last.event_at
          FROM omega_society_events last
          WHERE last.society_id = e.society_id
          ORDER BY last.event_seq DESC
          LIMIT 1
        ) AS last_event_at
      FROM omega_society_events e
      GROUP BY e.society_id
      ORDER BY e.society_id ASC
    `).all() as readonly {
      readonly society_id?: unknown;
      readonly events?: unknown;
      readonly last_event_at?: unknown;
    }[];
    return rows.flatMap((row) => {
      if (typeof row.society_id !== "string" || row.society_id.length === 0) {
        return [];
      }
      const events = Number(row.events ?? 0);
      if (!Number.isInteger(events) || events <= 0) {
        return [];
      }
      const lastEventAt = typeof row.last_event_at === "string" ? row.last_event_at : undefined;
      return [{ id: row.society_id, events, ...(lastEventAt !== undefined ? { lastEventAt } : {}) }];
    });
  }

  persist(societyId: string, events: readonly SocietyEvent[], snapshot: SocietySchedulerSnapshot): void {
    const id = requireNonEmptyText(societyId, "societyId");
    if (!isSocietySnapshot(snapshot, id)) {
      throw new SocietySqliteStoreError("invalid_argument", "snapshot must match the target society id.", { societyId: id });
    }
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const insertEvent = this.db.prepare(`
        INSERT INTO omega_society_events (
          society_id,
          event_seq,
          event_id,
          event_kind,
          schedule_action,
          event_at,
          sender_id,
          payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const event of events) {
        if (!isSocietyEvent(event, id) || event.seq === undefined) {
          throw new SocietySqliteStoreError("invalid_argument", "events must be ledger-recorded SocietyEvent rows for the target society.", {
            societyId: id,
            eventId: typeof event === "object" && event !== null ? String((event as { readonly id?: unknown }).id ?? "") : "",
          });
        }
        insertEvent.run(
          id,
          event.seq,
          event.id,
          event.kind,
          sqliteNullableText(event.scheduleAction),
          event.at,
          event.sender.id,
          JSON.stringify(event),
        );
      }
      const maxSeq = snapshot.ledger.reduce((max, event) => Math.max(max, event.seq ?? -1), -1);
      this.db.prepare(`
        INSERT INTO omega_society_snapshots (
          society_id,
          updated_at,
          max_event_seq,
          payload_json
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(society_id) DO UPDATE SET
          updated_at = excluded.updated_at,
          max_event_seq = excluded.max_event_seq,
          payload_json = excluded.payload_json
      `).run(id, snapshot.generatedAt, maxSeq, JSON.stringify(snapshot));
      this.db.exec("COMMIT;");
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* SQLite already ended it: a full disk, an I/O error. The first error is the one to report. */ }
      throw error;
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }

  private corrupt(reason: string, details?: Readonly<Record<string, unknown>>): SocietySqliteStoreError {
    return new SocietySqliteStoreError(
      "corrupt_store",
      `Society SQLite store ${this.databasePath} is corrupt: ${reason}.`,
      { databasePath: this.databasePath, ...(details ?? {}) },
    );
  }
}

function setupSocietySchema(db: SocietySqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_society_events (
      row_seq INTEGER PRIMARY KEY,
      society_id TEXT NOT NULL,
      event_seq INTEGER NOT NULL,
      event_id TEXT NOT NULL,
      event_kind TEXT NOT NULL,
      schedule_action TEXT,
      event_at TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      UNIQUE(society_id, event_seq),
      UNIQUE(society_id, event_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS omega_society_snapshots (
      society_id TEXT PRIMARY KEY,
      updated_at TEXT NOT NULL,
      max_event_seq INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_society_events_society_idx ON omega_society_events(society_id);
    CREATE INDEX IF NOT EXISTS omega_society_events_kind_idx ON omega_society_events(event_kind);
    CREATE INDEX IF NOT EXISTS omega_society_events_at_idx ON omega_society_events(event_at);
    CREATE INDEX IF NOT EXISTS omega_society_events_action_idx ON omega_society_events(schedule_action);
    CREATE INDEX IF NOT EXISTS omega_society_events_sender_idx ON omega_society_events(sender_id);
  `);
}

function isSocietyEvent(value: unknown, societyId: string): value is SocietyEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const sender = record.sender;
  return (
    record.protocol === OMEGA_SOCIETY_EVENT_PROTOCOL &&
    record.schemaVersion === SOCIETY_SCHEDULER_SCHEMA_VERSION &&
    typeof record.id === "string" &&
    (record.seq === undefined || (typeof record.seq === "number" && Number.isInteger(record.seq) && record.seq >= 0)) &&
    typeof record.kind === "string" &&
    record.societyId === societyId &&
    typeof record.summary === "string" &&
    typeof record.at === "string" &&
    typeof sender === "object" &&
    sender !== null &&
    !Array.isArray(sender) &&
    typeof (sender as Record<string, unknown>).id === "string"
  );
}

function isSocietySnapshot(value: unknown, societyId: string): value is SocietySchedulerSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.protocol === OMEGA_SOCIETY_EVENT_PROTOCOL &&
    record.schemaVersion === SOCIETY_SCHEDULER_SCHEMA_VERSION &&
    record.societyId === societyId &&
    typeof record.generatedAt === "string" &&
    Array.isArray(record.members) &&
    Array.isArray(record.assignments) &&
    Array.isArray(record.commitments) &&
    Array.isArray(record.ledger) &&
    record.ledger.every((event) => isSocietyEvent(event, societyId))
  );
}

function importSocietyNodeSqlite(): SocietySqliteModule {
  const require = createRequire(import.meta.url);
  try {
    return require("node:sqlite") as SocietySqliteModule;
  } catch (error) {
    throw new SocietySqliteStoreError(
      "sqlite_unavailable",
      `SQLite society stores require Node's node:sqlite module. Cause: ${errorSummary(error)}`,
    );
  }
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new SocietySqliteStoreError("invalid_argument", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function sqliteNullableText(value: string | undefined): string | null {
  return value ?? null;
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Imported last (imports are hoisted): docs and pins name lines of this file by number.
import { switchToWal } from "../../sqlite-wal.js";
