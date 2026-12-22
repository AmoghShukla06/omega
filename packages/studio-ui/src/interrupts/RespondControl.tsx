// Respond, a decline with an instruction the agent reads (the call or step does not run). Offered only when the
// interrupt's own `decisions` lists "respond", its `allowedDecisions` (when listed) name it too, and not on a remote MCP
// card. Its button says what it does instead of the call or step ("Respond instead — skips this call"). A blank
// instruction is not sent.

import { useRef, useState, type ReactElement } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { allowedTakes } from "./approval-edit.js";

/** Whether the card offers Respond: the interrupt's own decisions list "respond", its allowedDecisions take it, and it is not a remote MCP call. */
export function offersRespond(interrupt: StudioInterrupt): boolean {
  if (Object.hasOwn(interrupt, "remoteMcp") && interrupt.remoteMcp === true) return false;
  return Object.hasOwn(interrupt, "decisions") && Array.isArray(interrupt.decisions) && interrupt.decisions.includes("respond")
    && allowedTakes(interrupt, "respond");
}

/** The Respond button's words: what it skips. */
export function respondWords(what: "call" | "step"): string {
  return `Respond instead — skips this ${what}`;
}

export interface RespondControlProps {
  /** The instruction box's id, unique on the page. */
  readonly id: string;
  readonly busy: boolean;
  readonly respond: (response: string) => void;
  /** What a response skips: a tool call, or an approval step. */
  readonly what?: "call" | "step";
}

/**
 * Respond's two parts with their shared state: the instruction box and the button that sends it. The tool card puts the
 * button in its sticky action row beside Approve and Reject, so it stays in view while the card's arguments scroll, and
 * the box under that row; a blank instruction shows its problem there and takes focus.
 */
export function useRespond({ id, busy, respond, what = "call" }: RespondControlProps): { readonly box: ReactElement; readonly button: ReactElement } {
  const [text, setText] = useState("");
  const [blank, setBlank] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const send = () => {
    if (busy) return;
    if (text.trim() === "") { setBlank(true); field.current?.focus(); return; }
    respond(text.trim());
  };
  const box = (
    <div className="decision-respond" data-testid="respond">
      <label htmlFor={id} className="field-label">Instruction for the agent <span className="field-optional">(sent in place of the {what === "call" ? "call's result" : "step's output"})</span></label>
      <textarea ref={field} id={id} className="decision-reason" rows={2} value={text} data-testid="respond-text"
        aria-invalid={blank} {...(blank ? { "aria-describedby": `${id}-problem` } : {})}
        onChange={(event) => { setText(event.target.value); if (event.target.value.trim() !== "") setBlank(false); }} />
      {blank && <p id={`${id}-problem`} className="form-problem" role="alert" data-testid="respond-problem">Add an instruction to respond.</p>}
    </div>
  );
  const button = (
    <button type="button" className="button" data-variant="secondary" data-testid="decision-respond" aria-busy={busy} aria-controls={id} onClick={send}>{respondWords(what)}</button>
  );
  return { box, button };
}

/** Respond as one block: the instruction box with its button under it. */
export function RespondControl(props: RespondControlProps): ReactElement {
  const { box, button } = useRespond(props);
  return <>{box}<div className="decision-actions decision-respond-actions">{button}</div></>;
}
