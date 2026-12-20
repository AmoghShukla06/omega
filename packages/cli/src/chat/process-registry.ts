/**
 * Process registry (Phase U — "show what all processes/tasks/commands are running, user can manage them").
 *
 * PURE module — no I/O, no live runtime, no engine imports. It takes a plain `ProcessSnapshot` (whatever
 * the live controller can cheaply assemble each render: background tasks, shell jobs, society state, scheduled
 * jobs, MCP servers) and normalizes it into ONE deterministic `RunningProcess[]` the TUI can render and the
 * operator can manage. The live controller owns building the snapshot (the seam) and the actual kill; this
 * module owns only the normalization + counting, so it is render-testable in isolation.
 *
 * Field-name decoupling is intentional: the live `ChatBackgroundTask` uses `target`/`task`/`status`, but the
 * snapshot contract here uses `label`/`state` so this module never depends on the runtime's shapes. The
 * controller translates at the seam (see the integration hook in the slice report).
 */

import type { ChildStatus } from "./child-status.js";
import { formatChildStatus } from "./child-status.js";

/** The kinds of work surfaced in the process panel. */
export type ProcessKind = "background-task" | "shell" | "society" | "scheduled" | "mcp";

/**
 * W3-03 — the five supervised-process states of an MCP server. Kept as a local string union (not an
 * import) so this pure module stays dependency-free, exactly like its `SnapshotMcpServer` decoupling.
 */
export type McpLifecycleState = "starting" | "ready" | "degraded" | "restarting" | "dead";

/**
 * The display status. The aggregator preserves a parked workflow's "waiting" state so it is
 * visibly distinct from both active work and completed work.
 */
export type ProcessStatus = "running" | "waiting" | "done" | "stale" | "failed";

/** A live lane with no observable event for this long is called stalled, not failed. */
export const LANE_STALL_NOTICE_MS = 5 * 60 * 1_000;

/** One normalized row in the process panel. */
export interface RunningProcess {
  readonly id: string;
  readonly kind: ProcessKind;
  readonly label: string;
  readonly status: ProcessStatus;
  /** ISO timestamp the work started, when the source knows it. */
  readonly startedAt?: string;
  /** A short one-line detail (e.g. the agent target, the command, the server transport). */
  readonly detail?: string;
  /** Last observable event for a background lane, in epoch milliseconds. */
  readonly lastActivityAt?: number;
  /** True when a live lane has crossed {@link LANE_STALL_NOTICE_MS} without an event. */
  readonly stalled?: boolean;
  /** Elapsed time since the last heartbeat, when the lane is stalled. */
  readonly stalledForMs?: number;
  /** Shared child lifecycle state, retained for /ps and the tray. */
  readonly childStatus?: ChildStatus;
}

/** A background task as it appears in a snapshot (decoupled from the runtime's `ChatBackgroundTask`). */
export interface SnapshotBackgroundTask {
  readonly id: string;
  readonly label: string;
  /** The source status — wider than the display domain (e.g. "stale"/"cancelled" are mapped to "failed"). */
  readonly state: string;
  readonly startedAt?: string;
  readonly detail?: string;
  /** Last model/tool event observed by the lane. */
  readonly heartbeatAt?: string;
  readonly lastTool?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly childStatus?: ChildStatus;
}

/** A governed `!cmd` / shell job in a snapshot. */
export interface SnapshotShellJob {
  readonly id: string;
  readonly command: string;
  /** When omitted, treated as still running. */
  readonly state?: string;
  readonly startedAt?: string;
  /** Seam-supplied origin (e.g. "! shell", "shell tool · this turn"); shown as the row's detail. */
  readonly detail?: string;
}

/** A scheduled / recurring job in a snapshot. */
export interface SnapshotScheduledJob {
  readonly id: string;
  readonly label: string;
  readonly state?: string;
  readonly nextRunAt?: string;
}

/**
 * W1-09 — one MCP SERVER with its bridge diagnostics (decoupled from `ChatMcpBridgeDiagnostic`).
 * The old shape was a bare tool-name string rendered as an always-green "connected" row per TOOL;
 * this carries the per-server truth: imported (+ live tool count) or unavailable (+ why).
 */
export interface SnapshotMcpServer {
  readonly name: string;
  /** Bridge status ("imported" | "unavailable"); omitted means a legacy connected entry. */
  readonly status?: string;
  /** Tools currently bridged from this server (shown on running rows when known). */
  readonly toolCount?: number;
  /** Short reason when unavailable (classified hint or capped raw bridge error). */
  readonly error?: string;
  /** Seam-supplied detail override (e.g. "unloaded — /mcp enable notion"); wins over the derived detail. */
  readonly detail?: string;
  /**
   * W3-03 — the supervised lifecycle state, when a supervisor tracks this server. Present ⇒ it drives
   * the row's status/glyph and detail (starting/ready/degraded/restarting are live; dead ⇒ failed),
   * superseding the coarse imported/unavailable derivation. Absent ⇒ the legacy W1-09 behavior.
   */
  readonly lifecycle?: McpLifecycleState;
  /** W3-03 — whole seconds until the circuit breaker permits a retry (shown while a retry is pending). */
  readonly retryAfterSeconds?: number;
}

/**
 * The plain input the live controller assembles each render. Everything is optional so a minimal session
 * (no background work, society off, no MCP) produces an empty list rather than throwing.
 */
export interface ProcessSnapshot {
  /** Observation time used to derive live stalled state; defaults to the current clock. */
  readonly now?: number;
  readonly backgroundTasks?: readonly SnapshotBackgroundTask[];
  readonly shellJobs?: readonly SnapshotShellJob[];
  /** True while a society turn is in flight (Phase F). */
  readonly societyActive?: boolean;
  /** Optional label for the running society (e.g. the current goal); falls back to a generic label. */
  readonly societyLabel?: string;
  readonly scheduled?: readonly SnapshotScheduledJob[];
  /**
   * MCP servers — long-lived child processes the operator may want to see. Rich entries carry the
   * per-server bridge diagnostics (W1-09); bare strings stay accepted as legacy connected servers.
   */
  readonly mcpServers?: readonly (string | SnapshotMcpServer)[];
}

/** A summary for the panel header. */
export interface ProcessSummary {
  readonly total: number;
  readonly running: number;
  readonly byKind: Readonly<Record<ProcessKind, number>>;
}

/** All kinds in their canonical display order (also the comparator's kind tiebreak order). */
export const PROCESS_KIND_ORDER: readonly ProcessKind[] = [
  "background-task",
  "society",
  "shell",
  "scheduled",
  "mcp"
];

/** Status sort weight: live work, parked work, then terminal rows. */
const STATUS_WEIGHT: Readonly<Record<ProcessStatus, number>> = { running: 0, waiting: 1, done: 2, stale: 3, failed: 4 };

/**
 * Map any source status string into the display domain. This is the seam's core normalization:
 * `waiting` is a parked workflow lane awaiting an external reply; `stale` keeps its identity
 * (W2-05: resumable, not failed); `cancelled`/anything-unknown → `failed`; unset/empty → `running`.
 */
export function normalizeStatus(raw: string | undefined): ProcessStatus {
  switch ((raw ?? "running").toLowerCase()) {
    case "running":
    case "active":
    case "pending":
      return "running";
    case "waiting":
      return "waiting";
    case "done":
    case "ok":
    case "complete":
    case "completed":
    case "success":
    case "succeeded":
      return "done";
    case "stale":
      // W2-05 — a previous process's lane with a durable record: resumable, honestly NOT a failure.
      return "stale";
    default:
      // failed, cancelled, error, and any unknown source status are terminal non-success.
      return "failed";
  }
}

/**
 * The one glyph per display status (W2-05: stale ⇒ `↻`, never the failure ✗). Exported so the panel
 * and any other renderer agree by construction.
 */
export function processStatusGlyph(status: ProcessStatus): string {
  switch (status) {
    case "done":
      return "✓";
    case "failed":
      return "✗";
    case "stale":
      return "↻";
    case "waiting":
      return "…";
    default:
      return "⟳";
  }
}

/**
 * W3-03 — map a supervised MCP lifecycle to the 4-value display status. Only `dead` (breaker open)
 * is a failure; starting/ready/restarting/degraded are all live processes (still up or being brought
 * back), so they render running — the DETAIL line, not the glyph, carries the degraded/restarting truth.
 */
export function mcpLifecycleStatus(state: McpLifecycleState): ProcessStatus {
  return state === "dead" ? "failed" : "running";
}

/** Compose the truthful `/processes` detail line for a supervised MCP server. */
function mcpLifecycleDetail(entry: SnapshotMcpServer, state: McpLifecycleState): string {
  const parts: string[] = [state];
  if ((state === "ready" || state === "degraded" || state === "restarting") && entry.toolCount !== undefined) {
    parts.push(`${entry.toolCount} tool${entry.toolCount === 1 ? "" : "s"}`);
  }
  if (state === "dead") {
    parts.push(
      entry.retryAfterSeconds !== undefined && entry.retryAfterSeconds > 0
        ? `breaker open — do not retry for ${entry.retryAfterSeconds}s`
        : "breaker cooldown elapsed — retry permitted",
    );
  } else if ((state === "degraded" || state === "restarting") && entry.retryAfterSeconds !== undefined) {
    parts.push(entry.retryAfterSeconds > 0 ? `retry in ${entry.retryAfterSeconds}s` : "retry due");
  }
  if ((state === "degraded" || state === "dead") && entry.error !== undefined && entry.error.length > 0) {
    parts.push(entry.error);
  }
  return parts.join(" · ");
}

function kindRank(kind: ProcessKind): number {
  const i = PROCESS_KIND_ORDER.indexOf(kind);
  return i === -1 ? PROCESS_KIND_ORDER.length : i;
}

function heartbeatAt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

function formatElapsed(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1_000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3_600)}h ${String(Math.floor((seconds % 3_600) / 60)).padStart(2, "0")}m`;
}

function formatTokens(inputTokens: number | undefined, outputTokens: number | undefined): string | undefined {
  const total = (inputTokens ?? 0) + (outputTokens ?? 0);
  if (!Number.isFinite(total) || total <= 0) return undefined;
  return `~${total < 1_000 ? total : total < 10_000 ? `${(total / 1_000).toFixed(1)}k` : `${Math.round(total / 1_000)}k`} tokens`;
}

/**
 * Normalize a heterogeneous snapshot into one sorted `RunningProcess[]`. Deterministic and total: rows sort
 * by status (running → done → failed), then by kind (per `PROCESS_KIND_ORDER`), then by id, so the same
 * snapshot always renders the same order and tests never depend on insertion order.
 */
export function aggregateProcesses(snapshot: ProcessSnapshot): RunningProcess[] {
  const out: RunningProcess[] = [];
  const now = snapshot.now ?? Date.now();

  for (const task of snapshot.backgroundTasks ?? []) {
    const status = normalizeStatus(task.state);
    const lastActivityAt = heartbeatAt(task.heartbeatAt);
    const stalledForMs = status === "running" && lastActivityAt !== undefined
      ? Math.max(0, now - lastActivityAt)
      : undefined;
    const stalled = stalledForMs !== undefined && stalledForMs >= LANE_STALL_NOTICE_MS;
    // W2-05 — a stale lane is resumable, and the row says so (the real command: /resume-task <id>).
    const resumeHint = status === "stale" ? `resumable — /resume-task ${task.id}` : undefined;
    const tokens = formatTokens(task.inputTokens, task.outputTokens);
    const activity = status === "running" && task.lastTool !== undefined ? `using ${task.lastTool}` : undefined;
    const stalledHint = stalled ? `no progress for ${formatElapsed(stalledForMs!)}` : undefined;
    const waitingHint = status === "waiting" ? "waiting for reply" : undefined;
    const statusDetail = task.childStatus === undefined ? undefined : formatChildStatus(task.childStatus);
    const detail = [task.detail, statusDetail, waitingHint, activity, tokens, stalledHint, resumeHint].filter(
      (part): part is string => part !== undefined && part.length > 0,
    ).join(" · ");
    out.push({
      id: task.id,
      kind: "background-task",
      label: task.label,
      status,
      ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
      ...(detail.length > 0 ? { detail } : {}),
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
      ...(stalled ? { stalled: true, stalledForMs: stalledForMs! } : {}),
      ...(task.childStatus !== undefined ? { childStatus: task.childStatus } : {}),
    });
  }

  for (const job of snapshot.shellJobs ?? []) {
    out.push({
      id: job.id,
      kind: "shell",
      label: job.command,
      status: normalizeStatus(job.state),
      ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
      ...(job.detail !== undefined ? { detail: job.detail } : {})
    });
  }

  if (snapshot.societyActive === true) {
    out.push({
      id: "society",
      kind: "society",
      label: snapshot.societyLabel ?? "multi-agent society",
      status: "running"
    });
  }

  for (const job of snapshot.scheduled ?? []) {
    out.push({
      id: job.id,
      kind: "scheduled",
      label: job.label,
      status: normalizeStatus(job.state),
      ...(job.nextRunAt !== undefined ? { detail: `next ${job.nextRunAt}` } : {})
    });
  }

  for (const server of snapshot.mcpServers ?? []) {
    const entry: SnapshotMcpServer = typeof server === "string" ? { name: server } : server;
    // W3-03 — a supervised lifecycle supersedes the coarse bridge status: it renders the real
    // starting/ready/degraded/restarting/dead state, and only `dead` (breaker open) reads failed.
    if (entry.lifecycle !== undefined) {
      out.push({
        id: `mcp:${entry.name}`,
        kind: "mcp",
        label: entry.name,
        status: mcpLifecycleStatus(entry.lifecycle),
        detail: entry.detail !== undefined ? entry.detail : mcpLifecycleDetail(entry, entry.lifecycle)
      });
      continue;
    }
    // W1-09 — per-server bridge truth: imported/legacy entries are live long-lived processes;
    // "unavailable" (or any other terminal bridge status) renders as failed with the reason.
    const connected = entry.status === undefined || entry.status === "imported" || entry.status === "connected";
    const detail = entry.detail !== undefined
      ? entry.detail
      : connected
        ? entry.toolCount !== undefined
          ? `${entry.toolCount} tool${entry.toolCount === 1 ? "" : "s"} · imported`
          : "connected"
        : `unavailable${entry.error !== undefined && entry.error.length > 0 ? ` (${entry.error})` : ""}`;
    out.push({
      id: `mcp:${entry.name}`,
      kind: "mcp",
      label: entry.name,
      status: connected ? "running" : "failed",
      detail
    });
  }

  out.sort((a, b) => {
    const sw = STATUS_WEIGHT[a.status] - STATUS_WEIGHT[b.status];
    if (sw !== 0) return sw;
    const kw = kindRank(a.kind) - kindRank(b.kind);
    if (kw !== 0) return kw;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return out;
}

/** Count totals + running + a per-kind breakdown (all kinds present, zero-filled) for the panel header. */
export function summarizeProcesses(list: readonly RunningProcess[]): ProcessSummary {
  const byKind: Record<ProcessKind, number> = {
    "background-task": 0,
    society: 0,
    shell: 0,
    scheduled: 0,
    mcp: 0
  };
  let running = 0;
  for (const p of list) {
    byKind[p.kind] += 1;
    if (p.status === "running" || p.status === "waiting") running += 1;
  }
  return { total: list.length, running, byKind };
}
