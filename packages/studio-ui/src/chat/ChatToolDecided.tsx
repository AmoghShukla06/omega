// a tool call approved with edited arguments, after its decision, in Chat: one concern. The waiting card folds
// away once the call is decided, so the reply shown keeps a decided card for its latest such call above the composer:
// who approved it, the arguments it runs with (each by its schema title, the edited ones with the model's value), and how
// it goes: "Approved with edits — running" while the call has no result, then "Done" (or "Failed"). Its states run
// "Waiting for you" (the card), "Approved with edits — running", "Done". With content capture off (`captureOff`), an edited
// value the server masked reads "Edited value withheld (content capture off)", as the tool call's Arguments read it.

import type { ReactElement } from "react";
import type { StudioChatAgentMessage, StudioInterrupt } from "@omega/studio-protocol/client";
import { ArgumentList } from "../calls/ToolDecisionForm.js";
import { isJsonRecord, type JsonRecord } from "../calls/tool-decision.js";
import { actorWords } from "../interrupts/decision-words.js";
import { NODE_STATUS_LOOK } from "../run/status.js";
import { StatusMark } from "../run/StatusMark.js";
import { SUBAGENT_SPAWN_TOOLS } from "../subagents/spawn-tools.js";
import { EDITED_RUNNING_LOOK, editedArgumentsOf, withheldKeys } from "./ToolCallRow.js";

/**
 * The latest tool call of the run shown (`runId`) of this thread that a person approved with edited arguments, from the
 * change stream's decided interrupts; undefined when there is none (a spawn's ask has its own decided card).
 */
export function decidedToolAsk(known: Readonly<Record<string, StudioInterrupt>>, threadId: string | undefined, runId: string | null | undefined): StudioInterrupt | undefined {
  if (threadId === undefined || runId == null) return undefined;
  let latest: StudioInterrupt | undefined;
  for (const item of Object.values(known)) {
    if (item.threadId !== threadId || item.runId !== runId || item.kind !== "tool" || item.status !== "resolved" || item.resolution == null) continue;
    if (item.tool != null && SUBAGENT_SPAWN_TOOLS.has(item.tool.toolName)) continue;
    if (editedArgumentsOf(item) === undefined) continue;
    if (latest === undefined || item.resolution.resolvedAt > latest.resolution!.resolvedAt) latest = item;
  }
  return latest;
}

/** How the edited call goes, from the reply's own record of it: its result, else the reply's status. */
function lookOf(ask: StudioInterrupt, reply: StudioChatAgentMessage | undefined) {
  const call = reply?.toolCalls.find((item) => item.id === (ask.tool?.callId ?? ask.key));
  if (call !== undefined && call.ok !== null) return call.ok ? NODE_STATUS_LOOK.done : NODE_STATUS_LOOK.failed;
  if (reply === undefined || reply.status === "running" || reply.status === "waiting") return EDITED_RUNNING_LOOK;
  return reply.status === "succeeded" ? NODE_STATUS_LOOK.done : NODE_STATUS_LOOK.failed;
}

export function ChatToolDecided({ ask, reply, captureOff = false }: {
  readonly ask: StudioInterrupt; readonly reply: StudioChatAgentMessage | undefined; readonly captureOff?: boolean;
}): ReactElement | null {
  const edits = editedArgumentsOf(ask);
  if (edits === undefined || ask.resolution == null) return null;
  const tool = ask.tool?.toolName ?? ask.label ?? "the tool";
  const look = lookOf(ask, reply);
  const was = isJsonRecord(ask.input) ? ask.input : undefined;
  return (
    <div className="chat-decision">
      <section className="decision-card decision-decided" data-testid="chat-tool-decided" data-interrupt-id={ask.id} data-state={look.word}>
        <header className="decision-head">
          <strong>Approved {tool} with edits</strong>
          <span className="quiet">by {actorWords(ask.resolution.actor)}</span>
          <span className="decision-wait"><StatusMark look={look} compact /></span>
        </header>
        <div className="decision-body">
          <span className="field-label">{look === EDITED_RUNNING_LOOK ? "Arguments it runs with" : "Arguments it ran with"}</span>
          <ArgumentList args={edits as JsonRecord} schema={ask.tool?.inputSchema} was={was} withheld={withheldKeys(edits, captureOff, was)}
            testId="chat-tool-decided-arguments" />
        </div>
      </section>
    </div>
  );
}
