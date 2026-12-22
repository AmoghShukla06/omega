// A tool call's decision (UX spec §4.11): the tool's tag in words, its arguments as the model sent them (each field by its
// schema title), a reason (required to reject), and Approve (primary) with Reject (secondary). Editing is a choice of its
// own: "Edit arguments" opens the typed form built from the tool's argument schema (Raw JSON one click away,
// and the only view when the schema has no form), each field the person changed marked "edited" with the model's value
// on hover, and every change checked against the schema as it is typed. It is offered only where the call takes an edit
// (its `allowedDecisions`, when listed, name edit). Approve sends the edited arguments only when something changed, and
// then names the value it approves when the edit is one number with a unit ("Approve EUR 25 (was EUR 80)"), else it reads
// "Approve with edits"; while the editor shows a problem it is disabled, with a line that says what to enter.
// Respond, where offered, closes the foot under Approve and Reject: the instruction box, then its button, which says it skips the call. Reject with an empty reason scrolls
// the Reason box to the middle of the view, clear of the sticky action bar, and focuses it. Its fields' ids are its own
// (formScopes), so two cards for one call on a page (Chat's and the Subagents panel's) each label their own boxes. Where
// the foot is sticky (Chat), the field being edited and the "Edited:" line are kept clear of it (decision-foot-clear.ts):
// as an edit lands and as a field takes focus from the keyboard; a press does not move the control under the pointer.

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { isJsonRecord, TAG_WORDS, toolEdits, type JsonRecord } from "./tool-decision.js";
import { useInputEditor } from "./useInputEditor.js";
import { approvalBlockedWords, approveEditWords, type ApprovalBlock } from "./approval-blocked.js";
import { EDITED_VALUE_WITHHELD } from "../receipts/withheld-labels.js";
import { useRefusedProps } from "../interrupts/decision-refused.js";
import "./calls.css";

export interface ToolDecisionFormProps {
  readonly interrupt: StudioInterrupt;
  readonly busy: boolean;
  /** Problems the server named, by field pointer. */
  readonly problems: ReadonlyMap<string, string>;
  /** A respond decision passes its instruction as `response`. */
  readonly decide: (decision: "approve" | "reject" | "respond", reason: string, edits?: JsonRecord, response?: string) => void;
}

/** The line that says why Approve is blocked and what to enter; `id` is what Approve is described by. */
export function BlockedLine({ id, block, approve }: { readonly id: string; readonly block: ApprovalBlock; readonly approve: string }): ReactElement {
  return <p id={id} className="form-problem decision-blocked" data-testid="decision-blocked">{approvalBlockedWords(block, approve)}</p>;
}

/** Approve's attributes while it is blocked: disabled, and described by the line that says why. */
export function blockedProps(block: ApprovalBlock | undefined, id: string): { readonly disabled?: true; readonly "aria-disabled"?: true; readonly "aria-describedby"?: string; readonly "data-blocked"?: true } {
  return block === undefined ? {} : { disabled: true, "aria-disabled": true, "aria-describedby": id, "data-blocked": true };
}

/** How many tool forms the page has made: each takes the next number as the suffix of its ids. */
let formScopes = 0;

// The foot's clearance (decision-foot-clear.ts) is a separate chunk, outside the page's initial load size
// (build/budgets.mjs): the import starts when this module loads, so it is there before a card is focused or edited.
// While it loads, each call waits for it. A chunk that does not load leaves the foot's default scroll padding (chat.css)
// and `centerUnderFoot` below: an edit, or a field taking focus from the keyboard, that sits under the sticky foot is
// scrolled to the middle of the view.
type FootClear = typeof import("./decision-foot-clear.js");
let footClear: FootClear | undefined;
const footChunk = import("./decision-foot-clear.js").then((module) => (footClear = module), () => undefined);
const withFootClear = (use: (module: FootClear) => void, fallback?: () => void): void =>
  footClear !== undefined ? use(footClear) : void footChunk.then((module) => (module !== undefined ? use(module) : fallback?.()));
const keepClearOfFoot = (foot: HTMLElement | null, focused?: EventTarget | null): void =>
  withFootClear((module) => module.keepClearOfFoot(foot, focused), () => centerUnderFoot(foot, focused));

/** Without the clearance chunk: the focused field (else the "Edited:" line), when the sticky foot covers it, scrolls to the middle of the view. */
function centerUnderFoot(foot: HTMLElement | null, focused?: EventTarget | null): void {
  const form = foot?.closest("form");
  const active = focused ?? document.activeElement;
  const target = active instanceof HTMLElement && form?.contains(active) === true && !foot!.contains(active) ? active : form?.querySelector<HTMLElement>(".tool-edited");
  if (target != null && getComputedStyle(foot!).position === "sticky" && target.getBoundingClientRect().bottom > foot!.getBoundingClientRect().top) target.scrollIntoView?.({ block: "center" });
}

/**
 * Keeps the foot's height reserved on its scroller and the edited field clear of the foot each time `edit` changes (an
 * edit landed, the editor opened or switched) and each time the foot or its scroller changes size.
 */
function useFootClearance(foot: RefObject<HTMLElement>, edit: string): void {
  useLayoutEffect(() => { keepClearOfFoot(foot.current); }, [foot, edit]);
  useEffect(() => {
    let on = true;
    let stop: (() => void) | undefined;
    withFootClear((module) => { if (on && foot.current !== null) stop = module.watchFoot(foot.current); });
    return () => { on = false; stop?.(); };
  }, [foot]);
}

/** A top-level argument's name as the tool's schema titles it ("Amount (EUR)"), else its key. */
export function argumentTitle(schema: unknown, key: string): string {
  const properties = isJsonRecord(schema) && isJsonRecord(schema.properties) ? schema.properties : undefined;
  const property = properties !== undefined && Object.hasOwn(properties, key) ? properties[key] : undefined;
  return isJsonRecord(property) && typeof property.title === "string" && property.title.trim() !== "" ? property.title : key;
}

/** An argument's value as one line: a string as it is, anything else as JSON. */
export function argumentText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
}

/**
 * Arguments as a read-only list, each by its schema title; `was` marks the fields that differ from those values.
 * `withheld`: the keys whose value the server withheld (content capture off). Such a value reads
 * EDITED_VALUE_WITHHELD as plain text, not as a value, and is marked edited from its raw value against `was`.
 */
export function ArgumentList({ args, schema, was, withheld, testId }: {
  readonly args: JsonRecord; readonly schema: unknown; readonly was?: JsonRecord | undefined;
  readonly withheld?: ReadonlySet<string> | undefined; readonly testId: string;
}): ReactElement {
  const keys = Object.keys(args);
  return (
    <dl className="tool-arguments" data-testid={testId}>
      {keys.length === 0 && <dd className="quiet">No arguments.</dd>}
      {keys.map((key) => {
        const edited = was !== undefined && JSON.stringify(was[key]) !== JSON.stringify(args[key]);
        return (
          <div key={key} className="tool-argument" data-argument={key} data-edited={edited}>
            <dt>{argumentTitle(schema, key)}</dt>
            <dd>{withheld?.has(key) === true
              ? <span className="quiet argument-withheld" data-testid="argument-withheld">{EDITED_VALUE_WITHHELD}</span>
              : <code>{argumentText(args[key])}</code>}
            {edited && <span className="quiet"> (edited; was {argumentText(was![key])})</span>}</dd>
          </div>
        );
      })}
    </dl>
  );
}

export function ToolDecisionForm({ interrupt, busy, problems, decide }: ToolDecisionFormProps): ReactElement {
  const original: JsonRecord = isJsonRecord(interrupt.input) ? interrupt.input as JsonRecord : {};
  const tool = interrupt.tool;
  const [reason, setReason] = useState("");
  const [needsReason, setNeedsReason] = useState(false);
  const reasonBox = useRef<HTMLTextAreaElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  // The form's own suffix on its ids keeps each label on this card's box.
  const [scope] = useState(() => `-${(formScopes += 1)}`);
  const input = useInputEditor({ noun: "arguments", testId: "tool", id: `${interrupt.id}${scope}`, scope, schema: tool?.inputSchema, original, busy, problems });
  const canEdit = allowedTakes(interrupt, "edit");
  // The editor opens on Edit arguments, or by itself when the server refused the edited arguments sent (its problems show there).
  const [editing, setEditing] = useState(false);
  const open = canEdit && (editing || problems.size > 0);
  const withEdits = open && input.edited;
  // An edit names the value it approves when it can: "Approve EUR 25 (was EUR 80)"; else "Approve with edits".
  const approveWords = withEdits ? approveEditWords(tool?.inputSchema, original, input.value, input.changed) : "Approve";
  // While the editor shows a problem, Approve is disabled and a line over it says what to enter.
  const blocked = open ? input.blocked : undefined;
  // Respond closes the foot: its instruction box first, then its button, so the instruction is typed before the click.
  const responds = offersRespond(interrupt);
  // The edited field and the "Edited:" line stay clear of a sticky foot as an edit lands, the editor opens or the foot grows.
  useFootClearance(foot, open ? `${input.mode}:${input.changed.join(",")}:${blocked?.path ?? ""}` : "closed");
  // Focus from the keyboard scrolls the field clear of the foot. A field that takes focus from a press (true from the press
  // to its click or a key) is not scrolled: the control stays under the pointer and the click lands on it (round 7).
  const pressed = useRef(false);
  const press = (down: boolean) => () => { pressed.current = down; };

  // Only explicit activation of Approve reaches validation and decision dispatch, never implicit form submission.
  const approve = () => {
    if (blocked !== undefined) return;
    if (!open) { decide("approve", reason); return; }
    const current = input.read();
    if (current !== undefined) decide("approve", reason, toolEdits(original, current));
  };
  const reject = () => {
    if (reason.trim() === "") {
      setNeedsReason(true);
      reasonBox.current?.focus({ preventScroll: true });
      reasonBox.current?.scrollIntoView?.({ block: "center" });
      return;
    }
    decide("reject", reason);
  };
  const reasonId = `reason-${interrupt.id}${scope}`;
  const tag = tool?.tag ?? null;
  const refused = useRefusedProps();
  return (
    <form className="decision-form tool-decision" data-testid="tool-form" data-mode={input.mode} data-editing={open} onSubmit={(event) => event.preventDefault()}
      onPointerDown={press(true)} onMouseDown={press(true)} onClick={press(false)} onKeyDown={press(false)}
      onFocus={(event) => { if (!pressed.current) keepClearOfFoot(foot.current, event.target); }}>
      <p className="tool-call-line">
        <code data-testid="tool-name">{tool?.toolName ?? interrupt.label ?? "tool"}</code>
        {tag !== null && <span className="tool-tag" data-tag={tag} data-testid="tool-tag" title={TAG_WORDS[tag].about}>{TAG_WORDS[tag].word}</span>}
        {canEdit && !open && (
          <button type="button" className="link-button tool-edit" data-testid="tool-edit" onClick={() => setEditing(true)}>Edit arguments</button>
        )}
      </p>
      {open ? input.editor : <ArgumentList args={original} schema={tool?.inputSchema} testId="tool-arguments" />}
      <div className="decision-foot" ref={foot}>
      <label htmlFor={reasonId} className="field-label">Reason <span className="field-optional">(required to reject)</span></label>
      <textarea ref={reasonBox} id={reasonId} className="decision-reason" rows={2} value={reason} data-testid="decision-reason"
        aria-invalid={needsReason} {...(needsReason ? { "aria-describedby": `${reasonId}-problem` } : {})}
        onChange={(event) => { setReason(event.target.value); if (event.target.value.trim() !== "") setNeedsReason(false); }} />
      {needsReason && <p id={`${reasonId}-problem`} className="form-problem" role="alert" data-testid="decision-problem">Add a reason to reject.</p>}
      {blocked !== undefined && <BlockedLine id={`${reasonId}-blocked`} block={blocked} approve={approveWords} />}
      <div className="decision-actions">
        <button type="button" className="button" data-variant="primary" data-testid="decision-approve" aria-busy={busy} onClick={approve}
          {...(refused["aria-disabled"] === "true" ? refused : blockedProps(blocked, `${reasonId}-blocked`))}>{approveWords}</button>
        <button type="button" className="button" data-variant="secondary" data-testid="decision-reject" aria-busy={busy} onClick={reject} {...refused}>Reject</button>
      </div>
      {/* Respond closes the foot, under Approve and Reject: its instruction box, then its button. In Chat the foot is
          sticky at the scroller's bottom (chat.css), so the button stays in view while the arguments above it scroll. */}
      {responds && <RespondControl id={`respond-${interrupt.id}${scope}`} busy={busy} what="call" respond={(response) => decide("respond", "", undefined, response)} />}
      </div>
    </form>
  );
}

import { offersRespond, RespondControl } from "../interrupts/RespondControl.js";
import { allowedTakes } from "../interrupts/approval-edit.js";
