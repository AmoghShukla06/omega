import { describe, expect, it } from "vitest";
import type { ToolResult } from "@omega/core";
import {
  BACKGROUND_EXECUTION_RECEIPT_PROTOCOL,
  createBackgroundExecutionRecorder,
  parseBackgroundExecutionReceipt,
} from "./background-execution-receipt.js";

const ok = (name: string): ToolResult => ({ id: `${name}-id`, name, ok: true, content: "" } as unknown as ToolResult);

describe("background execution receipt attempts", () => {
  it("a recorder seeded with a prior receipt folds it into attempt 1 and appends attempt 2", () => {
    const first = createBackgroundExecutionRecorder({ availableTools: ["read_file"], knownTools: ["read_file"] });
    first.observe(ok("read_file"));
    first.settle();
    const prior = first.snapshot();
    expect(prior).not.toHaveProperty("attempts");
    const second = createBackgroundExecutionRecorder({
      availableTools: ["read_file"],
      knownTools: ["read_file"],
      prior,
      attemptKind: "continue",
      now: () => "2026-11-26T00:00:00.000Z",
    });
    second.observe(ok("read_file"));
    second.observe(ok("read_file"));
    second.noteSteerDelivered(1);
    const before = second.snapshot();
    expect(before.attempts?.map((attempt) => [attempt.ordinal, attempt.kind, attempt.settled])).toEqual([
      [1, "start", true],
      [2, "continue", false],
    ]);
    second.settle();
    const receipt = second.snapshot();
    expect(receipt.attempts?.[0]).toMatchObject({ ordinal: 1, kind: "start", observedResults: 1, settled: true });
    expect(receipt.attempts?.[1]).toMatchObject({
      ordinal: 2, kind: "continue", startedAt: "2026-11-26T00:00:00.000Z", observedResults: 2, settled: true, steersDelivered: 1,
    });
    // The top-level fields describe the latest attempt, as before.
    expect(receipt.observedResults).toBe(2);
    expect(receipt.settled).toBe(true);
    const third = createBackgroundExecutionRecorder({ availableTools: [], knownTools: [], prior: receipt, attemptKind: "continue" });
    expect(third.snapshot().attempts?.map((attempt) => attempt.ordinal)).toEqual([1, 2, 3]);
  });

  it("a recorder without a prior receipt emits no attempts field", () => {
    const recorder = createBackgroundExecutionRecorder({ availableTools: ["read_file"], knownTools: ["read_file"] });
    recorder.observe(ok("read_file"));
    recorder.noteSteerDelivered(2);
    recorder.settle();
    expect(recorder.snapshot()).toEqual({
      protocol: BACKGROUND_EXECUTION_RECEIPT_PROTOCOL,
      availableTools: ["read_file"],
      tools: [{ name: "read_file", ok: true }],
      observedResults: 1,
      truncatedResults: 0,
      settled: true,
      verified: false,
    });
  });

  it("parseBackgroundExecutionReceipt whitelists attempts and caps them at 32", () => {
    const attempts = Array.from({ length: 40 }, (_, index) => ({
      ordinal: index + 1,
      kind: index === 0 ? "start" : "continue",
      settled: true,
      tools: [{ name: "read_file", ok: true, secret: "dropped" }],
      observedResults: 1,
      truncatedResults: 0,
      extra: "dropped",
    }));
    const parsed = parseBackgroundExecutionReceipt({
      protocol: BACKGROUND_EXECUTION_RECEIPT_PROTOCOL,
      availableTools: [],
      tools: [],
      observedResults: 0,
      settled: true,
      attempts: [...attempts, { ordinal: "bad" }, { ordinal: 41, kind: "bogus", settled: true, tools: [], observedResults: 0 }],
    });
    expect(parsed?.attempts).toHaveLength(32);
    // The most recent 32 attempts are kept.
    expect(parsed?.attempts?.[0]).toEqual({
      ordinal: 9, kind: "continue", settled: true, tools: [{ name: "read_file", ok: true }], observedResults: 1, truncatedResults: 0,
    });
    expect(parsed?.attempts?.at(-1)?.ordinal).toBe(40);
    expect(parseBackgroundExecutionReceipt({
      protocol: BACKGROUND_EXECUTION_RECEIPT_PROTOCOL, availableTools: [], tools: [], observedResults: 0, settled: true,
    })).not.toHaveProperty("attempts");
  });
});
