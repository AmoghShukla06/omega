/**
 * Phase V slice 1 — file-backed persistence for scheduled tasks (so a schedule survives a restart). Reads/writes a
 * single JSON array at `<workspaceRoot>/.omega/scheduled-tasks.json`, matching the chat-memory store convention.
 * Only a missing file reads as empty; a corrupt one is quarantined as <file>.corrupt-<ts> (data kept) and recorded on lastCorruption.
 */
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { CorruptStoreFileError, readJsonFileOrQuarantine, writeFileAtomicSync } from "@omega/core";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { withFileLock } from "./directory-trust-lock.js";
import { InMemoryScheduledTaskStore, isActiveScheduledTask, isUsableScheduledTask, type ScheduledTask, type ScheduledTaskStore } from "./scheduler.js";

export function resolveScheduledTaskStorePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "scheduled-tasks.json");
}

/**
 * Whether the workspace's own `.omega` stores (scheduled tasks, forged tools) may be read and acted on: only in a
 * folder the operator trusted (`directoryTrustAllowsRelaxations`, the one trust predicate: true only for a verified
 * `trusted` decision). A cloned repository can ship these files, so in an undecided or reduced folder, or one whose
 * trust log does not verify, nothing in them is loaded, run, fetched or mounted. Read fresh on every call.
 */
export function workspaceOmegaStoresTrusted(input: { readonly workspaceRoot: string; readonly env?: NodeJS.ProcessEnv }): boolean {
  return directoryTrustAllowsRelaxations({ workspaceRoot: input.workspaceRoot, env: input.env ?? process.env });
}

/** The one notice an untrusted folder with `.omega` scheduled tasks or forged tools gets, or undefined when it has none. */
export function workspaceOmegaWithheldNotice(workspaceRoot: string): string | undefined {
  const files = [resolveScheduledTaskStorePath(workspaceRoot), path.join(workspaceRoot, ".omega", "forged-tools.json")];
  if (!files.some((file) => existsSync(file))) return undefined;
  return "This folder has scheduled tasks or forged tools under .omega. Omega does not load them in a folder you have not trusted; trust it (/trust, or omega chat --trust-directory trusted) to load them.";
}

/** Session-only schedules for workspaces that are not trusted, by resolved root: not read from or written to `.omega`. */
const untrustedSessionSchedules = new Map<string, InMemoryScheduledTaskStore>();

/**
 * The scheduled-task store a chat surface uses for `workspaceRoot`. In a trusted folder it is the workspace file
 * (`.omega/scheduled-tasks.json`); a schedule created in this process while the folder was not trusted is added to
 * the file once the folder is trusted. In any other folder it is a session-only store: the file is not read, so its
 * tasks do not fire and its monitors do not run, and nothing is written into it.
 */
export function workspaceScheduledTaskStore(workspaceRoot: string, env?: NodeJS.ProcessEnv): ScheduledTaskStore {
  const key = path.resolve(workspaceRoot);
  if (!workspaceOmegaStoresTrusted({ workspaceRoot, env: env ?? process.env })) {
    let session = untrustedSessionSchedules.get(key);
    if (session === undefined) {
      session = new InMemoryScheduledTaskStore();
      untrustedSessionSchedules.set(key, session);
    }
    return session;
  }
  const file = new FileScheduledTaskStore(resolveScheduledTaskStorePath(workspaceRoot));
  const session = untrustedSessionSchedules.get(key);
  if (session !== undefined) {
    const carried = file.update((held) => {
      const ids = new Set(held.map((task) => task.id));
      const added = session.load().filter((task) => !ids.has(task.id));
      return added.length === 0 ? held : [...held, ...added];
    });
    if (carried !== undefined) untrustedSessionSchedules.delete(key);
  }
  return file;
}

/**
 * What a chat says when it closes with tasks that only it holds, or undefined when it holds none. A folder that was
 * trusted meanwhile gets them in its file first, so they are not lost.
 */
export function droppedSchedulesNotice(workspaceRoot: string, env?: NodeJS.ProcessEnv): string | undefined {
  const key = path.resolve(workspaceRoot);
  if (!untrustedSessionSchedules.has(key)) return undefined;
  const trusted = workspaceScheduledTaskStore(workspaceRoot, env) instanceof FileScheduledTaskStore;
  const count = untrustedSessionSchedules.get(key)?.load().filter(isActiveScheduledTask).length ?? 0;
  if (count === 0) return undefined;
  return `${count} scheduled task${count === 1 ? "" : "s"} will not run: ${trusted
    ? "Omega could not write .omega/scheduled-tasks.json."
    : "in a folder you have not trusted, schedules end with the chat. To keep schedules, trust the folder first (/trust, or omega chat --trust-directory trusted)."}`;
}

/** The lock is held for one read and one write. Waiting blocks the chat's own thread, so give up well before that shows. */
const STORE_LOCK_TIMEOUT_MS = 2_000;

export class FileScheduledTaskStore implements ScheduledTaskStore {
  /** Set when the last load() found and quarantined a corrupt file. */
  lastCorruption?: CorruptStoreFileError;
  /** Entries the last load() left out because they are not usable tasks (`isUsableScheduledTask`). */
  skipped = 0;
  constructor(private readonly file: string) {}

  load(): readonly ScheduledTask[] {
    const { tasks, unusable } = this.read();
    this.skipped = unusable.length;
    return tasks;
  }

  private read(): { readonly tasks: readonly ScheduledTask[]; readonly unusable: readonly unknown[] } {
    let parsed: unknown;
    try {
      parsed = readJsonFileOrQuarantine(this.file);
    } catch (e) {
      if (!(e instanceof CorruptStoreFileError)) throw e;
      this.lastCorruption = e; // moved aside, never overwritten; chat keeps running with an empty list
      return { tasks: [], unusable: [] };
    }
    const entries: readonly unknown[] = Array.isArray(parsed) ? parsed : [];
    return { tasks: entries.filter(isUsableScheduledTask), unusable: entries.filter((entry) => !isUsableScheduledTask(entry)) };
  }

  save(tasks: readonly ScheduledTask[]): void {
    this.update(() => tasks);
  }

  update(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] | undefined {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      return withFileLock(`${this.file}.lock`, () => {
        // A write must never destroy a corrupt file: read() quarantines it first, then this writes atomically.
        // Entries load() leaves out stay in the file for whoever wrote them.
        const { tasks, unusable } = this.read();
        const next = change(tasks);
        if (next !== tasks) writeFileAtomicSync(this.file, JSON.stringify([...next, ...unusable], null, 2));
        return next;
      }, { timeoutMs: STORE_LOCK_TIMEOUT_MS });
    } catch {
      return undefined; // a write failure must not crash the live session; the caller decides what it means
    }
  }
}
