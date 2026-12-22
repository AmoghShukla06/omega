import { describe, expect, it } from "vitest";
import {
  EMPTY_LANE_ATTENTION_SUMMARY,
  formatLaneAttentionSummary,
  laneAttention,
  summarizeLaneAttention,
} from "./lane-attention.js";

describe("laneAttention", () => {
  it("puts an unattended approval before review and work", () => {
    expect(
      laneAttention({ status: "running", approvalOrigin: "background lane bg-1 · Coder" }),
    ).toEqual({
      state: "needs-you",
      needsYou: true,
      readyToReview: false,
      priority: 0,
    });
    expect(laneAttention({ status: "done", mergeRequired: true, mergeReviewed: false }).state).toBe(
      "ready-to-review",
    );
    expect(laneAttention({ status: "running" }).state).toBe("working");
  });

  it("keeps waiting, failure and landed distinct", () => {
    expect(laneAttention({ status: "running", waitingOnAgents: true }).state).toBe(
      "waiting-on-agents",
    );
    expect(laneAttention({ status: "stale" }).state).toBe("failed");
    expect(laneAttention({ status: "done", mergeRequired: true, mergeReviewed: true }).state).toBe(
      "landed",
    );
    expect(laneAttention({ status: "done" }).state).toBe("landed");
  });

  it("summarizes only persistent operator attention", () => {
    const summary = summarizeLaneAttention([
      laneAttention({ status: "running", approvalOrigin: "background lane bg-1" }),
      laneAttention({ status: "done", mergeRequired: true }),
      laneAttention({ status: "running" }),
      laneAttention({ status: "failed" }),
    ]);
    expect(summary).toEqual({
      needsYou: 1,
      readyToReview: 1,
      working: 1,
      waitingOnAgents: 0,
      failed: 1,
      landed: 0,
    });
    expect(formatLaneAttentionSummary(summary)).toBe("1 needs you · 1 ready to review");
    expect(formatLaneAttentionSummary(EMPTY_LANE_ATTENTION_SUMMARY)).toBeUndefined();
  });
});
