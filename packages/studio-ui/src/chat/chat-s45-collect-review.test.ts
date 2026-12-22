// S5 review fixes: a live tool row keeps the handle its stream stamped on the call (so Collect shows without a
// result body), collection matching reads a call's persisted `askId`, a selector-free ambiguous collection across
// several agents names no fictitious agent, and Collect waits on a reply a send started before the next view read.
import { describe, expect, it } from "vitest";
import type { StudioAskOutcome, StudioChatToolCall, StudioChatView } from "@omega/studio-protocol/client";
import { askOutcomeWords } from "../calls/ask-words.js";
import { chatAskLook, chatFacts, collectableAsk, withAskCollections, withStreamTools, type ChatStreamToolCall } from "./chat-asks.js";
import { isAnswering, isReplyUnderWay, liveReply } from "./chat-model.js";

const stoppedAsk: StudioAskOutcome = {
  status: "timed_out", code: "ask_timeout", agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: null, open: true
};

const planned = (id: string): StudioChatToolCall => ({
  id, name: "ask_agent", arguments: { agent: "travel-desk", request: "Find Rowan Vale's past Lisbon trips." }, ok: null, result: null, error: null
});

const streamed = (extra: Partial<ChatStreamToolCall>): ChatStreamToolCall => ({
  callId: "provider-1", toolName: "ask_agent", source: "model", tag: null, status: "succeeded", startedAt: null, durationMs: 10, progress: [],
  error: null, arguments: { agent: "travel-desk", request: "Find Rowan Vale's past Lisbon trips." }, ...extra
});

describe("live tool rows keep the stream's askId", () => {
  it("a finished open ask_agent row with only a stream askId offers Collect", () => {
    const [row] = withStreamTools([planned("provider-1")], [streamed({ ask: stoppedAsk, askId: "ask_exact" })]);
    expect(row?.askId).toBe("ask_exact");
    expect(collectableAsk(chatFacts(row!), row!.askId)).toEqual({ askId: "ask_exact", agentName: "Travel Desk" });
  });

  it("a stream-only ask_agent row carries its askId too", () => {
    const [row] = withStreamTools([], [streamed({ ask: stoppedAsk, askId: "ask_exact" })]);
    expect(row?.askId).toBe("ask_exact");
  });
});

describe("collection matching reads the persisted askId", () => {
  it("a collector for another handle does not settle an older sender that shares its provider call id", () => {
    const older: StudioChatToolCall = { ...planned("provider-1"), ok: true, ask: stoppedAsk, askId: "ask_A" };
    const collector = streamed({
      callId: "collect-1", toolName: "ask_agent_result", arguments: { askId: "ask_B" }, askId: "ask_B",
      result: { askId: "ask_B", status: "done", open: false },
      ask: { ...stoppedAsk, status: "done", code: null, open: false },
      collects: { callId: "provider-1", afterMs: 4000, status: "done" }
    });
    const sender = withAskCollections([[older]], 1, [collector])[0]?.[0];
    expect(sender?.ask?.collectedBy).toBeUndefined();
    expect(collectableAsk(chatFacts(sender!), sender!.askId)).toEqual({ askId: "ask_A", agentName: "Travel Desk" });
  });

  it("a collector for the same persisted handle settles the sender", () => {
    const older: StudioChatToolCall = { ...planned("provider-1"), ok: true, ask: stoppedAsk, askId: "ask_A" };
    const collector = streamed({
      callId: "collect-1", toolName: "ask_agent_result", arguments: { askId: "ask_A" }, askId: "ask_A",
      result: { askId: "ask_A", status: "done", open: false },
      ask: { ...stoppedAsk, status: "done", code: null, open: false },
      collects: { callId: "provider-1", afterMs: 4000, status: "done" }
    });
    const sender = withAskCollections([[older]], 1, [collector])[0]?.[0];
    expect(sender?.ask?.collectedBy).toMatchObject({ callId: "collect-1" });
  });
});

describe("an ambiguous collection across several agents", () => {
  const ambiguous: StudioAskOutcome = {
    status: "refused", code: "ask_ambiguous_handle", agentId: "unknown", agentName: "unknown agent", sent: null, limit: null, runId: null, open: false
  };

  it("says several asks are open in the thread, naming no agent", () => {
    const words = askOutcomeWords(ambiguous, null, "ask_agent_result");
    expect(words).toBe("Not collected · several asks are open in this thread; pick one by askId");
    expect(words).not.toContain("unknown agent");
  });

  it("reads the same in Chat", () => {
    const call = { id: "collect-1", toolName: "ask_agent_result", arguments: {}, result: { status: "refused" }, ask: ambiguous, askWait: undefined };
    expect(chatAskLook(call, "Trip Planner", [call])?.word).toBe("Not collected · several asks are open in this thread; pick one by askId");
  });
});

describe("a reply a send started before the next view read", () => {
  it("is under way although the last view names no active reply", () => {
    const view = { activeRunId: null } as StudioChatView;
    const live = { ...liveReply("run_2"), started: true as const };
    expect(isAnswering(view, live)).toBe(false);
    expect(isReplyUnderWay(view, live)).toBe(true);
    expect(isReplyUnderWay(view, { ...live, ended: "succeeded" })).toBe(false);
    expect(isReplyUnderWay(view, undefined)).toBe(false);
  });
});
