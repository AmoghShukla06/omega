// The asks a turn's run made, under its steps group: one concern, read-only. A row per ask_agent or
// ask_agent_result call of the turn's agent steps, as Chat words it (chatAskRows, chat/ChatAskState.tsx AskRow): how
// the ask went ("Answered by Reviewer", "Asked Reviewer · waiting", "No answer from Reviewer"), its question, the

// ask, the run view's own record (`askCalls`, `pendingAsks`) gives the rows without it. A row only reads, except a waiting one: it offers Steer (chat/AskSteerAction.tsx).
// It loads with the page, beside Chat's rows it reuses: as a chunk of its own (app/lazy-chunk.ts) it split the modules it
// shares with the page into more chunks, and the initial load grew 1.8 KB gz, against 0.5 KB with the page (build/budgets.mjs).

import type { ReactElement } from "react";
import type { StudioNodeToolCall, StudioRunView } from "@omega/studio-protocol/client";
import { ASK_TOOLS } from "../calls/ask-words.js";
import { AskRow, useAgentNames } from "../chat/ChatAskState.js";
import { chatAskRows } from "../chat/chat-asks.js";
import { useStepCalls } from "./useStepCalls.js";

export interface TurnAsksProps {
  readonly runId: string;
  readonly view: StudioRunView;
  /** The agent the turn ran, as the steps group names it. */
  readonly agent: string;
  readonly running: boolean;
  /** Something changed that means the calls are read again (the run's status and update time). */
  readonly changed: string;
}

/** Whether the run view records an ask: a finished one (`askCalls`) or a sent one that waits (`pendingAsks`). */
export function turnAsked(view: StudioRunView | undefined): view is StudioRunView {
  return (view?.askCalls?.length ?? 0) > 0 || (view?.pendingAsks?.length ?? 0) > 0;
}

/** The turn's agent steps, once each: the steps whose calls can ask. */
function askingNodes(view: StudioRunView): readonly string[] {
  return [...new Set(view.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId))];
}

/** The run view's record of its asks as calls: a finished ask with its outcome, then a sent one that waits. */
export function recordedAsks(view: StudioRunView, running: boolean): readonly StudioNodeToolCall[] {
  return [...(view.askCalls ?? []).map((call) => ({ ...call, status: "succeeded", error: null })), ...(view.pendingAsks ?? []).map((call) => ({
    callId: call.callId, toolName: "ask_agent", status: running ? "running" : "succeeded", error: null, arguments: call.agentId === null ? null : { agent: call.agentId },
    ...(call.runId === null || call.agentId === null ? {} : { askedRunId: call.runId, askedAgentId: call.agentId })
  }))] as unknown as readonly StudioNodeToolCall[];
}

export function TurnAsks({ runId, view, agent, running, changed }: TurnAsksProps): ReactElement | null {
  const nodes = askingNodes(view);
  const byNode = useStepCalls(runId, nodes, true, changed);
  const names = useAgentNames(true);
  const read = nodes.flatMap((nodeId) => (byNode.get(nodeId) ?? []).flatMap((item) => (item.kind === "tool" && ASK_TOOLS.has(item.call.toolName) ? [item.call] : [])));
  const calls = read.length > 0 ? read : recordedAsks(view, running);
  if (calls.length === 0) return null;
  const rows = chatAskRows(calls, running, names, agent);
  return (
    <div className="chat-asks turn-asks" data-testid="turn-asks">
      <ul className="chat-calls" aria-label="Asks">
        {rows.map((row, index) => <AskRow key={`${index}:${row.id}`} row={row} call={calls[index]} names={names} steers={view.steers} />)}
      </ul>
    </div>
  );
}
