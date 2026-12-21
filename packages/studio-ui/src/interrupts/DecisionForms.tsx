// The forms a decision is made with (UX spec §4.11): an approval's reason with Approve (primary) and Reject (a
// reason is required, and asked for here before anything is sent), and a wait's answer, built from its
// `answerSchema` with "Raw JSON" one click away (a schema the form cannot show says so above the JSON box). A refused answer shows each failing path under its field (in
// the form) or as a list (Raw JSON); nothing is greyed out while a decision is on its way.

import { useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import type { Json as JsonValue } from "../state/json-patch.js";
import { draftValue, emptyDraft, formValue, setDraft, type Draft } from "../input/form-value.js";
import { SchemaForm } from "../input/SchemaForm.js";
import { stillRefused } from "./answer-fields-clear.js";
import { useLangGraphEntry } from "./langgraph-entry.js";
import { answerFormOf, answerFromRawText, graphChecksWords, rawAnswerPlaceholder, rawAnswerWords, isLangGraphWait, uncheckedAnswerKeywordOf, uncheckedSchemaWords, unbuiltFormWords } from "./answer-schema.js";
import { isToolInterruptWait } from "./decision-words.js";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { buildCommand, commandNodesOf, commandSendPairsOf, emptyCommandDraft, type CommandDraft, type LangGraphCommandInput } from "./command-input.js";
import { CommandEditor } from "./CommandEditor.js";
import { approvalCalls, callsDecision } from "./approval-calls.js";
import { useKept } from "./kept-drafts.js";
import { useRefusedProps } from "./decision-refused.js";

export interface DecisionFormProps {
  readonly interrupt: StudioInterrupt;
  readonly busy: boolean;
  /** Problems the server named, by field pointer (`` for the answer itself). */
  readonly problems: ReadonlyMap<string, string>;
  readonly decide: (decision: "approve" | "reject" | "answer" | "respond", reason: string, answer?: JsonValue, edits?: JsonRecord, calls?: Readonly<Record<string, boolean>>, response?: string) => void;
}

/** A LangGraph entry's wait: the answer may carry a native Command, which goes on the resume route (not `decide`). */
export interface WaitCommand {
  /** The nodes goto can name. */
  readonly nodes: readonly string[];
  /** The entry takes Send targets and update pairs. */
  readonly sendPairs: boolean;
  /** Answers with the Command: one resume of the run. Only called when goto or update was set. */
  readonly send: (answer: JsonValue, command: LangGraphCommandInput) => void;
}

/** The Command a wait on this entry's graph offers: undefined unless the graph is a LangGraph bridge entry's. */
export function waitCommandFor(graph: StudioGraphDocument | undefined, send: WaitCommand["send"]): WaitCommand | undefined {
  const nodes = commandNodesOf(graph);
  return nodes === undefined ? undefined : { nodes, sendPairs: commandSendPairsOf(graph), send };
}

export function ApprovalForm({ interrupt, busy, problems, decide, othersWaiting = 0, othersNames = [] }: DecisionFormProps & {
  /** How many other questions this run waits for: a rejection ends the run, so they are withdrawn with it. */
  readonly othersWaiting?: number;
  /** Their names, for the confirm: it says which questions the rejection cancels. */
  readonly othersNames?: readonly string[];
}): ReactElement {
  const [reason, setReason] = useKept(interrupt.id, "reason", () => "");
  const [needsReason, setNeedsReason] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const reasonField = useRef<HTMLTextAreaElement>(null);
  // Reject with no reason asks for one where it goes: the Reason field takes focus with the line under it. With other
  // questions waiting, the person is told the run ends before anything is sent.
  // The confirm stays only while it is true: a reason is typed and other questions still wait.
  const confirmOpen = confirming && othersWaiting > 0 && reason.trim() !== "";
  const canApprove = offersReviewDecision(interrupt, "approve");
  const canReject = offersReviewDecision(interrupt, "reject");
  const reject = () => {
    if (!canReject) return;
    if (reason.trim() === "") { setNeedsReason(true); reasonField.current?.focus(); return; }
    if (othersWaiting > 0) { setConfirming(true); return; }
    decide("reject", reason);
  };
  const id = `reason-${interrupt.id}`;
  const calls = canApprove && interrupt.kind === "approval" ? approvalCalls(interrupt.input) : [];
  const separate = calls.length >= 2;
  // Every call starts checked; what is unchecked is sent as denied.
  const [uncheckedIds, setUnchecked] = useKept<readonly string[]>(interrupt.id, "unchecked", () => []);
  const unchecked = new Set(uncheckedIds);
  const checked = new Set(calls.filter((call) => !unchecked.has(call.callId)).map((call) => call.callId));
  const decision = separate ? callsDecision(calls, checked) : undefined;
  const none = separate && checked.size === 0;
  const refused = useRefusedProps();
  // A step that takes edits shows its input editor: Approve sends the input as edits when it changed, and an edit-only
  // step's Approve asks for a change first.
  const schema = approvalInputSchemaOf(interrupt);
  const original: JsonRecord = isJsonRecord(interrupt.input) ? interrupt.input : {};
  const input = useInputEditor({ noun: "input", testId: "approval-input", id: interrupt.id, scope: `-${interrupt.id}`, schema: schema ?? null, original, busy, problems });
  // The input edited names the value it approves as the tool card does ("Approve EUR 25 (was EUR 80)" for one number with a
  // unit, else "Approve with edits"); a problem the editor shows blocks Approve.
  const approveWords = decision !== undefined ? `Approve ${checked.size} of ${calls.length}`
    : schema !== undefined && input.edited ? approveEditWords(schema, original, input.value, input.changed) : "Approve";
  const blocked = schema === undefined ? undefined : input.blocked;
  const approve = () => {
    if (!canApprove || none || blocked !== undefined) return;
    const value = schema === undefined ? original : input.read();
    if (value === undefined) return;
    const edits = toolEdits(original, value);
    if (schema !== undefined && edits === undefined && !takesPlainApprove(interrupt)) input.refuse("Change the input to approve.");
    else decide("approve", reason, undefined, edits, decision);
  };
  return (
    <form className="decision-form" data-testid="approval-form" onSubmit={(event) => { event.preventDefault(); approve(); }}>
      {separate && (
        <fieldset className="decision-calls" data-testid="decision-calls">
          <legend>Calls to run</legend>
          {calls.map((call) => (
            <label key={call.callId} className="decision-call">
              <input type="checkbox" data-testid="decision-call" data-call-id={call.callId} checked={checked.has(call.callId)}
                onChange={(event) => setUnchecked((now) => event.target.checked ? now.filter((id) => id !== call.callId) : [...now.filter((id) => id !== call.callId), call.callId])} />
              {" "}<code>{call.toolName}</code> <span className="quiet">{compact(call.arguments)}</span>
            </label>
          ))}
          <p className="quiet">Unchecked calls are denied; the agent sees the denial. Arguments cannot be edited.</p>
        </fieldset>
      )}
      {schema !== undefined && input.editor}
      {(canApprove || canReject) && <>
        <label htmlFor={id} className="field-label">Reason <span className="field-optional">({canReject ? "required to reject" : "optional"})</span></label>
        <textarea ref={reasonField} id={id} className="decision-reason" rows={3} value={reason} data-testid="decision-reason"
          aria-invalid={needsReason} {...(needsReason ? { "aria-describedby": `${id}-problem` } : {})}
          onChange={(event) => { setReason(event.target.value); setConfirming(false); if (event.target.value.trim() !== "") setNeedsReason(false); }} />
        {needsReason && <p id={`${id}-problem`} className="form-problem" role="alert" data-testid="decision-problem">Add a reason to reject.</p>}
      </>}
      {canApprove && !none && blocked !== undefined && <BlockedLine id={`${id}-blocked`} block={blocked} approve={approveWords} />}
      <div className="decision-actions">
        {canApprove && !none && <button type="submit" className="button" data-variant="primary" data-testid="decision-approve" aria-busy={busy}
          {...(refused["aria-disabled"] === "true" ? refused : blockedProps(blocked, `${id}-blocked`))}>{approveWords}</button>}
        {canReject && <button type="button" className="button" data-variant="secondary" data-testid="decision-reject" aria-busy={busy} onClick={reject} {...refused}>Reject</button>}
      </div>
      {confirmOpen && (
        <div className="decision-confirm" role="alert" data-testid="decision-reject-confirm-line">
          <p>{rejectEndsWords(othersWaiting, othersNames)}</p>
          <div className="decision-actions">
            <button type="button" className="button" data-variant="primary" data-testid="decision-reject-confirm" aria-busy={busy}
              onClick={() => { setConfirming(false); decide("reject", reason); }}>Reject and end the run</button>
            <button type="button" className="button" data-variant="secondary" data-testid="decision-reject-cancel"
              onClick={() => setConfirming(false)}>Keep deciding</button>
          </div>
        </div>
      )}
      {offersRespond(interrupt) && <RespondControl id={`respond-${interrupt.id}`} busy={busy} what={interrupt.kind === "tool" ? "call" : "step"} respond={(response) => decide("respond", "", undefined, undefined, undefined, response)} />}
      {none && <p className="quiet" data-testid="decision-no-call">No call is checked. {canReject ? "Reject with a reason, or check a call to approve it." : "Check a call to approve it."}</p>}
    </form>
  );
}

/**
 * "Not sent: Plan and Seats are missing." from the form's own "Fill in X." and "Choose X." problems, when two or more fields
 * are missing (one missing field is named under itself, as the only line); undefined otherwise.
 */
export function missingWords(problems: ReadonlyMap<string, string>): string | undefined {
  const names = [...new Set([...problems.values()].flatMap((message) => /^(?:Fill in|Choose) (.+)\.$/.exec(message)?.[1] ?? []))];
  if (names.length < 2) return undefined;
  return `Not sent: ${names.slice(0, -1).join(", ")} and ${names.at(-1)!} are missing.`;
}

/**
 * What rejecting says before it is sent: the run ends, so the other waiting questions are not answered; with their names,
 * which of them it cancels ("Discount is cancelled with it.").
 */
export function rejectEndsWords(others: number, names: readonly string[] = []): string {
  const ends = others === 1 ? "Rejecting ends this run; the other question will not be answered."
    : `Rejecting ends this run; the other ${others} questions will not be answered.`;
  if (names.length === 0) return ends;
  const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
  return `${ends} ${listed} ${names.length === 1 ? "is" : "are"} cancelled with it.`;
}

/** A call's arguments as compact JSON, cut to 120 characters. */
function compact(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

type Mode = "form" | "raw";

export function WaitForm({ interrupt, busy, problems, decide, command: commandRoute }: DecisionFormProps & {
  /** Omit for an entry that is not LangGraph: no Command editor. */
  readonly command?: WaitCommand | undefined;
}): ReactElement {
  const form = answerFormOf(interrupt);
  // A LangGraph wait's answer is checked by the graph, not here: the form only guides and never stops a send.
  const langGraph = isLangGraphWait(interrupt, useLangGraphEntry());
  // A schema the server cannot check refuses every answer of an Omega workflow wait: say that, never "Answer in JSON instead".
  const unchecked = langGraph ? undefined : uncheckedAnswerKeywordOf(interrupt);
  const field = form?.ok === true ? form.field : undefined;
  // What is typed or chosen stays with this question when another one is shown (kept-drafts.ts).
  const [mode, setMode] = useKept<Mode>(interrupt.id, "mode", () => (field === undefined ? "raw" : "form"));
  const [draft, setDraftState] = useKept<Draft>(interrupt.id, "draft", () => (field === undefined ? null : emptyDraft(field)));
  // A tool step's question (workflowInterrupt) is answered in words more often than not: its box starts empty, with a
  // placeholder; an ordinary wait's starts with an empty JSON object. Send with an empty box asks for an answer.
  const toolAsk = isToolInterruptWait(interrupt);
  const [text, setText] = useKept<string>(interrupt.id, "text", () => (toolAsk ? "" : "{}"));
  const [local, setLocal] = useState<ReadonlyMap<string, string>>(new Map());
  const [command, setCommand] = useKept<CommandDraft>(interrupt.id, "command", emptyCommandDraft);
  const [commandProblem, setCommandProblem] = useState<string | undefined>();
  // A field's refusal goes as soon as what it holds is valid: `kept` is what is still refused since the last edit.
  const [kept, setKept] = useState<ReadonlyMap<string, string> | undefined>();
  const shown = kept ?? (local.size > 0 ? local : problems);
  // An answer the checks refuse (Send answer or ⌘↵) puts the cursor in the first field that needs work.
  const formRef = useRef<HTMLFormElement>(null);
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals === 0) return;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-testid="answer-raw"]')?.focus();
  }, [refusals]);
  const refuse = (next: ReadonlyMap<string, string>) => { setLocal(next); setKept(undefined); setRefusals((count) => count + 1); };
  const edit = (path: string, next: Parameters<typeof setDraft>[2]) => {
    const edited = setDraft(draft, path, next);
    setDraftState(edited);
    if (field !== undefined && shown.size > 0) setKept(stillRefused(field, edited, shown));
  };
  // The Command (a LangGraph entry's) is built first: one that cannot be built says why in one line and sends nothing.
  const send = (value: JsonValue) => {
    setLocal(new Map());
    setKept(undefined);
    if (commandRoute === undefined) { decide("answer", "", value); return; }
    // Without the capability, no Send or pair can have been offered; a draft never builds one then.
    const built = buildCommand(commandRoute.sendPairs ? command : { ...command, pairs: false, goto: command.goto.map((entry) => ({ ...entry, send: false })) },
      commandRoute.nodes);
    if (!built.ok) { setCommandProblem(built.problem); return; }
    setCommandProblem(undefined);
    if (built.command === undefined) decide("answer", "", value); else commandRoute.send(value, built.command);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setCommandProblem(undefined);
    if (mode === "form" && field !== undefined) {
      const result = formValue(field, draft);
      if (!result.ok) {
        const named = new Map(result.problems.map((problem) => [problem.path, problem.message] as const));
        if (!langGraph) { refuse(named); return; }
        // Guidance only: the problems stay shown, and what the form holds so far is sent (with any Command) for the graph to check.
        send(draftValue(field, draft) as JsonValue);
        refuse(named);
        return;
      }
      send(result.value as JsonValue);
      return;
    }
    const read = answerFromRawText(text);
    if (!read.ok) { refuse(new Map([["", read.message]])); return; }
    send(read.value as JsonValue);
  };
  const refused = useRefusedProps();
  return (
    <form ref={formRef} className="decision-form" data-testid="wait-form" data-mode={mode} onSubmit={submit}>
      {unchecked !== undefined && <p className="muted" data-testid="answer-schema-unchecked">{uncheckedSchemaWords(unchecked)}</p>}
      {field !== undefined && (
        <button type="button" className="link-button" data-testid="answer-mode"
          onClick={() => { setMode(mode === "form" ? "raw" : "form"); setLocal(new Map()); }}>
          {mode === "form" ? "Raw JSON" : "Form"}
        </button>
      )}
      {mode === "form" && field !== undefined
        ? <SchemaForm field={field} draft={draft} problems={shown} readOnly={busy} markRequired
          onChange={edit} />
        : (
          <>
            {form?.ok === false && unchecked === undefined && <p className="muted" data-testid="answer-form-unbuilt">{langGraph ? graphChecksWords : unbuiltFormWords(form.reason)}</p>}
            <label htmlFor={`answer-${interrupt.id}`} className="field-label">{toolAsk ? "Answer" : "Answer (JSON)"}</label>
            <textarea id={`answer-${interrupt.id}`} className="decision-raw json-field" rows={6} value={text} data-testid="answer-raw"
              {...(toolAsk ? { placeholder: rawAnswerPlaceholder } : {})}
              onChange={(event) => setText(event.target.value)} />
            <p className="muted" data-testid="answer-raw-words">{rawAnswerWords}</p>
          </>
        )}
      {(mode === "raw" || field === undefined) && shown.size > 0 && (
        <ProblemList problems={shown} data-testid="answer-problems" />
      )}
      {mode === "form" && missingWords(shown) !== undefined && <p className="form-problem" role="alert" data-testid="answer-missing">{missingWords(shown)}</p>}
      {mode === "form" && shown.get("") !== undefined && <p className="form-problem" role="alert">{shown.get("")}</p>}
      {commandRoute !== undefined && (
        <CommandEditor id={`command-${interrupt.id}`} nodes={commandRoute.nodes} sendPairs={commandRoute.sendPairs} draft={command}
          onChange={(next) => { setCommand(next); setCommandProblem(undefined); }} />
      )}
      {commandProblem !== undefined && <p className="form-problem" role="alert" data-testid="command-problem">{commandProblem}</p>}
      <div className="decision-actions">
        <button type="submit" className="button" data-variant="primary" data-testid="decision-answer" aria-busy={busy} {...(busy ? { "aria-disabled": true } : {})} {...refused}
          onClick={(event) => { if (busy) event.preventDefault(); }}>{busy ? "Sending…" : "Send answer"}</button>
        {busy && <span className="quiet" role="status" data-testid="decision-sending">Sending your answer. The run goes on when it arrives.</span>}
      </div>
    </form>
  );
}

/**
 * The interrupt's own decisions, with the legacy controls for a server that omits the list; a decision its step's or tool's
 * `allowedDecisions` leave out is not offered either.
 */
export function offersReviewDecision(interrupt: StudioInterrupt, decision: "approve" | "reject"): boolean {
  // A server that lists edit as a decision of its own (an edit-only step) takes an approve that carries the edits.
  const listed = interrupt.decisions as readonly string[];
  return (!Object.hasOwn(interrupt, "decisions") || !Array.isArray(listed) || listed.includes(decision) || (decision === "approve" && listed.includes("edit")))
    && allowedTakes(interrupt, decision);
}

/**
 * Uses the tool form for ordinary tool calls (its Edit arguments only where the call takes an edit); a remote MCP card, or
 * one that takes no approve or no reject, reviews the original arguments.
 */
export function ToolDecisionForm(props: ToolDecisionFormProps): ReactElement {
  const { interrupt, busy, problems, decide } = props;
  if (!(Object.hasOwn(interrupt, "remoteMcp") && interrupt.remoteMcp === true)
    && offersReviewDecision(interrupt, "approve") && offersReviewDecision(interrupt, "reject")) return <EditableToolDecisionForm {...props} />;
  return (
    <div className="tool-decision" data-testid="tool-form">
      <p className="field-label">Arguments (JSON)</p>
      <pre className="decision-value json-field" data-testid="tool-original-arguments">{JSON.stringify(interrupt.input, null, 2)}</pre>
      <ApprovalForm interrupt={interrupt} busy={busy} problems={problems}
        decide={(decision, reason, _answer, _edits, _calls, response) => { if (decision !== "answer") decide(decision, reason, undefined, response); }} />
    </div>
  );
}

import { BlockedLine, blockedProps, ToolDecisionForm as EditableToolDecisionForm, type ToolDecisionFormProps } from "../calls/ToolDecisionForm.js";
import { approveEditWords } from "../calls/approval-blocked.js";
import { allowedTakes, approvalInputSchemaOf, takesPlainApprove } from "./approval-edit.js";
import { offersRespond, RespondControl } from "./RespondControl.js";
import { isJsonRecord, toolEdits, type JsonRecord } from "../calls/tool-decision.js";
import { ProblemList, useInputEditor } from "../calls/useInputEditor.js";
