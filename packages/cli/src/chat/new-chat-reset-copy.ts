/**
 * OMEGA-QA-044 — the words `/new` and `/clear` use for a reset, shared so the two surfaces cannot
 * drift apart. One concern: describing the outcome {@link NewChatResetTarget} truthfully.
 *
 * "this session transcript was reset" is only true when the reset actually emptied the record the
 * operator was in. When the prior conversation was kept and a new session started instead, saying
 * "reset" would hide a session the operator can still resume — so each outcome gets its own copy,
 * and the resumable id is always named.
 */

import type { NewChatResetTarget } from "./new-chat-reset-target.js";

export type { NewChatResetTarget } from "./new-chat-reset-target.js";

/**
 * Human receipt lines for a reset, headline first. `undefined` (a caller that does not report an
 * outcome, e.g. a test seam) keeps the legacy single-line wording.
 */
export function formatChatResetOutcomeLines(
  headline: string,
  reset: NewChatResetTarget | undefined
): readonly string[] {
  if (reset === undefined || reset.kind === "reused") {
    return [`  ${headline} Project memory is preserved; this session transcript was reset.`];
  }
  if (reset.kind === "fresh" || reset.kind === "carried") {
    return [
      `  ${headline} Project memory is preserved${reset.kind === "carried" ? " and the reviewed brief was carried forward" : ""}.`,
      `  Previous conversation kept as ${reset.preserved.sessionId} (${formatTurns(reset.preserved.turns)})`
        + ` — /resume ${reset.preserved.sessionId} returns to it.`,
      `  New turns save in ${reset.sessionId}.`
    ];
  }
  // Nothing was reset on disk here, so "this session transcript was reset" would contradict the
  // very next line. Say what actually happened: the in-process conversation was cleared.
  return [
    `  ${headline} Project memory is preserved; this conversation was cleared in memory.`,
    `  Not saved durably (${reset.reason}) — no session record on disk was changed.`
  ];
}

/** The `reset` block added to `/new` and `/clear` JSON receipts. */
export function chatResetOutcomeJson(
  reset: NewChatResetTarget | undefined
): Record<string, unknown> {
  if (reset === undefined) {
    return {};
  }
  if (reset.kind === "fresh" || reset.kind === "carried") {
    return {
      reset: {
        mode: reset.kind,
        sessionId: reset.sessionId,
        preservedSessionId: reset.preserved.sessionId,
        preservedTurns: reset.preserved.turns,
        preservedTranscript: true,
        ...(reset.kind === "carried" ? { brief: reset.brief } : {}),
        resume: `/resume ${reset.preserved.sessionId}`
      }
    };
  }
  if (reset.kind === "reused") {
    return { reset: { mode: "reused", sessionId: reset.sessionId, preservedTranscript: false } };
  }
  return { reset: { mode: "in-memory-only", reason: reset.reason, durable: false } };
}

function formatTurns(turns: number): string {
  return `${turns} turn${turns === 1 ? "" : "s"}`;
}
