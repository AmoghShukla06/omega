/**
 * SQLite persistence backend for the durable work queue.
 *
 * The queue owns idempotency, lease validation, scheduling, and replay semantics. This store only
 * persists already-formed `omega-work-queue-event/v0` events and reloads them in append order.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { WorkQueueError } from "./errors.js";
import { isWorkQueueEvent, type WorkQueueLogEvent } from "./events.js";
import type { WorkQueueEventStore } from "./types.js";

export interface WorkQueueSqliteEventStoreOptions {
  readonly databasePath: string;
  readonly timeoutMs?: number;
  /** Logical shard stream filtered within the shared event table. */
  readonly streamId?: string;
}

/** Open a synchronous SQLite store for `omega-work-queue-event/v0` records. */
export function createWorkQueueSqliteEventStore(options: WorkQueueSqliteEventStoreOptions): WorkQueueEventStore {
  return WorkQueueSqliteEventStore.open(options);
}

interface WorkQueueSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): WorkQueueSqliteStatement;
  close(): void;
}

interface WorkQueueSqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface WorkQueueSqliteModule {
  readonly DatabaseSync: new (databasePath: string, options?: { timeout?: number; defensive?: boolean }) => WorkQueueSqliteDatabase;
}

class WorkQueueSqliteEventStore implements WorkQueueEventStore {
  private closed = false;
  private readonly stmtLoadAll: WorkQueueSqliteStatement;
  private readonly stmtLoadAfter: WorkQueueSqliteStatement;
  private readonly stmtInsert: WorkQueueSqliteStatement;

  private constructor(
    private readonly db: WorkQueueSqliteDatabase,
    private readonly databasePath: string,
    private readonly streamId: string
  ) {
    this.stmtLoadAll = db.prepare("SELECT event_seq, payload_json FROM omega_work_queue_events WHERE stream_id = ? ORDER BY event_seq ASC");
    this.stmtLoadAfter = db.prepare("SELECT event_seq, payload_json FROM omega_work_queue_events WHERE stream_id = ? AND event_seq > ? ORDER BY event_seq ASC");
    this.stmtInsert = db.prepare(`
      INSERT INTO omega_work_queue_events (
        stream_id,
        event_seq,
        event_type,
        event_at,
        item_id,
        item_state,
        idempotency_key,
        kind,
        tenant_id,
        process_id,
        priority,
        worker_id,
        lease_id,
        reason,
        error,
        payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  static open(options: WorkQueueSqliteEventStoreOptions): WorkQueueSqliteEventStore {
    const databasePath = requireNonEmptyText(options.databasePath, "databasePath");
    const streamId = requireNonEmptyText(options.streamId ?? "default", "streamId");
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    const sqlite = importWorkQueueNodeSqlite();
    const db = new sqlite.DatabaseSync(databasePath, {
      timeout: options.timeoutMs ?? 5_000,
      defensive: true
    });
    db.exec("PRAGMA foreign_keys = ON;");
    if (databasePath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    setupWorkQueueEventSchema(db);
    return new WorkQueueSqliteEventStore(db, databasePath, streamId);
  }

  load(): readonly WorkQueueLogEvent[] {
    const rows = this.stmtLoadAll.all(this.streamId) as readonly { readonly event_seq?: unknown; readonly payload_json?: unknown }[];
    return this.parse(rows);
  }

  private parse(rows: readonly { readonly event_seq?: unknown; readonly payload_json?: unknown }[]): readonly WorkQueueLogEvent[] {
    const events: WorkQueueLogEvent[] = [];
    for (const [index, row] of rows.entries()) {
      const raw = String(row.payload_json ?? "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw this.corrupt(index, row.event_seq, "payload is not valid JSON");
      }
      if (!isWorkQueueEvent(parsed)) {
        throw this.corrupt(index, row.event_seq, "payload is not a well-formed WorkQueueEvent");
      }
      events.push(parsed);
    }
    return events;
  }

  loadAfter(seq: number): readonly WorkQueueLogEvent[] {
    const rows = this.stmtLoadAfter.all(this.streamId, seq) as readonly { readonly event_seq?: unknown; readonly payload_json?: unknown }[];
    return this.parse(rows);
  }

  append(event: WorkQueueLogEvent): void {
    this.appendBatch([event]);
  }

  appendBatch(events: readonly WorkQueueLogEvent[]): void {
    if (events.length === 0) return;
    try {
      this.db.exec("BEGIN IMMEDIATE;");
      for (const event of events) this.insert(event);
      this.db.exec("COMMIT;");
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* preserve the append error */ }
      throw conflictOr(error, events[0]);
    }
  }

  replace(events: readonly WorkQueueLogEvent[]): void {
    try {
      this.db.exec("BEGIN IMMEDIATE;");
      const deleteOlder = this.db.prepare("DELETE FROM omega_work_queue_events WHERE stream_id = ? AND event_seq < ?");
      deleteOlder.run(this.streamId, events[0]?.seq ?? Number.MAX_SAFE_INTEGER);
      for (const event of events) this.insert(event);
      this.db.exec("COMMIT;");
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* preserve the replace error */ }
      throw conflictOr(error, events[0]);
    }
  }

  private insert(event: WorkQueueLogEvent): void {
    const item = event.type === "checkpoint" ? event.items[0] : event.item;
    this.stmtInsert.run(
      this.streamId,
      event.seq,
      event.type,
      event.at,
      event.type === "checkpoint" ? "" : event.itemId,
      item?.state ?? "checkpoint",
      item?.idempotencyKey ?? "",
      item?.kind ?? "",
      item === undefined ? null : sqliteNullableText(ownField(item, "tenantId")),
      item === undefined ? null : sqliteNullableText(ownField(item, "processId")),
      item?.priority ?? "low",
      event.type === "checkpoint" ? null : sqliteNullableText(event.workerId),
      event.type === "checkpoint" ? null : sqliteNullableText(event.leaseId),
      event.type === "checkpoint" ? null : sqliteNullableText(event.reason),
      event.type === "checkpoint" ? null : sqliteNullableText(event.error),
      JSON.stringify(event)
    );
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }

  private corrupt(index: number, seq: unknown, reason: string): WorkQueueError {
    return new WorkQueueError(
      "corrupt_event_log",
      `Work-queue SQLite event store ${this.databasePath} has a corrupt row at index ${index}: ${reason}.`,
      { databasePath: this.databasePath, rowIndex: index, eventSeq: String(seq ?? index) }
    );
  }
}

/** A sequence number another writer already stored is an `append_conflict`; any other error is itself. */
function conflictOr(error: unknown, event: WorkQueueLogEvent | undefined): unknown {
  if (event === undefined || !/UNIQUE constraint failed|PRIMARY KEY/i.test(error instanceof Error ? error.message : String(error))) return error;
  return new WorkQueueError("append_conflict", `Work-queue event ${event.seq} was already stored by another writer.`, { seq: event.seq });
}

function setupWorkQueueEventSchema(db: WorkQueueSqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_work_queue_events (
      stream_id TEXT NOT NULL DEFAULT 'default',
      event_seq INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      event_at REAL NOT NULL,
      item_id TEXT NOT NULL,
      item_state TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      tenant_id TEXT,
      process_id TEXT,
      priority TEXT NOT NULL,
      worker_id TEXT,
      lease_id TEXT,
      reason TEXT,
      error TEXT,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (stream_id, event_seq)
    ) STRICT;
  `);
  migrateLegacyWorkQueueSchema(db);
  db.exec(`
    CREATE INDEX IF NOT EXISTS omega_work_queue_events_type_idx ON omega_work_queue_events(event_type);
    CREATE INDEX IF NOT EXISTS omega_work_queue_events_at_idx ON omega_work_queue_events(event_at);
    CREATE INDEX IF NOT EXISTS omega_work_queue_events_item_idx ON omega_work_queue_events(item_id);
    CREATE INDEX IF NOT EXISTS omega_work_queue_events_state_idx ON omega_work_queue_events(item_state);
    CREATE INDEX IF NOT EXISTS omega_work_queue_events_idempotency_idx ON omega_work_queue_events(idempotency_key);
    CREATE INDEX IF NOT EXISTS omega_work_queue_events_kind_idx ON omega_work_queue_events(kind);
    CREATE INDEX IF NOT EXISTS omega_work_queue_events_tenant_idx ON omega_work_queue_events(tenant_id);
    CREATE INDEX IF NOT EXISTS omega_work_queue_events_process_idx ON omega_work_queue_events(process_id);
    CREATE INDEX IF NOT EXISTS omega_work_queue_events_lease_idx ON omega_work_queue_events(lease_id);
  `);
}

/** Upgrade the pre-shard table, whose primary key was only event_seq, without losing its log. */
function migrateLegacyWorkQueueSchema(db: WorkQueueSqliteDatabase): void {
  type TableInfoRow = { readonly name?: unknown; readonly pk?: unknown };
  const tableInfo = db.prepare("PRAGMA table_info(omega_work_queue_events)").all() as readonly TableInfoRow[];
  if (!tableInfo.some((column) => column.name === "stream_id")) {
    db.exec("ALTER TABLE omega_work_queue_events ADD COLUMN stream_id TEXT NOT NULL DEFAULT 'default';");
  }
  const refreshed = db.prepare("PRAGMA table_info(omega_work_queue_events)").all() as readonly TableInfoRow[];
  const primaryKey = refreshed
    .filter((column) => typeof column.pk === "number" && column.pk > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((column) => column.name);
  if (primaryKey.length === 2 && primaryKey[0] === "stream_id" && primaryKey[1] === "event_seq") return;

  try {
    db.exec(`
      BEGIN IMMEDIATE;
      DROP TABLE IF EXISTS omega_work_queue_events_migration;
      CREATE TABLE omega_work_queue_events_migration (
        stream_id TEXT NOT NULL DEFAULT 'default',
        event_seq INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        event_at REAL NOT NULL,
        item_id TEXT NOT NULL,
        item_state TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        tenant_id TEXT,
        process_id TEXT,
        priority TEXT NOT NULL,
        worker_id TEXT,
        lease_id TEXT,
        reason TEXT,
        error TEXT,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (stream_id, event_seq)
      ) STRICT;
      INSERT INTO omega_work_queue_events_migration (
        stream_id, event_seq, event_type, event_at, item_id, item_state, idempotency_key,
        kind, tenant_id, process_id, priority, worker_id, lease_id, reason, error, payload_json
      )
      SELECT stream_id, event_seq, event_type, event_at, item_id, item_state, idempotency_key,
        kind, tenant_id, process_id, priority, worker_id, lease_id, reason, error, payload_json
      FROM omega_work_queue_events;
      DROP TABLE omega_work_queue_events;
      ALTER TABLE omega_work_queue_events_migration RENAME TO omega_work_queue_events;
      COMMIT;
    `);
  } catch (error) {
    try { db.exec("ROLLBACK;"); } catch { /* preserve the migration error */ }
    throw error;
  }
}

function importWorkQueueNodeSqlite(): WorkQueueSqliteModule {
  const require = createRequire(import.meta.url);
  try {
    return require("node:sqlite") as WorkQueueSqliteModule;
  } catch (error) {
    throw new WorkQueueError(
      "invalid_argument",
      `SQLite work-queue event logs require Node's node:sqlite module. Cause: ${errorSummary(error)}`
    );
  }
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new WorkQueueError("invalid_argument", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function sqliteNullableText(value: string | undefined): string | null {
  return value ?? null;
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
import { ownField } from "../../own-fields.js";
