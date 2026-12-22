// An agent's workspace (STUDIO-10X §6.3): the conversation on the left (the story and its composer, story/), the map
// on the right, always full and readable. Selecting a step or node opens the node panel beside the map; nothing ever
// covers the story, the header or the composer. Below 1280 px the story takes the width and the map opens full-screen
// from its Map button, with a way back. Everything selected (run, step, node, tab) is in the URL, so a link reopens it
// and back and forward move between selections. A conversation opened without a run follows its newest one.
//
// Lane U2 rewires this file (S1): the run bar and the input and decision panels gave way to the story, its run lines,
// its inline cards and its composer. The threads rail stays, closed by default, until the conversation switcher (S2)
// replaces it. The step strip is gone (STUDIO-10X §12.3): the story's step rows are the steps, and [ ] Home End move
// along the selected turn's rows as a click on a row does. The map's overlay and its cards' times are lane U3's and the
// integrator's (useMapOverlay, useShownTotals); an entry the server cannot run has no rail and no composer, and the
// composer's place says why (run/runnable.ts).
//
// The map's head says only where the map is (and, while one runs, how far the tests this page started are): the run
// settings, the agent's settings, its tests, the run record and the conversations list are on every answer's ⋯ instead
// (app/workspace-actions.tsx; ruling 2026-10-21 on P14: cut controls, never raise the budget). Selecting a step (a row,
// a node, Why?) opens the step view in the left column, in the turns' place, with the composer under it
// (inspector/StepView.tsx); below 1280 px the Story / Map toggle sits in the header (app/ViewToggle.tsx, `m`). Every
// turn is sent with the setting chosen and the run settings set; the composer says what differs. The map pane's head is
// app/MapHead.tsx; a turn's ⋯ moves (its run record, Timing, Run this turn again) are app/turn-moves.ts.
//
// While the entry's file does not load, omega dev names the entry by its id and cannot read its graph: the page keeps
// calling the entry, and the steps of its turns, by what it last read while the file loaded (story/agent-name.ts
// keptEntryLabel, keptEntryGraph), so history never seems to change. Nothing that cannot work then is offered: omega dev
// refuses a try, a rerun, a fork, a Continue, a settings save and an approval's or a wait's decision while the code does
// not load, so a past step offers no Try this call (here or in Timing), no Replay from here, no Edit output and fork
// (a fork editor a link opens gives way to the step) and no Change settings… (Edit code… stays: it is how the file gets
// fixed), a turn's ⋯ no Run this turn again, an earlier stopped turn no Continue, a waiting approval or wait no Approve,
// Reject or Send answer (its card says they come back as soon as the file loads; a tool call's card is unchanged, its
// decision goes to the attempt that waits for it), and Mod+Enter continues nothing. The Tests sheet says running them
// needs that file to load. Until this screen's own read of the entry lands it goes by the page's last one
// (story/agent-name.ts lastEntryRead: the entry screen's, a moment ago), so none of these appears only to go, or comes
// late and moves what is under it, for an entry that loads as for one that does not. The map's place says calmly what
// brings the map back, naming the file the cause card names.

import { exampleInput } from "../input/example-input.js";
import { isLangGraphEntry, LangGraphEntryScope } from "../interrupts/langgraph-entry.js";
import { bridgedPause } from "../interrupts/paused-nodes.js";
import { problemText } from "../interrupts/decision-words.js";
import { noteEntryGraph, StepNamesProvider } from "../fork/StepNames.js";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type ReactElement, type ReactNode, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import {
  resolveInterrupt, StudioClientError, type StudioClient, type StudioGraphDocument, type StudioGraphNode, type StudioProjectState
} from "@omega/studio-protocol/client";
import { BreakpointsScope, useEntryBreakpoints } from "../breakpoints/Breakpoints.js";
import { BreakpointsProvider } from "../breakpoints/breakpoints-context.js";
import { useEntryModel } from "../add-model/useEntryModel.js";
import { useModelGateContext } from "../add-model/useModelGate.js";
import { useConnection, useLive } from "../connection/ConnectionProvider.js";
import { maxBodyBytes } from "../connection/request-limit.js";
import { useProject } from "../changes/ProjectProvider.js";
import { DatasetsLink } from "../datasets/DatasetsLink.js";
import { useNodeEditors } from "../editor/node-editors.js";
import { refusedOnAttempt, useCallerRefusal } from "../connection/caller-may.js";
import { PREVIEW_WORDS, usePlanPreview, withPlanPreview } from "../fork/plan-preview.js";
import { useForkChanges } from "../fork/StateChanged.js";
import { useDevState } from "../drift/DevEvents.js";
import { entryLoadProblem, fileName, loadProblemFile, type EntryLoadError } from "../failure/load-problem.js";
import { GraphBreadcrumbs } from "../graph/GraphBreadcrumbs.js";
import { MapGraphNote } from "../graph/MapGraphNote.js";
import { subgraphView } from "../graph/subgraph-view.js";
import { childStep, readSubgraph } from "../graph/subgraph-status.js";
import { useLiveSubgraphs } from "../graph/useLiveSubgraphs.js";
import { SubgraphStatusControls } from "../graph/SubgraphStatusControls.js";
import type { CanvasOverlay, CardFacts } from "../graph/flow.js";
import { useMapOverlay } from "../graph/map-overlay.js";
import { nowAt, NowAtStrip } from "./now-at.js";
import { hasRepeats, useMapMode } from "../graph/MapModeToggle.js";
import { readingOrder } from "../graph/model.js";
import { Outline } from "../graph/Outline.js";
import { requestOpenCall } from "../inspector/open-call.js";
import { restoreStepFocus, StepView } from "../inspector/StepView.js";
import { stepWhere } from "../inspector/step-words.js";
import { nodeStepPlace } from "../graph/map-moment.js";
import { runTitle } from "../input/composer-shape.js";
import { startedStep } from "../node-panel/node-record.js";
import { NodeActionsScope } from "../presets/NodeActions.js";
import { assistantModel } from "../presets/assistant-words.js";
import { useModelChoice } from "../presets/useModelChoice.js";
import { usePresets } from "../presets/usePresets.js";
import { isGraphRoute, parseRoute, routeHash, type GraphRoute, type PanelTab } from "../router/routes.js";
import { relativeTime } from "../home/home-model.js";
import { panelFor, withNode, withNodeAt, withoutPanel, stepNodeId } from "../router/selection.js";
import { agentNodeIds, withToolCalls } from "../graph/map-tool-calls.js";
import { useStepCalls } from "../story/useStepCalls.js";
import type { Navigate } from "../router/useRoute.js";
import { notRunnableReason } from "../run/runnable.js";
import { stepCheckpoints } from "../run/run-model.js";
import { cancelWithUndo, runUndoable, takesStopAndUndo, undoTurn } from "../run/stop-undo.js";
import { ContinueFromHere } from "../run/ContinueFromHere.js";
import { awaitsBridgeAnswer, isRunContinuable, isRunStoppable } from "../run/status.js";
import { useShownRun } from "../run/shown-run.js";
import { ACTION_SETTLE_MS, useRun } from "../run/useRun.js";
import {
  canSeedFromThreadState, DEFAULT_RUN_OPTIONS, reasoningEffortBody, runOptionsNote, runPolicyOf, runProjectOf, seedsFromThreadState, sendsReasoningEffort, withProject, type RunOptions
} from "../run-options/run-options.js";
import { noCheckpointsSaved } from "../run-options/NoCheckpointsNote.js";
import { compareCheckpointsMenuItem, compareRunCheckpointsMenuItem, editStateTurnAction, threadHistoryMenuItem, threadIdle } from "../run-options/menu-items.js";
import { onHistoryAsk, takeHistoryAsk } from "./history-ask.js";
import { memoryMenuItem } from "../memory/memory-menu.js";
import { SubagentsRunningReader } from "../subagents/subagent-chip-loader.js";
import { subagentsMenuItem, subagentsMenuLabel } from "../subagents/subagents-menu.js";
import { eventsMenuItem } from "../events/events-menu.js";
import { runsMenuItem } from "../runs/registrations.js";
import { addToQueueMenuItem, reviewMenuItem } from "../annotation-queues/registrations.js";
import type { Json } from "../state/json-patch.js";
import { agentName, keptEntryGraph, keptEntryLabel, lastEntryRead } from "../story/agent-name.js";
import { StoryColumn, type MapSend, type StepAt, type StepMove } from "../story/StoryColumn.js";
import type { ResolvedTheme } from "../theme/theme.js";
import { Icon } from "../icons/icons.js";
import { requestRailOpen, ThreadsRail } from "../threads/ThreadsRail.js";
import { ProjectChoice } from "../projects/ProjectChoice.js";
import { LazyRunProjectLink } from "../projects/ProjectScreens.js";
import { useKeptProject } from "../projects/project-choice-store.js";
import { AssistantChoice } from "../presets/AssistantChoice.js";
import { createNamedThread, entryRunBody, startsFreshRun } from "../threads/run-target.js";
import { isMadeUpName } from "../home/conversation-title.js";
import { useHeaderSlot } from "./header-slot.js";
import { useLoad, useMediaQuery } from "./hooks.js";
import { STUDIO_PANELS, type PanelSelection } from "./registry.js";
import { drawerOwnsEscape, RunDrawerHost, useRunDrawer, type RunDrawerControl } from "./run-drawer.js";
import { SUBAGENTS_DRAWER, useSubagentDeepLink } from "./subagent-link.js";
import { MapHead } from "./MapHead.js";
import { ownsModalFocus } from "./modal-stack.js";
import { mapFocusTarget, useNarrowDrawers } from "./narrow-drawers.js";
import { tabStops } from "./useModalFocus.js";
import { ShortcutsSheet } from "./ShortcutsSheet.js";
import { useEntryKeys } from "./useEntryKeys.js";
import { useTurnMoves } from "./turn-moves.js";
import { useShownTotals } from "./useShownTotals.js";
import { forkOfGone, RunGoneNote } from "./RunGoneNote.js";
import { RunGoneNote as AskedRunGoneNote, runOwnerRoute } from "./asked-run.js";
import { SEGMENTED_QUERY, ViewToggle } from "./ViewToggle.js";
import { useWorkspaceActions } from "./workspace-actions.js";
import { lazyChunk } from "./lazy-chunk.js";
import type { CanvasProps } from "../graph/Canvas.js";

// The map's code (React Flow and the layout) is a chunk of its own, fetched once the page has started (lazy-chunk.ts).
// If that chunk does not load (the page outlived a rebuilt omega dev, or the network dropped), the pane says so.
export const Canvas = lazyChunk<CanvasProps>(
  () => import("../graph/Canvas.js").then((module) => module.Canvas),
  () => <div className="canvas map-problem"><p role="status" className="quiet">The map could not load. Reload the page to try again.</p></div>
);
// The timing drawer loads the first time it opens, so its code stays out of the first page.
export const TimingView = lazy(async () => ({ default: (await import("../calls/TimingView.js")).TimingView }));

export interface EntryViewProps {
  readonly route: GraphRoute;
  /** The entry shown: the route's own, or the entry of the route's thread. */
  readonly entryId: string;
  readonly navigate: Navigate;
  readonly theme: ResolvedTheme;
  /** A thread was renamed or deleted (the header names it). */
  readonly onThreadChange: () => void;
  /** The entry's label, once read (the header names the entry by it, never by its id). */
  readonly onEntry?: (entryId: string, label: string) => void;
  /** Where the run shown sits ("Turn 2 of 2 (latest)"), for a header outside this view (Chat's Graph bar); undefined with no run. */
  readonly onWhere?: (where: string | undefined) => void;
  /** The conversations rail opens on a wide window, as Chat's does (an agent's Graph, the same thread as its Chat). */
  readonly railOpenWhenWide?: boolean;
  /** Below 1280 px, whether the map shows in place of the story, held outside this view (an agent's Graph comes back after Chat on Story or Map, as it was left). */
  readonly map?: readonly [boolean, Dispatch<SetStateAction<boolean>>];
  /** A view's own top bar (an agent's Graph: Chat | Graph), beside the conversations rail as Chat's bar is, so the rail never moves. */
  readonly bar?: ReactNode;
  /** Opens the global Help & shortcuts sheet when `?` is pressed inside this workspace. */
  readonly onHelp?: () => void;
}

/** Two columns from this width; narrower, the story takes the width and the map opens over it. */
export const TWO_COLUMNS_QUERY = "(min-width: 1280px)";

/** The server's `Entry "<id>" failed to load:` before its reason: the page's heading names the agent, never by its id. */
const ENTRY_PREFIX = /^Entry "[^"]*"(?: failed to load)?(?::\s*|\s+)/;

/**
 * The map's place when its graph cannot be read, in the frame the map's other states have (graph/map.css: padded, the
 * sentence at a reading width). While the entry's file does not load (`module`, and its load `error`), it says calmly what
 * brings the map back, in the words and the quiet line of the cause card's own "Send comes back as soon as it loads"
 * (failure/failure.css, reused on purpose: the card in the composer's place already says why), and it names the file
 * that card names. Else the reason, without the server's prefix.
 */
export function MapReadProblem({ message, module, error }: {
  readonly message: string;
  readonly module: string | undefined;
  readonly error?: EntryLoadError | undefined;
}): ReactElement {
  if (module !== undefined) {
    return (
      <div className="canvas map-problem" data-testid="map-read-problem" data-cause="code">
        <p className="code-not-loading-note quiet">The map comes back as soon as {causeFile(module, error)} loads.</p>
      </div>
    );
  }
  const reason = message.replace(ENTRY_PREFIX, "").trim();
  return (
    <div className="canvas map-problem" data-testid="map-read-problem">
      <p className="problem" role="alert">The map could not be read: {reason === "" ? message : reason}</p>
    </div>
  );
}

/**
 * The entry's graph as the server declares it at xray 1 (what a run's pause points are checked against), read once per
 * client, entry, connection epoch and code generation; undefined when it cannot be read. A read that failed or no longer
 * matches the map is read again next time.
 */
const childDeclarations = new WeakMap<object, Map<string, { readonly stamp: string; readonly read: Promise<StudioGraphDocument | undefined> }>>();
function childDeclaration(api: StudioClient, entryId: string, stamp: string, read?: Promise<StudioGraphDocument>): Promise<StudioGraphDocument | undefined> {
  let byEntry = childDeclarations.get(api);
  if (byEntry === undefined) { byEntry = new Map(); childDeclarations.set(api, byEntry); }
  const kept = byEntry.get(entryId);
  if (read === undefined && kept !== undefined && kept.stamp === stamp) return kept.read;
  const next = { stamp, read: (read ?? api.entryGraph(entryId, 1)).catch(() => undefined) };
  byEntry.set(entryId, next);
  void next.read.then((doc) => { if (doc === undefined) forgetChildDeclaration(api, entryId, next.read); });
  return next.read;
}
function forgetChildDeclaration(api: StudioClient, entryId: string, read: Promise<StudioGraphDocument | undefined>): void {
  const byEntry = childDeclarations.get(api);
  if (byEntry?.get(entryId)?.read === read) byEntry.delete(entryId);
}

/**
 * The file the cause card names (failure/load-problem.ts, its headline's own): the file a syntax error is in, which can be
 * one the entry imports, else the entry's module.
 */
function causeFile(module: string, error: EntryLoadError | undefined): string {
  return error === undefined ? fileName(module) : loadProblemFile(error, module);
}

/**
 * The agent's newest run, for the map's head while no run is shown ("Last run 2 min ago", and a link that opens it in
 * its conversation): from the runs and conversations the project store already holds. Undefined while it has none.
 */
export function entryLastRun(project: Pick<StudioProjectState, "runs" | "threads">, entryId: string, now: number = Date.now()): { readonly words: string; readonly href: string } | undefined {
  let last: { runId: string; threadId: string | null; at: string } | undefined;
  const consider = (runId: string, threadId: string | null, at: string) => { if (last === undefined || Date.parse(at) > Date.parse(last.at)) last = { runId, threadId, at }; };
  for (const item of Object.values(project.runs)) if (item.entryId === entryId) consider(item.id, item.threadId, item.updatedAt);
  for (const item of Object.values(project.threads)) {
    if (item.entryId === entryId && item.lastRunId !== null && !Object.hasOwn(project.runs, item.lastRunId)) consider(item.lastRunId, item.id, item.updatedAt);
  }
  if (last === undefined) return undefined;
  const href = last.threadId === null ? routeHash({ kind: "entry", entryId, runId: last.runId, xray: 0 }) : routeHash({ kind: "thread", threadId: last.threadId, runId: last.runId, xray: 0 });
  return { words: `Last run ${relativeTime(last.at, now)}`, href };
}

/** Whether the map's head may name the agent's last run: only on the agent's own page, with no run in the address. */
export function showsLastRun(route: GraphRoute): boolean {
  return route.kind === "entry" && route.runId === undefined;
}

/** The breakpoint lists of the run's pending breakpoint interrupt (the first one), stable while they do not change. */
function usePendingBreakpoint(runId: string | undefined): { before: readonly string[]; after: readonly string[]; listed: boolean } | undefined {
  const { pending } = useProject() as Partial<ReturnType<typeof useProject>>;
  const found = runId === undefined ? undefined
    : pending?.find((item) => item.runId === runId && item.kind === "breakpoint" && item.status === "pending" && item.breakpoint !== null);
  const key = found?.breakpoint == null ? "" : JSON.stringify([found.breakpoint.before, found.breakpoint.after, found.breakpoint.listed === true]);
  return useMemo(() => key === "" ? undefined : ((lists) => ({ before: lists[0] as string[], after: lists[1] as string[], listed: lists[2] === true }))(JSON.parse(key) as unknown[]), [key]);
}

/** A comparison link names both runs, independent of the page's selected run. */
export function useCompareDeepLink(route: GraphRoute, { open, openDrawer, close, repoint }: RunDrawerControl): void {
  const place = route.kind === "entry" ? route.entryId : route.threadId;
  const linked = route.compare !== undefined;
  const fromLink = useRef(false);
  const id = compareRunCheckpointsMenuItem.id;
  // Either Compare drawer already open (Compare saved points writes the same link) is kept, never swapped for the other.
  const isCompare = open?.id === id || open?.id === compareCheckpointsMenuItem.id;
  useEffect(() => {
    if (!isCompare) { fromLink.current = false; return; }
    const follow = (event: Event) => {
      // Picker writes notify the router with a plain Event, not a history traversal.
      if (event.type === "popstate" && !(event instanceof PopStateEvent)) return;
      const next = parseRoute(window.location.hash);
      const hasPair = isGraphRoute(next) && next.compare !== undefined;
      if (fromLink.current && !hasPair) close();
      fromLink.current = hasPair;
    };
    window.addEventListener("hashchange", follow);
    window.addEventListener("popstate", follow);
    return () => { window.removeEventListener("hashchange", follow); window.removeEventListener("popstate", follow); };
  }, [isCompare, close]);
  useEffect(() => {
    if (!linked) return;
    // Override the run-change close without capturing a new opener on picker writes.
    if (open !== undefined && isCompare) repoint?.(open);
    // Two points picked in History open Compare saved points (journey); a cold link opens the cross-run drawer.
    else { fromLink.current = true; openDrawer(open?.id === threadHistoryMenuItem.id ? compareCheckpointsMenuItem.id : id); }
  }, [linked, route.kind, place, route.runId, route.view, openDrawer, repoint]);
}

export function EntryView({ route, entryId, navigate, theme, onThreadChange, onEntry, onWhere, railOpenWhenWide, map, bar, onHelp }: EntryViewProps): ReactElement {
  const { xray } = route;
  const threadId = route.kind === "thread" ? route.threadId : undefined;
  const { connection, gate, epoch } = useConnection();
  const live = useLive();
  // The project's pending rows (a bridged breakpoint's too) and the decision kept for the record, as the decision panel keeps it.
  const { project, pending: projectPending, record: recordDecision } = useProject() as Pick<ReturnType<typeof useProject>, "project">
    & Partial<Pick<ReturnType<typeof useProject>, "pending" | "record">>;
  // Declared code is read again whenever a new worker loaded it (a file was saved).
  const { generation } = useDevState();
  const entry = useLoad(`entry:${entryId}:${generation}`, (api) => api.entry(entryId));
  // Until this screen's own read of the entry lands, it goes by the page's last one (the entry screen's, a moment ago:
  // story/agent-name.ts), so what it offers is right from the first frame: never shown only to go, nor late.
  const read = entry.state === "ready" ? entry.value : entry.state === "loading" ? lastEntryRead(connection, epoch, entryId) : undefined;
  // An entry the server cannot run is shown, never offered a Run (run/runnable.ts): the composer's place says why.
  const cannotRun = notRunnableReason(read);
  // Add to review queue… is off with the reason for a caller whose list refuses adding to queues, as in the Runs row menu.
  const refusedQueueAdd = useCallerRefusal("queues:add");
  // Timing offers Try this call only to a caller whose list allows trying calls; the step view shows it refused, with the reason.
  const refusedTry = useCallerRefusal("calls:try");
  // A bridged breakpoint's Continue is off for a caller whose list refuses running, at the bar and on its key alike.
  const refusedRun = useCallerRefusal("run");
  // The entry's code does not load (omega dev lists its load error): the composer's place and the code editor say why.
  const loadProblem = entryLoadProblem(read);
  // Either way no turn runs here, so nothing that starts one (a try, a rerun, a fork, a Continue) is offered; nor while
  // nothing says whether it runs (never read, or its read failed).
  const runsHere = read !== undefined && cannotRun === undefined && loadProblem === undefined;
  // A past step's call can be tried only while the code loads (omega dev refuses a try otherwise).
  const canTry = read !== undefined && read.loadError === null;
  // The header, the turns and the model check call it by this: never its id once a good read named it.
  const label = keptEntryLabel(connection, epoch, entryId, read);
  useEffect(() => { if (label !== undefined) onEntry?.(entryId, label); }, [entryId, label, onEntry]);
  const graph = useLoad(`graph:${entryId}:${xray}:${generation}`, async (api) => {
    const stamp = `${epoch}:${generation}`;
    const viewRead = api.entryGraph(entryId, xray);
    // A child view's graph at xray 1 is the declaration a later root map's pause points use.
    if (xray === 1) void childDeclaration(api, entryId, stamp, viewRead);
    if (xray !== 0) return viewRead;
    // The root canvas stays collapsed, but a run's pause points cover direct children too: read alongside the map.
    const declarationRead = childDeclaration(api, entryId, stamp);
    const view = await viewRead;
    if (view.xray.available === 0) return view;
    const breakpointDeclaration = await declarationRead;
    if (breakpointDeclaration !== undefined && breakpointDeclaration.fingerprint === view.fingerprint) return { ...view, breakpointDeclaration };
    forgetChildDeclaration(api, entryId, declarationRead);
    return { ...view, childBreakpointsUnavailable: true };
  });
  const schemas = useLoad(`schemas:${entryId}:${generation}`, (api) => api.entrySchemas(entryId));
  const wide = useMediaQuery(TWO_COLUMNS_QUERY);
  const segmented = useMediaQuery(SEGMENTED_QUERY);
  const slot = useHeaderSlot();
  const ownMap = useState(false);
  const [mapOpen, setMapOpen] = map ?? ownMap;
  const go = useCallback((next: GraphRoute) => navigate(next), [navigate]);
  // A turn sent from an agent entry's Graph (chat/ChatScreen.tsx) stays in Graph (`view`), where its steps show.
  const { view, focusId } = route;
  const showRun = useCallback((id: string, thread: string | undefined, at?: { readonly nodeId: string; readonly tab: PanelTab }) => {
    const kept = { ...(view === undefined ? {} : { view }), focusId, ...at };
    navigate(thread === undefined ? { kind: "entry", entryId, runId: id, xray, ...kept } : { kind: "thread", threadId: thread, runId: id, xray, ...kept });
  }, [navigate, entryId, xray, view, focusId]);
  const run = useRun(entryId, route.runId, showRun);
  const runId = run.gone === undefined ? route.runId : undefined;
  // What belongs to the run (its totals, its trace tree) is read once the run itself was: a link to a run that is gone
  // would only answer 404 to those reads too, before its own read says it is gone.
  const readRunId = run.model !== undefined && run.model.runId === route.runId ? runId : undefined; const inspectedRunRef = useRef<string | undefined>(undefined); useEffect(() => { if (readRunId !== undefined && run.model !== undefined && inspectedRunRef.current !== `${readRunId}:${route.step ?? ""}`) { inspectedRunRef.current = `${readRunId}:${route.step ?? ""}`; trackEntryRunInspected(readRunId, route.step, run.model.status); } }, [readRunId, route.step, run.model]); const prevMapOpenRef = useRef<boolean | undefined>(undefined); useEffect(() => { trackEntryMapToggle(prevMapOpenRef.current, mapOpen); prevMapOpenRef.current = mapOpen; }, [mapOpen]);
  const presets = usePresets(entryId);
  const modelChoice = useModelChoice(entryId);
  // Run settings offer a reasoning effort only where the run's model sends one (an `openai:` model): the chosen one, else the agents'.
  const reasoning = sendsReasoningEffort(modelChoice.chosen,
    presets.catalog?.options.agents.filter((option) => !option.inline).map((option) => option.model) ?? [],
    presets.catalog?.options.agents.filter((option) => option.inline).map((option) => option.model) ?? []);
  const [stateless, setStateless] = useState(false);
  const [fitRequest, setFitRequest] = useState(0);
  const [help, setHelp] = useState(false);
  // ⋯ > Run settings apply to every turn sent from here; the run record opens over the map (app/run-drawer.tsx).
  // The project beside Run is kept per entry in this browser and seeds the options; Run settings changes the same choice.
  const [keptProject, keepChoice] = useKeptProject(entryId);
  const [otherOptions, setOtherOptions] = useState<RunOptions>(DEFAULT_RUN_OPTIONS);
  const runOptions = useMemo(() => withProject(otherOptions, keptProject), [otherOptions, keptProject]);
  const setRunOptions = useCallback((next: RunOptions) => { keepChoice(runProjectOf(next) ?? ""); setOtherOptions(next); }, [keepChoice]);
  const drawers = useRunDrawer(runId);
  // A `subagent=<session>` link opens the run's Subagents drawer at that session (app/subagent-link.ts).
  useSubagentDeepLink({ route, runId, drawers, navigate });
  useCompareDeepLink(route, drawers);
  // Below 1280 px the run record and Timing open as a sheet beside the story (from 1024) or in the map's place (§6.3).
  const narrowDrawers = useNarrowDrawers({ wide, segmented, mapOpen, setMapOpen, open: drawers.open !== undefined, close: drawers.close });
  const [where, setWhere] = useState<string | undefined>();
  // The latest turn's run while an older turn is shown: the map head's Jump to latest selects it.
  const [latestRunId, setLatestRunId] = useState<string | undefined>();
  const placeWhere = useCallback((at: string | undefined, latest?: string) => { setWhere(at); setLatestRunId(latest); }, []);
  // The map's own message box (MapHead), while the story and its composer are out of sight: it sends through the composer's path.
  const [mapSend, setMapSend] = useState<MapSend | undefined>();
  const onMapSend = useCallback((next: MapSend | undefined) => setMapSend(next), []);
  const [unchangedRun, setUnchangedRun] = useState<string>();
  const [barRunId, setBarRunId] = useState<string>();
  useEffect(() => { onWhere?.(where); }, [onWhere, where]);
  // On the agent's own page with no run shown, the map's head names its last run and opens it (not inside a conversation,
  // a new one with no turn yet included); "Not run yet" only while it has none.
  const lastRun = where === undefined && showsLastRun(route) ? entryLastRun(project, entryId) : undefined;
  const doc = graph.state === "ready" ? graph.value : undefined;
  const graphPending = doc !== undefined && doc.xray.requested !== xray;
  const focused = useMemo(() => doc === undefined || graphPending ? undefined : subgraphView(doc, route.focusId), [doc, graphPending, route.focusId]);
  // What the turns, a step and Timing name steps by: the graph read, else the last one read (the file does not load now).
  // The map, its outline and the editors keep `doc`: nothing is drawn or edited from a graph omega dev no longer has.
  const named = keptEntryGraph(connection, epoch, entryId, doc);
  // The crumb outside this view names steps by this graph too (app/RunName.tsx): it hears when one is read.
  useEffect(() => { if (named !== undefined) noteEntryGraph(); }, [named]);
  const model = useShownRun(run.model);
  const steps = useMemo(() => (model === undefined ? [] : stepCheckpoints(model)), [model]);
  const selectedStep = route.step === undefined || route.step > steps.length ? undefined : route.step - 1;
  // The map at the moment selected (lane U3, graph/map-overlay.ts): statuses by the shown-run rule, outputs on nodes.
  // A card's own time and a person's wait come from the server's run totals (lane L3), read at each checkpoint.
  const totals = useShownTotals(readRunId, `${model?.status ?? ""}:${steps.length}`);
  // A failed turn's map card names the model the way its failure card does (one model for the entry: add-model/useEntryModel.ts).
  const entryModel = useEntryModel(entryId, model?.status === "failed");
  // A bridged run waits with no `view.pause`: its pending breakpoint's lists say where, so the map marks those nodes.
  const pausedAt = usePendingBreakpoint(model?.runId);
  // A fork's later steps that read a value its edit set are marked "Uses edit" beside the edited step's ◆ Edited.
  const forkChanges = useForkChanges(model?.view, useConnection());
  const usesEdit = useMemo(() => [...new Set(forkChanges.changes.flatMap((change) => change.readBy ?? []))], [forkChanges.changes]);
  const turnOverlay = useMapOverlay({ run: model, graph: doc, selection: { step: selectedStep, nodeId: route.nodeId }, totals, entryModel, pausedAt,
    unchanged: model !== undefined && model.runId === unchangedRun, usesEdit });
  // While an editor shows a fork's or a rerun's plan, the map draws that plan (§6.5 preview mode, fork/plan-preview.ts).
  const preview = usePlanPreview();
  const itemKey = JSON.stringify([entryId, model?.runId, selectedStep]);
  const [childItems, setChildItems] = useState<{ key: string; items: Record<string, number> }>({ key: "", items: {} });
  const liveChildren = useLiveSubgraphs(run.model, focusId !== undefined);
  const childRead = useMemo(() => readSubgraph(model, doc, focusId, childItems.key === itemKey ? childItems.items : {}, selectedStep, liveChildren),
    [model, doc, focusId, childItems, itemKey, selectedStep, liveChildren]);
  const childStatus = childRead.status;
  const selectChildItem = (item: number) => {
    if (focusId !== undefined) setChildItems((before) => ({ key: itemKey, items: { ...(before.key === itemKey ? before.items : {}), [focusId]: item } }));
  };
  const overlay = useMemo<CanvasOverlay>(() => route.focusId !== undefined
    ? { statuses: childStatus.statuses, taken: new Set<string>(), selectedNodeId: route.nodeId }
    : preview === undefined ? turnOverlay : withPlanPreview(turnOverlay, preview, doc?.edges ?? []), [turnOverlay, preview, doc, route.focusId, route.nodeId, childStatus]);
  // The tool calls each agent card made in the run shown, drawn under the card (graph/map-tool-calls.ts): read as the steps column
  // reads a step's calls (story/useStepCalls.ts), again whenever the run moves (its status, its record's last change, its steps: a
  // second call inside a step still running shows as it is recorded), and only on the whole graph (not a child graph's view).
  const toolCallRunId = route.focusId === undefined ? model?.runId : undefined;
  const toolCallNodes = useMemo(() => agentNodeIds(doc), [doc]);
  const toolCalls = useStepCalls(toolCallRunId ?? "", toolCallNodes, toolCallRunId !== undefined,
    `${model?.status ?? ""}:${model?.view?.updatedAt ?? ""}:${steps.length}`);
  const mapOverlay = useMemo(() => route.focusId !== undefined ? overlay : withToolCalls(overlay, doc, toolCalls), [overlay, doc, toolCalls, route.focusId]);
  // Aggregated | Expanded, in the map's head only while a step of the turn shown ran more than once (§6.5, lane S2-GRAPH).
  const [mapMode, setMapMode] = useMapMode();
  const repeats = hasRepeats(overlay.repeats);
  // The node, step and fork panels open beside the map; the input is the composer and decisions are cards in the story.
  const chosen = panelFor(route, { hasRun: runId !== undefined, readOnly: cannotRun !== undefined, inputOpen: false, stepCount: steps.length });
  // A fork or a replay omega dev would refuse is never edited: a link (or Back) to one while the code does not load opens
  // the step it names, or the conversation, and the fork editor comes back with the code (its URL is kept).
  const allowed: PanelSelection | undefined = chosen?.kind !== "fork" || runsHere ? chosen
    : chosen.nodeId === undefined ? undefined : { kind: "node", nodeId: chosen.nodeId };
  const selection = allowed?.kind === "input" || allowed?.kind === "decision" ? undefined : allowed;
  const panel = selection === undefined ? undefined : STUDIO_PANELS.find((item) => item.kind === selection.kind);
  const stepFocus = useRef<{ open: boolean; opener: HTMLElement | null }>({ open: false, opener: null });
  const stepActivation = useRef<Event | null>(null);
  // Hash navigation arrives later: remember the trigger before a narrow map is hidden and loses focus.
  const rememberStepOpener = useCallback(() => {
    if (stepFocus.current.open) return;
    // WebKit clicks need not focus buttons; use the clicked control only while its native event is dispatching.
    const activated = stepActivation.current?.eventPhase ? stepActivation.current.target : null;
    const active = (typeof Element !== "undefined" && activated instanceof Element ? activated.closest("button, a[href], [tabindex]") : null) ?? (typeof document === "undefined" ? null : document.activeElement);
    stepFocus.current.opener = typeof HTMLElement !== "undefined" && active instanceof HTMLElement ? active : null;
  }, []);
  const onXray = useCallback((depth: number) => navigate({ ...route, xray: depth }), [navigate, route]);
  const onOpenSubgraph = useCallback((node: StudioGraphNode) => navigate({ ...route, focusId: node.id, xray: node.depth + 1 }), [navigate, route]);
  // A node picked on the map opens its step view, which is in the story's column: a narrow window goes back to it.
  const selectNode = useCallback((nodeId: string) => { rememberStepOpener(); navigate(withNode(route, nodeId)); if (!wide) setMapOpen(false); }, [navigate, route, wide, rememberStepOpener]);
  // An agent card's tool call opens its step on the Calls, where each call is listed with its arguments and result.
  const openCalls = useCallback((nodeId: string) => { rememberStepOpener(); navigate({ ...withNode(route, nodeId), tab: "calls" }); if (!wide) setMapOpen(false); },
    [navigate, route, wide, rememberStepOpener]);
  const ended = model === undefined || ["succeeded", "failed", "cancelled"].includes(model.status);
  const breakpoints = useEntryBreakpoints({ entryId, graph: doc, liveRunId: ended ? undefined : runId, selectedNodeId: route.nodeId });
  const capabilities = connection.info?.capabilities ?? [];
  // Whether the agent runs here is what omega dev last said: while the page cannot reach it (the gate says so), the
  // composer keeps its place and its text, and nothing claims the agent can't run.
  const reachable = gate.kind === "ready";
  const canRunNow = capabilities.includes("runs") && entry.state === "ready" && entry.value.runnable;
  const lastCanRun = useRef<boolean | undefined>(undefined);
  if (reachable && entry.state !== "loading") lastCanRun.current = canRunNow;
  const canRun = reachable ? canRunNow : lastCanRun.current ?? false;
  const agentReading = reachable ? entry.state === "loading" : lastCanRun.current === undefined;
  // An earlier stopped turn's Continue goes by the kept read, as every other offer here does: there from the first frame
  // for an entry that runs, never for one whose file does not load.
  const canContinue = runsHere && read?.runnable === true && capabilities.includes("runs");

  // A conversation opened with no run selected follows its newest run (so its stream is followed live).
  const lastRunId = threadId === undefined ? undefined : project.threads[threadId]?.lastRunId ?? undefined;
  // A run of another entry (an asked agent's run, opened from the ask) opens on its own entry or conversation.
  const shownView = model?.view;
  useEffect(() => {
    const owner = shownView === undefined ? undefined : runOwnerRoute(route, entryId, shownView);
    if (owner !== undefined) navigate(owner, { replace: true });
  }, [shownView, route, entryId, navigate]);
  // A turn can start from the conversation's saved state only on a workflow conversation that has a turn (server: run-start.ts).
  const seedable = canSeedFromThreadState({ threadId, kind: read?.kind, hasTurns: lastRunId !== undefined });
  // An Agent entry (its Graph view): a message is the chat's next one; other input starts fresh, said when there are earlier turns.
  const chatAgent = read?.kind === "agent";
  useEffect(() => {
    if (threadId !== undefined && route.runId === undefined && lastRunId !== undefined) navigate({ ...route, runId: lastRunId }, { replace: true });
  }, [threadId, route, lastRunId, navigate]);
  // The map shows the turn being read: a reader on the newest turn moves with a newer one (from Slack, after a deployment
  // resumes), and one who scrolled to a turn sees it there. A turn picked, a step, a node or a drawer keeps it in place.
  const mapFree = route.step === undefined && route.nodeId === undefined && route.tab === undefined && drawers.open === undefined;
  const seenLast = useRef({ threadId, lastRunId });
  useEffect(() => {
    const was = seenLast.current;
    seenLast.current = { threadId, lastRunId };
    if (was.threadId !== threadId || was.lastRunId === lastRunId || lastRunId === undefined) return;
    if (mapFree && was.lastRunId !== undefined && route.runId === was.lastRunId) navigate({ ...route, runId: lastRunId }, { replace: true });
  }, [threadId, lastRunId, route, mapFree, navigate]);
  const onReadTurn = (id: string) => {
    if (mapFree && id !== route.runId) navigate({ ...route, runId: id, step: undefined, nodeId: undefined }, { replace: true });
  };

  // Every turn sent from here first asks whether the agent's model has a key (Add a model, §6.16); a stopped sheet
  // starts nothing and the composer keeps the text.
  const modelGate = useModelGateContext();
  const [sizeProblem, setSizeProblem] = useState<string>();
  const [undoProblem, setUndoProblem] = useState<string>();
  // Why a bridged breakpoint's Continue was not taken, in the bar's problem line; another run or conversation retires it.
  const [breakpointProblem, setBreakpointProblem] = useState<string>();
  useEffect(() => { setBreakpointProblem(undefined); }, [epoch, threadId, runId, model?.status, run.busy]);
  // Changing the saved pause points (clearing them, say) retires a size warning they were part of.
  useEffect(() => { setSizeProblem(undefined); }, [epoch, threadId, runId, run.problem, run.busy, breakpoints.set]);
  const runTarget = (name: string) => stateless ? { kind: "stateless" } as const
    : threadId === undefined ? { kind: "new-thread", name } as const : { kind: "thread", threadId } as const;
  const startOptions = () => ({
    policy: runPolicyOf(runOptions), preset: presets.ref, breakpoints: breakpoints.sendable(),
    ...(seedsFromThreadState(runOptions, seedable) ? { fromThreadState: true } : {}), ...(assistantModel(presets.chosen, presets.version) === undefined ? modelChoice.body : {}),
    ...reasoningEffortBody(runOptions, reasoning),
    ...(runProjectOf(runOptions) === undefined ? {} : { project: runProjectOf(runOptions) }),
    // An Agent entry's message goes as the chat's next message, with the conversation's earlier ones (run-target.ts).
    ...(chatAgent ? { chat: true } : {})
  });
  // Whether the next run, sent as it stands, starts fresh: the rule it is sent by (run-target.ts).
  const startsFresh = (input: unknown) => startsFreshRun(input, runTarget(""), startOptions());
  const send = (input: Json, after?: string | null): Promise<boolean> | void => {
    const name = runTitle(input, label ?? entryId, new Date());
    const target = runTarget(name);
    // A message continues the branch the story shows (StoryColumn), not the conversation's newest reply.
    const options = { ...startOptions(), ...(after === undefined ? {} : { after }) };
    let bytes: number | undefined;
    const fits = () => {
      const max = maxBodyBytes(connection.info);
      if (max === undefined) return true;
      bytes ??= new TextEncoder().encode(JSON.stringify(entryRunBody(entryId, input, target, options))).byteLength;
      if (bytes <= max) return true;
      setSizeProblem(options.breakpoints === undefined ? "This run request is too large. Shorten the input and try again."
        : "This run request is too large. Shorten the input or remove some pause points and try again.");
      return false;
    };
    // With the connection lost (the banner says so), the message stays in the composer to send once it is back.
    if (gate.kind === "offline" || !fits()) return Promise.resolve(false);
    setSizeProblem(undefined);
    const start = () => {
      // A conversation made empty ("Conversation N", from New conversation) is named by its first message once it has one.
      const thread = threadId === undefined ? undefined : project.threads[threadId];
      if (thread !== undefined && thread.runCount === 0 && isMadeUpName(thread.name) && name !== "") {
        void connection.call((api) => api.updateThread(thread.id, { name })).then(() => onThreadChange(), () => undefined);
      }
      run.start(input, target, options);
    };
    if (modelGate.beforeSend === undefined) { start(); return; }
    // The server's limit may have changed while the model sheet was open.
    const afterGate = (go: boolean) => { if (!go || !fits()) return false; start(); return true; };
    return modelGate.beforeSend({ id: entryId, label: label ?? entryId }).then(afterGate, () => afterGate(true));
  };
  const cancel = (id: string) => {
    if (id === route.runId) run.cancel(); else void connection.call((api) => api.cancel(id)).catch(() => undefined);
  };
  // Stop and undo: a native LangGraph thread turn that is queued or on its first attempt can be stopped and deleted.
  const undoOffered = threadId !== undefined && entry.state === "ready" && takesStopAndUndo(entry.value)
    && connection.info?.store.deletesRuns !== false && runUndoable(project, lastRunId);
  // A rollback can take a while: one at a time, and its answer moves or speaks only if the person is still on this thread.
  const routeRef = useRef(route);
  routeRef.current = route;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const undoBusy = useRef(false);
  const stopAndUndo = (id: string): void | Promise<void> => {
    if (threadId === undefined || !runUndoable(project, id)) return;
    setUndoProblem(undefined);
    return undoTurn({
      busy: undoBusy, cancel: () => connection.call((api) => cancelWithUndo(api, id)),
      stillHere: () => mounted.current && routeRef.current.kind === "thread" && routeRef.current.threadId === threadId,
      leave: () => navigate({ kind: "thread", threadId, runId: undefined, xray: 0 }), fail: setUndoProblem
    });
  };
  const continuing = useRef<Set<string>>(new Set());
  const [continuingIds, setContinuingIds] = useState<ReadonlySet<string>>(() => new Set());
  const continueTimers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => () => { for (const timer of continueTimers.current) clearTimeout(timer); continueTimers.current.clear(); }, []);
  // A continued run stays guarded through the settle window after its request ends, so one press sends one request.
  const settleContinuing = (id: string) => {
    if (!mounted.current) { continuing.current.delete(id); return; }
    const timer = setTimeout(() => {
      continueTimers.current.delete(timer); continuing.current.delete(id); setContinuingIds(new Set(continuing.current));
    }, ACTION_SETTLE_MS);
    continueTimers.current.add(timer);
  };
  const continueRun = (id: string) => {
    if (continuing.current.has(id) || run.isContinuing?.(id) === true) return;
    if (id === route.runId) { run.continueRun(); return; }
    continuing.current.add(id);
    setContinuingIds(new Set(continuing.current));
    void connection.call((api) => api.continueRun(id, {}, { background: true })).catch(() => undefined).finally(() => settleContinuing(id));
  };
  // A bridged LangGraph static breakpoint keeps its run waiting, and the run's continue route refuses a waiting run: its
  // Continue decides the breakpoint's row instead, the route the server continues it by. The decision is kept for the
  // record and the run is read again; a row decided first elsewhere only reads it again.
  const continueBreakpoint = (id: string, interruptId: string) => {
    if (continuing.current.has(id) || run.isContinuing?.(id) === true) return;
    continuing.current.add(id);
    setContinuingIds(new Set(continuing.current));
    setBreakpointProblem(undefined);
    void connection.call((api) => resolveInterrupt(api, interruptId, { decision: "continue" }, { background: true })).then(
      (resolved) => {
        if (!mounted.current) return;
        recordDecision?.(resolved.interrupt);
        run.refresh();
      },
      (error: unknown) => {
        if (!mounted.current) return;
        if (error instanceof StudioClientError && error.code === "interrupt_already_resolved") run.refresh();
        else setBreakpointProblem(problemText(error));
      }
    ).finally(() => settleContinuing(id));
  };
  // From the story or Timing, `at` is the step that shows the node's run there (a row's own run of a node that ran more
  // than once; none for its newest, Why? and a decision's link), so the step view reads that run's record, never the run a
  // step left by an earlier pick shows (selection.ts withNodeAt).
  const atRun = (id: string, nodeId: string, at: StepAt, tab?: PanelTab) => {
    rememberStepOpener();
    const base = id === route.runId ? route : { ...route, runId: id, step: undefined };
    const next = withNodeAt(base, nodeId, at.step);
    navigate(tab === undefined ? next : { ...next, tab });
    // The step view opens in the story's column (§6.3): a narrow window shows that column.
    if (!wide) setMapOpen(false);
  };

  const order = focused === undefined ? [] : readingOrder(focused.graph).map((node) => node.id);
  const closePanel = () => go(withoutPanel(route));
  const story = useRef<HTMLDivElement>(null);
  const storyHeading = useRef<HTMLHeadingElement>(null);
  // The story's step rows answer [ ] Home End (it knows the selected turn's rows).
  const stepper = useRef<((move: StepMove) => void) | undefined>(undefined);
  useEntryKeys({
    primary: () => {
      // Never a Continue omega dev would refuse (the entry cannot run here, or its file does not load).
      const bridged = model === undefined ? undefined : bridgedPause(model.status, (projectPending ?? []).filter((item) => item.runId === model.runId));
      if (model !== undefined && isRunContinuable(model.status) && !noCheckpointsSaved(model.view) && !awaitsBridgeAnswer(model.view) && runsHere) { if (!run.busy) continueRun(model.runId); }
      else if (model !== undefined && bridged !== undefined && runsHere && refusedRun === null) { if (!run.busy) continueBreakpoint(model.runId, bridged.id); }
      else story.current?.querySelector<HTMLElement>(".composer textarea, .composer input")?.focus();
    },
    cancel: () => { if (model !== undefined && isRunStoppable(model.status)) run.cancel(); },
    step: (move) => stepper.current?.(move),
    node: (move) => { const id = stepNodeId(order, route.nodeId, move); if (id !== undefined) selectNode(id); },
    openNode: () => undefined,
    fit: () => setFitRequest((count) => count + 1),
    escape: () => {
      if (help) setHelp(false);
      // The Subagents panel handles Esc itself while focus is in it (an open row collapses first, then it closes).
      else if (drawers.open !== undefined) { if (!drawerOwnsEscape(drawers.open.id, document.activeElement)) drawers.close(); }
      else if (selection !== undefined) closePanel();
      else if (!wide && mapOpen) setMapOpen(false);
    },
    help: () => { if (onHelp !== undefined) onHelp(); else setHelp(true); },
    // Alt+S: the shown turn's subagents (its run's ⋯ > Subagents), from the message box too.
    ...(runId === undefined ? {} : { subagents: () => drawers.openDrawer(SUBAGENTS_DRAWER) }),
    // `m`: story or map below 1280 px; with both on screen, the map takes focus (its arrows move between nodes).
    view: () => {
      if (!wide) { setMapOpen((open) => !open); return; }
      document.querySelector<HTMLElement>('[data-testid="map-pane"] .react-flow')?.focus();
    }
  });

  const agent = agentName(entryId, label);
  const purpose = entry.state === "ready" ? (entry.value as { readonly description?: unknown }).description : undefined;
  const showStory = wide || !mapOpen;
  // On a phone the map is behind "Map": the story's top says which step the shown run is at, and a tap opens the map.
  const phoneNowAt = !wide && !segmented && !mapOpen && route.focusId === undefined ? nowAt(doc, turnOverlay.statuses) : undefined;
  const showMap = wide || mapOpen || narrowDrawers.sheet;
  // Story | Map (| History) in the header, the one switch at every width below 1280 px.
  const headerViews = !wide && live && slot !== null;
  // Below 1024 px, focus a drawer only once its previously hidden map pane is visible; keep the normal way back otherwise.
  const mapPane = useRef<HTMLDivElement>(null);
  const mapOpenButton = useRef<HTMLElement>(null);
  const mapBackButton = useRef<HTMLButtonElement>(null);
  const mapWasOpen = useRef(mapOpen);
  // What had focus when a drawer took the hidden map pane's place below 1024 px; it takes focus back when the drawer closes.
  const mapDrawerOpener = useRef<Element | null>(null);
  const drawerOpen = drawers.open !== undefined;
  useLayoutEffect(() => { if (drawerOpen && !showMap) mapDrawerOpener.current = document.activeElement; }, [drawerOpen, showMap]);
  useEffect(() => {
    const target = mapFocusTarget({ wide, segmented, mapOpen, wasOpen: mapWasOpen.current, open: drawerOpen, nodeSelected: selection?.kind === "node" });
    if (target === "drawer") {
      // The other pane child is the registered drawer (including sheets/Events) or Timing, regardless of its markup.
      const surface = mapPane.current?.querySelector<HTMLElement>(':scope > :not(.map-head):not(.map-view):not(.map-run):not([aria-hidden="true"])');
      if (ownsModalFocus(surface) && !surface.contains?.(document.activeElement)) {
        const retry = surface.querySelector?.<HTMLElement>('[data-testid="chunk-retry"]');
        const first = retry ?? tabStops(surface)[0];
        if (first === undefined) surface.tabIndex = -1; // Timing may still be reading its first controls.
        (first ?? surface).focus({ preventScroll: !retry });
      }
    } else if (target !== undefined) {
      // With Story | Map in the header the map has no way back of its own: focus goes to the group's shown choice.
      const shownChoice = mapOpenButton.current?.parentElement?.querySelector<HTMLElement>('[aria-checked="true"]') ?? mapOpenButton.current;
      if (target === "back") {
        const back = mapBackButton.current ?? shownChoice;
        if (ownsModalFocus(back)) back.focus({ preventScroll: true });
      } else {
        // Given back only while nothing is shown over the page (a sheet opened after the drawer keeps focus). A drawer
        // opened from the story (a turn's ⋯) closed while the story was hidden: focus goes back on that ⋯ (restoreFocus).
        const opener = mapDrawerOpener.current as HTMLElement | null;
        const back = opener?.isConnected && opener !== document.body ? opener : shownChoice;
        if (ownsModalFocus(back) && drawers.restoreFocus?.() !== true) back.focus();
        mapDrawerOpener.current = null;
      }
    }
    mapWasOpen.current = mapOpen;
  }, [wide, segmented, mapOpen, drawerOpen, selection?.kind, drawers.restoreFocus]);

  // A turn's run record (a drawer over the map) or its timing (in the map's place), and Run this turn again, from any
  // turn's ⋯: the page moves to that turn first (app/turn-moves.ts).
  const timing = drawers.open?.id === "trace";
  // The ⋯ menu's Subagents item names how many subagents run on the shown turn (subagents-menu.ts).
  const [subagentsRunning, setSubagentsRunning] = useState(0);
  // History is a choice beside Map and Timing (and in the header's Story / Map group below 1280 px), for a run with a thread.
  const historyShown = drawers.open?.id === "thread-history";
  const historyTab = threadHistoryMenuItem.available(model)
    ? { shown: historyShown, toggle: () => (historyShown ? drawers.close() : drawers.openDrawer("thread-history")) } : undefined;
  // History asked for from the chat's ⋯ or a Runs row (app/history-ask.ts) opens once this page shows that chat's turn.
  const historyThread = historyTab === undefined ? undefined : model?.view?.threadId ?? undefined;
  const historyRun = model?.runId;
  useEffect(() => {
    const take = () => { if (takeHistoryAsk(historyThread, historyRun)) drawers.openDrawer("thread-history"); };
    take();
    return onHistoryAsk(take);
  }, [historyThread, historyRun]); // eslint-disable-line react-hooks/exhaustive-deps
  // A run with no chat says why it has no History; a fork's way back to the turn as asked sits in the map's head too
  // below 1280 px, where the story (and its branch switcher) is out of sight while the map or History shows.
  const noHistory = model !== undefined && runId !== undefined && model.runId === runId && historyTab === undefined;
  const [originalRunId, setOriginalRunId] = useState<string | undefined>();
  const [storyReady, setStoryReady] = useState(false);
  const { openDrawer, runTurnAgain } = useTurnMoves({
    routeRunId: route.runId, runId, modelRunId: model?.runId, drawers,
    runAgain: () => {
      const saved = breakpoints.sendable();
      run.runAgain({ ...runPolicyOf(runOptions), ...(saved === undefined ? {} : { breakpoints: saved }) });
    },
    showRun: (id) => showRun(id, threadId)
  });
  // New conversation, from an answer's ⋯ (the conversations list keeps no footer here: calm rule 14, verdict S1-r10).
  const newConversation = useCallback(() => connection.call((api) => createNamedThread(api, entryId)).then(
    (thread) => { navigate({ kind: "thread", threadId: thread.id, runId: undefined, xray: 0 }); },
    (error: unknown) => refusedOnAttempt(error, "threads:create", connection.info) ?? `Couldn't start a new chat: ${error instanceof Error ? error.message : String(error)}`
  ), [connection, entryId, navigate]);
  const workspace = useWorkspaceActions({
    appendOnly: entry.state === "ready" && entry.value.kind === "omega-agent",
    entryId, agent, graph: doc, readOnly: !runsHere, loadProblem, canOpenRecord: true, openDrawer, runAgain: runTurnAgain,
    canListConversations: cannotRun === undefined,
    newConversation: cannotRun === undefined ? newConversation : undefined, runOptions, setRunOptions, stateless, setStateless, threadId,
    canSeedFromThreadState: seedable,
    reasoning,
    schemas,
    inputSchema: schemas.state === "ready" ? schemas.value.input?.schema ?? null : schemas.state === "failed" ? null : undefined,
    openRun: (id) => showRun(id, undefined)
  });
  // The project the shown run was recorded in, as chat says it ("Recorded in"), once that run has ended (paused or waiting on a person is not ended): while it runs, the run line
  // says Running and nothing here speaks of it as done.
  const recordedRunId = runId !== undefined && model?.runId === runId && ended ? runId : undefined;
  // What the next turn is sent with, when it differs: the run settings, and the agent's setting when one is chosen (rule 11).
  const runNote = [runOptionsNote(runOptions, seedable, reasoning, cannotRun === undefined), presets.chosen === null ? undefined : `Next run uses ${presets.chosen.name} (v${presets.version ?? presets.chosen.activeVersion})`,
    modelChoice.chosen === undefined || assistantModel(presets.chosen, presets.version) !== undefined ? undefined : `model: ${modelChoice.chosen}`]
    .filter((part) => part !== undefined).join(" · ") || undefined;

  // The step view takes the turns' place in the left column (§6.3), the composer under it; the map stays on the right.
  const openFork = (index: number, nodeId: string | undefined) => {
    go({ ...route, step: index + 1, nodeId, tab: "fork" });
    // The fork editor is in the story's column now (§6.7): a narrow window shows that column.
    if (!wide) setMapOpen(false);
  };
  // Settings for a node, its Code and Edit output and fork take the left column too (lane U4, editor/node-editors.tsx).
  // Its code can be edited while the file does not load (that is how it is fixed); its settings cannot be saved then.
  const editors = useNodeEditors({
    entryId, graph: doc, run: model, load: loadProblem, capabilities, presets, readOnly: cannotRun !== undefined, settingsReadOnly: !runsHere,
    codeReadOnly: entry.state === "ready" && entry.value.kind === "bridge",
    openNode: (nodeId, tab) => { navigate({ ...withNode(route, nodeId), tab }); if (!wide) setMapOpen(false); },
    openRun: (id, thread) => showRun(id, thread ?? undefined), close: closePanel
  });
  const panelProps = {
    entryId, graph: doc, runId, run: model, stepIndex: selectedStep, tab: route.tab, selectTab: (tab: PanelTab) => go({ ...route, tab }),
    readOnly: cannotRun !== undefined, onRun: (input: unknown) => send(input as Json), runNote: undefined, close: closePanel, onRunChanged: run.refresh,
    openFork, openRun: (id: string, thread: string | null, at?: { readonly nodeId: string; readonly tab: PanelTab }) => showRun(id, thread ?? undefined, at)
  };
  const editorView = selection === undefined ? undefined
    : editors.editor(selection, route.tab, stepWhere(where, nodeStepPlace(model, selection.kind === "node" ? selection.nodeId : "", selectedStep)), { ...panelProps, selection });
  // A past step keeps its name, its calls and Keep as a test (it reads only the stored run) while the file does not load,
  // but offers no Try this call, Replay from here or Edit output and fork then (omega dev refuses them).
  // The step's time as its card on the map says it (one figure, from the server's totals); a card that sums several runs gives none.
  const cardTime = (card: CardFacts | undefined) => card === undefined || card.runs !== undefined ? undefined : card.time;
  const stepView = editorView ?? (selection?.kind === "node" ? (
    <StepView run={model} graph={named} nodeId={selection.nodeId} stepIndex={selectedStep} entryId={entryId} route={route} readOnly={cannotRun !== undefined}
      child={childStep(childStatus, selection.nodeId, childRead.ns)}
      canTry={canTry} visible={showStory}
      runAgain={runsHere && !run.busy && model !== undefined && !["starting", "running", "queued"].includes(model.status) ? runTurnAgain : undefined}
      where={stepWhere(where, nodeStepPlace(model, selection.nodeId, selectedStep))} close={closePanel} openFork={runsHere ? openFork : undefined}
      time={cardTime(turnOverlay.cards?.get(selection.nodeId))}
      callsOpen={route.tab === "calls"}
      openRunCalls={(id) => showRun(id, model?.view?.threadId ?? threadId, { nodeId: selection.nodeId, tab: "calls" })}
      agent={agent} openRun={(id, thread) => showRun(id, thread ?? threadId)} timingShown={timing} moreMenu={editors.menu(selection.nodeId)} />
  ) : undefined);
  const stepShown = stepView !== undefined;
  // A paused run (a fork from an edited checkpoint) continues from its step view too, by the turn's own Continue.
  const continueStep = runsHere && canContinue && model !== undefined && model.status === "paused" && !awaitsBridgeAnswer(model.view) ? () => continueRun(model.runId) : undefined;
  const stepWithContinue = stepView === undefined || continueStep === undefined ? stepView : (
    <>
      <ContinueFromHere run={model} onContinue={continueStep} busy={run.busy} inBar={barRunId !== undefined && model?.runId === barRunId} />
      {stepView}
    </>
  );
  useLayoutEffect(() => {
    const kept = stepFocus.current;
    // A focused link can also open inspection directly; capture before StepPage's passive title focus.
    if (stepShown && !kept.open && kept.opener === null) rememberStepOpener();
    if (!stepShown && kept.open) {
      restoreStepFocus(kept.opener, storyHeading.current, mapOpenButton.current);
      kept.opener = null;
    }
    kept.open = stepShown;
  }, [stepShown, rememberStepOpener]);
  // Timing's rows open their step, and a model call's Try this call opens on it there (lane S2-TRACE). The right column
  // goes back to the map with the step selected, as the step view has it (§6.6); Shift+T shows the timing again. While a
  // step is open beside Timing, the timing's rows offer no action of their own (the step view has them: calm rule 14).
  // A Timing row is one run of its step: it opens at the step that shows that run's own record, found by when it started
  // (Timing counts only what this run ran; a fork's or replay's record starts with the runs it took), as a story row
  // does; a run with no saved record opens the newest, with no step.
  const timingAt = (nodeId: string, startedAt: string | null): StepAt => {
    const index = model === undefined ? undefined : startedStep(model.view, steps, nodeId, startedAt);
    return { step: index === undefined ? undefined : index + 1 };
  };
  const traceActions = runId === undefined || selection?.kind === "node" ? {} : {
    openStep: (nodeId: string, startedAt: string | null) => { drawers.close(); atRun(runId, nodeId, timingAt(nodeId, startedAt)); },
    ...(capabilities.includes("call-try") && cannotRun === undefined && canTry && refusedTry === null
      ? { tryCall: (nodeId: string, callId: string, startedAt: string | null) => {
        requestOpenCall({ runId, nodeId, callId, tryIt: true }); drawers.close(); atRun(runId, nodeId, timingAt(nodeId, startedAt));
      } } : {})
  };
  // A step's state still opens beside the map; the fork editor is in the left column (above).
  const SidePanel = showMap && selection !== undefined && selection.kind !== "node" && selection.kind !== "fork" ? panel?.Panel : undefined;
  return (
    <StepNamesProvider graph={named}>
    <BreakpointsProvider value={breakpoints}>
    <LangGraphEntryScope value={entry.state === "ready" ? isLangGraphEntry(entry.value) : undefined}>
    <div className="workspace workspace-story" data-testid="entry-view" data-entry-id={entryId} data-thread-id={threadId ?? ""} data-wide={wide}
      data-sheet={narrowDrawers.sheet} onClickCapture={(event) => { stepActivation.current = event.nativeEvent; }}>
      {/* An agent that cannot run here has no conversations to list and none to start: no rail. Closed, it draws nothing;
          below 1280 px it opens beside the story (from 1024) or in its place, and closes once a conversation is picked. */}
      {cannotRun === undefined && (
        <ThreadsRail entryId={entryId} currentThreadId={threadId} currentRunId={runId} refresh={`${runId ?? ""}:${model?.status ?? ""}`}
          stateless={stateless} newConversation={false} navigate={navigate} onChange={onThreadChange} hideWhenClosed narrow={!wide}
          openWhenWide={railOpenWhenWide === true} />
      )}
      {/* Below 1280 px: Story / Map in the header (§6.3; Chat's Graph bar gives its own slot), never a bar over the story.
          Not while the page cannot reach omega dev: the workspace is out of sight then (one quiet line in its place), so
          there is nothing to switch. */}
      {headerViews && createPortal(
        <>
          {cannotRun === undefined && (
            <button type="button" className="icon-button" aria-label="Show chats" title="Show chats ( \ )" data-testid="header-conversations"
              onClick={requestRailOpen}><Icon name="expand" /></button>
          )}
          {/* On a phone its Story is the map's way back: it closes what was opened from the story too. */}
          <ViewToggle mapOpen={mapOpen} setMapOpen={segmented ? setMapOpen : (open) => (open ? setMapOpen(true) : narrowDrawers.back())}
            segmented={segmented} mapButton={mapOpenButton} history={historyTab} noHistory={noHistory} />
        </>, slot
      )}
      <BarColumn bar={bar}>
      {/* The page's main landmark: the conversation and its map (the rail and the fork panel sit beside it). */}
      <main className="workspace-main">
        {/* The page's one heading names the agent, as the run bar's title did; the header's crumbs name the conversation. */}
        <h1 className="sr-only" data-testid="workspace-title" ref={storyHeading} tabIndex={-1}>{agent}</h1>
        {/* Both columns stay drawn when one is out of sight (a narrow window shows one at a time): opening the map never
            draws it again from nothing (its cards would show a frame before their edges, P4, and its pan and zoom would
            be lost), and going back to the story keeps what the composer holds and where the reader was. */}
        <div className="story-pane" ref={story} hidden={!showStory}>
          {phoneNowAt !== undefined && <NowAtStrip at={phoneNowAt} rejected={turnOverlay.rejected} run={model} open={() => setMapOpen(true)} />}
          {run.reconnecting && <p className="story-status quiet" data-testid="reconnecting">Reconnecting…</p>}
          {run.gone === "not-found" ? <AskedRunGoneNote gone={run.gone} runId={route.runId} from={route.from} />
            : run.gone !== undefined && (
            <RunGoneNote gone={run.gone} at={run.goneAt} threadId={run.goneThreadId ?? threadId} xray={xray}
              forkRunId={forkOfGone(project.threads[run.goneThreadId ?? threadId ?? ""], route.runId)} />
          )}
          {readRunId !== undefined && capabilities.includes("trace") && <SubagentsRunningReader runIds={[readRunId]} statuses={{ [readRunId]: model?.runId === readRunId ? model.status : undefined }} onCount={setSubagentsRunning} />}
          <StoryColumn entryId={entryId} agent={agent} purpose={typeof purpose === "string" ? purpose : undefined} graph={named}
            schema={schemas.state === "ready" ? schemas.value.input?.schema ?? null : schemas.state === "failed" ? null : undefined}
            inputExample={read === undefined ? undefined : exampleInput(read.examples)}
            inputWhere={read?.source === undefined ? undefined : read.source.export === null ? read.source.module : `${read.source.module} (export ${read.source.export})`}
            threadId={threadId} route={route} goneRun={run.gone !== undefined && route.runId !== undefined} live={model} canRun={canRun} agentReading={agentReading} timing={timing}
            cannotRunReason={reachable && entry.state === "failed" ? `Couldn't read ${agent} from omega dev, so there is nothing to send it yet.` : cannotRun}
            canRetry={capabilities.includes("fork")} busy={run.busy || (route.runId !== undefined && continuingIds.has(route.runId))} problem={sizeProblem ?? undoProblem ?? breakpointProblem ?? run.problem}
            loadProblem={loadProblem}
            onSend={send} onCancel={cancel} onStopAndUndo={undoOffered ? stopAndUndo : undefined} onContinue={continueRun} onContinueBreakpoint={continueBreakpoint} continuingRuns={continuingIds} isContinuing={(id) => continuingIds.has(id) || run.isContinuing?.(id) === true} canContinue={canContinue} onShowRun={(id) => showRun(id, threadId)} onReadTurn={onReadTurn}
            onSelectNode={(id, nodeId, at) => atRun(id, nodeId, at)} onWhy={(id, nodeId) => atRun(id, nodeId, { step: undefined })} onRunChanged={run.refresh}
            onWhere={placeWhere} onReady={setStoryReady} onMapSend={onMapSend} onUnchanged={setUnchangedRun} onOriginal={setOriginalRunId} onBarRun={setBarRunId} sendSecondary={selection?.kind === "fork" || editorView !== undefined} canOpenRecord stepper={stepper} stateless={stateless}
            runNote={runNote} earlierMessages={chatAgent && !stateless && lastRunId !== undefined} messageAgent={chatAgent} startsFresh={startsFresh} composerExtra={cannotRun === undefined ? <><AssistantChoice entryId={entryId} entryName={agent} /><ProjectChoice value={runProjectOf(runOptions) ?? ""} onChange={(name) => setRunOptions(withProject(runOptions, name))} />{recordedRunId !== undefined && <LazyRunProjectLink runId={recordedRunId} label="Recorded in" />}</> : undefined} turnActions={[...workspace.actions, ...(runsHere ? [editStateTurnAction({
              model, lastRunId: project.threads[model?.view?.threadId ?? ""]?.lastRunId,
              threadIdle: threadIdle(project.threads[model?.view?.threadId ?? ""]?.lastRunStatus),
              bridge: entry.state === "ready" && entry.value.kind === "bridge", threadId: model?.view?.threadId ?? undefined,
              openShown: () => drawers.openDrawer("edit-state"), openOn: openDrawer
            })].filter((action) => action !== undefined) : []),
            ...[compareCheckpointsMenuItem, compareRunCheckpointsMenuItem, threadHistoryMenuItem].filter((item) => item.available(model)).map((item) => ({
              id: item.id, label: item.label, group: "turn" as const, whileRunning: true as const,
              available: (id: string) => id === model?.runId,
              select: () => drawers.openDrawer(item.id)
            })), ...[memoryMenuItem, eventsMenuItem, subagentsMenuItem].filter((item) => item.available(model)).map((item) => ({
              id: item.id, label: item.id === subagentsMenuItem.id ? subagentsMenuLabel(subagentsRunning) : item.label, ...(item.key === undefined ? {} : { key: item.key }), group: "turn" as const, whileRunning: true as const,
              available: (id: string) => id === model?.runId,
              select: () => drawers.openDrawer(item.id)
            })), ...[runsMenuItem, reviewMenuItem, addToQueueMenuItem].filter((item) => item.available(model)).map((item) => ({
              // Review queues hold runs that have ended; a running turn's menu does not offer them.
              id: item.id, label: item.label, group: "turn" as const,
              available: (id: string) => id === model?.runId,
              select: () => drawers.openDrawer(item.id),
              ...(item.id === addToQueueMenuItem.id && refusedQueueAdd !== null ? { blocked: () => refusedQueueAdd, reason: refusedQueueAdd } : {})
            }))]} replaced={stepWithContinue} shown={showStory}
            onRunSettings={cannotRun !== undefined ? undefined : () => workspace.open("run-settings")}
            onRunMany={cannotRun !== undefined ? undefined : () => workspace.open("run-many")}
            onEditStateAndFork={cannotRun !== undefined || !runsHere ? undefined : (id) => {
              if (id === model?.runId) drawers.openDrawer("edit-state");
              else openDrawer(id, "edit-state");
            }}
            onSubagents={(id, focus) => openDrawer(id, SUBAGENTS_DRAWER, focus)} />
        </div>
        <div className="map-pane" data-testid="map-pane" ref={mapPane} hidden={!showMap}>
          <MapHead back={!wide && !segmented && !headerViews ? { ref: mapBackButton, onClick: narrowDrawers.back } : undefined}
            where={route.focusId !== undefined ? childStatus.statuses === undefined ? "Declared child graph" : Object.hasOwn(childStatus, "live") && childStatus.live === true ? "Live child run" : "Recorded child run" : preview !== undefined ? PREVIEW_WORDS : where ?? (threadId === undefined || storyReady ? lastRun?.words ?? "Not run yet" : "")} preview={route.focusId === undefined && preview !== undefined}
            open={route.focusId === undefined && preview === undefined && where === undefined ? lastRun?.href : undefined}
            history={historyTab} headerViews={headerViews} noHistory={noHistory}
            original={!wide && originalRunId !== undefined ? () => showRun(originalRunId, threadId) : undefined}
            latest={latestRunId === undefined || route.focusId !== undefined || preview !== undefined ? undefined : () => showRun(latestRunId, threadId)}
            timing={runId !== undefined && capabilities.includes("trace") ? { shown: timing, toggle: () => (timing ? drawers.close() : drawers.openDrawer("trace")) } : undefined}
            mode={repeats && !timing ? { mode: mapMode, setMode: setMapMode } : undefined} closeSheet={narrowDrawers.sheet && timing ? drawers.close : undefined}
            side={<DatasetsLink entryId={entryId} agent={agent} graph={doc} chipOnly />}
            run={mapSend === undefined || showStory || route.focusId !== undefined ? undefined : { agent, send: mapSend.send, busy: mapSend.busy || run.busy }} />
          {/* Timing swaps the map for the turn's waterfall (§6.14): nothing overlays the canvas, which stays drawn out of
              sight (its pan and zoom kept) until [Map | Timing], Shift+T or Esc brings it back. */}
          <div className="map-view" hidden={timing}>
            {/* A graph that cannot be read before the entry's read says why is still loading: never an alarm the calm line
                then takes back. */}
            {(graphPending || graph.state === "loading" || (graph.state === "failed" && entry.state === "loading")) && (
              <div className="canvas canvas-loading" aria-busy="true"><p className="muted">Loading the map…</p></div>
            )}
            {graph.state === "failed" && entry.state !== "loading" && (
              <MapReadProblem message={graph.message} module={loadProblem?.module} error={loadProblem?.error} />
            )}
            {focused !== undefined && (
              <>
                <GraphBreadcrumbs crumbs={focused.crumbs} route={route} />
                {/* A run whose code changed since it ran is drawn on the current graph: the map says so (graph/MapGraphNote.tsx). */}
                {route.focusId === undefined && preview === undefined && <MapGraphNote runId={readRunId} status={model?.status} />}
                {doc !== undefined && Object.hasOwn(doc, "childBreakpointsUnavailable") && (
                  <p role="status" className="quiet">Only root pause points apply until the child graph can be read.</p>
                )}
                {route.focusId !== undefined && !focused.missing && (model === undefined
                  ? <p className="quiet" style={{ margin: "8px 16px" }}>Declared child graph; child run status is not available in this view.</p>
                  : <SubgraphStatusControls state={childStatus} onSelect={selectChildItem} />)}
                {focused.missing ? <div className="canvas map-problem"><p className="quiet">This child graph is no longer available. Choose Whole graph to return to the graph.</p></div> : (
                  <BreakpointsScope value={breakpoints} hint={route.focusId === undefined}>
                    <NodeActionsScope value={editors.actions}>
                      <Canvas key={route.focusId === undefined ? "root" : `child:${route.focusId}`} graph={focused.graph} focusId={route.focusId} overlay={mapOverlay} theme={theme}
                        onSelectNode={selectNode} onXray={onXray} onOpenSubgraph={onOpenSubgraph} onOpenCalls={openCalls} fitRequest={fitRequest} mode={repeats ? mapMode : "aggregated"} />
                    </NodeActionsScope>
                  </BreakpointsScope>
                )}
                {!focused.missing && <Outline graph={focused.graph} statuses={overlay.statuses} rejected={overlay.rejected} cards={mapOverlay.cards} onSelectNode={selectNode} />}
              </>
            )}
          </div>
          {timing && <Suspense fallback={null}><TimingView runId={runId} run={model} graph={named} close={drawers.close} actions={traceActions} /></Suspense>}
          {/* Any other drawer goes with the map: out of sight with it on a narrow window, never over the story. */}
          {!timing && <RunDrawerHost control={drawers} entryId={entryId} runId={runId} threadId={threadId} run={model} graph={named} />}
        </div>
      </main>
      </BarColumn>
      {SidePanel !== undefined && selection !== undefined && (
        <SidePanel {...panelProps} selection={selection} readOnly={!runsHere} />
      )}
      {help && <ShortcutsSheet close={() => setHelp(false)} />}
      {workspace.sheet}
    </div>
    </LangGraphEntryScope>
    </BreakpointsProvider>
    </StepNamesProvider>
  );
}

/** The workspace's column beside the rail: a view's own bar over its story and map, when it has one. */
function BarColumn({ bar, children }: { readonly bar: ReactNode; readonly children: ReactNode }): ReactElement {
  return bar === undefined ? <>{children}</> : <div className="workspace-column">{bar}{children}</div>;
}

import { trackEntryMapToggle, trackEntryRunInspected } from "../telemetry/client.js";
