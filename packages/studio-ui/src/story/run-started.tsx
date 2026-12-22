// Studio step 3: the shown turn's one line at its top, "Run started", and in that same place what the run gave
// once it settles: its status with the answer's first line ("Run started → Done: Hi there!"), the step's error as the
// failure card says it ("Run started → Failed: …"), or the step that waits for a person ("Run started → Waiting for you:
// Warehouse check"). It is read from the run's status, so it stays while the turn is shown: no toast, no timer. It is one
// line, cut to the turn's width with its full words in its title; the page's one status for a screen reader stays the run
// line's (RunLineView), so this line is no second live region.

import type { ReactElement } from "react";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { plainWords } from "../graph/node-preview.js";
import { answerText, type AnswerShape } from "../render/answer-shape.js";
import { isRejectedRun, runLook, type RunPhase } from "../run/status.js";

/** At most this many characters of what the run gave go on the line (its title and the turn below hold the rest). */
const DETAIL_MAX = 160;

/** The first line of an answer that says something, as plain words: markdown marks dropped, fences and rules skipped. */
export function firstLine(text: string): string {
  for (const raw of text.split("\n")) {
    if (/^\s*(?:`{3,}|~{3,})/.test(raw) || /^\s{0,3}(?:[-*_]\s*){3,}$/.test(raw)) continue;
    const line = plainWords(raw).replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*)+/, "").replace(/\s+/g, " ").trim();
    if (line !== "") return line;
  }
  return "";
}

const clipped = (text: string) => (text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1).trimEnd()}…` : text);

/**
 * The line's words (pure): "Run started" leads ("Run queued" while it waits its turn to start), then " → " and the status,
 * with what the run gave after a colon when there is something to say. `failure` is the failed step's error as the
 * failure card says it (TurnView: not a step omega dev's stop cut off), or a rejection's reason.
 */
export function runStartedWords(status: RunPhase, view: Pick<StudioRunView, "steps"> | undefined, answer: AnswerShape | undefined,
  failure: string | undefined, title: (nodeId: string) => string): { readonly words: string; readonly full: string } {
  const lead = `${status === "queued" ? "Run queued" : "Run started"} → ${runLook(status, view).word}`;
  const waiting = status === "waiting" ? (view?.steps ?? []).filter((step) => step.status === "waiting").at(-1) : undefined;
  const detail = status === "succeeded" ? (answer === undefined ? "" : firstLine(answerText(answer)))
    : status === "failed" || isRejectedRun(status, view) ? firstLine(failure ?? "")
      : waiting !== undefined ? title(waiting.nodeId) : "";
  return detail === "" ? { words: lead, full: lead } : { words: `${lead}: ${clipped(detail)}`, full: `${lead}: ${detail}` };
}

export function RunStartedLine({ status, view, answer, failure, title }: {
  readonly status: RunPhase; readonly view: StudioRunView | undefined; readonly answer: AnswerShape | undefined;
  readonly failure: string | undefined; readonly title: (nodeId: string) => string;
}): ReactElement {
  const { words, full } = runStartedWords(status, view, answer, failure, title);
  return (
    <p className={`turn-run-started tone-${runLook(status, view).tone}`} data-testid="run-started" data-status={status} title={full}>{words}</p>
  );
}
