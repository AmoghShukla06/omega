// The story column (STUDIO-10X §6.4): the conversation is the page. A list of turns, each one input and everything that
// ran because of it, then the composer, which never moves. A new conversation shows the agent's purpose and its
// example inputs; a turn's versions show one at a time; when a later turn continued another version than the one
// shown, the story stops with a note that says so (6.4.1) instead of stacking it under this one. `d` cycles the
// reading levels, `/` goes to the composer, `w` opens Why? on the last answer. The story follows new rows while it is
// scrolled to its end. Its last line is a slot of its own, held open, where a reload is said ("Code reloaded"): what
// it shows comes and goes there without moving anything, wherever the reader is.

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactElement, type ReactNode } from "react";
import type { StudioCheckpoint, StudioGraphDocument, StudioInterrupt } from "@omega/studio-protocol/client";
import { useMediaQuery } from "../app/hooks.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { useDevState } from "../drift/DevEvents.js";
import { interruptionCause } from "../drift/interruption.js";
import { ReloadLine } from "../drift/ReloadLine.js";
import { chatTurnMessage } from "../chat/chat-turn.js";
import { noCheckpointsSaved } from "../run-options/NoCheckpointsNote.js";
import { CannotRunBar } from "../failure/CannotRunBar.js";
import { loadProblemFile, type EntryLoadError } from "../failure/load-problem.js";
import { Composer } from "../input/Composer.js";
import type { ComposerPhase } from "../input/ComposerBar.js";
import { composerShape, messageInput, PLAIN_MESSAGE_SHAPE, type InputSchema } from "../input/composer-shape.js";
import { useAgentLastInput } from "../input/useAgentLastInput.js";
import { composerRefusal } from "../input/composer-refusal.js";
import { readerLine } from "../chat/viewer-words.js";
import { occurrenceStep, recordOccurrence } from "../node-panel/node-record.js";
import type { GraphRoute } from "../router/routes.js";
import { routeHash } from "../router/routes.js";
import { stepCheckpoints, type RunModel } from "../run/run-model.js";
import { awaitsBridgeAnswer, isRunExecuting } from "../run/status.js";
import { bridgedPause, pausedWhere } from "../interrupts/paused-nodes.js";
import type { Json } from "../state/json-patch.js";
import { pageStatusRunId } from "./page-status.js";
import { conversationLine } from "./run-line.js";
import { activeDecision, isOpenDecision, storyPrimary } from "./primary.js";
import { LEVEL_WORD, nextLevel, useReadingLevel } from "./reading-level.js";
import { NewStepsPill } from "./NewStepsPill.js";
import { nodeTitle, stepCount, turnRows, whyStep } from "./step-rows.js";
import { selectedRowKey } from "./StepsGroup.js";
import { findVersion, storyPlan, type StoryPlan, type Turn } from "./turn-model.js";
import { repeatedTurns } from "./repeated-turns.js";
import { shownInput } from "./shown-input.js";
import { shownChatLeaf } from "./send-after.js";
import { TurnView } from "./TurnView.js";
import { useConversation, type ConversationRunRecord } from "./useConversation.js";
import { revealOpened } from "./reveal-opened.js";
import { useStoryFollow, waitingCard } from "./useStoryFollow.js";
import { useShowPicked } from "./useShowPicked.js";
import { useReadTurn } from "./read-turn-loader.js";
import { useVersionKeys } from "./version-keys.js";
import { originalRunOf } from "./original-run.js";
import { turnHistory, withHistory, withListHistory } from "./turn-history.js";
import { StopAllTurns } from "./StopAllTurns.js";
import type { TurnAction } from "./turn-actions.js";
import "./story.css";

// What reviewers said about the run loads on demand, so it adds nothing to the page's first load.
const ReviewSummary = lazy(() => import("../annotation-queues/ReviewSummary.js").then((found) => ({ default: found.ReviewSummary })));

/** The map's own message box's way to send (MapHead): off (`busy`) while the composer's Send is. */
export interface MapSend { readonly send: (message: string) => void; readonly busy: boolean }

export interface StoryColumnProps {
  readonly entryId: string;
  /** The agent's name, and its one-sentence purpose when it declares one. */
  readonly agent: string;
  readonly purpose: string | undefined;
  readonly graph: StudioGraphDocument | undefined;
  /** The agent's declared input schema (null: none; undefined: being read). */
  readonly schema: InputSchema | null | undefined;
  /** An example input the entry declares, for a graph with no schema to start its JSON box from. */
  readonly inputExample?: Json | undefined;
  /** Where the graph's code is, in words, for the first-use hint of a graph that lists no input. */
  readonly inputWhere?: string | undefined;
  readonly threadId: string | undefined;
  readonly route: GraphRoute;
  /**
   * The route's run is gone (rolled back, deleted, unknown): no other run's turns or decision are shown under its address
   * (a fork's live approval card would read as the gone run's). The composer stays, for a new turn.
   */
  readonly goneRun?: boolean | undefined;
  /** The run the page follows live (the route's run), as every view shows it. */
  readonly live: RunModel | undefined;
  /** The server runs this agent here (calm rule 5: no composer otherwise). */
  readonly canRun: boolean;
  /** Why it cannot run here, with the fix, when the page knows (lane L5's run/runnable.ts), or that the agent could not be read. */
  readonly cannotRunReason?: string | undefined;
  /** The agent is still being read: whether it runs here is not known yet, so nothing is said about it. */
  readonly agentReading?: boolean;
  /** The agent's code does not load (its load error, and the module it comes from): the cause card takes the composer's place. */
  readonly loadProblem?: { readonly error: EntryLoadError; readonly module: string } | undefined;
  /** The server forks and replays runs (Retry this step). */
  readonly canRetry: boolean;
  readonly busy: boolean;
  readonly problem: string | undefined;
  /** Sends a turn; resolves false when it was stopped before it started (Add a model cancelled). */
  readonly onSend: (input: Json, after?: string | null) => void | Promise<boolean>;
  readonly onCancel: (runId: string) => void;
  /** Stops a running native LangGraph thread turn and deletes it (Stop and undo); absent where it cannot. */
  readonly onStopAndUndo?: ((runId: string) => void | Promise<void>) | undefined;
  readonly onContinue: (runId: string) => void; readonly continuingRuns?: ReadonlySet<string> | undefined; readonly isContinuing?: ((runId: string) => boolean) | undefined;
  /**
   * Continues a waiting run paused at a bridged LangGraph static breakpoint by deciding that breakpoint's row (the bar's
   * Continue there): the run's own continue route refuses a waiting run.
   */
  readonly onContinueBreakpoint?: ((runId: string, interruptId: string) => void) | undefined;
  /**
   * An earlier stopped turn can be continued here: the entry runs here by the page's last read of it (kept while the page
   * reads it again, so its Continue is there from the first frame). `canRun` decides when this is not given.
   */
  readonly canContinue?: boolean;
  /** Moves the page to another run of the conversation (a version, a retry). */
  readonly onShowRun: (runId: string) => void;
  /** The turn the reader scrolled to (read-turn.ts), for the map to show it. */
  readonly onReadTurn?: ((runId: string) => void) | undefined;
  /**
   * A node selected in a turn, at the step that shows its run there (`at.step`, 1-based as the route has it): a step
   * row's own run of its node, undefined for its newest run (and for a selection that names no run, a decision's link).
   */
  readonly onSelectNode: (runId: string, nodeId: string, at: StepAt) => void;
  readonly onWhy: (runId: string, nodeId: string) => void;
  readonly onRunChanged: () => void;
  /** Another panel holds this state's primary action (the fork editor): Send is not filled then (calm rule 2). */
  readonly sendSecondary?: boolean;
  /** The run record (the audit drawer, hosted with the map) can open now. */
  readonly canOpenRecord?: boolean;
  /** Where the map is, in the story's words ("Turn 1 of 2 (older)"), for the map's header; with the latest turn's run when it is older. */
  readonly onWhere?: (where: string | undefined, latest?: string) => void; readonly onReady?: ((ready: boolean) => void) | undefined;
  /** Given the map's own message box's send (this composer's path) while the agent takes a message and can run here. */
  readonly onMapSend?: (run: MapSend | undefined) => void;
  /** The run the map shows when it is a fork whose edit changed nothing (its steps are then not marked edited), else undefined. */
  readonly onUnchanged?: (runId: string | undefined) => void;
  /** The turn as asked when the run the map shows is a fork of it, else undefined: the map's head offers "Back to original" too. */
  readonly onOriginal?: (runId: string | undefined) => void;
  /** The run whose Continue the bar under the turns holds (a paused last turn), else undefined: a step view offers its own otherwise. */
  readonly onBarRun?: (runId: string | undefined) => void;
  /** Filled with how [ ] Home End move along the selected turn's step rows (the page's keys call it). */
  readonly stepper?: MutableRefObject<((move: StepMove) => void) | undefined>;
  /** Send starts a turn that keeps no conversation ("Send without a conversation", in Run settings): the composer says so while it is on. */
  readonly stateless?: boolean;
  /** The run options set for the turns sent from here, in words (⋯ > Run settings); the composer says them. */
  readonly runNote?: string | undefined;
  /** The workspace's items for every turn's ⋯ (turn-actions.ts). */
  readonly turnActions?: readonly TurnAction[];
  /** Opens Run settings (the composer's footer, or the turn's ⋯ below 1280 px while the story has a menu). */
  readonly onRunSettings?: (() => void) | undefined;
  /** The Timing view is shown: the composer keeps to what a reply needs (calm rule 14), as it does under a step view. */
  readonly timing?: boolean | undefined;
  /** Opens Run several inputs. */
  readonly onRunMany?: (() => void) | undefined;
  /** Opens the Subagents drawer for a turn's run (each turn whose run started subagents shows their chip). */
  readonly onSubagents?: ((runId: string, focus?: string) => void) | undefined;
  /** Opens Edit state and fork for a paused turn's run when available. */
  readonly onEditStateAndFork?: ((runId: string) => void) | undefined;
  /** Shown in the composer's footer before Run settings: the model choice. */
  readonly composerExtra?: ReactNode;
  /** A chat agent's conversation with earlier messages: the composer says when a run would not see them (Composer earlierMessages). */
  readonly earlierMessages?: boolean | undefined;
  /** An Agent entry: its composer is a message box whose input is the text itself (Composer messageAgent). */
  readonly messageAgent?: boolean | undefined;
  /** Whether a run with this input starts fresh, not seeing the earlier messages (Composer startsFresh). */
  readonly startsFresh?: ((input: unknown) => boolean) | undefined;
  /** Shown in the turns' place (the step view, §6.3: the left column holds what you read); the composer stays under it. */
  readonly replaced?: ReactElement | undefined;
  /** Whether the story pane is on screen (a narrow window shows the story or the map); undefined means shown. */
  readonly shown?: boolean | undefined;
}

export type StepMove = "previous" | "next" | "first" | "last";

/** The route's step (1-based) a selection in the story goes to; undefined for the newest point. */
export interface StepAt {
  readonly step: number | undefined;
}

/** The strip's steps of a turn's run, as the page numbers them: the live model's checkpoints, else its record's. */
function stripOf(record: ConversationRunRecord): readonly StudioCheckpoint[] {
  return stepCheckpoints(record.live ?? { checkpoints: record.view?.checkpoints ?? [] });
}

/** The empty story's line: Chat's words where the composer is a message box (an Agent entry's is, as Composer decides). */
export const readyLine = (agent: string, message: boolean): string => message ? `Say something to ${agent}.` : `Type the input for ${agent} below, then Run.`;

/** Where a step row's own run of its node is: the step that shows it, none for the node's newest run (node-record.ts). */
function occurrenceAt(record: ConversationRunRecord, nodeId: string, occurrence: number): StepAt {
  const index = occurrenceStep(record.view, stripOf(record), nodeId, occurrence);
  return { step: index === undefined ? undefined : index + 1 };
}

/**
 * Which run of the selected node the route's step shows, in the route's run (0: it had not run by then); undefined when
 * no step is selected, so its newest.
 */
function routeOccurrence(record: ConversationRunRecord, route: GraphRoute): number | undefined {
  if (record.runId !== route.runId || route.nodeId === undefined || route.step === undefined) return undefined;
  const checkpoint = stripOf(record)[route.step - 1];
  return checkpoint === undefined ? undefined : recordOccurrence(record.view, route.nodeId, checkpoint) ?? 0;
}

/** The step row a move lands on: from the selected row (else the last), clamped to the turn's rows. */
export function movedStep(count: number, at: number | undefined, move: StepMove): number | undefined {
  if (count === 0) return undefined;
  const from = at ?? count;
  const next = { previous: from - 1, next: at === undefined ? count - 1 : from + 1, first: 0, last: count - 1 }[move];
  return Math.max(0, Math.min(count - 1, next));
}

/** The step an interrupted turn was running: the one its last checkpoint was about to run. */
function interruptedDuring(record: ConversationRunRecord, title: (nodeId: string) => string): string | undefined {
  const next = record.view?.checkpoints.at(-1)?.nextNodeIds[0];
  return next === undefined ? undefined : title(next);
}

/** Where a paused turn stopped: the run's own pause record, else (before it is read) the step its last checkpoint was about to run. */
function pausedBefore(record: ConversationRunRecord, title: (nodeId: string) => string): string | undefined {
  const next = record.view?.pause?.nextNodeIds[0] ?? record.live?.checkpoints.at(-1)?.nextNodeIds[0];
  return next === undefined ? undefined : title(next);
}

export function StoryColumn(props: StoryColumnProps): ReactElement {
  const { entryId, agent, purpose, graph, schema, threadId, route, live, canRun, loadProblem } = props;
  const wide = useMediaQuery("(min-width: 1280px)");
  // While the code does not load, nothing can be retried (the server refuses to fork a run it cannot run): the cause card
  // in the composer's place says Retry comes back with the code, and the failure card offers none meanwhile.
  const canRetry = props.canRetry && loadProblem === undefined;
  // An earlier turn that stopped continues only where the agent runs (the last turn's Continue is the composer's, which is
  // there only then): omega dev refuses to continue a run it cannot run, as while the code does not load.
  const continueTurn = (props.canContinue ?? canRun) ? props.onContinue : undefined;
  // Nor does omega dev take an approval's or a wait's decision while the code does not load: their cards say when their
  // buttons come back, naming the file the cause card names.
  const blockedFile = loadProblem === undefined ? undefined : loadProblemFile(loadProblem.error, loadProblem.module);
  const conversation = useConversation(threadId, route.runId, live);
  const totalsLine = conversation.threadTotals === undefined ? undefined : conversationLine(conversation.threadTotals, branchedCounts(conversation.turns));
  const { connection } = useConnection();
  const [level, setLevel] = useReadingLevel(entryId);
  const chosen = useMemo(() => {
    const picked = new Map<number, string>();
    const turn = conversation.turns.find((item) => item.versions.some((version) => version.runId === route.runId));
    if (turn !== undefined && route.runId !== undefined) picked.set(turn.number, route.runId);
    return picked;
  }, [conversation.turns, route.runId]);
  const plan = props.goneRun === true ? GONE_PLAN : storyPlan(conversation.turns, chosen);
  // A Chat retry (a new run keeping the chat turn id it repeats) is labelled with the turn it repeats.
  const repeats = repeatedTurns(plan.shown.map(({ turn, version }) => ({ number: turn.number, input: shownInput(conversation.runs.get(version.runId)?.view) })));
  const last = plan.shown.at(-1);
  const lastRecord = last === undefined ? undefined : conversation.runs.get(last.version.runId);
  // A turn queued to start (a delay, a busy conversation) is under way too: the composer offers its Cancel.
  const anyRunning = [...conversation.runs.values()].some((run) => isRunExecuting(run.status));
  const executing = [...conversation.runs.values()].filter((run) => isRunExecuting(run.status)).length;
  const title = useCallback((nodeId: string) => nodeTitle(graph, nodeId), [graph]);
  const shownRunId = route.runId ?? last?.version.runId;
  // Its reviews are read once the run itself was read (a gone run's feedback would only answer 404).
  const reviewRunId = props.goneRun !== true && shownRunId !== undefined && conversation.runs.get(shownRunId)?.view !== undefined ? shownRunId : undefined;
  // alt+← / alt+→: the versions of the turn the keyboard is in, else the turn the map shows (§6.4 item 2).
  useVersionKeys(plan.shown, shownRunId, props.onShowRun, props.replaced === undefined);
  const found = conversation.ready ? findVersion(conversation.turns, shownRunId) : undefined;
  // "Turn 1 of 2 (older)" or "Turn 2 of 2 (latest)", so an earlier turn is never taken for the newest; a branch is named
  // only where the turn has more than one.
  const total = last?.turn.number ?? 0;
  const older = found !== undefined && found.turn.number < total;
  const where = found === undefined ? undefined : `Turn ${found.turn.number}${total > 1 ? ` of ${total} (${older ? "older" : "latest"})` : ""}${
    found.turn.versions.length > 1 ? ` · Branch ${found.version.number} of ${found.turn.versions.length}` : ""}`;
  const latestRunId = older ? last?.version.runId : undefined;
  const { onWhere, onReady } = props;
  useEffect(() => { onWhere?.(where, latestRunId); onReady?.(conversation.ready); }, [onWhere, onReady, where, latestRunId, conversation.ready]);
  const unchanged = found?.version.unchanged && shownRunId;
  useEffect(() => { props.onUnchanged?.(unchanged || undefined); }, [unchanged]);
  const originalRun = found === undefined ? undefined : originalRunOf(found.turn, found.version);
  useEffect(() => { props.onOriginal?.(originalRun); }, [originalRun]);

  // Why an interrupted turn stopped, from what omega dev said about its worker (never "omega dev stopped" after a reload).
  const dev = useDevState();
  const causeOf = (record: ConversationRunRecord) => interruptionCause(record.view?.status === "interrupted" ? record.view.interruptedAt : undefined, dev);
  // A bridged LangGraph static breakpoint keeps its run waiting with no card (TurnView shows none for a breakpoint): the bar
  // reads it as the pause it is, and its Continue decides that breakpoint's row. Once that decision is taken, the row reads
  // as decided while the run still says it waits: through the run's continuing window the bar keeps the pause, Continue busy.
  const pausedRow = lastRecord === undefined ? undefined : bridgedPause(lastRecord.status, lastRecord.decisions);
  const keptBridge = useRef<StudioInterrupt | undefined>(undefined);
  if (pausedRow !== undefined) keptBridge.current = pausedRow;
  const lastContinuing = last !== undefined
    && (props.continuingRuns?.has(last.version.runId) === true || props.isContinuing?.(last.version.runId) === true);
  const bridged = pausedRow ?? (lastContinuing && lastRecord?.status === "waiting" && keptBridge.current?.runId === last?.version.runId
    && !lastRecord.decisions.some(isOpenDecision) ? keptBridge.current : undefined);
  const bridgedAt = bridged === undefined ? undefined : pausedWhere(bridged, graph);
  const phase: ComposerPhase = plan.branch !== undefined
    ? { kind: "elsewhere", note: `Turn ${plan.branch.turnNumber} continues Branch ${plan.branch.continued.number}. Open that branch to send a message.` }
    : lastRecord === undefined ? { kind: "idle" }
      : isRunExecuting(lastRecord.status) ? { kind: "running" }
        : lastRecord.status === "waiting" ? (bridgedAt === undefined ? { kind: "waiting" }
          : bridgedAt.side === "before" ? { kind: "paused", before: bridgedAt.names, bridged: true }
            : { kind: "paused", before: undefined, after: bridgedAt.names, bridged: true })
          : lastRecord.status === "paused" ? { kind: "paused", before: pausedBefore(lastRecord, title) }
            // Cut off before it saved a checkpoint (Run options: saved only when a run stops), it has nothing to continue
            // from: the turn says so, and the composer sends again.
            : lastRecord.status === "interrupted" && !noCheckpointsSaved(lastRecord.view)
              ? { kind: "interrupted", during: interruptedDuring(lastRecord, title), cause: causeOf(lastRecord),
                ...(awaitsBridgeAnswer(lastRecord.view) ? { answerPending: true } : {}) }
              : { kind: "idle" };
  const barRunId = canRun && phase.kind === "paused" ? last?.version.runId : undefined;
  // While the breakpoint's Continue is in flight, the bar keeps the pause with Continue busy.
  const bridgedBusy = bridged !== undefined && lastContinuing;
  const { onBarRun } = props;
  useEffect(() => { onBarRun?.(barRunId); }, [onBarRun, barRunId]);
  // A chat turn (an agent's Graph on the one build) is offered again as its message, never with its place in the chat.
  const lastRead = shownInput(lastRecord?.view);
  const lastInput = chatTurnMessage(lastRead) ?? lastRead;

  // The conversation's one filled button (calm rule 2), decided once here and read by every card and the composer.
  const [chosenDecision, setChosenDecision] = useState<string | undefined>();
  const [refusedRetries, setRefusedRetries] = useState<ReadonlySet<string>>(new Set());
  const onRetryPlan = useCallback((runId: string, refused: boolean) => setRefusedRetries((set) => {
    if (set.has(runId) === refused) return set;
    const next = new Set(set);
    if (refused) next.add(runId); else next.delete(runId);
    return next;
  }), []);
  const decision = activeDecision(plan.shown.map(({ version }) => conversation.runs.get(version.runId)?.decisions ?? []), chosenDecision,
    plan.shown.map(({ version }) => {
      const record = conversation.runs.get(version.runId);
      return record === undefined ? [] : turnRows(record, graph).map((row) => row.nodeId);
    }));
  const primary = storyPrimary({
    elsewhere: props.sendSecondary === true, decision, anyRunning, branch: plan.branch !== undefined,
    last: last === undefined || lastRecord === undefined ? undefined : { runId: last.version.runId, status: lastRecord.status },
    canRetryLast: canRetry && last !== undefined && !refusedRetries.has(last.version.runId)
  });

  // Keys of the story: d (reading level), / (composer), w (Why? on the last answer). Never while typing.
  const scroller = useRef<HTMLDivElement>(null);
  const lastRef = useRef({ last, lastRecord, onWhy: props.onWhy });
  lastRef.current = { last, lastRecord, onWhy: props.onWhy };
  const graphRef = useRef(graph);
  graphRef.current = graph;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target !== null && target.closest("input, textarea, select, [contenteditable=true], [role=dialog]") !== null) return;
      if (event.key === "d") { event.preventDefault(); setLevel(nextLevel(level)); }
      else if (event.key === "/") { event.preventDefault(); scroller.current?.parentElement?.querySelector<HTMLElement>(".composer textarea, .composer input")?.focus(); }
      else if (event.key === "w") {
        const { last: shown, lastRecord: record, onWhy } = lastRef.current;
        // The same step the last turn's Why? opens.
        const why = record === undefined ? undefined : whyStep(turnRows(record, graphRef.current), record.view);
        if (shown !== undefined && why !== undefined) { event.preventDefault(); onWhy(shown.version.runId, why); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [level, setLevel]);

  // [ ] Home End: along the selected turn's step rows, selecting each as a click does (the row, its run of its node,
  // its panel).
  const stepAt = useRef<{ readonly runId: string; readonly index: number; readonly step: number | undefined } | undefined>(undefined);
  const stepState = useRef({ shown: plan.shown, runs: conversation.runs, route, onSelectNode: props.onSelectNode });
  stepState.current = { shown: plan.shown, runs: conversation.runs, route, onSelectNode: props.onSelectNode };
  const { stepper } = props;
  useEffect(() => {
    if (stepper === undefined) return;
    stepper.current = (move) => {
      const { shown, runs, route: now, onSelectNode } = stepState.current;
      const turn = shown.find(({ version }) => version.runId === now.runId) ?? shown.at(-1);
      const record = turn === undefined ? undefined : runs.get(turn.version.runId);
      if (turn === undefined || record === undefined) return;
      const rows = turnRows(record, graphRef.current).filter((row) => row.kind === "step");
      const runId = turn.version.runId;
      // The row last moved to while the route still selects what that move did (a loop's node has several rows, and a
      // run of it with no checkpoint of its own has no step to tell it apart), else the row the route selects: the
      // selected node's run at the selected step, else its newest row.
      const last = stepAt.current;
      const kept = last?.runId === runId && rows[last.index]?.nodeId === now.nodeId && last.step === now.step ? last.index : undefined;
      const key = selectedRowKey(rows, now.nodeId, routeOccurrence(record, now));
      const selected = kept ?? rows.findIndex((row) => row.key === key);
      const index = movedStep(rows.length, selected < 0 ? undefined : selected, move);
      if (index === undefined) return;
      const row = rows[index]!;
      const at = occurrenceAt(record, row.nodeId, row.occurrence);
      stepAt.current = { runId, index, step: at.step };
      onSelectNode(runId, row.nodeId, at);
    };
    return () => { stepper.current = undefined; };
  }, [stepper]);

  // Follow new content while the reader is at the story's end (useStoryFollow): only their own scroll stops it, and the
  // pill above the composer then counts the steps that arrived below since (a running turn's).
  const steps = plan.shown.reduce((sum, { version }) => {
    const record = conversation.runs.get(version.runId);
    return record === undefined ? sum : sum + stepCount(turnRows(record, graph));
  }, 0);
  const shownKey = plan.shown.map(({ version }) => version.runId).join("|");
  const { onScroll, follow, newSteps, following, holdAt } = useStoryFollow(scroller, steps, shownKey, plan.shown.length, anyRunning);
  // The turn picked (the route's run) is shown, and marked (TurnView); the newest one by following the end again.
  const picked = route.runId !== undefined && plan.shown.some(({ version }) => version.runId === route.runId) ? route.runId : undefined;
  useShowPicked(scroller, picked, holdAt, picked !== undefined && picked === last?.version.runId, follow);
  // Back to following from the pill: a decision that waits there takes focus then, so `a` and `r` work on what is seen.
  const followFromPill = () => {
    follow();
    const box = scroller.current;
    const active = document.activeElement;
    if (box !== null && (active === null || active === document.body || !active.closest("input, textarea, select, [contenteditable=true]"))) {
      waitingCard(box)?.focus({ preventScroll: true });
    }
  };

  // An agent with no input schema starts its box from the last input it was given in this conversation (never `{}`, never
  // another conversation's).
  const agentLast = useAgentLastInput(entryId, threadId, schema === null && conversation.ready && plan.shown.length === 0);
  const composerLast = lastInput ?? chatTurnMessage(agentLast) ?? agentLast;
  // An Agent with no input schema takes plain text, as its Composer does: a message box, here and on the map.
  const shape = props.messageAgent === true && schema === null ? PLAIN_MESSAGE_SHAPE : composerShape(schema, composerLast);
  // A chat turn goes with the conversation's earlier messages (the branch shown), when the agent takes them.
  const historyField = shape.kind === "message" ? shape.history : undefined;
  // A message continues the branch shown, after its newest chat reply (as Chat sends).
  const sendAfter = () => shownChatLeaf(plan.shown.map(({ version }) => version.runId), (runId) => {
    const view = conversation.runs.get(runId)?.view;
    return { read: view !== undefined, input: shownInput(view) };
  });
  const sendTurn = (input: Json) => {
    // A graph whose whole input is a message list takes the earlier messages in front of this one, in that same list.
    if (shape.kind === "message" && shape.list === true && typeof input === "object" && input !== null && !Array.isArray(input) && Object.hasOwn(input, shape.key)) {
      const earlier = turnHistory(plan.shown.map(({ version }) => ({ view: conversation.runs.get(version.runId)?.view })), shape.key);
      return props.onSend(withListHistory(input as { readonly [key: string]: unknown }, earlier, shape.key) as Json, sendAfter());
    }
    if (historyField === undefined || shape.kind !== "message") return props.onSend(input, sendAfter());
    const history = turnHistory(plan.shown.map(({ version }) => ({ view: conversation.runs.get(version.runId)?.view })), shape.key);
    return props.onSend(withHistory(input, history, historyField) as Json, sendAfter());
  };
  // The map's message box sends what is typed as this composer's message would go (its shape, history and branch); it
  // stays in place while a turn runs, with Send off, as the composer's is.
  const mapSend = useRef<(text: string) => void>(() => undefined);
  mapSend.current = (text) => { if (shape.kind === "message") void sendTurn(messageInput(shape, text) as Json); };
  const mapSendable = canRun && loadProblem === undefined && shape.kind === "message";
  const mapBusy = phase.kind !== "idle";
  const { onMapSend } = props;
  useEffect(() => onMapSend?.(mapSendable ? { send: (text) => mapSend.current(text), busy: mapBusy } : undefined), [onMapSend, mapSendable, mapBusy]);
  // A caller the list refuses sending here (the composer's own decision) is not invited to write: the empty story says what he
  // can read instead, and offers no example chip (each one sends).
  const reader = composerRefusal(connection.info, threadId === undefined && props.stateless !== true) !== null;
  const examples = shape.kind === "message" && !reader ? shape.examples : [];
  const empty = conversation.ready && plan.shown.length === 0 && route.runId === undefined;
  const statusRunId = pageStatusRunId(route.runId, last?.version.runId, live?.runId);
  // The step view takes the turns' place and gives it back where the reader was (the scroll is kept while it is out of sight).
  const replacing = props.replaced !== undefined;
  useReadTurn(scroller, shownKey, props.onReadTurn, !replacing);
  // Below 1280, keep Send in place and put secondary Run settings in the existing ⋯ (calm rule 14).
  // Before a turn's menu can render, or while a step replaces the story, the footer remains its way in. An Agent's Graph
  // keeps them in its composer's Options, before and after a turn.
  const { onRunSettings, onRunMany } = props;
  const foldRunSettings = props.messageAgent !== true && !wide && !replacing && canRun && loadProblem === undefined && phase.kind === "idle"
    && lastRecord !== undefined && onRunSettings !== undefined;
  const turnActions: readonly TurnAction[] | undefined = foldRunSettings
    ? [...(onRunMany === undefined ? [] : [{ id: "run-many", label: "Run several inputs…", group: "agent" as const, select: () => onRunMany() }]),
      { id: "run-settings", label: "Run settings", group: "agent", select: () => onRunSettings() }, ...(props.turnActions ?? [])]
    : props.turnActions;
  const outOfSight = replacing || props.shown === false;
  const keptScroll = useRef(0);
  useLayoutEffect(() => {
    const box = scroller.current;
    if (box === null || outOfSight) return;
    box.scrollTop = keptScroll.current;
  }, [outOfSight]);
  return (
    <section className="story" data-testid="story" data-level={level} aria-label="Chat">
      {replacing && <div className="story-replaced" data-testid="story-replaced">{props.replaced}</div>}
      <div className="story-scroll" ref={scroller} hidden={replacing}
        onScroll={(event) => { if (!outOfSight) keptScroll.current = event.currentTarget.scrollTop; onScroll(); }}
        onClick={(event) => revealOpened(event.currentTarget, event.target, holdAt)}>
        {level !== "answers" && (
          // Words only (calm rule 14): `d` and every turn's ⋯ change the level, so the note adds no control of its own.
          <p className="story-level" data-testid="story-level">
            Showing {LEVEL_WORD[level].toLowerCase() === "raw" ? "raw events" : "every step"} · <kbd>d</kbd> or a turn's ⋯ changes it
          </p>
        )}
        {totalsLine !== undefined && (
          <p className="story-totals" data-testid="conversation-totals" title={totalsLine.costHint}>{totalsLine.parts.join(" · ")}</p>
        )}
        {empty && (
          <div className="story-empty" data-testid="story-empty">
            <p className="story-empty-title">{agent}</p>
            {purpose !== undefined && <p className="story-purpose">{purpose}</p>}
            {canRun && examples.length > 0 && shape.kind === "message" && (
              <div className="story-examples" data-density="content">
                {examples.map((example) => (
                  <button key={example} type="button" className="chip" data-testid="example-chip" onClick={() => void props.onSend({ [shape.key]: example })}>{example}</button>
                ))}
              </div>
            )}
            {/* Before the first answer there is no ⋯ yet: the agent's settings and tests are one quiet link each, when they exist. */}
            {canRun && (props.turnActions ?? []).some((item) => item.id === "settings" || item.id === "tests" || item.id === "evaluators") && (
              <p className="story-empty-actions">
                {(props.turnActions ?? []).filter((item) => item.id === "settings" || item.id === "tests" || item.id === "evaluators").map((item) => (
                  <button key={item.id} type="button" className="text-button" data-testid={`story-action-${item.id}`} onClick={() => item.select("")}>
                    {item.label}
                  </button>
                ))}
              </p>
            )}
            {canRun && !reader && purpose === undefined && examples.length === 0 && (
              <p className="quiet">{readyLine(agent, shape.kind === "message")}</p>
            )}
            {canRun && reader && <p className="quiet" data-testid="story-reader">{readerLine(agent)}</p>}
            {!canRun && loadProblem === undefined && props.agentReading !== true && <p className="quiet" data-testid="not-runnable">{props.cannotRunReason ?? "This agent can't run here yet, so there is nothing to send it."}</p>}
          </div>
        )}
        {plan.shown.map(({ turn, version }, index) => {
          const record = conversation.runs.get(version.runId);
          const repeatOf = repeats.get(turn.number);
          if (record === undefined) return null;
          const parentVersion = version.parentNumber === undefined ? undefined : turn.versions[version.parentNumber - 1];
          const parentTotals = parentVersion === undefined ? undefined : conversation.runs.get(parentVersion.runId)?.totals;
          const atRest = index === plan.shown.length - 1 && !anyRunning;
          const parentInput = (parentVersion ?? turn.versions[0])?.runId === version.runId ? undefined
            : shownInput(conversation.runs.get((parentVersion ?? turn.versions[0])!.runId)?.view);
          return (
            <TurnView key={`${turn.number}:${version.runId}`} entryId={entryId} parentInput={parentInput} turn={turn} version={version} record={record} agent={agent} graph={graph}
              parent={parentVersion === undefined || parentTotals === undefined ? undefined : { number: parentVersion.number, totals: parentTotals }}
              selected={version.runId === (route.runId ?? last?.version.runId)} saysPageStatus={version.runId === statusRunId}
              atRest={atRest} last={index === plan.shown.length - 1} branchBelow={index === plan.shown.length - 1 && plan.branch !== undefined}
              level={level} setLevel={setLevel} onContinue={continueTurn} continueBusy={(props.busy && version.runId === route.runId) || props.continuingRuns?.has(version.runId) === true || props.isContinuing?.(version.runId) === true} canOpenRecord={props.canOpenRecord === true}
              canRetry={canRetry && !anyRunning} selectedNodeId={route.nodeId} selectedOccurrence={routeOccurrence(record, route)}
              link={connection.pageLink(routeHash({ ...route, runId: version.runId, step: undefined, nodeId: undefined, tab: undefined, subagent: undefined }))}
              actions={turnActions} onSubagents={props.onSubagents}
              onSelectNode={(runId, nodeId, occurrence) => props.onSelectNode(runId, nodeId, occurrence === undefined ? { step: undefined } : occurrenceAt(record, nodeId, occurrence))}
              onWhy={props.onWhy} onPickVersion={props.onShowRun} onRetried={props.onShowRun} onDecided={props.onRunChanged}
              primary={primary} activeDecision={decision} onChooseDecision={setChosenDecision} onRetryPlan={onRetryPlan}
              interruptedCause={record.status === "interrupted" ? causeOf(record) : undefined} following={following} blockedFile={blockedFile}
              caller={connection.info?.caller} {...(repeatOf === undefined ? {} : { repeatOf })} />
          );
        })}
        <Suspense fallback={null}><ReviewSummary runId={reviewRunId} /></Suspense>
        {plan.branch !== undefined && (
          <aside className="branch-note" data-testid="branch-note">
            <p>Turn {plan.branch.turnNumber} is on another branch. It was asked after Branch {plan.branch.continued.number} of the turn above, not after this branch.</p>
            <button type="button" className="button" data-variant={primary.kind === "branch" ? "primary" : "secondary"} data-testid="open-branch"
              onClick={() => props.onShowRun(plan.branch!.continued.runId)}>
              Open that branch (Branch {plan.branch.continued.number})
            </button>
          </aside>
        )}
        {/* The story's last line, always held open (one line high): a reload is said here, after the newest turn, and
            coming or going it moves nothing, for a reader at the end or one scrolled up (§6.4 "Reloading"). */}
        <div className="story-end" data-testid="story-end" role="status" aria-live="polite"><ReloadLine /></div>
      </div>
      {!replacing && <NewStepsPill count={newSteps} onFollow={followFromPill} />}
      {/* The composer is absent when the agent cannot run here (calm rule 5), and its place says why: never a silent gap. */}
      {!canRun && props.agentReading !== true && (loadProblem !== undefined || plan.shown.length > 0) && (
        <CannotRunBar load={loadProblem} reason={props.cannotRunReason} hadTurns={plan.shown.length > 0}
          canRetry={props.canRetry && lastRecord?.status === "failed"} />
      )}
      {threadId !== undefined && <StopAllTurns threadId={threadId} executing={executing} onStopped={props.onRunChanged} />}
      {canRun && (
        <Composer entryId={entryId} agent={agent} schema={schema} lastInput={composerLast} example={props.inputExample} where={props.inputWhere} phase={phase} busy={props.busy || bridgedBusy} problem={props.problem}
          secondary={primary.kind !== "composer"} stateless={props.stateless === true} runNote={props.runNote}
          onRunSettings={foldRunSettings ? undefined : onRunSettings} onRunMany={foldRunSettings ? undefined : onRunMany} extra={props.composerExtra} earlierMessages={props.earlierMessages} messageAgent={props.messageAgent} startsFresh={props.startsFresh} inspecting={replacing || props.timing === true}
          startsConversation={threadId === undefined && props.stateless !== true}
          onSend={sendTurn} onCancel={() => { if (last !== undefined) props.onCancel(last.version.runId); }}
          onStopAndUndo={props.onStopAndUndo === undefined || last === undefined ? undefined : () => props.onStopAndUndo?.(last.version.runId)}
          onEditStateAndFork={props.onEditStateAndFork === undefined || last === undefined ? undefined : () => props.onEditStateAndFork?.(last.version.runId)}
          onContinue={() => {
            if (last === undefined) return;
            if (bridged !== undefined) props.onContinueBreakpoint?.(last.version.runId, bridged.id); else props.onContinue(last.version.runId);
          }} />
      )}
    </section>
  );
}

/** The plan under a gone run's address: no turn of another run, so no decision of one either. */
const GONE_PLAN: StoryPlan = { shown: [], branch: undefined };

/** The story's turns and branches, only where something branched (else the server's count of turns stands). */
function branchedCounts(turns: readonly Turn[]): { readonly turns: number; readonly branches: number } | undefined {
  const branches = turns.reduce((sum, turn) => sum + (turn.versions.length > 1 ? turn.versions.length : 0), 0);
  return branches === 0 ? undefined : { turns: turns.length, branches };
}
