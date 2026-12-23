import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { runWithColdInitRetry } from "@omega/core";

/** The only worker contract. A worker is external; it is not implicitly an agent or grader. */
export const OMEGA_TUI_CORPUS_TASK_PROTOCOL = "omega-tui-campaign-task/v1" as const;
export const OMEGA_TUI_CORPUS_MATERIAL_FINGERPRINT_ALGORITHM = "canonical-json-sha256/v1" as const;
export const OMEGA_TUI_CORPUS_SHARD_COUNT = 256;
export const OMEGA_TUI_CORPUS_MAX_EVIDENCE_BYTES = 512 * 1024 * 1024;

type JsonObject = { readonly [key: string]: JsonValue };
type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
type TaskState = "pending" | "leased" | "executing" | "deferred" | "blocked_setup" | "executed";
type AttemptState = "leased" | "executing" | "executed" | "deferred" | "blocked_setup" | "runner_error" | "interrupted";

interface SqlRow { readonly [key: string]: unknown }

export interface TuiCorpusRecord extends JsonObject { readonly id: string }
export interface TuiCorpusWorkerEvidence { readonly path: string; readonly sha256: string; readonly metadata?: JsonValue }
export interface TuiCorpusWorkerResult {
  readonly status: "executed" | "deferred" | "blocked_setup";
  readonly evidence?: TuiCorpusWorkerEvidence;
  readonly retryAfterMs?: number;
  readonly nextEligibleAtMs?: number;
  readonly reason?: string;
  readonly details?: JsonValue;
}
export interface TuiCorpusTaskLease { readonly id: string; readonly owner: string; readonly fence: number; readonly expiresAt: string }
export interface TuiCorpusTaskClaim {
  readonly corpusIndex: number;
  readonly taskId: string;
  readonly taskSha256: string;
  readonly materialTaskSha256: string;
  readonly attempt: number;
  readonly execution: number;
  readonly logicalShard: number;
  readonly leaseMs: number;
  readonly lease: TuiCorpusTaskLease;
}
export interface TuiCorpusTaskRunnerContext {
  readonly task: TuiCorpusRecord;
  readonly claim: TuiCorpusTaskClaim;
  readonly campaign: { readonly sourceCorpusSha256: string; readonly materialFingerprintAlgorithm: typeof OMEGA_TUI_CORPUS_MATERIAL_FINGERPRINT_ALGORITHM };
}
export type TuiCorpusTaskRunner = (context: TuiCorpusTaskRunnerContext) => Promise<TuiCorpusWorkerResult>;

export interface TuiCorpusRunOptions {
  readonly corpusPath: string;
  /** SQLite ledger path. Kept as statePath for compatibility with the initial scaffold. */
  readonly statePath: string;
  readonly owner?: string;
  readonly leaseMs?: number;
  readonly retryDelayMs?: number;
  readonly maxTasks?: number;
  readonly shards?: readonly number[];
  readonly retryBlocked?: boolean;
  readonly heartbeatMs?: number | false;
  readonly runner: TuiCorpusTaskRunner;
  readonly now?: () => Date;
}
export interface TuiCorpusRunSummary {
  readonly claimed: number; readonly executed: number; readonly deferred: number; readonly blockedSetup: number;
  readonly skippedNotEligible: number; readonly recoveredInterrupted: number; readonly retriedBlocked: number;
  readonly fenced: number; readonly remaining: number; readonly scopeRemaining: number;
}
export interface TuiCorpusCampaignSummary {
  readonly sourceCorpusSha256: string;
  readonly materialFingerprintAlgorithm: typeof OMEGA_TUI_CORPUS_MATERIAL_FINGERPRINT_ALGORITHM;
  readonly taskCount: number;
  readonly states: Readonly<Record<TaskState, number>>;
  readonly eligibleTasks: number;
  readonly activeLeases: number;
  readonly expiredLeases: number;
  readonly attempts: { readonly claims: number; readonly executions: number; readonly deferrals: number; readonly leaseRecoveries: number };
  readonly incomplete: boolean;
}
export interface TuiCorpusRunResult { readonly state: TuiCorpusCampaignSummary; readonly summary: TuiCorpusRunSummary }
export interface SpawnedTuiCorpusTaskRunnerOptions {
  readonly command: string; readonly args?: readonly string[]; readonly cwd?: string; readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number; readonly killGraceMs?: number; readonly maxOutputBytes?: number;
}

export class TuiCorpusLeaseFenceError extends Error {
  readonly code = "TUI_CORPUS_LEASE_FENCED";
  constructor() { super("TUI corpus lease is missing, expired, or fenced by a newer claim"); this.name = "TuiCorpusLeaseFenceError"; }
}

function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function requiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value.trim();
}
function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new TypeError(`${label} must be a positive safe integer`);
  return value as number;
}
function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new TypeError(`${label} must be a non-negative safe integer`);
  return value as number;
}
function sha256(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as JsonObject;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key]!)}`).join(",")}}`;
}
function jsonValueFrom(value: unknown, label: string, ancestors = new Set<object>()): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${label} must be JSON-compatible`);
    return value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new TypeError(`${label} must be JSON-compatible`);
    ancestors.add(value);
    try { return value.map((item, index) => jsonValueFrom(item, `${label}[${index}]`, ancestors)); } finally { ancestors.delete(value); }
  }
  if (isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    if (ancestors.has(value)) throw new TypeError(`${label} must be JSON-compatible`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError(`${label} must be JSON-compatible`);
    ancestors.add(value);
    try {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonValueFrom(item, `${label}.${key}`, ancestors)])) as JsonObject;
    } finally { ancestors.delete(value); }
  }
  throw new TypeError(`${label} must be JSON-compatible`);
}
function encodeJson(value: unknown, label: string): string {
  try {
    const encoded = JSON.stringify(jsonValueFrom(value, label));
    if (encoded === undefined) throw new TypeError(`${label} must be JSON-compatible`);
    return encoded;
  } catch (error) {
    if (error instanceof TypeError && error.message.includes("must be JSON-compatible")) throw error;
    throw new TypeError(`${label} must be JSON-compatible: ${String(error)}`);
  }
}
function parseCorpus(text: string, corpusPath: string): readonly TuiCorpusRecord[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) { throw new Error(`TUI corpus is not valid JSON: ${corpusPath}: ${String(error)}`); }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("TUI corpus must be a non-empty JSON array");
  const ids = new Set<string>(); const fingerprints = new Set<string>();
  return parsed.map((value, index) => {
    if (!isRecord(value)) throw new Error(`TUI corpus record ${index} must be a JSON object`);
    const record = value as TuiCorpusRecord; const id = requiredText(record.id, `TUI corpus record ${index}.id`);
    const fingerprint = sha256(canonicalJson(record));
    if (ids.has(id)) throw new Error(`TUI corpus has duplicate task id: ${id}`);
    if (fingerprints.has(fingerprint)) throw new Error(`TUI corpus has duplicate material task fingerprint: ${fingerprint}`);
    ids.add(id); fingerprints.add(fingerprint); return record;
  });
}
function normalizeShards(shards: readonly number[] | undefined): readonly number[] {
  const values = shards === undefined ? Array.from({ length: OMEGA_TUI_CORPUS_SHARD_COUNT }, (_, index) => index) : [...shards];
  if (values.length === 0) throw new TypeError("shards must not be empty");
  return [...new Set(values.map((value) => {
    if (!Number.isSafeInteger(value) || value < 0 || value >= OMEGA_TUI_CORPUS_SHARD_COUNT) throw new TypeError("shard must be an integer from 0 through 255");
    return value;
  }))].sort((left, right) => left - right);
}
function errorDetails(error: unknown): JsonObject {
  if (error instanceof Error) return { name: error.name, message: error.message.slice(0, 2_000), ...(typeof (error as NodeJS.ErrnoException).code === "string" ? { code: (error as NodeJS.ErrnoException).code! } : {}) };
  return { name: "Error", message: String(error).slice(0, 2_000) };
}
function resultFrom(value: unknown): TuiCorpusWorkerResult {
  if (!isRecord(value)) throw new TypeError("TUI corpus worker result must be a JSON object");
  const status = value.status;
  if (status !== "executed" && status !== "deferred" && status !== "blocked_setup") throw new TypeError(`unsupported TUI corpus worker status: ${String(status)}`);
  const common = { ...(value.reason === undefined ? {} : { reason: String(value.reason) }), ...(value.details === undefined ? {} : { details: jsonValueFrom(value.details, "worker details") }) };
  if (status === "executed") {
    if (!isRecord(value.evidence)) throw new TypeError("executed TUI corpus worker result requires evidence");
    const evidence = { path: requiredText(value.evidence.path, "evidence.path"), sha256: requiredText(value.evidence.sha256, "evidence.sha256"), ...(value.evidence.metadata === undefined ? {} : { metadata: jsonValueFrom(value.evidence.metadata, "evidence metadata") }) };
    if (!/^[a-f0-9]{64}$/u.test(evidence.sha256)) throw new TypeError("evidence.sha256 must be a lowercase SHA-256 digest");
    return { status, evidence, ...common };
  }
  return { status, ...common, ...(value.retryAfterMs === undefined ? {} : { retryAfterMs: nonNegativeInteger(value.retryAfterMs, "worker retryAfterMs") }), ...(value.nextEligibleAtMs === undefined ? {} : { nextEligibleAtMs: nonNegativeInteger(value.nextEligibleAtMs, "worker nextEligibleAtMs") }) };
}

/** The final non-empty stdout line is the result; prior lines are worker logs. */
function parseWorkerOutput(stdout: string, stderr: string): TuiCorpusWorkerResult {
  const lines = stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const last = lines.at(-1);
  if (last === undefined) throw new Error(`TUI corpus worker returned no result JSON${stderr.trim() === "" ? "" : `: ${stderr.trim().slice(-2_000)}`}`);
  try { return resultFrom(JSON.parse(last)); } catch (error) { throw new Error(`final non-empty TUI corpus worker stdout line must be valid result JSON: ${error instanceof Error ? error.message : String(error)}`); }
}

export function createSpawnedTuiCorpusTaskRunner(options: SpawnedTuiCorpusTaskRunnerOptions): TuiCorpusTaskRunner {
  const command = requiredText(options.command, "worker command");
  const args = options.args?.map(String) ?? []; const cwd = options.cwd === undefined ? process.cwd() : path.resolve(options.cwd);
  const configuredTimeout = options.timeoutMs === undefined ? undefined : positiveInteger(options.timeoutMs, "worker timeoutMs");
  const killGraceMs = positiveInteger(options.killGraceMs ?? 5_000, "worker killGraceMs");
  const maxOutputBytes = positiveInteger(options.maxOutputBytes ?? 2 * 1024 * 1024, "worker maxOutputBytes"); const env = options.env ?? process.env;
  return async ({ task, claim, campaign }) => await new Promise<TuiCorpusWorkerResult>((resolvePromise, rejectPromise) => {
    const timeoutMs = configuredTimeout ?? claim.leaseMs;
    if (timeoutMs > claim.leaseMs) {
      rejectPromise(new RangeError(`worker timeoutMs ${timeoutMs} must not exceed task lease ${claim.leaseMs}`));
      return;
    }
    const grouped = process.platform !== "win32";
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: grouped });
    let stdout = ""; let stderr = ""; let outputBytes = 0; let terminalError: Error | undefined; let closed = false; let settled = false;
    let timeout: NodeJS.Timeout | undefined; let kill: NodeJS.Timeout | undefined; let closeWatchdog: NodeJS.Timeout | undefined;
    const clearTimers = () => {
      if (timeout !== undefined) clearTimeout(timeout);
      if (kill !== undefined) clearTimeout(kill);
      if (closeWatchdog !== undefined) clearTimeout(closeWatchdog);
    };
    const rejectOnce = (error: unknown) => { if (!settled) { settled = true; rejectPromise(error); } };
    const resolveOnce = (result: TuiCorpusWorkerResult) => { if (!settled) { settled = true; resolvePromise(result); } };
    const signalWorkerTree = (signal: NodeJS.Signals) => {
      if (grouped && child.pid !== undefined) {
        try { process.kill(-child.pid, signal); return; } catch { /* fall back to the direct child */ }
      }
      if (process.platform === "win32" && signal === "SIGKILL" && child.pid !== undefined) {
        try {
          const taskkill = spawn("taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          taskkill.once("error", () => undefined);
          taskkill.unref();
        } catch { /* fall back to the direct child */ }
      }
      try { child.kill(signal); } catch { /* close/watchdog completes the promise */ }
    };
    const terminate = (error: Error) => {
      if (terminalError !== undefined || closed) return;
      terminalError = error;
      signalWorkerTree("SIGTERM");
      kill = setTimeout(() => {
        signalWorkerTree("SIGKILL");
        closeWatchdog = setTimeout(() => {
          child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
          rejectOnce(error);
        }, 2_000);
        closeWatchdog.unref();
      }, killGraceMs);
      kill.unref();
    };
    const collect = (target: "stdout" | "stderr") => (chunk: Buffer) => {
      if (terminalError !== undefined) return;
      outputBytes += chunk.byteLength;
      if (outputBytes > maxOutputBytes) { terminate(new Error(`TUI corpus worker output exceeded ${maxOutputBytes} bytes`)); return; }
      if (target === "stdout") stdout += chunk.toString("utf8"); else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", collect("stdout")); child.stderr.on("data", collect("stderr"));
    child.once("error", (error) => terminate(error));
    child.once("close", (code, signal) => {
      closed = true; clearTimers();
      if (terminalError !== undefined) { rejectOnce(terminalError); return; }
      if (code !== 0) { rejectOnce(new Error(`TUI corpus worker exited with ${code === null ? `signal ${signal}` : `code ${code}`}${stderr.trim() === "" ? "" : `: ${stderr.trim().slice(-2_000)}`}`)); return; }
      try { resolveOnce(parseWorkerOutput(stdout, stderr)); } catch (error) { rejectOnce(error); }
    });
    timeout = setTimeout(() => terminate(new Error(`TUI corpus worker timed out after ${timeoutMs}ms`)), timeoutMs); timeout.unref();
    child.stdin.on("error", (error) => terminate(error));
    child.stdin.end(`${JSON.stringify({ protocol: OMEGA_TUI_CORPUS_TASK_PROTOCOL, campaign, execution: { path: "external-worker", delivery: "at-least-once", idempotencyKey: claim.materialTaskSha256 }, claim: { materialTaskSha256: claim.materialTaskSha256, corpusIndex: claim.corpusIndex, taskId: claim.taskId, logicalShard: claim.logicalShard, attempts: { claims: claim.attempt, executions: claim.execution }, lease: claim.lease }, task })}\n`);
  });
}

class TuiCorpusLedger {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  constructor(databasePath: string) {
    this.db = new DatabaseSync(databasePath, { timeout: 10_000 });
    // SQLite refuses the switch to WAL mode at once while another worker creates the file.
    runWithColdInitRetry(() => this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;"), 10_000);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tui_corpus_campaign (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), source_path TEXT NOT NULL, source_sha256 TEXT NOT NULL UNIQUE,
        source_bytes INTEGER NOT NULL, task_count INTEGER NOT NULL, fingerprint_algorithm TEXT NOT NULL, created_at_ms INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tui_corpus_task (
        task_sha256 TEXT PRIMARY KEY, corpus_index INTEGER NOT NULL UNIQUE, task_id TEXT NOT NULL UNIQUE, task_json TEXT NOT NULL,
        logical_shard INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending','leased','executing','deferred','blocked_setup','executed')),
        next_eligible_at_ms INTEGER NOT NULL DEFAULT 0, claim_count INTEGER NOT NULL DEFAULT 0, execution_count INTEGER NOT NULL DEFAULT 0,
        deferral_count INTEGER NOT NULL DEFAULT 0, lease_recovery_count INTEGER NOT NULL DEFAULT 0, lease_fence INTEGER NOT NULL DEFAULT 0,
        lease_id TEXT, lease_owner TEXT, lease_expires_at_ms INTEGER, evidence_path TEXT, evidence_sha256 TEXT, evidence_metadata_json TEXT,
        reason TEXT, details_json TEXT, updated_at_ms INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tui_corpus_attempt (
        id TEXT PRIMARY KEY, task_sha256 TEXT NOT NULL REFERENCES tui_corpus_task(task_sha256), lease_id TEXT NOT NULL UNIQUE,
        fence INTEGER NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL, started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER,
        reason TEXT, details_json TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS tui_corpus_task_claim_idx ON tui_corpus_task(state, next_eligible_at_ms, logical_shard, corpus_index);
      CREATE INDEX IF NOT EXISTS tui_corpus_task_lease_idx ON tui_corpus_task(state, lease_expires_at_ms);
      CREATE TEMP TABLE IF NOT EXISTS tui_corpus_run_queue (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_sha256 TEXT NOT NULL UNIQUE
      ) STRICT;
    `);
  }
  close(): void { this.db.close(); }
  private transaction<T>(body: () => T): T { this.db.exec("BEGIN IMMEDIATE"); try { const value = body(); this.db.exec("COMMIT"); return value; } catch (error) { try { this.db.exec("ROLLBACK"); } catch { /* SQLite already ended it; the first error is the one to report */ } throw error; } }
  private statement(sql: string): StatementSync {
    const existing = this.statements.get(sql);
    if (existing !== undefined) return existing;
    const prepared = this.db.prepare(sql);
    this.statements.set(sql, prepared);
    return prepared;
  }
  private one(sql: string, ...params: any[]): SqlRow | undefined { return this.statement(sql).get(...params) as SqlRow | undefined; }
  private all(sql: string, ...params: any[]): readonly SqlRow[] { return this.statement(sql).all(...params) as readonly SqlRow[]; }
  initialize(corpusPath: string, bytes: Buffer, corpus: readonly TuiCorpusRecord[], nowMs: number): { sourceSha: string } {
    const sourceSha = sha256(bytes); const sourcePath = path.resolve(corpusPath);
    const tasks = corpus.map((task, index) => {
      const taskJson = encodeJson(task, "corpus task"); const taskSha = sha256(canonicalJson(task));
      return { task, index, taskJson, taskSha, shard: Number.parseInt(taskSha.slice(0, 2), 16) };
    });
    return this.transaction(() => {
      const existing = this.one("SELECT source_sha256, source_bytes, task_count, fingerprint_algorithm FROM tui_corpus_campaign WHERE singleton = 1");
      if (existing !== undefined && (existing.source_sha256 !== sourceSha || Number(existing.source_bytes) !== bytes.byteLength || Number(existing.task_count) !== corpus.length || existing.fingerprint_algorithm !== OMEGA_TUI_CORPUS_MATERIAL_FINGERPRINT_ALGORITHM)) {
        throw new Error("SQLite TUI corpus ledger does not match the supplied immutable corpus");
      }
      if (existing === undefined) this.statement("INSERT INTO tui_corpus_campaign VALUES (1, ?, ?, ?, ?, ?, ?)").run(sourcePath, sourceSha, bytes.byteLength, corpus.length, OMEGA_TUI_CORPUS_MATERIAL_FINGERPRINT_ALGORITHM, nowMs);
      const insert = this.statement("INSERT OR IGNORE INTO tui_corpus_task (task_sha256, corpus_index, task_id, task_json, logical_shard, state, updated_at_ms) VALUES (?, ?, ?, ?, ?, 'pending', ?)");
      for (const task of tasks) {
        insert.run(task.taskSha, task.index, task.task.id, task.taskJson, task.shard, nowMs);
      }
      const rows = this.all("SELECT task_sha256, corpus_index, task_id, task_json, logical_shard FROM tui_corpus_task ORDER BY corpus_index");
      if (rows.length !== tasks.length) throw new Error("SQLite TUI corpus ledger task count does not match the supplied immutable corpus");
      for (let index = 0; index < tasks.length; index += 1) {
        const task = tasks[index]!; const row = rows[index]!;
        if (row.task_sha256 !== task.taskSha || Number(row.corpus_index) !== task.index || row.task_id !== task.task.id || row.task_json !== task.taskJson || Number(row.logical_shard) !== task.shard) throw new Error(`SQLite TUI corpus ledger task identity conflicts with ${task.taskSha}`);
      }
      return { sourceSha };
    });
  }
  verifyCorpus(bytes: Buffer, corpus: readonly TuiCorpusRecord[]): void {
    const campaign = this.one("SELECT source_sha256, source_bytes, task_count, fingerprint_algorithm FROM tui_corpus_campaign WHERE singleton = 1");
    if (campaign === undefined) throw new Error("TUI corpus SQLite ledger has not been initialized");
    if (campaign.source_sha256 !== sha256(bytes) || Number(campaign.source_bytes) !== bytes.byteLength || Number(campaign.task_count) !== corpus.length || campaign.fingerprint_algorithm !== OMEGA_TUI_CORPUS_MATERIAL_FINGERPRINT_ALGORITHM) {
      throw new Error("SQLite TUI corpus ledger does not match the supplied immutable corpus");
    }
  }
  retryBlocked(shards: readonly number[], nowMs: number): number {
    const marks = shards.map(() => "?").join(",");
    const result = this.statement(`UPDATE tui_corpus_task SET state = 'pending', next_eligible_at_ms = 0, reason = 'setup-retry-requested', details_json = NULL, updated_at_ms = ? WHERE state = 'blocked_setup' AND logical_shard IN (${marks})`).run(nowMs, ...shards);
    return Number(result.changes);
  }
  prepareRun(shards: readonly number[], nowMs: number): void {
    const marks = shards.map(() => "?").join(",");
    this.transaction(() => {
      this.statement("DELETE FROM temp.tui_corpus_run_queue").run();
      this.statement(`INSERT INTO temp.tui_corpus_run_queue (task_sha256) SELECT task_sha256 FROM tui_corpus_task WHERE logical_shard IN (${marks}) AND ((state IN ('pending','deferred') AND next_eligible_at_ms <= ?) OR (state IN ('leased','executing') AND lease_expires_at_ms <= ?)) ORDER BY CASE WHEN state IN ('leased','executing') THEN lease_expires_at_ms ELSE next_eligible_at_ms END, logical_shard, corpus_index`).run(...shards, nowMs, nowMs);
    });
  }
  claimForExecution(owner: string, leaseMs: number, nowMs: number): { readonly claim: TuiCorpusTaskClaim; readonly task: TuiCorpusRecord } | undefined {
    return this.transaction(() => {
      while (true) {
        const candidate = this.one("SELECT queue.seq, task.* FROM temp.tui_corpus_run_queue AS queue INNER JOIN tui_corpus_task AS task ON task.task_sha256 = queue.task_sha256 ORDER BY queue.seq LIMIT 1");
        if (candidate === undefined) return undefined;
        this.statement("DELETE FROM temp.tui_corpus_run_queue WHERE seq = ?").run(Number(candidate.seq));
        const taskSha = String(candidate.task_sha256); const leaseId = randomUUID(); const expiresAtMs = nowMs + leaseMs;
        const changed = this.statement("UPDATE tui_corpus_task SET state = 'executing', claim_count = claim_count + 1, execution_count = execution_count + 1, lease_recovery_count = lease_recovery_count + CASE WHEN state IN ('leased','executing') THEN 1 ELSE 0 END, lease_fence = lease_fence + 1, lease_id = ?, lease_owner = ?, lease_expires_at_ms = ?, reason = 'execution-started', details_json = NULL, updated_at_ms = ? WHERE task_sha256 = ? AND ((state IN ('pending','deferred') AND next_eligible_at_ms <= ?) OR (state IN ('leased','executing') AND lease_expires_at_ms <= ?))").run(leaseId, owner, expiresAtMs, nowMs, taskSha, nowMs, nowMs);
        if (Number(changed.changes) !== 1) continue;
        if ((candidate.state === "leased" || candidate.state === "executing") && typeof candidate.lease_id === "string") {
          this.statement("UPDATE tui_corpus_attempt SET status = 'interrupted', ended_at_ms = ?, reason = 'lease-expired' WHERE lease_id = ? AND status IN ('leased','executing')").run(nowMs, candidate.lease_id);
        }
        const claim: TuiCorpusTaskClaim = {
          corpusIndex: Number(candidate.corpus_index), taskId: String(candidate.task_id), taskSha256: taskSha, materialTaskSha256: taskSha,
          attempt: Number(candidate.claim_count) + 1, execution: Number(candidate.execution_count) + 1, logicalShard: Number(candidate.logical_shard), leaseMs,
          lease: { id: leaseId, owner, fence: Number(candidate.lease_fence) + 1, expiresAt: new Date(expiresAtMs).toISOString() }
        };
        this.statement("INSERT INTO tui_corpus_attempt (id, task_sha256, lease_id, fence, owner, status, started_at_ms) VALUES (?, ?, ?, ?, ?, 'executing', ?)").run(randomUUID(), taskSha, leaseId, claim.lease.fence, owner, nowMs);
        return { claim, task: JSON.parse(String(candidate.task_json)) as TuiCorpusRecord };
      }
    });
  }
  renew(claim: TuiCorpusTaskClaim, leaseMs: number, nowMs: number): boolean {
    const changed = this.statement("UPDATE tui_corpus_task SET lease_expires_at_ms = ?, updated_at_ms = ? WHERE task_sha256 = ? AND lease_id = ? AND lease_owner = ? AND lease_fence = ? AND state = 'executing' AND lease_expires_at_ms > ?").run(nowMs + leaseMs, nowMs, claim.taskSha256, claim.lease.id, claim.lease.owner, claim.lease.fence, nowMs);
    return Number(changed.changes) === 1;
  }
  settle(claim: TuiCorpusTaskClaim, result: TuiCorpusWorkerResult | undefined, failure: unknown, retryDelayMs: number, nowMs: number): TaskState {
    return this.transaction(() => {
      let status: TaskState; let attemptStatus: AttemptState; let eligible = 0; let reason: string; let details: JsonValue | undefined; let evidence: TuiCorpusWorkerEvidence | undefined;
      if (failure !== undefined) { status = "deferred"; attemptStatus = "runner_error"; eligible = nowMs + retryDelayMs; reason = "worker-error"; details = errorDetails(failure); }
      else if (result!.status === "executed") { status = "executed"; attemptStatus = "executed"; reason = result!.reason ?? "execution-completed"; details = result!.details; evidence = result!.evidence; }
      else if (result!.status === "blocked_setup") { status = "blocked_setup"; attemptStatus = "blocked_setup"; reason = result!.reason ?? "setup-blocked"; details = result!.details; }
      else { status = "deferred"; attemptStatus = "deferred"; reason = result!.reason ?? "worker-deferred"; details = result!.details; eligible = result!.nextEligibleAtMs ?? nowMs + (result!.retryAfterMs ?? retryDelayMs); }
      const updated = this.statement("UPDATE tui_corpus_task SET state = ?, next_eligible_at_ms = ?, deferral_count = deferral_count + ?, lease_id = NULL, lease_owner = NULL, lease_expires_at_ms = NULL, evidence_path = ?, evidence_sha256 = ?, evidence_metadata_json = ?, reason = ?, details_json = ?, updated_at_ms = ? WHERE task_sha256 = ? AND state = 'executing' AND lease_id = ? AND lease_owner = ? AND lease_fence = ? AND lease_expires_at_ms > ?").run(status, eligible, status === "deferred" ? 1 : 0, evidence?.path ?? null, evidence?.sha256 ?? null, evidence?.metadata === undefined ? null : encodeJson(evidence.metadata, "evidence metadata"), reason, details === undefined ? null : encodeJson(details, "result details"), nowMs, claim.taskSha256, claim.lease.id, claim.lease.owner, claim.lease.fence, nowMs);
      if (Number(updated.changes) !== 1) throw new TuiCorpusLeaseFenceError();
      this.statement("UPDATE tui_corpus_attempt SET status = ?, ended_at_ms = ?, reason = ?, details_json = ? WHERE lease_id = ?").run(attemptStatus, nowMs, reason, details === undefined ? null : encodeJson(details, "attempt details"), claim.lease.id);
      return status;
    });
  }
  summary(nowMs: number): TuiCorpusCampaignSummary {
    const campaign = this.one("SELECT * FROM tui_corpus_campaign WHERE singleton = 1"); if (campaign === undefined) throw new Error("TUI corpus SQLite ledger has not been initialized");
    const states: Record<TaskState, number> = { pending: 0, leased: 0, executing: 0, deferred: 0, blocked_setup: 0, executed: 0 };
    for (const row of this.all("SELECT state, COUNT(*) AS count FROM tui_corpus_task GROUP BY state")) states[String(row.state) as TaskState] = Number(row.count);
    const totals = this.one("SELECT SUM(claim_count) AS claims, SUM(execution_count) AS executions, SUM(deferral_count) AS deferrals, SUM(lease_recovery_count) AS recoveries, SUM(CASE WHEN state IN ('pending','deferred') AND next_eligible_at_ms <= ? THEN 1 WHEN state IN ('leased','executing') AND lease_expires_at_ms <= ? THEN 1 ELSE 0 END) AS eligible, SUM(CASE WHEN state IN ('leased','executing') AND lease_expires_at_ms > ? THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN state IN ('leased','executing') AND lease_expires_at_ms <= ? THEN 1 ELSE 0 END) AS expired FROM tui_corpus_task", nowMs, nowMs, nowMs, nowMs)!;
    return { sourceCorpusSha256: String(campaign.source_sha256), materialFingerprintAlgorithm: OMEGA_TUI_CORPUS_MATERIAL_FINGERPRINT_ALGORITHM, taskCount: Number(campaign.task_count), states, eligibleTasks: Number(totals.eligible ?? 0), activeLeases: Number(totals.active ?? 0), expiredLeases: Number(totals.expired ?? 0), attempts: { claims: Number(totals.claims ?? 0), executions: Number(totals.executions ?? 0), deferrals: Number(totals.deferrals ?? 0), leaseRecoveries: Number(totals.recoveries ?? 0) }, incomplete: states.executed !== Number(campaign.task_count) };
  }
  remaining(shards: readonly number[]): number {
    const marks = shards.map(() => "?").join(",");
    return Number(this.one(`SELECT COUNT(*) AS count FROM tui_corpus_task WHERE logical_shard IN (${marks}) AND state <> 'executed'`, ...shards)?.count ?? 0);
  }
}

async function verifyEvidence(evidence: TuiCorpusWorkerEvidence, databasePath: string, retainedEvidence: Set<string>): Promise<TuiCorpusWorkerEvidence> {
  const sourcePath = path.resolve(requiredText(evidence.path, "evidence.path"));
  let bytes: Buffer;
  try {
    const source = await lstat(sourcePath);
    if (!source.isFile()) throw new Error("path is not a regular file");
    if (source.size > OMEGA_TUI_CORPUS_MAX_EVIDENCE_BYTES) throw new Error(`file exceeds ${OMEGA_TUI_CORPUS_MAX_EVIDENCE_BYTES} bytes`);
    bytes = await readFile(sourcePath);
  } catch (error) { throw new Error(`executed evidence must be a bounded local file: ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`); }
  const actual = sha256(bytes);
  if (actual !== evidence.sha256) throw new Error(`executed evidence SHA-256 mismatch for ${sourcePath}: expected ${evidence.sha256}, got ${actual}`);
  const evidenceRoot = `${databasePath}.evidence`;
  const retainedPath = path.join(evidenceRoot, evidence.sha256);
  if (retainedEvidence.has(evidence.sha256)) return { ...evidence, path: retainedPath };
  const temporaryPath = path.join(evidenceRoot, `.${evidence.sha256}.${randomUUID()}.tmp`);
  await mkdir(evidenceRoot, { recursive: true, mode: 0o700 });
  await writeFile(temporaryPath, bytes, { flag: "wx", mode: 0o600 });
  try {
    try { await link(temporaryPath, retainedPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }
  const retained = await readFile(retainedPath);
  if (sha256(retained) !== evidence.sha256) throw new Error(`retained evidence digest mismatch: ${retainedPath}`);
  await chmod(retainedPath, 0o400);
  retainedEvidence.add(evidence.sha256);
  return { ...evidence, path: retainedPath };
}

export async function runTuiCorpus(options: TuiCorpusRunOptions): Promise<TuiCorpusRunResult> {
  const corpusPath = path.resolve(requiredText(options.corpusPath, "corpusPath")); const databasePath = path.resolve(requiredText(options.statePath, "statePath"));
  const owner = options.owner === undefined ? `${hostname()}-${process.pid}` : requiredText(options.owner, "owner"); const leaseMs = positiveInteger(options.leaseMs ?? 30 * 60 * 1_000, "leaseMs");
  const retryDelayMs = nonNegativeInteger(options.retryDelayMs ?? 30_000, "retryDelayMs"); const maxTasks = options.maxTasks === undefined ? Number.POSITIVE_INFINITY : positiveInteger(options.maxTasks, "maxTasks");
  const shards = normalizeShards(options.shards); const now = options.now ?? (() => new Date()); const bytes = await readFile(corpusPath); const corpus = parseCorpus(bytes.toString("utf8"), corpusPath);
  const heartbeatMs = options.heartbeatMs === false
    ? false
    : positiveInteger(options.heartbeatMs ?? Math.max(1, Math.min(30_000, Math.floor(leaseMs / 3))), "heartbeatMs");
  await mkdir(path.dirname(databasePath), { recursive: true }); const ledger = new TuiCorpusLedger(databasePath);
  try {
    ledger.initialize(corpusPath, bytes, corpus, now().getTime());
    const summary: { -readonly [Key in keyof TuiCorpusRunSummary]: number } = { claimed: 0, executed: 0, deferred: 0, blockedSetup: 0, skippedNotEligible: 0, recoveredInterrupted: 0, retriedBlocked: 0, fenced: 0, remaining: 0, scopeRemaining: 0 };
    const retainedEvidence = new Set<string>();
    if (options.retryBlocked === true) summary.retriedBlocked = ledger.retryBlocked(shards, now().getTime());
    ledger.prepareRun(shards, now().getTime());
    const recoveryBefore = ledger.summary(now().getTime()).attempts.leaseRecoveries;
    while (summary.claimed < maxTasks) {
      const execution = ledger.claimForExecution(owner, leaseMs, now().getTime());
      if (execution === undefined) break;
      const { claim: claimed, task } = execution;
      summary.claimed += 1;
      let result: TuiCorpusWorkerResult | undefined; let failure: unknown;
      let heartbeat: NodeJS.Timeout | undefined; let leaseLost = false;
      try {
        if (heartbeatMs !== false) {
          heartbeat = setInterval(() => {
            try { if (!ledger.renew(claimed, leaseMs, now().getTime())) leaseLost = true; }
            catch { leaseLost = true; }
          }, heartbeatMs);
          if (!ledger.renew(claimed, leaseMs, now().getTime())) throw new TuiCorpusLeaseFenceError();
        }
        result = resultFrom(await options.runner({ task, claim: claimed, campaign: { sourceCorpusSha256: sha256(bytes), materialFingerprintAlgorithm: OMEGA_TUI_CORPUS_MATERIAL_FINGERPRINT_ALGORITHM } }));
        if (heartbeatMs !== false && (leaseLost || !ledger.renew(claimed, leaseMs, now().getTime()))) throw new TuiCorpusLeaseFenceError();
        if (result.status === "executed") result = { ...result, evidence: await verifyEvidence(result.evidence!, databasePath, retainedEvidence) };
        if (heartbeatMs !== false && (leaseLost || !ledger.renew(claimed, leaseMs, now().getTime()))) throw new TuiCorpusLeaseFenceError();
      } catch (error) { failure = error; }
      finally { if (heartbeat !== undefined) clearInterval(heartbeat); }
      try {
        const settledAtMs = now().getTime();
        const state = ledger.settle(claimed, result, failure, retryDelayMs, settledAtMs);
        if (state === "executed") summary.executed += 1;
        else if (state === "blocked_setup") summary.blockedSetup += 1;
        else {
          summary.deferred += 1;
        }
      } catch (error) {
        if (error instanceof TuiCorpusLeaseFenceError) { summary.fenced += 1; }
        else throw error;
      }
    }
    const state = ledger.summary(now().getTime()); summary.recoveredInterrupted = state.attempts.leaseRecoveries - recoveryBefore; summary.remaining = state.taskCount - state.states.executed; summary.scopeRemaining = ledger.remaining(shards);
    if (summary.claimed === 0 && state.eligibleTasks === 0 && state.states.pending + state.states.deferred > 0) summary.skippedNotEligible = state.states.pending + state.states.deferred;
    return { state, summary };
  } finally { ledger.close(); }
}

export async function tuiCorpusStatus(corpusPath: string, statePath: string, now: () => Date = () => new Date()): Promise<TuiCorpusCampaignSummary> {
  const absoluteCorpus = path.resolve(requiredText(corpusPath, "corpusPath")); const bytes = await readFile(absoluteCorpus); const corpus = parseCorpus(bytes.toString("utf8"), absoluteCorpus);
  const ledger = new TuiCorpusLedger(path.resolve(requiredText(statePath, "statePath")));
  try { ledger.verifyCorpus(bytes, corpus); return ledger.summary(now().getTime()); } finally { ledger.close(); }
}
