// One tool call in a reply, shown when "Show tool calls" is on: a collapsed row (the tool and how it went; its
// call id is internal, never shown) that opens to its arguments and its result. Values are text, never markup. In a read-only transcript (a
// LangGraph run's messages, BridgeChatScreen.tsx) a call with no result yet is Pending: nothing is running it from here.
// A result with words (an ask's answer, or a single text field: tool-answer.ts) reads as those words, with its raw
// JSON behind a "Raw JSON" disclosure. The summary's labels wrap, and each carries its full words as a tooltip. An ask's
// status reads as the chat words it (chatAskLook, with `caller` the replying agent's name). The summary can show its
// question and an answer preview, including an answer from a matching collector in the reply's `calls`. The run link is visible with details closed.
// A stopped ask with its answer still to collect and an exact askId offers Collect beside the row (AskCollectAction). A waiting ask_agent call whose asked run is known offers Steer (AskSteerAction).
// a call a reviewer answered with an instruction did not run, and its row says so ("Not run — instruction sent
// to the model"), not "Done"; a call approved with edited arguments (`review`, its decided interrupt) shows the arguments
// it ran with, and reads "Approved with edits — running" before its result comes. A call the reply holds no arguments
// for shows those its decided approval request asked about, or says the request holds them when the call did not run.
// Opened in a tab that does not hold that request, the row asks for it (`onNeedReview`, its run's decided requests);
// with content capture off it asks even when the reply holds streamed arguments, which are the model's request.
// With content capture off, an edited value the server masked reads "Edited value withheld (content capture off)"
// (receipts/withheld-labels.ts) as plain text, next to the value the call asked for.

import type { ReactElement } from "react";
import type { StudioChatToolCall, StudioInterrupt, StudioRunSteer } from "@omega/studio-protocol/client";
import { AskedRunLink } from "../calls/AskedRunLink.js";
import { askIdOf } from "../calls/ask-words.js";
import { SafeText } from "../render/SafeText.js";
import { NODE_STATUS_LOOK } from "../run/status.js";
import type { StatusLook } from "../run/status.js";
import { StatusMark } from "../run/StatusMark.js";
import { AskCollectAction } from "./AskCollectAction.js";
import { AskLimitAction } from "./AskLimitAction.js";
import { AskSteerAction } from "./AskSteerAction.js";
import { askLimitNext, askQuestion, chatAskAnswer, chatAskedRun, chatAskLook, chatFacts, collectableAsk, type CollectableAsk } from "./chat-asks.js";
import { toolAnswer } from "./tool-answer.js";
import { ArgumentList } from "../calls/ToolDecisionForm.js";
import { isJsonRecord } from "../calls/tool-decision.js";
import { EDITED_VALUE_WITHHELD } from "../receipts/withheld-labels.js";

const PENDING_LOOK: StatusLook = { word: "Pending", icon: "wait", tone: "muted" };
/** A call a reviewer answered with an instruction: the tool did not run; the model read the instruction as its result. */
export const RESPONDED_LOOK: StatusLook = { word: "Not run — instruction sent to the model", icon: "none", tone: "muted" };
/** A call approved with edited arguments, before its result. */
export const EDITED_RUNNING_LOOK: StatusLook = { word: "Approved with edits — running", icon: "dot", tone: "info" };

/** The server's API placeholder for a reviewer's withheld content (content capture off). */
const MASK = "reviewer note withheld";
/** What an edited value the server withheld reads in Studio's decision views. */
export const VALUE_WITHHELD = EDITED_VALUE_WITHHELD;

/**
 * The edited arguments a decision view (this row, ChatToolDecided.tsx) shows as withheld: with capture off, the keys
 * whose value is the API placeholder (either edited-value or legacy reviewer-note label) and whose original value (`was`)
 * is not that same text. An argument the model itself sent as that text, left as it was, is a value.
 */
export function withheldKeys(edits: Readonly<Record<string, unknown>>, captureOff: boolean, was: Readonly<Record<string, unknown>> | undefined): ReadonlySet<string> {
  if (!captureOff) return new Set();
  return new Set(Object.keys(edits).filter((key) =>
    (edits[key] === EDITED_VALUE_WITHHELD && was?.[key] !== EDITED_VALUE_WITHHELD) ||
    (edits[key] === MASK && was?.[key] !== MASK)));
}

/** Whether a call's result is a reviewer's instruction (Core's `{ approval: "responded", respondedBy: "reviewer" }`), not tool output. */
export function isRespondedResult(call: Pick<StudioChatToolCall, "ok" | "result">): boolean {
  const result = call.result;
  return call.ok === true && isJsonRecord(result) && result.approval === "responded" && result.respondedBy === "reviewer";
}

/** The arguments a decided interrupt approved with edits; undefined for any other decision. */
export function editedArgumentsOf(review: StudioInterrupt | undefined): Readonly<Record<string, unknown>> | undefined {
  const resolution = review?.resolution;
  if (resolution == null || resolution.decision !== "approve" || !Object.hasOwn(resolution, "edits")) return undefined;
  return isJsonRecord(resolution.edits) ? resolution.edits : undefined;
}

export function ToolCallRow({
  call, pending = false, calls = [call], caller, onDraftQuestion, onCollect, collectDisabled, names, asked: askedRunInfo, steers,
  review, waiting = false, captureOff = false, onNeedReview
}: {
  readonly call: StudioChatToolCall; readonly pending?: boolean; readonly calls?: readonly StudioChatToolCall[]; readonly caller?: string;
  readonly onDraftQuestion?: ((question: string) => void) | undefined;
  /** Collect a stopped ask from this row (AskCollectAction); without it, the row offers no Collect. */
  readonly onCollect?: ((ask: CollectableAsk) => void) | undefined;
  /** Collect shows but is disabled (a turn is being sent or answered). */
  readonly collectDisabled?: boolean | undefined;
  /** The project's agents' labels by id, naming the asked agent when the outcome does not. */
  readonly names?: ReadonlyMap<string, string> | undefined;
  /** The run a waiting ask_agent call started (useAskedRuns): the row offers Steer to it. */
  readonly asked?: { readonly runId: string; readonly agentId: string } | undefined;
  /** Durable steers for this reply and its asked runs. */
  readonly steers?: readonly StudioRunSteer[] | undefined;
  /** The call waits on its approval card: it reads "Waiting for you", as the card does. */
  readonly waiting?: boolean;
  /** The call's decided interrupt, when this page knows it. */
  readonly review?: StudioInterrupt | undefined;
  readonly captureOff?: boolean;
  /**
   * Asks for the call's decided interrupt (chat/decided-requests.ts, once per run), read when the row opens with no
   * arguments to show, or with capture off, where streamed arguments are what the model asked for, not what the call ran with.
   */
  readonly onNeedReview?: (() => void) | undefined;
}): ReactElement {
  // An ask with a result says how the ask went: its tool call succeeds when the ask is refused or not sent.
  const facts = chatFacts(call);
  const otherFacts = facts.ask === undefined ? [] : calls.map(chatFacts);
  const edits = editedArgumentsOf(review);
  const responded = isRespondedResult(call);
  const withheld = responded && captureOff;
  const look = responded ? RESPONDED_LOOK
    : call.ok === null ? (pending ? PENDING_LOOK : waiting ? NODE_STATUS_LOOK.waiting : edits !== undefined ? EDITED_RUNNING_LOOK : NODE_STATUS_LOOK.running)
    : chatAskLook(facts, caller, otherFacts) ?? (call.ok ? NODE_STATUS_LOOK.done : NODE_STATUS_LOOK.failed);
  const question = call.ok === null ? undefined : askQuestion(facts, otherFacts);
  const answer = call.error === null && call.ok !== null ? toolAnswer(call) : undefined;
  const preview = call.ok === true && call.error === null ? chatAskAnswer(facts, otherFacts) : undefined;
  const next = askLimitNext(facts.ask);
  const askedRun = chatAskedRun(facts, otherFacts);
  const collectable = call.ok === null ? undefined : collectableAsk(facts, askIdOf(call), names);
  const was = review !== undefined && isJsonRecord(review.input) ? review.input : undefined;
  // A call the reply holds no arguments for (one answered with an instruction reaches the reply by its result alone):
  // the arguments its approval request asked about, as its card showed them.
  const askedArgs = call.arguments === null ? was : undefined;
  const asked = askedRunInfo;
  return (
    <li className="chat-call" data-testid="chat-tool-call" data-call-id={call.id} data-tool={call.name}>
      <details onToggle={(event) => { if (event.currentTarget.open && review === undefined && (call.arguments === null || captureOff)) onNeedReview?.(); }}>
        <summary>
          <code className="chat-call-name" title={call.name}>{call.name}</code>
          <span className="chat-call-status" title={look.word}><StatusMark look={look} compact /></span>
          {question !== undefined && <span className={next === undefined ? "quiet chat-call-question" : "quiet chat-call-question chat-call-unsent"} title={question.full}>“{question.text}”</span>}
          {preview !== undefined && <span className="quiet chat-ask-answer" title={preview.full}>“{preview.line}”</span>}
          {next !== undefined && <span className="quiet chat-ask-next">{next}</span>}
        </summary>
        <div className="chat-call-body">
          <h3 className="section-title">Arguments</h3>
          {edits !== undefined
            ? <>
              <p className="muted" data-testid="chat-call-edited">Edited before it ran:</p>
              <ArgumentList args={edits as never} schema={review?.tool?.inputSchema} was={was} withheld={withheldKeys(edits, captureOff, was)}
                testId="chat-call-arguments" />
            </>
            : call.arguments !== null ? <SafeText value={call.arguments} />
            : askedArgs !== undefined
              ? <>
                <p className="muted" data-testid="chat-call-asked">As asked for approval:</p>
                <ArgumentList args={askedArgs as never} schema={review?.tool?.inputSchema} testId="chat-call-asked-arguments" />
              </>
            : isRespondedResult(call) ? <p className="muted">Not in this reply: the tool did not run, and the approval request for this call holds its arguments.</p>
            : <p className="muted">Not recorded: the model did not stream this call.</p>}
          <h3 className={withheld ? "section-title chat-call-withheld-title" : "section-title"}>
            {withheld ? "INSTRUCTION SENT — TEXT WITHHELD IN THIS VIEW (content capture off)" : responded ? "Instruction the model received" : answer?.heading ?? "Result"}
          </h3>
          {call.error !== null ? <p className="problem">{call.error}</p>
            : call.ok === null ? <p className="muted">No result yet.</p>
            : answer === undefined ? <SafeText value={call.result} />
            : <>
              <p className="chat-call-answer" data-testid="chat-call-answer">{answer.text}</p>
              <details className="chat-call-raw"><summary>Raw JSON</summary><SafeText value={call.result} /></details>
            </>}
        </div>
      </details>
      {askedRun !== undefined && <AskedRunLink ask={askedRun} />}
      {call.name === "ask_agent" && next !== undefined && <AskLimitAction question={question?.full} onDraftQuestion={onDraftQuestion} />}
      <AskCollectAction ask={collectable} onCollect={onCollect} disabled={collectDisabled} />
      {call.name === "ask_agent" && <AskSteerAction runId={askedRun?.runId ?? asked?.runId} waiting={call.ok === null && asked !== undefined} agentName={askedRun?.agentName ?? names?.get(asked?.agentId ?? "") ?? asked?.agentId ?? "agent"} steers={steers} />}
    </li>
  );
}
