// the words Studio shows where content capture off withholds a reviewer's content, in one place. The server's
// API placeholder for withheld reviewer text is "reviewer note withheld"; Studio shows that to a reader only for a
// reviewer note or instruction text (reasons, recognized instruction copies in outputs), not for an edited argument
// value, which reads EDITED_VALUE_WITHHELD in every decision view (Run record entries, chat tool calls, the chat card).

/** An edited argument value the server withheld (content capture off). */
export const EDITED_VALUE_WITHHELD = "Edited value withheld (content capture off)";
/** A reviewer instruction a Run record entry withholds (content capture off). */
export const INSTRUCTION_WITHHELD = "Instruction withheld (content capture off)";
/** The Run record's disclosure that explains the withheld values. */
export const WHY_HIDDEN = "Why some values are hidden";
/** The docs section on Studio with content capture off (reference/cli/dev.md). */
export const CAPTURE_OFF_DOCS = "https://github.com/future-agi/omega/blob/main/docs/public-docs/reference/cli/dev.md#studio-content-capture-off";

/**
 * The Run record's first line when an entry shown is withheld. `captureOn`: the server does not say content-lane-off, so
 * only the entries' own record says capture was off when they were written.
 */
export function captureOffLead(captureOn: boolean): string {
  return `${captureOn ? "These entries were written with content capture off" : "Content capture is off"}, so this view hides ` +
    "reviewer instructions and edited argument values. Each entry shows the decision, who made it and when.";
}
