// Omega Agent Harness OS - durable process kernel wrapper.
//
// Mutations and their transition notifications are staged in an isolated process
// kernel. Storage publication precedes publication to the live kernel and listeners.
// A throwing save is reconciled by reading storage: exactly staged bytes commit,
// unchanged prior state rolls back, and an unreadable/unknown outcome quarantines
// this wrapper until it is reopened. File-store publication uses temp+rename;
// these semantics are not a physical power-loss durability guarantee.

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { transactAgentProcessKernel } from "../process/transaction.js";

import type {
  AgentProcessEvent,
  AgentProcessKernel,
  AgentProcessKernelOptions,
  AgentProcessKernelSnapshot,
  AgentProcessRecord
} from "../../harness-os-process-kernel.js";
import { AgentProcessError, createAgentProcessKernel, restoreAgentProcessKernel } from "../../harness-os-process-kernel.js";
import { readJsonSync, writeJsonAtomicSync } from "./persistence.js";
import { runPsqlStatement } from "./psql-bridge.js";

/** Kernel methods that change state; each is followed by a snapshot write-through. */
const PROCESS_MUTATORS: ReadonlySet<string> = new Set([
  "spawn",
  "start",
  "heartbeat",
  "pause",
  "resume",
  "hibernate",
  "wake",
  "requestStop",
  "stop",
  "kill",
  "fail",
  "recordSpend",
  "markStale",
  "markOrphans"
]);

/** Durable storage backend for full process-kernel snapshots. */
export interface AgentProcessKernelSnapshotStore {
  loadSnapshot(): AgentProcessKernelSnapshot | undefined;
  saveSnapshot(snapshot: AgentProcessKernelSnapshot): void;
  close?(): void;
}

/** The reason-metadata marker every preemption stamps on the durable `paused` event (P-4). */
export const PROCESS_PREEMPTED_METADATA_KEY = "preempted";

/**
 * A process kernel that ALSO exposes the P-4 `preempt` verb. Preemption is not a new lifecycle edge —
 * it is the existing `running -> paused` transition (a RESUMABLE state; `resume` returns it to `running`)
 * stamped with a preemption reason + a `{ preempted: true }` metadata marker, so a reclaimed slot is
 * distinguishable in the event log from an operator pause yet uses the SAME snapshot-safe, fail-closed
 * transition law. `createPreemptionController` (./preemption-controller.ts) pairs it with deferring the
 * victim's work item; a `defineAgentProcess` drive unwinds when it sees the transition (sdk/process-stop.ts).
 * This verb owns ONLY the durable, resumable process-record transition.
 */
export interface PreemptibleProcessKernel extends AgentProcessKernel {
  /** `running -> paused` for preemption: resumable, snapshot-persisted, marked `{ preempted: true }`. */
  preempt(id: string, reason: string): AgentProcessRecord;
}

/**
 * Preempt a running process: transition it to the RESUMABLE `paused` state through the kernel's own
 * `pause` verb (fail-closed legal-transition law), stamping the preemption `reason` and a
 * `{ [PROCESS_PREEMPTED_METADATA_KEY]: true }` marker so the reclaim is legible in the event log. Works on
 * ANY `AgentProcessKernel`; when the kernel is a {@link createDurableProcessKernel} wrapper the `pause`
 * mutator already write-throughs a snapshot, so the resumable state survives a hard kill. Throws the
 * kernel's typed transition error if the process is not `running` (only running work can be preempted).
 */
export function preemptProcess(kernel: AgentProcessKernel, id: string, reason: string): AgentProcessRecord {
  return kernel.pause(id, {
    reason: `Preempted: ${reason}`,
    metadata: { [PROCESS_PREEMPTED_METADATA_KEY]: true, preemptReason: reason }
  });
}

/** SQLite options for the process-kernel snapshot store. */
export interface AgentProcessKernelSqliteSnapshotStoreOptions {
  readonly databasePath: string;
  readonly timeoutMs?: number;
}

/** PostgreSQL options for the process-kernel snapshot store. */
export interface AgentProcessKernelPostgresSnapshotStoreOptions {
  /** PostgreSQL connection string for the default bridge: one warm connection held by a worker thread (`psql` per statement with `OMEGA_POSTGRES_BRIDGE=psql` or a custom `psqlCommand`). */
  readonly connectionString?: string;
  /** Optional sync query client for tests or embedders that provide their own bridge. */
  readonly client?: AgentProcessKernelPostgresQueryClient;
  /** Schema for process-kernel tables. Defaults to `public`. */
  readonly schema?: string;
  /** Snapshot table name. Defaults to `omega_process_kernel_snapshots`. */
  readonly snapshotsTable?: string;
  /** Current process table name. Defaults to `omega_agent_processes_current`. */
  readonly processesTable?: string;
  /** Current event table name. Defaults to `omega_agent_process_events_current`. */
  readonly eventsTable?: string;
  /** `psql` binary path/name. Defaults to `psql`. */
  readonly psqlCommand?: string;
}

export interface AgentProcessKernelPostgresQueryClient {
  query(sql: string, params?: readonly unknown[]): readonly Record<string, unknown>[];
  close?(): void;
}

/**
 * Wrap a process kernel so every mutating call persists a fresh snapshot to
 * durable storage synchronously. Reads pass through untouched. The returned value
 * is a drop-in `AgentProcessKernel` (same synchronous signatures).
 */
export function createDurableProcessKernel(
  inner: AgentProcessKernel,
  target: string | AgentProcessKernelSnapshotStore
): PreemptibleProcessKernel {
  const store = typeof target === "string" ? createFileProcessKernelSnapshotStore(target) : target;
  let quarantined = false;
  const assertUsable = (): void => {
    if (quarantined) throw new AgentProcessError("invalid_snapshot", "Process kernel quarantined after uncertain publication; reopen from storage.");
  };
  const mutate = <T>(operation: (staged: AgentProcessKernel) => T): T => {
    assertUsable();
    let publishedError: { error: unknown } | undefined;
    const out = transactAgentProcessKernel(inner, operation, (next) => {
      try {
        store.saveSnapshot(next);
      } catch (error) {
        // A save may throw AFTER publication. Never blindly roll back and later overwrite it.
        let persisted: AgentProcessKernelSnapshot | undefined;
        try { persisted = store.loadSnapshot(); }
        catch { quarantined = true; throw error; }
        if (isDeepStrictEqual(persisted, next)) {
          publishedError = { error };
          return;
        }
        // The live kernel is published only after this callback returns, so it still holds the state from
        // before the mutation. Taken here, not up front: a full copy on every mutation cost O(all processes).
        const before = inner.snapshotKernel();
        const unchanged = persisted !== undefined
          ? persisted.protocol === before.protocol && persisted.version === before.version &&
            isDeepStrictEqual(persisted.processes, before.processes)
          : before.processes.length === 0;
        if (!unchanged) quarantined = true;
        throw error;
      }
    });
    if (publishedError !== undefined) throw publishedError.error;
    return out;
  };
  return new Proxy(inner, {
    get(target, prop, receiver): unknown {
      if (prop === "preempt") {
        return (id: string, reason: string): AgentProcessRecord => mutate((staged) => preemptProcess(staged, id, reason));
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (typeof prop === "string" && PROCESS_MUTATORS.has(prop)) {
        return (...args: unknown[]): unknown => mutate((staged) => {
          const method = Reflect.get(staged, prop) as (...args: unknown[]) => unknown;
          return method.apply(staged, args);
        });
      }
      return (...args: unknown[]): unknown => {
        assertUsable();
        return (value as (...args: unknown[]) => unknown).apply(target, args);
      };
    }
  }) as PreemptibleProcessKernel;
}

/**
 * Boot a process kernel: rehydrate from `snapshotPath` when it exists (via the
 * module's `restoreAgentProcessKernel`), else start fresh; then wrap it so future
 * mutations persist. With no `snapshotPath`, returns a plain in-memory kernel.
 */
export function loadProcessKernel(options: {
  readonly snapshotPath?: string;
  readonly snapshotStore?: AgentProcessKernelSnapshotStore;
  readonly now?: () => number;
}): PreemptibleProcessKernel {
  const kernelOptions: AgentProcessKernelOptions = options.now !== undefined ? { now: options.now } : {};
  const store =
    options.snapshotStore ?? (options.snapshotPath !== undefined ? createFileProcessKernelSnapshotStore(options.snapshotPath) : undefined);
  if (store === undefined) {
    // No durable store: an in-memory kernel still gets the `preempt` verb (composing its own `pause`).
    const memoryKernel = createAgentProcessKernel(kernelOptions);
    return asPreemptible(memoryKernel);
  }
  const snapshot = store.loadSnapshot();
  const base = snapshot !== undefined ? restoreAgentProcessKernel(snapshot, kernelOptions) : createAgentProcessKernel(kernelOptions);
  return createDurableProcessKernel(base, store);
}

/** Add the `preempt` verb to a plain (non-durable) kernel without wrapping it in the snapshot Proxy. */
function asPreemptible(kernel: AgentProcessKernel): PreemptibleProcessKernel {
  const extended = kernel as AgentProcessKernel & { preempt?: PreemptibleProcessKernel["preempt"] };
  if (typeof extended.preempt !== "function") {
    extended.preempt = (id: string, reason: string): AgentProcessRecord => preemptProcess(kernel, id, reason);
  }
  return extended as PreemptibleProcessKernel;
}

/** File-backed snapshot store preserving the original `<rootDir>/process/kernel.snapshot.json` behavior. */
export function createFileProcessKernelSnapshotStore(snapshotPath: string): AgentProcessKernelSnapshotStore {
  return {
    loadSnapshot: () => readJsonSync<AgentProcessKernelSnapshot>(snapshotPath),
    saveSnapshot: (snapshot) => writeJsonAtomicSync(snapshotPath, snapshot)
  };
}

/** Open a synchronous SQLite-backed process-kernel snapshot store. */
export function createAgentProcessKernelSqliteSnapshotStore(
  options: AgentProcessKernelSqliteSnapshotStoreOptions
): AgentProcessKernelSnapshotStore {
  return AgentProcessKernelSqliteSnapshotStore.open(options);
}

/** Open a synchronous Postgres-backed process-kernel snapshot store. */
export function createAgentProcessKernelPostgresSnapshotStore(
  options: AgentProcessKernelPostgresSnapshotStoreOptions
): AgentProcessKernelSnapshotStore {
  return AgentProcessKernelPostgresSnapshotStore.open(options);
}

interface AgentProcessSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): AgentProcessSqliteStatement;
  close(): void;
}

interface AgentProcessSqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
}

interface AgentProcessSqliteModule {
  readonly DatabaseSync: new (databasePath: string, options?: { timeout?: number; defensive?: boolean }) => AgentProcessSqliteDatabase;
}

class AgentProcessKernelSqliteSnapshotStore implements AgentProcessKernelSnapshotStore {
  private constructor(private readonly db: AgentProcessSqliteDatabase) {}

  static open(options: AgentProcessKernelSqliteSnapshotStoreOptions): AgentProcessKernelSqliteSnapshotStore {
    const databasePath = requireNonEmptyText(options.databasePath, "databasePath");
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    const sqlite = importProcessNodeSqlite();
    const db = new sqlite.DatabaseSync(databasePath, {
      timeout: options.timeoutMs ?? 5_000,
      defensive: true
    });
    db.exec("PRAGMA foreign_keys = ON;");
    if (databasePath !== ":memory:") {
      switchToWal(db, "process-kernel", options.timeoutMs ?? 5_000);
    }
    setupProcessKernelSchema(db);
    return new AgentProcessKernelSqliteSnapshotStore(db);
  }

  loadSnapshot(): AgentProcessKernelSnapshot | undefined {
    const row = this.db
      .prepare("SELECT payload_json FROM omega_process_kernel_snapshots ORDER BY snapshot_seq DESC LIMIT 1")
      .get() as { readonly payload_json?: unknown } | undefined;
    if (row?.payload_json === undefined) {
      return undefined;
    }
    return JSON.parse(String(row.payload_json)) as AgentProcessKernelSnapshot;
  }

  saveSnapshot(snapshot: AgentProcessKernelSnapshot): void {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          "INSERT INTO omega_process_kernel_snapshots (captured_at, process_count, payload_json) VALUES (?, ?, ?)"
        )
        .run(snapshot.capturedAt, snapshot.processes.length, JSON.stringify(snapshot));
      this.db.prepare("DELETE FROM omega_agent_process_events_current").run();
      this.db.prepare("DELETE FROM omega_agent_processes_current").run();
      const insertProcess = this.db.prepare(`
        INSERT INTO omega_agent_processes_current (
          process_id,
          kind,
          status,
          agent_id,
          agent_name,
          society_id,
          session_id,
          trace_id,
          parent_process_id,
          host,
          role,
          duty,
          cost_usd,
          tokens,
          wall_ms,
          created_at,
          started_at,
          updated_at,
          heartbeat_at,
          stale_since,
          orphaned_since,
          ended_at,
          end_reason,
          end_reason_category,
          event_count,
          payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertEvent = this.db.prepare(`
        INSERT INTO omega_agent_process_events_current (
          process_id,
          event_seq,
          event_id,
          event_type,
          at,
          from_status,
          to_status,
          category,
          payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const record of snapshot.processes) {
        insertProcessRow(insertProcess, record);
        for (const event of record.events) {
          insertEventRow(insertEvent, event);
        }
      }
      this.db.exec("COMMIT;");
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* SQLite already ended it: a full disk, an I/O error. The first error is the one to report. */ }
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}

class AgentProcessKernelPostgresSnapshotStore implements AgentProcessKernelSnapshotStore {
  private readonly client: AgentProcessKernelPostgresQueryClient;
  private readonly snapshotsRef: string;
  private readonly processesRef: string;
  private readonly eventsRef: string;
  private readonly lastPersistedProcesses = new Map<string, { readonly payloadJson: string; readonly eventCount: number }>();

  private constructor(input: {
    readonly client: AgentProcessKernelPostgresQueryClient;
    readonly snapshotsRef: string;
    readonly processesRef: string;
    readonly eventsRef: string;
  }) {
    this.client = input.client;
    this.snapshotsRef = input.snapshotsRef;
    this.processesRef = input.processesRef;
    this.eventsRef = input.eventsRef;
  }

  static open(options: AgentProcessKernelPostgresSnapshotStoreOptions): AgentProcessKernelPostgresSnapshotStore {
    const schema = postgresIdent(options.schema ?? "public", "schema");
    const snapshotsTable = postgresIdent(options.snapshotsTable ?? "omega_process_kernel_snapshots", "snapshotsTable");
    const processesTable = postgresIdent(options.processesTable ?? "omega_agent_processes_current", "processesTable");
    const eventsTable = postgresIdent(options.eventsTable ?? "omega_agent_process_events_current", "eventsTable");
    const client = options.client ?? new PsqlAgentProcessKernelClient({
      connectionString: requireNonEmptyText(options.connectionString ?? "", "connectionString"),
      command: options.psqlCommand ?? "psql"
    });
    const store = new AgentProcessKernelPostgresSnapshotStore({
      client,
      snapshotsRef: `${quotePostgresIdent(schema)}.${quotePostgresIdent(snapshotsTable)}`,
      processesRef: `${quotePostgresIdent(schema)}.${quotePostgresIdent(processesTable)}`,
      eventsRef: `${quotePostgresIdent(schema)}.${quotePostgresIdent(eventsTable)}`
    });
    store.setup(quotePostgresIdent(schema));
    return store;
  }

  loadSnapshot(): AgentProcessKernelSnapshot | undefined {
    // ONE statement, ONE output line (a client may return one `payload_json` row per line of a SELECT). A
    // snapshot row written by this version is a header plus the process ids in snapshot order; the records
    // come from the processes table, which the same transaction keeps current. A row written by an older
    // version carries the whole `processes` array and is read as it is.
    const rows = this.client.query(
      `SELECT jsonb_build_object(
         'snapshot', s.payload_json,
         'records', CASE WHEN jsonb_typeof(s.payload_json->'processIds') = 'array' THEN (
           SELECT COALESCE(jsonb_object_agg(p.process_id, p.payload_json), '{}'::jsonb)
             FROM ${this.processesRef} p
            WHERE p.process_id IN (SELECT jsonb_array_elements_text(s.payload_json->'processIds'))
         ) END
       )::text AS payload_json
       FROM ${this.snapshotsRef} s ORDER BY s.snapshot_seq DESC LIMIT 1`
    );
    const row = rows[0];
    if (row === undefined) {
      return undefined;
    }
    const snapshot = assembleProcessKernelSnapshot(JSON.parse(String(row["payload_json"])));
    this.lastPersistedProcesses.clear();
    for (const record of snapshot.processes) {
      this.lastPersistedProcesses.set(record.ref.id, {
        payloadJson: JSON.stringify(record),
        eventCount: record.events.length
      });
    }
    return snapshot;
  }

  saveSnapshot(snapshot: AgentProcessKernelSnapshot): void {
    const parts: string[] = ["BEGIN;"];
    const params: unknown[] = [];
    parts.push(`
      INSERT INTO ${this.snapshotsRef} (
        captured_at,
        process_count,
        payload_json
      ) VALUES ($${params.length + 1}, $${params.length + 2}, $${params.length + 3}::jsonb);
    `);
    // The snapshot row is a header plus the ids, not the whole table again: each record is already in
    // the processes table below (written only when it changed), so a save sends what changed instead of
    // every process and every event on each mutation.
    const header: ProcessKernelSnapshotHeader = {
      protocol: snapshot.protocol,
      version: snapshot.version,
      capturedAt: snapshot.capturedAt,
      processIds: snapshot.processes.map((record) => record.ref.id)
    };
    params.push(snapshot.capturedAt, snapshot.processes.length, JSON.stringify(header));
    // Keep snapshot history bounded so omega_process_kernel_snapshots never grows without limit.
    parts.push(`
      DELETE FROM ${this.snapshotsRef}
      WHERE snapshot_seq < (SELECT COALESCE(MAX(snapshot_seq), 0) - 9 FROM ${this.snapshotsRef});
    `);

    const nextIds = new Set<string>();
    const nextCache = new Map<string, { readonly payloadJson: string; readonly eventCount: number }>();

    for (const record of snapshot.processes) {
      const pid = record.ref.id;
      nextIds.add(pid);
      const payloadJson = JSON.stringify(record);
      nextCache.set(pid, { payloadJson, eventCount: record.events.length });

      const prev = this.lastPersistedProcesses.get(pid);
      if (prev !== undefined && prev.payloadJson === payloadJson) {
        continue;
      }

      parts.push(`
        INSERT INTO ${this.processesRef} (
          process_id,
          kind,
          status,
          agent_id,
          agent_name,
          society_id,
          session_id,
          trace_id,
          parent_process_id,
          host,
          role,
          duty,
          cost_usd,
          tokens,
          wall_ms,
          created_at,
          started_at,
          updated_at,
          heartbeat_at,
          stale_since,
          orphaned_since,
          ended_at,
          end_reason,
          end_reason_category,
          event_count,
          payload_json
        ) VALUES ($${params.length + 1}, $${params.length + 2}, $${params.length + 3}, $${params.length + 4}, $${params.length + 5}, $${params.length + 6}, $${params.length + 7}, $${params.length + 8}, $${params.length + 9}, $${params.length + 10}, $${params.length + 11}, $${params.length + 12}, $${params.length + 13}, $${params.length + 14}, $${params.length + 15}, $${params.length + 16}, $${params.length + 17}, $${params.length + 18}, $${params.length + 19}, $${params.length + 20}, $${params.length + 21}, $${params.length + 22}, $${params.length + 23}, $${params.length + 24}, $${params.length + 25}, $${params.length + 26}::jsonb)
        ON CONFLICT (process_id) DO UPDATE SET
          kind = EXCLUDED.kind,
          status = EXCLUDED.status,
          agent_id = EXCLUDED.agent_id,
          agent_name = EXCLUDED.agent_name,
          society_id = EXCLUDED.society_id,
          session_id = EXCLUDED.session_id,
          trace_id = EXCLUDED.trace_id,
          parent_process_id = EXCLUDED.parent_process_id,
          host = EXCLUDED.host,
          role = EXCLUDED.role,
          duty = EXCLUDED.duty,
          cost_usd = EXCLUDED.cost_usd,
          tokens = EXCLUDED.tokens,
          wall_ms = EXCLUDED.wall_ms,
          created_at = EXCLUDED.created_at,
          started_at = EXCLUDED.started_at,
          updated_at = EXCLUDED.updated_at,
          heartbeat_at = EXCLUDED.heartbeat_at,
          stale_since = EXCLUDED.stale_since,
          orphaned_since = EXCLUDED.orphaned_since,
          ended_at = EXCLUDED.ended_at,
          end_reason = EXCLUDED.end_reason,
          end_reason_category = EXCLUDED.end_reason_category,
          event_count = EXCLUDED.event_count,
          payload_json = EXCLUDED.payload_json;
      `);
      params.push(...postgresProcessParams(record));

      const startEventIndex = prev !== undefined && prev.eventCount <= record.events.length ? prev.eventCount : 0;
      for (let eIdx = startEventIndex; eIdx < record.events.length; eIdx += 1) {
        const event = record.events[eIdx]!;
        parts.push(`
          INSERT INTO ${this.eventsRef} (
            process_id,
            event_seq,
            event_id,
            event_type,
            at,
            from_status,
            to_status,
            category,
            payload_json
          ) VALUES ($${params.length + 1}, $${params.length + 2}, $${params.length + 3}, $${params.length + 4}, $${params.length + 5}, $${params.length + 6}, $${params.length + 7}, $${params.length + 8}, $${params.length + 9}::jsonb)
          ON CONFLICT (process_id, event_seq) DO UPDATE SET
            event_id = EXCLUDED.event_id,
            event_type = EXCLUDED.event_type,
            at = EXCLUDED.at,
            from_status = EXCLUDED.from_status,
            to_status = EXCLUDED.to_status,
            category = EXCLUDED.category,
            payload_json = EXCLUDED.payload_json;
        `);
        params.push(...postgresEventParams(event));
      }
    }

    for (const prevId of this.lastPersistedProcesses.keys()) {
      if (!nextIds.has(prevId)) {
        parts.push(`DELETE FROM ${this.processesRef} WHERE process_id = $${params.length + 1};`);
        params.push(prevId);
      }
    }

    parts.push("COMMIT;");
    this.client.query(parts.join("\n"), params);

    this.lastPersistedProcesses.clear();
    for (const [k, v] of nextCache) {
      this.lastPersistedProcesses.set(k, v);
    }
  }

  close(): void {
    this.client.close?.();
  }

  private setup(schemaRef: string): void {
    this.client.query(`
      CREATE SCHEMA IF NOT EXISTS ${schemaRef};
      CREATE TABLE IF NOT EXISTS ${this.snapshotsRef} (
        snapshot_seq BIGSERIAL PRIMARY KEY,
        captured_at TEXT NOT NULL,
        process_count BIGINT NOT NULL,
        payload_json JSONB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${this.processesRef} (
        process_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        agent_id TEXT,
        agent_name TEXT,
        society_id TEXT,
        session_id TEXT,
        trace_id TEXT,
        parent_process_id TEXT,
        host TEXT,
        role TEXT NOT NULL,
        duty TEXT,
        cost_usd DOUBLE PRECISION NOT NULL,
        tokens DOUBLE PRECISION NOT NULL,
        wall_ms DOUBLE PRECISION NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        updated_at TEXT NOT NULL,
        heartbeat_at TEXT,
        stale_since TEXT,
        orphaned_since TEXT,
        ended_at TEXT,
        end_reason TEXT,
        end_reason_category TEXT,
        event_count BIGINT NOT NULL,
        payload_json JSONB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${this.eventsRef} (
        process_id TEXT NOT NULL REFERENCES ${this.processesRef}(process_id) ON DELETE CASCADE,
        event_seq BIGINT NOT NULL,
        event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        at TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT,
        category TEXT,
        payload_json JSONB NOT NULL,
        PRIMARY KEY (process_id, event_seq)
      );
      CREATE INDEX IF NOT EXISTS omega_process_kernel_pg_snapshots_captured_idx ON ${this.snapshotsRef}(captured_at);
      CREATE INDEX IF NOT EXISTS omega_process_kernel_pg_process_status_idx ON ${this.processesRef}(status);
      CREATE INDEX IF NOT EXISTS omega_process_kernel_pg_process_kind_idx ON ${this.processesRef}(kind);
      CREATE INDEX IF NOT EXISTS omega_process_kernel_pg_process_agent_idx ON ${this.processesRef}(agent_id);
      CREATE INDEX IF NOT EXISTS omega_process_kernel_pg_process_society_idx ON ${this.processesRef}(society_id);
      CREATE INDEX IF NOT EXISTS omega_process_kernel_pg_process_parent_idx ON ${this.processesRef}(parent_process_id);
      CREATE INDEX IF NOT EXISTS omega_process_kernel_pg_process_updated_idx ON ${this.processesRef}(updated_at);
      CREATE INDEX IF NOT EXISTS omega_process_kernel_pg_event_type_idx ON ${this.eventsRef}(event_type);
      CREATE INDEX IF NOT EXISTS omega_process_kernel_pg_event_at_idx ON ${this.eventsRef}(at);
    `);
  }
}

function setupProcessKernelSchema(db: AgentProcessSqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_process_kernel_snapshots (
      snapshot_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      captured_at TEXT NOT NULL,
      process_count INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS omega_agent_processes_current (
      process_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      agent_id TEXT,
      agent_name TEXT,
      society_id TEXT,
      session_id TEXT,
      trace_id TEXT,
      parent_process_id TEXT,
      host TEXT,
      role TEXT NOT NULL,
      duty TEXT,
      cost_usd REAL NOT NULL,
      tokens REAL NOT NULL,
      wall_ms REAL NOT NULL,
      created_at TEXT NOT NULL,
      started_at TEXT,
      updated_at TEXT NOT NULL,
      heartbeat_at TEXT,
      stale_since TEXT,
      orphaned_since TEXT,
      ended_at TEXT,
      end_reason TEXT,
      end_reason_category TEXT,
      event_count INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS omega_agent_process_events_current (
      process_id TEXT NOT NULL,
      event_seq INTEGER NOT NULL,
      event_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      at TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      category TEXT,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (process_id, event_seq),
      FOREIGN KEY (process_id) REFERENCES omega_agent_processes_current(process_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_process_kernel_snapshots_captured_idx ON omega_process_kernel_snapshots(captured_at);
    CREATE INDEX IF NOT EXISTS omega_agent_processes_current_status_idx ON omega_agent_processes_current(status);
    CREATE INDEX IF NOT EXISTS omega_agent_processes_current_kind_idx ON omega_agent_processes_current(kind);
    CREATE INDEX IF NOT EXISTS omega_agent_processes_current_agent_idx ON omega_agent_processes_current(agent_id);
    CREATE INDEX IF NOT EXISTS omega_agent_processes_current_society_idx ON omega_agent_processes_current(society_id);
    CREATE INDEX IF NOT EXISTS omega_agent_processes_current_parent_idx ON omega_agent_processes_current(parent_process_id);
    CREATE INDEX IF NOT EXISTS omega_agent_processes_current_updated_idx ON omega_agent_processes_current(updated_at);
    CREATE INDEX IF NOT EXISTS omega_agent_process_events_current_type_idx ON omega_agent_process_events_current(event_type);
    CREATE INDEX IF NOT EXISTS omega_agent_process_events_current_at_idx ON omega_agent_process_events_current(at);
  `);
}

function insertProcessRow(statement: AgentProcessSqliteStatement, record: AgentProcessRecord): void {
  statement.run(
    record.ref.id,
    record.kind,
    record.status,
    sqliteNullableText(record.ref.agentId),
    sqliteNullableText(record.ref.agentName),
    sqliteNullableText(record.ref.societyId),
    sqliteNullableText(record.ref.sessionId),
    sqliteNullableText(record.ref.traceId),
    sqliteNullableText(record.ref.parentProcessId),
    sqliteNullableText(record.ref.host),
    record.identity.role,
    sqliteNullableText(record.identity.duty),
    record.spend.costUsd,
    record.spend.tokens,
    record.spend.wallMs,
    record.createdAt,
    sqliteNullableText(record.startedAt),
    record.updatedAt,
    sqliteNullableText(record.heartbeatAt),
    sqliteNullableText(record.staleSince),
    sqliteNullableText(record.orphanedSince),
    sqliteNullableText(record.endedAt),
    sqliteNullableText(record.endReason),
    sqliteNullableText(record.endReasonCategory),
    record.events.length,
    JSON.stringify(record)
  );
}

function insertEventRow(statement: AgentProcessSqliteStatement, event: AgentProcessEvent): void {
  statement.run(
    event.processId,
    event.seq,
    event.id,
    event.type,
    event.at,
    sqliteNullableText(event.fromStatus),
    sqliteNullableText(event.toStatus),
    sqliteNullableText(event.category),
    JSON.stringify(event)
  );
}

/** What a Postgres snapshot row holds from this version on: the snapshot without its records. */
interface ProcessKernelSnapshotHeader {
  readonly protocol: AgentProcessKernelSnapshot["protocol"];
  readonly version: AgentProcessKernelSnapshot["version"];
  readonly capturedAt: string;
  readonly processIds: readonly string[];
}

/**
 * Rebuild a snapshot from `loadSnapshot`'s one-line answer: `{ snapshot, records }`. A legacy row (whole
 * `processes` array) comes back as stored; a header row gets its records, in its id order, from `records`
 * (process id -> record). A header naming a process the table no longer has is refused, never guessed.
 */
function assembleProcessKernelSnapshot(document: unknown): AgentProcessKernelSnapshot {
  const doc = (typeof document === "object" && document !== null ? document : {}) as {
    readonly snapshot?: unknown;
    readonly records?: unknown;
  };
  const stored = (typeof doc.snapshot === "object" && doc.snapshot !== null ? doc.snapshot : {}) as Record<string, unknown>;
  if (Array.isArray(stored["processes"])) {
    return stored as unknown as AgentProcessKernelSnapshot;
  }
  const ids = stored["processIds"];
  const records = (typeof doc.records === "object" && doc.records !== null ? doc.records : {}) as Record<string, unknown>;
  if (!Array.isArray(ids)) {
    throw new AgentProcessError("invalid_snapshot", "Postgres process-kernel snapshot row has neither processes nor processIds.");
  }
  const processes = ids.map((id) => {
    const record = typeof id === "string" && Object.hasOwn(records, id) ? records[id] : undefined;
    if (record === undefined) {
      throw new AgentProcessError(
        "invalid_snapshot",
        `Postgres process-kernel snapshot names process ${String(id)}, but the processes table has no row for it.`
      );
    }
    return record as AgentProcessRecord;
  });
  return {
    protocol: stored["protocol"],
    version: stored["version"],
    capturedAt: stored["capturedAt"],
    processes
  } as AgentProcessKernelSnapshot;
}

class PsqlAgentProcessKernelClient implements AgentProcessKernelPostgresQueryClient {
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
      throw new AgentProcessError(
        "invalid_argument",
        `Postgres process-kernel snapshot query failed. Cause: ${errorSummary(error)}`
      );
    }
  }
}

function postgresProcessParams(record: AgentProcessRecord): readonly unknown[] {
  return [
    record.ref.id,
    record.kind,
    record.status,
    nullableText(record.ref.agentId),
    nullableText(record.ref.agentName),
    nullableText(record.ref.societyId),
    nullableText(record.ref.sessionId),
    nullableText(record.ref.traceId),
    nullableText(record.ref.parentProcessId),
    nullableText(record.ref.host),
    record.identity.role,
    nullableText(record.identity.duty),
    record.spend.costUsd,
    record.spend.tokens,
    record.spend.wallMs,
    record.createdAt,
    nullableText(record.startedAt),
    record.updatedAt,
    nullableText(record.heartbeatAt),
    nullableText(record.staleSince),
    nullableText(record.orphanedSince),
    nullableText(record.endedAt),
    nullableText(record.endReason),
    nullableText(record.endReasonCategory),
    record.events.length,
    JSON.stringify(record)
  ];
}

function postgresEventParams(event: AgentProcessEvent): readonly unknown[] {
  return [
    event.processId,
    event.seq,
    event.id,
    event.type,
    event.at,
    nullableText(event.fromStatus),
    nullableText(event.toStatus),
    nullableText(event.category),
    JSON.stringify(event)
  ];
}

function importProcessNodeSqlite(): AgentProcessSqliteModule {
  const require = createRequire(import.meta.url);
  try {
    return require("node:sqlite") as AgentProcessSqliteModule;
  } catch (error) {
    throw new AgentProcessError(
      "invalid_argument",
      `SQLite process-kernel snapshots require Node's node:sqlite module. Cause: ${errorSummary(error)}`
    );
  }
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new AgentProcessError("invalid_argument", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function postgresIdent(value: string, field: string): string {
  const trimmed = requireNonEmptyText(value, field);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    throw new AgentProcessError("invalid_argument", `${field} must be a safe PostgreSQL identifier.`);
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
      throw new AgentProcessError("invalid_argument", `Missing PostgreSQL parameter $${indexText}.`);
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
      throw new AgentProcessError("invalid_argument", "PostgreSQL numeric parameter must be finite.");
    }
    return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

function sqliteNullableText(value: string | undefined): string | null {
  return value ?? null;
}

function nullableText(value: string | undefined): string | null {
  return value ?? null;
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Imported last (imports are hoisted): docs and pins name lines of this file by number.
import { switchToWal } from "../../sqlite-wal.js";
