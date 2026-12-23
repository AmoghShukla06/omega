import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { createId, nowIso } from "./id.js";
import { maskedEventErrorText } from "./known-value-error-text.js";
import { ownField } from "./own-fields.js";
import { encodeStoreText, readStoreText, recordStoreWrite } from "./store-encryption.js";
import {
  agentCommitmentToJson,
  agentTaskToJson,
  createAgentCommitment,
  createAgentTask,
  type AgentReference
} from "./agent-communication.js";
import { traceEvent } from "./tracing.js";
import { defineTool } from "./tools.js";
import type {
  AgentId,
  JsonObject,
  JsonValue,
  Sandbox,
  SandboxRunCommand,
  TraceEvent,
  TraceSink,
  ToolApprovalPolicy,
  ToolDefinition,
  ToolExecutionContext
} from "./types.js";

export type SubagentRuntimeKind = "code-agent" | "review-agent" | "local-gateway" | "local-operator" | "omega" | "shell" | "custom";
export type SubagentRunStatus = "succeeded" | "failed" | "timed_out" | "cancelled";
export type SubagentSessionStatus = "queued" | "running" | "cancel_requested" | SubagentRunStatus;
export const OMEGA_SUBAGENT_SESSION_REPLAY_PROTOCOL = "omega-subagent-session-replay/v0";
export const OMEGA_SUBAGENT_SESSION_REPLAY_COMPARISON_PROTOCOL = "omega-subagent-session-replay-comparison/v0";

export interface SubagentMemoryScope {
  readonly namespace?: string;
  readonly sharedBlockIds?: readonly string[];
  readonly tags?: readonly string[];
}

export interface SubagentProfile {
  readonly id: string;
  readonly name: string;
  readonly runtime: SubagentRuntimeKind;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly allowedTools?: readonly string[];
  readonly memoryScope?: SubagentMemoryScope;
  readonly description?: string;
  readonly metadata?: JsonObject;
}

export interface SubagentRunParent {
  readonly traceId?: string;
  readonly runId?: string;
  readonly agentId?: AgentId;
  readonly sessionId?: string;
  readonly workflowRunId?: string;
  readonly workflowNodeId?: string;
  /** The `SubagentSupervisor` session id of the subagent that makes this spawn. The supervisor counts the spawn one level deeper than that session. Without it the spawn is at depth 1. */
  readonly subagentSessionId?: string;
}

export interface SubagentRunInput {
  readonly task: string;
  readonly profile: SubagentProfile;
  readonly sandbox: Sandbox;
  readonly trace?: TraceSink;
  readonly parent?: SubagentRunParent;
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly metadata?: JsonObject;
  /** Aborting it cancels the run. `SubagentSupervisor.start` links it to the session's own signal. */
  readonly signal?: AbortSignal;
  /** How many characters of the task, stdout and stderr the run's evidence and trace keep. Default: the runner's `previewChars`. */
  readonly previewChars?: number;
  /**
   * When `true`, the run's trace events are value-free: `subagent.started` and the terminal event name the program by its
   * basename with an `argCount`, and carry no command path, arguments or working directory; the error text and output previews
   * they keep have those values masked. The spawn tool and the session tools set it on every run they start, and a call's
   * payload cannot unset it. A supervisor or runner call without it records the command, arguments and working directory.
   */
  readonly traceValueFree?: boolean;
  readonly onStdoutChunk?: (chunk: string) => void | Promise<void>;
  readonly onStderrChunk?: (chunk: string) => void | Promise<void>;
}

export interface SubagentRunEvidence {
  readonly commandLine: readonly string[];
  readonly sandboxMode: string;
  readonly taskPreview: string;
  readonly stdoutPreview: string;
  readonly stderrPreview: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
}

export interface SubagentRunResult {
  readonly id: string;
  readonly profileId: string;
  readonly profileName: string;
  readonly runtime: SubagentRuntimeKind;
  readonly status: SubagentRunStatus;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly timeoutMs: number;
  readonly summary: string;
  readonly evidence: SubagentRunEvidence;
  readonly metadata?: JsonObject;
}

export interface CommandSubagentRunnerOptions {
  readonly defaultTimeoutMs?: number;
  readonly previewChars?: number;
}

export interface SubagentSpawnToolOptions {
  readonly profiles?: readonly SubagentProfile[];
  /**
   * Which commands a call that names no `profileId` may run. `true` runs any command, `false` refuses every
   * such call, and a list runs only the commands in it, matched exactly against the call's `command`.
   * Default: `false` when `profiles` holds a profile, `true` when it holds none.
   */
  readonly allowInlineCommands?: boolean | readonly string[];
  readonly runner?: CommandSubagentRunner;
  readonly approval?: ToolApprovalPolicy;
  /** The deepest a spawn chain may go: the tool reads the parent's depth from the context metadata `subagentDepth` (else from the env key `OMEGA_SUBAGENT_DEPTH` of its own process, else 0), and a spawn past `maxDepth` returns a failed session with the code `subagent_depth_limit`. `Infinity` turns the cap off. Default `3`. */
  readonly maxDepth?: number;
  /** The most spawns live at once for one root run (the context metadata `subagentRoot`, else the run id). A spawn past it returns a failed session with the code `subagent_concurrency_limit`. `Infinity` turns the cap off. Default `20`. */
  readonly maxConcurrent?: number;
  /** How many characters of the task, stdout and stderr a run's evidence keeps, with or without `runner`. Default: the runner's. */
  readonly previewChars?: number;
  /** Where each spawn's trace events go: its run's `subagent.*` events, and one `subagent.refused` for a spawn past a cap. Without it the tool records none. */
  readonly trace?: TraceSink;
}

export interface SubagentSessionToolOptions {
  readonly profiles?: readonly SubagentProfile[];
  /**
   * Which commands a call that names no `profileId` may run. `true` runs any command, `false` refuses every
   * such call, and a list runs only the commands in it, matched exactly against the call's `command`.
   * Default: `false` when `profiles` holds a profile, `true` when it holds none.
   */
  readonly allowInlineCommands?: boolean | readonly string[];
  readonly supervisor?: SubagentSupervisor;
  readonly approval?: ToolApprovalPolicy;
  /** Where each started session's trace events go (`SubagentRunInput.trace`), a refused one's `subagent.refused` among them. Without it the tools record none. */
  readonly trace?: TraceSink;
}

export interface SubagentSessionRecord {
  readonly id: string;
  readonly supervisorId?: string;
  readonly supervisorProcessId?: number;
  readonly task: string;
  readonly profileId: string;
  readonly profileName: string;
  readonly runtime: SubagentRuntimeKind;
  readonly status: SubagentSessionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly cancelRequestedAt?: string;
  readonly cancelReason?: string;
  readonly parent?: SubagentRunParent;
  readonly memoryScope?: SubagentMemoryScope;
  /** The profile's `description`, copied when the session starts. */
  readonly profileDescription?: string;
  /** The profile's `metadata`, copied when the session starts. */
  readonly profileMetadata?: JsonObject;
  readonly budget: {
    readonly maxDurationMs: number;
  };
  readonly result?: SubagentRunResult;
  readonly error?: string;
  /** A plain sentence for a refused spawn: what happened and how to change it. `error` stays the code. Absent on an admitted session. */
  readonly message?: string;
  readonly metadata?: JsonObject;
}

export type SubagentSessionReplayEventKind =
  | "created"
  | "started"
  | "cancel_requested"
  | "transcript_captured"
  | "finished"
  | "failed";

export type SubagentSessionReplayFindingSeverity = "info" | "warning" | "critical";

export interface SubagentSessionReplayEvent {
  readonly kind: SubagentSessionReplayEventKind;
  readonly at: string;
  readonly status: SubagentSessionStatus;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface SubagentSessionReplayTranscript {
  readonly available: boolean;
  readonly stdoutPreview: string;
  readonly stderrPreview: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly truncated: boolean;
  readonly complete: boolean;
}

export interface SubagentSessionReplayBudgetConstraint {
  readonly source: string;
  readonly maxDurationMs: number;
}

export interface SubagentSessionReplayBudget {
  readonly maxDurationMs: number;
  readonly effectiveTimeoutMs?: number;
  readonly durationMs?: number;
  readonly constraints: readonly SubagentSessionReplayBudgetConstraint[];
  readonly constrained: boolean;
  readonly overrunMs?: number;
}

export interface SubagentSessionReplayFinding {
  readonly severity: SubagentSessionReplayFindingSeverity;
  readonly code: string;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface SubagentSessionReplay {
  readonly protocol: typeof OMEGA_SUBAGENT_SESSION_REPLAY_PROTOCOL;
  readonly id: string;
  readonly sessionId: string;
  readonly generatedAt: string;
  readonly status: SubagentSessionStatus;
  readonly taskPreview: string;
  readonly profile: {
    readonly id: string;
    readonly name: string;
    readonly runtime: SubagentRuntimeKind;
  };
  readonly parent?: SubagentRunParent;
  readonly memoryScope?: SubagentMemoryScope;
  readonly budget: SubagentSessionReplayBudget;
  readonly timeline: readonly SubagentSessionReplayEvent[];
  readonly transcript: SubagentSessionReplayTranscript;
  readonly findings: readonly SubagentSessionReplayFinding[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface SubagentSessionReplayOptions {
  readonly generatedAt?: string;
  readonly previewChars?: number;
}

export type SubagentSessionReplayComparisonSeverity = "info" | "warning" | "critical";
export type SubagentSessionReplayComparisonChangeKind =
  | "status"
  | "profile"
  | "lineage"
  | "memory_scope"
  | "budget"
  | "transcript"
  | "timeline"
  | "findings";

export interface SubagentSessionReplayComparisonRef {
  readonly replayId: string;
  readonly sessionId: string;
  readonly status: SubagentSessionStatus;
  readonly profileId: string;
  readonly runtime: SubagentRuntimeKind;
  readonly generatedAt: string;
}

export interface SubagentSessionReplayComparisonMetrics {
  readonly baselineCriticalFindings: number;
  readonly candidateCriticalFindings: number;
  readonly criticalFindingDelta: number;
  readonly baselineWarningFindings: number;
  readonly candidateWarningFindings: number;
  readonly warningFindingDelta: number;
  readonly baselineDurationMs?: number;
  readonly candidateDurationMs?: number;
  readonly durationDeltaMs?: number;
  readonly baselineTranscriptBytes: number;
  readonly candidateTranscriptBytes: number;
  readonly transcriptByteDelta: number;
  readonly baselineTimelineEvents: number;
  readonly candidateTimelineEvents: number;
  readonly timelineEventDelta: number;
}

export interface SubagentSessionReplayComparisonChange {
  readonly kind: SubagentSessionReplayComparisonChangeKind;
  readonly severity: SubagentSessionReplayComparisonSeverity;
  readonly code: string;
  readonly summary: string;
  readonly baseline?: JsonValue;
  readonly candidate?: JsonValue;
  readonly metadata?: JsonObject;
}

export interface SubagentSessionReplayComparison {
  readonly protocol: typeof OMEGA_SUBAGENT_SESSION_REPLAY_COMPARISON_PROTOCOL;
  readonly id: string;
  readonly generatedAt: string;
  readonly baseline: SubagentSessionReplayComparisonRef;
  readonly candidate: SubagentSessionReplayComparisonRef;
  readonly passed: boolean;
  readonly regressed: boolean;
  readonly improved: boolean;
  readonly score: number;
  readonly summary: string;
  readonly metrics: SubagentSessionReplayComparisonMetrics;
  readonly changes: readonly SubagentSessionReplayComparisonChange[];
  readonly metadata?: JsonObject;
}

export interface SubagentSessionReplayComparisonOptions {
  readonly generatedAt?: string;
  /**
   * How much the candidate's duration may differ from the baseline's before it counts: slower by more
   * is a `duration_regressed` warning (and so `regressed`), faster by more is `duration_improved`.
   * Unset, it is the larger of 250 ms and 10% of the baseline's duration, so timing noise flags
   * nothing. Pass 0 to flag any difference.
   */
  readonly maxDurationRegressionMs?: number;
  readonly maxTranscriptByteGrowth?: number;
  readonly requireSameProfile?: boolean;
  readonly metadata?: JsonObject;
}

export type SubagentSessionUpdater = (record: SubagentSessionRecord) => SubagentSessionRecord;
export type SubagentSessionBatchUpdater = (record: SubagentSessionRecord) => SubagentSessionRecord | undefined;

export interface SubagentSessionStore {
  save(record: SubagentSessionRecord): Promise<void>;
  update(id: string, updater: SubagentSessionUpdater): Promise<SubagentSessionRecord | undefined>;
  updateMany?(updater: SubagentSessionBatchUpdater): Promise<readonly SubagentSessionRecord[]>;
  get(id: string): Promise<SubagentSessionRecord | undefined>;
  list(): Promise<readonly SubagentSessionRecord[]>;
}

export interface FileSubagentSessionStoreRepairResult {
  readonly validRecords: readonly SubagentSessionRecord[];
  readonly malformedRecords: readonly unknown[];
  readonly quarantinePath?: string;
}

export interface SubagentSupervisorOptions {
  readonly runner?: CommandSubagentRunner;
  readonly store?: SubagentSessionStore;
  readonly supervisorId?: string;
  /** The deepest a spawn chain may go: a subagent started by a subagent is depth 2. A session counts from the env key `OMEGA_SUBAGENT_DEPTH` of its own process when no parent session is named. A spawn past it is refused with the failed session code `subagent_depth_limit`. `Infinity` turns the cap off. Default `3`. */
  readonly maxDepth?: number;
  /** The most subagent sessions live at once for one root run, keyed by `parent.runId`. A spawn past it is refused with the failed session code `subagent_concurrency_limit`. `Infinity` turns the cap off. Default `20`. */
  readonly maxConcurrent?: number;
}

/** The failed session code of a spawn past `maxDepth`. */
export const SUBAGENT_DEPTH_LIMIT_CODE = "subagent_depth_limit";
/** The failed session code of a spawn past `maxConcurrent` live sessions for one root run. */
export const SUBAGENT_CONCURRENCY_LIMIT_CODE = "subagent_concurrency_limit";

function depthRefusalMessage(depth: number, maxDepth: number): string {
  return `Subagent not started: this spawn would be depth ${depth}, past the limit of ${maxDepth}. Set maxDepth higher, or Infinity, to allow deeper chains.`;
}

function concurrencyRefusalMessage(live: number, maxConcurrent: number): string {
  return `Subagent not started: ${live} subagents are already running for this run, the limit is ${maxConcurrent}. Wait for one to finish, or set maxConcurrent higher.`;
}
const DEFAULT_SUBAGENT_MAX_DEPTH = 3;
const DEFAULT_SUBAGENT_MAX_CONCURRENT = 20;

function resolveSubagentCap(
  options: Pick<SubagentSupervisorOptions, "maxDepth" | "maxConcurrent">,
  key: "maxDepth" | "maxConcurrent",
  fallback: number,
  subject = "supervisor"
): number {
  const value = ownField(options, key);
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || Number.isNaN(value) || value < 1 || (value !== Infinity && !Number.isInteger(value))) {
    throw new TypeError(`Subagent ${subject} option ${key} must be a positive integer or Infinity.`);
  }
  return value;
}

const DEFAULT_SUBAGENT_TIMEOUT_MS = 120_000;
const DEFAULT_PREVIEW_CHARS = 4_000;
const DEFAULT_DURATION_TOLERANCE_MS = 250;
const DEFAULT_DURATION_TOLERANCE_RATIO = 0.1;
const SUBAGENT_STORE_LOCK_STALE_MS = 30_000;
const SUBAGENT_STORE_LOCK_UNSIGNED_MS = 2_000;
const SUBAGENT_SWEEP_GRACE_MS = 30_000;
const activeSubagentSupervisorIds = new Set<string>();

export class InMemorySubagentSessionStore implements SubagentSessionStore {
  private readonly records = new Map<string, SubagentSessionRecord>();

  async save(record: SubagentSessionRecord): Promise<void> {
    this.records.set(record.id, cloneSessionRecord(record));
  }

  async update(id: string, updater: SubagentSessionUpdater): Promise<SubagentSessionRecord | undefined> {
    const current = this.records.get(id);
    if (!current) {
      return undefined;
    }
    const updated = cloneSessionRecord(updater(cloneSessionRecord(current)));
    this.records.set(id, updated);
    return cloneSessionRecord(updated);
  }

  async updateMany(updater: SubagentSessionBatchUpdater): Promise<readonly SubagentSessionRecord[]> {
    const updatedRecords: SubagentSessionRecord[] = [];
    for (const [id, current] of this.records.entries()) {
      const updated = updater(cloneSessionRecord(current));
      if (updated) {
        const cloned = cloneSessionRecord(updated);
        this.records.set(id, cloned);
        updatedRecords.push(cloneSessionRecord(cloned));
      }
    }
    return updatedRecords;
  }

  async get(id: string): Promise<SubagentSessionRecord | undefined> {
    const record = this.records.get(id);
    return record ? cloneSessionRecord(record) : undefined;
  }

  async list(): Promise<readonly SubagentSessionRecord[]> {
    return Array.from(this.records.values())
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map((record) => cloneSessionRecord(record));
  }
}

const fileSubagentSessionStoreQueues = new Map<string, Promise<void>>();

export class FileSubagentSessionStore implements SubagentSessionStore {
  private readonly queueKey: string;
  private readonly lockPath: string;

  constructor(private readonly filePath: string) {
    this.queueKey = path.resolve(filePath);
    this.lockPath = `${this.queueKey}.lock`;
  }

  async save(record: SubagentSessionRecord): Promise<void> {
    await this.enqueue(async () => {
      const records = await this.loadRecords();
      const index = records.findIndex((item) => item.id === record.id);
      const cloned = cloneSessionRecord(record);
      if (index >= 0) {
        records[index] = cloned;
      } else {
        records.push(cloned);
      }
      await this.writeRecords(records);
    });
  }

  async update(id: string, updater: SubagentSessionUpdater): Promise<SubagentSessionRecord | undefined> {
    return this.enqueue(async () => {
      const records = await this.loadRecords();
      const index = records.findIndex((item) => item.id === id);
      if (index < 0) {
        return undefined;
      }
      const updated = cloneSessionRecord(updater(cloneSessionRecord(records[index]!)));
      records[index] = updated;
      await this.writeRecords(records);
      return cloneSessionRecord(updated);
    });
  }

  async updateMany(updater: SubagentSessionBatchUpdater): Promise<readonly SubagentSessionRecord[]> {
    return this.enqueue(async () => {
      const records = await this.loadRecords();
      const updatedRecords: SubagentSessionRecord[] = [];
      const nextRecords = records.map((record) => {
        const updated = updater(cloneSessionRecord(record));
        if (!updated) {
          return record;
        }
        const cloned = cloneSessionRecord(updated);
        updatedRecords.push(cloneSessionRecord(cloned));
        return cloned;
      });
      if (updatedRecords.length > 0) {
        await this.writeRecords(nextRecords);
      }
      return updatedRecords;
    });
  }

  async get(id: string): Promise<SubagentSessionRecord | undefined> {
    return this.enqueue(async () => (await this.loadRecords()).find((record) => record.id === id));
  }

  async list(): Promise<readonly SubagentSessionRecord[]> {
    return this.enqueue(async () =>
      (await this.loadRecords()).sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    );
  }

  async quarantineMalformedRecords(quarantinePath = `${this.filePath}.invalid.${Date.now()}-${randomBytes(4).toString("hex")}.json`): Promise<FileSubagentSessionStoreRepairResult> {
    return this.enqueue(async () => {
      const records = await this.loadRawRecords();
      const validRecords: SubagentSessionRecord[] = [];
      const malformedRecords: unknown[] = [];
      for (const record of records) {
        const parsed = subagentSessionRecordFromJson(record);
        if (parsed) {
          validRecords.push(parsed);
        } else {
          malformedRecords.push(record);
        }
      }
      if (malformedRecords.length > 0) {
        await mkdir(path.dirname(quarantinePath), { recursive: true });
        await writeFile(quarantinePath, encodeStoreText(`${JSON.stringify({
          version: 1,
          sourcePath: this.queueKey,
          malformedRecords
        }, null, 2)}\n`, { label: "subagent-sessions-quarantine", file: quarantinePath }), { encoding: "utf8", mode: 0o600 });
        await this.writeRecords(validRecords);
      }
      return {
        validRecords: validRecords.map((record) => cloneSessionRecord(record)),
        malformedRecords,
        ...(malformedRecords.length > 0 ? { quarantinePath } : {})
      };
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const previous = fileSubagentSessionStoreQueues.get(this.queueKey) ?? Promise.resolve();
    const run = previous.then(() => this.withFileLock(operation), () => this.withFileLock(operation));
    const next = run.then(() => undefined, () => undefined);
    fileSubagentSessionStoreQueues.set(this.queueKey, next);
    void next.then(() => {
      if (fileSubagentSessionStoreQueues.get(this.queueKey) === next) {
        fileSubagentSessionStoreQueues.delete(this.queueKey);
      }
    });
    return run;
  }

  private async withFileLock<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(path.dirname(this.queueKey), { recursive: true });
    const token = randomBytes(16).toString("hex");
    let deadline = Date.now() + 5_000;
    let attempt = 0;
    while (true) {
      let acquired = false;
      try {
        await mkdir(this.lockPath);
        acquired = true;
        if (await this.signFileLock(token)) {
          break;
        }
        // Too slow to sign: another process took this lock over, so wait for it as a new caller would.
        deadline = Date.now() + 5_000;
      } catch (error) {
        if (acquired) {
          await rm(this.lockPath, { recursive: true, force: true });
        }
        if (!isNodeErrorCode(error, "EEXIST")) {
          throw error;
        }
      }
      if (await this.takeOverUnsignedFileLock(token)) {
        break;
      }
      if (await this.clearStaleFileLock()) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring subagent session store lock: ${this.filePath}.`);
      }
      await sleep(Math.min(10 + attempt * 10, 100));
      attempt += 1;
    }

    try {
      return await operation();
    } finally {
      await rm(this.lockPath, { recursive: true, force: true });
    }
  }

  private lockOwnerPath(): string {
    return path.join(this.lockPath, "owner.json");
  }

  /** Signs the lock folder unless it is signed already or gone. Only the caller whose token is in it afterwards holds the lock. */
  private async signFileLock(token: string): Promise<boolean> {
    try {
      await writeFile(this.lockOwnerPath(), JSON.stringify({
        pid: process.pid,
        token,
        createdAt: nowIso(),
        storePath: this.queueKey
      }), { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (!isNodeErrorCode(error, "EEXIST") && !isNodeErrorCode(error, "ENOENT")) {
        throw error;
      }
    }
    return (await this.readLockOwner())?.token === token;
  }

  /** Signs a lock its maker left unsigned. The folder stays in place, so of several waiters and a slow maker only one can sign it. */
  private async takeOverUnsignedFileLock(token: string): Promise<boolean> {
    const owner = await this.readLockOwner();
    if (owner) {
      return owner.token === token;
    }
    try {
      if (Date.now() - (await stat(this.lockPath)).mtimeMs < SUBAGENT_STORE_LOCK_UNSIGNED_MS) {
        return false;
      }
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) {
        return false;
      }
      throw error;
    }
    if (await this.signFileLock(token)) {
      return true;
    }
    if (await this.readLockOwner()) {
      return false;
    }
    // A half-written owner.json is in the way: move it aside, and put it back if it was signed in the meantime.
    const asidePath = `${this.lockOwnerPath()}.${token}`;
    if (!(await rename(this.lockOwnerPath(), asidePath).then(() => true, () => false))) {
      return false;
    }
    if (await this.readLockOwner(asidePath)) {
      await rename(asidePath, this.lockOwnerPath());
      return false;
    }
    return this.signFileLock(token);
  }

  private async clearStaleFileLock(): Promise<boolean> {
    const owner = await this.readLockOwner();
    if (owner?.pid !== undefined && !isProcessAlive(owner.pid)) {
      await rm(this.lockPath, { recursive: true, force: true });
      return true;
    }
    try {
      const lockStat = await stat(this.lockPath);
      if (Date.now() - lockStat.mtimeMs >= SUBAGENT_STORE_LOCK_STALE_MS) {
        await rm(this.lockPath, { recursive: true, force: true });
        return true;
      }
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) {
        return true;
      }
      throw error;
    }
    return false;
  }

  private async readLockOwner(ownerPath = this.lockOwnerPath()): Promise<{ readonly pid: number; readonly token?: string } | undefined> {
    try {
      const raw = JSON.parse(await readFile(ownerPath, "utf8")) as unknown;
      const object = unknownObject(raw);
      const pid = numberValue(object?.pid);
      const token = stringValue(object?.token);
      return pid !== undefined ? { pid, ...(token !== undefined ? { token } : {}) } : undefined;
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT") || error instanceof SyntaxError) {
        return undefined;
      }
      throw error;
    }
  }

  private async loadRecords(): Promise<SubagentSessionRecord[]> {
    const records = await this.loadRawRecords();
    return records.map((record, index) => {
      const parsed = subagentSessionRecordFromJson(record);
      if (!parsed) {
        throw new Error(`Invalid subagent session record at index ${index} in ${this.filePath}.`);
      }
      return parsed;
    });
  }

  private async loadRawRecords(): Promise<unknown[]> {
    try {
      const raw = JSON.parse(await readStoreText(this.filePath, "subagent-sessions")) as unknown;
      const records = Array.isArray(raw)
        ? raw
        : Array.isArray(unknownObject(raw)?.sessions)
          ? (unknownObject(raw)!.sessions as unknown[])
          : undefined;
      if (!records) {
        throw new Error(`Invalid subagent session store file: ${this.filePath}.`);
      }
      return records;
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) {
        return [];
      }
      throw error;
    }
  }

  private async writeRecords(records: readonly SubagentSessionRecord[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const payload = {
      version: 1,
      sessions: records.map((record) => subagentSessionRecordToJson(record))
    };
    const tmpPath = `${this.filePath}.${process.pid}.${createId("subagent_store_tmp")}.tmp`;
    const text = encodeStoreText(`${JSON.stringify(payload, null, 2)}\n`, { label: "subagent-sessions", file: this.filePath });
    await writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
    recordStoreWrite(text, { label: "subagent-sessions", file: this.filePath });
  }
}

export class SubagentSupervisor {
  private readonly runner: CommandSubagentRunner;
  private readonly store: SubagentSessionStore;
  private readonly supervisorId: string;
  private readonly registeredSupervisorId: boolean;
  private readonly active = new Map<string, {
    readonly controller: AbortController;
    readonly promise: Promise<SubagentSessionRecord>;
  }>();
  private readonly slots = new Map<string, { readonly root: string; readonly depth: number }>();
  private readonly maxDepth: number;
  private readonly maxConcurrent: number;
  private readonly ambient = ambientSubagentPlacement();

  constructor(options: SubagentSupervisorOptions = {}) {
    this.maxDepth = resolveSubagentCap(options, "maxDepth", DEFAULT_SUBAGENT_MAX_DEPTH);
    this.maxConcurrent = resolveSubagentCap(options, "maxConcurrent", DEFAULT_SUBAGENT_MAX_CONCURRENT);
    this.runner = options.runner ?? new CommandSubagentRunner();
    this.store = options.store ?? new InMemorySubagentSessionStore();
    this.supervisorId = options.supervisorId ?? createId("subagent_supervisor");
    this.registeredSupervisorId = options.supervisorId !== undefined;
    if (options.supervisorId !== undefined) {
      if (activeSubagentSupervisorIds.has(this.supervisorId)) {
        throw new Error(`Subagent supervisorId is already active in this process: ${this.supervisorId}`);
      }
      activeSubagentSupervisorIds.add(this.supervisorId);
    }
  }

  dispose(): void {
    if (this.registeredSupervisorId) {
      activeSubagentSupervisorIds.delete(this.supervisorId);
    }
  }

  private async parentPlacement(parentSessionId: string | undefined): Promise<{ readonly root: string; readonly depth: number } | undefined> {
    if (parentSessionId === undefined) {
      return undefined;
    }
    const live = this.slots.get(parentSessionId);
    if (live !== undefined) {
      return live;
    }
    const record = await this.store.get(parentSessionId);
    const metadata = record?.metadata;
    const depth = metadata === undefined ? undefined : ownField(metadata, "subagentDepth");
    const root = metadata === undefined ? undefined : ownField(metadata, "subagentRoot");
    return typeof depth === "number" && typeof root === "string" ? { root, depth } : undefined;
  }

  /** `detail` holds the numbers behind the refusal (the limit, and the depth or the live count), saved in the session metadata. */
  private async refuse(input: SubagentRunInput, code: string, message: string, detail: JsonObject): Promise<SubagentSessionRecord> {
    const id = createId("subagent_session");
    const now = nowIso();
    const timeoutMs = input.timeoutMs ?? input.profile.timeoutMs ?? this.runner.defaultTimeoutMs;
    const session: SubagentSessionRecord = {
      id,
      supervisorId: this.supervisorId,
      supervisorProcessId: process.pid,
      task: input.task,
      profileId: input.profile.id,
      profileName: input.profile.name,
      runtime: input.profile.runtime,
      status: "failed",
      createdAt: now,
      updatedAt: now,
      endedAt: now,
      error: code,
      message,
      ...(input.parent !== undefined ? { parent: input.parent } : {}),
      budget: { maxDurationMs: timeoutMs },
      metadata: {
        ...(input.metadata ?? {}),
        subagentSupervisorId: this.supervisorId,
        subagentSessionId: id,
        refusal: code,
        ...detail
      }
    };
    await this.store.save(session);
    if (input.trace) {
      await input.trace.record(subagentRefusedTraceEvent(session, input.parent, input.previewChars ?? this.runner.previewChars ?? DEFAULT_PREVIEW_CHARS));
    }
    return cloneSessionRecord(session);
  }

  async start(input: SubagentRunInput): Promise<SubagentSessionRecord> {
    const parentPlacement = await this.parentPlacement(input.parent?.subagentSessionId);
    const depth = (parentPlacement?.depth ?? this.ambient.depth) + 1;
    const root = parentPlacement?.root ?? this.ambient.root ?? input.parent?.runId ?? "";
    if (depth > this.maxDepth) {
      return this.refuse(input, SUBAGENT_DEPTH_LIMIT_CODE, depthRefusalMessage(depth, this.maxDepth), { refusalLimit: this.maxDepth, refusalDepth: depth });
    }
    let live = 0;
    for (const slot of this.slots.values()) {
      if (slot.root === root) {
        live += 1;
      }
    }
    if (live >= this.maxConcurrent) {
      return this.refuse(input, SUBAGENT_CONCURRENCY_LIMIT_CODE, concurrencyRefusalMessage(live, this.maxConcurrent), { refusalLimit: this.maxConcurrent, refusalLive: live });
    }
    const id = createId("subagent_session");
    this.slots.set(id, { root, depth });
    try {
      return await this.startReserved(input, id, depth, root);
    } catch (error) {
      this.slots.delete(id);
      throw error;
    }
  }

  private async startReserved(input: SubagentRunInput, id: string, depth: number, root: string): Promise<SubagentSessionRecord> {
    const now = nowIso();
    const timeoutMs = input.timeoutMs ?? input.profile.timeoutMs ?? this.runner.defaultTimeoutMs;
    const controller = new AbortController();
    const unlinkSignal = linkAbortSignal(input.signal, controller);
    let runnerErrorMessage: string | undefined;
    const session: SubagentSessionRecord = {
      id,
      supervisorId: this.supervisorId,
      supervisorProcessId: process.pid,
      task: input.task,
      profileId: input.profile.id,
      profileName: input.profile.name,
      runtime: input.profile.runtime,
      status: "running",
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      ...(input.parent !== undefined ? { parent: input.parent } : {}),
      ...(input.profile.memoryScope !== undefined ? { memoryScope: input.profile.memoryScope } : {}),
      ...(input.profile.description !== undefined ? { profileDescription: input.profile.description } : {}),
      ...(input.profile.metadata !== undefined ? { profileMetadata: input.profile.metadata } : {}),
      budget: { maxDurationMs: timeoutMs },
      metadata: {
        ...(input.metadata ?? {}),
        subagentSupervisorId: this.supervisorId,
        subagentSessionId: id,
        subagentDepth: depth,
        subagentRoot: root
      }
    };
    await this.store.save(session);
    const traceId = input.parent?.traceId ?? createId("trace");
    const runId = input.parent?.runId ?? id;
    const promise = this.runner.run({
      ...input,
      timeoutMs,
      signal: controller.signal,
      metadata: {
        ...(input.metadata ?? {}),
        subagentSupervisorId: this.supervisorId,
        subagentSessionId: id,
        subagentDepth: depth,
        subagentRoot: root
      }
    }).then((result) => this.finish(id, {
      status: result.status,
      result,
      endedAt: result.endedAt
    }), (error) => {
      const message = error instanceof Error ? error.message : String(error);
      runnerErrorMessage = message;
      return this.finish(id, {
        status: "failed",
        error: maskedEventErrorText(message),
        endedAt: nowIso()
      });
    }).finally(() => {
      unlinkSignal();
      this.active.delete(id);
      this.slots.delete(id);
    });
    this.active.set(id, { controller, promise });
    // A value-free run (one a spawn or session tool started) masks its command path, working directory and arguments in this event too.
    const masked = ownField(input, "traceValueFree") === true
      ? subagentTraceMaskedValues(input.profile.command, input.cwd ?? input.profile.cwd ?? ".", input.profile.args ?? [], input.sandbox)
      : undefined;
    const traced = (text: string): string => masked === undefined ? text : maskSubagentTraceValues(text, masked);
    void promise.catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (input.trace) {
        void Promise.resolve(input.trace.record(traceEvent(traceId, runId, "subagent.session_persist_failed", {
          subagentSessionId: id,
          supervisorId: this.supervisorId,
          ...(runnerErrorMessage !== undefined ? { runnerError: traced(runnerErrorMessage) } : {}),
          error: maskedEventErrorText(traced(message))
        }))).catch(() => undefined);
      }
    });
    return cloneSessionRecord(session);
  }

  async get(id: string): Promise<SubagentSessionRecord | undefined> {
    return this.store.get(id);
  }

  async list(): Promise<readonly SubagentSessionRecord[]> {
    return this.store.list();
  }

  async wait(id: string): Promise<SubagentSessionRecord> {
    const active = this.active.get(id);
    if (active) {
      return active.promise;
    }
    const record = await this.store.get(id);
    if (!record) {
      throw new Error(`Unknown subagent session: ${id}`);
    }
    return record;
  }

  async cancel(id: string, reason = "cancel requested"): Promise<SubagentSessionRecord> {
    const updated = await this.store.update(id, (current) => {
      if (isTerminalSubagentSessionStatus(current.status)) {
        return current;
      }
      const now = nowIso();
      return {
        ...current,
        status: "cancel_requested",
        updatedAt: now,
        cancelRequestedAt: now,
        cancelReason: reason
      };
    });
    if (!updated) {
      throw new Error(`Unknown subagent session: ${id}`);
    }
    if (!isTerminalSubagentSessionStatus(updated.status)) {
      this.active.get(id)?.controller.abort(reason);
    }
    return updated;
  }

  async sweepStaleSessions(reason = "Subagent supervisor restarted before session completed."): Promise<readonly SubagentSessionRecord[]> {
    const records = await this.store.list();
    const candidateIds = new Set(records
      .filter((record) => !isTerminalSubagentSessionStatus(record.status) && !this.active.has(record.id) && this.canSweepRecord(record))
      .map((record) => record.id));
    if (candidateIds.size === 0) {
      return [];
    }
    if (this.store.updateMany) {
      return this.store.updateMany((current) => {
        if (!candidateIds.has(current.id) || isTerminalSubagentSessionStatus(current.status) || this.active.has(current.id) || !this.canSweepRecord(current)) {
          return undefined;
        }
        const now = nowIso();
        return {
          ...current,
          status: "failed",
          updatedAt: now,
          endedAt: now,
          error: reason
        };
      });
    }
    const swept: SubagentSessionRecord[] = [];
    for (const id of candidateIds) {
      const sweptRecord = await this.store.update(id, (current) => {
        if (isTerminalSubagentSessionStatus(current.status) || this.active.has(current.id) || !this.canSweepRecord(current)) {
          return current;
        }
        const now = nowIso();
        return {
          ...current,
          status: "failed",
          updatedAt: now,
          endedAt: now,
          error: reason
        };
      });
      if (sweptRecord?.status === "failed" && sweptRecord.error === reason) {
        swept.push(sweptRecord);
      }
    }
    return swept;
  }

  private canSweepRecord(record: SubagentSessionRecord): boolean {
    if (record.supervisorId === undefined) {
      return true;
    }
    if (record.supervisorId !== this.supervisorId) {
      return false;
    }
    if (record.supervisorProcessId === undefined || record.supervisorProcessId === process.pid) {
      return true;
    }
    return !isProcessAlive(record.supervisorProcessId) || isPastSessionRecoveryDeadline(record);
  }

  private async finish(id: string, patch: {
    readonly status: SubagentRunStatus;
    readonly result?: SubagentRunResult;
    readonly error?: string;
    readonly endedAt: string;
  }): Promise<SubagentSessionRecord> {
    const finished = await this.store.update(id, (current) => ({
      ...current,
      status: patch.status,
      updatedAt: patch.endedAt,
      endedAt: patch.endedAt,
      ...(patch.result !== undefined ? { budget: { maxDurationMs: patch.result.timeoutMs } } : {}),
      ...(patch.result !== undefined ? { result: patch.result } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {})
    }));
    if (!finished) {
      throw new Error(`Unknown subagent session: ${id}`);
    }
    return finished;
  }
}

export class CommandSubagentRunner {
  /** The time limit of a run whose input and profile set none; `SubagentSupervisor` uses it too. */
  readonly defaultTimeoutMs: number;
  /** How many characters of the task, stdout and stderr a run's evidence and trace keep when its input sets none; the refusal trace event of a supervisor or spawn tool using this runner keeps as many. */
  readonly previewChars: number;

  constructor(options: CommandSubagentRunnerOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS;
    this.previewChars = options.previewChars ?? DEFAULT_PREVIEW_CHARS;
  }

  async run(input: SubagentRunInput): Promise<SubagentRunResult> {
    const id = createId("subagent");
    const traceId = input.parent?.traceId ?? createId("trace");
    const runId = input.parent?.runId ?? id;
    const startedAt = nowIso();
    const startedAtMs = performance.now();
    const args = [...(input.profile.args ?? [])];
    const cwd = input.cwd ?? input.profile.cwd ?? ".";
    const timeoutMs = input.timeoutMs ?? input.profile.timeoutMs ?? this.defaultTimeoutMs;
    const stdin = input.stdin ?? input.task;
    const env = withSubagentPlacementEnv(mergeEnv(input.profile.env, input.env), input.metadata);
    const parent = subagentParentReference(input);
    const child = subagentChildReference(input.profile);
    const parentSubagentSessionId = input.parent === undefined ? undefined : ownField(input.parent, "subagentSessionId");
    const valueFree = ownField(input, "traceValueFree") === true;
    const masked = valueFree ? subagentTraceMaskedValues(input.profile.command, cwd, args, input.sandbox) : undefined;
    const previewChars = input.previewChars ?? this.previewChars;
    const task = createAgentTask({
      id: `task_${id}`,
      from: parent,
      to: child,
      objective: input.task,
      status: "accepted",
      ...(input.profile.allowedTools !== undefined ? { allowedTools: input.profile.allowedTools } : {}),
      sandbox: { mode: input.sandbox.mode },
      budget: { maxDurationMs: timeoutMs },
      expectedEvidence: ["stdoutPreview", "stderrPreview", "exitCode", "sandboxMode"],
      createdAt: startedAt,
      updatedAt: startedAt,
      metadata: {
        subagentRunId: id,
        profileId: input.profile.id,
        runtime: input.profile.runtime,
        ...(input.parent?.workflowRunId !== undefined ? { workflowRunId: input.parent.workflowRunId } : {}),
        ...(input.parent?.workflowNodeId !== undefined ? { workflowNodeId: input.parent.workflowNodeId } : {})
      }
    });

    try {
      if (!input.profile.command.trim()) {
        throw new Error("Subagent profile command is required.");
      }

      await this.record(input.trace, traceId, runId, "agent.task.delegated", {
        task: agentTaskToJson(task)
      });

      await this.record(input.trace, traceId, runId, "subagent.started", {
        subagentRunId: id,
        profileId: input.profile.id,
        profileName: input.profile.name,
        runtime: input.profile.runtime,
        ...(valueFree ? { program: subagentProgramName(input.profile.command), argCount: args.length } : { command: input.profile.command, args, cwd }),
        timeoutMs,
        sandboxMode: input.sandbox.mode,
        taskPreview: preview(input.task, previewChars),
        ...(input.profile.allowedTools !== undefined ? { allowedTools: [...input.profile.allowedTools] } : {}),
        ...(input.profile.memoryScope !== undefined ? { memoryScope: memoryScopeToJson(input.profile.memoryScope) } : {}),
        ...(input.parent?.agentId !== undefined ? { parentAgentId: input.parent.agentId } : {}),
        ...(input.parent?.sessionId !== undefined ? { parentSessionId: input.parent.sessionId } : {}),
        ...(typeof parentSubagentSessionId === "string" ? { parentSubagentSessionId } : {}),
        ...(input.parent?.workflowRunId !== undefined ? { workflowRunId: input.parent.workflowRunId } : {}),
        ...(input.parent?.workflowNodeId !== undefined ? { workflowNodeId: input.parent.workflowNodeId } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
      });

      const command: SandboxRunCommand = {
        command: input.profile.command,
        args,
        cwd,
        timeoutMs,
        ...(env !== undefined ? { env } : {}),
        stdin,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        ...(input.onStdoutChunk !== undefined ? { onStdoutChunk: input.onStdoutChunk } : {}),
        ...(input.onStderrChunk !== undefined ? { onStderrChunk: input.onStderrChunk } : {})
      };
      const commandResult = await input.sandbox.run(command);
      const endedAt = nowIso();
      const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
      const effectiveTimeoutMs = commandResult.timeoutMs ?? timeoutMs;
      const status = commandResult.cancelled === true
        ? "cancelled"
        : commandResult.timedOut
          ? "timed_out"
          : commandResult.exitCode === 0 ? "succeeded" : "failed";
      const result = buildResult({
        id,
        input,
        args,
        cwd,
        startedAt,
        endedAt,
        status,
        exitCode: commandResult.exitCode,
        stdout: commandResult.stdout,
        stderr: commandResult.stderr,
        durationMs,
        timedOut: commandResult.timedOut,
        cancelled: commandResult.cancelled === true,
        timeoutMs: effectiveTimeoutMs,
        previewChars: input.previewChars ?? this.previewChars
      });

      await this.record(input.trace, traceId, runId, traceKindForStatus(status), subagentRunResultTraceData(result, masked, previewChars));
      await this.record(input.trace, traceId, runId, "agent.task.completed", {
        task: agentTaskToJson({
          ...task,
          status: agentTaskStatusForSubagentStatus(status),
          updatedAt: endedAt,
          metadata: {
            ...(task.metadata ?? {}),
            subagentStatus: status,
            exitCode: result.exitCode,
            timedOut: result.timedOut
          }
        })
      });
      await this.record(input.trace, traceId, runId, "agent.commitment.updated", {
        commitment: agentCommitmentToJson(createAgentCommitment({
          taskId: task.id,
          from: child,
          to: parent,
          statement: result.summary,
          status: status === "succeeded" ? "fulfilled" : "failed",
          evidenceRefs: [result.id],
          createdAt: startedAt,
          updatedAt: endedAt,
          metadata: {
            subagentRunId: result.id,
            profileId: result.profileId,
            runtime: result.runtime
          }
        }))
      });
      return result;
    } catch (error) {
      const endedAt = nowIso();
      const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
      const message = error instanceof Error ? error.message : String(error);
      const result = buildResult({
        id,
        input,
        args,
        cwd,
        startedAt,
        endedAt,
        status: "failed",
        exitCode: 1,
        stdout: "",
        stderr: message,
        durationMs,
        timedOut: false,
        cancelled: false,
        timeoutMs,
        previewChars: input.previewChars ?? this.previewChars
      });
      await this.record(input.trace, traceId, runId, "subagent.failed", subagentRunResultTraceData(result, masked, previewChars));
      const tracedMessage = masked === undefined ? message : maskSubagentTraceValues(message, masked);
      await this.record(input.trace, traceId, runId, "agent.task.completed", {
        task: agentTaskToJson({
          ...task,
          status: "failed",
          updatedAt: endedAt,
          metadata: {
            ...(task.metadata ?? {}),
            subagentStatus: "failed",
            error: tracedMessage
          }
        })
      });
      await this.record(input.trace, traceId, runId, "agent.commitment.updated", {
        commitment: agentCommitmentToJson(createAgentCommitment({
          taskId: task.id,
          from: child,
          to: parent,
          statement: tracedMessage,
          status: "failed",
          createdAt: startedAt,
          updatedAt: endedAt,
          metadata: {
            subagentRunId: result.id,
            profileId: result.profileId,
            runtime: result.runtime
          }
        }))
      });
      return result;
    }
  }

  private async record(
    trace: TraceSink | undefined,
    traceId: string,
    runId: string,
    kind:
      | "subagent.started"
      | "subagent.finished"
      | "subagent.failed"
      | "subagent.timed_out"
      | "subagent.cancelled"
      | "agent.task.delegated"
      | "agent.task.completed"
      | "agent.commitment.updated",
    data: JsonObject
  ): Promise<void> {
    if (!trace) {
      return;
    }
    await trace.record(traceEvent(traceId, runId, kind, data));
  }
}

export function createShellSubagentProfile(options: {
  readonly id?: string;
  readonly name?: string;
  readonly runtime?: SubagentRuntimeKind;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly memoryScope?: SubagentMemoryScope;
  readonly description?: string;
  readonly metadata?: JsonObject;
}): SubagentProfile {
  return {
    id: options.id ?? `subagent_${inferRuntime(options.command)}`,
    name: options.name ?? `${inferRuntime(options.command)} subagent`,
    runtime: options.runtime ?? inferRuntime(options.command),
    command: options.command,
    ...(options.args !== undefined ? { args: [...options.args] } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.memoryScope !== undefined ? { memoryScope: options.memoryScope } : {}),
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };
}

export function createSubagentSpawnTool(options: SubagentSpawnToolOptions = {}): ToolDefinition {
  const profiles = new Map((options.profiles ?? []).map((profile) => [profile.id, profile]));
  const runner = options.runner ?? new CommandSubagentRunner();
  const inlineCommands = options.allowInlineCommands ?? profiles.size === 0;
  const maxDepth = resolveSubagentCap(options, "maxDepth", DEFAULT_SUBAGENT_MAX_DEPTH, "spawn tool");
  const maxConcurrent = resolveSubagentCap(options, "maxConcurrent", DEFAULT_SUBAGENT_MAX_CONCURRENT, "spawn tool");
  const liveByRoot = new Map<string, number>();
  const ambient = ambientSubagentPlacement();

  return defineTool({
    name: "subagent_spawn",
    description:
      "Runs a governed command-line subagent such as a code agent, review agent, local operator, Omega worker, or shell-native research worker inside the active sandbox." +
      subagentProfilesDescription(profiles),
    inputSchema: {
      type: "object",
      properties: {
        profileId: subagentProfileIdSchema(profiles),
        task: { type: "string" },
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        runtime: {
          type: "string",
          enum: ["code-agent", "review-agent", "local-gateway", "local-operator", "omega", "shell", "custom"]
        },
        cwd: { type: "string" },
        timeoutMs: { type: "number", minimum: 1 },
        budget: {
          type: "object",
          properties: {
            maxDurationMs: { type: "number", minimum: 1 }
          },
          additionalProperties: true
        },
        stdin: { type: "string" },
        env: { type: "object", additionalProperties: { type: "string" } },
        metadata: { type: "object", additionalProperties: true }
      },
      required: ["task"],
      additionalProperties: false
    },
    annotations: {
      title: "Spawn subagent",
      readOnly: false,
      destructive: true,
      idempotent: false,
      openWorld: true,
      risk: "high",
      dataClasses: ["workspace", "terminal", "agent-transcript"],
      approval: options.approval ?? {
        mode: "on-risk",
        reason: "Subagent launches can read, write, run commands, and call external CLIs."
      },
      provenance: {
        kind: "local",
        source: "@omega/core/subagents"
      }
    },
    async execute(payload, context) {
      const task = requiredString(payload.task, "task");
      const profile = resolveToolProfile(payload, profiles, inlineCommands);
      const timeoutMs = optionalNumber(payload.timeoutMs, "timeoutMs");
      const budget = resolveSubagentToolBudget(payload, context, profile, timeoutMs);
      const placement = subagentToolPlacement(context, ambient);
      const refusal = placement.depth + 1 > maxDepth ? SUBAGENT_DEPTH_LIMIT_CODE
        : (liveByRoot.get(placement.root) ?? 0) >= maxConcurrent ? SUBAGENT_CONCURRENCY_LIMIT_CODE : undefined;
      const parent = subagentToolParent(context);
      if (refusal !== undefined) {
        const refused = refusedToolSession(task, profile, parent, refusal,
          refusal === SUBAGENT_DEPTH_LIMIT_CODE ? depthRefusalMessage(placement.depth + 1, maxDepth) : concurrencyRefusalMessage(liveByRoot.get(placement.root) ?? 0, maxConcurrent), budget.timeoutMs ?? runner.defaultTimeoutMs, budget.metadata);
        if (options.trace) {
          await options.trace.record(subagentRefusedTraceEvent(refused, parent, options.previewChars ?? runner.previewChars ?? DEFAULT_PREVIEW_CHARS));
        }
        return subagentSessionRecordToJson(refused);
      }
      liveByRoot.set(placement.root, (liveByRoot.get(placement.root) ?? 0) + 1);
      try {
        const result = await runner.run({
          task,
          profile,
          sandbox: context.sandbox,
          parent,
          ...(options.trace !== undefined ? { trace: options.trace } : {}),
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
          ...(options.previewChars !== undefined ? { previewChars: options.previewChars } : {}),
          ...(typeof payload.stdin === "string" ? { stdin: payload.stdin } : {}),
          ...(budget.timeoutMs !== undefined ? { timeoutMs: budget.timeoutMs } : {}),
          ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
          ...(isStringRecord(payload.env) ? { env: payload.env } : {}),
          // The child's placement is the runner's to state: the model's own metadata does not set it.
          metadata: { ...(budget.metadata ?? {}), subagentDepth: placement.depth + 1, subagentRoot: placement.root },
          // Set here, never read from the payload: the model writes the payload, so it cannot turn value-free tracing off.
          traceValueFree: true
        });
        return subagentRunResultToJson(result);
      } finally {
        const live = (liveByRoot.get(placement.root) ?? 1) - 1;
        if (live > 0) liveByRoot.set(placement.root, live);
        else liveByRoot.delete(placement.root);
      }
    }
  });
}

/** The env keys the command runner sets in a subagent's process and an Omega child reads once, when its spawn tool or supervisor is created. */
const SUBAGENT_DEPTH_ENV = "OMEGA_SUBAGENT_DEPTH";
const SUBAGENT_ROOT_ENV = "OMEGA_SUBAGENT_ROOT";

/** Where this process sits in a spawn chain, from the two env keys its parent's command runner set: depth 0 and no root when they are absent or malformed. */
function ambientSubagentPlacement(): { readonly depth: number; readonly root?: string } {
  const depth = ownField(process.env, SUBAGENT_DEPTH_ENV);
  const root = ownField(process.env, SUBAGENT_ROOT_ENV);
  return {
    depth: typeof depth === "string" && /^(0|[1-9][0-9]{0,8})$/.test(depth) ? Number(depth) : 0,
    ...(typeof root === "string" && root.length > 0 ? { root } : {})
  };
}

/** The env a subagent process gets: the keys of the profile and the payload, without the two placement keys, then the placement of the run when its metadata states one. */
function withSubagentPlacementEnv(env: Record<string, string> | undefined, metadata: JsonObject | undefined): Record<string, string> | undefined {
  const kept = Object.fromEntries(Object.entries(env ?? {}).filter(([key]) => {
    const name = key.toUpperCase();
    return name !== SUBAGENT_DEPTH_ENV && name !== SUBAGENT_ROOT_ENV;
  }));
  const depth = metadata === undefined ? undefined : ownField(metadata, "subagentDepth");
  const root = metadata === undefined ? undefined : ownField(metadata, "subagentRoot");
  const placed = {
    ...(typeof depth === "number" && Number.isInteger(depth) && depth >= 0 ? { [SUBAGENT_DEPTH_ENV]: String(depth) } : {}),
    ...(typeof root === "string" && root.length > 0 ? { [SUBAGENT_ROOT_ENV]: root } : {})
  };
  const merged = { ...kept, ...placed };
  return env === undefined && Object.keys(merged).length === 0 ? undefined : merged;
}

/** Where a tool spawn sits: the parent's depth and root from the context metadata `subagentDepth` and `subagentRoot`, else the placement of this process, else depth 0 under the run itself. */
function subagentToolPlacement(context: ToolExecutionContext, ambient: { readonly depth: number; readonly root?: string }): { readonly root: string; readonly depth: number } {
  const metadata = context.metadata;
  const depth = metadata === undefined ? undefined : ownField(metadata, "subagentDepth");
  const root = metadata === undefined ? undefined : ownField(metadata, "subagentRoot");
  return {
    root: typeof root === "string" && root.length > 0 ? root : ambient.root ?? context.runId,
    depth: Math.max(typeof depth === "number" && Number.isInteger(depth) && depth >= 0 ? depth : 0, ambient.depth)
  };
}

/** The failed session a spawn past a cap returns, in the shape the supervisor stores for the same refusal. */
function refusedToolSession(
  task: string,
  profile: SubagentProfile,
  parent: SubagentRunParent,
  code: string,
  message: string,
  timeoutMs: number,
  metadata: JsonObject | undefined
): SubagentSessionRecord {
  const stamp = nowIso();
  const id = createId("subagent_session");
  return {
    id,
    task,
    profileId: profile.id,
    profileName: profile.name,
    runtime: profile.runtime,
    status: "failed",
    createdAt: stamp,
    updatedAt: stamp,
    endedAt: stamp,
    error: code,
    message,
    parent,
    budget: { maxDurationMs: timeoutMs },
    metadata: { ...(metadata ?? {}), subagentSessionId: id, refusal: code }
  };
}

export function createSubagentResultTool(): ToolDefinition {
  return defineTool({
    name: "subagent_result",
    description: "Normalizes a subagent run result for compact parent-agent context and downstream workflow evidence.",
    inputSchema: {
      type: "object",
      properties: {
        run: { type: "object", additionalProperties: true }
      },
      required: ["run"],
      additionalProperties: false
    },
    annotations: {
      title: "Summarize subagent result",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
      provenance: {
        kind: "local",
        source: "@omega/core/subagents"
      }
    },
    execute(payload) {
      const run = isJsonObject(payload.run) ? payload.run : {};
      return compactSubagentResult(run);
    }
  });
}

export function createSubagentTools(options: SubagentSpawnToolOptions = {}): ToolDefinition[] {
  return [createSubagentSpawnTool(options), createSubagentResultTool()];
}

export function createSubagentSessionTools(options: SubagentSessionToolOptions = {}): ToolDefinition[] {
  const profiles = new Map((options.profiles ?? []).map((profile) => [profile.id, profile]));
  const supervisor = options.supervisor ?? new SubagentSupervisor();
  const inlineCommands = options.allowInlineCommands ?? profiles.size === 0;
  const approval = options.approval ?? {
    mode: "on-risk" as const,
    reason: "Supervised subagent sessions can run long-lived external work and should stay operator-gated."
  };

  const startTool = defineTool({
    name: "subagent_session_start",
    description:
      "Starts a supervised subagent session and returns a durable session record that can be polled, resumed, or cancelled." +
      subagentProfilesDescription(profiles),
    inputSchema: {
      type: "object",
      properties: {
        profileId: subagentProfileIdSchema(profiles),
        task: { type: "string" },
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        runtime: {
          type: "string",
          enum: ["code-agent", "review-agent", "local-gateway", "local-operator", "omega", "shell", "custom"]
        },
        cwd: { type: "string" },
        timeoutMs: { type: "number", minimum: 1 },
        budget: {
          type: "object",
          properties: {
            maxDurationMs: { type: "number", minimum: 1 }
          },
          additionalProperties: true
        },
        stdin: { type: "string" },
        env: { type: "object", additionalProperties: { type: "string" } },
        metadata: { type: "object", additionalProperties: true }
      },
      required: ["task"],
      additionalProperties: false
    },
    annotations: {
      title: "Start subagent session",
      readOnly: false,
      destructive: true,
      idempotent: false,
      openWorld: true,
      risk: "high",
      dataClasses: ["workspace", "terminal", "agent-transcript"],
      approval,
      provenance: {
        kind: "local",
        source: "@omega/core/subagents"
      }
    },
    async execute(payload, context) {
      const task = requiredString(payload.task, "task");
      const profile = resolveToolProfile(payload, profiles, inlineCommands);
      const timeoutMs = optionalNumber(payload.timeoutMs, "timeoutMs");
      const budget = resolveSubagentToolBudget(payload, context, profile, timeoutMs);
      const session = await supervisor.start({
        task,
        profile,
        sandbox: context.sandbox,
        parent: subagentToolParent(context),
        ...(options.trace !== undefined ? { trace: options.trace } : {}),
        ...(typeof payload.stdin === "string" ? { stdin: payload.stdin } : {}),
        ...(budget.timeoutMs !== undefined ? { timeoutMs: budget.timeoutMs } : {}),
        ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
        ...(isStringRecord(payload.env) ? { env: payload.env } : {}),
        ...(budget.metadata !== undefined ? { metadata: budget.metadata } : {}),
        // Set here, never read from the payload: the model writes the payload, so it cannot turn value-free tracing off.
        traceValueFree: true
      });
      return subagentSessionRecordToJson(session);
    }
  });

  const statusTool = defineTool({
    name: "subagent_session_status",
    description: "Reads a supervised subagent session record, including final transcript evidence when available.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" }
      },
      required: ["sessionId"],
      additionalProperties: false
    },
    annotations: {
      title: "Read subagent session",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
      provenance: {
        kind: "local",
        source: "@omega/core/subagents"
      }
    },
    async execute(payload) {
      const sessionId = requiredString(payload.sessionId, "sessionId");
      const session = await supervisor.get(sessionId);
      if (!session) {
        throw new Error(`Unknown subagent session: ${sessionId}`);
      }
      return subagentSessionRecordToJson(session);
    }
  });

  const replayTool = defineTool({
    name: "subagent_session_replay",
    description: "Builds a bounded replay artifact for a supervised subagent session with timeline, budget, transcript preview, and findings.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        previewChars: { type: "number", minimum: 1 }
      },
      required: ["sessionId"],
      additionalProperties: false
    },
    annotations: {
      title: "Replay subagent session",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
      provenance: {
        kind: "local",
        source: "@omega/core/subagents"
      }
    },
    async execute(payload) {
      const sessionId = requiredString(payload.sessionId, "sessionId");
      const previewChars = optionalNumber(payload.previewChars, "previewChars");
      const session = await supervisor.get(sessionId);
      if (!session) {
        throw new Error(`Unknown subagent session: ${sessionId}`);
      }
      return subagentSessionReplayToJson(createSubagentSessionReplay(session, previewChars !== undefined ? { previewChars } : {}));
    }
  });

  const cancelTool = defineTool({
    name: "subagent_session_cancel",
    description: "Requests cancellation for a supervised subagent session and aborts the child command when the active sandbox supports it.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        reason: { type: "string" }
      },
      required: ["sessionId"],
      additionalProperties: false
    },
    annotations: {
      title: "Cancel subagent session",
      readOnly: false,
      destructive: true,
      idempotent: true,
      openWorld: false,
      risk: "medium",
      approval,
      provenance: {
        kind: "local",
        source: "@omega/core/subagents"
      }
    },
    async execute(payload) {
      const sessionId = requiredString(payload.sessionId, "sessionId");
      const session = await supervisor.cancel(sessionId, typeof payload.reason === "string" ? payload.reason : undefined);
      return subagentSessionRecordToJson(session);
    }
  });

  return [startTool, statusTool, replayTool, cancelTool];
}

export function subagentRunResultToJson(result: SubagentRunResult): JsonObject {
  return {
    id: result.id,
    profileId: result.profileId,
    profileName: result.profileName,
    runtime: result.runtime,
    status: result.status,
    command: result.command,
    args: [...result.args],
    cwd: result.cwd,
    startedAt: result.startedAt,
    endedAt: result.endedAt,
    durationMs: result.durationMs,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    timeoutMs: result.timeoutMs,
    summary: result.summary,
    evidence: subagentEvidenceToJson(result.evidence),
    ...(result.metadata !== undefined ? { metadata: result.metadata } : {})
  };
}

export function subagentSessionRecordToJson(record: SubagentSessionRecord): JsonObject {
  return {
    id: record.id,
    ...(record.supervisorId !== undefined ? { supervisorId: record.supervisorId } : {}),
    ...(record.supervisorProcessId !== undefined ? { supervisorProcessId: record.supervisorProcessId } : {}),
    task: record.task,
    profileId: record.profileId,
    profileName: record.profileName,
    runtime: record.runtime,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
    ...(record.cancelRequestedAt !== undefined ? { cancelRequestedAt: record.cancelRequestedAt } : {}),
    ...(record.cancelReason !== undefined ? { cancelReason: record.cancelReason } : {}),
    ...(record.parent !== undefined ? { parent: subagentParentToJson(record.parent) } : {}),
    ...(record.memoryScope !== undefined ? { memoryScope: memoryScopeToJson(record.memoryScope) } : {}),
    ...(record.profileDescription !== undefined ? { profileDescription: record.profileDescription } : {}),
    ...(record.profileMetadata !== undefined ? { profileMetadata: record.profileMetadata } : {}),
    budget: { maxDurationMs: record.budget.maxDurationMs },
    ...(record.result !== undefined ? { result: subagentRunResultToJson(record.result) } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    ...(record.message !== undefined ? { message: record.message } : {}),
    ...(record.metadata !== undefined ? { metadata: record.metadata } : {})
  };
}

export function createSubagentSessionReplay(record: SubagentSessionRecord, options: SubagentSessionReplayOptions = {}): SubagentSessionReplay {
  const previewChars = options.previewChars ?? DEFAULT_PREVIEW_CHARS;
  const generatedAt = options.generatedAt ?? nowIso();
  const transcript = subagentSessionReplayTranscript(record, previewChars);
  const budget = subagentSessionReplayBudget(record);
  const findings = subagentSessionReplayFindings(record, transcript, budget, generatedAt);
  return {
    protocol: OMEGA_SUBAGENT_SESSION_REPLAY_PROTOCOL,
    id: `subagent_replay_${record.id}`,
    sessionId: record.id,
    generatedAt,
    status: record.status,
    taskPreview: preview(record.task, previewChars),
    profile: {
      id: record.profileId,
      name: record.profileName,
      runtime: record.runtime
    },
    ...(record.parent !== undefined ? { parent: { ...record.parent } } : {}),
    ...(record.memoryScope !== undefined ? { memoryScope: cloneMemoryScope(record.memoryScope) } : {}),
    budget,
    timeline: subagentSessionReplayTimeline(record, transcript),
    transcript,
    findings,
    summary: subagentSessionReplaySummary(record, findings),
    ...(record.metadata !== undefined ? { metadata: { ...record.metadata } } : {})
  };
}

export function subagentSessionReplayToJson(replay: SubagentSessionReplay): JsonObject {
  return {
    protocol: replay.protocol,
    id: replay.id,
    sessionId: replay.sessionId,
    generatedAt: replay.generatedAt,
    status: replay.status,
    taskPreview: replay.taskPreview,
    profile: {
      id: replay.profile.id,
      name: replay.profile.name,
      runtime: replay.profile.runtime
    },
    ...(replay.parent !== undefined ? { parent: subagentParentToJson(replay.parent) } : {}),
    ...(replay.memoryScope !== undefined ? { memoryScope: memoryScopeToJson(replay.memoryScope) } : {}),
    budget: {
      maxDurationMs: replay.budget.maxDurationMs,
      ...(replay.budget.effectiveTimeoutMs !== undefined ? { effectiveTimeoutMs: replay.budget.effectiveTimeoutMs } : {}),
      ...(replay.budget.durationMs !== undefined ? { durationMs: replay.budget.durationMs } : {}),
      constraints: replay.budget.constraints.map((constraint) => ({ ...constraint })),
      constrained: replay.budget.constrained,
      ...(replay.budget.overrunMs !== undefined ? { overrunMs: replay.budget.overrunMs } : {})
    },
    timeline: replay.timeline.map((event) => ({
      kind: event.kind,
      at: event.at,
      status: event.status,
      summary: event.summary,
      ...(event.metadata !== undefined ? { metadata: event.metadata } : {})
    })),
    transcript: {
      available: replay.transcript.available,
      stdoutPreview: replay.transcript.stdoutPreview,
      stderrPreview: replay.transcript.stderrPreview,
      stdoutBytes: replay.transcript.stdoutBytes,
      stderrBytes: replay.transcript.stderrBytes,
      truncated: replay.transcript.truncated,
      complete: replay.transcript.complete
    },
    findings: replay.findings.map((finding) => ({
      severity: finding.severity,
      code: finding.code,
      summary: finding.summary,
      ...(finding.metadata !== undefined ? { metadata: finding.metadata } : {})
    })),
    summary: replay.summary,
    ...(replay.metadata !== undefined ? { metadata: replay.metadata } : {})
  };
}

export function compareSubagentSessionReplays(
  baseline: SubagentSessionReplay,
  candidate: SubagentSessionReplay,
  options: SubagentSessionReplayComparisonOptions = {}
): SubagentSessionReplayComparison {
  const generatedAt = options.generatedAt ?? nowIso();
  const metrics = subagentSessionReplayComparisonMetrics(baseline, candidate);
  const changes = subagentSessionReplayComparisonChanges(baseline, candidate, metrics, options);
  const critical = changes.filter((change) => change.severity === "critical").length;
  const warnings = changes.filter((change) => change.severity === "warning").length;
  const improvements = changes.filter((change) => change.code.endsWith("_improved") || change.code.endsWith("_reduced") || change.code === "duration_improved").length;
  const score = Math.max(0, Math.round((1 - critical * 0.35 - warnings * 0.12) * 100) / 100);
  const regressed = critical > 0 || warnings > 0;
  return {
    protocol: OMEGA_SUBAGENT_SESSION_REPLAY_COMPARISON_PROTOCOL,
    id: `subagent_replay_comparison_${baseline.sessionId}_${candidate.sessionId}`,
    generatedAt,
    baseline: subagentSessionReplayComparisonRef(baseline),
    candidate: subagentSessionReplayComparisonRef(candidate),
    passed: critical === 0,
    regressed,
    improved: improvements > 0 && !regressed,
    score,
    summary: subagentSessionReplayComparisonSummary(baseline, candidate, critical, warnings, improvements),
    metrics,
    changes,
    ...(options.metadata !== undefined ? { metadata: { ...options.metadata } } : {})
  };
}

export function subagentSessionReplayComparisonToJson(comparison: SubagentSessionReplayComparison): JsonObject {
  return {
    protocol: comparison.protocol,
    id: comparison.id,
    generatedAt: comparison.generatedAt,
    baseline: { ...comparison.baseline },
    candidate: { ...comparison.candidate },
    passed: comparison.passed,
    regressed: comparison.regressed,
    improved: comparison.improved,
    score: comparison.score,
    summary: comparison.summary,
    metrics: {
      baselineCriticalFindings: comparison.metrics.baselineCriticalFindings,
      candidateCriticalFindings: comparison.metrics.candidateCriticalFindings,
      criticalFindingDelta: comparison.metrics.criticalFindingDelta,
      baselineWarningFindings: comparison.metrics.baselineWarningFindings,
      candidateWarningFindings: comparison.metrics.candidateWarningFindings,
      warningFindingDelta: comparison.metrics.warningFindingDelta,
      ...(comparison.metrics.baselineDurationMs !== undefined ? { baselineDurationMs: comparison.metrics.baselineDurationMs } : {}),
      ...(comparison.metrics.candidateDurationMs !== undefined ? { candidateDurationMs: comparison.metrics.candidateDurationMs } : {}),
      ...(comparison.metrics.durationDeltaMs !== undefined ? { durationDeltaMs: comparison.metrics.durationDeltaMs } : {}),
      baselineTranscriptBytes: comparison.metrics.baselineTranscriptBytes,
      candidateTranscriptBytes: comparison.metrics.candidateTranscriptBytes,
      transcriptByteDelta: comparison.metrics.transcriptByteDelta,
      baselineTimelineEvents: comparison.metrics.baselineTimelineEvents,
      candidateTimelineEvents: comparison.metrics.candidateTimelineEvents,
      timelineEventDelta: comparison.metrics.timelineEventDelta
    },
    changes: comparison.changes.map((change) => ({
      kind: change.kind,
      severity: change.severity,
      code: change.code,
      summary: change.summary,
      ...(change.baseline !== undefined ? { baseline: change.baseline } : {}),
      ...(change.candidate !== undefined ? { candidate: change.candidate } : {}),
      ...(change.metadata !== undefined ? { metadata: change.metadata } : {})
    })),
    ...(comparison.metadata !== undefined ? { metadata: comparison.metadata } : {})
  };
}

function subagentSessionReplayComparisonRef(replay: SubagentSessionReplay): SubagentSessionReplayComparisonRef {
  return {
    replayId: replay.id,
    sessionId: replay.sessionId,
    status: replay.status,
    profileId: replay.profile.id,
    runtime: replay.profile.runtime,
    generatedAt: replay.generatedAt
  };
}

function subagentSessionReplayComparisonMetrics(
  baseline: SubagentSessionReplay,
  candidate: SubagentSessionReplay
): SubagentSessionReplayComparisonMetrics {
  const baselineCriticalFindings = findingSeverityCount(baseline, "critical");
  const candidateCriticalFindings = findingSeverityCount(candidate, "critical");
  const baselineWarningFindings = findingSeverityCount(baseline, "warning");
  const candidateWarningFindings = findingSeverityCount(candidate, "warning");
  const baselineTranscriptBytes = transcriptBytes(baseline);
  const candidateTranscriptBytes = transcriptBytes(candidate);
  const durationDeltaMs = baseline.budget.durationMs !== undefined && candidate.budget.durationMs !== undefined
    ? candidate.budget.durationMs - baseline.budget.durationMs
    : undefined;
  return {
    baselineCriticalFindings,
    candidateCriticalFindings,
    criticalFindingDelta: candidateCriticalFindings - baselineCriticalFindings,
    baselineWarningFindings,
    candidateWarningFindings,
    warningFindingDelta: candidateWarningFindings - baselineWarningFindings,
    ...(baseline.budget.durationMs !== undefined ? { baselineDurationMs: baseline.budget.durationMs } : {}),
    ...(candidate.budget.durationMs !== undefined ? { candidateDurationMs: candidate.budget.durationMs } : {}),
    ...(durationDeltaMs !== undefined ? { durationDeltaMs } : {}),
    baselineTranscriptBytes,
    candidateTranscriptBytes,
    transcriptByteDelta: candidateTranscriptBytes - baselineTranscriptBytes,
    baselineTimelineEvents: baseline.timeline.length,
    candidateTimelineEvents: candidate.timeline.length,
    timelineEventDelta: candidate.timeline.length - baseline.timeline.length
  };
}

/** The default duration tolerance: the larger of 250 ms and 10% of the baseline's duration. */
function defaultDurationTolerance(baselineDurationMs: number | undefined): number {
  return Math.max(DEFAULT_DURATION_TOLERANCE_MS, Math.round((baselineDurationMs ?? 0) * DEFAULT_DURATION_TOLERANCE_RATIO));
}

function subagentSessionReplayComparisonChanges(
  baseline: SubagentSessionReplay,
  candidate: SubagentSessionReplay,
  metrics: SubagentSessionReplayComparisonMetrics,
  options: SubagentSessionReplayComparisonOptions
): SubagentSessionReplayComparisonChange[] {
  const changes: SubagentSessionReplayComparisonChange[] = [];
  if (baseline.status !== candidate.status) {
    changes.push({
      kind: "status",
      severity: statusRegressionSeverity(baseline.status, candidate.status),
      code: candidate.status === "succeeded" ? "status_improved" : "status_changed",
      summary: `Subagent status changed from ${baseline.status} to ${candidate.status}.`,
      baseline: baseline.status,
      candidate: candidate.status
    });
  }
  if (baseline.profile.id !== candidate.profile.id || baseline.profile.runtime !== candidate.profile.runtime) {
    changes.push({
      kind: "profile",
      severity: options.requireSameProfile === true ? "critical" : "info",
      code: "profile_changed",
      summary: `Compared sessions used different profiles or runtimes: ${baseline.profile.id}/${baseline.profile.runtime} -> ${candidate.profile.id}/${candidate.profile.runtime}.`,
      baseline: `${baseline.profile.id}/${baseline.profile.runtime}`,
      candidate: `${candidate.profile.id}/${candidate.profile.runtime}`
    });
  }
  if (baseline.parent !== undefined && candidate.parent === undefined) {
    changes.push({
      kind: "lineage",
      severity: "critical",
      code: "parent_lineage_lost",
      summary: "Candidate replay lost parent lineage that was present in the baseline."
    });
  } else if (baseline.parent === undefined && candidate.parent !== undefined) {
    changes.push({
      kind: "lineage",
      severity: "info",
      code: "parent_lineage_improved",
      summary: "Candidate replay added parent lineage that was missing in the baseline."
    });
  } else if (baseline.parent !== undefined && candidate.parent !== undefined && stableJson(baseline.parent) !== stableJson(candidate.parent)) {
    changes.push({
      kind: "lineage",
      severity: "info",
      code: "parent_lineage_changed",
      summary: "Candidate replay points at different parent lineage than the baseline."
    });
  }
  if (stableJson(baseline.memoryScope ?? {}) !== stableJson(candidate.memoryScope ?? {})) {
    changes.push({
      kind: "memory_scope",
      severity: "info",
      code: "memory_scope_changed",
      summary: "Candidate replay used a different memory scope than the baseline."
    });
  }
  if (candidate.budget.maxDurationMs > baseline.budget.maxDurationMs) {
    changes.push({
      kind: "budget",
      severity: "warning",
      code: "budget_widened",
      summary: `Candidate budget widened by ${candidate.budget.maxDurationMs - baseline.budget.maxDurationMs}ms.`,
      baseline: baseline.budget.maxDurationMs,
      candidate: candidate.budget.maxDurationMs
    });
  } else if (candidate.budget.maxDurationMs < baseline.budget.maxDurationMs) {
    changes.push({
      kind: "budget",
      severity: "info",
      code: "budget_tightened",
      summary: `Candidate budget tightened by ${baseline.budget.maxDurationMs - candidate.budget.maxDurationMs}ms.`,
      baseline: baseline.budget.maxDurationMs,
      candidate: candidate.budget.maxDurationMs
    });
  }
  if (baseline.budget.overrunMs === undefined && candidate.budget.overrunMs !== undefined) {
    changes.push({
      kind: "budget",
      severity: candidate.status === "timed_out" ? "critical" : "warning",
      code: "budget_overrun_introduced",
      summary: `Candidate introduced a ${candidate.budget.overrunMs}ms budget overrun.`,
      candidate: candidate.budget.overrunMs
    });
  } else if (baseline.budget.overrunMs !== undefined && candidate.budget.overrunMs === undefined) {
    changes.push({
      kind: "budget",
      severity: "info",
      code: "budget_overrun_removed",
      summary: "Candidate removed the baseline budget overrun.",
      baseline: baseline.budget.overrunMs
    });
  }
  const maxDurationRegressionMs = options.maxDurationRegressionMs ?? defaultDurationTolerance(metrics.baselineDurationMs);
  if (metrics.durationDeltaMs !== undefined) {
    if (metrics.durationDeltaMs > maxDurationRegressionMs) {
      changes.push({
        kind: "budget",
        severity: "warning",
        code: "duration_regressed",
        summary: `Candidate duration increased by ${metrics.durationDeltaMs}ms.`,
        baseline: metrics.baselineDurationMs ?? null,
        candidate: metrics.candidateDurationMs ?? null,
        metadata: { maxDurationRegressionMs }
      });
    } else if (-metrics.durationDeltaMs > maxDurationRegressionMs) {
      changes.push({
        kind: "budget",
        severity: "info",
        code: "duration_improved",
        summary: `Candidate duration decreased by ${Math.abs(metrics.durationDeltaMs)}ms.`,
        baseline: metrics.baselineDurationMs ?? null,
        candidate: metrics.candidateDurationMs ?? null
      });
    }
  }
  if (baseline.transcript.available && !candidate.transcript.available) {
    changes.push({
      kind: "transcript",
      severity: isTerminalSubagentSessionStatus(candidate.status) ? "critical" : "warning",
      code: "transcript_lost",
      summary: "Candidate replay is missing transcript evidence that existed in the baseline."
    });
  }
  if (baseline.transcript.complete && !candidate.transcript.complete) {
    changes.push({
      kind: "transcript",
      severity: "warning",
      code: "transcript_incomplete",
      summary: "Candidate replay transcript is not complete."
    });
  }
  const maxTranscriptByteGrowth = options.maxTranscriptByteGrowth ?? 65_536;
  if (metrics.transcriptByteDelta > maxTranscriptByteGrowth) {
    changes.push({
      kind: "transcript",
      severity: "warning",
      code: "transcript_growth",
      summary: `Candidate transcript grew by ${metrics.transcriptByteDelta} bytes.`,
      baseline: metrics.baselineTranscriptBytes,
      candidate: metrics.candidateTranscriptBytes,
      metadata: { maxTranscriptByteGrowth }
    });
  }
  if (metrics.timelineEventDelta < 0) {
    changes.push({
      kind: "timeline",
      severity: "warning",
      code: "timeline_events_lost",
      summary: `Candidate replay has ${Math.abs(metrics.timelineEventDelta)} fewer timeline events than the baseline.`,
      baseline: metrics.baselineTimelineEvents,
      candidate: metrics.candidateTimelineEvents
    });
  }
  for (const kind of ["created", "started", "transcript_captured", "finished", "failed"] as const) {
    if (baseline.timeline.some((event) => event.kind === kind) && !candidate.timeline.some((event) => event.kind === kind)) {
      changes.push({
        kind: "timeline",
        severity: kind === "transcript_captured" && isTerminalSubagentSessionStatus(candidate.status) ? "critical" : "warning",
        code: `timeline_${kind}_lost`,
        summary: `Candidate replay is missing baseline ${kind.replace(/_/g, " ")} event.`
      });
    }
  }
  if (metrics.criticalFindingDelta > 0) {
    changes.push({
      kind: "findings",
      severity: "critical",
      code: "critical_findings_increased",
      summary: `Candidate added ${metrics.criticalFindingDelta} critical replay finding${metrics.criticalFindingDelta === 1 ? "" : "s"}.`,
      baseline: metrics.baselineCriticalFindings,
      candidate: metrics.candidateCriticalFindings
    });
  } else if (metrics.criticalFindingDelta < 0) {
    changes.push({
      kind: "findings",
      severity: "info",
      code: "critical_findings_reduced",
      summary: `Candidate removed ${Math.abs(metrics.criticalFindingDelta)} critical replay finding${metrics.criticalFindingDelta === -1 ? "" : "s"}.`,
      baseline: metrics.baselineCriticalFindings,
      candidate: metrics.candidateCriticalFindings
    });
  }
  if (metrics.warningFindingDelta > 0) {
    changes.push({
      kind: "findings",
      severity: "warning",
      code: "warning_findings_increased",
      summary: `Candidate added ${metrics.warningFindingDelta} warning replay finding${metrics.warningFindingDelta === 1 ? "" : "s"}.`,
      baseline: metrics.baselineWarningFindings,
      candidate: metrics.candidateWarningFindings
    });
  } else if (metrics.warningFindingDelta < 0) {
    changes.push({
      kind: "findings",
      severity: "info",
      code: "warning_findings_reduced",
      summary: `Candidate removed ${Math.abs(metrics.warningFindingDelta)} warning replay finding${metrics.warningFindingDelta === -1 ? "" : "s"}.`,
      baseline: metrics.baselineWarningFindings,
      candidate: metrics.candidateWarningFindings
    });
  }
  return changes;
}

function subagentSessionReplayComparisonSummary(
  baseline: SubagentSessionReplay,
  candidate: SubagentSessionReplay,
  critical: number,
  warnings: number,
  improvements: number
): string {
  if (critical > 0) {
    return `Candidate ${candidate.sessionId} regressed against ${baseline.sessionId} with ${critical} critical change${critical === 1 ? "" : "s"}.`;
  }
  if (warnings > 0) {
    return `Candidate ${candidate.sessionId} needs review against ${baseline.sessionId} with ${warnings} warning change${warnings === 1 ? "" : "s"}.`;
  }
  if (improvements > 0) {
    return `Candidate ${candidate.sessionId} improves delegated-work replay against ${baseline.sessionId}.`;
  }
  return `Candidate ${candidate.sessionId} matches delegated-work replay posture for ${baseline.sessionId}.`;
}

function statusRegressionSeverity(
  baseline: SubagentSessionStatus,
  candidate: SubagentSessionStatus
): SubagentSessionReplayComparisonSeverity {
  if (baseline === "succeeded" && candidate !== "succeeded") {
    return "critical";
  }
  if (candidate === "succeeded") {
    return "info";
  }
  if (isActiveSubagentSessionStatus(candidate) && isTerminalSubagentSessionStatus(baseline)) {
    return "warning";
  }
  return "warning";
}

function findingSeverityCount(replay: SubagentSessionReplay, severity: SubagentSessionReplayFindingSeverity): number {
  return replay.findings.filter((finding) => finding.severity === severity).length;
}

function transcriptBytes(replay: SubagentSessionReplay): number {
  return replay.transcript.stdoutBytes + replay.transcript.stderrBytes;
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, sortJsonValue(item)]));
  }
  return value;
}

function subagentSessionReplayTranscript(record: SubagentSessionRecord, previewChars: number): SubagentSessionReplayTranscript {
  if (record.result === undefined) {
    return {
      available: false,
      stdoutPreview: "",
      stderrPreview: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      truncated: false,
      complete: isTerminalSubagentSessionStatus(record.status)
    };
  }
  const stdoutPreview = preview(record.result.stdout, previewChars);
  const stderrPreview = preview(record.result.stderr, previewChars);
  return {
    available: true,
    stdoutPreview,
    stderrPreview,
    stdoutBytes: record.result.evidence.stdoutBytes,
    stderrBytes: record.result.evidence.stderrBytes,
    truncated: stdoutPreview !== record.result.stdout || stderrPreview !== record.result.stderr,
    complete: isTerminalSubagentSessionStatus(record.status)
  };
}

function subagentSessionReplayBudget(record: SubagentSessionRecord): SubagentSessionReplayBudget {
  const durationMs = record.result?.durationMs;
  const overrunMs = durationMs !== undefined && durationMs > record.budget.maxDurationMs
    ? durationMs - record.budget.maxDurationMs
    : undefined;
  const constraints = subagentBudgetConstraints(record);
  return {
    maxDurationMs: record.budget.maxDurationMs,
    ...(record.result?.timeoutMs !== undefined ? { effectiveTimeoutMs: record.result.timeoutMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    constraints,
    constrained: constraints.length > 1 || constraints.some((constraint) => constraint.maxDurationMs !== record.budget.maxDurationMs),
    ...(overrunMs !== undefined ? { overrunMs } : {})
  };
}

function subagentSessionReplayTimeline(
  record: SubagentSessionRecord,
  transcript: SubagentSessionReplayTranscript
): SubagentSessionReplayEvent[] {
  // A spawn refused at a cap was not queued and did not start: its timeline is the one refusal event, with the message.
  const refused = isRefusedBeforeStart(record);
  const events: SubagentSessionReplayEvent[] = refused ? [] : [{
    kind: "created",
    at: record.createdAt,
    status: "queued",
    summary: `Queued ${record.profileId} for delegated task.`
  }];
  if (record.startedAt !== undefined) {
    events.push({
      kind: "started",
      at: record.startedAt,
      status: "running",
      summary: `Started ${record.runtime} profile ${record.profileId}.`,
      metadata: {
        profileName: record.profileName,
        maxDurationMs: record.budget.maxDurationMs
      }
    });
  }
  if (record.cancelRequestedAt !== undefined) {
    events.push({
      kind: "cancel_requested",
      at: record.cancelRequestedAt,
      status: "cancel_requested",
      summary: record.cancelReason ?? "Cancellation requested.",
      ...(record.cancelReason !== undefined ? { metadata: { reason: record.cancelReason } } : {})
    });
  }
  if (transcript.available && record.result !== undefined) {
    events.push({
      kind: "transcript_captured",
      at: record.endedAt ?? record.updatedAt,
      status: record.status,
      summary: `Captured ${transcript.stdoutBytes} stdout bytes and ${transcript.stderrBytes} stderr bytes.`,
      metadata: {
        truncated: transcript.truncated,
        exitCode: record.result.exitCode
      }
    });
  }
  if (record.endedAt !== undefined) {
    events.push({
      kind: isTerminalSubagentSessionStatus(record.status) && record.status !== "succeeded" ? "failed" : "finished",
      at: record.endedAt,
      status: record.status,
      summary: refused ? refusalSummary(record) : record.result?.summary ?? record.error ?? `Session ended as ${record.status}.`
    });
  } else if (record.error !== undefined) {
    events.push({
      kind: "failed",
      at: record.updatedAt,
      status: record.status,
      summary: record.error
    });
  }
  return events.sort((left, right) => left.at.localeCompare(right.at));
}

function subagentSessionReplayFindings(
  record: SubagentSessionRecord,
  transcript: SubagentSessionReplayTranscript,
  budget: SubagentSessionReplayBudget,
  generatedAt: string
): SubagentSessionReplayFinding[] {
  const findings: SubagentSessionReplayFinding[] = [];
  if (record.parent === undefined) {
    findings.push({
      severity: "warning",
      code: "missing_parent_lineage",
      summary: "Subagent session has no parent run, trace, agent, workflow, or session lineage."
    });
  }
  // A spawn refused at a cap starts no command, so it has no run result to miss: it gets one plain finding naming the refusal.
  const refusal = ownField(ownField(record, "metadata") ?? {}, "refusal");
  if (typeof refusal === "string" && record.result === undefined) {
    findings.push({
      severity: "info",
      code: "refused_before_start",
      summary: `Refused before start: ${refusalSummary(record)}`
    });
  } else if (isTerminalSubagentSessionStatus(record.status) && record.result === undefined) {
    findings.push({
      severity: "critical",
      code: "missing_terminal_result",
      summary: "Terminal subagent session is missing final run result evidence."
    });
  }
  if (record.status === "failed") {
    findings.push({
      severity: "critical",
      code: "subagent_failed",
      summary: record.error ?? record.result?.summary ?? "Subagent session failed."
    });
  }
  if (record.status === "timed_out") {
    findings.push({
      severity: "warning",
      code: "budget_exhausted",
      summary: `Subagent session exhausted its ${record.budget.maxDurationMs}ms budget.`
    });
  }
  if (record.status === "cancel_requested" || record.status === "cancelled") {
    findings.push({
      severity: "info",
      code: "operator_intervention",
      summary: record.cancelReason ?? "Subagent session was cancelled by operator or supervisor."
    });
  }
  if (budget.overrunMs !== undefined) {
    findings.push({
      severity: "warning",
      code: "budget_overrun",
      summary: `Subagent duration exceeded the recorded budget by ${budget.overrunMs}ms.`,
      metadata: { overrunMs: budget.overrunMs }
    });
  }
  if (transcript.truncated) {
    findings.push({
      severity: "info",
      code: "transcript_truncated",
      summary: "Replay transcript was bounded to a preview; inspect the session record for full stdout/stderr if authorized.",
      metadata: {
        stdoutBytes: transcript.stdoutBytes,
        stderrBytes: transcript.stderrBytes
      }
    });
  }
  const generatedAtMs = Date.parse(generatedAt);
  const updatedAtMs = Date.parse(record.updatedAt);
  if (!isTerminalSubagentSessionStatus(record.status) && Number.isFinite(generatedAtMs) && Number.isFinite(updatedAtMs)) {
    const ageMs = generatedAtMs - updatedAtMs;
    if (ageMs > record.budget.maxDurationMs) {
      findings.push({
        severity: "warning",
        code: "stale_non_terminal_session",
        summary: `Subagent session has been ${record.status} for ${ageMs}ms, beyond its recorded budget.`,
        metadata: { ageMs }
      });
    }
  }
  return findings;
}

function subagentSessionReplaySummary(
  record: SubagentSessionRecord,
  findings: readonly SubagentSessionReplayFinding[]
): string {
  const critical = findings.filter((finding) => finding.severity === "critical").length;
  const warnings = findings.filter((finding) => finding.severity === "warning").length;
  const posture = critical > 0 ? `${critical} critical finding${critical === 1 ? "" : "s"}` :
    warnings > 0 ? `${warnings} warning${warnings === 1 ? "" : "s"}` :
    "no blocking findings";
  if (record.result !== undefined) {
    return `${record.result.summary} Replay has ${posture}.`;
  }
  if (isRefusedBeforeStart(record)) {
    return `${refusalSummary(record)} Replay has ${posture}.`;
  }
  return `Subagent session ${record.id} is ${record.status}; replay has ${posture}.`;
}

/** A session refused at a cap: it carries `metadata.refusal`, did not start and has no run result. */
function isRefusedBeforeStart(record: SubagentSessionRecord): boolean {
  return typeof ownField(ownField(record, "metadata") ?? {}, "refusal") === "string" && record.startedAt === undefined && record.result === undefined;
}

/** The refusal code and its message, for example `subagent_depth_limit: Subagent not started: …`. */
function refusalSummary(record: SubagentSessionRecord): string {
  const code = record.error ?? String(ownField(ownField(record, "metadata") ?? {}, "refusal"));
  return record.message !== undefined ? `${code}: ${record.message}` : code;
}

function subagentBudgetConstraints(record: SubagentSessionRecord): SubagentSessionReplayBudgetConstraint[] {
  const source = isJsonObject(record.result?.metadata?.subagentBudget)
    ? record.result?.metadata?.subagentBudget
    : isJsonObject(record.metadata?.subagentBudget)
      ? record.metadata?.subagentBudget
      : undefined;
  const rawConstraints = Array.isArray(source?.constraints) ? source.constraints : [];
  const constraints = rawConstraints.flatMap((item): SubagentSessionReplayBudgetConstraint[] => {
    if (!isJsonObject(item)) {
      return [];
    }
    const sourceName = typeof item.source === "string" && item.source.trim() ? item.source.trim() : undefined;
    const maxDurationMs = typeof item.maxDurationMs === "number" && Number.isFinite(item.maxDurationMs) && item.maxDurationMs > 0
      ? item.maxDurationMs
      : undefined;
    return sourceName !== undefined && maxDurationMs !== undefined ? [{ source: sourceName, maxDurationMs }] : [];
  });
  if (constraints.length > 0) {
    return constraints;
  }
  return [{ source: "session.budget.maxDurationMs", maxDurationMs: record.budget.maxDurationMs }];
}

function subagentSessionRecordFromJson(value: unknown): SubagentSessionRecord | undefined {
  const object = unknownObject(value);
  if (!object) {
    return undefined;
  }
  const id = stringValue(object.id);
  const supervisorId = stringValue(object.supervisorId);
  const supervisorProcessId = numberValue(object.supervisorProcessId);
  const task = stringValue(object.task);
  const profileId = stringValue(object.profileId);
  const profileName = stringValue(object.profileName);
  const runtime = runtimeValue(object.runtime);
  const status = sessionStatusValue(object.status);
  const createdAt = stringValue(object.createdAt);
  const updatedAt = stringValue(object.updatedAt);
  const budgetObject = unknownObject(object.budget);
  const maxDurationMs = numberValue(budgetObject?.maxDurationMs);
  if (!id || !task || !profileId || !profileName || !runtime || !status || !createdAt || !updatedAt || maxDurationMs === undefined) {
    return undefined;
  }
  return {
    id,
    ...(supervisorId !== undefined ? { supervisorId } : {}),
    ...(supervisorProcessId !== undefined ? { supervisorProcessId } : {}),
    task,
    profileId,
    profileName,
    runtime,
    status,
    createdAt,
    updatedAt,
    ...(stringValue(object.startedAt) !== undefined ? { startedAt: stringValue(object.startedAt)! } : {}),
    ...(stringValue(object.endedAt) !== undefined ? { endedAt: stringValue(object.endedAt)! } : {}),
    ...(stringValue(object.cancelRequestedAt) !== undefined ? { cancelRequestedAt: stringValue(object.cancelRequestedAt)! } : {}),
    ...(stringValue(object.cancelReason) !== undefined ? { cancelReason: stringValue(object.cancelReason)! } : {}),
    ...(subagentParentFromJson(object.parent) !== undefined ? { parent: subagentParentFromJson(object.parent)! } : {}),
    ...(subagentMemoryScopeFromJson(object.memoryScope) !== undefined ? { memoryScope: subagentMemoryScopeFromJson(object.memoryScope)! } : {}),
    ...(stringValue(object.profileDescription) !== undefined ? { profileDescription: stringValue(object.profileDescription)! } : {}),
    ...(jsonObjectValue(object.profileMetadata) !== undefined ? { profileMetadata: jsonObjectValue(object.profileMetadata)! } : {}),
    budget: { maxDurationMs },
    ...(subagentRunResultFromJson(object.result) !== undefined ? { result: subagentRunResultFromJson(object.result)! } : {}),
    ...(stringValue(object.error) !== undefined ? { error: stringValue(object.error)! } : {}),
    ...(stringValue(object.message) !== undefined ? { message: stringValue(object.message)! } : {}),
    ...(jsonObjectValue(object.metadata) !== undefined ? { metadata: jsonObjectValue(object.metadata)! } : {})
  };
}

export function inferRuntime(command: string): SubagentRuntimeKind {
  const normalized = command.toLowerCase().split(/[\\/]/).at(-1) ?? command.toLowerCase();
  if (normalized === "code-agent" || normalized === "agent-cli") {
    return "code-agent";
  }
  if (normalized === "review-agent" || normalized === "review-cli") {
    return "review-agent";
  }
  if (normalized === "local-gateway" || normalized === "gateway-cli") {
    return "local-gateway";
  }
  if (normalized === "local-operator" || normalized === "operator-cli") {
    return "local-operator";
  }
  if (normalized === "omega") {
    return "omega";
  }
  return "shell";
}

/** The profiles a tool offers, as a sentence the model reads in the tool's description ("" when none). */
function subagentProfilesDescription(profiles: ReadonlyMap<string, SubagentProfile>): string {
  if (profiles.size === 0) {
    return "";
  }
  const entries = [...profiles.values()].map((profile) =>
    profile.description !== undefined && profile.description.trim().length > 0
      ? `${profile.id}: ${profile.description.trim()}`
      : `${profile.id} (${profile.name})`
  );
  return ` Pass profileId to run one of these profiles: ${entries.join("; ")}.`;
}

/**
 * The profileId property. The ids are listed in its description, not as an `enum`, so an unknown id still
 * reaches the tool and fails with "Unknown subagent profile: <id>" whether or not the registry validates input.
 */
function subagentProfileIdSchema(profiles: ReadonlyMap<string, SubagentProfile>): JsonObject {
  return profiles.size === 0
    ? { type: "string" }
    : { type: "string", description: `The profile to run: ${[...profiles.keys()].join(", ")}.` };
}

/** Aborts `controller` when `signal` aborts (at once when it already has); returns the unlink. */
function linkAbortSignal(signal: AbortSignal | undefined, controller: AbortController): () => void {
  if (signal === undefined) {
    return () => undefined;
  }
  if (signal.aborted) {
    controller.abort(signal.reason);
    return () => undefined;
  }
  const onAbort = (): void => controller.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

function resolveToolProfile(
  payload: JsonObject,
  profiles: ReadonlyMap<string, SubagentProfile>,
  inlineCommands: boolean | readonly string[]
): SubagentProfile {
  const profileId = typeof payload.profileId === "string" ? payload.profileId : undefined;
  if (profileId) {
    const profile = profiles.get(profileId);
    if (!profile) {
      throw new Error(`Unknown subagent profile: ${profileId}`);
    }
    if (typeof payload.command === "string" || Array.isArray(payload.args)) {
      throw new Error(`Subagent profile ${profileId} does not allow command or args overrides.`);
    }
    return {
      ...profile,
      ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {})
    };
  }

  if (inlineCommands === false) {
    const choices = profiles.size > 0 ? `; pass profileId (one of: ${[...profiles.keys()].join(", ")})` : "";
    throw new Error(`Subagent inline commands are not allowed by this tool${choices}.`);
  }
  const command = requiredString(payload.command, "command");
  if (inlineCommands !== true && !inlineCommands.includes(command)) {
    throw new Error(`Subagent command ${command} is not in this tool's allowed commands: ${inlineCommands.join(", ")}.`);
  }
  return createShellSubagentProfile({
    id: `inline_${inferRuntime(command)}`,
    name: `${inferRuntime(command)} inline subagent`,
    runtime: typeof payload.runtime === "string" ? parseRuntime(payload.runtime) : inferRuntime(command),
    command,
    ...(Array.isArray(payload.args) ? { args: payload.args.map(String) } : {}),
    ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
    ...(isStringRecord(payload.env) ? { env: payload.env } : {})
  });
}

interface SubagentToolBudgetResolution {
  readonly timeoutMs?: number;
  readonly metadata?: JsonObject;
}

/** The keys that say which session, parent session or child run a spawn is: the supervisor and the runner set them, a tool call's own metadata does not. */
const SUBAGENT_IDENTITY_KEYS: ReadonlySet<string> = new Set(["subagentSessionId", "subagentSupervisorId", "childRunId", "parentSubagentSessionId"]);

/** A tool call's metadata without the identity keys, so a model cannot name another session or a child run it did not start. */
function withoutSubagentIdentity(metadata: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => !SUBAGENT_IDENTITY_KEYS.has(key))) as JsonObject;
}

function resolveSubagentToolBudget(
  payload: JsonObject,
  context: ToolExecutionContext,
  profile: SubagentProfile,
  requestedTimeoutMs: number | undefined
): SubagentToolBudgetResolution {
  const candidates = [
    budgetConstraint(requestedTimeoutMs, "payload.timeoutMs"),
    budgetConstraint(profile.timeoutMs, "profile.timeoutMs"),
    budgetFromObject(payload.budget, "payload.budget.maxDurationMs"),
    budgetFromObject(context.metadata?.subagentBudget, "context.subagentBudget.maxDurationMs"),
    budgetFromObject(context.metadata?.workflowBudget, "context.workflowBudget.maxDurationMs")
  ].filter((candidate): candidate is { readonly source: string; readonly maxDurationMs: number } => candidate !== undefined);
  const payloadMetadata = isJsonObject(payload.metadata) ? withoutSubagentIdentity(payload.metadata) : undefined;
  if (candidates.length === 0) {
    return payloadMetadata !== undefined ? { metadata: payloadMetadata } : {};
  }
  const timeoutMs = Math.min(...candidates.map((candidate) => candidate.maxDurationMs));
  return {
    timeoutMs,
    metadata: {
      ...(payloadMetadata ?? {}),
      subagentBudget: {
        maxDurationMs: timeoutMs,
        constraints: candidates.map((candidate) => ({
          source: candidate.source,
          maxDurationMs: candidate.maxDurationMs
        }))
      }
    }
  };
}

function budgetFromObject(value: JsonValue | undefined, source: string): { readonly source: string; readonly maxDurationMs: number } | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  return budgetConstraint(value.maxDurationMs, source);
}

function budgetConstraint(value: JsonValue | undefined, source: string): { readonly source: string; readonly maxDurationMs: number } | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? { source, maxDurationMs: value } : undefined;
}

function subagentToolParent(context: ToolExecutionContext): SubagentRunParent {
  const workflow = isJsonObject(context.metadata?.workflow) ? context.metadata.workflow : undefined;
  return {
    traceId: context.traceId,
    runId: context.runId,
    agentId: context.agent.id,
    sessionId: context.sessionId,
    ...(typeof workflow?.workflowRunId === "string" && workflow.workflowRunId.trim() ? { workflowRunId: workflow.workflowRunId.trim() } : {}),
    ...(typeof workflow?.workflowNodeId === "string" && workflow.workflowNodeId.trim() ? { workflowNodeId: workflow.workflowNodeId.trim() } : {})
  };
}

function parseRuntime(value: string): SubagentRuntimeKind {
  if (
    value === "code-agent" ||
    value === "review-agent" ||
    value === "local-gateway" ||
    value === "local-operator" ||
    value === "omega" ||
    value === "shell" ||
    value === "custom"
  ) {
    return value;
  }
  throw new Error(`Unsupported subagent runtime: ${value}`);
}

function requiredString(value: JsonValue | undefined, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Subagent ${name} must be a non-empty string.`);
  }
  return value;
}

function optionalNumber(value: JsonValue | undefined, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Subagent ${name} must be a positive number.`);
  }
  return value;
}

function mergeEnv(first: Record<string, string> | undefined, second: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!first && !second) {
    return undefined;
  }
  return { ...(first ?? {}), ...(second ?? {}) };
}

function buildResult(input: {
  readonly id: string;
  readonly input: SubagentRunInput;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly status: SubagentRunStatus;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs?: number;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly timeoutMs: number;
  readonly previewChars: number;
}): SubagentRunResult {
  const durationMs = input.durationMs ?? Math.max(0, Date.parse(input.endedAt) - Date.parse(input.startedAt));
  const evidence: SubagentRunEvidence = {
    commandLine: [input.input.profile.command, ...input.args],
    sandboxMode: input.input.sandbox.mode,
    taskPreview: preview(input.input.task, input.previewChars),
    stdoutPreview: preview(input.stdout, input.previewChars),
    stderrPreview: preview(input.stderr, input.previewChars),
    stdoutBytes: Buffer.byteLength(input.stdout, "utf8"),
    stderrBytes: Buffer.byteLength(input.stderr, "utf8")
  };

  return {
    id: input.id,
    profileId: input.input.profile.id,
    profileName: input.input.profile.name,
    runtime: input.input.profile.runtime,
    status: input.status,
    command: input.input.profile.command,
    args: [...input.args],
    cwd: input.cwd,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    durationMs,
    exitCode: input.exitCode,
    stdout: input.stdout,
    stderr: input.stderr,
    timedOut: input.timedOut,
    cancelled: input.cancelled,
    timeoutMs: input.timeoutMs,
    summary: summarizeResult(input.input.profile, input.status, input.exitCode, durationMs, input.timeoutMs),
    evidence,
    ...(input.input.metadata !== undefined ? { metadata: input.input.metadata } : {})
  };
}

function summarizeResult(
  profile: SubagentProfile,
  status: SubagentRunStatus,
  exitCode: number,
  durationMs: number,
  timeoutMs: number
): string {
  if (status === "timed_out") {
    return `Subagent ${profile.id} timed out after ${timeoutMs}ms.`;
  }
  if (status === "cancelled") {
    return `Subagent ${profile.id} was cancelled after ${durationMs}ms.`;
  }
  if (status === "failed") {
    return `Subagent ${profile.id} exited with code ${exitCode} after ${durationMs}ms.`;
  }
  return `Subagent ${profile.id} succeeded after ${durationMs}ms.`;
}

function traceKindForStatus(status: SubagentRunStatus): "subagent.finished" | "subagent.failed" | "subagent.timed_out" | "subagent.cancelled" {
  if (status === "timed_out") {
    return "subagent.timed_out";
  }
  if (status === "cancelled") {
    return "subagent.cancelled";
  }
  if (status === "failed") {
    return "subagent.failed";
  }
  return "subagent.finished";
}

function agentTaskStatusForSubagentStatus(status: SubagentRunStatus) {
  if (status === "timed_out") {
    return "timed_out";
  }
  if (status === "cancelled") {
    return "cancelled";
  }
  return status === "succeeded" ? "succeeded" : "failed";
}

function subagentParentReference(input: SubagentRunInput): AgentReference {
  const agentId = input.parent?.agentId;
  if (agentId !== undefined) {
    return {
      id: `agent:${agentId}`,
      kind: "agent",
      agentId,
      name: agentId
    };
  }
  return {
    id: input.parent?.workflowRunId !== undefined ? `workflow:${input.parent.workflowRunId}` : "system:subagent-parent",
    kind: input.parent?.workflowRunId !== undefined ? "workflow_node" : "system",
    name: input.parent?.workflowNodeId ?? "Subagent parent"
  };
}

function subagentChildReference(profile: SubagentProfile): AgentReference {
  return {
    id: `subagent:${profile.id}`,
    kind: "subagent",
    name: profile.name
  };
}

/**
 * The data of a run's terminal trace event. With `masked` (a value-free run) it names the program by its basename with an
 * `argCount`, drops the command path, arguments, working directory and command line, and masks those values in the output
 * previews, which it cuts to `previewChars` after masking so a cut cannot leave part of a value.
 */
function subagentRunResultTraceData(result: SubagentRunResult, masked?: readonly string[], previewChars = DEFAULT_PREVIEW_CHARS): JsonObject {
  if (masked !== undefined) {
    const program = subagentProgramName(result.command);
    return {
      id: result.id,
      profileId: result.profileId,
      runtime: result.runtime,
      status: result.status,
      program,
      argCount: result.args.length,
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      timeoutMs: result.timeoutMs,
      summary: result.summary,
      evidence: {
        program,
        argCount: result.args.length,
        sandboxMode: result.evidence.sandboxMode,
        taskPreview: result.evidence.taskPreview,
        stdoutPreview: preview(maskSubagentTraceValues(result.stdout, masked), previewChars),
        stderrPreview: preview(maskSubagentTraceValues(result.stderr, masked), previewChars),
        stdoutBytes: result.evidence.stdoutBytes,
        stderrBytes: result.evidence.stderrBytes
      }
    };
  }
  return {
    id: result.id,
    profileId: result.profileId,
    runtime: result.runtime,
    status: result.status,
    command: result.command,
    args: [...result.args],
    cwd: result.cwd,
    durationMs: result.durationMs,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    timeoutMs: result.timeoutMs,
    summary: result.summary,
    evidence: subagentEvidenceToJson(result.evidence)
  };
}

/**
 * The `subagent.refused` event of a spawn past a cap: the refused session's id, code and message, its task (cut to
 * `previewChars`), its profile and its parent run and session. Value-free: no command, arguments, cwd, env or stdin.
 */
function subagentRefusedTraceEvent(session: SubagentSessionRecord, parent: SubagentRunParent | undefined, previewChars: number): TraceEvent {
  const parentRunId = parent === undefined ? undefined : ownField(parent, "runId");
  const parentTraceId = parent === undefined ? undefined : ownField(parent, "traceId");
  const parentSubagentSessionId = parent === undefined ? undefined : ownField(parent, "subagentSessionId");
  return traceEvent(typeof parentTraceId === "string" ? parentTraceId : createId("trace"), typeof parentRunId === "string" ? parentRunId : session.id, "subagent.refused", {
    sessionId: session.id,
    code: session.error ?? "",
    message: session.message ?? "",
    task: preview(session.task, previewChars),
    profileId: session.profileId,
    profileName: session.profileName,
    runtime: session.runtime,
    ...(typeof parentRunId === "string" ? { parentRunId } : {}),
    ...(typeof parentSubagentSessionId === "string" ? { parentSubagentSessionId } : {})
  });
}

function subagentEvidenceToJson(evidence: SubagentRunEvidence): JsonObject {
  return {
    commandLine: [...evidence.commandLine],
    sandboxMode: evidence.sandboxMode,
    taskPreview: evidence.taskPreview,
    stdoutPreview: evidence.stdoutPreview,
    stderrPreview: evidence.stderrPreview,
    stdoutBytes: evidence.stdoutBytes,
    stderrBytes: evidence.stderrBytes
  };
}

function subagentParentToJson(parent: SubagentRunParent): JsonObject {
  return {
    ...(parent.traceId !== undefined ? { traceId: parent.traceId } : {}),
    ...(parent.runId !== undefined ? { runId: parent.runId } : {}),
    ...(parent.agentId !== undefined ? { agentId: parent.agentId } : {}),
    ...(parent.sessionId !== undefined ? { sessionId: parent.sessionId } : {}),
    ...(parent.workflowRunId !== undefined ? { workflowRunId: parent.workflowRunId } : {}),
    ...(parent.workflowNodeId !== undefined ? { workflowNodeId: parent.workflowNodeId } : {})
  };
}

function subagentParentFromJson(value: unknown): SubagentRunParent | undefined {
  const object = unknownObject(value);
  if (!object) {
    return undefined;
  }
  return {
    ...(stringValue(object.traceId) !== undefined ? { traceId: stringValue(object.traceId)! } : {}),
    ...(stringValue(object.runId) !== undefined ? { runId: stringValue(object.runId)! } : {}),
    ...(stringValue(object.agentId) !== undefined ? { agentId: stringValue(object.agentId)! } : {}),
    ...(stringValue(object.sessionId) !== undefined ? { sessionId: stringValue(object.sessionId)! } : {}),
    ...(stringValue(object.workflowRunId) !== undefined ? { workflowRunId: stringValue(object.workflowRunId)! } : {}),
    ...(stringValue(object.workflowNodeId) !== undefined ? { workflowNodeId: stringValue(object.workflowNodeId)! } : {})
  };
}

function subagentMemoryScopeFromJson(value: unknown): SubagentMemoryScope | undefined {
  const object = unknownObject(value);
  if (!object) {
    return undefined;
  }
  return {
    ...(stringValue(object.namespace) !== undefined ? { namespace: stringValue(object.namespace)! } : {}),
    ...(stringArrayValue(object.sharedBlockIds) !== undefined ? { sharedBlockIds: stringArrayValue(object.sharedBlockIds)! } : {}),
    ...(stringArrayValue(object.tags) !== undefined ? { tags: stringArrayValue(object.tags)! } : {})
  };
}

function subagentRunResultFromJson(value: unknown): SubagentRunResult | undefined {
  const object = unknownObject(value);
  if (!object) {
    return undefined;
  }
  const id = stringValue(object.id);
  const profileId = stringValue(object.profileId);
  const profileName = stringValue(object.profileName);
  const runtime = runtimeValue(object.runtime);
  const status = runStatusValue(object.status);
  const command = stringValue(object.command);
  const args = stringArrayValue(object.args);
  const cwd = stringValue(object.cwd);
  const startedAt = stringValue(object.startedAt);
  const endedAt = stringValue(object.endedAt);
  const durationMs = numberValue(object.durationMs);
  const exitCode = numberValue(object.exitCode);
  const stdout = stringValue(object.stdout);
  const stderr = stringValue(object.stderr);
  const timedOut = booleanValue(object.timedOut);
  const cancelled = booleanValue(object.cancelled);
  const timeoutMs = numberValue(object.timeoutMs);
  const summary = stringValue(object.summary);
  const evidence = subagentEvidenceFromJson(object.evidence);
  if (
    !id || !profileId || !profileName || !runtime || !status || !command ||
    !args || !cwd || !startedAt || !endedAt || durationMs === undefined ||
    exitCode === undefined || stdout === undefined || stderr === undefined ||
    timedOut === undefined || cancelled === undefined || !summary || !evidence
  ) {
    return undefined;
  }
  return {
    id,
    profileId,
    profileName,
    runtime,
    status,
    command,
    args,
    cwd,
    startedAt,
    endedAt,
    durationMs,
    exitCode,
    stdout,
    stderr,
    timedOut,
    cancelled,
    timeoutMs: timeoutMs ?? durationMs,
    summary,
    evidence,
    ...(jsonObjectValue(object.metadata) !== undefined ? { metadata: jsonObjectValue(object.metadata)! } : {})
  };
}

function subagentEvidenceFromJson(value: unknown): SubagentRunEvidence | undefined {
  const object = unknownObject(value);
  if (!object) {
    return undefined;
  }
  const commandLine = stringArrayValue(object.commandLine);
  const sandboxMode = stringValue(object.sandboxMode);
  const taskPreview = stringValue(object.taskPreview);
  const stdoutPreview = stringValue(object.stdoutPreview);
  const stderrPreview = stringValue(object.stderrPreview);
  const stdoutBytes = numberValue(object.stdoutBytes);
  const stderrBytes = numberValue(object.stderrBytes);
  if (
    !commandLine || sandboxMode === undefined || taskPreview === undefined ||
    stdoutPreview === undefined || stderrPreview === undefined ||
    stdoutBytes === undefined || stderrBytes === undefined
  ) {
    return undefined;
  }
  return {
    commandLine,
    sandboxMode,
    taskPreview,
    stdoutPreview,
    stderrPreview,
    stdoutBytes,
    stderrBytes
  };
}

function compactSubagentResult(run: JsonObject): JsonObject {
  const evidence = isJsonObject(run.evidence) ? run.evidence : {};
  return {
    id: typeof run.id === "string" ? run.id : "",
    profileId: typeof run.profileId === "string" ? run.profileId : "",
    runtime: typeof run.runtime === "string" ? run.runtime : "",
    status: typeof run.status === "string" ? run.status : "unknown",
    exitCode: typeof run.exitCode === "number" ? run.exitCode : 0,
    timedOut: typeof run.timedOut === "boolean" ? run.timedOut : false,
    cancelled: typeof run.cancelled === "boolean" ? run.cancelled : false,
    summary: typeof run.summary === "string" ? run.summary : "",
    evidence: {
      taskPreview: typeof evidence.taskPreview === "string" ? evidence.taskPreview : "",
      stdoutPreview: typeof evidence.stdoutPreview === "string" ? evidence.stdoutPreview : "",
      stderrPreview: typeof evidence.stderrPreview === "string" ? evidence.stderrPreview : "",
      stdoutBytes: typeof evidence.stdoutBytes === "number" ? evidence.stdoutBytes : 0,
      stderrBytes: typeof evidence.stderrBytes === "number" ? evidence.stderrBytes : 0
    }
  };
}

function memoryScopeToJson(scope: SubagentMemoryScope): JsonObject {
  return {
    ...(scope.namespace !== undefined ? { namespace: scope.namespace } : {}),
    ...(scope.sharedBlockIds !== undefined ? { sharedBlockIds: [...scope.sharedBlockIds] } : {}),
    ...(scope.tags !== undefined ? { tags: [...scope.tags] } : {})
  };
}

function cloneMemoryScope(scope: SubagentMemoryScope): SubagentMemoryScope {
  return {
    ...(scope.namespace !== undefined ? { namespace: scope.namespace } : {}),
    ...(scope.sharedBlockIds !== undefined ? { sharedBlockIds: [...scope.sharedBlockIds] } : {}),
    ...(scope.tags !== undefined ? { tags: [...scope.tags] } : {})
  };
}

function isTerminalSubagentSessionStatus(status: SubagentSessionStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "timed_out" || status === "cancelled";
}

function isActiveSubagentSessionStatus(status: SubagentSessionStatus): boolean {
  return status === "queued" || status === "running" || status === "cancel_requested";
}

function isPastSessionRecoveryDeadline(record: SubagentSessionRecord): boolean {
  const updatedAtMs = Date.parse(record.updatedAt);
  if (!Number.isFinite(updatedAtMs)) {
    return false;
  }
  return Date.now() >= updatedAtMs + record.budget.maxDurationMs + SUBAGENT_SWEEP_GRACE_MS;
}

function runtimeValue(value: unknown): SubagentRuntimeKind | undefined {
  return value === "code-agent" ||
    value === "review-agent" ||
    value === "local-gateway" ||
    value === "local-operator" ||
    value === "omega" ||
    value === "shell" ||
    value === "custom"
    ? value
    : undefined;
}

function runStatusValue(value: unknown): SubagentRunStatus | undefined {
  return value === "succeeded" || value === "failed" || value === "timed_out" || value === "cancelled"
    ? value
    : undefined;
}

function sessionStatusValue(value: unknown): SubagentSessionStatus | undefined {
  return value === "queued" || value === "running" || value === "cancel_requested"
    ? value
    : runStatusValue(value);
}

function cloneSessionRecord(record: SubagentSessionRecord): SubagentSessionRecord {
  return {
    ...record,
    ...(record.parent !== undefined ? { parent: { ...record.parent } } : {}),
    ...(record.memoryScope !== undefined ? {
      memoryScope: {
        ...(record.memoryScope.namespace !== undefined ? { namespace: record.memoryScope.namespace } : {}),
        ...(record.memoryScope.sharedBlockIds !== undefined ? { sharedBlockIds: [...record.memoryScope.sharedBlockIds] } : {}),
        ...(record.memoryScope.tags !== undefined ? { tags: [...record.memoryScope.tags] } : {})
      }
    } : {}),
    budget: { ...record.budget },
    ...(record.result !== undefined ? {
      result: {
        ...record.result,
        args: [...record.result.args],
        evidence: {
          ...record.result.evidence,
          commandLine: [...record.result.evidence.commandLine]
        }
      }
    } : {}),
    ...(record.metadata !== undefined ? { metadata: { ...record.metadata } } : {})
  };
}

/** The program a command names, without its directory: the part after the last `/` or `\\`. */
function subagentProgramName(command: string): string {
  const trimmed = command.trim();
  return trimmed.split(/[\\/]/).filter((part) => part.length > 0).pop() ?? trimmed;
}

/** A value shorter than this is too common to mask in free text without mangling it (`-v`, `.`). */
const MIN_MASKED_TRACE_VALUE_CHARS = 3;
const MASKED_TRACE_VALUE = "[masked]";

/**
 * The values a value-free run's trace text must not carry, longest first: a command given with a directory, that
 * directory, the working directory, each argument, and the working directory resolved the way a sandbox resolves it:
 * against the sandbox's root (the `root` a local sandbox or a sandbox policy holds) and against the process directory.
 */
function subagentTraceMaskedValues(command: string, cwd: string, args: readonly string[], sandbox?: Sandbox): readonly string[] {
  const trimmed = command.trim();
  const directory = /[\\/]/.test(trimmed) ? trimmed.slice(0, Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))) : "";
  const values = [/[\\/]/.test(trimmed) ? trimmed : "", directory, cwd, ...subagentResolvedCwds(cwd, sandbox), ...args];
  return [...new Set(values.filter((value) => value.length >= MIN_MASKED_TRACE_VALUE_CHARS))].sort((a, b) => b.length - a.length);
}

/** A working directory resolved against each root a sandbox may run it from: its own `root`, its policy's `root`, the process directory. */
function subagentResolvedCwds(cwd: string, sandbox: Sandbox | undefined): readonly string[] {
  const policy = sandbox === undefined ? undefined : ownField(sandbox, "policy");
  const roots = [
    sandbox === undefined ? undefined : ownField(sandbox, "root"),
    policy !== null && typeof policy === "object" ? ownField(policy, "root") : undefined,
    process.cwd()
  ].filter((root): root is string => typeof root === "string" && root.length > 0);
  return roots.map((root) => path.resolve(root, cwd));
}

function maskSubagentTraceValues(text: string, masked: readonly string[]): string {
  return masked.reduce((current, value) => current.split(value).join(MASKED_TRACE_VALUE), text);
}

function preview(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}...` : value;
}

function unknownObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as { readonly code?: string }).code === code;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeErrorCode(error, "EPERM");
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayValue(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? [...value]
    : undefined;
}

function jsonObjectValue(value: unknown): JsonObject | undefined {
  const object = unknownObject(value);
  return object ? jsonObjectFromUnknownObject(object) : undefined;
}

function jsonValueFromUnknown(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const parsed = jsonValueFromUnknown(item);
      return parsed === undefined ? [] : [parsed];
    });
  }
  const object = unknownObject(value);
  if (!object) {
    return undefined;
  }
  return jsonObjectFromUnknownObject(object);
}

function jsonObjectFromUnknownObject(object: Record<string, unknown>): JsonObject {
  const entries = Object.entries(object).flatMap(([key, item]) => {
    const parsed = jsonValueFromUnknown(item);
    return parsed === undefined ? [] : [[key, parsed] as const];
  });
  return Object.fromEntries(entries) as JsonObject;
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isStringRecord(value: JsonValue | undefined): value is Record<string, string> {
  return isJsonObject(value) && Object.values(value).every((entry) => typeof entry === "string");
}
