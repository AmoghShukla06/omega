// An agent entry in Chat (UX spec §4.13): the threads rail, then one column: the chat bar (the agent,
// Chat | Graph, and ⋯ with "Show tool calls"), the transcript (centred, at most 760 px), and the composer.
// The URL's `run` is the reply the transcript ends at, so a link, the rail's runs, and back and forward all
// move between branches. Tool calls are hidden until asked for; that choice is the viewer's own. While the agent's file
// does not load, the composer's place is the workflow screen's cause card (failure/CannotRunBar.tsx): the file, the
// error by line and what brings Send back, never a missing createOmega export.
// A reply whose run started subagents shows their chip: it opens the Subagents drawer over the chat for that run
// (app/run-drawer.tsx; Enter on it, also with the panel open, puts focus on the first row). ⋯ offers Subagents first, and Alt+S (from the message box too) does the same: both open the
// conversation's Subagents panel, every turn's subagents grouped by turn, latest first, focus on the latest turn that
// has some. A link with `subagent=<session>` opens the run's drawer at that session. An open drawer stays open across a
// send (it closes when the conversation changes). Esc closes it and gives focus back to what opened it; from the
// message box, focus stays in the box. Below 600 px the conversations rail closes once a conversation is chosen. While a drawer is open the workspace says which (`data-drawer`): from 1200 px the chat column gives up the
// drawer's width, so the transcript, the message box and Send stay clear of it. Below 600 px the chat bar is two rows
// (the agent, Chat | Graph, ⋯; then the Run settings summary row, which opens the assistant, model and project as a sheet,
// presets/RunSettingsBar.tsx); the reasoning effort sits in that sheet, under the three choices, so the fixed bar stays two
// rows; where the reply was recorded shows under the transcript. Which assistant a reply ran with is on its meta line. ⋯ > Subagents
// reads "Subagents · 1 running" while subagents run (the shown run and the latest replies are read for it). A turn's
// panel (its chip) follows a newer turn shown since it opened, once that turn starts a spawn. Alt+S with nothing to open
// says "No subagents in this conversation" for 3 s. ⋯ > "Show more choices" also shows or hides a row under the two with
// the reasoning effort.

import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioChatAgentMessage, StudioReasoningEffort } from "@omega/studio-protocol/client";
import { useModelGateContext } from "../add-model/useModelGate.js";
import type { EntryViewProps } from "../app/EntryView.js";
import { useMediaQuery } from "../app/hooks.js";
import { RunDrawerHost, useRunDrawer, useRunDrawerEscape } from "../app/run-drawer.js";
import { SUBAGENTS_DRAWER, useSubagentDeepLink } from "../app/subagent-link.js";
import { CONVERSATION_SUBAGENTS_DRAWER, ConversationSubagentsDrawer } from "../subagents/subagents-menu.js";
import { useWaiting } from "../changes/ProjectProvider.js";
import { useCallerRefusal } from "../connection/caller-may.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { CannotRunBar } from "../failure/CannotRunBar.js";
import type { EntryLoadProblem } from "../failure/load-problem.js";
import { ThreadsRail } from "../threads/ThreadsRail.js";
import { ChatAsk, ChatSpawnDecided, decidedSpawnAsk, pendingAsk } from "./ChatAsk.js";
import { hasAsks, useAgentNames } from "./ChatAskState.js";
import { ChatToolDecided, decidedToolAsk } from "./ChatToolDecided.js";
import { collectMessageText, type CollectableAsk } from "./chat-asks.js";
import { crossTurnCollects, isAnswering, isReplyUnderWay, withLiveReply } from "./chat-model.js";
import { askCollectedLater } from "../threads/turn-subagents.js";
import { ChatMenu } from "./ChatMenu.js";
import { askHistory } from "../app/history-ask.js";
import { ChatSubagents, SubagentsRunningReader } from "../subagents/subagent-chip-loader.js";
import { WAITING_FOCUS } from "../subagents/subagent-pending-asks.js";
import { FreshNote } from "./FreshNote.js";
import { useSubagentsShortcut } from "../subagents/subagent-shortcut.js";
import { Composer, type ComposerDraft } from "./Composer.js";
import { ModeToggle } from "./ModeToggle.js";
import { Transcript } from "./Transcript.js";
import { useChat } from "./useChat.js";
import { useGraphRuns } from "./useGraphRuns.js";
import { isDecidedRequestOf, useDecidedRequests } from "./decided-requests.js";
import { assistantModel } from "../presets/assistant-words.js";
import { RunSettingsBar } from "../presets/RunSettingsBar.js";
import { runBlocked } from "../presets/required-context.js";
import { ReasoningEffortPicker } from "../run-options/ReasoningEffortPicker.js";
import { sendsReasoningEffort } from "../run-options/run-options.js";
import { useChatProject } from "../projects/project-choice-store.js";
import { LazyRunProjectLink } from "../projects/ProjectScreens.js";
import { RanWith } from "../presets/RanWith.js";
import { useModelChoice } from "../presets/useModelChoice.js";
import { usePresets } from "../presets/usePresets.js";

export interface ChatViewProps extends EntryViewProps {
  readonly title: string;
  /** The server can run this agent (its module exports an app). */
  readonly runnable: boolean;
  readonly onGraph: () => void;
  /** Harness sessions have no public fork API; never offer an edit/retry that changes their history. */
  readonly appendOnly?: boolean;
  /** The agent's load error and the module it comes from, while its file does not load (it cannot run then). */
  readonly load?: EntryLoadProblem | undefined;
  /** Shown in the transcript's place: why the URL's run is not shown here (an asked run, app/asked-run.tsx). */
}

const TOOL_CALLS_KEY = "omega-studio-chat-tool-calls";
/** At this width and below the chat bar is two rows and the rest of its choices sit in the Run settings sheet (chat.css and presets.css, the same width). */
const PHONE_QUERY = "(max-width: 599px)";
/** Below this width the conversations list lies over the chat (threads.css), so a pick gives the chat its screen back. */
const RAIL_OVERLAY_QUERY = "(max-width: 1099px)";
/** The conversation ("" for none) a pick from the list over the chat opened: the chat shown for it takes keyboard focus. */
let pickedFor: string | undefined;

export function ChatView({ route, entryId, navigate, onThreadChange, title, runnable, onGraph, appendOnly = false, load }: ChatViewProps): ReactElement {
  const threadId = route.kind === "thread" ? route.threadId : undefined;
  const open = useCallback((thread: string, runId: string) => navigate({ kind: "thread", threadId: thread, runId, xray: 0 }), [navigate]);
  const presets = usePresets(entryId);
  const model = useModelChoice(entryId);
  // The reasoning effort, as Graph's Run settings offer it: only where the run's model sends one (an `openai:` model).
  const reasoning = sendsReasoningEffort(model.chosen,
    presets.catalog?.options.agents.filter((option) => !option.inline).map((option) => option.model) ?? [],
    presets.catalog?.options.agents.filter((option) => option.inline).map((option) => option.model) ?? []);
  const [effort, setEffort] = useState<StudioReasoningEffort | undefined>();
  // Opening a conversation shows the project its latest run went to (the reply it opens at); a new one starts with the kept choice.
  const [openedAt, setOpenedAt] = useState<string>();
  const [project, setProject] = useChatProject(entryId, threadId, openedAt);
  // An assistant that sets the model decides it: the model choice is not sent beside it.
  const chat = useChat(entryId, threadId, route.runId, open, presets.ref, assistantModel(presets.chosen, presets.version) === undefined ? model.chosen : undefined,
    reasoning ? effort : undefined, project);
  const { connection } = useConnection();
  const capabilities = connection.info?.capabilities;
  // Historical transcripts are readable even if no agent loaded. Keep the inference for older servers with chat.
  const captureOff = capabilities?.includes("content-lane-off") === true ||
    (capabilities?.includes("chat") === true && !capabilities.includes("call-try"));
  // A run started in Graph is no reply of the chat: the address drops it (the thread's own chat shows) and a note leads back to it.
  const graphRun = chat.graphRun;
  useEffect(() => {
    if (graphRun !== undefined && threadId !== undefined && route.runId === graphRun) navigate({ kind: "thread", threadId, runId: undefined, xray: 0 }, { replace: true });
  }, [graphRun, threadId, route.runId, navigate]);
  // A run opened from Graph that is no reply stays the run shown (the rail marks it) until the chat moves on: another turn is
  // sent or picked, or another conversation opens.
  const [fromGraph, setFromGraph] = useState<{ readonly thread: string; readonly run: string; readonly leaf: string | undefined } | undefined>();
  const leaf = chat.view?.leaf ?? undefined;
  const viewed = chat.view?.threadId === threadId ? leaf : undefined;
  useEffect(() => setOpenedAt(viewed ?? undefined), [viewed]);
  useEffect(() => {
    // The leaf is taken once this thread's own view is read, so the first read after the run opens does not drop the mark.
    if (graphRun !== undefined && threadId !== undefined) setFromGraph((now) => (now?.run === graphRun && now.thread === threadId && (now.leaf !== undefined || viewed === undefined) ? now : { thread: threadId, run: graphRun, leaf: viewed }));
    else setFromGraph(undefined);
  }, [graphRun, threadId, viewed]);
  const keptGraphRun = fromGraph !== undefined && fromGraph.thread === threadId && fromGraph.leaf === leaf ? fromGraph.run : undefined;
  const openInGraph = () => { if (graphRun !== undefined && threadId !== undefined) navigate({ kind: "thread", threadId, runId: graphRun, view: "graph", xray: 0 }); };
  // The thread's other runs: one started in Graph with no message sits in the transcript at its place in thread order.
  const inGraph = useGraphRuns(threadId, `${chat.view?.leaf ?? ""}:${chat.view?.activeRunId ?? ""}`, chat.view?.threadId === threadId ? chat.view?.transcript : undefined);
  const openGraphRun = (runId: string) => { if (threadId !== undefined) navigate({ kind: "thread", threadId, runId, view: "graph", xray: 0 }); };
  // The chat's checkpoint History opens beside its map in Graph, at the reply shown (an Observed execution view has no map).
  const openHistory = !appendOnly && threadId !== undefined && shownLeafOf(chat.view, threadId) !== undefined ? () => {
    const runId = route.runId ?? shownLeafOf(chat.view, threadId);
    askHistory(threadId, runId);
    navigate({ kind: "thread", threadId, runId, view: "graph", xray: 0 });
  } : undefined;
  // A conversation picked from the list that lies over the chat closes it; keyboard focus goes to the conversation opened.
  const railOverlays = useMediaQuery(RAIL_OVERLAY_QUERY);
  const main = useRef<HTMLDivElement>(null);
  // Another conversation shows "Opening the conversation…" first, so this view mounts again: focus waits for the route.
  const pick = useCallback<typeof navigate>((...args) => {
    const [to] = args;
    pickedFor = railOverlays && (to.kind !== "thread" || to.view !== "graph") ? (to.kind === "thread" ? to.threadId : "") : undefined;
    navigate(...args);
  }, [navigate, railOverlays]);
  useEffect(() => {
    if (pickedFor !== (threadId ?? "")) return;
    pickedFor = undefined;
    main.current?.querySelector<HTMLElement>('[data-testid="chat-transcript"]')?.focus({ preventScroll: true });
  }, [threadId, route.runId]);
  const [showTools, setShowTools] = useState(readToolCalls);
  const toggleTools = () => setShowTools((value) => { writeToolCalls(!value); return !value; });
  const answering = isAnswering(chat.view, chat.live);
  // Collect waits on any reply under way, including one a send started that the last view read does not name.
  const collectBusy = isReplyUnderWay(chat.view, chat.live) || chat.sending;
  const messages = withLiveReply(chat.view?.transcript ?? [], chat.live);
  // An earlier turn's ask the live reply collected: the conversation list reads that turn again, once per turn named.
  const collectedFrom = crossTurnCollects(chat.view?.transcript ?? [], chat.live).join("\n");
  useEffect(() => { if (collectedFrom !== "") askCollectedLater(collectedFrom.split("\n")); }, [collectedFrom]);
  const lastMessage = messages.at(-1);
  // Who a reply's asks name before their outcomes do: the project's agents, read once a reply has asked one.
  const agentNames = useAgentNames(hasAsks(messages, chat.live?.tools));
  const harnessWaiting = appendOnly && lastMessage?.role === "agent" && lastMessage.status === "waiting";
  // A decision resumes the run: a caller whose list refuses running is asked for none (interrupts/decision-refused.ts).
  const decisionRefused = useCallerRefusal("run");
  const composer = useRef<ComposerDraft>(null);
  const draftQuestion = runnable && load === undefined && !harnessWaiting ? (question: string) => composer.current?.fill(question) : undefined;
  // An ordinary agent's tool call that waits for a person is decided here, on its card: the ask of the reply shown, the
  // URL's run, else the leaf of this thread's chat view; never the thread's active run, which may be another branch's
  // (UX audit chat-1).
  const waiting = useWaiting();
  const shownLeaf = chat.view?.threadId === threadId ? chat.view?.leaf : undefined;
  // Only once the reply the URL names is the one on screen: while its read is in flight (or failed) the transcript still
  // shows another, so there is no card then, neither the URL run's ask nor the shown one's.
  const aligned = shownLeaf !== undefined && (route.runId === undefined || route.runId === shownLeaf);
  const ask = appendOnly || !aligned ? undefined : pendingAsk(waiting.decisions, waiting.known, threadId, route.runId, shownLeaf);
  // A spawn's ask a person rejected keeps its decided card on the reply shown once the change stream has it as decided.
  const rejectedSpawn = appendOnly || !aligned || ask !== undefined ? undefined : decidedSpawnAsk(waiting.known ?? {}, threadId, route.runId ?? shownLeaf);
  // A tool call approved with edited arguments keeps a decided card with the arguments it runs with, and how it goes.
  const editedCall = appendOnly || !aligned || ask !== undefined || rejectedSpawn !== undefined ? undefined
    : decidedToolAsk(waiting.known ?? {}, threadId, route.runId ?? shownLeaf);
  // Each tool row reads its call's decided interrupt, when the change stream has it, else as read for its run
  // when the row opened with no arguments to show (a tab opened after the decision holds only pending requests).
  const decidedRequests = useDecidedRequests();
  const reviewOf = (runId: string, callId: string) =>
    Object.values(waiting.known ?? {}).find((item) => isDecidedRequestOf(item, runId, callId)) ?? decidedRequests.of(runId, callId);
  // A message first asks whether the agent's model has a key (Add a model, §6.16); a stopped sheet sends nothing and the
  // box keeps the message. A check that could not be made never blocks the message.
  const modelGate = useModelGateContext();
  const send = (message: string): Promise<boolean> => modelGate.beforeSend === undefined ? chat.send(message)
    : modelGate.beforeSend({ id: entryId, label: title }).then((go) => (go ? chat.send(message) : false), () => chat.send(message));
  // A stopped ask's Collect sends the collection message through the same gate, in this thread; only where the
  // transcript can be written to, and disabled while a turn is being sent or answered.
  const collect = runnable && !appendOnly && load === undefined && !harnessWaiting
    ? (stopped: CollectableAsk) => { if (!collectBusy) void send(collectMessageText(stopped.askId, stopped.agentName)); }
    : undefined;
  const choose = (leaf: string) => { if (threadId !== undefined) navigate({ kind: "thread", threadId, runId: leaf, xray: 0 }); };
  // The run's Subagents drawer (a reply's chip, a `subagent=` link) and the conversation's (⋯, Alt+S). A send moves the
  // URL's run: an open drawer stays; another conversation closes it.
  const drawers = useRunDrawer(threadId ?? route.runId);
  useRunDrawerEscape(drawers);
  useSubagentDeepLink({ route, runId: route.runId, drawers, navigate });
  const shownRun = route.runId ?? shownLeaf ?? undefined;
  const openSubagents = (runId: string, focus?: string) => {
    const again = (focus === undefined || focus === WAITING_FOCUS) && drawers.open?.id === SUBAGENTS_DRAWER && drawers.open.runId === runId;
    drawers.openDrawer(SUBAGENTS_DRAWER, focus, runId);
    // A panel already open for this run takes focus back to its first row, or to the waiting card (opening it again moves nothing).
    if (again) document.querySelector<HTMLElement>(`[data-testid="subagents-drawer"] ${focus === undefined ? '[role="treeitem"]' : '[data-testid="decision"]'}`)?.focus();
  };
  // Without a conversation (a single reply), the reply's own drawer.
  const replied = messages.some((message) => message.role === "agent" && message.runId !== "");
  const openConversationSubagents = threadId !== undefined && replied ? () => drawers.openDrawer(CONVERSATION_SUBAGENTS_DRAWER)
    : shownRun === undefined ? undefined : () => openSubagents(shownRun);
  useSubagentsShortcut(openConversationSubagents);
  // The ⋯ menu's running count reads the shown run and the conversation's latest replies (subagents-menu.ts).
  const [subagentsRunning, setSubagentsRunning] = useState(0);
  const readRuns = [...new Set([...(shownRun === undefined ? [] : [shownRun]),
    ...messages.flatMap((message) => (message.role === "agent" && message.runId !== "" ? [message.runId] : [])).slice(-RUNNING_READ_TURNS)])];
  const runStatuses: Record<string, string | undefined> = {};
  for (const message of messages) if (message.role === "agent" && message.runId !== "") runStatuses[message.runId] = message.status;
  const phone = useMediaQuery(PHONE_QUERY);
  // Run settings (the assistant, the model and the project for the next message) sit in the bar at every width; on a phone
  // they are one summary row, the bar's second, that opens them as a sheet. Which assistant a reply ran with is said once,
  // on the reply's own meta line (Transcript). Where the reply on screen was recorded and the effort follow the choices in a
  // wider window; on a phone "Ran with …" for the reply on screen and the effort sit in that sheet, so the bar stays two rows, and
  // "Recorded in" shows under the transcript.
  const moreChoices = runnable && !appendOnly
    ? (
      <>
        {phone && <RanWith entryId={entryId} entryName={title} runId={shownLeaf ?? undefined} />}
        {shownLeaf != null && !phone && <LazyRunProjectLink runId={shownLeaf} label="Recorded in" />}
        <ReasoningEffortPicker id={`chat-effort-${entryId}`} shown={reasoning} value={effort} onChange={setEffort} />
      </>
    )
    : null;
  const choices = runnable && !appendOnly
    ? <RunSettingsBar entryId={entryId} entryName={title} threadId={threadId} project={project} onProject={setProject} {...(phone ? { more: moreChoices } : {})} />
    : null;
  // On a phone ⋯ > "Show more choices" also shows a row under the bar's two with the reasoning effort. ⋯ offers it only while
  // the model has an effort to pick: an item that opens an empty row is a dead end. Where the reply on screen was recorded is
  // said once, under the transcript, not a second time in this row.
  const [runSettingsShown, setRunSettingsShown] = useState(false);
  const moreOffered = phone && runnable && !appendOnly && reasoning;
  return (
    <div className="workspace chat-workspace" data-testid="chat-view" data-entry-id={entryId} data-thread-id={threadId ?? ""}
      data-answering={answering} data-leaf={chat.view?.leaf ?? ""} data-drawer={drawers.open?.id ?? ""}>
      <ThreadsRail entryId={entryId} currentThreadId={threadId} currentRunId={route.runId ?? keptGraphRun ?? leaf}
        refresh={`${chat.view?.leaf ?? ""}:${chat.view?.activeRunId ?? ""}`} stateless={false}
        navigate={pick} onChange={onThreadChange} openWhenWide {...(phone || railOverlays ? { narrow: true } : {})} />
      <div className="chat-main" ref={main}>
        <div className="run-bar chat-bar" data-testid="chat-bar">
          <div className="run-bar-main">
            <h1 className="run-title" title={title}>{title}</h1>
            {choices}
            {!phone && moreChoices}
          </div>
          {/* Chat | Graph last, at the bar's top right: the place it has in the Graph view's bar too. */}
          <div className="run-bar-side">
            {/* A turn's panel following a newer turn's spawn, and Alt+S with nothing to open saying so. */}
            <ChatSubagents drawers={drawers} shown={shownRun} messages={messages} ask={ask} statuses={runStatuses} open={openConversationSubagents} />
            {openConversationSubagents !== undefined && <SubagentsRunningReader runIds={readRuns} statuses={runStatuses} onCount={setSubagentsRunning} />}
            <ChatMenu showTools={showTools} toggleTools={toggleTools} onSubagents={openConversationSubagents} subagentsRunning={subagentsRunning} onHistory={openHistory}
              runSettings={moreOffered ? { shown: runSettingsShown, toggle: () => setRunSettingsShown((shown) => !shown) } : undefined} />
            {appendOnly ? <button type="button" onClick={onGraph}>Observed execution</button> : <ModeToggle mode="chat" onToggle={onGraph} />}
          </div>
          {moreOffered && runSettingsShown && (
            <div className="chat-bar-more" data-testid="chat-run-settings-row">
              <ReasoningEffortPicker id={`chat-effort-${entryId}-more`} shown={reasoning} value={effort} onChange={setEffort} />
            </div>
          )}
        </div>
        <Transcript
          entryId={appendOnly ? undefined : entryId} threadId={threadId} messages={messages} navigation={chat.view?.navigation ?? []} title={title} loading={chat.loading} showTools={showTools}
          actions={!appendOnly && runnable && !answering && !chat.sending} onChoose={choose} onEdit={chat.edit} onRetry={chat.retry}
          onSubagents={openSubagents} live={chat.live} agentNames={agentNames} onDraftQuestion={draftQuestion}
          onCollect={collect} collectDisabled={collectBusy}
          graphRuns={inGraph.graphRuns} runTimes={inGraph.runTimes} startedInGraph={inGraph.startedInGraph} startedBy={inGraph.startedBy} onOpenGraphRun={openGraphRun} focusRun={graphRun}
          startsConversation={threadId === undefined}
          reviewOf={reviewOf} readReviews={decidedRequests.read} waitingOn={ask} captureOff={captureOff}
        />
        {/* On a phone the reply on screen says where it was recorded here, in the chat, not only in the Run settings sheet. */}
        {phone && moreChoices !== null && shownLeaf != null && <div className="chat-note chat-recorded"><LazyRunProjectLink runId={shownLeaf} label="Recorded in" /></div>}
        {/* The row above says it where the run sits; this line only stands in until the thread's runs are read. */}
        {graphRun !== undefined && !inGraph.graphRuns.some((run) => run.id === graphRun) && (
          <p className="chat-note" data-testid="chat-graph-run">
            That run was started in Graph. <button type="button" className="link-button" onClick={openInGraph}>Open in Graph</button>
          </p>
        )}
        {inGraph.older === true && <p className="quiet chat-note" data-testid="chat-older-graph-runs">Older runs started in Graph are not shown here.</p>}
        {ask !== undefined && <ChatAsk ask={ask} agent={title} />}
        {rejectedSpawn !== undefined && <ChatSpawnDecided key={rejectedSpawn.id} ask={rejectedSpawn} />}
        {editedCall !== undefined && <ChatToolDecided key={editedCall.id} ask={editedCall} captureOff={captureOff}
          reply={messages.find((message): message is StudioChatAgentMessage => message.role === "agent" && message.runId === editedCall.runId)} />}
        {load !== undefined
            // In the message box's own frame, so it is centred under the transcript as the box is (in Chat's grid the
            // card's own `.composer` margins alone would pin it to the left). A conversation open (or a reply of it) means
            // the agent ran: it "no longer loads", from the first frame, before the transcript is read.
            ? (
              <div className="chat-composer">
                <CannotRunBar load={load} reason={undefined} hadTurns={threadId !== undefined || route.runId !== undefined || messages.length > 0} canRetry={false} />
              </div>
            )
          : harnessWaiting
            // A waiting Omega Agents turn is settled by its decision; the server refuses a cancel there, so the line says how to stop.
            // A caller who may not decide is told only that the run waits, why (the one reason), and where to look at the request.
            ? (decisionRefused !== null
              ? <p className="chat-note" data-testid="chat-waiting">This run is waiting for someone who can approve or reject its guarded calls. <RefusedNote reason={`${decisionRefused}.`} /> <button type="button" className="link-button" onClick={onGraph}>See the request</button></p>
              : <p className="chat-note" data-testid="chat-waiting">Waiting for your decision on guarded calls. Approve or reject them to go on: Reject denies them and the agent carries on without them. <button type="button" className="link-button" onClick={onGraph}>Review request</button></p>)
          : runnable
            ? <Composer ref={composer} title={title} answering={answering} sending={chat.sending} problem={chat.problem} onSend={send} onStop={chat.stop} startsConversation={threadId === undefined} thread={threadId} reading={threadId !== undefined && chat.view === undefined}
              above={<FreshNote graphRuns={inGraph.graphRuns.length} messages={messages.length} elsewhere={inGraph.graphRuns.filter((run) => run.startedBy !== undefined && !(run.startedBy.kind === "person" && run.startedBy.via === "graph")).length} />} blocked={runBlocked(presets)} />
            : <p className="problem chat-note" role="alert" data-testid="chat-unavailable">
              {appendOnly ? "This Omega Agents entry could not load. Check the project's entry and handle factory."
                : <>This agent can't chat here: its module exports no <code>app</code> (createOmega) to run it with.</>}
            </p>}
      </div>
      {drawers.open?.id === CONVERSATION_SUBAGENTS_DRAWER
        ? <ConversationSubagentsDrawer close={drawers.close} entryId={entryId} threadId={threadId} messages={messages} />
        : <RunDrawerHost control={drawers} entryId={entryId} runId={shownRun} threadId={threadId} run={undefined} />}
    </div>
  );
}

/** How many of a conversation's latest replies the menu's running count reads. */
const RUNNING_READ_TURNS = 3;

function readToolCalls(): boolean {
  try { return window.localStorage.getItem(TOOL_CALLS_KEY) === "shown"; } catch { return false; }
}

function writeToolCalls(shown: boolean): void {
  try { window.localStorage.setItem(TOOL_CALLS_KEY, shown ? "shown" : "hidden"); } catch { /* per viewer only; fine without */ }
}

/** The reply a chat shows, once that chat's own view is read. */
function shownLeafOf(view: { readonly threadId?: string | null; readonly leaf?: string | null } | undefined, threadId: string): string | undefined {
  return view?.threadId === threadId ? view.leaf ?? undefined : undefined;
}
