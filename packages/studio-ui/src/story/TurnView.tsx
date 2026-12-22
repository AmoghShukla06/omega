// One turn of the story (STUDIO-10X §6.4): the input as written ("You · Turn 1 · 3 min ago" on omega dev; "Turn 1 · 3 min
// ago" where a caller is signed in, as the run does not record who started it and it may be another caller's), the versions switcher
// when it has versions, the shown run's "Run started → result" line, the steps group, the cards where the turn stopped (a decision, a failure, a cancel), the
// answer (on screen with no click once it is done), the one quiet run line, and the action row. At the Raw level the
// answer gives way to the turn's event stream. A click on a turn the map does not show moves the map to it.

import { useState, type MouseEvent, type ReactElement } from "react";
import { useParentRun } from "../fork/useParentRun.js";
import { isStudioInterruptedStep, STUDIO_RESTART_BEFORE_START_MESSAGE, STUDIO_RESTART_QUEUED_MESSAGE, type StudioGraphDocument, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import { interruptedNote, type InterruptionCause } from "../drift/interruption.js";
import { NoCheckpointsNote, noCheckpointsSaved } from "../run-options/NoCheckpointsNote.js";
import { OlderGraphNote } from "../drift/OlderGraphNote.js";
import { LineageNote } from "../fork/LineageNote.js";
import { RawEvents } from "../events/RawEvents.js";
import { FailureCard, type FailedStep } from "../failure/FailureCard.js";
import { failureCause, failureDisplayText } from "../failure/failure-cause.js";
import type { StepRecord } from "../graph/node-preview.js";
import { inputSummary } from "../input/composer-shape.js";
import { DecisionCard } from "../interrupts/DecisionCard.js";
import { actorWords, childStepName, decisionTitle } from "../interrupts/decision-words.js";
import { approvable, useDecideAll } from "../interrupts/useDecideAll.js";
import { refusedLineId, refusedProps } from "../interrupts/decision-refused.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedReason } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { WaitingLine } from "../interrupts/WaitingLine.js";
import { declaredAttempts } from "../node-panel/node-record.js";
import { answerShape, answerText, type AnswerShape } from "../render/answer-shape.js";
import { awaitsBridgeAnswer, gateRejection, isRejectedRun, isRunExecuting, rejectedGate, type RunPhase } from "../run/status.js";
import { runFromView } from "../run/run-model.js";
import { stepTotals, type TurnTotals } from "../run/run-totals.js";
import { AnswerView } from "./AnswerView.js";
import { plural, runLine } from "./run-line.js";
import { RunLineView, type SubagentModelFailure } from "./RunLineView.js";
import { HeldNote } from "./HeldNote.js";
import { TurnDefaults } from "./DefaultsChip.js";
import { endSteps, finishedCount, nodeTitle, turnRows, whyStep } from "./step-rows.js";
import { shownInput } from "./shown-input.js";
import { RunStartedLine } from "./run-started.js";
import { StepsGroup } from "./StepsGroup.js";
import { TurnAsks, turnAsked } from "./TurnAsks.js";
import { directTurnSteers, TurnSteers } from "./TurnSteers.js";
import { TurnMenu } from "./TurnMenu.js";
import { exportName, runningTurnActions, turnActionsFor, type TurnAction } from "./turn-actions.js";
import { isOpenDecision, type StoryPrimary } from "./primary.js";
import type { Turn, TurnVersion } from "./turn-model.js";
import { runSettingLabel } from "../presets/assistant-words.js";
import { VersionsSwitcher } from "./VersionsSwitcher.js";
import { SubagentChip } from "../subagents/subagent-chip-loader.js";
import { TurnTeam } from "../team/turn-team-loader.js";
import type { ReadingLevel } from "./reading-level.js";
import type { ConversationRunRecord } from "./useConversation.js";
import type { StudioCaller } from "@omega/studio-protocol/client";
import { StartedByLine, starterWho } from "../run/StartedBy.js";

export interface TurnViewProps {
  readonly turn: Turn;
  readonly version: TurnVersion;
  readonly record: ConversationRunRecord;
  readonly parent: { readonly number: number; readonly totals: TurnTotals } | undefined;
  readonly agent: string;
  readonly graph: StudioGraphDocument | undefined;
  /** This turn's run is the page's selected run. */
  readonly selected: boolean;
  /** Its run line carries the page's one status (`run-status`): the selected run, once the page has read it (page-status.ts). */
  readonly saysPageStatus: boolean;
  /** The last turn shown while nothing runs: its actions are always visible. */
  readonly atRest: boolean;
  /** The last turn shown (its interrupted or paused state is the composer's bar). */
  readonly last: boolean;
  /**
   * The story ends at a branch note under this turn (the next turn continued another branch): the bar under the turns is
   * for sending on that branch and has no Continue, so this turn offers its own, even as the last turn shown.
   */
  readonly branchBelow?: boolean | undefined;
  readonly level: ReadingLevel;
  readonly setLevel: (level: ReadingLevel) => void;
  readonly canRetry: boolean;
  readonly selectedNodeId: string | undefined;
  /** Which run of the selected node the selected step shows (1 for its first; 0 for none by then); its newest when undefined. */
  readonly selectedOccurrence?: number | undefined;
  readonly link: string;
  /** A step row's own run of its node comes with it (`occurrence`, 1 for the first); a decision's link has none. */
  readonly onSelectNode: (runId: string, nodeId: string, occurrence?: number) => void;
  readonly onWhy: (runId: string, nodeId: string) => void;
  readonly onPickVersion: (runId: string) => void;
  readonly onRetried: (runId: string) => void;
  readonly onDecided: () => void;
  /**
   * Continues an interrupted or paused run (an earlier turn's; the last turn's is the composer's). Absent while the agent
   * cannot run here (omega dev would refuse it, as while its file does not load): the turn still says where it stopped.
   */
  readonly onContinue?: ((runId: string) => void) | undefined; readonly continueBusy?: boolean | undefined; // an action in flight: its Continue is off
  /** The run record can open now (its drawer lives with the map). */
  readonly canOpenRecord: boolean;
  /** The input of the turn this run was forked from: the question shown when the run's own record holds none. */
  readonly parentInput?: unknown;
  /** The conversation's one filled button (story/primary.ts): this turn's Retry is filled only when it is this turn's. */
  readonly primary: StoryPrimary;
  /** The open decision the conversation shows as a card (every other open one is an "Also waiting" line). */
  readonly activeDecision: string | undefined;
  readonly onChooseDecision: (interruptId: string) => void;
  /** The failure card's dry run: refused means Retry is not offered (the composer takes the primary back). */
  readonly onRetryPlan: (runId: string, refused: boolean) => void;
  /** Why this turn was interrupted, when the page can tell (drift/interruption.ts). */
  readonly interruptedCause?: InterruptionCause | undefined;
  /** The story follows its end now: a decision card that appears takes focus only then (never one the reader cannot see). */
  readonly following?: () => boolean;
  /** The workspace's items for the turn's ⋯ (turn-actions.ts). */
  readonly actions?: readonly TurnAction[] | undefined;
  /**
   * The file that does not load (the one the cause card names), while the entry's file does not load: the turn's approval
   * and wait cards keep their question and offer no buttons until it loads (interrupts/DecisionCard.tsx); its tool-call
   * cards are unchanged.
   */
  readonly blockedFile?: string | undefined;
  /** Opens the Subagents drawer for a turn's run; with it, a turn whose run started subagents shows their chip in its header. */
  readonly onSubagents?: ((runId: string, focus?: string) => void) | undefined;
  /**
   * Who the server says is signed in (info.caller): absent under omega dev, a caller or null under omega serve. The run does not
   * record who started it, so a signed-in page cannot tell its own turns from another caller's: the label then names no one.
   */
  readonly caller?: StudioCaller | null | undefined;
  /** The earlier turn this one repeats (a Chat retry keeps that turn's chat turn id): "Repeated from Turn 1". */
  readonly repeatOf?: number | undefined;
  /** The entry id, so an echo-model notice on the run line can switch models cleanly. */
  readonly entryId?: string | undefined;
}

/** "just now", "3 min ago", "2 h ago", else the date. */
export function ago(iso: string | undefined, now = Date.now()): string {
  const at = iso === undefined ? Number.NaN : Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });
}

/**
 * The turn's answer, once the run is Done AND the record read says so: the stream can say Done before the run is read
 * again, and the record read during the turn holds the output so far (an earlier step's, such as a draft's routing
 * fields), which is never shown as the answer (rules 1 and 12).
 */
export function turnAnswer(status: RunPhase, view: StudioRunView | undefined): AnswerShape | undefined {
  return status === "succeeded" && view?.status === "succeeded" ? answerShape(view.output) : undefined;
}

/** The model a node declares (`config.model`), as the map's line 2 reads it. */
function declaredModel(node: { readonly config?: Readonly<Record<string, unknown>> | null } | undefined): string | undefined {
  const model = node?.config?.model;
  return typeof model === "string" && model !== "" ? model : undefined;
}

/** Why a Studio restart cancelled the run before it started, as its turn says it (one full stop), or undefined. */
export function restartNote(view: StudioRunView | undefined): { readonly reason: string; readonly text: string } | undefined {
  const reason = view?.policy?.cancellationReason;
  const fallback = reason === "studio_restart_before_start" ? STUDIO_RESTART_BEFORE_START_MESSAGE
    : reason === "studio_restart_queued" ? STUDIO_RESTART_QUEUED_MESSAGE : undefined;
  if (reason === undefined || fallback === undefined) return undefined;
  const text = view?.policy?.cancellationMessage ?? fallback;
  return { reason, text: text.endsWith(".") ? text : `${text}.` };
}

/** A cancelled turn's note: the steps it finished before the cancel (the input step that ran included, as the group line counts; the aborted step is not among them). */
export function cancelledNote(finished: number): string {
  return finished === 0 ? "Cancelled before a step finished." : `Cancelled after ${plural(finished, "step")}.`;
}

function subagentModelFailure(step: StepRecord): SubagentModelFailure | undefined {
  // Historical records have only error text; it cannot reliably distinguish a parent error from the child's refusal.
  const failure = step.metadata?.subagentModelFailure as SubagentModelFailure | undefined;
  return step.kind === "agent" && typeof failure?.model === "string"
    && (failure.registration === "child-app" || failure.registration === "tool-providers") ? failure : undefined;
}

export function TurnView(props: TurnViewProps): ReactElement {
  const { turn, version, record, parent, agent, graph, selected, atRest, level, setLevel, canRetry, selectedNodeId, link, onContinue, continueBusy } = props;
  const { view, totals, status, decisions } = record;
  const title = (nodeId: string) => nodeTitle(graph, nodeId);
  const rows = turnRows(record, graph);
  const restart = restartNote(view);
  // Under way, or queued to start (a delay, a busy conversation): Cancel is its action, as the run bar had it.
  const running = isRunExecuting(status);
  const input = shownInput(view) ?? (Object.hasOwn(props, "parentInput") ? props.parentInput : undefined);
  // The step that failed the turn: never one omega dev's stop cut off (Interrupted, and run again by Continue).
  // A rejection that ended the turn refused names its rejected step as a failure does.
  const failedRecords = status === "failed" || isRejectedRun(status, view) ? view?.steps.filter((step) => step.status === "failed" && !isStudioInterruptedStep(step)) : undefined;
  const failedRecord = failedRecords?.at(-1);
  const subagentFailure = failedRecords?.map(subagentModelFailure).find((reason) => reason !== undefined);
  const failedRow = failedRecord === undefined ? undefined : rows.filter((row) => row.kind === "step" && row.nodeId === failedRecord.nodeId).at(-1);
  const failed: FailedStep | undefined = failedRecord === undefined || failedRow === undefined ? undefined : {
    nodeId: failedRecord.nodeId, nodeKind: failedRecord.kind, error: failedRecord.error, attempts: failedRecord.attempts ?? 1,
    declared: declaredAttempts(graph?.nodes.find((node) => node.id === failedRecord.nodeId)), input: failedRecord.input,
    model: declaredModel(graph?.nodes.find((node) => node.id === failedRecord.nodeId)),
    step: rows.filter((row) => row.kind === "step").indexOf(failedRow) + 1,
    durationMs: stepTotals(totals, failedRow.nodeId, failedRow.occurrence)?.agentMs ?? undefined
  };
  const answer = turnAnswer(status, view);
  // The provider defaults its agent steps' model calls applied, read once the turn has settled (the meta line's chip).
  const agentSteps = view === undefined || running ? [] : view.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId);
  const parentBranch = view?.lineage === undefined ? undefined : turn.versions.find((item) => item.runId === view.lineage!.parentRunId);
  const why = whyStep(rows, view);
  // A rejected approval failed the turn: who rejected it and why come from that exact approval's decision, else unsaid.
  const gate = failed === undefined ? undefined : rejectedGate(view);
  const rejection = gate === undefined || gate.nodeId !== failed?.nodeId ? undefined : { decided: gateRejection(gate, decisions) };
  const rejected = rejection === undefined ? undefined
    : { by: rejection.decided === undefined ? undefined : actorWords(rejection.decided.actor), reason: rejection.decided?.reason ?? undefined };
  // The shown run's line says the failure as its card does: a rejection by its reason, else the step's error in the card's words.
  const failure = failed === undefined ? undefined : rejected !== undefined ? rejected.reason
    : failureDisplayText(failed.error ?? undefined, failureCause(failed.error ?? undefined, failed.nodeKind, failed.model));
  const line = runLine({ status, totals, failedAt: failed === undefined ? undefined : title(failed.nodeId), rejected, parent });
  const summary = input === undefined ? undefined : inputSummary(input);
  // Who the label names: the run's own stamp when it has one, else (a run with no stamp) "You" on omega dev, which reports no caller.
  const who = view?.startedBy !== undefined ? starterWho(view.startedBy) : props.caller === undefined ? "You" : undefined;
  // The bar under the turns continues this turn (the last one shown), unless the story ends at a branch note instead.
  const barContinues = props.last && props.branchBelow !== true;
  // A click anywhere on a turn the map does not show moves the map to it (§6.3), except on a control or while text is
  // being selected; keyboard users reach the same through the turn's step rows.
  const pickTurn = (event: MouseEvent<HTMLElement>) => {
    if (selected) return;
    const target = event.target as HTMLElement;
    if (target.closest("button, a, input, textarea, select, label, [role=menu], [role=slider], [contenteditable=true]") !== null) return;
    if ((window.getSelection()?.toString() ?? "") !== "") return;
    props.onPickVersion(version.runId);
  };
  const render = (comparing: boolean, actions: readonly TurnAction[]): ReactElement => {
    return (
    <article className="turn" data-testid="turn" data-turn={turn.number} data-version={version.number} data-run-id={version.runId} data-status={status}
      data-at-rest={atRest} data-selected={selected} aria-current={selected ? "true" : undefined} aria-label={`Turn ${turn.number}`} onClick={pickTurn}>
      <header className="turn-head">
        <p className="turn-label">
          {/* The turn the map shows carries a shape as well as aria-current, as the Chat rail's open run does (OpenRunMark). */}
          {selected && <span className="turn-picked" data-testid="turn-picked" aria-hidden="true">▸</span>}
          {who !== undefined && <span className="turn-who">{who}</span>}
          <span className="quiet">{who !== undefined ? " · " : ""}Turn {turn.number}{view === undefined ? "" : ` · ${ago(view.createdAt)}`}</span>
          {props.repeatOf !== undefined && <span className="quiet turn-repeat" data-testid="turn-repeat"> · Repeated from Turn {props.repeatOf}</span>}
          {turn.versions.length > 1 && <VersionsSwitcher turn={turn} version={version} onPick={props.onPickVersion} />}
        </p>
        {summary !== undefined && <p className={summary.kind === "text" ? "turn-input" : "turn-input turn-input-fields"} data-testid="turn-input">{summary.text}</p>}
        {/* The shown run's one "Run started → result" line, in one place from its start to its result (run-started.tsx). */}
        {selected && <RunStartedLine status={status} view={view} answer={answer} failure={failure} title={title} />}
        {view?.startedBy !== undefined && <StartedByLine runId={version.runId} starter={view.startedBy} className="turn-started-by quiet" testId="turn-started-by" />}
        {props.onSubagents !== undefined && <SubagentChip runId={version.runId} status={status} onOpen={props.onSubagents} />}
      </header>
      {view?.lineage !== undefined && (
        <LineageNote run={runFromView(view)} openRun={props.onPickVersion} compared={comparing ? view.id : undefined}
          parentNumber={parentBranch?.number} unchanged={version.unchanged} />
      )}
      {level !== "raw" && (
        <StepsGroup runId={version.runId} agent={agent} rows={rows} totals={totals} view={view} graph={graph} running={running} level={level}
          stopped={status === "waiting" || status === "paused" || status === "interrupted" ? status : undefined} cancelled={status === "cancelled"}
          changed={`${status}:${view?.updatedAt ?? ""}`} selectedNodeId={selected ? selectedNodeId : undefined}
          selectedOccurrence={selected ? props.selectedOccurrence : undefined}
          onSelectNode={(nodeId, occurrence) => props.onSelectNode(version.runId, nodeId, occurrence)} />
      )}
      {level !== "raw" && turnAsked(view) && <TurnAsks runId={version.runId} view={view} agent={agent} running={running} changed={`${status}:${view.updatedAt}`} />}
      {level !== "raw" && <TurnSteers steers={directTurnSteers(view)} />}
      <Decisions decisions={decisions} view={view} title={title} onDecided={props.onDecided} canOpenRecord={props.canOpenRecord} status={status}
        active={props.activeDecision} onChoose={props.onChooseDecision} onSelectNode={(nodeId) => props.onSelectNode(version.runId, nodeId)}
        following={props.following} blockedFile={props.blockedFile} graph={graph} />
      {failed !== undefined && view !== undefined && (
        <FailureCard runId={version.runId} view={view} agent={agent} failed={failed} rejected={rejected} title={title} canRetry={canRetry} onRetried={props.onRetried}
          primary={props.primary.kind === "retry" && props.primary.runId === version.runId} onPlan={(refused) => props.onRetryPlan(version.runId, refused)} />
      )}
      {failed !== undefined && view?.metadata?.channelStartedBy !== undefined && (
        <p className="failure-next quiet" data-testid="failure-channel">
          Sent from a channel. Retrying here answers in Studio only; to answer in the channel, send the message again there.
        </p>
      )}
      {/* The last turn's Continue is the bar under the turns: the one button, so the turn only says where it stopped. */}
      {status === "paused" && barContinues && view?.lineage !== undefined && (
        <p className="turn-note turn-stopped" data-testid="turn-stopped">
          <span>Paused here.{onContinue === undefined ? "" : " Continue below runs the next step."}</span>
        </p>
      )}
      {!barContinues && (status === "paused" || (status === "interrupted" && !noCheckpointsSaved(view))) && (
        <p className="turn-note turn-stopped" data-testid="turn-stopped">
          <span>{status === "paused" ? "Paused here." : interruptedNote(props.interruptedCause)}</span>
          {onContinue !== undefined && !awaitsBridgeAnswer(view) && (
            <>
              {" "}
              <button type="button" className="button" data-variant="secondary" data-testid="run-action" disabled={continueBusy === true} aria-busy={continueBusy === true} onClick={() => onContinue(version.runId)}>{status === "paused" && view?.lineage !== undefined ? "Continue from here" : "Continue"}</button>
            </>
          )}
        </p>
      )}
      {status === "cancelled" && (restart !== undefined
        ? <p className="turn-note quiet" data-testid="turn-cancelled" data-cancel-reason={restart.reason}>{restart.text}</p>
        : <p className="turn-note quiet" data-testid="turn-cancelled">{view === undefined ? "Cancelled." : cancelledNote(finishedCount(rows) + endSteps(view))}</p>)}
      {level !== "raw" && answer !== undefined && <TurnTeam runId={version.runId} answer={answerText(answer)} />}
      {level === "raw" ? <RawEvents runId={version.runId} threadId={view?.threadId ?? null} traceId={view?.traceId} />
        : answer !== undefined && <AnswerView agent={agent} output={view?.output} turn channel={view?.metadata?.channelStartedBy !== undefined} />}
      <RunLineView line={line} selected={props.saysPageStatus} setting={view === undefined ? undefined : runSettingLabel(view, agent)}
        entryId={props.entryId ?? view?.entryId ?? undefined} threadId={view?.threadId ?? undefined}
        subagentModel={view !== undefined && Object.hasOwn(view, "subagentModel") ? view.subagentModel : undefined} subagentFailure={subagentFailure}
        defaults={agentSteps.length === 0 ? undefined : <TurnDefaults runId={version.runId} nodeIds={agentSteps} changed={`${status}:${view?.updatedAt ?? ""}`} />} />
      <HeldNote view={view} />
      {/* Cut off before it saved a checkpoint (Run options: saved only when a run stops): nothing to continue from. */}
      {noCheckpointsSaved(view) && <p className="turn-note"><NoCheckpointsNote view={view} /></p>}
      {selected && !running && <OlderGraphNote runId={version.runId} status={status} />}
      {(!running || actions.length > 0) && (
        <div className="turn-actions" data-testid="turn-actions">
          {/* A turn that waits for a person or is paused has no answer yet (§6.3): no Why? until it has one; its ⋯ (the
              run record, timing, raw events) stays. */}
          {!running && why !== undefined && status !== "waiting" && status !== "paused" && (
            <button type="button" className="text-button" data-testid="turn-why" onClick={() => props.onWhy(version.runId, why)}
              title="What the model saw for this answer (w)">Why?</button>
          )}
          <TurnMenu answer={answer === undefined ? "" : answerText(answer)} link={link} level={level} setLevel={setLevel} runId={version.runId}
            actions={actions} onlyActions={running} exported={{ name: exportName(agent, turn.number), view }} />
        </div>
      )}
    </article>
  );
  };
  return view?.lineage === undefined ? render(false, running ? runningTurnActions(props.actions, version.runId, props.record) : turnActionsFor(props.actions ?? [], props.record)) : <TurnLineage props={props}>{render}</TurnLineage>;
}

function TurnLineage({ props, children }: { readonly props: TurnViewProps; readonly children: (comparing: boolean, actions: readonly TurnAction[]) => ReactElement }): ReactElement {
  const origin = useParentRun({ view: props.record.view });
  const [compared, setCompared] = useState<string>();
  const comparing = compared === props.version.runId;
  const actions: TurnAction[] = isRunExecuting(props.record.status) ? runningTurnActions(props.actions, props.version.runId, props.record) : turnActionsFor(props.actions ?? [], props.record);
  if (origin !== undefined) actions.push({ id: "compare-parent", group: "turn", label: comparing ? "Hide comparison with the run it came from" : "Compare with the run it came from", select: () => setCompared(comparing ? undefined : props.version.runId) });
  if (origin !== undefined && origin.kind !== "gone") actions.push({ id: "open-parent", group: "turn", label: "Open the run it came from", select: () => props.onPickVersion(origin.runId) });
  return children(comparing, actions);
}

/** "Refund · issue_refund": the step that asks, then what it asks about when that says more than the step's name. */
export function alsoWaiting(step: string, about: string | null): string {
  return about === null || about.trim() === "" || about.trim().toLowerCase() === step.trim().toLowerCase() ? step : `${step} · ${about}`;
}

/**
 * The turn's decisions where it stopped: decided ones as their folded lines, and the open one the conversation shows as
 * a card (one at a time across every turn, calm rule 2: one filled button). Others that wait too are one line each,
 * "Also waiting: …", and Decide makes that one the card. One withdrawn when the turn stopped says so while it is stopped,
 * and reads as history once the turn went on (Continue), "then asked again" when the same step asked again after it.
 * While the entry's file does not load (`blockedFile`), an approval's or a wait's card offers no buttons, only when they
 * come back; Decide still shows another one that waits.
 */
function Decisions({ decisions, view, title, onDecided, onSelectNode, canOpenRecord, active, onChoose, status, following, blockedFile, graph }: {
  readonly decisions: ConversationRunRecord["decisions"]; readonly view: ConversationRunRecord["view"]; readonly title: (nodeId: string) => string;
  readonly onDecided: () => void; readonly onSelectNode: (nodeId: string) => void; readonly canOpenRecord: boolean;
  readonly active: string | undefined; readonly onChoose: (interruptId: string) => void; readonly status: RunPhase;
  readonly following: (() => boolean) | undefined; readonly blockedFile: string | undefined;
  /** The entry's graph: a LangGraph entry's wait card offers the Command beside its answer. */
  readonly graph: StudioGraphDocument | undefined;
}): ReactElement {
  const shown = decisions.filter((item) => item.kind !== "breakpoint");
  // Approve all: the open approvals of the first one's run, only where a card could take the decision itself.
  const batch = blockedFile === undefined ? approvable(shown.filter(isOpenDecision)) : [];
  return (
    <>
      {shown.filter((item) => !isOpenDecision(item) || item.id === active).map((item) => (
        <DecisionCard key={item.id} interrupt={item} asker={decisionTitle(item, title(item.nodeId))} view={view} title={title} onDecided={onDecided} onSelectNode={onSelectNode}
          canOpenRecord={canOpenRecord} turnStatus={status} mayTakeFocus={following} blockedFile={blockedFile} graph={graph}
          askedAgain={shown.slice(shown.indexOf(item) + 1).some((later) => later.nodeId === item.nodeId)} />
      ))}
      {shown.filter((item) => isOpenDecision(item) && item.id !== active).map((item) => (
        <p key={item.id} className="decision-also">
          <span className="quiet">Also waiting for you: </span>{alsoWaiting(title(item.nodeId), item.tool?.toolName ?? childStepName(item) ?? item.label ?? null)}{" "}
          <button type="button" className="text-button" data-testid="decision-choice" data-interrupt-id={item.id} onClick={() => onChoose(item.id)}>Decide</button>
        </p>
      ))}
      <div className="decisions-send">
        <WaitingLine open={shown.filter(isOpenDecision)} nameOf={(item) => decisionTitle(item, title(item.nodeId))} />
        {batch.length > 1 && <ApproveAll batch={batch} onDecided={onDecided} card={shown.some((item) => isOpenDecision(item) && item.id === active) ? active : undefined} />}
      </div>
    </>
  );
}

/**
 * One "Approve all N" for the open approvals of a run; hidden while the batch is sent, its refusal said in words. A caller whose
 * list refuses running resumes nothing: it is in the one refused look and sends nothing, pointing at the refusal line of the open
 * decision this turn shows as a card (`card`), else at a line of its own beside it.
 */
function ApproveAll({ batch, onDecided, card }: { readonly batch: readonly StudioInterrupt[]; readonly onDecided: () => void; readonly card: string | undefined }): ReactElement {
  const all = useDecideAll();
  const { connection } = useConnection();
  const reason = refusedReason(connection.info, "run");
  const ownLine = card === undefined ? `approve-all-refused-${batch[0]!.id}` : undefined;
  const refusal = reason === null ? null : { reason, line: ownLine ?? refusedLineId(card!) };
  return (
    <>
      {!all.busy && (
        <p className="decision-also">
          <button type="button" className="text-button" data-testid="decision-approve-all" {...refusedProps(refusal)}
            onClick={() => { if (refusal === null) all.approveAll(batch, onDecided); }}>Approve all {batch.length}</button>
          {refusal !== null && ownLine !== undefined && <>{" "}<span id={ownLine} data-testid="decision-refused"><RefusedNote reason={refusal.reason} /></span></>}
        </p>
      )}
      {all.problem !== undefined && <p className="problem" role="alert" data-testid="decision-all-error">{all.problem}</p>}
    </>
  );
}
