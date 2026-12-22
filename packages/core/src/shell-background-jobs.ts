/**
 * shell-background-jobs.ts — background shell jobs for one run.
 *
 * With `BaselineBashToolOptions.backgroundJobs`, `shell` takes `background: true`: the command line starts as one
 * `sandbox.run` call and the tool returns a job id at once. `shell_output` lists the run's jobs, or reads one job's
 * output from a cursor and can wait for it to end; `shell_kill` stops one. A run owns a table of its jobs
 * ({@link createRunShellJobs}); tools reach it through the {@link RUN_SHELL_JOBS} symbol on their execution context.
 * A normal table is run-scoped, while a persistent table can be supplied by a host chat session so later turns can
 * inspect and stop the same non-interactive job on a shared sandbox.
 *
 * A background start is judged as a blocking call is: the same argv goes through the runtime's approval, the
 * permission guard and the sandbox's own preflight (`inspectCommand` first: its refusal is thrown verbatim, and a line
 * the sandbox holds for approval is refused in the background). The run signal stops every job at once, and the run's
 * end reaps the rest ({@link RunShellJobs.reap}): each job still running and each process group a finished command
 * left behind (a `&` child) is killed and traced as `shell.orphan_reaped`, by process id or container id and the
 * command NAME only, with no argument.
 *
 * Supported sandboxes: `LocalSandbox` (detached process groups; an abort sends SIGTERM to the group and SIGKILL 1.5 s
 * later) and `DockerSandbox` (one `--init` container per job, removed after it). Any other sandbox is refused with
 * `background_unsupported`, unless it carries a runner under {@link SANDBOX_BACKGROUND_RUN}.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";

function shouldPreserveContainerServices(): boolean {
  return process.env.OMEGA_KEEP_CONTAINER_SERVICES === "1"
    && process.platform === "linux"
    && (existsSync("/.dockerenv") || existsSync("/run/.containerenv"));
}
import { withBuiltInToolIdentity } from "./built-in-tool-identity.js";
import { maskedEventErrorText } from "./known-value-error-text.js";
import { redactSecretsInText } from "./secret-redaction.js";
import { screenToolResultSecrets } from "./runtime-tool-result-screen.js";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import { defineTool } from "./tools.js";
import type { JsonObject, JsonValue, Sandbox, SandboxCommandResult, SandboxRunCommand, ToolDefinition, ToolExecutionContext } from "./types.js";

/** The tool-context field that holds the run's {@link RunShellJobs}. Host bookkeeping, not a public context field. */
export const RUN_SHELL_JOBS: unique symbol = Symbol.for("omega.tool.run-shell-jobs");
/** The run-scoped table used to reap orphaned children of blocking shell calls. */
export const RUN_BLOCKING_SHELL_JOBS: unique symbol = Symbol.for("omega.tool.blocking-shell-jobs");

/**
 * A sandbox that is neither a `LocalSandbox` nor a `DockerSandbox` may still run background jobs: it carries, under
 * this symbol, the function that runs one (called as `sandbox.run` is, with the job's signal and chunk observers).
 */
export const SANDBOX_BACKGROUND_RUN: unique symbol = Symbol.for("omega.sandbox.background-run");

/** The run-command field `LocalSandbox` and `DockerSandbox` tell what they started (sandbox.ts reads it under the same key). */
const SANDBOX_SPAWN_OBSERVER: unique symbol = Symbol.for("omega.sandbox.spawn-observer");
/** What a sandbox started for one command: the local process id (also its group id) or the Docker container id. */
interface SandboxSpawn { readonly pid?: number; readonly containerId?: string }

/** Where a background job is: running, ended by its own exit, stopped (`shell_kill`, the run signal or the run's end), past its wall clock, or failed to run. */
export type ShellJobState = "running" | "exited" | "killed" | "timed_out" | "failed";

/** Why a background-job call was refused. */
export type ShellJobErrorCode = "not_found" | "background_unavailable" | "background_unsupported" | "too_many_jobs";

/** A refused background-job call; the message starts with the code. */
export class ShellJobError extends Error {
  readonly code: ShellJobErrorCode;
  /** The refused sandbox's mode, for `background_unsupported`. */
  readonly mode: string | undefined;
  constructor(code: ShellJobErrorCode, message: string, mode?: string) {
    super(`${code}: ${message}`);
    this.name = "ShellJobError";
    this.code = code;
    this.mode = mode;
  }
}

/** One job as `shell_output` lists it. */
export interface ShellJobSummary {
  readonly jobId: string;
  readonly state: ShellJobState;
  /** The command's program name (its first word), without its arguments. */
  readonly command: string;
  /** The redacted command line, for host UIs that need to distinguish retained jobs. */
  readonly commandLine?: string;
  /** The spawned process id when the sandbox exposes one, for host-side row deduplication. */
  readonly pid?: number;
  readonly startedAt: string;
  readonly exitCode?: number;
}

/** What {@link RunShellJobs.reap} did. */
export interface ShellJobReapReport {
  /** Jobs and leftover process groups or containers it stopped. */
  readonly reaped: number;
  /** Jobs still unsettled when the wait ended. */
  readonly incomplete: readonly string[];
}

/** Options of {@link createRunShellJobs}. */
export interface RunShellJobsOptions {
  /** Jobs kept, finished ones included (default 32). Only finished jobs make room; a start beyond it is refused. */
  readonly maxRetained?: number;
  /** Keep jobs after the model run ends; the host must call `reap` when its session ends. */
  readonly persistent?: boolean;
  /** Receives the table's trace events (`shell.orphan_reaped`, `shell.job.reap_incomplete`). */
  readonly onEvent?: (kind: "shell.orphan_reaped" | "shell.job.reap_incomplete", data: JsonObject) => void | Promise<void>;
}

/** One job's output independent from the model tool cursor. */
export interface ShellJobPoll {
  readonly jobId: string;
  readonly state: ShellJobState;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly error?: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly cursor: { readonly stdout: number; readonly stderr: number };
  readonly more?: boolean;
}

/** Background shell jobs owned by one model run or a persistent host session. */
export interface RunShellJobs {
  /** Whether jobs survive the end of the model run and belong to the host session. */
  readonly persistent: boolean;
  /** The jobs, oldest first. */
  list(): ShellJobSummary[];
  /** Poll output without waiting. The cursor is independent from shell_output's model cursor. */
  poll(jobId: string, cursor?: { readonly stdout: number; readonly stderr: number }): ShellJobPoll;
  /** Stop one job and return its final summary. */
  stop(jobId: string): Promise<ShellJobSummary>;
  /**
   * Stops every running job, waits up to `timeoutMs` (default 10000) for them to settle, kills each process group a
   * finished command left behind, and traces each kill as `shell.orphan_reaped` (and `shell.job.reap_incomplete`
   * for jobs still unsettled). The table takes no new job afterwards.
   */
  reap(options?: { readonly timeoutMs?: number }): Promise<ShellJobReapReport>;
}

/** Bytes kept from the start of each stream, and from its end. */
const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = 1024 * 1024;
/** What the sandbox itself keeps of a job's output (`maxOutputBytes`); the table reads the chunk observers. */
export const SHELL_JOB_SANDBOX_CAPTURE_BYTES = 1024 * 1024;
const DEFAULT_MAX_RUNNING = 4;
const DEFAULT_MAX_RETAINED = 32;
const DEFAULT_WALL_CLOCK_MS = 1_800_000;
const MIN_WALL_CLOCK_MS = 1_000;
const MAX_WALL_CLOCK_MS = 14_400_000;
const MAX_WAIT_MS = 600_000;
const START_SETTLE_MS = 250;
const KILL_SETTLE_MS = 5_000;
const DEFAULT_REAP_MS = 10_000;
/** The longest unfinished last line a read holds back for the next one. */
const HELD_LINE_BYTES = 4096;

/** One output stream: the first {@link HEAD_BYTES} and the last {@link TAIL_BYTES}, at absolute byte offsets. */
class JobStream {
  private readonly head: Buffer[] = [];
  private headLength = 0;
  private readonly tail: Buffer[] = [];
  private tailLength = 0;
  total = 0;

  push(text: string): void {
    if (text.length === 0) return;
    const bytes = Buffer.from(text, "utf8");
    this.total += bytes.length;
    if (this.headLength < HEAD_BYTES) {
      const kept = bytes.subarray(0, HEAD_BYTES - this.headLength);
      this.head.push(kept);
      this.headLength += kept.length;
    }
    this.tail.push(bytes);
    this.tailLength += bytes.length;
    while (this.tailLength > TAIL_BYTES) {
      const first = this.tail[0]!, excess = this.tailLength - TAIL_BYTES;
      if (first.length <= excess) { this.tail.shift(); this.tailLength -= first.length; }
      else { this.tail[0] = first.subarray(excess); this.tailLength -= excess; }
    }
  }

  /**
   * Up to `maxBytes` from `from`, the offset after them, and the bytes skipped because neither end kept them. While more
   * output can follow (`open`, or bytes past the cut), a read that holds a newline ends after its last one when the part
   * after it is short: a secret printed on one line reaches the secret screen in one piece.
   */
  read(from: number, maxBytes: number, open = false): { text: string; next: number; dropped: number } {
    let position = Math.min(Math.max(0, Math.floor(from)), this.total), budget = Math.max(0, Math.floor(maxBytes)), dropped = 0;
    const parts: Buffer[] = [];
    if (position < this.headLength && budget > 0) {
      const taken = Buffer.concat(this.head).subarray(position, Math.min(this.headLength, position + budget));
      parts.push(taken);
      position += taken.length;
      budget -= taken.length;
    }
    const tailStart = this.total - this.tailLength;
    if (budget > 0 && position < this.total) {
      if (position < tailStart) { dropped = tailStart - position; position = tailStart; }
      const taken = Buffer.concat(this.tail).subarray(position - tailStart, Math.min(this.tailLength, position - tailStart + budget));
      parts.push(taken);
      position += taken.length;
    }
    let bytes = Buffer.concat(parts);
    // A cut inside a UTF-8 sequence ends the read before that sequence; the next read starts with it.
    if (position < this.total) {
      const cut = incompleteUtf8Suffix(bytes);
      if (cut > 0 && cut < bytes.length) { bytes = bytes.subarray(0, bytes.length - cut); position -= cut; }
    }
    if (open || position < this.total) {
      const lastNewline = bytes.lastIndexOf(0x0a);
      const partial = bytes.length - lastNewline - 1;
      if (lastNewline >= 0 && partial > 0 && partial <= HELD_LINE_BYTES) { bytes = bytes.subarray(0, lastNewline + 1); position -= partial; }
    }
    return { text: bytes.toString("utf8"), next: position, dropped };
  }
}

function incompleteUtf8Suffix(bytes: Buffer): number {
  for (let back = 1; back <= Math.min(4, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return width > back ? back : 0;
  }
  return 0;
}

type JobEnd = "exit" | "kill" | "run" | "reap";

interface ShellJob {
  readonly id: string;
  readonly name: string;
  readonly commandLine: string;
  readonly startedAt: string;
  readonly wallClockMs: number;
  readonly stdout: JobStream;
  readonly stderr: JobStream;
  readonly abort: AbortController;
  readonly readCursor: { stdout: number; stderr: number };
  state: ShellJobState;
  exitCode?: number;
  timedOut?: boolean;
  error?: string;
  endedBy?: JobEnd;
  observerGapBytes?: number;
  spawn?: SandboxSpawn;
  settled: Promise<void>;
  /** A process group the job's command left behind after it ended (local sandboxes only). */
  orphanGroup?: GroupRecord | undefined;
}

/** A process group and the members it had when it was recorded (pid to `/proc` start time), so a reused group id is told apart. */
interface GroupRecord { readonly pgid: number; readonly members: ReadonlyMap<number, string> }

/** A process group a finished command left running: a blocking `shell` call's, or an evicted job's. */
interface OrphanGroup { readonly group: GroupRecord; readonly name: string; readonly jobId?: string }

/** The tables of runs still in progress, for the process-exit hook. */
const liveTables = new Set<ShellJobTable>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    // Every table, persistent ones included: a persistent table lives across a chat's turns, not across
    // processes (a new chat starts an empty table and cannot reattach), so a job left running here would
    // hold its ports and CPU unseen. This is the only cleanup on a crash or a timed-out shutdown.
    for (const table of liveTables) table.terminateAll();
  });
}

class ShellJobTable implements RunShellJobs {
  readonly persistent: boolean;
  private readonly jobs = new Map<string, ShellJob>();
  private readonly orphans: OrphanGroup[] = [];
  private readonly maxRetained: number;
  private closed = false;

  private readonly options: RunShellJobsOptions;

  constructor(options: RunShellJobsOptions) {
    this.options = options;
    this.persistent = options.persistent === true;
    const retained = options.maxRetained;
    this.maxRetained = typeof retained === "number" && Number.isInteger(retained) && retained >= 1 ? retained : DEFAULT_MAX_RETAINED;
    liveTables.add(this);
    installExitHook();
  }

  list(): ShellJobSummary[] {
    return [...this.jobs.values()].map((job) => this.summary(job));
  }

  poll(jobId: string, cursor: { readonly stdout: number; readonly stderr: number } = { stdout: 0, stderr: 0 }): ShellJobPoll {
    const job = this.get(jobId);
    const out = job.stdout.read(cursor.stdout, 8 * 1024, job.state === "running");
    const err = job.stderr.read(cursor.stderr, 8 * 1024, job.state === "running");
    const screenedOutput = screenToolResultSecrets({ stdout: out.text, stderr: err.text }).value as JsonObject;
    const stdout = typeof screenedOutput.stdout === "string" ? screenedOutput.stdout : "";
    const stderr = typeof screenedOutput.stderr === "string" ? screenedOutput.stderr : "";
    return {
      jobId: job.id,
      state: job.state,
      ...(job.state !== "running" && job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      ...(job.timedOut === true ? { timedOut: true } : {}),
      ...(job.error !== undefined ? { error: job.error } : {}),
      stdout,
      stderr,
      cursor: { stdout: out.next, stderr: err.next },
      ...(out.next < job.stdout.total || err.next < job.stderr.total ? { more: true } : {})
    };
  }

  async stop(jobId: string): Promise<ShellJobSummary> {
    const job = this.get(jobId);
    await this.kill(job);
    return this.summary(job);
  }

  get(jobId: unknown): ShellJob {
    const job = typeof jobId === "string" ? this.jobs.get(jobId) : undefined;
    if (job === undefined) throw new ShellJobError("not_found", `no background job ${typeof jobId === "string" ? jobId : "with that id"} in this run.`);
    return job;
  }

  private summary(job: ShellJob): ShellJobSummary {
    return {
      jobId: job.id,
      state: job.state,
      command: job.name,
      commandLine: redactSecretsInText(job.commandLine),
      ...(job.spawn?.pid !== undefined ? { pid: job.spawn.pid } : {}),
      startedAt: job.startedAt,
      ...(job.exitCode !== undefined && job.state !== "running" ? { exitCode: job.exitCode } : {})
    };
  }

  /** Makes room for one more job: refuses when `maxRunning` already run, or when every retained job is still running. */
  admit(maxRunning: number): void {
    if (this.closed) throw new ShellJobError("background_unavailable", "this run has ended; it starts no background job.");
    const running = [...this.jobs.values()].filter((job) => job.state === "running").length;
    if (running >= maxRunning) throw new ShellJobError("too_many_jobs", `${running} background jobs are running (limit ${maxRunning}); wait for one or stop it with shell_kill.`);
    while (this.jobs.size >= this.maxRetained) {
      const finished = [...this.jobs.values()].find((job) => job.state !== "running");
      if (finished === undefined) throw new ShellJobError("too_many_jobs", `${this.jobs.size} background jobs are kept and none has finished.`);
      this.jobs.delete(finished.id);
      // What the evicted job left behind is still the run's to reap.
      if (finished.orphanGroup !== undefined) this.orphans.push({ group: finished.orphanGroup, name: finished.name, jobId: finished.id });
    }
  }

  /** Starts one job. Admission is checked again here, synchronously, so concurrent starts and a start racing the run's end respect the limits. */
  launch(run: (command: SandboxRunCommand) => Promise<SandboxCommandResult>, spec: SandboxRunCommand, name: string, commandLine: string, wallClockMs: number, runSignal: AbortSignal | undefined, maxRunning: number): ShellJob {
    this.admit(maxRunning);
    const abort = new AbortController();
    const job: ShellJob = {
      id: `job_${randomBytes(6).toString("hex")}`, name, commandLine, startedAt: new Date().toISOString(), wallClockMs,
      stdout: new JobStream(), stderr: new JobStream(), abort, readCursor: { stdout: 0, stderr: 0 }, state: "running",
      settled: Promise.resolve()
    };
    const signal = this.persistent || runSignal === undefined ? abort.signal : AbortSignal.any([runSignal, abort.signal]);
    const command = {
      ...spec, signal,
      onStdoutChunk: (chunk: string) => { job.stdout.push(chunk); },
      onStderrChunk: (chunk: string) => { job.stderr.push(chunk); },
      [SANDBOX_SPAWN_OBSERVER]: (spawn: SandboxSpawn) => { job.spawn = { ...job.spawn, ...spawn }; }
    } as SandboxRunCommand;
    let started: Promise<SandboxCommandResult>;
    try { started = Promise.resolve(run(command)); } catch (error) { started = Promise.reject(error); }
    // Settles exactly once, whatever the sandbox does: a late rejection marks the job failed.
    job.settled = started.then(
      (result) => { this.finish(job, result, runSignal); },
      (error: unknown) => { job.state = "failed"; job.error = maskedEventErrorText(error instanceof Error ? error.message : String(error)); job.endedBy ??= "exit"; }
    );
    this.jobs.set(job.id, job);
    return job;
  }

  forget(job: ShellJob): void { this.jobs.delete(job.id); }

  private finish(job: ShellJob, result: SandboxCommandResult, runSignal: AbortSignal | undefined): void {
    // A runner that does not stream still returns what it kept.
    if (job.stdout.total === 0 && typeof result.stdout === "string") job.stdout.push(result.stdout);
    if (job.stderr.total === 0 && typeof result.stderr === "string") job.stderr.push(result.stderr);
    const gap = Math.max(0, (result.stdoutTotalBytes ?? 0) - job.stdout.total) + Math.max(0, (result.stderrTotalBytes ?? 0) - job.stderr.total);
    if (gap > 0) job.observerGapBytes = gap;
    job.exitCode = result.exitCode;
    if (result.cancelled === true || job.endedBy === "kill" || job.endedBy === "reap") {
      job.state = "killed";
      job.endedBy ??= runSignal?.aborted === true ? "run" : "kill";
    } else if (result.timedOut) {
      job.state = "timed_out";
      job.timedOut = true;
      job.endedBy = "exit";
    } else {
      job.state = "exited";
      job.endedBy = "exit";
    }
    const pid = job.spawn?.pid;
    if (pid !== undefined) job.orphanGroup = recordGroup(pid);
    if (this.closed) this.settleAfterClose(job);
  }

  /** A job that settled after the run's end stopped waiting: what it left behind is killed at once. */
  private settleAfterClose(job: ShellJob): void {
    if (shouldPreserveContainerServices()) {
      job.orphanGroup = undefined;
      if (![...this.jobs.values()].some((other) => other.state === "running")) liveTables.delete(this);
      return;
    }
    if (job.orphanGroup !== undefined) {
      const killed = killRecordedGroup(job.orphanGroup, "SIGKILL");
      job.orphanGroup = undefined;
      if (killed.length > 0) void this.emit("shell.orphan_reaped", { jobId: job.id, command: job.name, state: job.state, pid: killed[0]!, pids: killed });
    }
    if (![...this.jobs.values()].some((other) => other.state === "running")) liveTables.delete(this);
  }

  /** A blocking call's observer: records the process group it started, and keeps it when the call ends with the group alive. */
  observeBlocking(name: string): { observer: (spawn: SandboxSpawn) => void; settled: () => void } {
    let pgid: number | undefined;
    return {
      observer: (spawn) => { if (spawn.pid !== undefined) pgid = spawn.pid; },
      settled: () => {
        if (pgid === undefined) return;
        const group = recordGroup(pgid);
        if (group === undefined) return;
        if (this.closed) {
          if (!shouldPreserveContainerServices()) killRecordedGroup(group, "SIGKILL");
        } else this.orphans.push({ group, name });
      }
    };
  }

  /** Stops a job (`shell_kill`) and waits a short while for it to settle. */
  async kill(job: ShellJob): Promise<void> {
    if (job.state !== "running") return;
    job.endedBy ??= "kill";
    job.abort.abort(new Error("Stopped by shell_kill."));
    await settleWithin(job.settled, KILL_SETTLE_MS);
    if (job.orphanGroup !== undefined) { killRecordedGroup(job.orphanGroup, "SIGKILL"); job.orphanGroup = undefined; }
  }

  /** Waits for the job to settle, for `ms` to pass or for `signal` to fire, whichever comes first. */
  async wait(job: ShellJob, ms: number, signal: AbortSignal | undefined): Promise<void> {
    if (job.state !== "running" || ms <= 0 || signal?.aborted === true) return;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => { onAbort = resolve; signal?.addEventListener("abort", onAbort, { once: true }); });
    try { await Promise.race([settleWithin(job.settled, ms), aborted]); }
    finally { if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort); }
  }

  async reap(options: { readonly timeoutMs?: number } = {}): Promise<ShellJobReapReport> {
    this.closed = true;
    if (shouldPreserveContainerServices()) {
      this.orphans.splice(0);
      liveTables.delete(this);
      return { reaped: 0, incomplete: [] };
    }
    const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : DEFAULT_REAP_MS;
    const running = [...this.jobs.values()].filter((job) => job.state === "running");
    for (const job of running) { job.endedBy ??= "reap"; job.abort.abort(new Error("The run ended.")); }
    const settled = await settleWithin(Promise.all(running.map((job) => job.settled)), timeoutMs);
    let reaped = 0;
    for (const job of this.jobs.values()) {
      const leftover = job.orphanGroup !== undefined ? killRecordedGroup(job.orphanGroup, "SIGKILL") : [];
      job.orphanGroup = undefined;
      if (job.endedBy !== "reap" && job.endedBy !== "run" && leftover.length === 0) continue;
      reaped += 1;
      await this.emit("shell.orphan_reaped", {
        jobId: job.id, command: job.name, state: job.state,
        ...(leftover.length > 0 ? { pid: leftover[0]!, pids: leftover } : job.spawn?.pid !== undefined ? { pid: job.spawn.pid } : {}),
        ...(job.spawn?.containerId !== undefined ? { containerId: job.spawn.containerId.slice(0, 12) } : {})
      });
    }
    for (const orphan of this.orphans.splice(0)) {
      const killed = killRecordedGroup(orphan.group, "SIGKILL");
      if (killed.length === 0) continue;
      reaped += 1;
      await this.emit("shell.orphan_reaped", { ...(orphan.jobId !== undefined ? { jobId: orphan.jobId } : {}), command: orphan.name, pid: killed[0]!, pids: killed });
    }
    const incomplete = settled ? [] : running.filter((job) => job.state === "running").map((job) => job.id);
    if (incomplete.length > 0) await this.emit("shell.job.reap_incomplete", { jobs: incomplete, waitedMs: timeoutMs });
    // A job still unsettled keeps the table on the process-exit hook; it leaves when that job settles.
    if (incomplete.length === 0) liveTables.delete(this);
    return { reaped, incomplete };
  }

  /** Process exit: SIGTERM to every running job and every left-behind group, synchronously. */
  terminateAll(): void {
    if (shouldPreserveContainerServices()) return;
    for (const job of this.jobs.values()) {
      if (job.state === "running") {
        job.endedBy ??= "reap";
        job.abort.abort(new Error("The process is exiting."));
        // A running job's leader is alive, so its group id is its own. A Docker job's container goes with the runtime's reap only.
        if (job.spawn?.pid !== undefined && process.platform !== "win32") { try { process.kill(-job.spawn.pid, "SIGTERM"); } catch { /* already gone */ } }
      }
      if (job.orphanGroup !== undefined) killRecordedGroup(job.orphanGroup, "SIGTERM");
    }
    for (const orphan of this.orphans) killRecordedGroup(orphan.group, "SIGTERM");
  }

  private async emit(kind: "shell.orphan_reaped" | "shell.job.reap_incomplete", data: JsonObject): Promise<void> {
    try { await this.options.onEvent?.(kind, data); } catch { /* tracing is best effort; the reap goes on */ }
  }
}

/** A new, empty job table. Hosts can set `persistent` to keep non-interactive jobs across model runs. */
export function createRunShellJobs(options: RunShellJobsOptions = {}): RunShellJobs {
  return new ShellJobTable(options);
}

/**
 * How `sandbox` runs a background job: its {@link SANDBOX_BACKGROUND_RUN} runner, else `run` for a `LocalSandbox` or a
 * `DockerSandbox`. Any other sandbox throws `background_unsupported` with its mode, and nothing runs.
 */
export function backgroundRunnerFor(sandbox: Sandbox): (command: SandboxRunCommand) => Promise<SandboxCommandResult> {
  // The sandbox's own field or its class's method; a value only Object.prototype holds is no runner.
  const hook = typeof sandbox === "object" && sandbox !== null && !Object.hasOwn(Object.prototype, SANDBOX_BACKGROUND_RUN)
    ? (sandbox as { readonly [SANDBOX_BACKGROUND_RUN]?: unknown })[SANDBOX_BACKGROUND_RUN] : undefined;
  if (typeof hook === "function") return (command) => Promise.resolve((hook as (command: SandboxRunCommand) => Promise<SandboxCommandResult>).call(sandbox, command));
  if (sandbox instanceof LocalSandbox || sandbox instanceof DockerSandbox) return (command) => sandbox.run(command);
  const mode = typeof sandbox?.mode === "string" ? sandbox.mode : "unknown";
  throw new ShellJobError("background_unsupported", `the ${mode} sandbox cannot run background jobs; run the command without background.`, mode);
}

function tableOf(context: ToolExecutionContext): ShellJobTable {
  const table = (context as { readonly [RUN_SHELL_JOBS]?: unknown })[RUN_SHELL_JOBS];
  if (!(table instanceof ShellJobTable)) throw new ShellJobError("background_unavailable", "background jobs need a run that keeps a job table (an OmegaRuntime run).");
  return table;
}

/** The program name of a command line (its first word, path stripped), without its arguments; `bash` when the line starts otherwise. */
export function shellCommandName(line: string): string {
  const first = /^\s*([A-Za-z0-9_./+-]+)(?=\s|;|&|\||$)/u.exec(line)?.[1];
  if (first === undefined) return "bash";
  const name = first.split("/").filter(Boolean).at(-1) ?? "";
  return name.length > 0 && name.length <= 64 ? name : "bash";
}

/**
 * The live members of process group `pgid`, each with its start time (Linux `/proc`, field 22 of `stat`). Where `/proc`
 * cannot be read, the group id alone with an unknown start time while the group exists.
 */
function processGroupMembers(pgid: number): Map<number, string> {
  const members = new Map<number, string>();
  if (process.platform === "win32") return members;
  try { process.kill(-pgid, 0); } catch { return members; }
  let entries: string[];
  try { entries = readdirSync("/proc"); } catch { members.set(pgid, "unknown"); return members; }
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] !== "Z" && Number(fields[2]) === pgid) members.set(Number(entry), fields[19] ?? "unknown");
    } catch { /* the process ended while the list was read */ }
  }
  return members;
}

/** Group `pgid` with its members as they are, or undefined when it has none. */
function recordGroup(pgid: number): GroupRecord | undefined {
  const members = processGroupMembers(pgid);
  return members.size > 0 ? { pgid, members } : undefined;
}

/**
 * Signals a recorded group, only while one of the members recorded with it is still in it under the same start time: a
 * group id can be reused once every member is gone, and a reused one is another program's. The pids it found, or none.
 */
function killRecordedGroup(group: GroupRecord, signal: NodeJS.Signals): number[] {
  const current = processGroupMembers(group.pgid);
  const same = [...current].some(([pid, start]) => group.members.get(pid) === start);
  if (!same) return [];
  try { process.kill(-group.pgid, signal); } catch { return []; }
  return [...current.keys()];
}

function settleWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then(() => true, () => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); })
  ]).finally(() => clearTimeout(timer));
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}

/** What the `shell` tool hands a background start. */
interface BackgroundShellStart {
  readonly command: string;
  readonly cwd: string;
  readonly shellCommand: string;
  readonly bashCommandFlag: string;
  readonly stdin?: string;
  readonly wallClockMs?: unknown;
  readonly maxRunning?: number;
}

/** The `shell` tool's background path: judged as the blocking call is, then started as one job. */
export async function startBackgroundShell(context: ToolExecutionContext, start: BackgroundShellStart): Promise<JsonValue> {
  if (start.stdin !== undefined) throw new Error("stdin cannot be combined with background: a background job reads no input.");
  const table = tableOf(context);
  const run = backgroundRunnerFor(context.sandbox);
  let wallClockMs = clampInteger(start.wallClockMs, MIN_WALL_CLOCK_MS, MAX_WALL_CLOCK_MS, DEFAULT_WALL_CLOCK_MS);
  if (context.deadlineAtMs !== undefined) {
    const reserve = context.commandTimeoutReserveMs === undefined ? 120_000 : context.commandTimeoutReserveMs;
    if (!Number.isFinite(context.deadlineAtMs) || !Number.isFinite(reserve) || reserve < 0) throw new RangeError("Invalid command deadline or reserve.");
    const remaining = Math.floor(context.deadlineAtMs - Date.now() - reserve);
    if (remaining <= 0) throw new Error("Command not started: deadline reserve exhausted.");
    wallClockMs = Math.min(wallClockMs, remaining);
  }
  const maxRunning = clampInteger(start.maxRunning, 1, 16, DEFAULT_MAX_RUNNING);
  table.admit(maxRunning);
  // A positive timeout only: 0 would mean no limit and bypass the policy's own cap.
  const spec: SandboxRunCommand = {
    command: start.shellCommand, args: [start.bashCommandFlag, start.command], cwd: start.cwd,
    timeoutMs: Math.max(1, wallClockMs), maxOutputBytes: SHELL_JOB_SANDBOX_CAPTURE_BYTES
  };
  context.signal?.throwIfAborted();
  if (typeof context.sandbox.inspectCommand === "function") {
    const inspection = await context.sandbox.inspectCommand(spec);
    if (inspection.refusal !== undefined) throw new Error(inspection.refusal);
    if (inspection.requiresApproval !== undefined) {
      throw new Error(`Background start refused: the sandbox holds this command for approval (${inspection.requiresApproval}). Run it without background so it can be approved.`);
    }
  }
  const job = table.launch(run, spec, shellCommandName(start.command), start.command, wallClockMs, context.signal, maxRunning);
  // A refusal the sandbox raises while starting surfaces as this call's error.
  await settleWithin(job.settled, START_SETTLE_MS);
  if (job.state === "failed") {
    table.forget(job);
    throw new Error(job.error ?? "Background start failed.");
  }
  return { background: true, jobId: job.id, state: job.state, wallClockMs };
}

/** Wraps a blocking `shell` run so the run's table learns any process group it leaves behind. */
export function observeBlockingShell(context: ToolExecutionContext, command: string): { readonly fields: Partial<SandboxRunCommand>; readonly settled: () => void } {
  const fields = context as { readonly [RUN_BLOCKING_SHELL_JOBS]?: unknown; readonly [RUN_SHELL_JOBS]?: unknown };
  const table = fields[RUN_BLOCKING_SHELL_JOBS] ?? fields[RUN_SHELL_JOBS];
  if (!(table instanceof ShellJobTable)) return { fields: {}, settled: () => undefined };
  const watch = table.observeBlocking(shellCommandName(command));
  return { fields: { [SANDBOX_SPAWN_OBSERVER]: watch.observer } as Partial<SandboxRunCommand>, settled: watch.settled };
}

function screened(value: JsonObject, context: ToolExecutionContext): JsonObject {
  return context.redactToolResultSecrets === true ? screenToolResultSecrets(value).value as JsonObject : value;
}

function cursorOf(input: JsonObject, job: ShellJob): { stdout: number; stderr: number } {
  const raw = Object.hasOwn(input, "cursor") ? input.cursor : undefined;
  if (raw === undefined || raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ...job.readCursor };
  const field = (key: "stdout" | "stderr") => {
    const value = Object.hasOwn(raw, key) ? (raw as JsonObject)[key] : undefined;
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : job.readCursor[key];
  };
  return { stdout: field("stdout"), stderr: field("stderr") };
}

/** Options of {@link createShellJobTools}. */
export interface ShellJobToolOptions {
  /** Most characters of each stream one `shell_output` read returns. */
  readonly maxOutputChars: number;
}

/** `shell_output` and `shell_kill`, for a toolkit whose `shell` takes `background`. */
export function createShellJobTools(options: ShellJobToolOptions): ToolDefinition[] {
  const maxChars = Math.max(1, Math.floor(options.maxOutputChars));
  return [
    defineTool({
      name: "shell_output",
      description:
        "Read a background shell job started with shell background:true. Without jobId, list this run's jobs. With jobId, " +
        "return its state (running, exited, killed, timed_out or failed), exitCode once it ended, and the stdout and stderr " +
        "written since the last read (or since `cursor`), plus the cursor to pass next. waitMs waits for the job to end first.",
      inputSchema: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "The job id shell returned (job_ and 12 hex characters)." },
          cursor: {
            type: "object",
            description: "Byte offsets to read from, as a previous read returned them (default: where the last read stopped).",
            properties: { stdout: { type: "integer", minimum: 0 }, stderr: { type: "integer", minimum: 0 } },
            additionalProperties: false
          },
          waitMs: { type: "integer", minimum: 0, maximum: MAX_WAIT_MS, description: "Wait up to this long for the job to end (0 to 600000, default 0)." }
        },
        additionalProperties: false
      },
      annotations: withBuiltInToolIdentity("shell_output", {
        title: "Shell job output", readOnly: true, risk: "low",
        approval: { mode: "never", reason: "Reading this run's own background job is read-only." }
      }),
      async execute(input, context): Promise<JsonValue> {
        const table = tableOf(context);
        const jobId = Object.hasOwn(input, "jobId") ? input.jobId : undefined;
        if (jobId === undefined) return screened({ jobs: table.list() as unknown as JsonValue }, context);
        const job = table.get(jobId);
        let waitMs = clampInteger(Object.hasOwn(input, "waitMs") ? input.waitMs : undefined, 0, MAX_WAIT_MS, 0);
        if (context.deadlineAtMs !== undefined && Number.isFinite(context.deadlineAtMs)) {
          const reserve = context.commandTimeoutReserveMs === undefined ? 120_000 : context.commandTimeoutReserveMs;
          waitMs = Math.min(waitMs, Math.max(0, Math.floor(context.deadlineAtMs - Date.now() - (Number.isFinite(reserve) && reserve >= 0 ? reserve : 0))));
        }
        await table.wait(job, waitMs, context.signal);
        const from = cursorOf(input, job);
        const open = job.state === "running";
        const out = job.stdout.read(from.stdout, maxChars, open), err = job.stderr.read(from.stderr, maxChars, open);
        job.readCursor.stdout = out.next;
        job.readCursor.stderr = err.next;
        const dropped = out.dropped + err.dropped;
        return screened({
          jobId: job.id, state: job.state,
          ...(job.state !== "running" && job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
          ...(job.timedOut === true ? { timedOut: true } : {}),
          ...(job.error !== undefined ? { error: job.error } : {}),
          stdout: out.text, stderr: err.text,
          cursor: { stdout: out.next, stderr: err.next },
          ...(out.next < job.stdout.total || err.next < job.stderr.total ? { more: true } : {}),
          ...(dropped > 0 ? { droppedBytes: dropped } : {}),
          ...(job.observerGapBytes !== undefined ? { observerGapBytes: job.observerGapBytes } : {})
        }, context);
      }
    }),
    defineTool({
      name: "shell_kill", mutating: true,
      description: "Stop a background shell job of this run (its whole process group, or its container). Returns its final state.",
      inputSchema: {
        type: "object",
        properties: { jobId: { type: "string", description: "The job id shell returned." } },
        required: ["jobId"],
        additionalProperties: false
      },
      annotations: withBuiltInToolIdentity("shell_kill", {
        title: "Stop shell job", destructive: true, risk: "low",
        approval: { mode: "never", reason: "It stops only a background job this run started." }
      }),
      async execute(input, context): Promise<JsonValue> {
        const table = tableOf(context);
        const job = table.get(Object.hasOwn(input, "jobId") ? input.jobId : undefined);
        const wasRunning = job.state === "running";
        await table.kill(job);
        return {
          jobId: job.id, state: job.state,
          ...(job.state !== "running" && job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
          ...(wasRunning ? {} : { alreadyEnded: true })
        };
      }
    })
  ];
}
