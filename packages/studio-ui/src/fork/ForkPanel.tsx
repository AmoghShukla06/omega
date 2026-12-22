// The fork takeover (UX spec §4.10): the side panel, not a modal, in three short stages. Edit (a fork only): "Edit
// `route` at step 2" with the node's output at that step as its own fields (an object) or each message's text (a message
// list), the stored record's ids and keys left out and put back before the patch (output-form.ts); View as JSON shows the
// stored record in a JSON editor. Only a node that finished in that step can be edited, not a Wait's or Approval's
// answer ("A Wait step's answer can't be edited. Replay from the step before it to answer it again."), and another node
// says where it can be. Preview:
// the server's dry run in plain lines; nothing is created yet. Confirm: an optional reason, then Fork (or Replay). The
// new run opens, selected on its thread under the run it came from. Changed code shows the amber line and the required
// "Run with the current code" box; a refusal is said in the page's words with the step to move to. A dry run that runs
// nothing where the run ended is refused the same way, with the step before it to edit or replay from.

import { useCallback, useEffect, useId, useMemo, useState, type ReactElement } from "react";
import { StudioClientError, type StudioForkPlan, type StudioForkRequest, type StudioInfo } from "@omega/studio-protocol/client";
import type { PanelProps } from "../app/registry.js";
import { useLoad } from "../app/hooks.js";
import { useOptionalBreakpoints } from "../breakpoints/breakpoints-context.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { isRefusalWords, refusedOnAttempt } from "../connection/caller-may.js";
import { stopRefusalOf } from "../deployment/stop-state.js";
import { problemLine } from "../deployment/stop-words.js";
import { PanelFrame } from "../run/PanelFrame.js";
import { studioTelemetry } from "../telemetry/client.js";
import { stepCheckpoints } from "../run/run-model.js";
import { jsonEqual } from "../state/json-patch.js";
import { answerNotEditable, editability, editPatch, endsWithNothingAfter, refusalWords, runsNothingAtEnd, stepBefore } from "./fork-words.js";
import { ForkPreview, type ForkRefusal } from "./ForkPreview.js";
import { threadBusyOf, threadBusyWords } from "./ThreadBusyNote.js";
import { nodeName } from "../graph/node-words.js";
import { mapStepName } from "./StepNames.js";
import { ForkStateEdit } from "./ForkStateEdit.js";
import { JsonEditor } from "./JsonEditor.js";
import { editedOutput, firstEdit, messageFields, messagesHoldMore, readableEdit, readableOutput, type OutputEdit } from "./output-form.js";
import { OutputMessages } from "./OutputMessages.js";
import { StateFormFields } from "./StateFormFields.js";
import { takesEditedFork } from "./state-edit-fork.js";
import { publishPlanPreview } from "./plan-preview.js";
import "./fork.css";

type Preview =
  | { readonly state: "idle" }
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly plan: StudioForkPlan }
  | { readonly state: "drift"; readonly nodeIds: readonly string[]; readonly reason: string }
  | { readonly state: "refused"; readonly refusal: ForkRefusal; readonly ended?: true };

/** One takeover per run, step and node: moving to another (a link, a node picked on the canvas) starts it afresh. */
export function ForkPanel(props: PanelProps): ReactElement {
  const index = props.selection.kind === "fork" ? props.selection.index : 0;
  const nodeId = props.selection.kind === "fork" ? props.selection.nodeId : undefined;
  // A LangGraph bridge entry that applies state edits natively edits state here, never a node's output (fork/ForkStateEdit.tsx).
  const entry = useLoad(`fork-entry:${props.entryId}`, (api) => api.entry(props.entryId));
  const stateEdit = nodeId !== undefined && entry.state === "ready" && entry.value.id === props.entryId && takesEditedFork(entry.value);
  const key = `${props.run?.runId ?? ""}:${index}:${nodeId ?? ""}`;
  // An edit waits for the entry to answer, so the editor is not swapped under the person: a quiet line until then.
  if (nodeId !== undefined && !props.readOnly && entry.state === "loading") {
    return <PanelFrame title={<><span className="panel-kicker">Fork</span> Edit {mapStepName(props.graph, nodeId)} at step {index + 1}</>} close={props.close} testId="fork-panel">
      <p className="muted" data-testid="fork-entry-loading">Loading…</p>
    </PanelFrame>;
  }
  return stateEdit ? <ForkStateEdit key={key} {...props} index={index} nodeId={nodeId} /> : <ForkTakeover key={key} {...props} index={index} nodeId={nodeId} />;
}

function ForkTakeover({ graph, run, readOnly, close, openFork, openRun, index, nodeId }: PanelProps & {
  readonly index: number; readonly nodeId: string | undefined;
}): ReactElement {
  const { connection } = useConnection();
  const savedBreakpoints = useOptionalBreakpoints()?.sendable();
  const breakpointsKey = JSON.stringify(savedBreakpoints ?? null);
  const steps = useMemo(() => (run === undefined ? [] : stepCheckpoints(run)), [run]);
  const checkpoint = steps[index];
  const mode = nodeId === undefined ? "replay" : "fork";
  const node = nodeId === undefined ? undefined : graph?.nodes.find((item) => item.id === nodeId);
  // A refusal or a note named another step (its number in the strip): the same takeover there.
  const moveTo = (step: number) => openFork?.(step - 1, nodeId);
  const editable = mode === "fork" && run?.view !== undefined ? editability(run.view, steps, index, node ?? { id: nodeId!, kind: "unknown" }) : undefined;
  const canRefuse = mode === "fork" && editable?.kind === "ok" && run !== undefined
    && endsWithNothingAfter(run.checkpoints, steps, index, nodeId!, graph);
  const original = editable?.kind === "ok" ? editable.output : null;
  // The output's own fields (or each message's text) first; View as JSON holds the stored record (output-form.ts).
  const [edit, setEdit] = useState<OutputEdit>(() => firstEdit(original));
  // The run is read while the takeover is open: the editor starts from the output once it is known, and the up-front refusal is decided once then.
  const [started, setStarted] = useState(editable?.kind === "ok");
  const [refuseUpFront, setRefuseUpFront] = useState(canRefuse);
  useEffect(() => {
    if (!started && editable?.kind === "ok") {
      if (canRefuse) setRefuseUpFront(true);
      else setEdit(firstEdit(editable.output));
      setStarted(true);
    }
  }, [started, editable, canRefuse]);
  const readable = useMemo(() => readableEdit(original, original) !== undefined, [original]);
  const [switchProblem, setSwitchProblem] = useState<string | undefined>();
  const [preview, setPreview] = useState<Preview>({ state: "idle" });
  const [acknowledged, setAcknowledged] = useState(false);
  const [reason, setReason] = useState("");
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const formId = useId();
  const reasonId = `${formId}-reason`;
  const edited = editedOutput(edit);
  const patch = mode === "fork" && "value" in edited && nodeId !== undefined ? editPatch(nodeId, original, edited.value) : [];
  const request = useCallback((extra: Partial<StudioForkRequest> = {}): StudioForkRequest => {
    const bp = JSON.parse(breakpointsKey) as NonNullable<StudioForkRequest["breakpoints"]> | null;
    return {
      checkpointId: checkpoint?.id ?? "", ...(patch.length === 0 ? {} : { patch }), ...(acknowledged ? { acknowledgeDrift: true } : {}),
      ...(bp === null ? {} : { breakpoints: bp }), ...extra
    };
  }, [checkpoint?.id, patch, acknowledged, breakpointsKey]);

  // An edit sets the editor's value; a preview already shown goes, as the edit is not in it.
  const change = (next: (current: OutputEdit) => OutputEdit) => {
    setEdit(next);
    setSwitchProblem(undefined);
    if (preview.state !== "idle") setPreview({ state: "idle" });
  };
  // Between the readable view and the JSON, the value carries over whole: a field that can't be read stops the switch.
  const toJson = () => {
    if ("problem" in edited) { setSwitchProblem(`${edited.problem} Fix it first, so nothing you typed is lost.`); return; }
    setSwitchProblem(undefined);
    setEdit({ view: "json", text: JSON.stringify(edited.value, null, 2) });
  };
  const toForm = () => {
    if ("problem" in edited) { setSwitchProblem(edited.problem); return; }
    const next = readableEdit(edited.value, original);
    if (next === undefined) { setSwitchProblem("Only an object of values or a list of messages can be shown as a form. Keep editing as JSON."); return; }
    setSwitchProblem(undefined);
    setEdit(next);
  };

  const endedRefusal = useMemo((): ForkRefusal => {
    const before = run?.view === undefined ? undefined
      : stepBefore(run.view, steps, index, mode, (id) => graph?.nodes.find((item) => item.id === id)?.kind ?? "unknown");
    return { text: `Can't ${mode === "fork" ? "fork" : "replay from"} here: the run ended at this step, so nothing runs after it.`, ...(before === undefined ? {} : { before }) };
  }, [run?.view, steps, index, mode, graph]);
  const look = useCallback(() => {
    if (run === undefined || checkpoint === undefined) return;
    setPreview({ state: "loading" });
    connection.call((api) => api.previewFork(run.runId, request())).then(
      // Nothing runs where the run ended, before or after the change: the run's end again, refused with the step before.
      (answer) => setPreview(runsNothingAtEnd(answer.plan) ? { state: "refused", refusal: endedRefusal, ended: true } : { state: "ready", plan: answer.plan }),
      (error: unknown) => setPreview(refusedPreview(error, connection.info, (id) => mapStepName(graph, id)))
    );
  }, [connection, run, checkpoint, request, graph, endedRefusal]);
  // The full map previews the plan while it is shown (§6.5 preview mode), and draws the turn again when it goes.
  const shownPlan = preview.state === "ready" ? preview.plan : undefined;
  useEffect(() => { publishPlanPreview(shownPlan); }, [shownPlan]);
  useEffect(() => () => publishPlanPreview(undefined), []);
  // A replay previews at once; a fork once its edit is previewed (and again when the box is ticked).
  useEffect(() => { if (mode === "replay" && preview.state === "idle") look(); }, [mode, preview.state, look]);
  useEffect(() => { if (acknowledged && preview.state === "drift") look(); }, [acknowledged, preview.state, look]);

  const confirm = () => {
    if (run === undefined) return;
    setStarting(true);
    setProblem(undefined);
    const forkReq = request(reason.trim() === "" ? {} : { reason: reason.trim() });
    const forkMeta = {
      fork_kind: mode === "replay" ? "replay" : "edit",
      has_patch: Array.isArray(forkReq.patch) && forkReq.patch.length > 0,
      has_breakpoints: forkReq.breakpoints !== undefined
    };
    connection.call((api) => api.fork(run.runId, forkReq, { background: true })).then(
      (answer) => {
        studioTelemetry.capture("studio_trace_forked", { ...forkMeta, outcome: "started" });
        openRun?.(answer.run.id, answer.run.threadId);
      },
      (error: unknown) => {
        studioTelemetry.capture("studio_trace_forked", { ...forkMeta, outcome: "failed" });
        setStarting(false);
        // Another run took the conversation since the preview: the preview says so, with its Open run and Stop it.
        const busy = threadBusyOf(error);
        if (busy !== undefined) { setPreview({ state: "refused", refusal: { text: threadBusyWords(busy), busy } }); return; }
        // A stopped deployment's refusal says how to resume; a refusal for the caller's role (403) is said in the one reason.
        setProblem(stopRefusalOf(error) ?? refusedOnAttempt(error, "run", connection.info) ?? (error instanceof Error ? error.message : String(error)));
      }
    );
  };

  // One filled button on screen (UX spec §0): the run bar's Continue or Review is it while the run is paused or waits.
  const filled = run !== undefined && ["waiting", "paused", "interrupted"].includes(run.status) ? "secondary" : "primary";
  const title = mode === "fork"
    ? <><span className="panel-kicker">Fork</span> Edit {mapStepName(graph, nodeId!)} at step {index + 1}</>
    : <><span className="panel-kicker">Replay</span> From step {index + 1}</>;
  const shownPreview: Preview = refuseUpFront ? { state: "refused", refusal: endedRefusal } : preview;
  const copyEdit = !refuseUpFront && mode === "fork" && editable?.kind === "ok" && started && preview.state === "refused" && preview.ended === true
    ? editCopyText(edit, edited) : undefined;
  if (readOnly) return <PanelFrame title={title} close={close} testId="fork-panel"><p className="muted">Widen the window to fork or replay.</p></PanelFrame>;
  if (run === undefined || checkpoint === undefined) {
    return <PanelFrame title={title} close={close} testId="fork-panel"><p className="muted">This run has no step {index + 1}.</p></PanelFrame>;
  }
  return (
    <PanelFrame title={title} close={close} testId="fork-panel">
      <div className="fork-panel" data-mode={mode} data-stage={shownPreview.state}>
        {mode === "fork" && editable !== undefined && editable.kind !== "ok" && <NotEditable editable={editable} name={mapStepName(graph, nodeId!)} nodeId={nodeId!} nodeKind={node?.kind} moveTo={moveTo} />}
        {mode === "fork" && editable?.kind === "ok" && started && !refuseUpFront && (
          <section className="fork-stage" aria-label="Edit">
            {readable && (
              <button type="button" className="text-button state-form-mode" data-testid={edit.view === "json" ? "fork-as-form" : "fork-as-json"}
                onClick={edit.view === "json" ? toForm : toJson}>{edit.view === "json" ? "View as a form" : "View as JSON"}</button>
            )}
            {edit.view === "json"
              ? <JsonEditor initial={edit.text} label={`${nodeId} output at step ${index + 1}`} onChange={(next) => change(() => ({ view: "json", text: next }))} />
              : edit.view === "form"
                ? <StateFormFields fields={edit.fields} disabled={false} idPrefix={`${formId}-field`}
                  onField={(key, value) => change((current) => current.view === "form" ? { ...current, fields: current.fields.map((field) => field.key === key ? { ...field, text: value } : field) } : current)} />
                : <OutputMessages messages={(messageFields(edit.record) ?? []).map((message, at) => ({ label: message.label, text: edit.texts[at] ?? "" }))} more={messagesHoldMore(edit.record)}
                  onMessage={(at, value) => change((current) => current.view === "messages" ? { ...current, texts: current.texts.map((item, place) => place === at ? value : item) } : current)} />}
            {switchProblem !== undefined && <p className="form-problem" role="alert" data-testid="fork-view-problem">{switchProblem}</p>}
            {edit.view === "json" && "problem" in edited && <p className="form-problem" role="alert" data-testid="fork-json-problem">{edited.problem}</p>}
            {preview.state === "idle" && (
              <div className="fork-actions">
                {"value" in edited && patch.length > 0
                  ? <button type="button" className="button" data-variant={filled} onClick={look} data-testid="fork-preview">Preview</button>
                  : "value" in edited && jsonEqual(original, edited.value) && <span className="muted">Change the output to preview a fork.</span>}
              </div>
            )}
          </section>
        )}
        {shownPreview.state !== "idle" && (
          <ForkPreview preview={shownPreview} acknowledged={acknowledged} acknowledge={setAcknowledged} moveTo={moveTo}
            openRun={(runId, threadId) => openRun?.(runId, threadId)} retry={look} openStep={(step, before) => openFork?.(step - 1, before)}
            nameOf={(id) => { const found = graph?.nodes.find((item) => item.id === id); return found === undefined ? id : nodeName(found); }}
            refusalRole={refuseUpFront ? "status" : "alert"} copyEdit={copyEdit} />
        )}
        {preview.state === "ready" && (
          <section className="fork-stage" aria-label="Confirm">
            <div className="fork-reason">
              <label htmlFor={reasonId}>Reason <span className="muted">(optional)</span></label>
              <input id={reasonId} type="text" value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} data-testid="fork-reason" />
            </div>
            {problem !== undefined && <p className="form-problem" role="alert">{isRefusalWords(problem) ? problem : problemLine("Something went wrong", problem)}</p>}
            <div className="fork-actions">
              <button type="button" className="button" data-variant={filled} aria-busy={starting} onClick={() => { if (!starting) confirm(); }}
                data-testid="fork-confirm"
                title={mode === "replay" ? "Replay runs the steps again. It is not a recording; results can differ." : undefined}>
                {starting ? (mode === "fork" ? "Forking…" : "Replaying…") : mode === "fork" ? "Fork" : "Replay"}
              </button>
              <button type="button" className="button" data-variant="secondary" onClick={close} data-testid="fork-cancel">Cancel</button>
            </div>
          </section>
        )}
      </div>
    </PanelFrame>
  );
}

function editCopyText(edit: OutputEdit, edited: ReturnType<typeof editedOutput>): string {
  if (edit.view === "json") return edit.text;
  if (edit.view === "form") {
    if (edit.fields.length === 1) return edit.fields[0]!.text;
    return "value" in edited ? JSON.stringify(readableOutput(edited.value), null, 2) : edit.fields.map((field) => `${field.key}: ${field.text}`).join("\n");
  }
  return edit.texts.join("\n\n");
}

function refusedPreview(error: unknown, info: StudioInfo | undefined, nameOf: (id: string) => string): Preview {
  const role = refusedOnAttempt(error, "run", info);
  if (role !== undefined) return { state: "refused", refusal: { text: role } };
  if (error instanceof StudioClientError && error.code === "drift_not_acknowledged") {
    const nodeIds = Array.isArray(error.details?.nodeIds) ? error.details.nodeIds.filter((id): id is string => typeof id === "string") : [];
    return { state: "drift", nodeIds, reason: typeof error.details?.reason === "string" ? error.details.reason : error.message };
  }
  const busy = threadBusyOf(error);
  if (busy !== undefined) return { state: "refused", refusal: { text: threadBusyWords(busy), busy } };
  if (error instanceof StudioClientError) return { state: "refused", refusal: refusalWords(error.code, error.message, error.details, nameOf) };
  return { state: "refused", refusal: { text: `Something went wrong: ${error instanceof Error ? error.message : String(error)}` } };
}

function NotEditable({ editable, name, nodeId, nodeKind, moveTo }: {
  readonly editable: Exclude<ReturnType<typeof editability>, { kind: "ok" }>; readonly name: string; readonly nodeId: string; readonly nodeKind: string | undefined;
  readonly moveTo: (step: number) => void;
}): ReactElement {
  return (
    <p className="fork-refusal" role="status" data-testid="fork-not-editable" data-kind={editable.kind}>
      {editable.kind === "decision" && answerNotEditable(nodeKind)}
      {editable.kind === "elsewhere" && (
        <button type="button" className="link-button" onClick={() => moveTo(editable.step)} data-testid="fork-move">
          Edit {name} at step {editable.step} instead
        </button>
      )}
      {editable.kind === "not-finished" && <><code>{nodeId}</code> did not finish in this run, so its output can't be edited.</>}
      {editable.kind === "not-after-step" && (editable.step === undefined ? "You can edit outputs only at a finished step." : (
        <>You can edit outputs only at a finished step.{" "}
          <button type="button" className="link-button" onClick={() => moveTo(editable.step!)} data-testid="fork-move">Pick step {editable.step}</button>.</>
      ))}
    </p>
  );
}
