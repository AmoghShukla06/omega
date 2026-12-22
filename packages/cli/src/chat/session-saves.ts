/**
 * What this process knows is on disk for each chat session record. The exit line reads it, so "session saved" follows
 * from a write that succeeded and never from what the screen shows.
 */
import type { Message } from "@omega/core";
import { sessionNotSavedExitLine } from "./save-failure.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

interface SessionSaveState {
  /** User messages in the last transcript read from or written to the record. */
  readonly messages: number;
  /** Why the newest save failed; absent while the newest save succeeded. */
  readonly failure?: string;
}

const savesByRecord = new Map<string, SessionSaveState>();

const userRows = (rows: readonly Pick<Message, "role">[]): number => rows.filter((row) => row.role === "user").length;

/** The record holds exactly these rows: they were just read from it or written to it. */
export function noteTranscriptOnDisk(recordId: string, rows: readonly Pick<Message, "role">[]): void {
  savesByRecord.set(recordId, { messages: userRows(rows) });
}

export function noteTranscriptNotSaved(recordId: string, warning: string): void {
  savesByRecord.set(recordId, { messages: savesByRecord.get(recordId)?.messages ?? 0, failure: warning });
}

/**
 * The exit line of a chat that had a turn. `resume` is the command that reopens it. A record this process never read
 * or wrote (a remote controller's) keeps the plain line.
 */
export function sessionExitLine(input: { readonly recordId: string; readonly resume: string }): string {
  if (input.recordId.startsWith("chat-ephemeral-")) return sessionNotSavedExitLine(input.recordId);
  const state = savesByRecord.get(input.recordId);
  if (state === undefined || (state.failure === undefined && state.messages > 0)) return `session saved — ${input.resume}\n`;
  if (state.messages === 0) return `session not saved — ${state.failure ?? "the chat closed before its first message was written"}, so there is nothing to resume\n`;
  return `session saved only up to an earlier message (${state.failure}) — ${input.resume}\n`;
}

/**
 * A submitted message is saved before its model call, except beside a verified answer's receipt: that receipt is the
 * record's current authority until the new turn replaces it, so the message is saved with the replacement instead.
 */
export function canSaveSubmittedMessage(lastReceipt: ChatWorkflowTurnReceipt | undefined): boolean {
  return lastReceipt?.execution.candidateResolution === undefined;
}

/** Shown on resume when the transcript ends in a message nobody answered; undefined when it ends in an answer. */
export function unansweredMessageNote(history: readonly Message[]): string | undefined {
  return history.at(-1)?.role === "user"
    ? "Your last message has no saved answer: the chat closed or the turn was stopped before it finished. Send it again to get one."
    : undefined;
}
