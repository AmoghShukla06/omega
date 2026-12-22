// The page: the header, then Home, an agent's workspace or a conversation (which shows its agent), with the
// reconnect page in place of (or over) them. No project view renders before the server answers GET info with this
// page's key; before that the reconnect page stands alone, with no header. Once a view was shown and the page cannot
// act (omega dev stopped, or the key is old), no control is shown anywhere, not even a greyed one (calm rule 5): Home keeps its words without its actions, and a workspace is kept but hidden, so it
// comes back as it was once the page is connected again. When
// only the browser lost its network, the view stays shown and usable under a "Connection lost. Reconnecting…" notice.

import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { ModelGateContext, useModelGate } from "../add-model/useModelGate.js";
import { ReconnectView } from "../connection/ReconnectView.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { reconnectLook } from "../connection/reconnect-copy.js";
import { DevStatus } from "../drift/DevStatus.js";
import { ChangesStatus } from "../changes/ChangesStatus.js";
import { useProject } from "../changes/ProjectProvider.js";
import { conversationTitle, workspaceName } from "../home/conversation-title.js";
import { titleRunOf } from "../threads/title-run.js";
import { useFirstInputs } from "../home/first-inputs.js";
import { turnsOf } from "../story/turn-model.js";
import { HomeScreen } from "../home/HomeScreen.js";
import { LazyProjectScreen, LazyProjectsScreen } from "../projects/ProjectScreens.js";
import { LazyRunsScreen } from "../runs/registrations.js";
import { useRoute } from "../router/useRoute.js";
import { useScreen } from "../router/useScreen.js";
import { useTheme } from "../theme/theme.js";
import { EntryScreen } from "./entry-screen-chunk.js";
import { DeployAction } from "./DeployAction.js";
import { DeployMenu } from "./DeployMenu.js";
import { DeploymentStopReader } from "../deployment/DeploymentStopNotice.js";
import { StopAction } from "./StopAction.js";
import { SchedulesAction } from "../schedules/SchedulesAction.js";
import { MonitorAction } from "../monitor/MonitorAction.js";
import { Header } from "./Header.js";
import { lazyChunk } from "./lazy-chunk.js";
import { pageTitle } from "./page-title.js";
import { crumbRun, crumbTurn } from "./turn-crumb.js";
import { HeaderSlotContext } from "./header-slot.js";
import { useBootShellRelease } from "./boot-shell.js";
import { visibleModal } from "./read-lifetime.js";
import { isEmbedded } from "../connection/embed.js";
import { studioTelemetry } from "../telemetry/client.js";
import { bucketEntryCount } from "../telemetry/scrub.js";

// The shown branch's name is read in its own chunk (the branch reads stay out of the initial load).
const RunName = lazyChunk(() => import("./RunName.js").then((found) => found.RunName));
// In-product help, orientation and shortcuts load on demand so they add nothing to the initial bundle.
const LazyHelpSheet = lazy(() => import("./HelpSheet.js").then((found) => ({ default: found.HelpSheet })));

export function App(): ReactElement {
  const { connection, gate, offerRefused } = useConnection();
  const [route, navigate] = useRoute();
  const [threadVersion, setThreadVersion] = useState(0);
  const screen = useScreen(route, threadVersion);
  const theme = useTheme();
  const models = useModelGate();
  const [seen, setSeen] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const openHelp = useCallback(() => {
    setHelpOpen(true);
    studioTelemetry.capture("studio_feature_used", { feature: "help_sheet", action: "open" });
  }, []);
  const toggleHelp = useCallback(() => setHelpOpen((open) => {
    const next = !open;
    if (next) studioTelemetry.capture("studio_feature_used", { feature: "help_sheet", action: "open" });
    return next;
  }), []);
  const cycleTheme = useCallback(() => {
    theme.cycle();
    studioTelemetry.capture("studio_feature_used", { feature: "theme_toggle", action: "toggle" });
  }, [theme]);
  const closeHelp = useCallback(() => setHelpOpen(false), []);
  // "N waiting for you": the decisions that wait across runs, kept current by the project change stream.
  const { decisions, project: changes } = useProject();
  const waiting = decisions.length;
  const ready = gate.kind === "ready";
  useEffect(() => { if (ready) setSeen(true); }, [ready]);
  const openedTracked = useRef(false);
  const previousView = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!ready || openedTracked.current) return;
    openedTracked.current = true;
    const conn = connection as { requestJson?: (path: string, init?: RequestInit) => Promise<Response> };
    if (typeof conn.requestJson === "function") {
      studioTelemetry.setTransport({ requestJson: (path, init) => conn.requestJson!(path, init) });
    }
    const serverName = connection.info?.server?.name;
    const serverMode = serverName === "omega serve" ? "serve" : serverName === "omega dev" ? "dev" : "unknown";
    const entryCount = typeof connection.info?.project?.entries === "number" ? connection.info.project.entries : 0;
    void studioTelemetry.syncStatus().then(() => {
      studioTelemetry.capture("studio_opened", {
        server_mode: serverMode,
        embedded: isEmbedded(),
        theme: theme.choice,
        entry_count_bucket: bucketEntryCount(entryCount)
      });
    });
  }, [ready, connection, theme.choice]);
  useEffect(() => {
    if (!seen) return;
    const currentView = screen.kind === "graph" ? (screen.route.view === "trace" ? "trace" : "entry") : screen.kind;
    const prev = previousView.current;
    if (prev !== undefined && prev !== currentView) {
      studioTelemetry.capture("studio_view_changed", { from_view: prev, to_view: currentView });
    }
    previousView.current = currentView;
  }, [seen, screen]);
  // The words in place of a conversation take the boot shell away on their first paint; Home and an agent do so themselves.
  useBootShellRelease(seen && (screen.kind === "loading" || screen.kind === "missing"));
  // A card over the page is modal: the header and the view behind it are inert, so focus stays in the card. Under the
  // stopped banner they are not: their words stay readable (and read aloud), and the view has no controls to press.
  const look = reconnectLook(gate.kind, seen);
  const offline = look === "offline";
  const modal = seen && look === "card";
  const away = seen && !ready && !offline;
  // The project's name stays in the header while omega dev is away (the banner says so); it comes from the last info.
  const [project, setProject] = useState<string | undefined>();
  const named = connection.info?.project.name;
  useEffect(() => { if (named !== undefined) setProject(named); }, [named]);
  // A deleted thread's screen still names its entry; never the thread. The header names the entry by its label, once
  // the workspace has read it (never by its id).
  const entryId = screen.kind === "graph" || screen.kind === "missing" ? screen.entryId : undefined;
  const [entryLabel, setEntryLabel] = useState<{ readonly id: string; readonly label: string } | undefined>();
  const entry = entryId === undefined ? undefined : { id: entryId, label: entryLabel?.id === entryId ? entryLabel.label : undefined };
  // Schedules on a page omega serve or omega dev serves: both serve the cron routes and fire their crons (README); an
  // unnamed server is not guessed.
  const server = connection.info?.server?.name;
  const listsSchedules = server === "omega serve" || server === "omega dev";
  const nameEntry = useCallback((id: string, label: string) => setEntryLabel({ id, label }), []);
  const bumpThreads = useCallback(() => setThreadVersion((count) => count + 1), []);
  // The conversation as the change stream last told it (renamed elsewhere too; a deleted one is not shown), by the name
  // its thread list beside it uses ("Thread N" included); one named by its id is titled by its first input instead, and
  // has no crumb until that is read (calm rule 9: never an id).
  const shown = screen.kind === "graph" && screen.thread !== undefined ? changes.threads[screen.thread.id] ?? screen.thread : undefined;
  const listed = shown === undefined ? undefined : workspaceName(shown);
  // Its first turn's input as the branch shown reads it, else as its newest branch (threads/title-run.ts): a fork of a fork
  // is named by the input it ran with, as the rail beside it names it.
  const firstRun = shown !== undefined && listed === undefined ? titleRunOf(shown.runs, screen.kind === "graph" && screen.route.kind === "thread" ? screen.route.runId : undefined) : undefined;
  const inputs = useFirstInputs(firstRun === undefined ? [] : [firstRun]);
  const thread = listed ?? (shown === undefined ? undefined : conversationTitle(shown, firstRun === undefined ? undefined : inputs.get(firstRun) ?? undefined));
  // The branch shown (a fork or replay of a turn with branches), by the name the branch switcher gives it; the URL names
  // it by its run= id. The tab's title says the same places as the crumbs.
  const shownRun = screen.kind === "graph" && screen.route.kind === "thread" ? screen.route.runId : undefined;
  const [runNamed, setRunNamed] = useState<{ readonly key: string; readonly name: string | undefined }>();
  const nameRun = useCallback((threadId: string, runId: string | undefined, name: string | undefined) => setRunNamed({ key: `${threadId}\n${runId ?? ""}`, name }), []);
  const run = thread !== undefined && shown !== undefined && runNamed?.key === `${shown.id}\n${shownRun ?? ""}` ? runNamed.name : undefined;
  // The turn shown, once the conversation has more than one, so the crumb follows a second run: "Turn 2 beta" (its
  // number and the input of the version shown), the run in the address or else the latest turn, as the story shows.
  const turns = shown === undefined ? [] : turnsOf(shown.runs.map((item) => ({ id: item.id, createdMs: Number.NaN, parentRunId: item.parentRunId, relation: item.relation })));
  const shownTurn = crumbTurn(turns, shownRun);
  // Named by the input of the version shown (a fork's edited input), not by the turn's first question.
  const turnRun = crumbRun(turns, shownRun);
  const turnInputs = useFirstInputs(turnRun === undefined ? [] : [turnRun]);
  const turnInput = turnRun === undefined ? undefined : turnInputs.get(turnRun) ?? undefined;
  const turn = thread === undefined || shownTurn === undefined ? undefined : turnInput === undefined ? `Turn ${shownTurn.number}` : `Turn ${shownTurn.number} ${turnInput}`;
  const title = pageTitle({ run, thread, entry: entry?.label, project });
  useEffect(() => { if (typeof document !== "undefined") document.title = title; }, [title]);
  // Global `?` shortcut opens Help from any Studio screen (Home, Projects, Runs, or an agent workspace),
  // except while typing in an input, while disconnected/stopped, or when the view is inert / another modal holds focus.
  useEffect(() => {
    if (!seen || !ready || modal || typeof window === "undefined") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.key !== "?") return;
      if (typeof document !== "undefined" && (document.activeElement?.closest('[aria-modal="true"]') || visibleModal() || document.querySelector(".view[inert]") !== null)) return;
      const target = event.target as { closest?: (selector: string) => unknown } | null;
      if (target !== null && typeof target.closest === "function" && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null) return;
      event.preventDefault();
      setHelpOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [seen, ready, modal]);
  return (
    <div className="studio" data-testid="studio" data-gate={gate.kind} data-banner={seen && (offline || look === "banner" || (ready && offerRefused !== undefined))}>
      {shown !== undefined && <RunName entryId={entryId} threadId={shown.id} runId={shownRun} refresh={shown.runs.map((item) => item.id).join("\n")} onName={nameRun} />}
      {seen && (
        <Header project={project} entry={entry} thread={thread} turn={turn} run={run} waiting={ready ? waiting : 0} live={ready} inert={modal} slot={setSlot}
          theme={theme.choice} onTheme={cycleTheme} onHelp={toggleHelp} status={ready ? <><ChangesStatus /><DevStatus /><DeployAction />{entry !== undefined && <DeployMenu />}
            {screen.kind === "graph" && <StopAction />}{listsSchedules && <SchedulesAction />}<MonitorAction /></> : offline ? undefined : <ChangesStatus held />} />
      )}
      {/* Right after the header, so connection notices are read and tabbed to before the view. */}
      <ReconnectView overlay={seen} />
      {/* Notices (a link's key: KeyLinkPrompt.tsx) in the page's flow under the header and a connection row: they push the page down, covering nothing. */}
      <div className="notices" id="studio-notices" />
      {/* The stop state behind the stopped notice where runs start (Home, chat, run composers). */}
      {ready && <DeploymentStopReader />}
      {seen && (
        <HeaderSlotContext.Provider value={slot}>
        <ModelGateContext.Provider value={models.gate}>
        <div className="view" data-away={away} hidden={away && screen.kind !== "home"} {...(modal ? { inert: "", "aria-hidden": true } : {})}>
          {screen.kind === "home" && <HomeScreen navigate={navigate} beforeSend={models.gate.beforeSend} onHelp={openHelp} />}
          {screen.kind === "projects" && <LazyProjectsScreen navigate={navigate} />}
          {screen.kind === "project" && <LazyProjectScreen key={screen.projectId} projectId={screen.projectId} navigate={navigate} />}
          {screen.kind === "runs" && <LazyRunsScreen navigate={navigate} {...(screen.project === undefined ? {} : { project: screen.project })} {...(screen.status === undefined ? {} : { status: screen.status })} />}
          {screen.kind === "graph" && (
            <EntryScreen key={screen.entryId} route={screen.route} entryId={screen.entryId} navigate={navigate} theme={theme.resolved}
              onThreadChange={bumpThreads} onEntry={nameEntry} onHelp={openHelp} />
          )}
          {screen.kind === "loading" && (
            <main className="home" aria-busy="true"><h1 className="sr-only">Chat</h1><p className="muted">Opening the chat…</p></main>
          )}
          {screen.kind === "missing" && (
            <main className="home" data-testid="screen-missing" data-deleted={screen.deleted === true}>
              <h1 className="sr-only">{screen.deleted === true ? "Deleted chat" : "Not found"}</h1>
              <p className={screen.deleted === true ? undefined : "problem"} role={screen.deleted === true ? "status" : "alert"}>{screen.message}</p>
              <p className="missing-links">
                {screen.entryId !== undefined && <a href={`#/e/${encodeURIComponent(screen.entryId)}`} data-testid="missing-entry">Open {entry?.label ?? "the agent"}</a>}
                <a href="#/">Back to Home</a>
              </p>
            </main>
          )}
        </div>
        </ModelGateContext.Provider>
        </HeaderSlotContext.Provider>
      )}
      {away && screen.kind !== "home" && !modal && (
        <main className="away-view" data-testid="away-view">
          <h1 className="sr-only">{thread ?? entry?.label ?? "Studio"}</h1>
          <p className="muted">This view shows again once the page is connected to omega dev.</p>
        </main>
      )}
      {ready && models.sheet}
      {seen && helpOpen && <Suspense fallback={null}><LazyHelpSheet close={closeHelp} /></Suspense>}
    </div>
  );
}
