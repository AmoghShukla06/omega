/**
 * PostgreSQL persistence backend for durable society schedulers.
 *
 * The scheduler owns legal transitions, event sequencing, and snapshot shape. This store only
 * persists ledger-recorded `omega-society-event/v0` events plus the matching live scheduler snapshot.
 */

import { createHash } from "node:crypto";

import {
  OMEGA_SOCIETY_EVENT_PROTOCOL,
  SOCIETY_SCHEDULER_SCHEMA_VERSION,
  type SocietyEvent,
  type SocietySchedulerSnapshot
} from "../../harness-os-society-scheduler.js";
import type { SocietyPersistenceStore, SocietyPersistenceSummary } from "./society-persistence.js";
import { runPsqlStatement } from "./psql-bridge.js";

/** The snapshot arrays kept one row per entry in the parts table, so a change rewrites only what changed. */
const SNAPSHOT_PARTS = ["members", "assignments", "commitments"] as const;
type SnapshotPart = (typeof SNAPSHOT_PARTS)[number];
type PartsCache = Record<SnapshotPart, readonly string[]>;

export interface SocietyPostgresStoreOptions {
  /** PostgreSQL connection string for the default bridge: one warm connection held by a worker thread (`psql` per statement with `OMEGA_POSTGRES_BRIDGE=psql` or a custom `psqlCommand`). */
  readonly connectionString?: string;
  /** Optional sync query client for tests or embedders that provide their own bridge. */
  readonly client?: SocietyPostgresQueryClient;
  /** Schema for society tables. Defaults to `public`. */
  readonly schema?: string;
  /** Event table name. Defaults to `omega_society_events`. */
  readonly eventsTable?: string;
  /** Snapshot table name. Defaults to `omega_society_snapshots`. */
  readonly snapshotsTable?: string;
  /** `psql` binary path/name. Defaults to `psql`. */
  readonly psqlCommand?: string;
}

export interface SocietyPostgresQueryClient {
  query(sql: string, params?: readonly unknown[]): readonly Record<string, unknown>[];
  close?(): void;
}

export type SocietyPostgresStoreErrorCode = "invalid_argument" | "corrupt_store";

export class SocietyPostgresStoreError extends Error {
  readonly code: SocietyPostgresStoreErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: SocietyPostgresStoreErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "SocietyPostgresStoreError";
    this.code = code;
    this.details = details;
  }
}

/** Open a synchronous Postgres store for society ledger events and live snapshots. */
export function createSocietyPostgresStore(options: SocietyPostgresStoreOptions): SocietyPersistenceStore {
  return SocietyPostgresStore.open(options);
}

class SocietyPostgresStore implements SocietyPersistenceStore {
  private readonly client: SocietyPostgresQueryClient;
  private readonly eventsRef: string;
  private readonly snapshotsRef: string;
  private readonly partsRef: string;
  /** Societies whose whole ledger this handle has made sure is in the events table (see `persist`). */
  private readonly ledgerComplete = new Set<string>();
  /** Per society, the JSON of each parts row this handle last committed (see `persist`). */
  private readonly committedParts = new Map<string, PartsCache>();

  private constructor(input: {
    readonly client: SocietyPostgresQueryClient;
    readonly eventsRef: string;
    readonly snapshotsRef: string;
    readonly partsRef: string;
  }) {
    this.client = input.client;
    this.eventsRef = input.eventsRef;
    this.snapshotsRef = input.snapshotsRef;
    this.partsRef = input.partsRef;
  }

  static open(options: SocietyPostgresStoreOptions): SocietyPostgresStore {
    const schema = postgresIdent(options.schema ?? "public", "schema");
    const eventsTable = postgresIdent(options.eventsTable ?? "omega_society_events", "eventsTable");
    const snapshotsTable = postgresIdent(options.snapshotsTable ?? "omega_society_snapshots", "snapshotsTable");
    const client = options.client ?? new PsqlSocietyClient({
      connectionString: requireNonEmptyText(options.connectionString ?? "", "connectionString"),
      command: options.psqlCommand ?? "psql"
    });
    const store = new SocietyPostgresStore({
      client,
      eventsRef: `${quotePostgresIdent(schema)}.${quotePostgresIdent(eventsTable)}`,
      snapshotsRef: `${quotePostgresIdent(schema)}.${quotePostgresIdent(snapshotsTable)}`,
      partsRef: `${quotePostgresIdent(schema)}.${quotePostgresIdent(derivedName(snapshotsTable, "parts"))}`
    });
    store.setup(quotePostgresIdent(schema));
    return store;
  }

  loadSnapshot(societyId: string): SocietySchedulerSnapshot | undefined {
    const id = requireNonEmptyText(societyId, "societyId");
    // A society read back may have been written by another handle since this one last saved it (a lease
    // that moved to another node and back). Its parts rows then differ from what this handle committed,
    // so a diff against that would skip changed rows and leave a stale tail: the next persist on this
    // handle writes every parts row again, as a new handle does.
    this.committedParts.delete(id);
    // ONE statement, ONE output line. A snapshot row written by this version holds the counts of its
    // members, assignments and commitments, whose entries are rows of the parts table, and only the last
    // ledger event, whose ledger is the events table up to the snapshot's last seq (see `persist`). A row
    // written by an older version holds everything and is returned as stored.
    const rows = this.client.query(
      `SELECT jsonb_build_object(
         'snapshot', payload_json,
         'ledger', CASE
           WHEN jsonb_typeof(payload_json->'ledger') <> 'array' THEN NULL
           WHEN jsonb_array_length(payload_json->'ledger') <= max_event_seq THEN (
             SELECT COALESCE(jsonb_agg(e.payload_json ORDER BY e.event_seq), '[]'::jsonb)
               FROM ${this.eventsRef} e
              WHERE e.society_id = ${this.snapshotsRef}.society_id AND e.event_seq <= ${this.snapshotsRef}.max_event_seq
           )
         END,
         'parts', CASE WHEN jsonb_typeof(payload_json->'parts') = 'object' THEN (
           SELECT COALESCE(jsonb_object_agg(grouped.part, grouped.entries), '{}'::jsonb) FROM (
             SELECT p.part, jsonb_agg(p.payload_json ORDER BY p.position) AS entries
               FROM ${this.partsRef} p
              WHERE p.society_id = ${this.snapshotsRef}.society_id
              GROUP BY p.part
           ) grouped
         ) END
       )::text AS payload_json
       FROM ${this.snapshotsRef} WHERE society_id = $1`,
      [id]
    );
    const row = rows[0];
    if (row === undefined) {
      return undefined;
    }
    const document = this.parseJson(row["payload_json"], "snapshot payload is not valid JSON", { societyId: id });
    const fields = typeof document === "object" && document !== null ? (document as { snapshot?: unknown; ledger?: unknown; parts?: unknown }) : {};
    const withParts = this.assembleParts(fields.snapshot, fields.parts, id);
    const parsed =
      Array.isArray(fields.ledger) &&
      typeof withParts === "object" && withParts !== null && Array.isArray((withParts as { ledger?: unknown }).ledger) &&
      fields.ledger.length > (withParts as { ledger: unknown[] }).ledger.length
        ? { ...withParts, ledger: fields.ledger }
        : withParts;
    if (!isSocietySnapshot(parsed, id)) {
      throw this.corrupt("snapshot payload is not a well-formed SocietySchedulerSnapshot", { societyId: id });
    }
    return parsed;
  }

  loadLedger(societyId: string): readonly SocietyEvent[] {
    const id = requireNonEmptyText(societyId, "societyId");
    const rows = this.client.query(
      `SELECT payload_json::text AS payload_json FROM ${this.eventsRef} WHERE society_id = $1 ORDER BY event_seq ASC`,
      [id]
    );
    const events: SocietyEvent[] = [];
    for (const [index, row] of rows.entries()) {
      const parsed = this.parseJson(row["payload_json"], "event payload is not valid JSON", { societyId: id, rowIndex: index });
      if (!isSocietyEvent(parsed, id)) {
        throw this.corrupt("event payload is not a well-formed SocietyEvent", { societyId: id, rowIndex: index });
      }
      events.push(parsed);
    }
    return events;
  }

  listSummaries(): readonly SocietyPersistenceSummary[] {
    const rows = this.client.query(`
      SELECT jsonb_build_object(
        'societyId', e.society_id,
        'events', COUNT(*),
        'lastEventAt', (
          SELECT last.event_at
          FROM ${this.eventsRef} last
          WHERE last.society_id = e.society_id
          ORDER BY last.event_seq DESC
          LIMIT 1
        )
      )::text AS payload_json
      FROM ${this.eventsRef} e
      GROUP BY e.society_id
      ORDER BY e.society_id ASC
    `);
    return rows.flatMap((row) => {
      const parsed = this.parseJson(row["payload_json"], "summary payload is not valid JSON");
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return [];
      }
      const record = parsed as Record<string, unknown>;
      const id = typeof record["societyId"] === "string" && record["societyId"].length > 0 ? record["societyId"] : undefined;
      const events = Number(record["events"] ?? 0);
      if (id === undefined || !Number.isInteger(events) || events <= 0) {
        return [];
      }
      const lastEventAt = typeof record["lastEventAt"] === "string" ? record["lastEventAt"] : undefined;
      return [{ id, events, ...(lastEventAt !== undefined ? { lastEventAt } : {}) }];
    });
  }

  persist(societyId: string, events: readonly SocietyEvent[], snapshot: SocietySchedulerSnapshot): void {
    const id = requireNonEmptyText(societyId, "societyId");
    if (!isSocietySnapshot(snapshot, id)) {
      throw new SocietyPostgresStoreError("invalid_argument", "snapshot must match the target society id.", { societyId: id });
    }
    for (const event of events) {
      if (!isSocietyEvent(event, id) || event.seq === undefined) {
        throw new SocietyPostgresStoreError("invalid_argument", "events must be ledger-recorded SocietyEvent rows for the target society.", {
          societyId: id,
          eventId: typeof event === "object" && event !== null ? String((event as { readonly id?: unknown }).id ?? "") : ""
        });
      }
    }

    const parts: string[] = ["BEGIN;"];
    const params: unknown[] = [];
    // The snapshot row below keeps only the last ledger event, so the events table must hold the whole
    // ledger. The first persist of a society on this handle therefore also writes the ledger events it
    // was not given (a scheduler that had events before it was made durable), skipping any already
    // stored. Later persists send only their new events.
    const given = new Set(events.map((event) => event.seq));
    const backfill = this.ledgerComplete.has(id) ? [] : snapshot.ledger.filter((event) => typeof event.seq === "number" && !given.has(event.seq));
    for (const event of backfill) {
      if (!isSocietyEvent(event, id)) {
        throw new SocietyPostgresStoreError("invalid_argument", "snapshot ledger must hold ledger-recorded SocietyEvent rows for the target society.", { societyId: id });
      }
    }
    for (const [index, event] of [...backfill, ...events].entries()) {
      const onConflict = index < backfill.length ? " ON CONFLICT DO NOTHING" : "";
      parts.push(`
        INSERT INTO ${this.eventsRef} (
          society_id,
          event_seq,
          event_id,
          event_kind,
          schedule_action,
          event_at,
          sender_id,
          payload_json
        ) VALUES ($${params.length + 1}, $${params.length + 2}, $${params.length + 3}, $${params.length + 4}, $${params.length + 5}, $${params.length + 6}, $${params.length + 7}, $${params.length + 8}::jsonb)${onConflict};
      `);
      params.push(
        id,
        event.seq,
        event.id,
        event.kind,
        event.scheduleAction ?? null,
        event.at,
        event.sender.id,
        JSON.stringify(event)
      );
    }
    const maxSeq = snapshot.ledger.reduce((max, event) => Math.max(max, event.seq ?? -1), -1);
    // The ledger lives in the events table, so the snapshot row keeps only its last event, as the file
    // store does, and `loadSnapshot` reads the ledger back from the events table. Writing the whole
    // ledger into the snapshot on every change made each change cost O(ledger).
    const lastEvent = snapshot.ledger.length > 0 ? snapshot.ledger[snapshot.ledger.length - 1] : undefined;
    // Members, assignments and commitments are rows of the parts table, one per entry and position, and
    // only the rows whose JSON differs from what this handle last committed are written (a handle that has
    // committed nothing for this society writes them all and clears any stale tail). The snapshot row
    // keeps their counts. Rewriting the three arrays on every change cost O(society) per change.
    const committed = this.committedParts.get(id);
    const nextParts = {} as Record<SnapshotPart, string[]>;
    const counts = {} as Record<SnapshotPart, number>;
    for (const part of SNAPSHOT_PARTS) {
      const entries = snapshot[part].map((entry) => JSON.stringify(entry));
      nextParts[part] = entries;
      counts[part] = entries.length;
      const before = committed?.[part];
      for (const [position, json] of entries.entries()) {
        if (before?.[position] === json) continue;
        parts.push(`
          INSERT INTO ${this.partsRef} (society_id, part, position, payload_json)
          VALUES ($${params.length + 1}, $${params.length + 2}, $${params.length + 3}, $${params.length + 4}::jsonb)
          ON CONFLICT (society_id, part, position) DO UPDATE SET payload_json = excluded.payload_json;
        `);
        params.push(id, part, position, json);
      }
      if (before === undefined || before.length > entries.length) {
        parts.push(`DELETE FROM ${this.partsRef} WHERE society_id = $${params.length + 1} AND part = $${params.length + 2} AND position >= $${params.length + 3};`);
        params.push(id, part, entries.length);
      }
    }
    // The three arrays are left out of the row, not emptied, so an older version reading it refuses it as
    // malformed instead of booting an empty society.
    const { members: _members, assignments: _assignments, commitments: _commitments, ...header } = snapshot;
    const compactSnapshot = { ...header, parts: counts, ledger: lastEvent !== undefined ? [lastEvent] : [] };
    parts.push(`
      INSERT INTO ${this.snapshotsRef} (
        society_id,
        updated_at,
        max_event_seq,
        payload_json
      ) VALUES ($${params.length + 1}, $${params.length + 2}, $${params.length + 3}, $${params.length + 4}::jsonb)
      ON CONFLICT(society_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        max_event_seq = excluded.max_event_seq,
        payload_json = excluded.payload_json;
    `);
    params.push(id, snapshot.generatedAt, maxSeq, JSON.stringify(compactSnapshot));
    parts.push("COMMIT;");
    try {
      this.client.query(parts.join("\n"), params);
    } catch (error) {
      // A failed save may or may not have committed (a timeout can come after the commit), so what this
      // handle committed before is no longer a safe base: the next persist writes every parts row again.
      this.committedParts.delete(id);
      throw error;
    }
    this.ledgerComplete.add(id);
    this.committedParts.set(id, nextParts);
  }

  /**
   * A snapshot row with `parts` counts gets its members, assignments and commitments back from the parts
   * rows; a count the rows do not match is corrupt, never padded or cut. A row without `parts` is returned
   * as stored.
   */
  private assembleParts(stored: unknown, partRows: unknown, societyId: string): unknown {
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return stored;
    const record = stored as Record<string, unknown>;
    const counts = record["parts"];
    if (counts === undefined) return stored;
    if (typeof counts !== "object" || counts === null || Array.isArray(counts)) {
      throw this.corrupt("snapshot parts counts are not an object", { societyId });
    }
    const rowsByPart = (typeof partRows === "object" && partRows !== null ? partRows : {}) as Record<string, unknown>;
    const { parts: _counts, ...rest } = record;
    const assembled: Record<string, unknown> = { ...rest };
    for (const part of SNAPSHOT_PARTS) {
      const expected = (counts as Record<string, unknown>)[part];
      const entries = Object.hasOwn(rowsByPart, part) ? rowsByPart[part] : [];
      if (typeof expected !== "number" || !Array.isArray(entries) || entries.length !== expected) {
        throw this.corrupt(`snapshot ${part} rows do not match the stored count`, { societyId });
      }
      assembled[part] = entries;
    }
    return assembled;
  }

  close(): void {
    this.client.close?.();
  }

  private setup(schemaRef: string): void {
    this.client.query(`
      CREATE SCHEMA IF NOT EXISTS ${schemaRef};
      CREATE TABLE IF NOT EXISTS ${this.eventsRef} (
        row_seq BIGSERIAL PRIMARY KEY,
        society_id TEXT NOT NULL,
        event_seq BIGINT NOT NULL,
        event_id TEXT NOT NULL,
        event_kind TEXT NOT NULL,
        schedule_action TEXT,
        event_at TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        payload_json JSONB NOT NULL,
        UNIQUE(society_id, event_seq),
        UNIQUE(society_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS ${this.snapshotsRef} (
        society_id TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        max_event_seq BIGINT NOT NULL,
        payload_json JSONB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${this.partsRef} (
        society_id TEXT NOT NULL,
        part TEXT NOT NULL,
        position INTEGER NOT NULL,
        payload_json JSONB NOT NULL,
        PRIMARY KEY (society_id, part, position)
      );
      CREATE INDEX IF NOT EXISTS omega_society_pg_events_society_idx ON ${this.eventsRef}(society_id);
      CREATE INDEX IF NOT EXISTS omega_society_pg_events_kind_idx ON ${this.eventsRef}(event_kind);
      CREATE INDEX IF NOT EXISTS omega_society_pg_events_at_idx ON ${this.eventsRef}(event_at);
      CREATE INDEX IF NOT EXISTS omega_society_pg_events_action_idx ON ${this.eventsRef}(schedule_action);
      CREATE INDEX IF NOT EXISTS omega_society_pg_events_sender_idx ON ${this.eventsRef}(sender_id);
    `);
  }

  private parseJson(value: unknown, reason: string, details?: Readonly<Record<string, unknown>>): unknown {
    try {
      return JSON.parse(String(value ?? ""));
    } catch {
      throw this.corrupt(reason, details);
    }
  }

  private corrupt(reason: string, details?: Readonly<Record<string, unknown>>): SocietyPostgresStoreError {
    return new SocietyPostgresStoreError(
      "corrupt_store",
      `Society Postgres store ${this.eventsRef}/${this.snapshotsRef} is corrupt: ${reason}.`,
      { eventsTable: this.eventsRef, snapshotsTable: this.snapshotsRef, ...(details ?? {}) }
    );
  }
}

class PsqlSocietyClient implements SocietyPostgresQueryClient {
  private readonly connectionString: string;
  private readonly command: string;

  constructor(input: { readonly connectionString: string; readonly command: string }) {
    this.connectionString = input.connectionString;
    this.command = input.command;
  }

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    const rendered = renderPostgresSql(sql, params);
    try {
      const output = runPsqlStatement({ command: this.command, connectionString: this.connectionString, statement: rendered });
      if (/^\s*SELECT\s+/i.test(sql)) {
        return output
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .map((line) => ({ payload_json: line }));
      }
      return [];
    } catch (error) {
      throw new SocietyPostgresStoreError(
        "invalid_argument",
        `Postgres society store query failed. Cause: ${errorSummary(error)}`
      );
    }
  }
}

function isSocietyEvent(value: unknown, societyId: string): value is SocietyEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const sender = record["sender"];
  return (
    record["protocol"] === OMEGA_SOCIETY_EVENT_PROTOCOL &&
    record["schemaVersion"] === SOCIETY_SCHEDULER_SCHEMA_VERSION &&
    typeof record["id"] === "string" &&
    (record["seq"] === undefined || (typeof record["seq"] === "number" && Number.isInteger(record["seq"]) && record["seq"] >= 0)) &&
    typeof record["kind"] === "string" &&
    record["societyId"] === societyId &&
    typeof record["summary"] === "string" &&
    typeof record["at"] === "string" &&
    typeof sender === "object" &&
    sender !== null &&
    !Array.isArray(sender) &&
    typeof (sender as Record<string, unknown>)["id"] === "string"
  );
}

function isSocietySnapshot(value: unknown, societyId: string): value is SocietySchedulerSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record["protocol"] === OMEGA_SOCIETY_EVENT_PROTOCOL &&
    record["schemaVersion"] === SOCIETY_SCHEDULER_SCHEMA_VERSION &&
    record["societyId"] === societyId &&
    typeof record["generatedAt"] === "string" &&
    Array.isArray(record["members"]) &&
    Array.isArray(record["assignments"]) &&
    Array.isArray(record["commitments"]) &&
    Array.isArray(record["ledger"]) &&
    record["ledger"].every((event) => isSocietyEvent(event, societyId))
  );
}

/** `<table>_<suffix>`, hashed when it would pass Postgres's 63-byte identifier limit. */
function derivedName(table: string, suffix: string): string {
  const full = `${table}_${suffix}`;
  if (Buffer.byteLength(full) <= 63) return full;
  const hash = createHash("sha256").update(table).digest("hex").slice(0, 8);
  return `${table.slice(0, 63 - suffix.length - 10)}_${hash}_${suffix}`;
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new SocietyPostgresStoreError("invalid_argument", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function postgresIdent(value: string, field: string): string {
  const trimmed = requireNonEmptyText(value, field);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    throw new SocietyPostgresStoreError("invalid_argument", `${field} must be a safe PostgreSQL identifier.`);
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
      throw new SocietyPostgresStoreError("invalid_argument", `Missing PostgreSQL parameter $${indexText}.`);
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
      throw new SocietyPostgresStoreError("invalid_argument", "PostgreSQL numeric parameter must be finite.");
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
