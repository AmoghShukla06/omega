import { mkdir } from "node:fs/promises";
import path from "node:path";
import { runWithColdInitRetry } from "@omega/core";
import {
  createRepairRunRecord,
  filterRepairRunRecords,
  isRepairRunRecord,
  repairRunRecordToJson
} from "./repair-store.js";
import {
  createTerminalBenchScheduledRunRecord,
  filterScheduledRunRecords,
  isScheduledRunRecord,
  terminalBenchScheduledRunRecordId,
  terminalBenchScheduledRunRecordToJson
} from "./schedule-runs.js";
import type {
  TerminalBenchRepairRunFilter,
  TerminalBenchRepairRunRecord,
  TerminalBenchRepairRunRecordInput,
  TerminalBenchRepairRunStatus,
  TerminalBenchRepairRunStore,
  TerminalBenchScheduledRunRecord,
  TerminalBenchScheduledRunRecordFilter,
  TerminalBenchScheduledRunRecordInput,
  TerminalBenchScheduledRunRecordStatus,
  TerminalBenchScheduledRunRecordStore
} from "./types.js";

export interface SqliteTerminalBenchStoreOptions {
  readonly timeoutMs?: number;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteModule {
  readonly DatabaseSync: new (databasePath: string, options?: { timeout?: number; defensive?: boolean }) => SqliteDatabase;
}

export class SqliteTerminalBenchRepairRunStore implements TerminalBenchRepairRunStore {
  private inTransaction = false;

  private constructor(private readonly db: SqliteDatabase) {}

  static async open(
    databasePath: string,
    options: SqliteTerminalBenchStoreOptions = {}
  ): Promise<SqliteTerminalBenchRepairRunStore> {
    const db = await openDatabase(databasePath, options);
    setupRepairRunSchema(db);
    return new SqliteTerminalBenchRepairRunStore(db);
  }

  async save(input: TerminalBenchRepairRunRecordInput): Promise<TerminalBenchRepairRunRecord> {
    const existing = await this.get(input.result.id);
    const record = createRepairRunRecord(input, existing);
    const payload = repairRunRecordToJson(record);
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO omega_terminal_bench_repair_runs (
            id, task_id, status, branch_id, parent_run_id, resume_from_run_id, provider_id,
            sandbox_mode, created_at, updated_at, iterations_completed, inherited_steps, steps,
            final_validation_passed, failure_category, payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            task_id = excluded.task_id,
            status = excluded.status,
            branch_id = excluded.branch_id,
            parent_run_id = excluded.parent_run_id,
            resume_from_run_id = excluded.resume_from_run_id,
            provider_id = excluded.provider_id,
            sandbox_mode = excluded.sandbox_mode,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            iterations_completed = excluded.iterations_completed,
            inherited_steps = excluded.inherited_steps,
            steps = excluded.steps,
            final_validation_passed = excluded.final_validation_passed,
            failure_category = excluded.failure_category,
            payload_json = excluded.payload_json
        `)
        .run(
          record.id,
          record.taskId,
          record.status,
          record.branchId ?? null,
          record.parentRunId ?? null,
          record.resumeFromRunId ?? null,
          record.providerId ?? null,
          record.sandboxMode ?? null,
          record.createdAt,
          record.updatedAt,
          record.iterationsCompleted,
          record.inheritedSteps,
          record.steps,
          record.finalValidationPassed === undefined ? null : record.finalValidationPassed ? 1 : 0,
          record.failureAnalysis?.primaryCategory ?? null,
          JSON.stringify(payload)
        );
    });
    return record;
  }

  async get(id: string): Promise<TerminalBenchRepairRunRecord | undefined> {
    const row = this.db.prepare("SELECT payload_json FROM omega_terminal_bench_repair_runs WHERE id = ?").get(id);
    return row === undefined || row === null ? undefined : repairRunRecordFromRow(row);
  }

  async list(filter: TerminalBenchRepairRunFilter = {}): Promise<TerminalBenchRepairRunRecord[]> {
    const rows = this.db
      .prepare("SELECT payload_json FROM omega_terminal_bench_repair_runs ORDER BY created_at ASC, rowid ASC")
      .all()
      .map(repairRunRecordFromRow);
    return filterRepairRunRecords(rows, filter);
  }

  async latest(filter: TerminalBenchRepairRunFilter = {}): Promise<TerminalBenchRepairRunRecord | undefined> {
    return (await this.list(filter)).at(-1);
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(body: () => T): T {
    if (this.inTransaction) {
      return body();
    }
    this.db.exec("BEGIN IMMEDIATE;");
    this.inTransaction = true;
    try {
      const result = body();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* SQLite already ended it: a full disk, an I/O error. The first error is the one to report. */ }
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }
}

export class SqliteTerminalBenchScheduledRunRecordStore implements TerminalBenchScheduledRunRecordStore {
  private inTransaction = false;

  private constructor(private readonly db: SqliteDatabase) {}

  static async open(
    databasePath: string,
    options: SqliteTerminalBenchStoreOptions = {}
  ): Promise<SqliteTerminalBenchScheduledRunRecordStore> {
    const db = await openDatabase(databasePath, options);
    setupScheduledRunSchema(db);
    return new SqliteTerminalBenchScheduledRunRecordStore(db);
  }

  async save(input: TerminalBenchScheduledRunRecordInput): Promise<TerminalBenchScheduledRunRecord> {
    const existing = await this.get(terminalBenchScheduledRunRecordId(input));
    const record = createTerminalBenchScheduledRunRecord(input, existing);
    const payload = terminalBenchScheduledRunRecordToJson(record);
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO omega_terminal_bench_scheduled_runs (
            id, schedule_id, preset_id, run_id, status, due, due_reason, created_at,
            updated_at, generated_at, started_at, ended_at, exit_code, payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            schedule_id = excluded.schedule_id,
            preset_id = excluded.preset_id,
            run_id = excluded.run_id,
            status = excluded.status,
            due = excluded.due,
            due_reason = excluded.due_reason,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            generated_at = excluded.generated_at,
            started_at = excluded.started_at,
            ended_at = excluded.ended_at,
            exit_code = excluded.exit_code,
            payload_json = excluded.payload_json
        `)
        .run(
          record.id,
          record.scheduleId,
          record.presetId,
          record.runId,
          record.status,
          record.due ? 1 : 0,
          record.dueReason,
          record.createdAt,
          record.updatedAt,
          record.generatedAt,
          record.startedAt ?? null,
          record.endedAt ?? null,
          record.exitCode ?? null,
          JSON.stringify(payload)
        );
    });
    return record;
  }

  async get(id: string): Promise<TerminalBenchScheduledRunRecord | undefined> {
    const row = this.db.prepare("SELECT payload_json FROM omega_terminal_bench_scheduled_runs WHERE id = ?").get(id);
    return row === undefined || row === null ? undefined : scheduledRunRecordFromRow(row);
  }

  async list(filter: TerminalBenchScheduledRunRecordFilter = {}): Promise<TerminalBenchScheduledRunRecord[]> {
    const rows = this.db
      .prepare("SELECT payload_json FROM omega_terminal_bench_scheduled_runs ORDER BY generated_at ASC, schedule_id ASC, run_id ASC")
      .all()
      .map(scheduledRunRecordFromRow);
    return filterScheduledRunRecords(rows, filter);
  }

  async latest(filter: TerminalBenchScheduledRunRecordFilter = {}): Promise<TerminalBenchScheduledRunRecord | undefined> {
    return (await this.list(filter)).at(-1);
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(body: () => T): T {
    if (this.inTransaction) {
      return body();
    }
    this.db.exec("BEGIN IMMEDIATE;");
    this.inTransaction = true;
    try {
      const result = body();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* SQLite already ended it: a full disk, an I/O error. The first error is the one to report. */ }
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }
}

async function openDatabase(
  databasePath: string,
  options: SqliteTerminalBenchStoreOptions
): Promise<SqliteDatabase> {
  if (databasePath !== ":memory:") {
    await mkdir(path.dirname(databasePath), { recursive: true });
  }
  const sqlite = (await importNodeSqlite()) as SqliteModule;
  const db = new sqlite.DatabaseSync(databasePath, {
    timeout: options.timeoutMs ?? 5_000,
    defensive: true
  });
  db.exec("PRAGMA foreign_keys = ON;");
  if (databasePath !== ":memory:") {
    runWithColdInitRetry(() => db.exec("PRAGMA journal_mode = WAL;"), options.timeoutMs ?? 5_000); // refused at once while another process creates the file
  }
  return db;
}

async function importNodeSqlite(): Promise<unknown> {
  const moduleName = "node:sqlite";
  try {
    return await import(moduleName);
  } catch (error) {
    throw new Error(
      `SQLite Terminal-Bench stores require Node's node:sqlite module. Use Node 22.13+ or configure file benchmark stores instead. Cause: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

function setupRepairRunSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_terminal_bench_repair_runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      status TEXT NOT NULL,
      branch_id TEXT,
      parent_run_id TEXT,
      resume_from_run_id TEXT,
      provider_id TEXT,
      sandbox_mode TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      iterations_completed INTEGER NOT NULL,
      inherited_steps INTEGER NOT NULL,
      steps INTEGER NOT NULL,
      final_validation_passed INTEGER,
      failure_category TEXT,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_tb_repair_runs_task_idx ON omega_terminal_bench_repair_runs(task_id);
    CREATE INDEX IF NOT EXISTS omega_tb_repair_runs_status_idx ON omega_terminal_bench_repair_runs(status);
    CREATE INDEX IF NOT EXISTS omega_tb_repair_runs_branch_idx ON omega_terminal_bench_repair_runs(branch_id);
    CREATE INDEX IF NOT EXISTS omega_tb_repair_runs_failure_idx ON omega_terminal_bench_repair_runs(failure_category);
    CREATE INDEX IF NOT EXISTS omega_tb_repair_runs_created_idx ON omega_terminal_bench_repair_runs(created_at);
  `);
}

function setupScheduledRunSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_terminal_bench_scheduled_runs (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      preset_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      status TEXT NOT NULL,
      due INTEGER NOT NULL,
      due_reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      generated_at TEXT NOT NULL,
      started_at TEXT,
      ended_at TEXT,
      exit_code INTEGER,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_tb_scheduled_runs_schedule_idx ON omega_terminal_bench_scheduled_runs(schedule_id);
    CREATE INDEX IF NOT EXISTS omega_tb_scheduled_runs_preset_idx ON omega_terminal_bench_scheduled_runs(preset_id);
    CREATE INDEX IF NOT EXISTS omega_tb_scheduled_runs_run_idx ON omega_terminal_bench_scheduled_runs(run_id);
    CREATE INDEX IF NOT EXISTS omega_tb_scheduled_runs_status_idx ON omega_terminal_bench_scheduled_runs(status);
    CREATE INDEX IF NOT EXISTS omega_tb_scheduled_runs_due_idx ON omega_terminal_bench_scheduled_runs(due);
    CREATE INDEX IF NOT EXISTS omega_tb_scheduled_runs_generated_idx ON omega_terminal_bench_scheduled_runs(generated_at);
  `);
}

function repairRunRecordFromRow(row: unknown): TerminalBenchRepairRunRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isRepairRunRecord(value)) {
    throw new Error("SQLite Terminal-Bench repair run payload is invalid.");
  }
  return repairRunRecordToJson(value);
}

function scheduledRunRecordFromRow(row: unknown): TerminalBenchScheduledRunRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isScheduledRunRecord(value)) {
    throw new Error("SQLite Terminal-Bench scheduled run payload is invalid.");
  }
  return terminalBenchScheduledRunRecordToJson(value);
}

function asRow(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("SQLite query returned an invalid row.");
  }
  return value as Record<string, unknown>;
}

function stringColumn(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new Error(`SQLite row column ${key} is not a string.`);
  }
  return value;
}
