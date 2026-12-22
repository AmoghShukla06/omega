// step 6: a done turn says how its asks settled, from its ask calls' own outcomes (`ask`, with `collectedBy` as
// the server stamped it): askTally counts each ask_agent and ask_agent_result call into one bucket, and askSettledWords
// says them in a fixed order with the zero buckets left out, groups split by "; ": answered (with the collected answers
// among them: "2 asks answered (1 collected later)"), collected (an ask whose answer is not among this turn's answers),
// refused by policy, other refusals, not sent, no answer, timed out, no result. The open count appears first, for example
// "1 ask still open (1 answered)". Read through the module so this file still loads where the helpers are missing.
import { describe, expect, it } from "vitest";
import type { StudioAskOutcome, StudioNodeToolCall } from "@omega/studio-protocol/client";
import * as askWordsModule from "./ask-words.js";

const helpers = askWordsModule as unknown as {
  readonly askTally?: (calls: readonly StudioNodeToolCall[]) => unknown;
  readonly askSettledWords?: (tally: unknown) => string | undefined;
};

/** The helpers' ask outcomes for `calls`, without the turn status label. */
function settled(calls: readonly StudioNodeToolCall[]): string | undefined {
  expect(typeof helpers.askTally, "ask-words.ts exports askTally").toBe("function");
  expect(typeof helpers.askSettledWords, "ask-words.ts exports askSettledWords").toBe("function");
  return helpers.askSettledWords!(helpers.askTally!(calls));
}

const outcome = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
  status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: "run_t1", open: false, ...extra
});
const call = (callId: string, toolName: string, ask: StudioAskOutcome | undefined): StudioNodeToolCall => ({
  callId, toolName, source: "model", tag: null, status: "succeeded", startedAt: "2026-11-27T10:00:00.000Z", durationMs: 1_000, progress: [], error: null,
  arguments: toolName === "ask_agent_result" ? { askId: "ask_1" } : { agent: "travel-desk", request: "Lisbon trips?" }, ...(ask === undefined ? {} : { ask })
} as StudioNodeToolCall);

const COLLECTED = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: false, collectedBy: { callId: "collect-1", afterMs: 9_300 } });
const OPEN = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true });
const REFUSED = outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", runId: null });
const NOT_SENT = outcome({ status: "not_sent", code: "ask_run_limit", sent: 2, limit: 2, runId: null });

describe("step 6: askTally and askSettledWords", () => {
  it("step 6: the walk's five ask calls: 2 asks answered (1 collected later); 1 refused by policy; 1 not sent (limit reached)", () => {
    expect(settled([
      call("ask-1", "ask_agent", COLLECTED), call("ask-2", "ask_agent", REFUSED), call("ask-3", "ask_agent", outcome({ sent: 2 })),
      call("collect-1", "ask_agent_result", outcome({ sent: 2 })), call("ask-5", "ask_agent", NOT_SENT)
    ])).toBe("2 asks answered (1 collected later); 1 refused by policy; 1 not sent (limit reached)");
  });

  it("step 6: an ask left open and no collect: 1 ask still open (1 answered; 1 refused by policy; 1 not sent (limit reached))", () => {
    expect(settled([
      call("ask-1", "ask_agent", OPEN), call("ask-2", "ask_agent", REFUSED), call("ask-3", "ask_agent", outcome({ sent: 2 })), call("ask-5", "ask_agent", NOT_SENT)
    ])).toBe("1 ask still open (1 answered; 1 refused by policy; 1 not sent (limit reached))");
  });

  it("step 6: two asks left open: 2 asks still open", () => {
    expect(settled([call("ask-1", "ask_agent", OPEN), call("ask-2", "ask_agent", { ...OPEN, sent: 2 })])).toBe("2 asks still open");
  });

  it("step 6: a status poll of an ask a later call collected is not an ask: the walk with it still reads 2 asks answered (1 collected later); 1 refused by policy; 1 not sent (limit reached)", () => {
    // The server marks the poll (an ask_agent_result call that came back running) collected once the ask is collected.
    const poll = outcome({ status: "open", runId: "run_desk_1", open: false, collectedBy: { callId: "collect-1", afterMs: 9_300 } });
    const walk = [
      call("ask-1", "ask_agent", COLLECTED), call("poll-1", "ask_agent_result", poll), call("ask-2", "ask_agent", REFUSED),
      call("ask-3", "ask_agent", outcome({ sent: 2 })), call("collect-1", "ask_agent_result", outcome({ sent: 2 })), call("ask-5", "ask_agent", NOT_SENT)
    ];
    expect(settled(walk)).toBe("2 asks answered (1 collected later); 1 refused by policy; 1 not sent (limit reached)");
    // A poll that timed out, its collected mark not read: not timed out, not open.
    const timedOutPoll = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: false, collectedBy: { callId: "collect-1", afterMs: 9_300 } });
    expect(settled([...walk, call("poll-2", "ask_agent_result", timedOutPoll)])).toBe("2 asks answered (1 collected later); 1 refused by policy; 1 not sent (limit reached)");
  });

  it("step 6: a status poll of a handle that stays open counts once, as the ask_agent call's open ask", () => {
    const handle = outcome({ status: "open", runId: "run_desk_1", open: true });
    expect(settled([call("ask-1", "ask_agent", handle), call("poll-1", "ask_agent_result", handle)])).toBe("1 ask still open");
    expect(settled([call("ask-1", "ask_agent", OPEN), call("poll-1", "ask_agent_result", OPEN)])).toBe("1 ask still open");
  });

  it("step 6: every bucket in its fixed order (a collected ask whose collector is not in the turn is its own group); only an ask_agent call counts as open, and a poll (an open outcome on a collect) is not counted", () => {
    expect(settled([
      call("open-1", "ask_agent", OPEN),
      call("none-1", "ask_agent", undefined),
      call("stopped-1", "ask_agent", outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: false })),
      call("collect-2", "ask_agent_result", OPEN),
      call("failed-1", "ask_agent", outcome({ status: "failed", code: "ask_target_failed", runId: null })),
      call("ask-1", "ask_agent", COLLECTED),
      call("ask-5", "ask_agent", NOT_SENT),
      call("ask-2", "ask_agent", REFUSED),
      call("ask-3", "ask_agent", outcome({}))
    ])).toBe("1 ask still open (1 answered; 1 collected; 1 refused by policy; 1 not sent (limit reached); 1 no answer; 1 timed out; 1 no result)");
  });

  it("step 6: another tool's call is not an ask; a turn with no ask calls has no ask words", () => {
    const lookup = { ...call("t1", "lookup_order", undefined), arguments: { order_id: "A-1001" } } as StudioNodeToolCall;
    expect(settled([lookup, call("ask-3", "ask_agent", outcome({}))])).toBe("1 ask answered");
    expect([undefined, ""]).toContain(settled([lookup]));
    expect([undefined, ""]).toContain(settled([]));
  });
});

describe("step 6: the grammar of the settled words, for 0, 1 and n of each kind", () => {
  const answered = (n: number, from = 0) => Array.from({ length: n }, (_, i) => call(`ask-${from + i}`, "ask_agent", outcome({})));
  const collectedPair = (i: number) => [
    call(`slow-${i}`, "ask_agent", { ...COLLECTED, collectedBy: { callId: `collect-${i}`, afterMs: 9_300 } }),
    call(`collect-${i}`, "ask_agent_result", outcome({}))
  ];
  const cases: readonly (readonly [string, readonly StudioNodeToolCall[], string])[] = [
    ["1 answered", answered(1), "1 ask answered"],
    ["3 answered", answered(3), "3 asks answered"],
    ["1 answered, which was collected", collectedPair(1), "1 ask answered (1 collected later)"],
    ["2 answered, both collected", [...collectedPair(1), ...collectedPair(2)], "2 asks answered (2 collected later)"],
    ["3 answered, 2 collected, 2 refused", [...answered(1), ...collectedPair(1), ...collectedPair(2), call("r1", "ask_agent", REFUSED), call("r2", "ask_agent", REFUSED)],
      "3 asks answered (2 collected later); 2 refused by policy"],
    ["no answer; 2 not sent", [call("n1", "ask_agent", NOT_SENT), call("n2", "ask_agent", NOT_SENT)], "2 not sent (limit reached)"],
    ["a collect that got no answer", [call("slow-1", "ask_agent", COLLECTED), call("collect-1", "ask_agent_result", outcome({ status: "failed", code: "ask_target_failed", runId: null }))],
      "1 no answer"],
    ["an ask a later turn collected, beside an answer", [...answered(1), call("slow-1", "ask_agent", COLLECTED)], "1 ask answered; 1 collected"],
    ["2 open, 1 answered", [...answered(1), call("o1", "ask_agent", OPEN), call("o2", "ask_agent", OPEN)], "2 asks still open (1 answered)"]
  ];
  for (const [name, calls, words] of cases) {
    it(`step 6: ${name}: ${words}`, () => { expect(settled(calls)).toBe(words); });
  }
});
