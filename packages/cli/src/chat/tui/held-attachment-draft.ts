/**
 * What the composer does with a message held back because its image attachment failed to load. The operator's own
 * message goes back into an empty composer for a retry. Text typed since (the composer stays editable while a turn
 * runs) is never overwritten: the held message goes to input history instead, one ↑ away. A scheduled task's or a
 * `/goal` loop's prompt was never typed by the operator, so it is not put in the composer at all.
 */
export function heldAttachmentDraftAction(input: {
  readonly operator: boolean;
  readonly composerHasText: boolean;
}): "restore" | "remember" | "ignore" {
  if (!input.operator) return "ignore";
  return input.composerHasText ? "remember" : "restore";
}
