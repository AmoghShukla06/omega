// The transcript (UX spec §4.13): user messages right, the agent's left, centred at most 760 px wide. A
// message with branches (an edit) or attempts (a retry) shows "‹ 2 / 2 ›" to move between them; hovering a
// user message offers Edit (send it again changed: a new branch), an agent message Retry (answer it again: a
// new attempt; the earlier one stays). Text is always text, never markup.
// A reply whose run started subagents shows their chip (subagents/subagent-chip.tsx), which opens the Subagents drawer
// for that reply's run; a spawn of it that did not start adds its reason under the reply, with a link to its row.
// A settled reply whose model calls returned a reasoning summary shows it closed under the reply, the text the Calls list
// shows for those calls. A reply that asked other agents says where each ask stands (ChatAskState): live while it runs,
// from the run stream the chat follows, and once it ends the final states (in the tool rows when tool calls are shown).
// A stopped ask's row offers Collect (onCollect), which ChatView sends as a message in the same thread.

import { Suspense, lazy, useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioChatAgentMessage, StudioChatMessage, StudioChatNavigation, StudioChatUserMessage, StudioInterrupt, StudioRunStarter } from "@omega/studio-protocol/client";
import { StartedByLine, startedInGraph, starterNoun } from "../run/StartedBy.js";
import { runStatusLook } from "../run/status.js";
import { StatusMark } from "../run/StatusMark.js";
import { failureCause } from "../failure/failure-cause.js";
import { ranWithLabel } from "../presets/assistant-words.js";
import { RunDefaultsChip, RunReasoningSummary } from "../story/DefaultsChip.js";
import { ReplyRunLine } from "../story/RunLineView.js";
import { SubagentChip } from "../subagents/subagent-chip-loader.js";
import { TURN_COMPLETE } from "../threads/turn-subagents.js";
import { ChatAskState } from "./ChatAskState.js";
import type { CollectableAsk } from "./chat-asks.js";
import type { LiveReply } from "./chat-model.js";
import { ToolCallRow } from "./ToolCallRow.js";
import { useAskedRunsState } from "./useAskedRuns.js";
import { TurnSteers } from "../story/TurnSteers.js";
import { chatItems, type GraphRun } from "./graph-runs.js";
import { useCallerRefusal } from "../connection/caller-may.js";
import { useComposerRefusal } from "../input/composer-refusal.js";
import { readerLine } from "./viewer-words.js";

// What reviewers said about the latest reply loads on demand, so it adds nothing to the page's first load.
const ReviewSummary = lazy(() => import("../annotation-queues/ReviewSummary.js").then((found) => ({ default: found.ReviewSummary })));

export interface TranscriptProps {
  readonly messages: readonly StudioChatMessage[];
  readonly navigation: readonly StudioChatNavigation[];
  readonly title: string;
  /** The agent's entry: when given, each reply says which assistant it ran with (absent for an observed run, which has none). */
  readonly entryId?: string | undefined;
  /** The open thread id, so an echo-model notice can switch the chat onto a real model. */
  readonly threadId?: string | undefined;
  readonly loading: boolean;
  readonly showTools: boolean;
  readonly captureOff?: boolean;
  /** Edit and Retry are offered (not while a reply is being written, never read-only). */
  readonly actions: boolean;
  readonly onChoose: (leaf: string) => void;
  readonly onEdit: (turnId: string, message: string) => unknown;
  readonly onRetry: (runId: string) => unknown;
  /**
   * Opens the Subagents drawer for a reply's run (at a subagent's row when `focus` names one); with it, a reply whose run
   * started subagents shows their chip, and a spawn that did not start its reason under the reply.
   */
  readonly onSubagents?: ((runId: string, focus?: string) => void) | undefined;
  /** Runs started in Graph with an input that is no message: each is a row at its place in thread order (graph-runs.ts). */
  readonly graphRuns?: readonly GraphRun[] | undefined;
  /** When each run of the thread was made (a Graph run's place among the turns is read from it). */
  readonly runTimes?: ReadonlyMap<string, string> | undefined;
  /** The replies whose turn was started in Graph with one message: that turn says so. */
  readonly startedInGraph?: ReadonlySet<string> | undefined;
  /** Who started each reply's run, from the thread's run list (a run with no stamp is not in it). */
  readonly startedBy?: ReadonlyMap<string, StudioRunStarter> | undefined;
  /** Opens a Graph run in Graph. */
  readonly onOpenGraphRun?: ((runId: string) => void) | undefined;
  /** The Graph run Chat was opened from: its row is scrolled into view once. */
  readonly focusRun?: string | undefined;
  /** The message box's send would start a conversation (none is open): a caller who may not start one may not send here. */
  readonly startsConversation?: boolean | undefined;
  /** The reply being written, as its run stream gives it: its asks' states as they change (ChatAskState). */
  readonly live?: LiveReply | undefined;
  /** The project's agents' labels by id: who an ask names before its outcome does. */
  readonly agentNames?: ReadonlyMap<string, string> | undefined;
  /** Put a question held back by the ask limit into the composer, without sending. */
  readonly onDraftQuestion?: ((question: string) => void) | undefined;
  /**
   * Collect a stopped ask (an ask_agent call that stopped waiting, its answer still to collect, its askId known) from its
   * row; without it, no row offers Collect (a transcript that cannot be written to).
   */
  readonly onCollect?: ((ask: CollectableAsk) => void) | undefined;
  /** Collect shows but is disabled: a turn is being sent or answered. */
  readonly collectDisabled?: boolean | undefined;
  /** A tool call's decided interrupt, when this page knows it: its row shows edited arguments. */
  readonly reviewOf?: ((runId: string, callId: string) => StudioInterrupt | undefined) | undefined;
  /** Reads a run's decided interrupts, for a tool row opened with no arguments and no decided interrupt. */
  readonly readReviews?: ((runId: string) => void) | undefined;
  /**
   * The pending ask shown under the transcript, when there is one: its reply reads "Waiting for you", as the card does, in
   * place of "Writing…" and "Running", and so does its tool call's row.
   */
  readonly waitingOn?: StudioInterrupt | undefined;
}

const NO_NAMES: ReadonlyMap<string, string> = new Map();

export function Transcript(props: TranscriptProps): ReactElement {
  const { messages, navigation, loading } = props;
  const names = props.agentNames ?? NO_NAMES;
  const end = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const last = messages.at(-1);
  const lastReply = last?.role === "agent" ? last : undefined;
  const items = chatItems(messages, props.runTimes ?? new Map(), props.graphRuns ?? []);
  // Earlier messages are chat messages: a row with only Graph runs above it missed none.
  const firstMessage = items.findIndex((item) => item.kind !== "graph");
  const afterMessages = (at: number) => firstMessage >= 0 && firstMessage < at;
  // A turn picked before the latest ends the transcript there. Its reply's navigation names the newest reply under it on
  // its branch, so the later turns are said to follow, one click away, and the picked reply is marked.
  const tail = navigation[messages.length - 1];
  const newest = loading || lastReply === undefined ? undefined : tail?.choices[tail.index]?.leaf;
  const later = newest !== undefined && newest !== lastReply?.runId ? newest : undefined;
  // No number here: a retry or an edit is a turn of its own in the rail and in Graph, but not in this transcript.
  const lastAt = items.findIndex((item) => item.kind === "message" && item.index === messages.length - 1);
  // Chat opened from a Graph run shows that run's row, in view; otherwise the end of the conversation, again as a reply grows
  // and when it settles (its Ran with and Retry row comes then), so the newest reply ends above the message box. What comes
  // after it settles (its totals, reasoning summary, defaults chip, reviews) grows the column: while the reader is at the
  // bottom (or on the Graph run's row, before they scroll) the view follows it; once they scroll up it stays where they are.
  // A message sent (a user message added at the end) brings the end into view again, away from the Graph run's row.
  const shown = useRef<string | undefined>(undefined);
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const follow = useRef<"end" | "focus" | null>("end");
  const touched = useRef(false);
  const count = useRef(messages.length);
  const focusRow = !loading && props.focusRun !== undefined && items.some((item) => item.kind === "graph" && item.run.id === props.focusRun) ? props.focusRun : undefined;
  const focusedRow = () => [...(list.current?.querySelectorAll<HTMLElement>("[data-focus]") ?? [])].at(-1);
  const keep = () => {
    if (follow.current === "end") end.current?.scrollIntoView?.({ block: "end" });
    else if (follow.current === "focus") focusedRow()?.scrollIntoView?.({ block: "center" });
  };
  useEffect(() => {
    if (count.current !== messages.length) {
      const sent = messages.length > count.current && messages[count.current]?.role === "user";
      count.current = messages.length;
      if (sent || follow.current !== "focus") follow.current = "end";
    }
    if (focusRow !== undefined && shown.current !== focusRow) {
      const row = focusedRow();
      if (row !== undefined) { shown.current = focusRow; follow.current = "focus"; row.scrollIntoView?.({ block: "center" }); return; }
    }
    if (focusRow === undefined || shown.current === focusRow) keep();
  }, [messages.length, last?.text, lastReply?.status, focusRow]);
  useEffect(() => {
    const target = column.current;
    if (target === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => keep());
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  // Only a scroll the reader made (wheel, touch, key, scrollbar) decides whether to follow; the view's own scrolls do not.
  const intent = () => { touched.current = true; };
  const scrolled = () => {
    const at = scroller.current;
    if (!touched.current || at === null) return;
    follow.current = at.scrollHeight - at.scrollTop - at.clientHeight < 32 ? "end" : null;
  };
  // A caller the list refuses sending (running, or starting the conversation where none is open) is told what he can read
  // instead of being invited to say something; the composer's note says why it sends nothing. An open empty conversation's
  // send only runs, so a caller who may run is invited there: the line follows the composer's own refusal.
  const reader = useComposerRefusal(props.startsConversation ?? true) !== null;
  return (
    <div className="chat-scroll" data-testid="chat-transcript" tabIndex={-1} ref={scroller} onScroll={scrolled}
      onWheel={intent} onTouchMove={intent} onPointerDown={intent} onKeyDown={intent}>
      <div className="chat-column" ref={column}>
        {loading && <p className="muted" aria-busy="true">Loading the chat…</p>}
        {!loading && items.length === 0 && <p className="chat-empty muted" data-testid="chat-empty">{reader ? readerLine(props.title) : `Say something to ${props.title}.`}</p>}
        <ol className="chat-list" aria-label="Chat" aria-live="polite" ref={list}>
          {items.map((item, at) => {
            if (item.kind === "graph") return <GraphRunRow key={`g:${item.run.id}`} run={item.run} onOpen={props.onOpenGraphRun} focus={item.run.id === props.focusRun} unseen={afterMessages(at)} />;
            const { message, index } = item;
            if (message.role === "agent") return <AgentMessage key={`a:${message.runId}`} {...props} message={message} choices={navigation[index]} names={names} picked={later !== undefined && at === lastAt} />;
            const reply = messages[index + 1];
            const asRun = reply?.role === "agent" && props.startedInGraph?.has(reply.runId) === true;
            // A turn Chat did not send names who started it: an API client or a schedule in the chip's place, the page's Graph start as before.
            const starter = reply?.role === "agent" ? props.startedBy?.get(reply.runId) : undefined;
            const caller = asRun && starter !== undefined && starter.kind !== "person" ? { runId: reply!.runId, starter } : undefined;
            const fromGraph = asRun && (starter === undefined || startedInGraph(starter));
            return <UserMessage key={`u:${message.turn}`} {...props} message={message} choices={navigation[index]} fromGraph={fromGraph} caller={caller} unseen={asRun && afterMessages(at)} />;
          })}
        </ol>
        {later !== undefined && (
          <p className="chat-note chat-later" data-testid="chat-later-turns">
            {"Showing up to the turn you picked. Later turns are hidden. "}
            <button type="button" className="link-button" onClick={() => props.onChoose(later)} data-testid="chat-show-latest">Show latest</button>
          </p>
        )}
        {lastReply !== undefined && lastReply.status !== "running" && <Suspense fallback={null}><ReviewSummary runId={lastReply.runId} /></Suspense>}
        <div ref={end} />
      </div>
    </div>
  );
}

type RowProps<M> = Omit<TranscriptProps, "navigation" | "messages"> & { readonly message: M; readonly choices: StudioChatNavigation | undefined };
type AgentRowProps = RowProps<StudioChatAgentMessage> & { readonly names: ReadonlyMap<string, string>; readonly picked: boolean };

/** A run started in Graph with an input that is no message, in thread order: what it was started with, what came of it, a way back to it. */
/** Said on a turn started in Graph after earlier messages: it went as a run, which is not given them. */
const UNSEEN = "It did not see the earlier messages.";

function GraphRunRow({ run, onOpen, focus, unseen }: { readonly run: GraphRun; readonly onOpen: ((runId: string) => void) | undefined; readonly focus: boolean; readonly unseen: boolean }): ReactElement {
  return (
    <li className="chat-graph-row" data-testid="chat-graph-run" {...(focus ? { "data-focus": "true" } : {})}>
      <span>{`Run started ${run.startedBy === undefined || startedInGraph(run.startedBy) ? "in Graph" : `by ${starterNoun(run.startedBy)}`} with ${run.summary}.`}{unseen && <span className="quiet" data-testid="chat-graph-unseen">{` ${UNSEEN}`}</span>}</span>
      {run.startedBy !== undefined && run.startedBy.kind !== "person" && (
        <StartedByLine runId={run.id} starter={run.startedBy} className="quiet chat-graph-started-by" testId="chat-graph-started-by" />
      )}
      <span className="chat-graph-result" data-testid="chat-graph-result">{run.result}</span>
      {onOpen !== undefined && <button type="button" className="link-button" onClick={() => onOpen(run.id)}>Open in Graph</button>}
    </li>
  );
}

function UserMessage({ message, choices, actions, onChoose, onEdit, fromGraph, caller, unseen }: RowProps<StudioChatUserMessage> & {
  readonly fromGraph: boolean; readonly caller: { readonly runId: string; readonly starter: StudioRunStarter } | undefined; readonly unseen: boolean;
}): ReactElement {
  const [editing, setEditing] = useState(false);
  // A caller the list refuses a run is not offered Edit or Retry (each sends): off, the reason their title and description: the composer's note (#chat-note) says it once on the screen.
  const refused = useCallerRefusal("run");
  return (
    <li className="chat-message chat-user" data-testid="chat-message" data-role="user" data-turn={message.turn}>
      {editing
        ? <EditMessage text={message.text} done={(next) => { setEditing(false); if (next !== undefined) onEdit(message.turn, next); }} />
        : <div className="chat-bubble" data-testid="chat-text">{message.text}</div>}
      <div className="chat-tools">
        {fromGraph && <span className="chat-from-graph" data-testid="chat-from-graph" title="This turn was started in Graph with one message">Started in Graph</span>}
        {caller !== undefined && <StartedByLine runId={caller.runId} starter={caller.starter} className="chat-from-graph chat-started-by" testId="chat-started-by" />}
        {unseen && <span className="quiet chat-from-graph-unseen" data-testid="chat-from-graph-unseen">{UNSEEN}</span>}
        <Choices navigation={choices} what="Version" onChoose={onChoose} />
        {actions && !editing && (
          <button type="button" className="chat-action" onClick={() => setEditing(true)} data-testid="chat-edit" disabled={refused !== null} title={refused ?? undefined} aria-describedby={refused === null ? undefined : "chat-note"}>Edit</button>
        )}
      </div>
    </li>
  );
}

/** The next step for a reply that failed because the provider ran a tool the agent denies (failure-cause.ts). */
export function deniedNext(error: string | null): string | undefined {
  if (error === null) return undefined;
  const cause = failureCause(error, "agent");
  return cause.kind === "denied-tool" ? cause.next : undefined;
}

function AgentMessage({
  message, choices, actions, showTools, entryId, threadId, title, onChoose, onRetry, onSubagents, picked, live, names, onDraftQuestion, onCollect, collectDisabled,
  reviewOf, readReviews, waitingOn, captureOff = false
}: AgentRowProps): ReactElement {
  const running = message.status === "running";
  // The run is on, but it waits on the card under the transcript: the reply says so, not "Writing…" or "Running".
  const waits = running && waitingOn !== undefined && waitingOn.runId === message.runId;
  const waitingCall = waits && waitingOn?.kind === "tool" ? waitingOn.tool?.callId ?? waitingOn.key : undefined;
  const refused = useCallerRefusal("run");
  const { asked, steers } = useAskedRunsState(message);
  const askRunIds = new Set<string>([
    ...message.toolCalls.flatMap((call) => call.ask?.runId == null ? [] : [call.ask.runId]),
    ...Array.from(asked.values(), (item) => item.runId)
  ]);
  const directSteers = steers?.filter((item) => !askRunIds.has(item.runId));
  const askTurnComplete = message.status === "succeeded" && message.toolCalls.some((call) => call.ask !== undefined);
  const failedWith = message.status === "failed" && message.preset !== undefined ? message.preset : undefined;
  return (
    <li className="chat-message chat-agent" data-testid="chat-message" data-role="agent" data-run-id={message.runId} data-status={message.status}
      {...(picked ? { "data-picked": "true" } : {})}>
      {showTools && message.toolCalls.length > 0 && (
        <ul className="chat-calls" aria-label="Tool calls" data-testid="chat-tool-calls">
          {message.toolCalls.map((call, index) => <ToolCallRow key={`${index}:${call.id}`} call={call} calls={message.toolCalls} caller={title} onDraftQuestion={onDraftQuestion}
            onCollect={onCollect} collectDisabled={collectDisabled} names={names} asked={asked.get(call.id)} steers={steers}
            review={reviewOf?.(message.runId, call.id)} waiting={call.id === waitingCall} captureOff={captureOff}
            onNeedReview={readReviews === undefined ? undefined : () => readReviews(message.runId)} />)}
        </ul>
      )}
      <ChatAskState message={message} agent={title} tools={live?.runId === message.runId ? live.tools : undefined} names={names}
        toolsShown={showTools && message.toolCalls.length > 0} asked={asked} steers={steers} onDraftQuestion={onDraftQuestion} onCollect={onCollect} collectDisabled={collectDisabled} />
      {directSteers !== undefined && directSteers.length > 0 && <TurnSteers steers={directSteers} />}
      {(message.text !== "" || (running && !waits)) && (
        <div className="chat-bubble" data-testid="chat-text">{message.text === "" ? <span className="muted">Writing…</span> : message.text}</div>
      )}
      {message.outputTruncation !== undefined && (
        <p className="muted" role="status" data-testid="chat-output-truncation">
          {message.outputTruncation.reason === "byte_limit"
            ? `Output cut at ${message.outputTruncation.limitBytes} bytes (of ${message.outputTruncation.originalBytes})`
            : <>Cut at the model's output limit (provider stop: <code>{message.outputTruncation.providerStopReason}</code>).</>}
        </p>
      )}
      {!running && <RunReasoningSummary runId={message.runId} changed={message.status} />}
      {(message.status !== "succeeded" || askTurnComplete) && (
        <div className="chat-state" data-testid="chat-reply-status" data-status={waits ? "waiting" : message.status}>
          <StatusMark look={askTurnComplete ? { ...runStatusLook(message.status), word: TURN_COMPLETE } : runStatusLook(waits ? "waiting" : message.status)} compact />
          {message.error !== null && failedWith === undefined && <span className="problem chat-error" data-testid="chat-error">{message.error}</span>}
          {failedWith !== undefined && (
            <span className="chat-error-cause">
              <span className="problem" data-testid="chat-error-cause">
                {`${failedWith.name} (v${failedWith.version}) could not run: its settings may not work here. Pick another agent or edit this one.`}
              </span>
              {message.error !== null && (
                <details className="chat-error-details" data-testid="chat-error-details">
                  <summary>Details</summary>
                  <span className="problem chat-error" data-testid="chat-error">{message.error}</span>
                </details>
              )}
            </span>
          )}
          {deniedNext(message.error) !== undefined && <span className="quiet chat-error-next" data-testid="chat-error-next">{deniedNext(message.error)}</span>}
        </div>
      )}
      {/* The turn's meta line, as Graph shows it under the same turn: it says which assistant the reply ran with. */}
      {!running && <ReplyRunLine runId={message.runId} status={message.status} entryId={entryId} threadId={threadId}
        setting={message.preset !== undefined || entryId !== undefined ? ranWithLabel(entryId ?? "", message.preset, title) : undefined} />}
      <div className="chat-tools">
        <Choices navigation={choices} what="Attempt" onChoose={onChoose} />
        {actions && !running && (
          <button type="button" className="chat-action" onClick={() => onRetry(message.runId)} data-testid="chat-retry" disabled={refused !== null} title={refused ?? undefined} aria-describedby={refused === null ? undefined : "chat-note"}>Retry answering this message</button>
        )}
        {message.status === "succeeded" && <RunDefaultsChip runId={message.runId} />}
        {onSubagents !== undefined && <SubagentChip runId={message.runId} status={message.status} onOpen={onSubagents} reasonLine />}
      </div>
    </li>
  );
}

/** "‹ 2 / 3 ›" between a message's branches or a reply's attempts; absent when there is only one. */
function Choices({ navigation, what, onChoose }: {
  readonly navigation: StudioChatNavigation | undefined; readonly what: string; readonly onChoose: (leaf: string) => void;
}): ReactElement | null {
  if (navigation === undefined || navigation.choices.length < 2) return null;
  const { choices, index } = navigation;
  const go = (at: number) => { const choice = choices[at]; if (choice !== undefined) onChoose(choice.leaf); };
  return (
    <span className="chat-choices" data-testid="chat-choices" data-index={index} data-count={choices.length}>
      {index > 0 && <button type="button" className="chat-action" aria-label={`Previous ${what.toLowerCase()}`} onClick={() => go(index - 1)}
        data-testid="chat-choice-previous">‹</button>}
      <span aria-label={`${what} ${index + 1} of ${choices.length}`}>{index + 1} / {choices.length}</span>
      {index < choices.length - 1 && <button type="button" className="chat-action" aria-label={`Next ${what.toLowerCase()}`} onClick={() => go(index + 1)}
        data-testid="chat-choice-next">›</button>}
    </span>
  );
}

function EditMessage({ text, done }: { readonly text: string; readonly done: (next: string | undefined) => void }): ReactElement {
  const field = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(text);
  useEffect(() => { field.current?.focus(); field.current?.select(); }, []);
  const send = () => { if (value.trim() !== "") done(value); };
  return (
    <div className="chat-edit" data-testid="chat-edit-form">
      <textarea ref={field} className="chat-field" value={value} aria-label="Edited message" onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); done(undefined); }
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); send(); }
        }} data-testid="chat-edit-field" />
      <div className="chat-edit-actions">
        <button type="button" className="button" data-variant="secondary" onClick={() => done(undefined)} data-testid="chat-edit-cancel">Cancel</button>
        <button type="button" className="button" data-variant="secondary" onClick={send} data-testid="chat-edit-send">Send as a new branch</button>
      </div>
    </div>
  );
}
