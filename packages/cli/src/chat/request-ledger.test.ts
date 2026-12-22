import { describe, expect, it } from "vitest";
import type { ModelCallRecord } from "./model-call-account.js";
import { requestLedgerFromCalls } from "./request-ledger.js";

const call = (over: Partial<ModelCallRecord> = {}): ModelCallRecord => ({
  usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
  completed: true,
  providerId: "openai",
  model: "gpt-4o",
  agentId: "chat",
  ...over,
});

describe("per-turn request ledger", () => {
  it("keeps every call with its served model, cache and reasoning usage, and its own price", () => {
    const rows = requestLedgerFromCalls([
      {
        call: call({
          servedModel: "gpt-4o-2024-08-06",
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            reasoningTokens: 5,
            cacheReadInputTokens: 30,
            cacheWriteInputTokens: 10,
          },
        }),
        source: "lead",
      },
      { call: call(), source: "lead" },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      kind: "lead",
      model: "gpt-4o-2024-08-06",
      provider: "openai",
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 5,
      cacheReadInputTokens: 30,
      cacheWriteInputTokens: 10,
    });
    expect(rows[1]).toMatchObject({ kind: "lead", model: "gpt-4o" });
    expect(rows[1]?.costUsd).toBeCloseTo(0.0035, 10);
  });

  it("names each request by the work it was made for", () => {
    const rows = requestLedgerFromCalls([
      { call: call(), source: "lead" },
      { call: call(), source: "recovery" },
      { call: call({ providerId: "anthropic", otherProvider: true }), source: "lead" },
      { call: call({ agentId: "chat-model-skeptic-verifier" }), source: "lead" },
      { call: call({ agentId: "chat-compaction" }) },
      { call: call({ agentId: "worker-1" }) },
    ]);
    expect(rows.map((row) => row.kind)).toEqual([
      "lead",
      "recovery",
      "failover",
      "helper",
      "compaction",
      "orchestration tool",
    ]);
  });

  it("marks an attempt that reported usage and did not finish", () => {
    const rows = requestLedgerFromCalls([
      { call: call({ completed: false }), source: "lead" },
      { call: call(), source: "lead" },
    ]);
    expect(rows.map((row) => row.completed)).toEqual([false, undefined]);
  });

  it("prices no row on a route that is not billed at a list price, unless the provider reported a cost", () => {
    const route = {
      providerId: "openai",
      modelId: "gpt-4o",
      endpointId: "codex",
      billing: "plan",
    } as const;
    expect(requestLedgerFromCalls([{ call: call({ route }) }])[0]?.costUsd).toBeUndefined();
    const reported = call({
      route,
      usage: { inputTokens: 10, outputTokens: 1, providerReportedCost: 0.5 },
    });
    expect(requestLedgerFromCalls([{ call: reported }])[0]?.costUsd).toBe(0.5);
  });
});
