// blind grade r4, step 4 (04b): a timed-out ask that a later ask_agent_result call collected reads collected in
// its shown result too, not only in its status line. collectedResult keeps the result's status and code, and its
// message says the ask stayed open after the timeout and who collected the answer, in which call and when (the
// asking agent's name from the message the model was told, the collecting call's id and its `afterMs`, one decimal
// and " s"). The pending-only sentence ("If Trip Planner replies before collecting it, ...") is dropped once collected.
import { describe, expect, it } from "vitest";
import { collectedResult } from "./calls.js";

const PENDING = [
  "Travel Desk was still working when Trip Planner stopped waiting, 3.0 s after the ask. The ask stayed open for Trip Planner to collect.",
  "If Trip Planner replies before collecting it, Travel Desk keeps working, and Trip Planner can collect the answer in a later request of this session.",
  "Detail: asks sent for this request: 1 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs."
].join("\n");
const OPEN = { askId: "ask_1", status: "timed_out", agent: { id: "travel-desk", name: "Travel Desk" }, code: "ask_timeout", message: PENDING, asks: { sent: 1, limit: 2 }, open: true };
const BY = { callId: "collect-1", afterMs: 9_278, status: "done" } as const;

describe("step 4: a collected timeout's shown message", () => {
  it("step 4: reads 'The ask stayed open after the timeout. Trip Planner collected the answer in collect-1, 9.3 s after the ask.' and drops the pending-only sentence", () => {
    const shown = collectedResult(OPEN, BY) as Record<string, unknown>;
    expect(shown).toMatchObject({ status: "timed_out", code: "ask_timeout", open: false, collectedBy: BY });
    expect(shown.message).toBe([
      "Travel Desk was still working when Trip Planner stopped waiting, 3.0 s after the ask. The ask stayed open after the timeout. Trip Planner collected the answer in collect-1, 9.3 s after the ask.",
      "Detail: asks sent for this request: 1 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs."
    ].join("\n"));
    expect(String(shown.message)).not.toContain("replies before collecting it");
  });

  it("step 4: the caller, the collecting call and the time come from the values recorded: another caller, call and time", () => {
    const message = "Archive Search was still working when Concierge stopped waiting, 1.0 s after the ask. The ask stayed open for Concierge to collect.";
    const shown = collectedResult({ ...OPEN, message }, { callId: "call-7", afterMs: 12_345, status: "done" }) as Record<string, unknown>;
    expect(shown.message).toBe("Archive Search was still working when Concierge stopped waiting, 1.0 s after the ask. The ask stayed open after the timeout. Concierge collected the answer in call-7, 12.3 s after the ask.");
  });

  it("step 4: the pending-only sentence is dropped when it follows the open sentence on the same line", () => {
    const shown = collectedResult({ ...OPEN, message: PENDING.split("\n").join(" ") }, BY) as Record<string, unknown>;
    expect(shown.message).toBe("Travel Desk was still working when Trip Planner stopped waiting, 3.0 s after the ask. The ask stayed open after the timeout. Trip Planner collected the answer in collect-1, 9.3 s after the ask. Detail: asks sent for this request: 1 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs.");
  });

  it("step 4: an agent name with a period drops the whole pending-only sentence, on its own line or inline", () => {
    const dotted = PENDING.replaceAll("Travel Desk", "Dr. Desk");
    const expected = "Dr. Desk was still working when Trip Planner stopped waiting, 3.0 s after the ask. The ask stayed open after the timeout. Trip Planner collected the answer in collect-1, 9.3 s after the ask.";
    const detail = "Detail: asks sent for this request: 1 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs.";
    expect((collectedResult({ ...OPEN, message: dotted }, BY) as Record<string, unknown>).message).toBe(`${expected}\n${detail}`);
    expect((collectedResult({ ...OPEN, message: dotted.split("\n").join(" ") }, BY) as Record<string, unknown>).message).toBe(`${expected} ${detail}`);
  });

  it("step 4: a message without the open sentence keeps its words and gains the collected sentence", () => {
    const shown = collectedResult({ ...OPEN, message: "The wait ended." }, BY) as Record<string, unknown>;
    expect(shown.message).toBe("The wait ended.\nThe ask stayed open after the timeout. The answer was collected in collect-1, 9.3 s after the ask.");
  });

  it("REGRESSION GUARD: an open timeout with no collector, and a running handle, keep their message as it was", () => {
    expect(collectedResult(OPEN, undefined)).toBe(OPEN);
    const handle = { askId: "ask_1", status: "running", agent: { id: "travel-desk", name: "Travel Desk" } };
    expect(collectedResult(handle, BY)).toEqual({ ...handle, open: false, collectedBy: BY });
  });
});
