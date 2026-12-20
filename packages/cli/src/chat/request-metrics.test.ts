import { describe, expect, it } from "vitest";
import { formatUsageStatus } from "./status-formatters.js";
import {
  appendChatRequestMetric,
  outputTokensPerSecond,
  type ChatRequestMetric,
} from "./request-metrics.js";

const sentinel = {
  level: "ok" as const,
  repeatStreak: 0,
  stallStreak: 0,
  totalTokens: 42,
  totalCostUsd: 0,
  summary: "healthy",
};

describe("chat request metrics", () => {
  it("keeps a bounded per-request ledger and calculates throughput", () => {
    const metrics: ChatRequestMetric[] = [];
    const throughput = outputTokensPerSecond(30, 1_500);
    appendChatRequestMetric(metrics, {
      turn: 1,
      latencyMs: 1_500,
      timeToFirstTokenMs: 250,
      inputTokens: 12,
      outputTokens: 30,
      ...(throughput !== undefined ? { outputTokensPerSecond: throughput } : {}),
    });

    expect(metrics[0]).toEqual({
      turn: 1,
      latencyMs: 1_500,
      timeToFirstTokenMs: 250,
      inputTokens: 12,
      outputTokens: 30,
      outputTokensPerSecond: 20,
    });

    for (let turn = 2; turn <= 51; turn += 1) {
      appendChatRequestMetric(metrics, {
        turn,
        latencyMs: 100,
        inputTokens: 1,
        outputTokens: 1,
      });
    }
    expect(metrics).toHaveLength(50);
    expect(metrics[0]?.turn).toBe(2);
  });

  it("exposes request count and rows in /stats JSON and the human table", () => {
    const requestMetrics = [
      {
        turn: 3,
        latencyMs: 1_500,
        timeToFirstTokenMs: 250,
        inputTokens: 12,
        outputTokens: 30,
        outputTokensPerSecond: 20,
      },
    ];
    const input = {
      json: true,
      turn: 3,
      historyMessages: 2,
      cost: { inputTokens: 12, outputTokens: 30, usd: 0, priced: false, requestMetrics },
      sentinel,
      backgroundTasks: [],
    };

    const json = JSON.parse(formatUsageStatus(input));
    expect(json.usage.requestMetrics).toEqual({ count: 1, rows: requestMetrics });

    const human = formatUsageStatus({ ...input, json: false });
    expect(human).toContain("requests          : 1");
    expect(human).toContain("turn  ttft     latency  out tok/s");
    expect(human).toContain("250ms");
    expect(human).toContain("1.50s");
    expect(human).toContain("20.00");
  });
});
