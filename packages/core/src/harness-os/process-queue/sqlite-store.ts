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
import { isWorkQueueEvent, type WorkQueueEvent } from "./events.js";
import type { WorkQueueEventStore } from "./types.js";

export interface WorkQueueSqliteEventStoreOptions {
  readonly databasePath: string;
  readonly timeoutMs?: number;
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
    private readonly databasePath: string
  ) {
    this.stmtLoadAll = db.prepare("SELECT event_seq, payload_json FROM omega_work_queue_events ORDER BY event_seq ASC");
    this.stmtLoadAfter = db.prepare("SELECT event_seq, payload_json FROM omega_work_queue_events WHERE event_seq > ? ORDER BY event_seq ASC");
    this.stmtInsert = db.prepare(`
      INSERT INTO omega_work_queue_events (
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  static open(options: WorkQueueSqliteEventStoreOptions): WorkQueueSqliteEventStore {
    const databasePath = requireNonEmptyText(options.databasePath, "databasePath");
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
      switchToWal(db, databasePath, options.timeoutMs ?? 5_000);
    }
    setupWorkQueueEventSchema(db);
    return new WorkQueueSqliteEventStore(db, databasePath);
  }

  load(): readonly WorkQueueEvent[] {
    const rows = this.stmtLoadAll.all() as readonly { readonly event_seq?: unknown; readonly payload_json?: unknown }[];
    return this.parse(rows);
  }

  private parse(rows: readonly { readonly event_seq?: unknown; readonly payload_json?: unknown }[]): readonly WorkQueueEvent[] {
    const events: WorkQueueEvent[] = [];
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

  loadAfter(seq: number): readonly WorkQueueEvent[] {
    const rows = this.stmtLoadAfter.all(seq) as readonly { readonly event_seq?: unknown; readonly payload_json?: unknown }[];
    return this.parse(rows);
  }

  append(event: WorkQueueEvent): void {
    try {
      this.insert(event);
    } catch (error) {
      if (/UNIQUE constraint failed|PRIMARY KEY/i.test(error instanceof Error ? error.message : String(error))) {
        throw new WorkQueueError("append_conflict", `Work-queue event ${event.seq} was already stored by another writer.`, { seq: event.seq });
      }
      throw error;
    }
  }

  private insert(event: WorkQueueEvent): void {
    this.stmtInsert.run(
      event.seq,
      event.type,
      event.at,
      event.itemId,
      event.item.state,
      event.item.idempotencyKey,
      event.item.kind,
      sqliteNullableText(ownField(event.item, "tenantId")),
      sqliteNullableText(ownField(event.item, "processId")),
      event.item.priority,
      sqliteNullableText(event.workerId),
      sqliteNullableText(event.leaseId),
      sqliteNullableText(event.reason),
      sqliteNullableText(event.error),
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

function setupWorkQueueEventSchema(db: WorkQueueSqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_work_queue_events (
      event_seq INTEGER PRIMARY KEY,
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
      payload_json TEXT NOT NULL
    ) STRICT;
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

const SQLITE_BUSY = 5;
const WAL_RETRY_MS = 5;

/**
 * Put the database in WAL mode. The switch needs the file to itself for a moment. When several processes open a new
 * file together, SQLite answers all but one of them "database is locked" at once, without waiting out the busy timeout.
 * Only that answer is retried, for up to `timeoutMs`; any other error is rethrown as it is. On a failure the handle is
 * closed. A file already in WAL mode needs no switch.
 */
function switchToWal(db: WorkQueueSqliteDatabase, databasePath: string, timeoutMs: number): void {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (error) {
      const errcode = (error as { readonly errcode?: unknown } | null)?.errcode;
      const busy = typeof errcode === "number" && (errcode & 0xff) === SQLITE_BUSY; // the low byte is the primary code
      if (busy && performance.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAL_RETRY_MS);
        continue;
      }
      db.close();
      if (!busy) throw error;
      throw new WorkQueueError(
        "lock_timeout",
        `Could not switch the work-queue SQLite database to WAL mode within ${timeoutMs} ms: another connection holds it (${errorSummary(error)}).`,
        { databasePath, timeoutMs }
      );
    }
  }
}
