import type { ModelUsage } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createTurnSpend } from "./turn-spend.js";

const usage = (inputTokens: number): ModelUsage => ({ inputTokens, outputTokens: 1 });

function ledger() {
  const counted: (number | undefined)[] = [];
  const spend = createTurnSpend((sum) => {
    if (sum !== undefined) counted.push(sum.inputTokens);
  });
  return { counted, spend };
}

describe("the calls of a turn that no finished run reports", () => {
  it("counts a run that failed, and leaves the one that finished to its own report", async () => {
    const { counted, spend } = ledger();
    const failed = spend.run((answered) => {
      answered(usage(5));
      answered(undefined);
      answered(usage(7));
      return Promise.reject(new Error("refused"));
    });
    await expect(failed).rejects.toThrow("refused");
    await spend.run(async (answered) => answered(usage(100)));
    expect(counted).toEqual([12]);
    spend.reported();
    spend.stop();
    expect(counted).toEqual([12]);
  });

  it("counts a stopped turn's calls once, also the one that was answered after the stop", async () => {
    const { counted, spend } = ledger();
    await spend.run(async (answered) => answered(usage(1)));
    let answer: (sum: ModelUsage) => void = () => undefined;
    let end: () => void = () => undefined;
    const running = spend.run((answered) => {
      answer = answered;
      answered(usage(10));
      return new Promise<void>((resolve) => (end = resolve));
    });
    spend.stop();
    expect(counted).toEqual([11]);
    answer(usage(100));
    end();
    await running;
    spend.stop();
    expect(counted).toEqual([11, 100]);
  });
});
