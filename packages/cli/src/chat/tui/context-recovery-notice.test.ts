import { describe, expect, it } from "vitest";
import { formatContextRecoveryNotices } from "./context-recovery-notice.js";
import type { TraceEvent } from "@omega/core";

function event(kind: TraceEvent["kind"], data: TraceEvent["data"]): TraceEvent {
  return {
    id: `${kind}-id`,
    traceId: "trace-1",
    runId: "run-1",
    kind,
    timestamp: "2026-12-20T00:00:00.000Z",
    data,
  };
}

describe("formatContextRecoveryNotices", () => {
  it("makes every automatic fresh start visible", () => {
    expect(
      formatContextRecoveryNotices([
        event("context.fresh_start", { turn: 4, attempt: 1 }),
        event("context.fresh_start", { turn: 9, attempt: 2 }),
      ]),
    ).toEqual([
      "Context recovery: Omega started a fresh attempt (1) from a compressed brief. Files and task state were kept; the stuck conversation was reset.",
      "Context recovery: Omega started a fresh attempt (2) from a compressed brief. Files and task state were kept; the stuck conversation was reset.",
    ]);
  });

  it("explains escalation and offers an actionable continuation", () => {
    expect(
      formatContextRecoveryNotices([
        event("context.escalated", { turn: 20, reason: "fresh-start cap exhausted" }),
      ]),
    ).toEqual([
      "Context recovery stopped this run: fresh-start cap exhausted",
      "Next: review the last answer, then use /checkpoint-fresh to continue from a compact task brief, or /new to start over.",
    ]);
  });
});
