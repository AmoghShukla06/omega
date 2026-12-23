/**
 * W2-08 — the schedule daemon: scheduled work fires WITHOUT a terminal.
 *
 * One concern: a deps-injected drain loop that `omega personal` arms. Each tick it
 *   1. writes a heartbeat beacon (the TUI's "⏰ daemon armed" chip reads this file),
 *   2. drains the chat scheduler store (`.omega/scheduled-tasks.json`) — every clock-due task
 *      fires through the injected `runScheduledPrompt`, which the personal service wires to a
 *      REAL durable run (receipted) — UNLESS a live chat surface beacon is fresh (a running
 *      TUI/line chat owns firing; the daemon exists for when no terminal is around),
 *   3. drains the durable-task due-run seam through the injected `drainDurableTaskDueRuns`
 *      (idempotent by scheduleRunKey, so surfaces and daemon can't double-queue an epoch).
 *
 * Every fired task is reported through the injected `notify` port — the delivery seam the
 * notification-routing packet's sinks plug into. The wall clock is injected (`deps.now`), so the
 * hot loop is deterministic under test: no `Date.now()` anywhere in the tick path, no network.
 *
 * Beacon files are liveness signals, not durable stores: they are overwritten every tick with an
 * atomic 0600 tmp+rename write, and an unreadable beacon simply reads as "not alive" (the next
 * tick replaces it) — quarantining a heartbeat would churn for no benefit.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { drainDueScheduledTaskStore, scheduledPromptRefusal, type ScheduledTask, type ScheduledTaskStore } from "./chat/scheduler.js";
import { FileScheduledTaskStore, resolveScheduledTaskStorePath, workspaceOmegaStoresTrusted } from "./chat/scheduler-store.js";
import {
  drainPendingSessionHandoffs,
  fileSessionHandoffStore,
  resolveSessionHandoffStorePath,
  type SessionHandoffFireOutcome,
  type SessionHandoffRecord,
  type SessionHandoffStore,
  type SessionHandoffTarget
} from "./chat/session-handoff.js";
import { createHostedSessionHandoffFire } from "./chat/session-handoff-hosted.js";

/** Default drain cadence. Schedules are minute-grained human things; 15s keeps `in 30s` honest. */
export const SCHEDULE_DAEMON_DEFAULT_TICK_MS = 15_000;

/** A daemon heartbeat is fresh for this many missed ticks before the chip drops. */
export const SCHEDULE_DAEMON_HEARTBEAT_TTL_TICKS = 3;

/** Floor for heartbeat freshness so a fast test cadence can't flap the chip. */
export const SCHEDULE_DAEMON_HEARTBEAT_MIN_TTL_MS = 10_000;

/** A live-surface beacon defers the daemon's chat-store drain for this long after its last write. */
export const SCHEDULE_SURFACE_BEACON_TTL_MS = 45_000;

/** Surfaces re-write their beacon at most this often (it is written from per-turn/2s tick paths). */
export const SCHEDULE_SURFACE_BEACON_WRITE_INTERVAL_MS = 10_000;

export function resolveScheduleDaemonHeartbeatPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "schedule-daemon-heartbeat.json");
}

export function resolveScheduleSurfaceBeaconPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "schedule-surface-beacon.json");
}

/** Workspace convention for durable-task schedules the daemon drains (`durable-task due-run`). */
export function resolveDurableTaskSchedulesPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "durable-task-schedules.json");
}

export interface ScheduleDaemonHeartbeat {
  readonly pid: number;
  /** Epoch ms of the last tick (from the injected clock). */
  readonly at: number;
  readonly tickMs: number;
  readonly ticks: number;
  readonly firedTotal: number;
  /** The `/offload` targets this daemon runs. The default daemon runs hosted handoffs only. */
  readonly handoffTargets?: readonly SessionHandoffTarget[];
}

export interface ScheduleSurfaceBeacon {
  readonly pid: number;
  readonly at: number;
  /** Which surface wrote it: "tui" | "chat-line". */
  readonly surface: string;
}

export function readScheduleDaemonHeartbeat(file: string): ScheduleDaemonHeartbeat | undefined {
  const parsed = readBeaconFile(file);
  if (parsed === undefined) return undefined;
  const { pid, at, tickMs, ticks, firedTotal, handoffTargets } = parsed as Partial<ScheduleDaemonHeartbeat>;
  const targets = Array.isArray(handoffTargets)
    ? handoffTargets.filter((target): target is SessionHandoffTarget => target === "daemon" || target === "hosted")
    : [];
  if (typeof pid !== "number" || typeof at !== "number" || typeof tickMs !== "number") return undefined;
  return {
    pid,
    at,
    tickMs,
    ticks: typeof ticks === "number" ? ticks : 0,
    firedTotal: typeof firedTotal === "number" ? firedTotal : 0,
    ...(targets.length > 0 ? { handoffTargets: targets } : {})
  };
}

/** True while the daemon heartbeat is fresh — the HUD may honestly claim "⏰ daemon armed". */
export function isScheduleDaemonAlive(beat: ScheduleDaemonHeartbeat | undefined, now: number): boolean {
  if (beat === undefined) return false;
  const ttlMs = Math.max(beat.tickMs * SCHEDULE_DAEMON_HEARTBEAT_TTL_TICKS, SCHEDULE_DAEMON_HEARTBEAT_MIN_TTL_MS);
  return now - beat.at <= ttlMs;
}

export function readScheduleSurfaceBeacon(file: string): ScheduleSurfaceBeacon | undefined {
  const parsed = readBeaconFile(file);
  if (parsed === undefined) return undefined;
  const { pid, at, surface } = parsed as Partial<ScheduleSurfaceBeacon>;
  if (typeof pid !== "number" || typeof at !== "number" || typeof surface !== "string") return undefined;
  return { pid, at, surface };
}

export function isScheduleSurfaceAlive(beacon: ScheduleSurfaceBeacon | undefined, now: number): boolean {
  return beacon !== undefined && now - beacon.at <= SCHEDULE_SURFACE_BEACON_TTL_MS;
}

/**
 * A throttled beacon writer for live chat surfaces (TUI tick / line-mode input boundary). While a
 * surface writes this, the daemon defers the chat-store drain to it — the terminal the user is
 * looking at keeps owning visible fires. Best-effort by design: never throws into a chat turn.
 */
export function createScheduleSurfaceBeaconWriter(options: {
  readonly workspaceRoot: string;
  readonly surface: string;
  readonly pid?: number; readonly env?: NodeJS.ProcessEnv;
}): (now: number) => void {
  const file = resolveScheduleSurfaceBeaconPath(options.workspaceRoot);
  const storeFile = resolveScheduledTaskStorePath(options.workspaceRoot);
  const pid = options.pid ?? process.pid;
  let lastWriteAt: number | undefined;
  return (now: number) => {
    if (lastWriteAt !== undefined && now - lastWriteAt < SCHEDULE_SURFACE_BEACON_WRITE_INTERVAL_MS) return;
    // No scheduler store in this workspace → nothing a daemon could contend over. Skip entirely so
    // opening chat never seeds `.omega/` into arbitrary directories (and `/init` scans stay clean).
    if (!existsSync(storeFile) || !workspaceOmegaStoresTrusted({ workspaceRoot: options.workspaceRoot, ...(options.env !== undefined ? { env: options.env } : {}) })) return; // untrusted: its schedules are not loaded, so there is nothing to defer
    lastWriteAt = now;
    writeBeaconFile(file, { pid, at: now, surface: options.surface } satisfies ScheduleSurfaceBeacon);
  };
}

/** A durable-task due-run drain summary, decoupled from core receipt types (injected wiring maps it). */
export interface ScheduleDaemonDueRunSummary {
  readonly receiptId: string;
  readonly schedules: number;
  readonly due: number;
  readonly queued: number;
  readonly alreadyQueued: number;
  readonly skipped: number;
}

export interface ScheduleDaemonFiredRun {
  readonly taskId: string;
  readonly prompt: string;
  /** Durable run id when the wiring produced one (the receipt trail lives on that run record). */
  readonly runId?: string;
  readonly status: string;
  readonly detail?: string;
}

/**
 * W3-12 — a session-handoff drain summary, decoupled from the handoff store types (injected wiring
 * maps `SessionHandoffDrainSummary` onto this). Handed-off sessions are pushed by `/offload` and run
 * here with NO terminal; each becomes a durable run whose artifact returns for local review.
 */
export interface ScheduleDaemonHandoffSummary {
  /** False → the handoff queue failed verification and nothing ran (fail-closed). */
  readonly chainOk: boolean;
  readonly drained: number;
  readonly completed: number;
  readonly failed: number;
  readonly records: readonly {
    readonly id: string;
    readonly sessionId: string;
    readonly status: string;
    readonly runId?: string;
    readonly artifactRunId?: string;
  }[];
}

export type ScheduleDaemonNotification =
  | ({ readonly kind: "schedule-fired"; readonly at: number } & ScheduleDaemonFiredRun)
  | ({ readonly kind: "due-run-drained"; readonly at: number } & ScheduleDaemonDueRunSummary)
  | ({ readonly kind: "handoff-drained"; readonly at: number } & ScheduleDaemonHandoffSummary);

export interface ScheduleDaemonTickReceipt {
  readonly at: number;
  /** True when a live chat surface beacon was fresh — the chat-store drain deferred to it. */
  readonly deferredToSurface: boolean;
  /** True when this interval callback found the previous tick's drain still running. */
  readonly skippedInFlight: boolean;
  readonly fired: readonly ScheduleDaemonFiredRun[];
  readonly dueRun?: ScheduleDaemonDueRunSummary;
  readonly dueRunError?: string;
  /** W3-12 — the session-handoff drain result this tick (undefined when no handoffs were queued). */
  readonly handoff?: ScheduleDaemonHandoffSummary;
  readonly handoffError?: string;
  readonly heartbeatPath: string;
}

export interface ScheduleDaemonDeps {
  readonly workspaceRoot: string;
  /** Wall-clock injection (epoch ms) — the ONLY clock the tick path uses. */
  readonly now: () => number;
  /** Fire one scheduled prompt as a durable run. Return failure as a status; a THROW keeps the task due. */
  readonly runScheduledPrompt: (task: ScheduledTask) => Promise<{ readonly runId?: string; readonly status: string; readonly detail?: string }>;
  /** Drain `durable-task due-run` once (idempotent). Omit when the workspace has no durable-task schedules. */
  readonly drainDurableTaskDueRuns?: () => Promise<ScheduleDaemonDueRunSummary | undefined>;
  /**
   * W3-12 — drain queued session handoffs (`/offload`) once, firing each as a durable run. Runs every
   * tick REGARDLESS of a live surface (offloads are explicitly for terminal-less execution). Idempotent
   * by handoff id (claimed → settled). Omit when the workspace has no handoff queue.
   */
  readonly drainHandoffRuns?: (now?: number) => Promise<ScheduleDaemonHandoffSummary | undefined>;
  /** Direct queue wiring used by the public daemon when no hosted-product drain is injected. */
  readonly handoffStore?: SessionHandoffStore;
  readonly fireHandoff?: (record: SessionHandoffRecord) => Promise<SessionHandoffFireOutcome>;
  readonly handoffProvider?: "e2b" | "daytona";
  readonly handoffRunEnv?: Readonly<Record<string, string>>;
  readonly handoffLimit?: number;
  /** Delivery port for fired-run receipts (service log today; notification sinks plug in here). */
  readonly notify?: (event: ScheduleDaemonNotification) => void;
  /**
   * Scheduler store (defaults to the workspace's file store — the same file every chat surface uses). The default
   * file store is drained only while the workspace is trusted (`workspaceOmegaStoresTrusted`, read every tick).
   */
  readonly store?: ScheduledTaskStore;
  /** Process env the trust read uses (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Liveness probe for chat surfaces (defaults to the workspace surface-beacon file). */
  readonly surfaceAlive?: (now: number) => boolean;
  readonly tickMs?: number;
  readonly pid?: number;
}

export interface ScheduleDaemon {
  /** One drain cycle. Deterministic under an injected clock; safe to call directly in tests. */
  tick(): Promise<ScheduleDaemonTickReceipt>;
  /** Arm the interval loop (immediate first tick). Idempotent. */
  start(): void;
  /** Disarm and remove the heartbeat so the armed chip drops promptly. */
  stop(): void;
  readonly heartbeatPath: string;
}

export function createScheduleDaemon(deps: ScheduleDaemonDeps): ScheduleDaemon {
  const tickMs = deps.tickMs ?? SCHEDULE_DAEMON_DEFAULT_TICK_MS;
  const pid = deps.pid ?? process.pid;
  const heartbeatPath = resolveScheduleDaemonHeartbeatPath(deps.workspaceRoot);
  const surfaceBeaconPath = resolveScheduleSurfaceBeaconPath(deps.workspaceRoot);
  const store = deps.store ?? new FileScheduledTaskStore(resolveScheduledTaskStorePath(deps.workspaceRoot));
  // A repository can ship `.omega/scheduled-tasks.json`: the workspace file is drained only in a trusted folder.
  const storeMayDrain = (): boolean => deps.store !== undefined || workspaceOmegaStoresTrusted({ workspaceRoot: deps.workspaceRoot, env: deps.env ?? process.env });
  const surfaceAlive = deps.surfaceAlive ?? ((now: number) => isScheduleSurfaceAlive(readScheduleSurfaceBeacon(surfaceBeaconPath), now));
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticks = 0;
  let firedTotal = 0;
  let drainInFlight = false;
  const workflowDeferralNoticed = new Set<string>();
  let handoffInFlight = false;
  // Without an injected runner this daemon can only run hosted handoffs; daemon-target records stay
  // pending for a runner that can execute them.
  const handoffTargets: readonly SessionHandoffTarget[] =
    deps.drainHandoffRuns !== undefined || deps.fireHandoff !== undefined ? ["daemon", "hosted"] : ["hosted"];
  const handoffStorePath = resolveSessionHandoffStorePath(deps.workspaceRoot);
  const hostedHandoffFire = createHostedSessionHandoffFire({
    workspaceRoot: deps.workspaceRoot,
    ...(deps.handoffProvider === undefined ? {} : { provider: deps.handoffProvider }),
    ...(deps.handoffRunEnv === undefined ? {} : { runEnv: deps.handoffRunEnv })
  });
  const directHandoffDrain = async (now: number): Promise<ScheduleDaemonHandoffSummary | undefined> => {
    const handoffStore = deps.handoffStore ?? (
      existsSync(handoffStorePath)
        ? fileSessionHandoffStore(deps.workspaceRoot, { env: deps.env ?? process.env })
        : undefined
    );
    if (handoffStore === undefined) return undefined;
    const summary = await drainPendingSessionHandoffs({
      store: handoffStore,
      now,
      fire: deps.fireHandoff ?? hostedHandoffFire,
      ...(deps.fireHandoff === undefined ? { target: "hosted" as const } : {}),
      limit: deps.handoffLimit ?? 1
    });
    return {
      chainOk: summary.chainOk,
      drained: summary.drained,
      completed: summary.completed,
      failed: summary.failed,
      records: summary.records.map((record) => ({
        id: record.id,
        sessionId: record.sessionId,
        status: record.status,
        ...(record.runId === undefined ? {} : { runId: record.runId }),
        ...(record.artifactRunId === undefined ? {} : { artifactRunId: record.artifactRunId })
      }))
    };
  };

  const writeHeartbeat = (at: number): void => {
    writeBeaconFile(heartbeatPath, { pid, at, tickMs, ticks, firedTotal, handoffTargets } satisfies ScheduleDaemonHeartbeat);
  };

  const tick = async (): Promise<ScheduleDaemonTickReceipt> => {
    const at = deps.now();
    ticks += 1;
    // Heartbeat FIRST, every interval — including while a long drain is still running, so the
    // armed chip stays true. If the process dies mid-drain the beacon goes stale and the chip drops.
    writeHeartbeat(at);
    if (drainInFlight) {
      return { at, deferredToSurface: false, skippedInFlight: true, fired: [], heartbeatPath };
    }
    drainInFlight = true;
    let deferredToSurface = false;
    const fired: ScheduleDaemonFiredRun[] = [];
    let dueRun: ScheduleDaemonDueRunSummary | undefined;
    let dueRunError: string | undefined;
    try {
      deferredToSurface = surfaceAlive(at);
      if (!deferredToSurface && storeMayDrain()) {
        await drainDueScheduledTaskStore({
          store,
          now: at,
          fire: async (task) => {
            // A scheduled workflow runs only in a live chat, which checks it against its saved workflows; it is
            // never sent to the model as prompt text. Throwing keeps it due until a chat surface drains it.
            if (task.workflow !== undefined) {
              if (!workflowDeferralNoticed.has(task.id)) {
                workflowDeferralNoticed.add(task.id);
                deps.notify?.({ kind: "schedule-fired", at, taskId: task.id, prompt: task.prompt, status: "deferred", detail: "a scheduled workflow runs in an open omega chat; it stays due until one is open" });
              }
              throw new Error("scheduled workflow waits for a chat surface");
            }
            // A scheduled prompt is plain prompt text; one a chat surface would read as a command is not run.
            const refusal = scheduledPromptRefusal(task.prompt);
            if (refusal !== undefined) {
              const outcome: ScheduleDaemonFiredRun = { taskId: task.id, prompt: task.prompt, status: "refused", detail: refusal };
              fired.push(outcome);
              deps.notify?.({ kind: "schedule-fired", at, ...outcome });
              return;
            }
            const run = await deps.runScheduledPrompt(task);
            const outcome: ScheduleDaemonFiredRun = {
              taskId: task.id,
              prompt: task.prompt,
              ...(run.runId !== undefined ? { runId: run.runId } : {}),
              status: run.status,
              ...(run.detail !== undefined ? { detail: run.detail } : {})
            };
            fired.push(outcome);
            deps.notify?.({ kind: "schedule-fired", at, ...outcome });
          }
        });
      }
      firedTotal += fired.length;
      try {
        dueRun = await deps.drainDurableTaskDueRuns?.();
      } catch (err) {
        dueRunError = maskCaughtErrorText(err, err instanceof Error ? err.message : String(err));
      }
      if (dueRun !== undefined) {
        deps.notify?.({ kind: "due-run-drained", at, ...dueRun });
      }
    } finally {
      drainInFlight = false;
    }
    // W3-12 — drain queued session handoffs into durable runs (terminal-less by design, so never
    // deferred to a live surface). The return channel is the notify port: a completed handoff's
    // artifact is announced here and reviewed locally through the background-merge-review path.
    // A hosted run can take an hour, so it has its own in-flight guard: later ticks keep draining
    // scheduled prompts and due runs while it works.
    let handoff: ScheduleDaemonHandoffSummary | undefined;
    let handoffError: string | undefined;
    if (!handoffInFlight) {
      handoffInFlight = true;
      try {
        handoff = deps.drainHandoffRuns !== undefined
          ? await deps.drainHandoffRuns(at)
          : await directHandoffDrain(at);
      } catch (err) {
        handoffError = maskCaughtErrorText(err, err instanceof Error ? err.message : String(err));
      } finally {
        handoffInFlight = false;
      }
      if (handoff !== undefined && (handoff.drained > 0 || handoff.chainOk === false)) {
        deps.notify?.({ kind: "handoff-drained", at, ...handoff });
      }
    }
    return {
      at,
      deferredToSurface,
      skippedInFlight: false,
      fired,
      ...(dueRun !== undefined ? { dueRun } : {}),
      ...(dueRunError !== undefined ? { dueRunError } : {}),
      ...(handoff !== undefined ? { handoff } : {}),
      ...(handoffError !== undefined ? { handoffError } : {}),
      heartbeatPath
    };
  };

  return {
    tick,
    heartbeatPath,
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        void tick().catch(() => undefined); // a bad tick must never kill the personal service
      }, tickMs);
      if (typeof timer.unref === "function") timer.unref();
      void tick().catch(() => undefined);
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      try {
        rmSync(heartbeatPath, { force: true });
      } catch {
        // best-effort: a stale heartbeat simply expires by TTL
      }
    }
  };
}

/** Atomic (tmp+rename), 0600, best-effort beacon write — a failed write must never crash a tick. */
function writeBeaconFile(file: string, value: unknown): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // liveness beacon only — the next tick retries
  }
}

function readBeaconFile(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";
