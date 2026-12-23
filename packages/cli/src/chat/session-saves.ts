/**
 * What this process knows is on disk for each chat session record. The exit line reads it, so "session saved" follows
 * from a write that succeeded and never from what the screen shows.
 */
import type { Message } from "@omega/core";
import { oneShotFailureContext } from "./one-shot-turn-failure.js";
import { sessionNotSavedExitLine } from "./save-failure.js";
import { opensTranscriptTurn } from "./transcript-turns.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

interface SessionSaveState {
  /** User messages in the last transcript read from or written to the record. */
  readonly messages: number;
  /** Why the newest save failed; absent while the newest save succeeded. */
  readonly failure?: string;
}

const savesByRecord = new Map<string, SessionSaveState>();

const userRows = (rows: readonly Pick<Message, "role">[]): number =>
  rows.filter((row) => row.role === "user").length;

const noticesByStore = new WeakMap<object, Map<string, string | undefined>>();

/** Another window saved turns in this session. Queued once per record; the chat prints it with `takeSharedSessionNotice`. */
export function noteTurnsFromAnotherWindow(
  store: object,
  recordId: string,
  sessionId: string,
): void {
  const noticesByRecord = noticesByStore.get(store) ?? new Map<string, string | undefined>();
  noticesByStore.set(store, noticesByRecord);
  if (noticesByRecord.has(recordId)) return;
  noticesByRecord.set(
    recordId,
    `Another window is also saving to this session. Both windows' turns are kept, but this chat does not see the other's: /resume ${sessionId} loads them all, /fork <name> continues here on its own.`,
  );
}

/** The notice to print now; undefined when there is none or it was already printed. */
export function takeSharedSessionNotice(store: object, recordId: string): string | undefined {
  const notice = noticesByStore.get(store)?.get(recordId);
  if (notice !== undefined) noticesByStore.get(store)?.set(recordId, undefined);
  return notice;
}

/** The record holds exactly these rows: they were just read from it or written to it. */
export function noteTranscriptOnDisk(
  recordId: string,
  rows: readonly Pick<Message, "role">[],
): void {
  savesByRecord.set(recordId, { messages: userRows(rows) });
}

export function noteTranscriptNotSaved(recordId: string, warning: string): void {
  savesByRecord.set(recordId, {
    messages: savesByRecord.get(recordId)?.messages ?? 0,
    failure: warning,
  });
}

/**
 * The exit line of a chat that had a turn. `resume` is the command that reopens it. A record this process never read
 * or wrote (a remote controller's) keeps the plain line.
 */
export function sessionExitLine(input: {
  readonly recordId: string;
  readonly resume: string;
}): string {
  if (input.recordId.startsWith("chat-ephemeral-")) return sessionNotSavedExitLine(input.recordId);
  const state = savesByRecord.get(input.recordId);
  if (state === undefined || (state.failure === undefined && state.messages > 0))
    return `session saved — ${input.resume}\n`;
  if (state.messages === 0)
    return `session not saved — ${state.failure ?? "the chat closed before its first message was written"}, so there is nothing to resume\n`;
  return `session saved only up to an earlier message (${state.failure}) — ${input.resume}\n`;
}

/** The launch named its provider or model, so a bare `--continue` would reopen the session on the saved default instead. */
export function resumeHint(input: {
  readonly launchArgs: readonly string[];
  readonly launchModel: string;
  readonly model: string;
  readonly sessionId: string;
  readonly recordId: string;
}): string {
  const named =
    input.launchArgs.some((arg) => /^--(?:backend|model)(?:=|$)/u.test(arg)) &&
    input.model === input.launchModel
      ? oneShotFailureContext(input.launchArgs, input.model, input.sessionId, input.recordId).resume
      : undefined;
  const flags = named?.slice(`omega chat --session ${input.sessionId}`.length) ?? "";
  return `resume: omega chat --continue${flags} (or --session ${input.sessionId}${flags})`;
}

/**
 * A submitted message is saved before its model call, except beside a verified answer's receipt: that receipt is the
 * record's current authority until the new turn replaces it, so the message is saved with the replacement instead.
 */
export function canSaveSubmittedMessage(lastReceipt: ChatWorkflowTurnReceipt | undefined): boolean {
  return lastReceipt?.execution.candidateResolution === undefined;
}

/**
 * Shown on resume when the transcript ends in a message nobody answered; undefined when it ends in an answer. Rows the
 * chat wrote itself (a `/compact` summary, the brief `/new --carry` starts with) are nobody's message.
 */
export function unansweredMessageNote(history: readonly Message[]): string | undefined {
  const last = history.filter((row) => row.role !== "user" || opensTranscriptTurn(row)).at(-1);
  return last?.role === "user"
    ? "Your last message has no saved answer: the chat closed or the turn was stopped before it finished. Send it again to get one."
    : undefined;
}
