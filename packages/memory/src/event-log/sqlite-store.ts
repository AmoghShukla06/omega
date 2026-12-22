/**
 * SQLite persistence backend for the canonical memory event log.
 *
 * The memory log still owns validation, seq assignment, tombstone derivation, and hash-chain
 * semantics. This store only persists already sealed events and reloads them in seq order.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { fail } from "./errors.js";
import {
  EVENT_KINDS,
  OMEGA_MEMORY_EVENT_PROTOCOL,
  type MemoryEvent,
  type MemoryEventKind
} from "./types.js";
import type { MemoryEventLogLoadReport, QuarantinedLine } from "./persistence.js";
import type { MemoryEventStore, MemoryEventStoreLoadResult, MemoryEventStoreRepairInput, MemoryEventStoreRepairResult } from "./event-log.js";
import { parseAnchor, type MemoryEventLogAnchor } from "./anchor.js";

/** Options for `createMemorySqliteEventStore`, the `node:sqlite` backend for the governed event log. */
export interface MemorySqliteEventStoreOptions {
  /** Path of the SQLite database file. Must be non-empty. */
  readonly databasePath: string;
  /**
   * Busy timeout in milliseconds: how long a write waits for another connection's lock.
   *
   * @default 5000
   */
  readonly timeoutMs?: number;
}

/** Open a synchronous SQLite store for `omega-memory-event/v0` records. */
export function createMemorySqliteEventStore(options: MemorySqliteEventStoreOptions): MemoryEventStore {
  return MemorySqliteEventStore.open(options);
}

interface MemorySqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): MemorySqliteStatement;
  close(): void;
}

interface MemorySqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface MemorySqliteModule {
  readonly DatabaseSync: new (databasePath: string, options?: { timeout?: number; defensive?: boolean }) => MemorySqliteDatabase;
}

class MemorySqliteEventStore implements MemoryEventStore {
  private constructor(
    private readonly db: MemorySqliteDatabase,
    private readonly databasePath: string
  ) {}

  static open(options: MemorySqliteEventStoreOptions): MemorySqliteEventStore {
    const databasePath = requireNonEmptyText(options.databasePath, "databasePath");
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    const sqlite = importMemoryNodeSqlite();
    const db = new sqlite.DatabaseSync(databasePath, {
      timeout: options.timeoutMs ?? 5_000,
      defensive: true
    });
    db.exec("PRAGMA foreign_keys = ON;");
    if (databasePath !== ":memory:") {
      switchToWal(db, "memory-event", options.timeoutMs ?? 5_000);
    }
    setupMemoryEventSchema(db);
    return new MemorySqliteEventStore(db, databasePath);
  }

  load(strict: boolean): MemoryEventStoreLoadResult {
    const rows = this.db
      .prepare("SELECT event_seq, payload_json FROM omega_memory_events ORDER BY event_seq ASC")
      .all() as readonly { readonly event_seq?: unknown; readonly payload_json?: unknown }[];
    const events: MemoryEvent[] = [];
    const quarantined: QuarantinedLine[] = [];
    for (const [index, row] of rows.entries()) {
      const raw = String(row.payload_json ?? "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        quarantined.push({
          line: index + 1,
          code: "invalid_json",
          reason: `SQLite row ${String(row.event_seq ?? index)} payload is not valid JSON`,
          raw: truncateRaw(raw)
        });
        continue;
      }
      const event = reviveMemoryEvent(parsed);
      if (event === undefined) {
        quarantined.push({
          line: index + 1,
          code: "invalid_event",
          reason: `SQLite row ${String(row.event_seq ?? index)} payload is not a well-formed MemoryEvent`,
          raw: truncateRaw(raw)
        });
        continue;
      }
      events.push(event);
    }
    if (strict && quarantined.length > 0) {
      fail("MEV_CORRUPT_PERSISTENCE", `Refusing to load ${this.databasePath}: ${quarantined.length} row(s) quarantined under strictLoad.`, {
        filePath: this.databasePath,
        quarantined: quarantined.length
      });
    }
    return {
      events,
      report: {
        filePath: this.databasePath,
        totalLines: rows.length,
        loadedEvents: events.length,
        quarantined,
        truncatedTornTail: false
      }
    };
  }

  append(event: MemoryEvent): void {
    this.db.prepare(`
      INSERT INTO omega_memory_events (
        event_seq,
        event_id,
        kind,
        recorded_at,
        scope_id,
        scope_kind,
        tenant_id,
        org_id,
        workspace_id,
        user_id,
        agent_id,
        process_id,
        society_id,
        session_id,
        lineage_id,
        producer_id,
        producer_source,
        producer_agent_id,
        producer_process_id,
        target_event_id,
        ground_truth_receipt_ref,
        event_hash,
        prev_event_hash,
        payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.seq,
      event.id,
      event.kind,
      event.recordedAt,
      event.scope.id,
      event.scope.scope,
      sqliteNullableText(ownField(event.scope, "tenantId")),
      sqliteNullableText(ownField(event.scope, "orgId")),
      sqliteNullableText(ownField(event.scope, "workspaceId")),
      sqliteNullableText(ownField(event.scope, "userId")),
      sqliteNullableText(ownField(event.scope, "agentId")),
      sqliteNullableText(ownField(event.scope, "processId")),
      sqliteNullableText(ownField(event.scope, "societyId")),
      sqliteNullableText(ownField(event.scope, "sessionId")),
      sqliteNullableText(ownField(event.scope, "lineageId")),
      event.producer.id,
      event.producer.source,
      sqliteNullableText(ownField(event.producer, "agentId")),
      sqliteNullableText(ownField(event.producer, "processId")),
      sqliteNullableText(event.targetEventId),
      sqliteNullableText(event.groundTruthReceiptRef),
      event.eventHash,
      event.prevEventHash,
      JSON.stringify(event)
    );
  }

  readAnchor(): MemoryEventLogAnchor | null | undefined {
    const rows = this.db.prepare("SELECT anchor_json FROM omega_memory_event_anchor WHERE anchor_id = 1").all() as readonly { readonly anchor_json?: unknown }[];
    const row = rows[0];
    return row === undefined ? undefined : parseAnchor(String(row.anchor_json ?? ""));
  }

  writeAnchor(anchor: MemoryEventLogAnchor): void {
    this.db
      .prepare("INSERT INTO omega_memory_event_anchor (anchor_id, anchor_json) VALUES (1, ?) ON CONFLICT (anchor_id) DO UPDATE SET anchor_json = excluded.anchor_json")
      .run(JSON.stringify(anchor));
  }

  /** One transaction: the rows after `keepThroughSeq` are copied to the quarantine table and only then removed, the anchor is rewritten, and the repair is recorded. */
  repair(input: MemoryEventStoreRepairInput): MemoryEventStoreRepairResult {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare("SELECT event_seq FROM omega_memory_events WHERE event_seq > ?").all(input.keepThroughSeq);
      this.db
        .prepare(
          `INSERT INTO omega_memory_events_quarantine (repair_id, event_seq, event_id, event_hash, prev_event_hash, quarantined_at, payload_json)
           SELECT ?, event_seq, event_id, event_hash, prev_event_hash, ?, payload_json FROM omega_memory_events WHERE event_seq > ?`
        )
        .run(input.repairId, input.at, input.keepThroughSeq);
      this.db.prepare("DELETE FROM omega_memory_events WHERE event_seq > ?").run(input.keepThroughSeq);
      if (input.anchor === "remove") {
        this.db.exec("DELETE FROM omega_memory_event_anchor");
      } else if (input.anchor !== "keep") {
        this.writeAnchor(input.anchor);
      }
      this.db
        .prepare("INSERT INTO omega_memory_events_repairs (repair_id, repaired_at, record_json) VALUES (?, ?, ?)")
        .run(input.repairId, input.at, JSON.stringify(input.record));
      this.db.exec("COMMIT");
      return { quarantinedRows: rows.length, quarantineTable: "omega_memory_events_quarantine" };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The original failure is the one to report.
      }
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}

function setupMemoryEventSchema(db: MemorySqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_memory_events (
      event_seq INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      tenant_id TEXT,
      org_id TEXT,
      workspace_id TEXT,
      user_id TEXT,
      agent_id TEXT,
      process_id TEXT,
      society_id TEXT,
      session_id TEXT,
      lineage_id TEXT,
      producer_id TEXT NOT NULL,
      producer_source TEXT NOT NULL,
      producer_agent_id TEXT,
      producer_process_id TEXT,
      target_event_id TEXT,
      ground_truth_receipt_ref TEXT,
      event_hash TEXT NOT NULL,
      prev_event_hash TEXT NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS omega_memory_event_anchor (
      anchor_id INTEGER PRIMARY KEY CHECK (anchor_id = 1),
      anchor_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS omega_memory_events_quarantine (
      repair_id TEXT NOT NULL,
      event_seq INTEGER NOT NULL,
      event_id TEXT NOT NULL,
      event_hash TEXT NOT NULL,
      prev_event_hash TEXT NOT NULL,
      quarantined_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (repair_id, event_seq)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS omega_memory_events_repairs (
      repair_id TEXT PRIMARY KEY,
      repaired_at TEXT NOT NULL,
      record_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_memory_events_kind_idx ON omega_memory_events(kind);
    CREATE INDEX IF NOT EXISTS omega_memory_events_recorded_idx ON omega_memory_events(recorded_at);
    CREATE INDEX IF NOT EXISTS omega_memory_events_scope_idx ON omega_memory_events(scope_id, scope_kind);
    CREATE INDEX IF NOT EXISTS omega_memory_events_tenant_idx ON omega_memory_events(tenant_id);
    CREATE INDEX IF NOT EXISTS omega_memory_events_org_idx ON omega_memory_events(org_id);
    CREATE INDEX IF NOT EXISTS omega_memory_events_user_idx ON omega_memory_events(user_id);
    CREATE INDEX IF NOT EXISTS omega_memory_events_agent_idx ON omega_memory_events(agent_id);
    CREATE INDEX IF NOT EXISTS omega_memory_events_process_idx ON omega_memory_events(process_id);
    CREATE INDEX IF NOT EXISTS omega_memory_events_target_idx ON omega_memory_events(target_event_id);
    CREATE INDEX IF NOT EXISTS omega_memory_events_producer_idx ON omega_memory_events(producer_id);
  `);
}

function reviveMemoryEvent(value: unknown): MemoryEvent | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record.protocol !== OMEGA_MEMORY_EVENT_PROTOCOL) {
    return undefined;
  }
  if (
    typeof record.id !== "string" ||
    typeof record.seq !== "number" ||
    !Number.isInteger(record.seq) ||
    typeof record.kind !== "string" ||
    !EVENT_KINDS.includes(record.kind as MemoryEventKind) ||
    typeof record.recordedAt !== "string" ||
    typeof record.prevEventHash !== "string" ||
    typeof record.eventHash !== "string" ||
    typeof ownField(record, "scope") !== "object" ||
    ownField(record, "scope") === null ||
    typeof record.producer !== "object" ||
    record.producer === null
  ) {
    return undefined;
  }
  return record as unknown as MemoryEvent;
}

function importMemoryNodeSqlite(): MemorySqliteModule {
  const require = createRequire(import.meta.url);
  try {
    return require("node:sqlite") as MemorySqliteModule;
  } catch (error) {
    fail("MEV_INVALID_PERSISTENCE", `SQLite memory event logs require Node's node:sqlite module. Cause: ${errorSummary(error)}`);
  }
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    fail("MEV_INVALID_PERSISTENCE", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function sqliteNullableText(value: string | undefined): string | null {
  return value ?? null;
}

function truncateRaw(line: string): string {
  const max = 200;
  return line.length > max ? `${line.slice(0, max)}...` : line;
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The own-property read (P-POLL B2): a tenancy field only a prototype holds is absent.
import { ownField } from "../internal/own-fields.js";
import { switchToWal } from "../internal/sqlite-wal.js";
