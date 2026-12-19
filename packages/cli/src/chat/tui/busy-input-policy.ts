/**
 * busy-input-policy — what the composer's controls DO while something is running, decided once.
 *
 * THE DEFECT THIS OWNS (OMEGA-QA-003 / QA-0014, P1). While `!sleep 30` ran, the footer advertised
 * `agent working · ⌃C stop · ⏎ queue next turn · ⌃S steer now`. The user typed a redirect and pressed
 * Ctrl-S. Nothing happened: no acknowledgement, no change, and the text was still sitting unsent when
 * the turn ended. The byte was delivered — output kept streaming, so no terminal flow-control XOFF was
 * in effect — and the application simply dropped it. `App.tsx` gated the whole handler on
 * `state.status.busy && steerController !== undefined` and then only dispatched a receipt
 * `if (ack.registered)`; `registerSteer` refuses to register when no MODEL turn is in flight, which is
 * exactly the case while a shell command or a slash command holds the HUD. Busy, but not steerable —
 * and the two paths out of that state were both silent.
 *
 * THE RULE. Busy is not one state. A model turn can absorb a steer at a tool boundary; a governed
 * shell command or a slash command cannot — nothing is reading a transcript to course-correct. So the
 * policy has three dispositions and EVERY one of them produces a visible outcome:
 *
 *   steer  — a model turn is live: register it; it folds in at the next boundary.
 *   queue  — busy with work that cannot absorb a steer: run it as the next turn, and say so.
 *   send   — nothing is running: it is an ordinary message.
 *
 * Nothing is ever dropped and nothing is ever silent. The footer reads the same policy as the key
 * handler, so it can no longer advertise a control the current state does not honour.
 *
 * Pure and total: context in, disposition + copy out. No I/O, no React, no ambient state.
 */

/** What the composer's steer control should do right now. */
export type BusySteerDisposition = "steer" | "queue" | "send";

/** Everything the decision depends on. Supplied by the App from live controller + UI state. */
export interface BusyInputContext {
  /** The HUD is showing work in progress (a model turn, a shell command, or a slash command). */
  readonly busy: boolean;
  /**
   * A MODEL turn is in flight and can absorb a steer at its next tool boundary. False while a shell
   * or slash command holds the HUD — the state the P0 fell into.
   */
  readonly modelTurnSteerable: boolean;
}

/**
 * Decide what Ctrl-S (or `/steer`) means right now.
 *
 * Note the ordering: `modelTurnSteerable` is checked BEFORE `busy`, so a model turn that has not yet
 * flipped the HUD still steers rather than falling into the queue.
 */
export function resolveSteerDisposition(context: BusyInputContext): BusySteerDisposition {
  if (context.modelTurnSteerable) {
    return "steer";
  }
  return context.busy ? "queue" : "send";
}

/**
 * The acknowledgement for a steer that could NOT be registered because nothing steerable is running,
 * but which was queued rather than dropped. Names what happened, where the text went, and when it
 * runs — the three things the silent path never said.
 *
 * `runningLabel` is the HUD's own description of the work in progress (`shell: sleep 20s`,
 * `running /setup`), so the receipt explains WHY the steer could not land instead of asserting it.
 */
export function formatSteerQueuedInsteadReceipt(runningLabel?: string): string {
  const what = runningLabel !== undefined && runningLabel.trim().length > 0
    ? `${runningLabel.trim()} is running and cannot take a mid-turn steer`
    : "the work in progress cannot take a mid-turn steer";
  return `↪ ${what} — queued as your next turn; it runs as soon as this finishes. (⌃C stops the current work.)`;
}

/** Ctrl-S with an empty composer and nothing queued: there is no text to steer with. */
export function formatSteerEmptyNotice(): string {
  return "· nothing to steer with — type the correction first, then ⌃S (or /steer <text>).";
}

/** Ctrl-S at an approval card: the turn is waiting on the card, so nothing is steered and the text stays put. */
export function formatSteerAtApprovalNotice(): string {
  return "⌃S cannot steer while this card waits. Answer it first; anything you typed stays in the composer.";
}

/**
 * What ⌃S is advertised as doing right now. Every surface that names the key renders THIS, so the
 * composer footer and the queue preview panel cannot promise different things about one keystroke.
 */
export function busyComposerSteerVerb(modelTurnSteerable: boolean): string {
  return modelTurnSteerable ? "⌃S steer now" : "⌃S queue now";
}

/**
 * The busy footer hint. It advertises steering ONLY when a steer would actually be registered; in the
 * queue state it says what Ctrl-S really does there, so the control and the copy cannot disagree.
 */
export function busyComposerHint(context: BusyInputContext): string {
  return `agent working · ⌃C stop · ⏎ queue next turn · ${busyComposerSteerVerb(resolveSteerDisposition(context) === "steer")}`;
}

/**
 * The composer placeholder while a turn runs. With vim on, the first Esc in INSERT only switches to
 * NORMAL (the composer claims it), so the copy says a second Esc is needed there.
 */
export function busyComposerPlaceholder(context: { readonly queuedCount: number; readonly vimEnabled: boolean }): string {
  const queued = context.queuedCount > 0 ? ` (${context.queuedCount} queued)` : "";
  return `working…${queued} Esc or Ctrl-C to interrupt${context.vimEnabled ? " (vim INSERT: Esc twice)" : ""}`;
}

/**
 * Commands that REPLACE or rewrite the session under the composer — `/new`, `/clear`, a resume
 * (typed, picker or Ctrl-X), `/rewind`, `/delete confirm`, `/undo`, `/redo`. What they do while
 * something is running, decided once.
 *
 * THE DEFECT THIS OWNS. None of them had a busy gate. `/new` beside a live reply reset the backend
 * session and cleared the transcript while the turn's stream kept painting and its settle pushed into
 * the reset history; `/clear` dropped the partial stream and the live tool cards; a picker resume
 * replaced the transcript mid-turn; `/undo` reverted files the running turn was still writing.
 *
 * THE RULE. Refuse, and say how to get there: stop the work first. Queueing is not an option — the
 * turn queue hands its payload to the model as a prompt, so a queued `/new` would become a message.
 * Busy here means anything holding the HUD (a model turn, a shell or a slash command), because every
 * one of those can still write into the transcript or history this command replaces.
 */
export type SessionMutationDisposition = "run" | "refuse";

export function resolveSessionMutationDisposition(context: { readonly busy: boolean }): SessionMutationDisposition {
  return context.busy ? "refuse" : "run";
}

/** The HUD label the live controller shows from `start()` until the session is ready (or failed). */
export const STARTUP_STATUS_LABEL = "starting";

/** `/clear` and `/cls` clear the view only: refused mid-turn because they drop the live stream, not the session. */
const VIEW_ONLY_CLEARS: ReadonlySet<string> = new Set(["/clear", "/cls"]);

/**
 * The one-line refusal: what is running, that nothing changed, and the way through. Startup holds the
 * HUD busy too, but Esc does not end it, so that refusal says to wait instead of to stop.
 */
export function formatSessionMutationRefusedReceipt(command: string, runningLabel?: string): string {
  const label = runningLabel?.trim();
  if (label === STARTUP_STATUS_LABEL) {
    return `⏸ ${command} not run — the session is still starting, and ${command} needs it ready. Nothing was changed. Wait for the ready prompt, then ${command} again.`;
  }
  const what = label !== undefined && label.length > 0 && label !== "ready" ? `${label} is still running` : "work is still running";
  const effect = VIEW_ONLY_CLEARS.has(command) ? "would drop the live output" : "would change the session under it";
  return `⏸ ${command} not run — ${what}, and ${command} ${effect}. Nothing was changed. Press Esc (or /stop) first, then ${command} again.`;
}

const COMPACT_READ_ONLY_FLAGS: ReadonlySet<string> = new Set(["--dry-run", "--preview", "--plan", "--auto"]);

/**
 * A backend slash that REWRITES the live model history in place, so it belongs to the session-
 * mutation rule above: `/compact` replaces the shared history array with a summary, which under a
 * running turn races the turn's own reads and writes of it. Its preview (`--dry-run|--preview|
 * --plan`) and opt-in (`--auto`) forms only read or configure, and stay available mid-turn.
 */
export function isHistoryRewritingSlash(command: string): boolean {
  const words = command.trim().split(/\s+/);
  if (words[0]?.toLowerCase() !== "/compact") {
    return false;
  }
  return !words.slice(1).some((word) => COMPACT_READ_ONLY_FLAGS.has(word.toLowerCase()));
}

/**
 * A backend slash that SWITCHES the live session: `/fork` creates a branch record and moves the live
 * session into it (session-lifecycle-surface → `switchLiveChatSession`). Under a running turn, that
 * turn's settle persisted into the fork and the parent never received the in-flight turn — the same
 * defect as a resume mid-turn. Every form either forks or answers with an argument error, so every
 * form waits for the turn.
 */
export function isSessionSwitchingSlash(command: string): boolean {
  return command.trim().split(/\s+/, 1)[0]?.toLowerCase() === "/fork";
}

/**
 * Valid mutating `/rewind` or `/checkpoint` forms (excluding `--dry-run` and invalid arguments) mutate
 * shared conversation history and/or workspace files on disk and must never race an in-flight turn (SC-001).
 */
export function isMutatingRewindSlash(command: string): string | undefined {
  const words = command.trim().split(/\s+/).filter((word) => word.length > 0);
  const verb = words[0]?.toLowerCase();
  if (verb !== "/rewind" && verb !== "/checkpoint") {
    return undefined;
  }
  let seenCount = false;
  let mode: string | undefined;
  let dryRun = false;
  for (const word of words.slice(1)) {
    if (word === "--json") {
      continue;
    }
    if (word === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (word === "--conversation" || word === "--files" || word === "--both") {
      if (mode !== undefined && mode !== word) {
        return undefined;
      }
      mode = word;
      continue;
    }
    if (!seenCount && /^[1-9]\d{0,5}$/.test(word)) {
      seenCount = true;
      continue;
    }
    return undefined;
  }
  return dryRun ? undefined : verb;
}

/** The refusal label when a backend slash falls under the session-mutation rule, else undefined. */
export function sessionMutatingBackendSlash(command: string): string | undefined {
  if (isHistoryRewritingSlash(command)) {
    return "/compact";
  }
  if (isSessionSwitchingSlash(command)) {
    return "/fork";
  }
  return isMutatingRewindSlash(command);
}
