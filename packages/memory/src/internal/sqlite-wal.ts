/**
 * The switch of a SQLite file to WAL mode, for a file that several processes may open at the same moment.
 *
 * The switch writes the first page of a new file. While another connection holds the write lock, SQLite refuses it at
 * once with "database is locked": the busy timeout does not apply to it. So of several processes that open a new file
 * together, all but one could fail. {@link switchToWal} tries again until `timeoutMs` has passed.
 *
 * `@omega/core` and `@omega/memory` each keep a copy of this file (packages/core/src/ and packages/memory/src/internal/),
 * because core depends on memory and a package may not import another package's sources. The test beside core's copy
 * keeps the two identical. Internal: no package index exports it.
 */

const SQLITE_BUSY = 5;
const RETRY_MS = 5;

/**
 * Puts the database in WAL mode, or closes the handle and throws. Only the busy answer is tried again; any other error
 * is thrown as it is. A file already in WAL mode needs no switch, so this returns at once even while another process
 * writes to it. The last try can itself wait for a reader's lock, so the whole wait is at most about twice `timeoutMs`.
 * It blocks the thread, as every call of a synchronous SQLite handle does.
 *
 * `store` names the database in the error. The error never holds the file's path, because messages reach crash reports.
 */
export function switchToWal(
  db: { exec(sql: string): void; close(): void },
  store: string,
  timeoutMs: number,
  lockTimeout: (message: string, cause: unknown) => Error = lockedError,
): void {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (error) {
      const errcode = (error as { readonly errcode?: unknown } | null)?.errcode;
      const busy = typeof errcode === "number" && (errcode & 0xff) === SQLITE_BUSY; // the low byte is the primary code
      if (busy && performance.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
        continue;
      }
      db.close();
      if (!busy) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw lockTimeout(
        `Could not switch the ${store} SQLite database to WAL mode within ${timeoutMs} ms: another connection holds it (${reason}).`,
        error,
      );
    }
  }
}

/** Keeps SQLite's own `code`, `errcode` and `errstr`, so a caller that looks for a locked database still finds one. */
function lockedError(message: string, cause: unknown): Error {
  const { code, errcode, errstr } = cause as Record<"code" | "errcode" | "errstr", unknown>;
  return Object.assign(new Error(message, { cause }), { code, errcode, errstr });
}
