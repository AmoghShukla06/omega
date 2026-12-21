// while turn 2 runs and collects turn 1's timed-out ask (its studio.tool.finished names turn 1's call in
// `collects`), turn 1's call row reads collected live, not open for collect; and the earlier run whose call was
// collected is named (crossTurnCollects) so the conversation list reads that turn again. Pure model test: not browser evidence.
import { describe, expect, it } from "vitest";
import type { StudioAskOutcome, StudioChatMessage } from "@omega/studio-protocol/client";
import { askOutcomeLook } from "../calls/ask-words.js";
import { applyChatFrame, crossTurnCollects, liveReply, withLiveReply } from "./chat-model.js";

const outcome = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
  status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 4, runId: "run_desk_1", open: false, ...extra
});
const TIMED_OUT = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true });
const messages: readonly StudioChatMessage[] = [
  { role: "user", turn: "t1", text: "Ask the desk" },
  { role: "agent", turn: "t1", runId: "run_1", status: "succeeded", text: "Asked.", error: null, toolCalls: [
    { id: "t1-ask", name: "ask_agent", arguments: { agent: "travel-desk", request: "Lisbon?" }, ok: true,
      result: { status: "timed_out", open: true, askId: "ask_1", message: "Still working." }, error: null, ask: TIMED_OUT }
  ] },
  { role: "user", turn: "t2", text: "Collect it" },
  { role: "agent", turn: "t2", runId: "run_2", status: "running", text: "", error: null, toolCalls: [] }
];
const frame = (data: unknown) => ({ event: "workflow.tool", data: JSON.stringify(data) });
const collect = frame({ kind: "studio.tool.finished", metadata: { toolCall: {
  callId: "t2-collect", toolName: "ask_agent_result", source: "model", tag: null, ok: true, error: null, durationMs: 800,
  ask: outcome({}), result: { status: "done", answer: "Lisbon is fine." }, collects: { callId: "t1-ask", afterMs: 41_000 }
} } });

describe("a later turn's live collect of an earlier turn's ask", () => {
  it("reads the earlier turn's ask row collected while the later turn runs", () => {
    const live = applyChatFrame(liveReply("run_2"), collect);
    const shown = withLiveReply(messages, live);
    const first = shown[1]!;
    if (first.role !== "agent") throw new Error("agent message expected");
    const call = first.toolCalls[0]!;
    expect(call.ask?.collectedBy).toEqual({ callId: "t2-collect", afterMs: 41_000, status: "done" });
    expect(askOutcomeLook(call.ask!).word).toBe("Timed out · collected by t2-collect, 41.0 s after the ask");
    expect(call.result).toMatchObject({ open: false, collectedBy: { callId: "t2-collect", afterMs: 41_000 } });
  });

  it("keeps a message with no collected call as it is", () => {
    const live = applyChatFrame(liveReply("run_2"), collect);
    const other = messages.map((message) => message.role === "agent" && message.runId === "run_1" ? { ...message, toolCalls: [] } : message);
    expect(withLiveReply(other, live)[1]).toBe(other[1]);
  });

  it("names the earlier run whose call the live reply collected, and none before a collect", () => {
    expect(crossTurnCollects(messages, liveReply("run_2"))).toEqual([]);
    expect(crossTurnCollects(messages, applyChatFrame(liveReply("run_2"), collect))).toEqual(["run_1"]);
  });
});
