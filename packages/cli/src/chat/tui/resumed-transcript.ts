/**
 * Which persisted conversation rows repaint when a session is resumed, and how.
 *
 * The controller steers the model mid-turn by pushing instructions into history as `role: "user"`
 * (progress/completion/verification gates, tool-convergence and budget guards, browser and
 * structured-row checks). They are persisted with the conversation, which is right — the model must
 * see them again — but a resume repainted every user row, so on `omega chat --continue` the
 * controller's notes to the model came back as the operator's own bubbles. A compaction fold's
 * summary is a user row too, and repainted as a wall the user never typed.
 * It repaints as a labelled summary row instead.
 *
 * Detection is by the exact bracketed headers those producers write (turn-progress-guard.ts,
 * live-controller.ts guard loop, browser-completion-guard.ts, structured-row checks, the post-answer
 * audits), never by a loose "starts with [" rule, so a user message such as `[1] fix the parser` or
 * `[draft] notes` repaints unchanged.
 */
import type { Message } from "@omega/core";
import { COMPACT_SUMMARY_HEADER, readableCompactSummary } from "../auto-compaction.js"; import { isChatPlanContextMessage } from "../plan-file.js"; import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { answerCaveatOf } from "../answer-caveat.js";
import { chatFailedTurnOf, failedTurnCard } from "../session-controls.js";
import type { TuiMessage } from "./types.js";

const STEERING_HEADER_EXACT = new Set([
  "[tool convergence guard]",
  "[compute coverage check]",
  "[context budget guard]",
  "[source-diversity check]",
  "[automatic continuation context]",
  "[verified-answer retry]",
  "[response scope audit]",
  "[execution result reconciliation]",
  "[computed result fidelity guard]",
  "[candidate verification]",
]);

/** Families whose producers vary the header tail (`[implementation progress guard: escalation]`). */
const STEERING_HEADER_FAMILY = /^\[(?:implementation|browser|structured-row|answer contract|candidate resolution) [^\]\n]*\]/u;

/** True for a controller instruction to the model that was stored as a user row. */
export function isRuntimeSteeringText(text: string): boolean {
  const head = text.trimStart();
  if (!head.startsWith("[")) return false;
  const close = head.indexOf("]");
  if (close < 0) return false;
  return STEERING_HEADER_EXACT.has(head.slice(0, close + 1)) || STEERING_HEADER_FAMILY.test(head);
}

function isCompactionSummary(text: string): boolean {
  return text.trimStart().startsWith(COMPACT_SUMMARY_HEADER);
}

/** The turns a summary row stands in for, when its fold recorded them (transcript-turns.ts `transcriptRowTurns`). */
export interface ResumedSummarySpan {
  readonly fromTurn?: number;
  readonly toTurn?: number;
  /** The turns the fold recorded it folded (transcript-turns.ts `compactedTurnsOf`), when it kept the count. */
  readonly foldedTurns?: number;
}

/** A summary row's label, in the words `/history` uses: `summary (turns 1–2)`, `summary (turn 1)`, or `summary`. */
export function compactionSummaryLabel(span: ResumedSummarySpan | undefined): string {
  if (span?.fromTurn === undefined || span.toTurn === undefined) return "summary";
  return span.fromTurn === span.toTurn ? `summary (turn ${span.fromTurn})` : `summary (turns ${span.fromTurn}–${span.toTurn})`;
}

/**
 * The operator-facing repaint of a persisted conversation: the user/assistant exchange, without the
 * controller's steering rows. A compaction summary is a summary row: a system block
 * labelled with the turns it folded (`rowTurns[index]`, from `transcriptRowTurns`). A fenced summary shows its decoded
 * text under one short label; `compactionSummary.text` keeps the stored text. It is not a user turn.
 */
export function resumedConversationMessages(messages: readonly Message[], rowTurns?: readonly ResumedSummarySpan[]): TuiMessage[] {
  const out: TuiMessage[] = [];
  messages.forEach((message, index) => {
    if (message.role !== "user" && message.role !== "assistant") return;
    if (typeof message.content !== "string" || message.content.trim().length === 0) return;
    const id = `resumed-${index}`;
    if (message.role === "user" && isChatPlanContextMessage(message)) return;
    if (message.role === "user" && isCompactionSummary(message.content)) {
      const span = rowTurns?.[index];
      const label = compactionSummaryLabel(span);
      const summary = { label, text: message.content, ...(span?.foldedTurns !== undefined ? { turns: span.foldedTurns } : {}) };
      const readable = readableCompactSummary(message.content);
      out.push({ id, role: "system", text: readable === undefined ? `${label}\n${message.content}` : readableSummaryRowText(label, readable), compactionSummary: summary });
      return;
    }
    if (message.role === "user" && isRuntimeSteeringText(message.content)) return;
    const failedTurn = chatFailedTurnOf(message);
    if (failedTurn !== undefined) {
      // As in the live chat: the reply so far is the assistant's, the failure is a card and not an answer.
      const partial = message.content.includes(failedTurn.partialText) ? failedTurn.partialText : "";
      if (partial.length > 0) out.push({ id: `${id}-partial`, role: message.role, text: partial });
      out.push({ id, role: "system", text: failedTurnCard(failedTurn), failedTurn });
      return;
    }
    out.push({ id, role: message.role, text: message.content });
    const caveat = answerCaveatOf(message);
    if (caveat !== undefined) out.push({ id: `${id}-caveat`, role: "system", text: caveat });
  });
  return out;
}

/**
 * One short neutral label line (`summary of earlier turns (turns 1–2)`), then each decoded body line behind a `│ ` bar;
 * terminal sequences are removed and `**x**` shows as `x`. The fence preamble is for the model and is not painted.
 */
function readableSummaryRowText(label: string, body: string): string {
  const lines = sanitizeExternalTerminalText(body).replace(/\*\*([^*\n]+?)\*\*/gu, "$1").split("\n");
  const bars = lines.map((line) => line.trim().length === 0 ? "│" : `│ ${line.trimEnd()}`);
  return [label.replace(/^summary\b/u, "summary of earlier turns"), ...bars].join("\n");
}
