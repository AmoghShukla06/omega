/**
 * session-shell-jobs — the background shell jobs of the full-screen chat, one table per chat session.
 *
 * A job the model starts with `shell` and `background: true` belongs to the session whose turn started it, so it keeps
 * running after the turn ends and a later turn of that session reads or stops it. Which session a turn sees:
 *   - `/new`, `/clear context` and `/resume` move to another session. The jobs of the one left behind keep running, the
 *     model cannot reach them from the new one, and `/ps` still lists and stops them;
 *   - `/fork` and an edited earlier message continue the same conversation under a new id, so both ids share the jobs;
 *   - `/rewind` keeps the jobs; reads start at the beginning again, since the turns that read them may be gone.
 * Closing the chat stops every job of every session. A headless caller (a messaging channel) has nobody to see or stop a
 * job, so it does not use this table: there a job still ends with its turn.
 */
import { createSessionShellJobs, type SessionShellJobs, type ShellJobView } from "@omega/core";
import { readProcessTable, type PsProcessRow } from "../kill-tree.js";
import type { SnapshotShellJob } from "../process-registry.js";

/** Finished jobs `/ps` keeps showing, over all sessions: the ones that ended last. */
const SHOWN_FINISHED_JOBS = 5;
/** A job that ended this recently is always shown: the tray reads the rows every 10 s and must see how each one ended. */
const JUST_ENDED_MS = 20_000;
/** Sessions left behind whose finished jobs stay readable after a `/resume` back. */
const KEPT_IDLE_SESSIONS = 4;

export interface ChatShellJobs {
  /** The table for a turn of `sessionId`; made on first use. */
  forSession(sessionId: string): SessionShellJobs;
  /** `to` continues the conversation of `from`: both use the jobs of `from`. */
  share(from: string, to: string): void;
  /** A new chat keeps the id of the one it replaces: the old chat's jobs stay listed, out of the new one's reach. */
  setAside(sessionId: string): void;
  /** Turns were taken out of the conversation of `sessionId`. */
  rewound(sessionId: string): void;
  /** `/ps` rows: everything that runs, then the jobs that ended last. */
  rows(currentSessionId: string, now?: number): SnapshotShellJob[];
  /** The process rows that belong to no running job: a job has its own `/ps` row. */
  withoutJobs(processes: readonly PsProcessRow[]): PsProcessRow[];
  /** For a kill aimed at one turn's commands: it never sees a job, not even one with the same command line. */
  readonly turnOnly: { readonly listProcessTable: () => PsProcessRow[] };
  /** Stops a job by its row id. Undefined when `id` names none. */
  stop(id: string): Promise<{ readonly ok: boolean; readonly note: string } | undefined>;
  /** Stops every job, at once and for good. */
  close(): Promise<void>;
}

const runs = (job: ShellJobView): boolean => job.state === "running" || job.leftRunning === true;
const endedAt = (job: ShellJobView): number => Date.parse(job.endedAt ?? job.startedAt);

function endOf(job: ShellJobView): string | undefined {
  switch (job.state) {
    case "running":
      return undefined;
    case "exited":
      return job.leftRunning === true
        ? "command ended, its processes still run"
        : job.exitCode === 0
          ? undefined
          : `exit ${job.exitCode ?? "unknown"}`;
    case "killed":
      return "stopped";
    case "timed_out":
      return "timed out";
    default:
      return "could not run";
  }
}

export function createChatShellJobs(): ChatShellJobs {
  const tables = new Map<string, SessionShellJobs>();
  let asideCount = 0;
  let closing: Promise<void> | undefined;
  const all = (): SessionShellJobs[] => [...new Set(tables.values())];
  const withoutJobs = (processes: readonly PsProcessRow[]): PsProcessRow[] => {
    const groups = new Set(
      all().flatMap((table) =>
        table.view().flatMap((job) => (job.processGroup !== undefined ? [job.processGroup] : [])),
      ),
    );
    return processes.filter((row) => !groups.has(row.pgid));
  };
  const dropIdle = (): void => {
    const idle = [...tables].filter(([, table]) => !table.view().some(runs));
    for (const [id] of idle.slice(0, Math.max(0, idle.length - KEPT_IDLE_SESSIONS))) {
      const table = tables.get(id);
      tables.delete(id);
      if (table !== undefined && ![...tables.values()].includes(table)) void table.reap();
    }
  };
  return {
    forSession(sessionId) {
      const known = tables.get(sessionId);
      if (known !== undefined) return known;
      dropIdle();
      const table = createSessionShellJobs();
      tables.set(sessionId, table);
      if (closing !== undefined) void table.reap();
      return table;
    },
    share(from, to) {
      const table = tables.get(from);
      if (from !== to && table !== undefined) tables.set(to, table);
    },
    setAside(sessionId) {
      const table = tables.get(sessionId);
      if (table === undefined) return;
      tables.delete(sessionId);
      asideCount += 1;
      tables.set(`${sessionId} (left ${asideCount})`, table);
    },
    rewound(sessionId) {
      tables.get(sessionId)?.resetReads();
    },
    rows(currentSessionId, now = Date.now()) {
      const current = tables.get(currentSessionId);
      const jobs = all().flatMap((table) =>
        table.view().map((job) => ({ job, here: table === current })),
      );
      const finished = jobs
        .filter(({ job }) => !runs(job))
        .sort((a, b) => endedAt(a.job) - endedAt(b.job));
      const shown = finished.filter(
        ({ job }, index) =>
          index >= finished.length - SHOWN_FINISHED_JOBS || now - endedAt(job) < JUST_ENDED_MS,
      );
      return [...jobs.filter(({ job }) => runs(job)), ...shown].map(({ job, here }) => {
        const ended = endOf(job);
        return {
          id: job.jobId,
          command: job.commandLine,
          state: runs(job)
            ? "running"
            : job.state === "exited" && job.exitCode === 0
              ? "done"
              : "failed",
          startedAt: job.startedAt,
          detail: here ? "background shell" : "background shell of another chat",
          reportsEnd: true as const,
          ...(ended !== undefined ? { ended } : {}),
          ...(job.lastLine !== undefined ? { output: job.lastLine } : {}),
        };
      });
    },
    withoutJobs,
    turnOnly: { listProcessTable: () => withoutJobs(readProcessTable()) },
    async stop(id) {
      for (const table of all()) {
        const job = table.view().find((shown) => shown.jobId === id);
        if (job === undefined) continue;
        const name = job.commandLine.slice(0, 60);
        if (!runs(job))
          return {
            ok: false,
            note: `that background shell has already ended — nothing to stop: ${name}`,
          };
        const after = await table.stop(id);
        return after !== undefined && runs(after)
          ? {
              ok: false,
              note: `that background shell has not stopped yet — /ps shows when it does: ${name}`,
            }
          : { ok: true, note: `✓ stopped background shell — ${name}` };
      }
      return undefined;
    },
    close() {
      closing ??= Promise.all(all().map((table) => table.reap({ timeoutMs: 5_000 }))).then(
        () => undefined,
      );
      return closing;
    },
  };
}
