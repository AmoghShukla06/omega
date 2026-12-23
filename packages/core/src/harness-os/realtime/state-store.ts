/**
 * @module harness-os/realtime/state-store
 *
 * Local durable stores for the provider-neutral realtime-room OS layer. A store
 * appends the event emitted by a provider mutation plus the post-event session
 * snapshot, so boot can rehydrate exact room/session state without reverse
 * engineering every value from lossy event summaries.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { appendJsonlSync, readJsonlSync } from "../runtime/persistence.js";
import {
  OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL,
  OMEGA_REALTIME_ROOM_STATE_RECORD_PROTOCOL
} from "./constants.js";
import { RealtimeRoomError } from "./errors.js";
import type {
  RealtimeRoomEvent,
  RealtimeRoomEventKind,
  RealtimeRoomSession,
  RealtimeRoomSessionStatus
} from "./types.js";
import type { RealtimeRoomStateRecord, RealtimeRoomStateStore } from "./provider.js";

export const REALTIME_ROOM_STATE_FILE = "rooms.jsonl";

export interface RealtimeRoomJsonlStateStoreOptions {
  /** Directory owned by the realtime room layer. Ignored when `filePath` is provided. */
  readonly rootDir?: string;
  /** Explicit JSONL file path. Defaults to `<rootDir>/rooms.jsonl`. */
  readonly filePath?: string;
}

export interface RealtimeRoomSqliteStateStoreOptions {
  readonly databasePath: string;
  readonly timeoutMs?: number;
}

/** Create a local append-only JSONL realtime-room state store. */
export function createRealtimeRoomJsonlStateStore(options: RealtimeRoomJsonlStateStoreOptions): RealtimeRoomStateStore {
  const filePath = resolveRealtimeJsonlFile(options); const appendLatch = createJsonlAppendLatch();
  return {
    load(): readonly RealtimeRoomStateRecord[] {
      const rows = readJsonlSync<unknown>(filePath).records;
      return rows.map((row, index) => parseStateRecord(row, filePath, index));
    },
    append(record: RealtimeRoomStateRecord): void {
      appendLatch.assertWritable(); assertStateRecord(record, filePath, "append");
      appendLatch.run(() => appendJsonlSync(filePath, record));
    }
  };
}

/** Create a local SQLite realtime-room state store. */
export function createRealtimeRoomSqliteStateStore(
  options: RealtimeRoomSqliteStateStoreOptions
): RealtimeRoomStateStore {
  return RealtimeRoomSqliteStateStore.open(options);
}

interface RealtimeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): RealtimeSqliteStatement;
  close(): void;
}

interface RealtimeSqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface RealtimeSqliteModule {
  readonly DatabaseSync: new (databasePath: string, options?: { timeout?: number; defensive?: boolean }) => RealtimeSqliteDatabase;
}

class RealtimeRoomSqliteStateStore implements RealtimeRoomStateStore {
  private closed = false;

  private constructor(
    private readonly db: RealtimeSqliteDatabase,
    private readonly databasePath: string
  ) {}

  static open(options: RealtimeRoomSqliteStateStoreOptions): RealtimeRoomSqliteStateStore {
    const databasePath = requireNonEmptyText(options.databasePath, "databasePath");
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    const sqlite = importRealtimeNodeSqlite();
    const db = new sqlite.DatabaseSync(databasePath, {
      timeout: options.timeoutMs ?? 5_000,
      defensive: true
    });
    db.exec("PRAGMA foreign_keys = ON;");
    if (databasePath !== ":memory:") {
      switchToWal(db, "realtime-room", options.timeoutMs ?? 5_000);
    }
    setupRealtimeStateSchema(db);
    return new RealtimeRoomSqliteStateStore(db, databasePath);
  }

  load(): readonly RealtimeRoomStateRecord[] {
    const rows = this.db
      .prepare("SELECT record_seq, payload_json FROM omega_realtime_room_state_records ORDER BY record_seq ASC")
      .all() as readonly { readonly record_seq?: unknown; readonly payload_json?: unknown }[];
    return rows.map((row, index) => {
      const parsed = parseJson(row.payload_json, "state record", this.databasePath, index, row.record_seq);
      return parseStateRecord(parsed, this.databasePath, index, row.record_seq);
    });
  }

  append(record: RealtimeRoomStateRecord): void {
    assertStateRecord(record, this.databasePath, "append");
    this.db.prepare(`
      INSERT INTO omega_realtime_room_state_records (
        session_id,
        room_id,
        event_id,
        event_kind,
        event_sequence,
        recorded_at,
        payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.event.sessionId,
      record.event.roomId,
      record.event.id,
      record.event.kind,
      record.event.sequence,
      record.recordedAt,
      JSON.stringify(record)
    );
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }
}

function setupRealtimeStateSchema(db: RealtimeSqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_realtime_room_state_records (
      record_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      event_kind TEXT NOT NULL,
      event_sequence INTEGER NOT NULL,
      recorded_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_realtime_room_state_session_idx
      ON omega_realtime_room_state_records(session_id, event_sequence);
    CREATE INDEX IF NOT EXISTS omega_realtime_room_state_kind_idx
      ON omega_realtime_room_state_records(event_kind);
    CREATE INDEX IF NOT EXISTS omega_realtime_room_state_recorded_idx
      ON omega_realtime_room_state_records(recorded_at);
  `);
}

function resolveRealtimeJsonlFile(options: RealtimeRoomJsonlStateStoreOptions): string {
  const filePath = options.filePath ?? (options.rootDir !== undefined ? path.join(options.rootDir, REALTIME_ROOM_STATE_FILE) : undefined);
  if (filePath === undefined) {
    throw new RealtimeRoomError("invalid_input", "Realtime JSONL state store requires filePath or rootDir.");
  }
  return requireNonEmptyText(filePath, "filePath");
}

function importRealtimeNodeSqlite(): RealtimeSqliteModule {
  const require = createRequire(import.meta.url);
  try {
    return require("node:sqlite") as RealtimeSqliteModule;
  } catch (error) {
    throw new RealtimeRoomError(
      "state_store_unavailable",
      `SQLite realtime room state stores require Node's node:sqlite module. Cause: ${errorSummary(error)}`
    );
  }
}

function parseStateRecord(value: unknown, source: string, index: number, seq?: unknown): RealtimeRoomStateRecord {
  if (!isRealtimeRoomStateRecord(value)) {
    throw corruptState(source, index, seq, "payload is not a well-formed RealtimeRoomStateRecord");
  }
  return value;
}

function assertStateRecord(record: RealtimeRoomStateRecord, source: string, operation: string): void {
  if (!isRealtimeRoomStateRecord(record)) {
    throw new RealtimeRoomError("corrupt_state", `Refusing to ${operation} malformed realtime-room state in ${source}.`);
  }
}

function isRealtimeRoomStateRecord(value: unknown): value is RealtimeRoomStateRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.protocol === OMEGA_REALTIME_ROOM_STATE_RECORD_PROTOCOL &&
    isRealtimeRoomEvent(record.event) &&
    isRealtimeRoomSession(record.session) &&
    typeof record.recordedAt === "string" &&
    (record.session as RealtimeRoomSession).sessionRef.id === (record.event as RealtimeRoomEvent).sessionId &&
    (record.session as RealtimeRoomSession).roomId === (record.event as RealtimeRoomEvent).roomId
  );
}

function isRealtimeRoomEvent(value: unknown): value is RealtimeRoomEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const event = value as Record<string, unknown>;
  return (
    event.protocol === OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL &&
    typeof event.id === "string" &&
    typeof event.sessionId === "string" &&
    typeof event.roomId === "string" &&
    isRealtimeRoomEventKind(event.kind) &&
    typeof event.sequence === "number" &&
    Number.isInteger(event.sequence) &&
    event.sequence >= 1 &&
    typeof event.timestamp === "string" &&
    typeof event.data === "object" &&
    event.data !== null &&
    !Array.isArray(event.data)
  );
}

function isRealtimeRoomSession(value: unknown): value is RealtimeRoomSession {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const session = value as Record<string, unknown>;
  const ref = session.sessionRef as Record<string, unknown> | undefined;
  return (
    typeof ref === "object" &&
    ref !== null &&
    typeof ref.id === "string" &&
    typeof session.roomId === "string" &&
    isRealtimeRoomSessionStatus(session.status) &&
    typeof session.createdAt === "string" &&
    Array.isArray(session.participants) &&
    Array.isArray(session.tracks) &&
    Array.isArray(session.turns) &&
    Array.isArray(session.jobs) &&
    Array.isArray(session.interruptions) &&
    typeof session.summary === "object" &&
    session.summary !== null
  );
}

function isRealtimeRoomSessionStatus(value: unknown): value is RealtimeRoomSessionStatus {
  return value === "active" || value === "closing" || value === "closed";
}

function isRealtimeRoomEventKind(value: unknown): value is RealtimeRoomEventKind {
  return (
    value === "room.created" ||
    value === "participant.joined" ||
    value === "participant.left" ||
    value === "track.published" ||
    value === "track.unpublished" ||
    value === "data.sent" ||
    value === "turn.started" ||
    value === "turn.ended" ||
    value === "interruption" ||
    value === "job.dispatched" ||
    value === "job.accepted" ||
    value === "job.running" ||
    value === "job.drained" ||
    value === "job.crashed" ||
    value === "job.redispatched" ||
    value === "job.completed" ||
    value === "session.closed" ||
    // Additive 7D turn-taking projection events: the durable store MUST accept them or
    // it would reject a round-trip of the coordinator's recorded receipts.
    value === "turn.endpointed" ||
    value === "turn.speculation" ||
    value === "turn.backchannel"
  );
}

function parseJson(rawValue: unknown, kind: string, source: string, index: number, seq: unknown): unknown {
  const raw = String(rawValue ?? "");
  try {
    return JSON.parse(raw);
  } catch {
    throw corruptState(source, index, seq, `${kind} payload is not valid JSON`);
  }
}

function corruptState(source: string, index: number, seq: unknown, reason: string): RealtimeRoomError {
  return new RealtimeRoomError(
    "corrupt_state",
    `Realtime room state store ${source} has a corrupt row at index ${index}: ${reason} (${String(seq ?? index)}).`
  );
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new RealtimeRoomError("invalid_input", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { createJsonlAppendLatch } from "../runtime/jsonl-append-latch.js";

// Imported last (imports are hoisted): docs and pins name lines of this file by number.
import { switchToWal } from "../../sqlite-wal.js";
