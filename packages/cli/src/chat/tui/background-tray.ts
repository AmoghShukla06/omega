/**
 * background-tray — the compact list of work running OUTSIDE the current turn: background agent lanes,
 * controller-owned shell jobs, MCP servers that are connecting, and anything the TUI itself is waiting
 * on (a session loading, an MCP bridge, a process being stopped) through {@link createBackgroundActivity}.
 * PURE except for the small activity registry at the bottom, which only holds plain records.
 *
 * Rules that keep it honest and quiet:
 *   - zero height when nothing runs; steady-state rows (a connected MCP server, a schedule waiting for
 *     its time, the foreground society the activity line already shows) never appear;
 *   - a row that stops running stays for {@link TRAY_LINGER_MS} with ✓, ✗ or ↻, then leaves, so a
 *     finish is seen, not inferred from a vanished row;
 *   - work the TUI waits on appears only once it has taken {@link ACTIVITY_SHOW_AFTER_MS}, and a
 *     sub-second one leaves no ✓ behind, so instant operations never flash;
 *   - every row says how to stop it, when it can be stopped: `/ps` opens the process panel, where
 *     ↑↓ pick a row and `k` stops it.
 */
import type { RunningProcess } from "../process-registry.js";
import type { LaneAttention } from "../lane-attention.js";
import { formatActivityElapsed, plainLine } from "./live-activity.js";

/** How long a finished row stays on screen. */
export const TRAY_LINGER_MS = 8_000;
/** At most this many rows; the rest are counted. */
export const TRAY_MAX_ROWS = 3;
/** Work the TUI waits on shows only after this long, so instant operations never flash a row. */
export const ACTIVITY_SHOW_AFTER_MS = 400;
/** A finished activity this short leaves no ✓ behind. */
export const ACTIVITY_LINGER_MIN_MS = 1_000;

export type TrayKind = "task" | "shell" | "mcp" | "activity";
export type TrayStatus = "running" | "done" | "failed" | "stale";

export interface TrayEntry {
  readonly id: string;
  readonly kind: TrayKind;
  readonly label: string;
  readonly detail?: string;
  /** When the work started (epoch ms). */
  readonly since: number;
  readonly status: TrayStatus;
  readonly endedAt?: number;
  /** Why a finished row failed, when known. */
  readonly reason?: string;
  /** Background-lane attention; activity/shell/MCP rows leave this absent. */
  readonly attention?: LaneAttention;
}

export interface TrayAttentionCounts {
  readonly needsYou: number;
  readonly readyToReview: number;
}

export interface TrayState {
  readonly entries: readonly TrayEntry[];
  /** Persistent operator-attention counts, independent of the finished-row linger window. */
  readonly attention?: TrayAttentionCounts;
}

const EMPTY_ATTENTION: TrayAttentionCounts = { needsYou: 0, readyToReview: 0 };
export const EMPTY_TRAY: TrayState = { entries: [], attention: EMPTY_ATTENTION };

const MCP_CONNECTING = /^(starting|restarting)\b/u;

function startedAt(iso: string | undefined, fallback: number): number {
  if (iso === undefined) return fallback;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * The process rows the tray watches, as entries. Background lanes and controller shells while they
 * run; an MCP server only while it is starting or restarting. A lane's final status is kept so the
 * tray can show ✓/✗/↻ when it stops.
 */
export function trayEntriesFromProcesses(
  processes: readonly RunningProcess[],
  now: number,
): readonly TrayEntry[] {
  const out: TrayEntry[] = [];
  for (const p of processes) {
    if (p.kind === "background-task") {
      out.push({
        id: `task:${p.id}`,
        kind: "task",
        label: p.label,
        ...(p.detail !== undefined ? { detail: p.detail } : {}),
        since: startedAt(p.startedAt, now),
        status: p.status,
        ...(p.attention !== undefined ? { attention: p.attention } : {}),
      });
    } else if (p.kind === "shell" && p.status === "running") {
      out.push({
        id: `shell:${p.id}`,
        kind: "shell",
        label: p.label,
        ...(p.output !== undefined && p.output.trim().length > 0 ? { detail: p.output } : {}),
        since: startedAt(p.startedAt, now),
        status: "running",
      });
    } else if (p.kind === "mcp" && p.status === "running" && MCP_CONNECTING.test(p.detail ?? "")) {
      out.push({
        id: `mcp:${p.id}`,
        kind: "mcp",
        label: `connecting ${p.label}`,
        since: startedAt(p.startedAt, now),
        status: "running",
      });
    }
  }
  return out;
}

function attentionCounts(entries: readonly TrayEntry[]): TrayAttentionCounts {
  let needsYou = 0;
  let readyToReview = 0;
  for (const entry of entries) {
    if (entry.attention?.needsYou === true) needsYou += 1;
    if (entry.attention?.readyToReview === true) readyToReview += 1;
  }
  return { needsYou, readyToReview };
}

function sameAttention(a: TrayAttentionCounts | undefined, b: TrayAttentionCounts): boolean {
  return (a?.needsYou ?? 0) === b.needsYou && (a?.readyToReview ?? 0) === b.readyToReview;
}

/**
 * Fold the latest observation into the tray. `observed` is every entry a source reports right now,
 * running or finished. A row that was running and is now finished, or gone, lingers as finished; a
 * finished row nobody saw running (an old lane on a fresh session) is not shown at all.
 */
export function advanceTray(
  prev: TrayState,
  observed: readonly TrayEntry[],
  now: number,
): TrayState {
  const before = new Map(prev.entries.map((e) => [e.id, e]));
  const seen = new Set<string>();
  const next: TrayEntry[] = [];
  for (const entry of observed) {
    seen.add(entry.id);
    const earlier = before.get(entry.id);
    if (entry.status === "running") {
      next.push(
        earlier !== undefined && earlier.status === "running"
          ? { ...entry, since: Math.min(earlier.since, entry.since) }
          : entry,
      );
      continue;
    }
    if (earlier === undefined) continue;
    if (earlier.status === "running") {
      next.push({ ...entry, since: earlier.since, endedAt: entry.endedAt ?? now });
    } else if (earlier.endedAt !== undefined && now - earlier.endedAt < TRAY_LINGER_MS) {
      next.push(earlier);
    }
  }
  for (const earlier of prev.entries) {
    if (seen.has(earlier.id)) continue;
    if (earlier.status === "running") {
      // It vanished while running: it finished (a shell exits, an MCP server finishes connecting).
      next.push({ ...earlier, status: "done", endedAt: now });
    } else if (earlier.endedAt !== undefined && now - earlier.endedAt < TRAY_LINGER_MS) {
      next.push(earlier);
    }
  }
  const pruned = next.filter(
    (e) =>
      !(
        e.kind === "activity" &&
        e.status !== "running" &&
        (e.endedAt ?? now) - e.since < ACTIVITY_LINGER_MIN_MS
      ),
  );
  const attention = attentionCounts(observed);
  return sameTray(prev.entries, pruned) && sameAttention(prev.attention, attention)
    ? prev
    : { entries: pruned, attention };
}

/** Drop finished rows whose linger has passed (call on the tray's clock tick). */
export function expireTray(state: TrayState, now: number): TrayState {
  const kept = state.entries.filter(
    (e) => e.status === "running" || (e.endedAt !== undefined && now - e.endedAt < TRAY_LINGER_MS),
  );
  return kept.length === state.entries.length ? state : { entries: kept, ...(state.attention !== undefined ? { attention: state.attention } : {}) };
}

function sameTray(a: readonly TrayEntry[], b: readonly TrayEntry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((e, i) => {
    const o = b[i]!;
    return (
      e.id === o.id &&
      e.status === o.status &&
      e.since === o.since &&
      e.endedAt === o.endedAt &&
      e.label === o.label &&
      e.detail === o.detail &&
      e.reason === o.reason &&
      e.attention?.state === o.attention?.state
    );
  });
}

/** One painted tray row. */
export interface TrayRowView {
  readonly id: string;
  readonly glyph: string;
  readonly tone: "running" | "done" | "failed" | "stale";
  readonly tag: string;
  readonly text: string;
  readonly time: string;
}

export interface TrayView {
  /** Persistent operator-attention count, independent of row linger. */
  readonly attention?: string;
  readonly rows: readonly TrayRowView[];
  /** Rows not shown (beyond {@link TRAY_MAX_ROWS}). */
  readonly hidden: number;
  /** The footer: what runs, and how to stop it. Undefined when nothing runs. */
  readonly footer?: string;
}

const TAGS: Readonly<Record<TrayKind, string>> = {
  task: "task ",
  shell: "shell",
  mcp: "mcp  ",
  activity: "     ",
};

function glyphFor(status: TrayStatus): string {
  return status === "done" ? "✓" : status === "failed" ? "✗" : status === "stale" ? "↻" : "◦";
}

function clipCells(text: string, max: number): string {
  const cells = [...plainLine(text)];
  return cells.length > max ? `${cells.slice(0, Math.max(1, max - 1)).join("")}…` : cells.join("");
}

/** Lay the tray out for `columns` cells at time `now`. Empty rows and no footer when nothing shows. */
export function trayView(state: TrayState, now: number, columns: number): TrayView {
  const visible = state.entries.filter(
    (e) =>
      !(e.kind === "activity" && e.status === "running" && now - e.since < ACTIVITY_SHOW_AFTER_MS),
  );
  const running = visible.filter((e) => e.status === "running").sort((a, b) => a.since - b.since);
  const finished = visible
    .filter((e) => e.status !== "running")
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  const ordered = [...running, ...finished];
  const shown = ordered.slice(0, TRAY_MAX_ROWS);
  const width = Math.max(20, Math.floor(columns) - 1);
  const rows = shown.map((e): TrayRowView => {
    const time =
      e.status === "running"
        ? formatActivityElapsed(now - e.since)
        : `${e.status === "done" ? "done" : e.status === "stale" ? "stopped, resumable" : "failed"} after ${formatActivityElapsed((e.endedAt ?? now) - e.since)}`;
    const tag = TAGS[e.kind];
    const reason = e.status === "failed" && e.reason !== undefined ? ` — ${e.reason}` : "";
    const free = width - 2 - (tag.trim().length > 0 ? tag.length + 1 : 0) - time.length - 3;
    return {
      id: e.id,
      glyph: glyphFor(e.status),
      tone: e.status,
      tag: tag.trim().length > 0 ? tag : "",
      text: clipCells(`${e.label}${reason}`, Math.max(6, free)),
      time,
    };
  });
  const stoppable = running.some((e) => e.kind === "task" || e.kind === "shell");
  const footer =
    running.length === 0
      ? undefined
      : `${running.length} running in background${stoppable ? " · /ps to see or stop (k)" : ""}`;
  const persistent = state.attention ?? EMPTY_ATTENTION;
  const attention = [
    persistent.needsYou > 0 ? `${persistent.needsYou} needs you` : undefined,
    persistent.readyToReview > 0 ? `${persistent.readyToReview} ready to review` : undefined,
  ].filter((row): row is string => row !== undefined).join(" · ");
  // The footer is painted under a two-cell indent.
  return {
    ...(attention.length > 0 ? { attention: clipCells(attention, width - 2) } : {}),
    rows,
    hidden: Math.max(0, ordered.length - shown.length),
    ...(footer !== undefined ? { footer: clipCells(footer, width - 2) } : {}),
  };
}

/**
 * Work the TUI itself waits on that no process row shows: a session loading, an MCP bridge
 * connecting, a process being stopped. `track` passes the promise straight through, so a call site
 * changes only by wrapping it; the tray shows the row while it runs and ✓/✗ when it settles.
 */
export interface BackgroundActivity {
  track<T>(label: string, work: Promise<T>): Promise<T>;
  entries(): readonly TrayEntry[];
  /** Called whenever an entry starts or settles. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export function createBackgroundActivity(clock: () => number = Date.now): BackgroundActivity {
  let seq = 0;
  const live = new Map<string, TrayEntry>();
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const settle = (id: string, status: TrayStatus, reason?: string): void => {
    const entry = live.get(id);
    if (entry === undefined) return;
    live.set(id, {
      ...entry,
      status,
      endedAt: clock(),
      ...(reason !== undefined ? { reason } : {}),
    });
    notify();
  };
  return {
    track(label, work) {
      seq += 1;
      const id = `activity:${seq}`;
      live.set(id, { id, kind: "activity", label, since: clock(), status: "running" });
      notify();
      work.then(
        () => settle(id, "done"),
        // The call site reports the failure in its own (redacted) words; the row only says it failed.
        () => settle(id, "failed"),
      );
      return work;
    },
    entries() {
      const now = clock();
      for (const [id, entry] of live) {
        if (
          entry.status !== "running" &&
          entry.endedAt !== undefined &&
          now - entry.endedAt >= TRAY_LINGER_MS
        )
          live.delete(id);
      }
      return [...live.values()];
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
