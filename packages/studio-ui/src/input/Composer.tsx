// The composer under the story (STUDIO-10X §6.4 Composer). An agent that takes one text gets a message box: Enter
// sends, Shift+Enter is a new line, ⌘↑ brings back earlier inputs (the hint says so), ⌘. stops a running turn. An agent with a declared form
// gets it, folded after the first turn to one line of what was sent ("order_id A-1001 · amount 129 · country DE") with
// Edit and Run; a long value (a pasted email) is cut at the line's end, never wrapped, and Edit shows it whole. With no schema, a JSON box prefilled with the last input it was given. "JSON" switches any of them to
// the exact input. The input is checked here before anything is sent. While a turn runs, waits for a decision, is
// paused or was interrupted, the composer becomes that state's bar (ComposerBar), so Send, Stop and Continue never
// move. While "Send without a conversation" is on (the conversations list's switch), a line above Send says the turn keeps no conversation, so
// the setting stays in view wherever the rail is (calm rule 11). The message box's words live in the box (useMessageBox):
// no render writes them, so what it shows is what Send sends. Plain text in the JSON box (a sentence) is named under it as
// it is typed, with the sentence written as this agent's JSON; Run says the same and sends nothing; and when the agent
// takes text, Switch to Message (or Form) takes the sentence as it is (composer-shape.ts plainText). An Agent entry's Graph
// gets Chat's message box (its input is the text, sent as the conversation's next chat message), raw JSON behind Advanced input.

import { ownsModalFocus } from "../app/modal-stack.js";
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import type { Json } from "../state/json-patch.js";
import type { FormField } from "./form-schema.js";
import { draftFromValue, draftValue, emptyDraft, formValue, setDraft, textPath, valueProblems, type Draft } from "./form-value.js";
import {
  composerShape, foldedSummary, PLAIN_MESSAGE_SHAPE, jsonRows, messageBack, messageInput, messageOf, notJsonMessage, plainText, plainTextHint, textHome, type InputSchema
} from "./composer-shape.js";
import { ComposerBar, type ComposerPhase } from "./ComposerBar.js";
import { ComposerBox } from "./ComposerBox.js";
import { jsonProblem, jsonProblemWords, lineRange, sendsNote } from "./json-problem.js";
import { fieldsHint, fitProblem, schemaField } from "./json-fit.js";
import { RecentInputs } from "./RecentInputs.js";
import { rememberInput } from "./recall.js";
import { commandKeyLabel } from "../app/platform-keys.js";
import { fieldId, SchemaForm } from "./SchemaForm.js";
import { clearSent, markSent } from "./send-focus.js";
import { useCancelKey } from "./useCancelKey.js";
import { takeCarried } from "./carried-text.js";
import { useMessageBox } from "./useMessageBox.js";
import { useRecall } from "./useRecall.js";
import "./input.css";
import { STATELESS_NOTE } from "./stateless-words.js";
import { touchFirst } from "./touch-first.js";
import { StopAndUndo } from "../run/StopAndUndo.js";
import { useCallerRefusals } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { useComposerRefusal } from "./composer-refusal.js";
import { DeploymentStopNotice } from "../deployment/DeploymentStopNotice.js";

export interface ComposerProps {
  readonly entryId: string;
  readonly agent: string;
  /** The agent's declared input schema; null when it declares none, undefined while it is read. */
  readonly schema: InputSchema | null | undefined;
  /** The conversation's last input, if it has one. */
  readonly lastInput: unknown;
  /** An example input the entry declares (a graph with no schema starts its JSON box from it when it has no last input). */
  readonly example?: Json | undefined;
  /** Where the graph's code is, in words ("agents/nested.ts (export nested)"), for a first-time user who must write its input. */
  readonly where?: string | undefined;
  readonly phase: ComposerPhase;
  /** Sends a turn; a promise says whether it went ahead (false: stopped, as when Add a model was cancelled), and the text is kept until it did. */
  readonly onSend: (input: Json) => void | Promise<boolean>;
  readonly onCancel: () => void;
  readonly onContinue: () => void;
  readonly busy: boolean;
  /** Why the last action did not go through, in words. */
  readonly problem: string | undefined;
  /** Another action is this state's primary (Retry this step on a failed turn): Send is not filled then (calm rule 2). */
  readonly secondary?: boolean;
  /** Send starts a turn that keeps no conversation. */
  readonly stateless?: boolean;
  /** The run options that differ from the defaults, in words (run-options/run-options.ts runOptionsNote): said under the box. */
  readonly runNote?: string | undefined;
  /** Opens Run settings for the next turns (STUDIO-10X §6.4 composer footer); absent where they cannot change. */
  readonly onRunSettings?: (() => void) | undefined;
  /** Opens Run several inputs (one background run per pasted line). */
  readonly onRunMany?: (() => void) | undefined;
  /** Shown in the footer before Run settings (the model choice); absent when there is none. */
  readonly extra?: ReactNode;
  /**
   * The step view holds the story's place (§6.3): the composer stays under it so Send never moves, without its JSON
   * switch, which is about writing the next input, not reading a step (calm rule 14: the step view's budget; it is back
   * with the story). Whatever the box shows (a form, a message, JSON) still sends.
   */
  readonly inspecting?: boolean;
  /** Stops the running turn and puts the conversation back to before it (a native LangGraph thread turn); absent where it cannot. */
  readonly onStopAndUndo?: (() => void | Promise<void>) | undefined;
  /** Opens Edit state and fork from a paused turn when available. */
  readonly onEditStateAndFork?: (() => void) | undefined;
  /**
   * A chat agent's conversation with earlier messages: a message goes with them (the chat's next message), any other input
   * starts a fresh run that does not see them, and the box says so before Run.
   */
  readonly earlierMessages?: boolean | undefined;
  /**
   * An Agent entry (its Graph view): with no declared schema the box is a message box whose input is the text itself, the
   * message Chat sends; raw JSON is behind "Advanced input".
   */
  readonly messageAgent?: boolean | undefined;
  /**
   * Whether a run with this input starts fresh (threads/run-target.ts startsFreshRun): a pause point or a run option
   * sends even a message as a run. Absent: any input but a message does.
   */
  readonly startsFresh?: ((input: unknown) => boolean) | undefined;
  /** Run starts a new conversation (there is no thread yet, and the run keeps one): the caller's list must allow starting one as well as running. */
  readonly startsConversation?: boolean | undefined;
}

/** Said before Run when a run would not see the conversation's earlier messages. */
export const FRESH_RUN_NOTE = "This run starts fresh: it does not see the conversation's earlier messages.";

/** Without the page's rule, only a message (a string with words) goes with the conversation's earlier messages. */
function notAMessage(input: unknown): boolean {
  return typeof input !== "string" || input.trim() === "";
}

/** What the JSON box would send, as far as its kind goes: an object when it is not JSON yet. */
function rawValue(raw: string): unknown {
  try { return JSON.parse(raw) as unknown; } catch { return {}; }
}

export { STATELESS_NOTE };

/** The JSON laid out on lines (two spaces), or undefined when it is not JSON. */
function formatJson(text: string): string | undefined {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return undefined; }
}

/** The one line under the box that says how the next turn is sent: stateless, then the run options set; none by default. */
export function sendNote(stateless: boolean, runNote: string | undefined): string | undefined {
  return [stateless ? STATELESS_NOTE : undefined, runNote].filter((part): part is string => part !== undefined && part !== "").join(" ") || undefined;
}

type Mode = "message" | "form" | "raw";


export function Composer(props: ComposerProps): ReactElement {
  if (props.phase.kind !== "idle" && props.phase.kind !== "running") return <ComposerBar {...props} phase={props.phase} />;
  if (props.schema === undefined) return <div className="composer" aria-busy="true"><p className="quiet composer-loading">Reading what {props.agent} takes…</p></div>;
  return <ComposerEditor key={props.entryId} {...props} schema={props.schema} />;
}

function ComposerEditor({ entryId, agent, schema, lastInput, example, where, phase, onSend, onCancel, busy, problem: actionProblem, secondary = false, stateless = false, runNote, onRunSettings, onRunMany, extra,
  inspecting = false, onStopAndUndo, earlierMessages = false, messageAgent = false, startsFresh = notAMessage, startsConversation = false }: ComposerProps & { readonly schema: InputSchema | null }): ReactElement {
  const shape = messageAgent && schema === null ? PLAIN_MESSAGE_SHAPE : composerShape(schema, lastInput);
  const plain = shape.kind === "message" && shape.plain === true;
  // What the JSON box is checked against and its hint names: the declared schema's fields (any shape of composer).
  const checked = schemaField(schema);
  const field: FormField | undefined = shape.kind === "form" ? checked : undefined;
  // Where a sentence typed in the JSON box goes, and the mode that takes it as it is (none with no schema). A form's
  // example is a sketch of the fields it asks for.
  const home = textHome(shape.kind === "message" && !plain ? shape.key : undefined, field, undefined, lastInput);
  const textAt = field === undefined ? undefined : textPath(field);
  const textMode: Mode | undefined = shape.kind === "message" ? "message" : textAt !== undefined ? "form" : undefined;
  const initial: Mode = shape.kind === "message" ? "message" : field !== undefined ? "form" : "raw";
  const [mode, setMode] = useState<Mode>(initial);
  const { ref: messageRef, read: readMessage, write: writeMessage } = useMessageBox();
  // What was typed on Home's card for this agent is in the box when the conversation opens.
  useEffect(() => {
    const carried = takeCarried(entryId);
    if (carried !== undefined && mode === "message") writeMessage(carried);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [draft, setDraftState] = useState<Draft>(() => (field === undefined ? null : draftFromValue(field, lastInput as Json) ?? emptyDraft(field)));
  const [raw, setRaw] = useState(() => JSON.stringify(lastInput ?? example ?? (shape.kind === "message" ? messageInput(shape, "") : {}), null, 2));
  const [editing, setEditing] = useState(lastInput === undefined);
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(new Map());
  const [problem, setProblem] = useState<string | undefined>();
  const [more, setMore] = useState(false);
  // The text as it stood after a short pause in typing: unfinished JSON is named then, not at every key.
  const [paused, setPaused] = useState(raw);
  useEffect(() => {
    const timer = setTimeout(() => setPaused(raw), 700);
    return () => clearTimeout(timer);
  }, [raw]);
  const box = useRef<HTMLFormElement>(null);
  // A caller the server's list refuses to run (or, with no conversation yet, to start one) is not offered Run (or Send): the box is
  // read-only, Run is off in the refused look, and the reason is a line of its own under the box.
  const refused = useComposerRefusal(startsConversation);
  // The box's own lines (a problem, what the JSON box says about its text) and the refusal are each named by the field, so a screen
  // reader hears both: describedBy joins them rather than one replacing the other.
  const readOnly = refused === null ? {} : { readOnly: true, "aria-readonly": true } as const;
  const describedBy = (...ids: readonly (string | undefined)[]) => {
    const all = [...ids, refused === null ? undefined : "composer-refused"].filter((id): id is string => id !== undefined);
    return all.length === 0 ? {} : { "aria-describedby": all.join(" ") };
  };
  // Run several starts runs without a conversation (POST /studio/v1/runs/batch): off, with the reason, for a caller the list refuses that.
  const runManyRefused = useCallerRefusals("runs:create");
  // The open composer's height, kept on the story (input.css): folded, the composer's room stays at the story's end.
  useEffect(() => {
    const form = box.current;
    const story = form?.parentElement;
    if (form == null || story == null || typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(() => {
      const full = `${form.offsetHeight}px`;
      if (form.offsetHeight > 64 && story.style.getPropertyValue("--composer-full") !== full) story.style.setProperty("--composer-full", full);
    });
    sizes.observe(form);
    return () => sizes.disconnect();
  }, []);
  // The box never shrinks while its text is edited (fixing a mistake can remove a line): it only grows, so Run and the lines above stay where they are.
  const rowsSeen = useRef(0);
  rowsSeen.current = Math.max(rowsSeen.current, jsonRows(raw));
  const running = phase.kind === "running";
  // ⌘. is the Stop button, wherever the cursor is, the ask box included (its title says so).
  useCancelKey(running, onCancel);
  const clear = () => { setProblems(new Map()); setProblem(undefined); setMore(false); };
  // The JSON box and the form start from the conversation's last input; it can arrive after the composer (a page opened
  // on a conversation reads its turns first). Until someone edits them, they follow it, so the note "this is the last
  // input it was given" is always true of what the box shows.
  const touched = useRef(false);
  const lastKey = lastInput === undefined ? undefined : JSON.stringify(lastInput);
  useEffect(() => {
    if (touched.current || lastKey === undefined) return;
    const value = JSON.parse(lastKey) as Json;
    setRaw(JSON.stringify(value, null, 2));
    const shown = field === undefined ? undefined : draftFromValue(field, value);
    if (shown !== undefined) { setDraftState(shown); setEditing(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new last input moves them
  }, [lastKey]);

  // A graph that declares nothing is found to take messages once its last input is read: the box becomes a message box,
  // unless the person has already begun typing JSON.
  useEffect(() => {
    if (shape.kind === "message" && shape.list === true && mode === "raw" && !touched.current) setMode("message");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the shape moving matters
  }, [shape.kind === "message" && shape.list === true]);

  const show = useCallback((value: Json) => {
    touched.current = true;
    if (shape.kind === "message" && mode === "message") {
      const said = messageOf(value, shape.key);
      if (said !== undefined) { writeMessage(said); clear(); return; }
    }
    const recalled = field === undefined ? undefined : draftFromValue(field, value);
    if (mode === "form" && recalled !== undefined) { setDraftState(recalled); setEditing(true); clear(); return; }
    setMode("raw"); setRaw(JSON.stringify(value, null, 2)); clear();
  }, [field, mode, shape, writeMessage]);
  const restore = useCallback((typed: { mode: Mode; text: string; draft: Draft; raw: string }) => {
    setMode(typed.mode); writeMessage(typed.text); setDraftState(typed.draft); setRaw(typed.raw); clear();
  }, [writeMessage]);
  const recall = useRecall(entryId, show, restore);

  // The box takes focus when the conversation is ready for a message (and nobody is typing elsewhere). A form just sent
  // is not ready: it folds to its summary once the turn's input is read, and its first field taking focus meanwhile held
  // it from the decision card the turn raises, which never takes focus from a field (K2, DecisionCard.tsx): when the card
  // came before the fold, it never took focus at all. A box the caller's role may not send from is read-only and takes no focus.
  // On a phone or a touch screen it does not take focus by itself: that opens the keyboard over the story being read;
  // a tap opens the box.
  useEffect(() => {
    if (running || secondary || refused !== null || (mode === "form" && !editing) || touchFirst() || !ownsModalFocus(box.current)) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.closest("input, textarea, select, [contenteditable=true]") !== null) return;
    box.current.querySelector<HTMLElement>("textarea, input, select")?.focus({ preventScroll: true });
  }, [running, secondary, refused, mode, editing]);

  const send = (event?: FormEvent) => {
    event?.preventDefault();
    if (busy || refused !== null) return;
    if (running) { setProblem("This turn is still running: wait for it to end, or Stop it."); return; }
    let value: Json;
    if (mode === "message" && shape.kind === "message") {
      const said = readMessage().trim();
      if (said === "") { setProblem(`Type a message for ${agent} first.`); return; }
      value = messageInput(shape, said);
    } else if (mode === "form" && field !== undefined) {
      const result = formValue(field, draft);
      if (!result.ok) {
        setEditing(true);
        setProblems(new Map(result.problems.map((item) => [item.path, item.message])));
        setProblem(`Fix ${result.problems.length === 1 ? "the field" : `${result.problems.length} fields`} marked above first.`);
        setTimeout(() => document.getElementById(fieldId(result.problems[0]!.path))?.focus(), 0);
        return;
      }
      value = result.value;
    } else {
      try { value = JSON.parse(raw) as Json; } catch (error) {
        // Said at the box, and the box takes focus back: the fix is typed there.
        setProblem(notJsonMessage(raw, home, error));
        box.current?.querySelector<HTMLElement>("#run-input")?.focus({ preventScroll: true });
        return;
      }
      const wrong = checked === undefined ? [] : valueProblems(checked, value);
      if (wrong.length > 0) { setProblem(wrong.map((item) => item.message).join(" ")); return; }
    }
    clear();
    touched.current = false;
    rememberInput(entryId, value);
    // The box keeps focus for the next message, yet a card this turn raises may take it until the box is used again
    // (send-focus.ts, K5). Marked before the send: the turn can fail before the send's answer is in.
    markSent(box.current, document.activeElement);
    const sent = onSend(value);
    const settle = () => { if (mode === "message") writeMessage(""); if (mode === "form") setEditing(false); };
    if (sent instanceof Promise) void sent.then((went) => { if (went) settle(); else clearSent(box.current); }, () => undefined); else settle();
  };

  // A sentence in the JSON box, taken as it is by the mode that takes text: the message box, or the form's text field.
  const takeText = (said: string): boolean => {
    if (textMode === undefined) return false;
    clear();
    touched.current = true;
    if (textMode === "message") { writeMessage(said); setMode("message"); return true; }
    if (textAt === undefined) return false;
    setDraftState((current) => setDraft(current, textAt, said)); setMode("form"); setEditing(true);
    return true;
  };

  const switchMode = () => {
    clear();
    touched.current = true;
    if (mode !== "raw") {
      // An Agent entry's empty message box opens Advanced input on what the JSON box holds: the last message, else `""`.
      if (plain && readMessage().trim() === "" && raw.trim() !== "") { setMode("raw"); return; }
      const value = mode === "message" && shape.kind === "message" ? messageInput(shape, readMessage()) : field === undefined ? {} : draftValue(field, draft);
      setRaw(JSON.stringify(value, null, 2)); setMode("raw"); return;
    }
    let value: Json;
    try { value = JSON.parse(raw) as Json; } catch (error) {
      const said = plainText(raw, true);
      if (said !== undefined && takeText(said)) return;
      setProblem(notJsonMessage(raw, home, error)); return;
    }
    if (shape.kind === "message") {
      const said = messageOf(value, shape.key);
      // More than a message: Back to message, under the box, is the one click out (never a red dead end).
      if (said === undefined) { setMore(true); return; }
      writeMessage(said); setMode("message"); return;
    }
    const shown = field === undefined ? undefined : draftFromValue(field, value);
    if (shown === undefined) { setProblem("The form can't show this input exactly; keep editing it as JSON."); return; }
    setDraftState(shown); setMode("form"); setEditing(true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    // A key in the composer is the person using it again: a card may no longer take focus from it (Enter marks it anew).
    clearSent(box.current);
    const target = event.target as HTMLElement;
    // Esc leaves the box, so the story's single keys (d, w, /) work again.
    if (event.key === "Escape" && target.matches("textarea, input")) { (target as HTMLElement).blur(); return; }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); send(); return; }
    if (event.key === "Enter" && !event.shiftKey && !event.altKey && mode === "message" && target.matches("textarea")) { event.preventDefault(); send(); return; }
    // ⌘↑ / ⌘↓ (Ctrl outside macOS): earlier and later inputs; plain ↑ on the first line of the message box too. Not in a box the
    // caller's role may not send from: a recalled input would be written into a read-only box.
    if (refused !== null) return;
    const arrow = event.key === "ArrowUp" || event.key === "ArrowDown";
    if (!arrow || event.altKey || event.shiftKey) return;
    const onFirstLine = target instanceof HTMLTextAreaElement && !target.value.slice(0, target.selectionStart).includes("\n");
    const onLastLine = target instanceof HTMLTextAreaElement && !target.value.slice(target.selectionEnd).includes("\n");
    const plainOk = !(event.metaKey || event.ctrlKey) && mode === "message" && (event.key === "ArrowUp" ? onFirstLine && readMessage() === "" || recall.position >= 0 : onLastLine && recall.position >= 0);
    if (!(event.metaKey || event.ctrlKey) && !plainOk) return;
    if (recall.step(event.key === "ArrowUp" ? "older" : "newer", { mode, text: readMessage(), draft, raw })) event.preventDefault();
  };

  const folded = mode === "form" && field !== undefined && !editing && lastInput !== undefined;
  const words = mode === "message" ? "Send" : "Run";
  // Plain text in the JSON box: named under it as typed (not an alert: it would speak at every key); Run's problem takes
  // its place. The offer to take the sentence stays beside whichever of the two shows.
  const typedText = mode === "raw" ? plainText(raw) : undefined;
  const hint = problem === undefined && typedText !== undefined ? plainTextHint(typedText, home) : undefined;
  const offered = mode === "raw" && textMode !== undefined && !inspecting && (hint !== undefined || problem !== undefined) ? plainText(raw, true) : undefined;
  // Says what is wrong in the JSON while it is typed, at its line; text that only stops early is not a mistake yet (Run says it).
  const found = mode === "raw" && typedText === undefined ? jsonProblem(raw) : undefined;
  const live = problem === undefined && found !== undefined && !found.unfinished ? jsonProblemWords(found) : undefined;
  const unfinished = problem === undefined && found !== undefined && found.unfinished && paused === raw ? jsonProblemWords(found) : undefined;
  const fit = mode === "raw" && found === undefined && typedText === undefined ? fitProblem(agent, raw, plain, checked) : undefined;
  const sends = mode === "raw" && found === undefined && typedText === undefined && !plain ? sendsNote(raw) : undefined;
  const formatted = mode === "raw" && raw.trim() !== "" && found === undefined && typedText === undefined ? formatJson(raw) : undefined;
  // JSON that is more than a message, for an entry that takes one: the mode is said, with the one click back.
  const back = mode === "raw" && shape.kind === "message" && !inspecting ? messageBack(raw, shape.key) : undefined;
  const rawDescribed = problem !== undefined ? "composer-problem" : live !== undefined ? "composer-json-live" : hint !== undefined ? "composer-json-hint" : fit !== undefined ? "composer-json-fit" : undefined;
  // The box is marked invalid (and red) only when Run is stopped by what it says; the quiet note for an Agent that takes one
  // message (Run still goes) only describes it.
  const rawInvalid = rawDescribed !== undefined && !(rawDescribed === "composer-json-fit" && plain);
  // What else the next turn can be: inline beside Send, or, in an Agent entry's Graph, behind its one Options button.
  const choices = (
    <>
        {(shape.kind !== "raw" || field !== undefined) && !inspecting && (
          <button type="button" className="text-button" onClick={switchMode} data-testid="input-mode">{mode === "raw" ? (shape.kind === "message" ? "Message" : "Form") : plain ? "Advanced input" : "JSON"}</button>
        )}
        {extra}
        {!running && !inspecting && onRunMany !== undefined && (
          // The button and its reason stack in one column (.refused-control), so the reason is a line under Run several, never beside it in the footer's row.
          <span className="refused-control">
            <button type="button" className="text-button" onClick={onRunMany} data-testid="run-many-open" disabled={runManyRefused !== null}
              title={runManyRefused ?? "Start one run per line, without a chat"} {...(runManyRefused === null ? {} : { "data-refused": "true" })}>Run several</button>
            <RefusedNote reason={runManyRefused} className="refused-line" />
          </span>
        )}
        {/* Run settings for the next turns (§6.4): not while a turn runs (they apply to the next one). */}
        {!running && onRunSettings !== undefined && (
          <button type="button" className="text-button" onClick={onRunSettings} data-testid="run-settings-open" title="Run settings for the next turns">Run settings</button>
        )}
    </>
  );
  return (
    <form ref={box} className="composer" onSubmit={send} onKeyDown={onKeyDown} noValidate data-testid="input-editor" data-mode={mode === "message" ? "message" : mode}
      onInput={() => clearSent(box.current)} onPointerDown={() => clearSent(box.current)} onBlur={() => clearSent(box.current)}
      data-ready="true">
      <DeploymentStopNotice />
      <ComposerBox
        field={<>
      {mode === "message" && shape.kind === "message" && (
        <>
          <label htmlFor="composer-message" className="sr-only">{`Message ${agent}`}</label>
          {/* Not controlled: its words live in the box, which no render writes (useMessageBox). */}
          <textarea id="composer-message" ref={messageRef} className="composer-message" rows={2} placeholder={`Message ${agent}`} data-testid="composer-message" data-field={`/${shape.key}`}
            onChange={() => { recall.leave(); if (problem !== undefined) setProblem(undefined); }}
            aria-invalid={problem !== undefined} {...describedBy(problem === undefined ? undefined : "composer-problem")} {...readOnly} />
        </>
      )}
      {folded && (
        <p className="composer-summary" data-testid="composer-summary">
          {/* One line, however long the input (a pasted email in a note field): the story keeps the screen, and Edit is the
              one click that shows every value in full (calm rule 15); the whole line is also its hover title. */}
          <code title={foldedSummary(lastInput)}>{foldedSummary(lastInput)}</code>
          <button type="button" className="text-button" onClick={() => setEditing(true)} data-testid="composer-edit">Edit</button>
        </p>
      )}
      {mode === "form" && field !== undefined && !folded && (
        <div className="composer-form">
          <SchemaForm field={field} draft={draft} problems={problems} readOnly={refused !== null} collapseOptional
            onChange={(path, next) => { touched.current = true; setDraftState((current) => setDraft(current, path, next)); recall.leave(); }} />
        </div>
      )}
      {mode === "raw" && (
        <>
          <label htmlFor="run-input" className="field-label composer-raw-label">Input (JSON)</label>
          <textarea id="run-input" className="json-field" spellCheck={false} rows={rowsSeen.current} value={raw} data-testid="run-input"
            onChange={(event) => { touched.current = true; setRaw(event.target.value); recall.leave(); if (problem !== undefined) setProblem(undefined); }}
            aria-invalid={rawInvalid} {...describedBy(rawDescribed)} {...readOnly} />
          {schema === null && (
            <p className="quiet composer-note" data-testid="input-note">
              {lastInput !== undefined ? `This is the last input ${agent} ran with. Change it, then Run.`
                : example !== undefined ? `This is an example of what ${agent} takes. Change it, then Run.`
                  : plain ? `${agent} takes one message: write it in double quotes, for example "Where is my order?". Any other JSON is sent as its text.`
                  : `${agent} doesn't list what it takes. Write the input as JSON, for example {"topic": "refunds", "depth": 2}; the keys are the ones its own code reads.`}
            </p>
          )}
          {fieldsHint(agent, checked) !== undefined && <p className="quiet composer-note" data-testid="input-note">{fieldsHint(agent, checked)}</p>}
          {schema === null && !plain && lastInput === undefined && example === undefined && (
            <p className="quiet composer-note" data-testid="input-where">{`What does this graph expect? Look in ${where ?? "its code"}.`}</p>
          )}
          {/* Format and an earlier input write into the box: not offered where the box is read-only (the caller's role may not run). */}
          {refused === null && formatted !== undefined && formatted !== raw && (
            <button type="button" className="text-button json-format" data-testid="input-format" onClick={() => { touched.current = true; setRaw(formatted); }}>Format</button>
          )}
          {schema === null && refused === null && (
            <RecentInputs entryId={entryId} pick={(value) => { touched.current = true; setRaw(JSON.stringify(value, null, 2)); recall.leave(); clear(); }} />
          )}
        </>
      )}
      {/* One place for what the JSON box says about its text, drawn whether or not it has words, so a message arriving while typing
          moves nothing. A form or a message box says something here only after Run, so it keeps no empty line (a folded form stays one line). */}
      {(mode === "raw" || problem !== undefined) && <div className="composer-status" data-testid="input-status" data-reserved={mode === "raw" ? "true" : undefined}>
        {problem !== undefined
          ? <p key="problem" id="composer-problem" className="form-problem" role="alert" data-testid="input-problem">{problem}</p>
          : live !== undefined ? (
            <p key="live" id="composer-json-live" className="form-problem" data-testid="input-json-live">{live}
              {found !== undefined && (
                <> <button type="button" className="text-button" data-testid="input-json-goto" onClick={() => {
                  const area = box.current?.querySelector<HTMLTextAreaElement>("#run-input");
                  if (area === null || area === undefined) return;
                  const { start, end } = lineRange(area.value, found.line);
                  area.focus(); area.setSelectionRange(start, end);
                }}>Show line {found.line}</button></>
              )}
            </p>
          )
            : unfinished !== undefined ? <p key="unfinished" id="composer-json-unfinished" className="quiet composer-note" data-testid="input-json-unfinished">{unfinished}</p>
              : hint !== undefined ? <p key="hint" id="composer-json-hint" className="form-problem" data-testid="input-json-hint">{hint}</p>
                : fit !== undefined ? <p key="fit" id="composer-json-fit" className={plain ? "quiet composer-note" : "form-problem"} role={plain ? "status" : undefined} data-testid="input-json-shape">{fit}</p>
                : sends !== undefined && <p key="sends" id="composer-send-note" className="quiet composer-note" data-testid="input-send-note">{sends}</p>}
      </div>}
      {offered !== undefined && (
        <button type="button" className="text-button json-offer" data-testid="input-json-switch" onClick={() => takeText(offered)}>
          {textMode === "message" ? "Switch to Message" : "Switch to Form"}
        </button>
      )}
      {back !== undefined && (
        <p className="quiet composer-note" role="status" data-testid="input-json-mode">
          {more ? "This input is more than a message" : "JSON input"} · <button type="button" className="text-button" data-testid="input-back-message"
            onClick={() => { clear(); touched.current = true; writeMessage(back); setMode("message"); }}>Back to message</button>
        </p>
      )}
        </>}
        hint={<>
        <span className="composer-hint quiet">
          {recall.position >= 0 ? <span data-testid="input-recall" aria-live="polite">Earlier input {recall.position + 1} of {recall.count}</span>
            : recall.count > 0 ? <span><kbd>{commandKeyLabel()}</kbd><kbd>↑</kbd> earlier</span> : null}
        </span>
        </>}
        options={messageAgent ? choices : undefined}
        actions={<>
          {!messageAgent && choices}
        {running && onStopAndUndo !== undefined && <StopAndUndo testId="run-stop-undo" onUndo={onStopAndUndo} />}
        {running
          ? <button type="button" className="button" data-variant="secondary" data-testid="run-action" data-part="send" onClick={onCancel} title="Stop this turn (⌘.)">Stop</button>
          : <button type="submit" className="button" data-variant={secondary ? "secondary" : "primary"} data-testid="run-submit" data-part="send" aria-busy={busy}
            disabled={refused !== null} title={refused ?? `${words} (${mode === "message" ? "Enter" : "⌘↵"})`} {...(refused === null ? {} : { "data-refused": "true" })}>
            {words} <span aria-hidden="true">↵</span></button>}
        </>}
        note={refused !== null ? <p id="composer-refused" className="quiet composer-note" data-testid="composer-refused"><RefusedNote reason={refused} /></p> : undefined} />
      {actionProblem !== undefined && <p className="form-problem" role="alert" data-testid="run-problem">{actionProblem}</p>}
      {earlierMessages && startsFresh(mode === "raw" ? rawValue(raw) : mode === "message" && shape.kind === "message" ? messageInput(shape, "message") : {}) && <p className="quiet composer-note" data-testid="run-fresh-note">{FRESH_RUN_NOTE}</p>}
      {sendNote(stateless, runNote) !== undefined && <p className="quiet composer-note" data-testid="run-note">{sendNote(stateless, runNote)}</p>}
    </form>
  );
}
