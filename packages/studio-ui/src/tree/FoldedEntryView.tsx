// The screen a folded entry shares (a task tree, a society): the threads rail, the run bar, the fold as the canvas, the
// event scrubber in place of the step strip and at most one side panel (the input before a run, a member's panel
// after). The fold is built from the run's events up to the scrubber's position, so it grows while the run executes
// and shows what was known at any earlier event. Only Replay is offered: such an entry is not forked.
// While the entry's file does not load, omega dev refuses a run: no Run is offered and the input panel does not open by
// itself; the run bar says why in Run's place, and before a run the canvas's place holds the workflow screen's cause card
// (failure/CannotRunBar.tsx), which a save updates. With a past run open, the run bar still says why, in that same place
// (beside Cancel while the run still runs), and offers nothing omega dev would refuse: no Continue or New run, no Run
// again in its ⋯, and Mod+Enter continues nothing.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useCompareDeepLink, type EntryViewProps } from "../app/EntryView.js";
import { useLoad } from "../app/hooks.js";
import { STUDIO_MENU_ITEMS, STUDIO_PANELS, type MenuContext } from "../app/registry.js";
import { RunDrawerHost, useRunDrawer } from "../app/run-drawer.js";
import { ShortcutsSheet } from "../app/ShortcutsSheet.js";
import { useEntryKeys } from "../app/useEntryKeys.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedReason } from "../connection/caller-may.js";
import { useDevState } from "../drift/DevEvents.js";
import { OlderGraphNote } from "../drift/OlderGraphNote.js";
import { CannotRunBar } from "../failure/CannotRunBar.js";
import { entryLoadProblem, loadProblemWords } from "../failure/load-problem.js";
import type { GraphRoute, PanelTab } from "../router/routes.js";
import { panelFor, withNode, withoutPanel, withTab, stepNodeId } from "../router/selection.js";
import { RunBar } from "../run/RunBar.js";
import { notRunnableReason } from "../run/runnable.js";
import { isRunContinuable, isRunExecuting } from "../run/status.js";
import { useRun } from "../run/useRun.js";
import { NoCheckpointsNote } from "../run-options/NoCheckpointsNote.js";
import { DEFAULT_RUN_OPTIONS, runOptionsNote, runPolicyOf, type RunOptions } from "../run-options/run-options.js";
import { STATELESS_NOTE } from "../input/stateless-words.js";
import { RunMenuFor, runMenuItems } from "../run-options/RunMenu.js";
import { RunOptionsSheet } from "../run-options/RunOptionsSheet.js";
import { keptEntryLabel, lastEntryRead } from "../story/agent-name.js";
import { ThreadsRail } from "../threads/ThreadsRail.js";
import { useReplay, useStarts } from "./replay.js";

/** What one kind of folded entry brings to the shared screen. */
export interface FoldedModel<Item, Fold> {
  setItems(items: readonly Item[]): void;
  at(position: number): Fold;
}

export interface FoldedKind<Item, Fold> {
  readonly kind: string;
  readonly useItems: (runId: string | undefined, follow: number) => { readonly items: readonly Item[]; readonly state: string };
  readonly fold: (items: readonly Item[]) => Fold;
  /** Optional incremental model. Its `at` result must match `fold(items.slice(0, position))`. */
  readonly createModel?: () => FoldedModel<Item, Fold>;
  /** The ids of the fold's nodes in the order the keys step through them. */
  readonly order: (fold: Fold) => readonly string[];
  /** The canvas's words: before a run, once the stream stopped, while it waits, and for a run that sent none. */
  readonly words: { readonly start: string; readonly stopped: string; readonly waiting: string; readonly none: string };
  /** The canvas, the scrubber and a node's panel, as the elements this kind shows. */
  readonly canvas: (fold: Fold, selectedId: string | undefined, onSelect: (id: string) => void, empty: string) => ReactElement;
  readonly scrubber: (
    items: readonly Item[], fold: Fold, position: number, live: boolean, replaying: boolean,
    onScrub: (to: number) => void, onReplay: () => void, onStopReplay: () => void
  ) => ReactElement;
  readonly panel: (
    id: string, fold: Fold, position: number, tab: PanelTab | undefined, selectTab: (tab: PanelTab) => void, close: () => void, runId?: string
  ) => ReactElement;
}

export function FoldedEntryView<Item, Fold>({ route, entryId, navigate, onThreadChange, view }: EntryViewProps & { readonly view: FoldedKind<Item, Fold> }): ReactElement {
  const { runId, xray } = route;
  const threadId = route.kind === "thread" ? route.threadId : undefined;
  const { generation } = useDevState();
  const { connection, epoch } = useConnection();
  const entry = useLoad(`entry:${entryId}:${generation}`, (api) => api.entry(entryId));
  // Before this screen's own read of the entry lands, it goes by the page's last one (the entry screen's, a moment ago:
  // story/agent-name.ts), so nothing is offered, opened or named only to be taken back when it lands.
  const read = entry.state === "ready" ? entry.value : entry.state === "loading" ? lastEntryRead(connection, epoch, entryId) : undefined;
  // An entry the server cannot run is shown and not offered a Run (run/runnable.ts).
  const cannotRun = notRunnableReason(read);
  // Nor is one whose file does not load (omega dev refuses the run): the run bar says so where Run would be.
  const loadProblem = entryLoadProblem(read);
  // A thread, or a run open in it, means the entry ran while its file loaded: its file stopped loading.
  const hadRuns = threadId !== undefined || runId !== undefined;
  const blocked = cannotRun ?? (loadProblem === undefined ? undefined : loadProblemWords(loadProblem.error, loadProblem.module, { hadTurns: hadRuns }).headline);
  const go = useCallback((next: GraphRoute, replace = false) => navigate(next, { replace }), [navigate]);
  const showRun = useCallback((id: string, thread: string | undefined) => navigate(thread === undefined
    ? { kind: "entry", entryId, runId: id, xray }
    : { kind: "thread", threadId: thread, runId: id, xray }), [navigate, entryId, xray]);
  const run = useRun(entryId, runId, showRun);
  const model = run.model;
  const live = model !== undefined && isRunExecuting(model.status);
  // A Continue runs the entry again: read its events again when the run starts executing once more.
  const stream = view.useItems(runId, useStarts(runId, live));
  const [inputOpen, setInputOpen] = useState(runId === undefined);
  const [stateless, setStateless] = useState(false);
  const [help, setHelp] = useState(false);
  const [runOptions, setRunOptions] = useState<RunOptions>(DEFAULT_RUN_OPTIONS);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const drawers = useRunDrawer(runId);
  useCompareDeepLink(route, drawers);
  useEffect(() => { if (runId === undefined) setInputOpen(true); }, [runId, threadId]);
  const count = stream.items.length;
  const replay = useReplay(count);
  const position = replay.at ?? (route.step === undefined || route.step > count ? count : route.step);
  const incremental = useMemo(() => view.createModel?.(), [view]);
  incremental?.setItems(stream.items);
  const shown = useMemo(
    () => incremental === undefined ? view.fold(stream.items.slice(0, position)) : incremental.at(position),
    [incremental, view, stream.items, position],
  );
  const selection = panelFor(route, { hasRun: runId !== undefined, readOnly: blocked !== undefined, inputOpen, stepCount: 0 });
  const scrub = (to: number) => {
    replay.stop();
    const at = Math.max(1, Math.min(count, to));
    go({ ...route, step: at >= count ? undefined : at }, true);
  };
  const selectNode = useCallback((nodeId: string) => navigate(withNode(route, nodeId)), [navigate, route]);
  const closePanel = () => { if (selection?.kind === "input") setInputOpen(false); else go(withoutPanel(route)); };
  const startRun = (input: unknown) => {
    setInputOpen(false);
    run.start(input, stateless ? { kind: "stateless" } : threadId === undefined ? { kind: "new-thread" } : { kind: "thread", threadId },
      { policy: runPolicyOf(runOptions) });
  };
  const newRun = () => {
    navigate(threadId === undefined ? { kind: "entry", entryId, runId: undefined, xray } : { kind: "thread", threadId, runId: undefined, xray });
    setInputOpen(true);
  };
  const menuContext: MenuContext = {
    run: model, openDrawer: drawers.openDrawer, openRunOptions: () => setOptionsOpen(true), runAgain: () => run.runAgain(runPolicyOf(runOptions))
  };
  const runNote = [stateless ? STATELESS_NOTE : undefined, runOptionsNote(runOptions)]
    .filter((part): part is string => part !== undefined).join(" ") || undefined;
  const order = view.order(shown);
  const stopReplay = replay.stop;
  const latestRunId = useRef(runId);
  useEffect(() => { if (latestRunId.current !== runId) { latestRunId.current = runId; stopReplay(); } }, [runId, stopReplay]);
  useEntryKeys({
    primary: () => {
      if (model !== undefined && isRunContinuable(model.status) && blocked === undefined) { if (!run.busy) run.continueRun(); }
      else if (model === undefined && blocked === undefined) setInputOpen(true);
    },
    cancel: () => { if (model !== undefined && isRunExecuting(model.status)) run.cancel(); },
    step: (move) => { if (count > 0) scrub({ previous: position - 1, next: position + 1, first: 1, last: count }[move]); },
    node: (move) => { const id = stepNodeId(order, route.nodeId, move); if (id !== undefined) selectNode(id); },
    openNode: () => undefined,
    fit: () => undefined,
    escape: () => {
      if (help) setHelp(false);
      else if (optionsOpen) setOptionsOpen(false);
      else if (drawers.open !== undefined) drawers.close();
      else if (selection !== undefined) closePanel();
    },
    help: () => setHelp(true)
  });
  // The run bar names it as the header does: while its file does not load, by its last good label (story/agent-name.ts).
  const title = keptEntryLabel(connection, epoch, entryId, read) ?? entryId;
  // With a run open, why it cannot run stays where the run bar said it before the run (run/RunBar.tsx: one place, with
  // only Cancel beside it while the run still runs). Its ⋯ then offers only what shows something:
  // not Run again or Run options.
  const InputPanel = STUDIO_PANELS.find((item) => item.kind === "input")?.Panel;
  const { words } = view;
  const empty = runId === undefined ? words.start : stream.state === "failed" ? words.stopped
    : live || stream.state === "reading" ? words.waiting : words.none;
  return (
    <div className="workspace" data-testid="entry-view" data-entry-id={entryId} data-entry-kind={view.kind} data-thread-id={threadId ?? ""}>
      <ThreadsRail entryId={entryId} currentThreadId={threadId} currentRunId={runId} refresh={`${runId ?? ""}:${model?.status ?? ""}`}
        stateless={stateless} setStateless={setStateless} navigate={navigate} onChange={onThreadChange} />
      <div className="main">
        <RunBar notRunnable={blocked}
          title={title} run={model} gone={run.gone} inputOpen={selection?.kind === "input"} busy={run.busy}
          reconnecting={run.reconnecting} problem={run.problem} onOpenInput={() => { go(withoutPanel(route)); setInputOpen(true); }}
          onCancel={run.cancel} onContinue={run.continueRun} onNewRun={newRun}
          note={<><OlderGraphNote runId={runId} status={model?.status} /><NoCheckpointsNote run={model} /></>}
          menu={<RunMenuFor items={runMenuItems(STUDIO_MENU_ITEMS, blocked !== undefined)} context={menuContext}
            queueRefused={refusedReason(connection.info, "queues:add")} />}
        />
        {runId === undefined && loadProblem !== undefined ? (
          // In the canvas's frame (the map's own when it cannot be read: graph/map.css), not the words before a run.
          <div className="canvas map-problem" data-testid="canvas-cannot-run">
            <CannotRunBar load={loadProblem} reason={undefined} hadTurns={hadRuns} canRetry={false} action="Run" />
          </div>
        ) : view.canvas(shown, route.nodeId, selectNode, empty)}
        {view.scrubber(stream.items, shown, position, live || (stream.state === "reading" && count === 0), replay.at !== undefined, scrub,
          () => { go({ ...route, step: undefined }, true); replay.start(); }, replay.stop)}
        <RunDrawerHost control={drawers} entryId={entryId} runId={runId} threadId={threadId} run={model} />
      </div>
      {selection?.kind === "input" && InputPanel !== undefined && (
        <InputPanel selection={selection} entryId={entryId} graph={undefined} runId={runId} run={model} stepIndex={undefined} tab={route.tab}
          selectTab={(tab) => go(withTab(route, tab))} readOnly={blocked !== undefined} onRun={startRun} runNote={runNote} close={closePanel} />
      )}
      {selection?.kind === "node" && view.panel(selection.nodeId, shown, position, route.tab, (tab) => go(withTab(route, tab)), closePanel, runId)}
      {help && <ShortcutsSheet close={() => setHelp(false)} />}
      {optionsOpen && (
        <RunOptionsSheet value={runOptions} close={() => setOptionsOpen(false)} onDone={(next) => { setRunOptions(next); setOptionsOpen(false); }} />
      )}
    </div>
  );
}
