import { describe, expect, it } from "vitest";
import type { StudioAskOutcome } from "@omega/studio-protocol/client";
import { askOutcomeWords } from "./ask-words.js";

const outcome = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
  status: "refused", code: "ask_unknown_handle", agentId: "travel-desk", agentName: "Travel Desk",
  sent: null, limit: null, runId: null, open: false, ...extra
});

describe("S5 refusal words", () => {
  it("known agent unknown-handle says nothing to collect for that agent, never unknown agent", () => {
    const words = askOutcomeWords(outcome({ code: "ask_unknown_handle", agentName: "Travel Desk" }), null, "ask_agent_result");
    expect(words).toBe("Nothing to collect · no open ask to Travel Desk in this thread");
    expect(words).not.toContain("unknown agent");
  });

  it("unknown askId marker says nothing to collect with that askId", () => {
    const words = askOutcomeWords(outcome({ agentId: "unknown", agentName: "unknown agent" }), null, "ask_agent_result");
    expect(words).toBe("Nothing to collect · no open ask with that askId in this thread");
    expect(words).not.toContain("unknown agent");
  });

  it("ambiguous collection says to pick one by askId", () => {
    const words = askOutcomeWords(outcome({ code: "ask_ambiguous_handle", agentName: "Travel Desk" }), null, "ask_agent_result");
    expect(words).toBe("Not collected · several asks to Travel Desk are open; pick one by askId");
    expect(words).not.toContain("unknown agent");
  });
});
