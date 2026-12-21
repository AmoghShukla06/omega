// A turn's steps group (STUDIO-10X §6.4 item 3): open while the turn runs (one row per step as it starts), folded to
// "Support worked on it · 4 steps · 2.9 s + 3.2 s waiting for you" once it ends, and kept open when a step failed,
// waited or was cancelled. Each row: its status (icon and word), the step's name, its call (a tool with its arguments, or the models it
// called and their tokens) and its own time, with a 2 px bar against the turn's slowest step. At the Steps reading
// level every group is open and each row shows what went in and came out. A row selects its node on the map, at the
// row's own run of it (a step that ran more than once has a row per run), and only the row of the run shown reads as
// selected. A row names its node as `data-step-node` (never `data-node-id`, which is the map's: a node is found on the
// map by it).
// In a test's run a tool call that asked first was approved by the tests, not a person: a quiet line before the step
// says so ("Approved by the tests · issue_refund"), as a person's decided wait row would; it is text, not a control.
// A step a Stop withdrew a question under keeps its name and says what happened in its meta, in place of its calls
// ("withdrawn when you stopped · 2:30 PM · 0.9 s waiting for you"): the person's time is said there, never in the
// step's own time, and that row's name and meta wrap rather than being cut (story.css). An agent step keeps its models
// and tokens beside its name, where its row said them before the Stop (under its name when narrow); the stop words go on
// the line under them, and a screen reader reads them in that order.

import { Fragment, useState, type ReactElement } from "react";
import type { StudioGraphDocument, StudioNodeCall, StudioRunView } from "@omega/studio-protocol/client";
import { askProgressWords } from "../calls/ask-words.js";
import { StepNestedCalls } from "../calls/StepNestedCalls.js";
import { useNodeCalls } from "../calls/useNodeCalls.js";
import { requestOpenCall } from "../inspector/open-call.js";
import { Icon } from "../icons/icons.js";
import { NODE_STATUS_LOOK, REJECTED_LOOK, type StatusLook } from "../run/status.js";
import { stepTotals, type TurnTotals } from "../run/run-totals.js";
import { answerShape, answerText } from "../render/answer-shape.js";
import { rowMeta, testApprovalsOf, toolCallText, type RowMeta } from "./call-meta.js";
import { plural, seconds, workedMs } from "./run-line.js";

export { workedMs };
import { barShares, finishedCount, listedRows, stepCount, stepsSoFar, type StepRow } from "./step-rows.js";
import type { ReadingLevel } from "./reading-level.js";
import { useStepCalls } from "./useStepCalls.js";
import { ValueBlock } from "./ValueBlock.js";

export interface StepsGroupProps {
  readonly runId: string;
  readonly agent: string;
  readonly rows: readonly StepRow[];
  readonly totals: TurnTotals | undefined;
  readonly view: StudioRunView | undefined;
  /** The entry's graph: names the input and answer steps the group lists (listedRows). */
  readonly graph?: StudioGraphDocument | undefined;
  readonly running: boolean;
  /** The turn stopped short of an end (waiting for you, paused, interrupted): the group stays open, as while it runs. */
  readonly stopped?: StopKind | undefined;
  /** The turn was cancelled: its line says the steps it started and how many finished, as its note does. */
  readonly cancelled?: boolean;
  readonly level: ReadingLevel;
  /** Something changed that means the calls are read again (the run's status). */
  readonly changed: string;
  readonly selectedNodeId: string | undefined;
  /** Which run of the selected node the selected step shows (1 for its first; 0 for none by then); its newest row when undefined. */
  readonly selectedOccurrence?: number | undefined;
  /** A row's own run of its node comes with it (`occurrence`, 1 for the first). */
  readonly onSelectNode: (nodeId: string, occurrence?: number) => void;
}

/** Where a turn that has not ended stopped: a person decides, a pause point, or omega dev stopped under it. */
export type StopKind = "waiting" | "paused" | "interrupted";

const STOPPED: Record<StopKind, string> = { waiting: "is waiting for you", paused: "is paused", interrupted: "was interrupted" };

/**
 * The group's one line, in the tense of the turn: under way it says the steps that ran "so far" (running, or stopped
 * where a person or a Continue resumes it: "Support is waiting for you · 2 steps so far"), leaving out the step a pause point
 * stopped it before (stepsSoFar), or, while it runs and has asked agents, where those asks stand (`asks`: "Support is
 * working on it · asked Travel Desk: waiting · 1 ask sent"); a cancelled turn says the steps it started and how many
 * finished, as its note does; an ended one, what it did ("Support worked on it · 4 steps · 2.9 s"). The group passes the
 * rows it lists (listedRows, the input and answer steps included), so the line says as many steps as the group opens to
 * and the map counts. `ends` is input and answer steps not in `rows`, counted with them. When `countKnown` is false (an
 * ended turn whose run view has not loaded), the step count is omitted. The eighth argument is `countKnown`; a string
 * there is read as `asks` (the ninth argument is `asks` when `countKnown` is given).
 */
export function groupLine(agent: string, rows: readonly StepRow[], totals: TurnTotals | undefined, running: boolean, stopped?: StopKind, cancelled = false, ends = 0, countKnownOrAsks: boolean | string = true, asksArg?: string): string {
  const countKnown = typeof countKnownOrAsks === "boolean" ? countKnownOrAsks : true;
  const asks = typeof countKnownOrAsks === "string" ? countKnownOrAsks : asksArg;
  const count = (running || stopped !== undefined ? stepsSoFar(rows) : stepCount(rows)) + ends;
  if (running) {
    // Where the turn's asks stand (askProgressWords) says more than the step count while it works.
    if (asks !== undefined && asks !== "") return `${agent} is working on it · ${asks}`;
    if (count > 0) return `${agent} is working on it · ${plural(count, "step")} so far`;
    // A decision can be asked before the first step row (the stream has not told of the step yet): say that, not "starting".
    return rows.some((row) => row.kind === "wait" && row.status === "waiting") ? `${agent} is waiting for you` : `${agent} is starting…`;
  }
  if (stopped !== undefined) return count === 0 ? `${agent} ${STOPPED[stopped]}` : `${agent} ${STOPPED[stopped]} · ${plural(count, "step")} so far`;
  const time = totals === undefined ? "" : ` · ${seconds(workedMs(totals))}`;
  // Only a person's time to show (a pause the turn was stopped at before any step): no step is claimed.
  if (!countKnown) return `${agent} ${cancelled ? "started" : "worked"} on it${time}`;
  if (count === 0) return `${agent} ${cancelled ? "started" : "ran"} no step${time}`;
  if (cancelled) {
    const finished = finishedCount(rows) + ends;
    return `${agent} started ${plural(count, "step")} · ${finished === 0 ? "none" : finished} finished${time}`;
  }
  return `${agent} worked on it · ${plural(count, "step")}${time}`;
}

/** The time a person took on an ended turn, said as a note beside the group line (never added to its run time). */
export function groupWait(totals: Pick<TurnTotals, "humanWaitMs"> | undefined, running: boolean, stopped?: StopKind): string | undefined {
  if (totals === undefined || running || stopped !== undefined || !(totals.humanWaitMs > 0)) return undefined;
  return `${seconds(totals.humanWaitMs)} waiting for you`;
}

/**
 * The one step row a selection shows: the selected node's row for `occurrence` (none when that run has no row, or it had
 * not run by the selected step: 0), else, with no occurrence given (no step selected), its newest row.
 */
export function selectedRowKey(rows: readonly StepRow[], nodeId: string | undefined, occurrence: number | undefined): string | undefined {
  if (nodeId === undefined) return undefined;
  const own = rows.filter((row) => row.kind === "step" && row.nodeId === nodeId);
  return (occurrence === undefined ? own.at(-1) : own.find((row) => row.occurrence === occurrence))?.key;
}

const clock = (iso: string | null) => {
  const at = iso === null ? Number.NaN : Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
};

export function StepsGroup(props: StepsGroupProps): ReactElement | null {
  const { runId, agent, totals, view, running, level, changed, selectedNodeId, onSelectNode } = props;
  // One list for the line and the rows: the group says as many steps as it opens to.
  const rows = listedRows(props.rows, view, props.graph, totals);
  const unsettled = rows.some((row) => row.status === "failed" || row.status === "waiting" || row.status === "interrupted" || row.status === "paused" || row.status === "cancelled");
  const [toggled, setToggled] = useState<boolean | undefined>();
  const open = level === "steps" || (toggled ?? (running || props.stopped !== undefined || unsettled));
  const own = rows.filter((row) => row.kind === "step" && row.end !== true && row.status !== "reused" && row.status !== "running").map((row) => row.nodeId);
  const calls = useStepCalls(runId, own, open, changed);
  const shares = barShares(rows);
  // A step that ran more than once lists every run's calls under its first row (lane S2-TRACE, §6.4 nested loops).
  const repeated = new Set(rows.filter((row) => row.kind === "step" && row.occurrence > 1).map((row) => row.nodeId));
  const selectedKey = selectedRowKey(rows, selectedNodeId, props.selectedOccurrence);
  // The agent step at work: its calls are followed for the line's ask words while the turn runs.
  const askingNode = rows.filter((row) => row.kind === "step" && row.status === "running" && row.nodeKind === "agent").at(-1)?.nodeId;
  // A turn with no step row of its own (only its input and answer ran) shows no group.
  if (props.rows.length === 0 && !running) return null;
  const wait = groupWait(totals, running, props.stopped);
  const countKnown = view !== undefined || running || props.stopped !== undefined;
  return (
    <section className="steps" data-testid="steps-group" data-open={open}>
      <button type="button" className="steps-head" aria-expanded={open} data-testid="steps-toggle" onClick={() => setToggled(!open)}>
        {running && askingNode !== undefined
          ? <AskingLine runId={runId} nodeId={askingNode} line={(asks) => groupLine(agent, rows, totals, running, props.stopped, props.cancelled === true, 0, countKnown, asks)} />
          : <span className="steps-line">{groupLine(agent, rows, totals, running, props.stopped, props.cancelled === true, 0, countKnown)}</span>}
        {wait !== undefined && <span className="steps-wait" data-testid="steps-wait">{wait}</span>}
        <Icon name={open ? "collapse" : "expand"} size={14} className="steps-caret" />
      </button>
      {open && rows.length > 0 && (
        <ol className="steps-rows">
          {rows.map((row) => (
            <Fragment key={row.key}>
              {row.kind === "step" && row.end !== true && row.occurrence === 1 && row.status !== "reused" && <TestApprovals nodeId={row.nodeId} calls={calls.get(row.nodeId)} />}
              <StepRowView row={row} runId={runId} share={shares.get(row.key) ?? 0} calls={calls.get(row.nodeId)}
                totals={totals} view={view} level={level} selected={row.key === selectedKey} onSelectNode={onSelectNode}
                repeated={repeated.has(row.nodeId)} />
            </Fragment>
          ))}
        </ol>
      )}
    </section>
  );
}

export interface RowProps {
  readonly row: StepRow;
  readonly runId: string;
  readonly share: number;
  readonly calls: readonly StudioNodeCall[] | undefined;
  readonly totals: TurnTotals | undefined;
  readonly view: StudioRunView | undefined;
  readonly level: ReadingLevel;
  readonly selected: boolean;
  readonly onSelectNode: (nodeId: string, occurrence?: number) => void;
  readonly repeated: boolean;
}

/**
 * A row's mark: its status's, except a decided wait row (the decision's own mark: a cross for a reject or a decline with
 * an instruction, a check otherwise; it waits for no one, so it has no hand), a withdrawn one (a quiet hand: nobody
 * decided), a pause point the turn stopped at (a quiet pause), a reused step and a step a rejected approval stopped (Rejected).
 */
export function rowLook(row: StepRow): StatusLook {
  if (row.status === "reused") return { word: row.edited === true ? "Edited" : "Reused", icon: "none", tone: "muted" };
  if (row.rejected === true) return REJECTED_LOOK;
  if (row.kind === "wait" && row.decision?.pause === true && row.status === "done") return { word: row.decision.word, icon: "pause", tone: "muted" };
  if (row.kind === "wait" && row.decision?.withdrawn === true) return { word: row.decision.word, icon: "hand", tone: "muted" };
  if (row.kind === "wait" && row.decision?.kind !== undefined) {
    const against = row.decision.kind === "reject" || row.decision.kind === "respond";
    return { word: row.decision.word, icon: against ? "cross" : "check", tone: against ? "error" : "success" };
  }
  // A step a person's reject of its approval stopped reads Rejected, as its Map card does.
  if (row.status === "failed" && row.rejected === true) return REJECTED_LOOK;
  return NODE_STATUS_LOOK[row.status];
}

/**
 * A wait row's `data-decision`: what was decided, or "withdrawn"; none while it waits. A step row that carries the
 * question a Stop withdrew is "withdrawn" too (its meta says so, whole).
 */
const decisionMark = (row: StepRow) => (row.decision?.withdrawn === true ? "withdrawn" : row.decision?.kind);

/** A step a Stop withdrew a question under: "withdrawn when you stopped · 2:30 PM · 0.9 s waiting for you". */
const stoppedMeta = (row: StepRow) => [row.decision?.word, clock(row.decision?.at ?? null),
  row.waitedMs === undefined ? undefined : `${seconds(row.waitedMs)} waiting for you`].filter(Boolean).join(" · ");

/** What a step row says besides its name and time. */
export interface StepRowLines {
  /**
   * Its meta: a wait row's tool and when; a step's calls (a tool with its arguments, or the models it called and their
   * tokens); what a reused step is; for a step a Stop withdrew questions under, that, in place of its calls.
   */
  readonly meta: { readonly text: string; readonly title: string | undefined } | undefined;
  /** An agent step a Stop withdrew questions under keeps its models and tokens beside its name ("gemini-3.5-flash · 210 tok"). */
  readonly model?: RowMeta | undefined;
}

/**
 * What a row says besides its name and time. A step a Stop withdrew questions under says that, whole, on the line under
 * its name; an agent step keeps its models and tokens where its row says them (a tool or approval step says only the stop).
 */
export function stepRowLines(row: StepRow, calls: readonly StudioNodeCall[] | undefined, totals: TurnTotals | undefined): StepRowLines {
  const calledWith = () => rowMeta(row.nodeKind, calls, stepTotals(totals, row.nodeId, row.occurrence));
  if (row.kind === "wait") {
    return { meta: { text: [row.decision?.about, clock(row.decision?.at ?? null)].filter(Boolean).join(" · "), title: row.decision?.about ?? "" } };
  }
  if (row.decision?.withdrawn === true) return { meta: { text: stoppedMeta(row), title: undefined }, model: row.nodeKind === "agent" ? calledWith() : undefined };
  if (row.status === "reused" && row.edited === true) {
    return { meta: { text: "Your edit, not run again", title: "You edited this step's output in this branch; it was not run again." } };
  }
  if (row.status === "reused") {
    return { meta: { text: "Kept as it was, not run again", title: "This step ran in the branch this one continues; it was not run again." } };
  }
  return { meta: calledWith() };
}

/** One row of a turn's steps group: a step, or a person's wait. */
export function StepRowView({ row, runId, share, calls, totals, view, level, selected, onSelectNode, repeated }: RowProps): ReactElement {
  const look = rowLook(row);
  // A wait row's title is its status ("Waiting for you", "Approved by you"): said once, never "X: X".
  const said = look.word === row.title ? undefined : look.word;
  const { meta, model } = stepRowLines(row, calls, totals);
  const time = row.durationMs === undefined ? "" : seconds(row.durationMs);
  return (
    <li className={row.end === true ? "step-row step-end" : "step-row"} data-testid={row.end === true ? "step-end" : "step-row"} data-step-node={row.nodeId} data-kind={row.kind} data-status={row.status} data-selected={selected}
      {...(decisionMark(row) === undefined ? {} : { "data-decision": decisionMark(row) })}>
      <button type="button" className="step-main" onClick={() => onSelectNode(row.nodeId, row.occurrence)} title={said === undefined ? row.title : `${row.title}: ${said}`}>
        <span className={`step-mark tone-${look.tone}`} aria-hidden="true">
          {row.status === "reused" ? (row.edited === true ? "◆" : "↺") : look.icon === "none" ? "" : <Icon name={look.icon} size={14} />}
        </span>
        {said !== undefined && <span className="sr-only">{said}: </span>}
        <span className="step-title">{row.title}</span>
        {/* Before the meta, as it is drawn at every width: a screen reader reads the row in the order it is seen. */}
        {model !== undefined && <span className="step-model" title={model.title}>{model.text}</span>}
        <span className="step-meta" title={meta?.title}>{meta?.text ?? ""}</span>
        <span className="step-time">{time}</span>
      </button>
      {share > 0 && <span className="step-bar" aria-hidden="true" style={{ width: `${Math.max(2, Math.round(share * 100))}%` }} />}
      {row.status === "running" && row.nodeKind === "agent" && <LiveText runId={runId} nodeId={row.nodeId} />}
      {row.kind === "step" && row.nodeKind === "agent" && row.occurrence === 1 && row.status !== "reused" && row.status !== "running" && calls !== undefined && (
        <StepNestedCalls calls={calls} repeated={repeated} openModelCall={(callId) => {
          requestOpenCall({ runId, nodeId: row.nodeId, callId, tryIt: false });
          onSelectNode(row.nodeId);
        }} />
      )}
      {level === "steps" && row.kind === "step" && row.status !== "running" && <StepDetail row={row} calls={calls} view={view} />}
    </li>
  );
}

/** A line per tool call of the step the tests approved: who let it run, and which tool. Text only (no control). */
export function TestApprovals({ nodeId, calls }: { readonly nodeId: string; readonly calls: readonly StudioNodeCall[] | undefined }): ReactElement {
  return (
    <>
      {testApprovalsOf(calls).map((call) => (
        <li key={call.callId} className="step-row step-approval" data-testid="step-approval" data-step-node={nodeId} data-tool={call.toolName}>
          <div className="step-main step-note" title={call.approval?.reason ?? undefined}>
            <span className="step-mark tone-success" aria-hidden="true"><Icon name="hand" size={14} /></span>
            <span className="step-title">Approved by the tests</span>
            <span className="step-meta">{call.toolName}</span>
            <span className="step-time" />
          </div>
        </li>
      ))}
    </>
  );
}

/**
 * The group's line while an agent step works: its calls are followed as they start and finish (useNodeCalls), and the
 * line says where its asks stand. Agents are named as the asks' outcomes name them, else by id.
 */
function AskingLine({ runId, nodeId, line }: { readonly runId: string; readonly nodeId: string; readonly line: (asks: string | undefined) => string }): ReactElement {
  const { calls } = useNodeCalls(runId, nodeId, true, "");
  const tools = (calls?.calls ?? []).flatMap((item) => (item.kind === "tool" ? [item.call] : []));
  const names = new Map<string, string>();
  for (const call of tools) {
    if (call.ask?.agentId != null && call.ask.agentName != null) names.set(call.ask.agentId, call.ask.agentName);
  }
  return <span className="steps-line">{line(askProgressWords(tools, (id) => names.get(id)))}</span>;
}

/** The text a running agent step's model is writing now, as it arrives. */
function LiveText({ runId, nodeId }: { readonly runId: string; readonly nodeId: string }): ReactElement | null {
  const { live } = useNodeCalls(runId, nodeId, true, "");
  if (live === null || live.text.trim() === "") return null;
  return <p className="step-live" data-testid="step-live" aria-live="polite">{live.text}</p>;
}

/**
 * The Steps level: what a step called (full arguments, a 3-line result preview, §6.4) and what came out (twelve lines,
 * calm rule 15); wrapped, never cut with "…", then Show all.
 */
function StepDetail({ row, calls, view }: { readonly row: StepRow; readonly calls: readonly StudioNodeCall[] | undefined; readonly view: StudioRunView | undefined }): ReactElement | null {
  const record = view?.steps.filter((step) => step.nodeId === row.nodeId)[row.occurrence - 1];
  const tools = (calls ?? []).flatMap((item) => (item.kind === "tool" ? [item.call] : []));
  // A step a cancel aborted, or omega dev's stop cut off, has no output: the runner's "aborted" error is the cancel or
  // the stop itself (with the worker's pid), not the step's.
  const output = row.status === "cancelled" || row.status === "interrupted" ? undefined : record?.status === "failed" ? record.error : record?.kind === "tool" ? record.toolResult?.content ?? record.output : record?.output;
  const text = answerText(answerShape(output));
  return (
    <div className="step-detail" data-testid="step-detail">
      {tools.map((call) => (
        <ValueBlock key={call.callId} label={call.source === "model" ? "Called" : "Call"} text={toolCallText(call).full} lines={3}
          more={call.result === undefined ? undefined : answerText(answerShape(call.result))} />
      ))}
      {text !== "" && <ValueBlock label={row.status === "failed" ? "Error" : "Output"} text={text} />}
    </div>
  );
}
