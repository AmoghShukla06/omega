/**
 * final-answer — FAIL-CLOSED finalization for society/elastic turns (DEFECT 2, live audit 2026-08-05 case 2e).
 *
 * The leak: an engaged elastic run ended with one lane done but the task tree still OPEN, and the turn's
 * final assistant message was the model's raw mid-deliberation reasoning ("Let me continue the task tree
 * manually…") presented as the answer. Three rules close that class:
 *   1. NEVER present scratchpad as the answer — `looksLikeReasoningScratchpad` spots first-person process
 *      narration (deliberation markers plus task-tree/workflow meta-vocabulary) so a caller can fall back
 *      to assembled lane outputs or an honest close instead of shipping working notes.
 *   2. NEVER go silent — `guardTaskTreeTurnFinalAnswer` turns an unsettled task-tree turn's leaked (or
 *      empty) final message into an honest could-not-assemble receipt that says what actually happened.
 *   3. NEVER glue process narration to the answer — on a still-open tree the main model short-circuits the
 *      running lanes and SPEAKS FOR them ("…background tasks are still running… I'll provide the result
 *      now") ahead of an otherwise correct answer (re-audit 2026-08-05, re-case 1). The guard strips that
 *      status-preamble lead-in and keeps the substantive content; with nothing substantive behind it, the
 *      honest close fires instead.
 *
 * The detector is deliberately conservative: it only fires on FIRST-PERSON DELIBERATION (the model
 * narrating its own loop), never on topic vocabulary alone — a real answer about task trees stays intact.
 */

/**
 * First-person deliberation markers: the model narrating what IT is about to do or just noticed — working
 * notes, not an answer. Joiner/member prompts demand "output ONLY the result, no preamble", so any of
 * these in a final candidate is already suspicious; two or more is conclusive.
 */
const DELIBERATION_MARKERS: readonly RegExp[] = [
  /\blet me\b/iu,
  /\blooking back\b/iu,
  /\bactually[,.]/iu,
  /\bi (?:can see|need to|should|will now|shall|must|'ll|notice|know|checked|see that|have to)\b/iu,
  /\bmy (?:plan|approach|next step)\b/iu,
];

/**
 * Meta-process vocabulary: the model talking about its own orchestration state (the task tree, workflow
 * receipts, background lanes) rather than the user's request. One deliberation marker PLUS this is enough.
 */
const PROCESS_NARRATION =
  /\b(?:task tree|workflow status|workflow route receipt|background task|run_task_tree|drive_task_tree|inspect_task_tree|task_tree_receipts|continuation hint|dependenc(?:y|ies)|node'?s? (?:is|are|should|depend))\b/iu;

/** True when `text` reads as mid-deliberation reasoning/scratchpad, not a settled answer. */
export function looksLikeReasoningScratchpad(text: string): boolean {
  const candidate = text.trim();
  if (candidate.length === 0) return false;
  let markers = 0;
  for (const marker of DELIBERATION_MARKERS) {
    marker.lastIndex = 0;
    if (marker.test(candidate)) markers += 1;
  }
  if (markers >= 2) return true;
  PROCESS_NARRATION.lastIndex = 0;
  return markers >= 1 && PROCESS_NARRATION.test(candidate);
}

/**
 * Process-status preamble vocabulary (re-audit 2026-08-05 residual): the lead model announcing the OPEN
 * tree's state ("background tasks are still running") or its own hand-off intent ("I'll provide the result
 * now") instead of just answering. A preamble sentence carries orchestration vocabulary plus a status or
 * first-person marker, or is a pure hand-off line — topical prose about task trees matches neither.
 */
const PREAMBLE_PROCESS = /\b(?:background tasks?|task tree|workflow status|run_task_tree|drive_task_tree)\b/iu;
const PREAMBLE_STATUS = /\b(?:still (?:running|pending|in progress|going)|i (?:see|can see|'ll|will)\b)\b/iu;
const PREAMBLE_HANDOFF =
  /\b(?:i'?ll (?:provide|give|share|present)|here (?:is|are) the (?:results?|answers?|final)|provid(?:e|ing) the (?:results?|answers?))\b/iu;

/** The end of a sentence (colon counts — "…result now: <answer>"). */
const SENTENCE_END = /[.!?…:](?:\s|$)/;

function isStatusPreambleSentence(sentence: string): boolean {
  return PREAMBLE_HANDOFF.test(sentence) || (PREAMBLE_PROCESS.test(sentence) && PREAMBLE_STATUS.test(sentence));
}

/**
 * Strip a leading process-status preamble ("the lanes are still running, I'll provide the result now")
 * sentence by sentence, keeping the substantive answer behind it. Returns the ORIGINAL content when no
 * preamble matched, and "" when the preamble was the whole message (the caller then closes honestly).
 */
export function stripTaskTreeStatusPreamble(content: string): string {
  let rest = content;
  let stripped = false;
  // A preamble is one or two sentences; the bound keeps a pathological reply from being eaten sentence by sentence.
  for (let i = 0; i < 4; i += 1) {
    const text = rest.trimStart();
    const end = text.slice(1).search(SENTENCE_END) + 2; // the terminator included; 1 when no sentence ends
    if (end === 1 || !isStatusPreambleSentence(text.slice(0, end))) break;
    rest = text.slice(end).trimStart();
    stripped = true;
    if (rest.length === 0) return "";
  }
  return stripped ? rest : content;
}

/** How the task-tree side of a turn settled — the inputs the fail-closed guard needs (no receipt type coupling). */
export interface TaskTreeTurnSettlement {
  /** The turn's route EXPECTED a task tree (society/elastic override or organism classifier agreement). */
  readonly expected: boolean;
  /** A task-tree tool actually ran this turn. */
  readonly engaged: boolean;
  /** The drive reached `complete` (undefined = the receipts never reported completion either way). */
  readonly driveComplete?: boolean;
}

/**
 * The honest close for an unsettled team run: names what happened, refuses to pass working notes off as
 * an answer, and gives the operator the next move. Plain words, same register as the elastic stopped receipt.
 */
export function unsettledTaskTreeFinalAnswer(): string {
  return (
    "I couldn't assemble a final answer: the team run ended with the task tree still open " +
    "(no settled synthesis), and what remained was working notes, not an answer. " +
    "Re-ask to pick the tree back up, or ask me to answer directly."
  );
}

/**
 * Honest close when a fixed/elastic society engine DID settle but the assembled text is still
 * working notes. Same register as the elastic last-resort receipt — never silent, never a leak.
 */
export function societyWorkingNotesFinalAnswer(): string {
  return (
    "The team finished, but the assembled answer read as working notes, not a final answer — " +
    "I won't pass it off as one. Ask me again, or narrow the task."
  );
}

/**
 * Display-layer fail-closed for a society engine's assembled text (fixed roster or elastic join).
 * Strips a leading process-status preamble, then refuses to present scratchpad as the answer.
 * Empty input stays empty so the caller can take its existing no-final / stopped-early path.
 */
export function presentSocietyFinalAnswer(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const stripped = stripTaskTreeStatusPreamble(trimmed);
  const candidate = stripped.trim().length > 0 ? stripped : "";
  if (candidate.length === 0 || looksLikeReasoningScratchpad(candidate)) {
    return societyWorkingNotesFinalAnswer();
  }
  return candidate;
}

/**
 * FAIL-CLOSED guard for a model-driven task-tree turn's final message. Pass-through unless the turn
 * engaged a task tree that never reached `complete` — then:
 *   - a leading process-status preamble is stripped so the answer starts at the substantive content,
 *   - a scratchpad (or empty, or preamble-only) final message is replaced with an honest
 *     could-not-assemble receipt.
 * A turn whose tree settled, or whose final text reads as a genuine answer, is returned untouched.
 */
export function guardTaskTreeTurnFinalAnswer(content: string, settlement: TaskTreeTurnSettlement): string {
  if (!settlement.expected || !settlement.engaged || settlement.driveComplete === true) {
    return content;
  }
  if (content.trim().length === 0) {
    return unsettledTaskTreeFinalAnswer();
  }
  const stripped = stripTaskTreeStatusPreamble(content);
  if (stripped !== content) {
    return stripped.trim().length === 0 || looksLikeReasoningScratchpad(stripped)
      ? unsettledTaskTreeFinalAnswer()
      : stripped;
  }
  if (looksLikeReasoningScratchpad(content)) {
    return unsettledTaskTreeFinalAnswer();
  }
  return content;
}
