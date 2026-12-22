import type { ChatConfirmDeclineCause } from "./types.js";

/**
 * WHY A TOOL DID NOT RUN, IN WORDS THE MODEL CANNOT MISREAD.
 *
 * Three different things arrived at the model as the same `{ approval: "rejected", reason }`:
 *
 *   1. the operator looked at the card and chose deny;
 *   2. nobody answered — the turn was stopped at the card, or an unattended auto-deny fired;
 *   3. the sandbox policy refused the command before any card was shown.
 *
 * Measured in the release persona simulation (cautious-delete): the sandbox refused
 * `find . -name '*.js' -delete` with no prompt, and the answer told the user "the approval gate
 * refused the deletion command". And a card that timed out read, to the model, exactly like an
 * operator's "no", so the model promised not to try again. Each cause now has its own sentence, and
 * every sentence keeps the prefix the surfaces already route on (`Declined: ` for 1–2, the sandbox's own
 * `Sandbox … denied by policy` for 3), so a decline still never renders as a broken tool.
 */

/** The words that mark cause 1 — the operator's own deny. The TUI card keys its headline on them. */
export const APPROVAL_CHOSE_DENY_MARK = "the operator chose deny";

/** The words that mark cause 2 — the prompt got no answer. The TUI card keys its headline on them. */
export const APPROVAL_NO_ANSWER_MARK = "no answer —";

/** A confirmation could not be shown because chat had no interactive channel. */
export const NO_INTERACTIVE_CHANNEL_REFUSAL = "no_interactive_channel: ";

/** Appended to a sandbox policy refusal the gate reports before any prompt (cause 3). */
export const SANDBOX_REFUSED_BEFORE_PROMPT =
  "— the sandbox policy refused this before any approval prompt; the operator was not asked and did not decline it.";

/**
 * The model-facing reason for a confirmation that came back "no". `subject` names the action
 * ("the edit to a.ts", "this high-risk command (recursive_force_remove)"); `legacy` is the gate's
 * neutral sentence, kept for a surface that never says why (`reportDecline` not called).
 */
export function approvalDeclineReason(subject: string, cause: ChatConfirmDeclineCause | undefined, legacy: string): string {
  switch (cause) {
    case "denied":
      return `Declined: ${APPROVAL_CHOSE_DENY_MARK} on the approval prompt for ${subject}.${scriptDeniedNextStep(subject)}`;
    case "interrupted":
      return `Declined: ${APPROVAL_NO_ANSWER_MARK} the approval prompt for ${subject} was interrupted before anyone answered (the turn was stopped). The operator did not decline it; it did not run.`;
    case "timed_out":
      return `Declined: ${APPROVAL_NO_ANSWER_MARK} the approval prompt for ${subject} timed out with nobody answering. The operator did not decline it; it did not run.`;
    case "no_interactive_channel": {
      const recovery = /^the orchestration script(?: \(sha256 [a-f0-9]{12}\))?$/u.test(subject)
        ? "Rerun the same omega chat command (for example, `omega chat --orchestration-scripts`)"
        : "Rerun `omega chat`";
      return `${NO_INTERACTIVE_CHANNEL_REFUSAL}no interactive channel was available to approve ${subject}.\n${recovery} in an interactive terminal (TTY) and ask again to see the approval card.`;
    }
    default:
      return legacy;
  }
}

/** The metadata a decision carries so the runtime can label the tool result (`refusedBy`). */
export function approvalDeclineMetadata(cause: ChatConfirmDeclineCause | undefined): { readonly metadata?: { readonly declineCause: ChatConfirmDeclineCause } } {
  return cause === undefined ? {} : { metadata: { declineCause: cause } };
}

/** A sandbox refusal the gate reports BEFORE any prompt, said as exactly that. */
export function sandboxPolicyRefusalReason(refusal: string): string {
  const head = refusal.replace(/[\s.]*$/u, "");
  return `${head} ${SANDBOX_REFUSED_BEFORE_PROMPT}`;
}

/**
 * what an operator's deny of an orchestration script card means, said to the model and to a line-mode
 * reader: no script code ran, and asking again in the chat raises the card again (a new card for the same bytes).
 */
export const ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP =
  " The script did not run. To run it, ask again in the chat and the approval card opens again.";

/** {@link ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP} for an orchestration-script subject; empty for any other. */
function scriptDeniedNextStep(subject: string): string {
  return /^the orchestration script(?: \(sha256 [a-f0-9]{12}\))?$/u.test(subject) ? ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP : "";
}

/**
 * A decline reason without {@link ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP}, for the full-screen decline card, whose own
 * closing line says the same thing (it did not run; ask again to bring the card back).
 */
export function withoutScriptDeniedNextStep(reason: string): string {
  return reason.endsWith(ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP) ? reason.slice(0, -ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP.length) : reason;
}

/**
 * Opens the reason of a tool call a workspace PreToolUse hook refused. The hook's own words alone did not say that
 * a hook was the cause, so the model and the reader both took a block for a broken tool.
 */
export const HOOK_REFUSAL_PREFIX = "Blocked by a PreToolUse hook in .omega/hooks.json";

/** {@link HOOK_REFUSAL_PREFIX} for a hook the managed settings define: it runs in every folder, with or without a hooks file. */
export const MANAGED_HOOK_REFUSAL_PREFIX = "Blocked by a PreToolUse hook in the managed settings of this computer";
