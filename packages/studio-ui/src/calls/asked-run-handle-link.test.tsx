// round 5: a sending ask call that returned a handle keeps `ask.runId` null (what the model was told), and the
// server links the kept asked run on the call's own `askedRunId`. Studio's Timing and Graph links open that run.
import { describe, expect, it } from "vitest";
import type { StudioAskOutcome, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { askedRunOf } from "./AskedRunLink.js";

const ask: StudioAskOutcome = { status: "open", code: null, agentId: "vault", agentName: "Vault", runId: null, open: true, sent: 1, limit: 2 };
const call = (extra: Partial<StudioNodeToolCall>): StudioNodeToolCall => ({
  callId: "nested-send", toolName: "ask_agent", arguments: null, source: "model", tag: null, status: "succeeded", startedAt: null,
  durationMs: 5, progress: [], error: null, ask, ...extra
});

describe("the asked run of a sending call", () => {
  it("falls back to the call's askedRunId when the outcome has no run ID", () => {
    expect(askedRunOf(call({ askedRunId: "run_vault" }))).toMatchObject({ agentId: "vault", agentName: "Vault", runId: "run_vault" });
  });
  it("keeps the outcome's own run ID, and has none without an ask or any run ID", () => {
    expect(askedRunOf(call({ ask: { ...ask, runId: "run_own" }, askedRunId: "run_vault" }))?.runId).toBe("run_own");
    expect(askedRunOf(call({}))).toBeUndefined();
    const { ask: _ask, ...withoutAsk } = call({ askedRunId: "run_vault" });
    expect(askedRunOf(withoutAsk)).toBeUndefined();
  });
});
