/**
 * Why a chat save failed, in words a person can act on: the cause, the system's error code and the path it names.
 *
 * The result holds a local path, so it is printed only where the operator reads it (the terminal, `--json`, `--events`).
 * It never goes into an `Error` message or a lifecycle detail, which can reach a crash report.
 */
import type { DurableRunStore } from "@omega/core";
import { ownField } from "../own-fields.js";
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
} from "./terminal-text-sanitizer.js";

const CAUSE_BY_CODE: ReadonlyMap<string, string> = new Map([
  ["EACCES", "permission denied"],
  ["EPERM", "permission denied"],
  ["EROFS", "read-only file system"],
  ["ENOSPC", "no space left on the disk"],
  ["EDQUOT", "disk quota reached"],
  ["ENOTDIR", "a file is in the way of the folder"],
]);

/** The flag that moves the session records out of a folder Omega cannot write to. */
const SESSION_STORE_FIX =
  "Restart with --session-store <file> in a folder you can write to, to keep the chat.";

/**
 * `permission denied (EACCES) at /work/.omega`, or `write failed` when the error names no system code. A string is the
 * message of an error the runtime already flattened into a trace event (`EACCES: permission denied, mkdir '/work/.omega'`).
 */
export function saveFailureReason(error: unknown): string {
  let code: unknown;
  let failedPath: unknown;
  if (typeof error === "string") {
    const match = /\b(E[A-Z]{3,}): [^\n']*(?:'([^'\n]+)')?/u.exec(error);
    code = match?.[1];
    failedPath = match?.[2];
  } else if (error !== null && typeof error === "object") {
    code = Object.getOwnPropertyDescriptor(error, "code")?.value;
    failedPath = Object.getOwnPropertyDescriptor(error, "path")?.value;
  }
  if (typeof code !== "string" || !/^E[A-Z]{3,}$/u.test(code)) return "write failed";
  const where =
    typeof failedPath === "string" && failedPath.length > 0
      ? ` at ${replaceControlCharsWithSpaces(sanitizeExternalTerminalText(failedPath))}`
      : "";
  return `${CAUSE_BY_CODE.get(code) ?? "write failed"} (${code})${where}`;
}

const unavailableStores = new WeakMap<DurableRunStore, string>();
/** The same reason by the stand-in record's id: the full-screen exit line knows the record, not the store. */
const unsavedRecords = new Map<string, string>();

/** Remember why this store could not hold the session's record, so every surface can say it before the first turn. */
export function noteSessionStoreUnavailable(
  store: DurableRunStore,
  recordId: string,
  error: unknown,
): void {
  const reason = saveFailureReason(error);
  unavailableStores.set(store, reason);
  unsavedRecords.set(recordId, reason);
}

export function noteSessionStoreAvailable(store: DurableRunStore): void {
  unavailableStores.delete(store);
}

/** Why nothing in this session can be saved; undefined when its record exists. */
export function sessionStoreUnavailableReason(store: DurableRunStore): string | undefined {
  return unavailableStores.get(store);
}

/** The exit line of a session that has turns and no saved record. */
export function sessionNotSavedExitLine(recordId: string): string {
  return `session not saved — ${unsavedRecords.get(recordId) ?? "the session store was unavailable this run"}, so there is nothing to resume\n`;
}

/** The launch line for a session with no record: what is lost, why, and how to keep it. */
export function sessionNotSavedNotice(reason: string): string {
  return `This chat will not be saved and cannot be resumed: ${reason}. ${SESSION_STORE_FIX}`;
}

/** The words after `not saved to ...:`; a busy store or project keeps its own wording at the caller. */
export function memoryWriteFailureReason(events: readonly { readonly data: unknown }[]): string {
  const errors = events.map((event) =>
    event.data !== null && typeof event.data === "object"
      ? String(ownField(event.data as { error?: unknown }, "error") ?? "")
      : "",
  );
  if (errors.some((error) => /lock|lease|busy/iu.test(error) && !/\bE[A-Z]{3,}: /u.test(error)))
    return "the project is busy";
  const reasons = errors.map((error) => saveFailureReason(error));
  return reasons.find((reason) => reason !== "write failed") ?? "write failed";
}
