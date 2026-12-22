/**
 * PostgreSQL persistence backend for the durable work queue.
 *
 * The queue owns scheduling, idempotency, lease validation, and replay. This
 * store only persists already-formed `omega-work-queue-event/v0` events in
 * append order and reloads them for deterministic replay.
 */

import { createHash } from "node:crypto";

import { WorkQueueError } from "./errors.js";
import { isWorkQueueEvent, type WorkQueueLogEvent } from "./events.js";
import type { WorkQueueAppendIfCurrentResult, WorkQueueEventStore } from "./types.js";
import { PostgresQueryTimeoutError, runPsqlStatement } from "../runtime/psql-bridge.js";

/** How long the default client waits for one statement before a `PostgresQueryTimeoutError`. */
export const DEFAULT_WORK_QUEUE_POSTGRES_QUERY_TIMEOUT_MS = 10_000;
/** The least the default client waits for `load()`, the start-up read of the whole log. */
const WHOLE_LOG_READ_TIMEOUT_MS = 60_000;

export interface WorkQueuePostgresEventStoreOptions {
  /**
   * PostgreSQL connection string for the default client: one warm connection held by a worker thread
   * (`psql` per statement only with `OMEGA_POSTGRES_BRIDGE=psql`, a custom `psqlCommand`, or settings the
   * worker cannot use, such as PG* environment, certificate verification or a socket).
   */
  readonly connectionString?: string;
  /** Optional sync query client for tests or embedders that provide their own bridge. */
  readonly client?: WorkQueuePostgresQueryClient;
  /** Schema for the event table. Defaults to `public`. */
  readonly schema?: string;
  /** Table name for the event table. Defaults to `omega_work_queue_events`. */
  readonly table?: string;
  /** `psql` binary path/name. Defaults to `psql`. */
  readonly psqlCommand?: string;
  /** Logical shard stream filtered within the shared event table. */
  readonly streamId?: string;
  /**
   * How long the default client waits for one statement. The queue's caller waits that long, so a
   * stuck database surfaces as a `PostgresQueryTimeoutError` instead of a long freeze. Ignored with `client`.
   *
   * The start-up read of the whole log waits at least 60 s.
   *
   * @default 10000
   */
  readonly queryTimeoutMs?: number;
}

export interface WorkQueuePostgresQueryClient {
  query(sql: string, params?: readonly unknown[]): readonly Record<string, unknown>[];
  close?(): void;
}

/** Open a synchronous Postgres store for `omega-work-queue-event/v0` records. */
export function createWorkQueuePostgresEventStore(
  options: WorkQueuePostgresEventStoreOptions
): WorkQueueEventStore {
  return WorkQueuePostgresEventStore.open(options);
}

class WorkQueuePostgresEventStore implements WorkQueueEventStore {
  private readonly client: WorkQueuePostgresQueryClient;
  private readonly tableRef: string;
  private readonly streamId: string;
  /**
   * Present only on the default client, which returns the one-line answer of a `WITH … INSERT` statement.
   * An injected client keeps the two-statement path (`loadAfter` then `append`): it may return rows only
   * for statements that start with `SELECT`.
   */
  readonly appendIfCurrent?: (event: WorkQueueLogEvent, expectedLastSeq: number) => WorkQueueAppendIfCurrentResult;

  private constructor(input: {
    readonly client: WorkQueuePostgresQueryClient;
    readonly tableRef: string;
    readonly streamId: string;
    readonly singleRoundTrip: boolean;
  }) {
    this.client = input.client;
    this.tableRef = input.tableRef;
    this.streamId = input.streamId;
    if (input.singleRoundTrip) {
      this.appendIfCurrent = (event, expectedLastSeq) => this.appendIfNoNewer(event, expectedLastSeq);
    }
  }

  static open(options: WorkQueuePostgresEventStoreOptions): WorkQueuePostgresEventStore {
    const schema = postgresIdent(options.schema ?? "public", "schema");
    const table = postgresIdent(options.table ?? "omega_work_queue_events", "table");
    const streamId = requireNonEmptyText(options.streamId ?? "default", "streamId");
    const client = options.client ?? new PsqlWorkQueueClient({
      connectionString: requireNonEmptyText(options.connectionString ?? "", "connectionString"),
      command: options.psqlCommand ?? "psql",
      timeoutMs: positiveTimeout(options.queryTimeoutMs ?? DEFAULT_WORK_QUEUE_POSTGRES_QUERY_TIMEOUT_MS)
    });
    // `setup()` below is the first statement on this connection string, so the default client's worker
    // thread and its connection are started here, at open, not inside the first queue operation.
    const store = new WorkQueuePostgresEventStore({
      client,
      tableRef: `${quotePostgresIdent(schema)}.${quotePostgresIdent(table)}`,
      streamId,
      singleRoundTrip: options.client === undefined
    });
    store.setup();
    return store;
  }

  load(): readonly WorkQueueLogEvent[] {
    const sql = `SELECT payload_json::text AS payload_json FROM ${this.tableRef} WHERE stream_id = $1 ORDER BY event_seq ASC`;
    // The start-up read of the whole log can be large, so the default client gives it at least the
    // bridge's 60 s instead of the per-operation `queryTimeoutMs`.
    return this.parse(this.client instanceof PsqlWorkQueueClient ? this.client.query(sql, [this.streamId], WHOLE_LOG_READ_TIMEOUT_MS) : this.client.query(sql, [this.streamId]));
  }

  loadAfter(seq: number): readonly WorkQueueLogEvent[] {
    return this.parse(this.client.query(
      `SELECT payload_json::text AS payload_json FROM ${this.tableRef} WHERE stream_id = $1 AND event_seq > $2 ORDER BY event_seq ASC`,
      [this.streamId, seq]
    ));
  }

  private parse(rows: readonly Record<string, unknown>[]): readonly WorkQueueLogEvent[] {
    const events: WorkQueueLogEvent[] = [];
    for (const [index, row] of rows.entries()) {
      const raw = String(row["payload_json"] ?? "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw this.corrupt(index, "payload is not valid JSON");
      }
      events.push(this.checked(parsed, index));
    }
    return events;
  }

  private checked(parsed: unknown, index: number): WorkQueueLogEvent {
    if (!isWorkQueueEvent(parsed)) {
      throw this.corrupt(index, "payload is not a well-formed WorkQueueEvent");
    }
    return parsed;
  }

  append(event: WorkQueueLogEvent): void {
    this.appendBatch([event]);
  }

  appendBatch(events: readonly WorkQueueLogEvent[]): void {
    if (events.length === 0) return;
    const params: unknown[] = [];
    const values = events.map((event) => {
      const offset = params.length;
      params.push(...insertParams(event, this.streamId));
      return `(${INSERT_VALUES.replace(/\$(\d+)/g, (_match, indexText: string) => `$${offset + Number(indexText)}`)})`;
    });
    try {
      this.client.query(`BEGIN; INSERT INTO ${this.tableRef} (${INSERT_COLUMNS}) VALUES ${values.join(", ")}; COMMIT;`, params);
    } catch (error) {
      throw this.conflictOr(error, events[0]!);
    }
  }

  replace(events: readonly WorkQueueLogEvent[]): void {
    const params: unknown[] = [this.streamId, events[0]?.seq ?? Number.MAX_SAFE_INTEGER];
    const values = events.map((event) => {
      const offset = params.length;
      params.push(...insertParams(event, this.streamId));
      return `(${INSERT_VALUES.replace(/\$(\d+)/g, (_match, indexText: string) => `$${offset + Number(indexText)}`)})`;
    });
    const insert = values.length === 0 ? "" : ` INSERT INTO ${this.tableRef} (${INSERT_COLUMNS}) VALUES ${values.join(", ")};`;
    try {
      this.client.query(`BEGIN; DELETE FROM ${this.tableRef} WHERE stream_id = $1 AND event_seq < $2;${insert} COMMIT;`, params);
    } catch (error) {
      throw events[0] === undefined ? error : this.conflictOr(error, events[0]);
    }
  }

  /**
   * ONE statement: insert `event` only when no event newer than `expectedLastSeq` is stored, and answer
   * with the newer events otherwise, so a writer that is behind catches up in the same round trip. Every
   * part of a statement reads one snapshot, so two writers can both see no newer event; the second insert
   * then hits the primary key and this throws `append_conflict`, as `append` does.
   */
  private appendIfNoNewer(event: WorkQueueLogEvent, expectedLastSeq: number): WorkQueueAppendIfCurrentResult {
    const params = [...insertParams(event, this.streamId), this.streamId, expectedLastSeq];
    const streamParam = `$${params.length - 1}`;
    const after = `$${params.length}`;
    let rows: readonly Record<string, unknown>[];
    try {
      rows = this.client.query(
        `WITH newer AS (
           SELECT event_seq, payload_json FROM ${this.tableRef} WHERE stream_id = ${streamParam} AND event_seq > ${after}
         ), inserted AS (
           INSERT INTO ${this.tableRef} (${INSERT_COLUMNS})
           SELECT ${INSERT_VALUES} WHERE NOT EXISTS (SELECT 1 FROM newer)
           RETURNING event_seq
         )
         SELECT jsonb_build_object(
           'appended', EXISTS (SELECT 1 FROM inserted),
           'newer', COALESCE((SELECT jsonb_agg(payload_json ORDER BY event_seq) FROM newer), '[]'::jsonb)
         )::text AS payload_json`,
        params
      );
    } catch (error) {
      throw this.conflictOr(error, event);
    }
    let answer: unknown;
    try {
      answer = JSON.parse(String(rows[0]?.["payload_json"] ?? ""));
    } catch {
      throw this.corrupt(0, "the conditional append did not answer with JSON");
    }
    const appended = typeof answer === "object" && answer !== null ? (answer as { appended?: unknown }).appended : undefined;
    const newer = typeof answer === "object" && answer !== null ? (answer as { newer?: unknown }).newer : undefined;
    if (appended === true) {
      return { appended: true };
    }
    if (appended !== false || !Array.isArray(newer)) {
      throw this.corrupt(0, "the conditional append answered an unexpected shape");
    }
    if (newer.length === 0) {
      // Nothing newer and nothing stored cannot both be true; let the queue re-read and retry.
      throw new WorkQueueError("append_conflict", `Work-queue event ${event.seq} was not stored; the log changed underneath it.`, { seq: event.seq });
    }
    return { appended: false, newer: newer.map((value, index) => this.checked(value, index)) };
  }

  private conflictOr(error: unknown, event: WorkQueueLogEvent): unknown {
    if (/duplicate key value violates unique constraint/i.test(error instanceof Error ? error.message : String(error))) {
      return new WorkQueueError("append_conflict", `Work-queue event ${event.seq} was already stored by another writer.`, { seq: event.seq });
    }
    return error;
  }

  close(): void {
    this.client.close?.();
  }

  private setup(): void {
    const [schema] = this.tableRef.split(".");
    // One transaction under an advisory lock: CREATE ... IF NOT EXISTS is not safe against a second
    // session creating the same schema or table at the same instant (it fails on the catalog's unique
    // index), and workers in several processes all open the store at start.
    this.client.query(`
      BEGIN;
      SELECT pg_advisory_xact_lock(hashtext('${this.tableRef.replace(/'/g, "''")}'));
      CREATE SCHEMA IF NOT EXISTS ${schema};
      CREATE TABLE IF NOT EXISTS ${this.tableRef} (
        event_seq BIGINT NOT NULL,
        event_type TEXT NOT NULL,
        event_at DOUBLE PRECISION NOT NULL,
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
        payload_json JSONB NOT NULL,
        stream_id TEXT NOT NULL DEFAULT 'default',
        PRIMARY KEY (stream_id, event_seq)
      );
      ALTER TABLE ${this.tableRef} ADD COLUMN IF NOT EXISTS stream_id TEXT NOT NULL DEFAULT 'default';
      DO $$
      DECLARE old_primary_key TEXT;
      BEGIN
        SELECT c.conname INTO old_primary_key
        FROM pg_constraint c
        WHERE c.conrelid = '${this.tableRef}'::regclass
          AND c.contype = 'p'
          AND pg_get_constraintdef(c.oid) <> 'PRIMARY KEY (stream_id, event_seq)'
        LIMIT 1;
        IF old_primary_key IS NOT NULL THEN
          EXECUTE format('ALTER TABLE ${this.tableRef} DROP CONSTRAINT %I', old_primary_key);
        END IF;
        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint c
          WHERE c.conrelid = '${this.tableRef}'::regclass
            AND c.contype = 'p'
            AND pg_get_constraintdef(c.oid) = 'PRIMARY KEY (stream_id, event_seq)'
        ) THEN
          ALTER TABLE ${this.tableRef} ADD PRIMARY KEY (stream_id, event_seq);
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS ${this.indexName("stream")} ON ${this.tableRef}(stream_id);
      CREATE INDEX IF NOT EXISTS ${this.indexName("type")} ON ${this.tableRef}(event_type);
      CREATE INDEX IF NOT EXISTS ${this.indexName("at")} ON ${this.tableRef}(event_at);
      CREATE INDEX IF NOT EXISTS ${this.indexName("item")} ON ${this.tableRef}(item_id);
      CREATE INDEX IF NOT EXISTS ${this.indexName("state")} ON ${this.tableRef}(item_state);
      CREATE INDEX IF NOT EXISTS ${this.indexName("idempotency")} ON ${this.tableRef}(idempotency_key);
      CREATE INDEX IF NOT EXISTS ${this.indexName("kind")} ON ${this.tableRef}(kind);
      CREATE INDEX IF NOT EXISTS ${this.indexName("tenant")} ON ${this.tableRef}(tenant_id);
      CREATE INDEX IF NOT EXISTS ${this.indexName("process")} ON ${this.tableRef}(process_id);
      CREATE INDEX IF NOT EXISTS ${this.indexName("lease")} ON ${this.tableRef}(lease_id);
      COMMIT;
    `);
  }

  /** Index names are unique per schema, so each is derived from the table (hashed when it would pass 63 bytes). */
  private indexName(suffix: string): string {
    const table = this.tableRef.slice(this.tableRef.indexOf(".") + 1).slice(1, -1).replace(/""/g, '"');
    const full = `${table}_${suffix}_idx`;
    if (Buffer.byteLength(full) <= 63) return quotePostgresIdent(full);
    const hash = createHash("sha256").update(table).digest("hex").slice(0, 8);
    return quotePostgresIdent(`${table.slice(0, 63 - suffix.length - 14)}_${hash}_${suffix}_idx`);
  }

  private corrupt(index: number, reason: string): WorkQueueError {
    return new WorkQueueError(
      "corrupt_event_log",
      `Work-queue Postgres event store ${this.tableRef} has a corrupt row at index ${index}: ${reason}.`,
      { table: this.tableRef, rowIndex: index }
    );
  }
}

const INSERT_COLUMNS = [
  "event_seq",
  "event_type",
  "event_at",
  "item_id",
  "item_state",
  "idempotency_key",
  "kind",
  "tenant_id",
  "process_id",
  "priority",
  "worker_id",
  "lease_id",
  "reason",
  "error",
  "payload_json",
  "stream_id"
].join(", ");
const INSERT_VALUES = "$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16";

function insertParams(event: WorkQueueLogEvent, streamId: string): unknown[] {
  const item = event.type === "checkpoint" ? event.items[0] : event.item;
  return [
    event.seq,
    event.type,
    event.at,
    event.type === "checkpoint" ? "" : event.itemId,
    item?.state ?? "checkpoint",
    item?.idempotencyKey ?? "",
    item?.kind ?? "",
    item === undefined ? null : ownField(item, "tenantId") ?? null,
    item === undefined ? null : ownField(item, "processId") ?? null,
    item?.priority ?? "low",
    event.type === "checkpoint" ? null : event.workerId ?? null,
    event.type === "checkpoint" ? null : event.leaseId ?? null,
    event.type === "checkpoint" ? null : event.reason ?? null,
    event.type === "checkpoint" ? null : event.error ?? null,
    JSON.stringify(event),
    streamId
  ];
}

function positiveTimeout(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new WorkQueueError("invalid_argument", `queryTimeoutMs must be a positive number of milliseconds, got ${String(value)}.`);
  }
  return value;
}

class PsqlWorkQueueClient implements WorkQueuePostgresQueryClient {
  private readonly connectionString: string;
  private readonly command: string;
  private readonly timeoutMs: number;

  constructor(input: { readonly connectionString: string; readonly command: string; readonly timeoutMs: number }) {
    this.connectionString = input.connectionString;
    this.command = input.command;
    this.timeoutMs = input.timeoutMs;
  }

  query(sql: string, params: readonly unknown[] = [], atLeastMs?: number): readonly Record<string, unknown>[] {
    const rendered = renderPostgresSql(sql, params);
    try {
      const output = runPsqlStatement({
        command: this.command,
        connectionString: this.connectionString,
        statement: rendered,
        timeoutMs: atLeastMs === undefined ? this.timeoutMs : Math.max(this.timeoutMs, atLeastMs)
      });
      // Row-returning statements here answer one column per line: a SELECT, or the conditional append's
      // `WITH … SELECT` (its jsonb text is a single line).
      if (/^\s*(SELECT|WITH)\s+/i.test(sql)) {
        return output
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .map((line) => ({ payload_json: line }));
      }
      return [];
    } catch (error) {
      // A timeout keeps its own type: the statement may have committed, which a caller must not read as
      // a refused write.
      if (error instanceof PostgresQueryTimeoutError) throw error;
      throw new WorkQueueError(
        "invalid_argument",
        `Postgres work-queue event store query failed. Cause: ${errorSummary(error)}`
      );
    }
  }
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new WorkQueueError("invalid_argument", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function postgresIdent(value: string, field: string): string {
  const trimmed = requireNonEmptyText(value, field);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    throw new WorkQueueError("invalid_argument", `${field} must be a safe PostgreSQL identifier.`);
  }
  return trimmed;
}

function quotePostgresIdent(value: string): string {
  return `"${value.replace(/"/g, "\"\"")}"`;
}

function renderPostgresSql(sql: string, params: readonly unknown[]): string {
  return sql.replace(/\$(\d+)/g, (_match, indexText: string) => {
    const index = Number(indexText);
    if (!Number.isInteger(index) || index < 1 || index > params.length) {
      throw new WorkQueueError("invalid_argument", `Missing PostgreSQL parameter $${indexText}.`);
    }
    return postgresLiteral(params[index - 1]);
  });
}

function postgresLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new WorkQueueError("invalid_argument", "PostgreSQL numeric parameter must be finite.");
    }
    return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
import { ownField } from "../../own-fields.js";
