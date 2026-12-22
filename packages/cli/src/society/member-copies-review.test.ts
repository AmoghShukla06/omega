import { describe, expect, it } from "vitest";
import {
  bulkAcceptVerifiedSocietyReviews,
  decideSocietyReviewEntry,
  type SocietyEvent,
} from "./contract.js";
import { mergeAcceptedSocietyMemberCopies, societyMemberCopyReviewQueue } from "./member-copies.js";
import type { SocietyWorkDirectoryReport } from "@omega/core";

const report: SocietyWorkDirectoryReport = {
  path: "/staging",
  conflicts: [],
  sequentialWaves: [],
  merges: [
    {
      waveIndex: 0,
      subtaskId: "failed-task",
      memberId: "failed",
      merged: [],
      conflicted: [],
      notMerged: "worker failed",
    },
    {
      waveIndex: 0,
      subtaskId: "unverified-task",
      memberId: "unverified",
      merged: [{ path: "notes.md", change: "added" }],
      conflicted: [],
    },
    {
      waveIndex: 0,
      subtaskId: "verified-task",
      memberId: "verified",
      merged: [{ path: "answer.md", change: "changed" }],
      conflicted: [],
    },
  ],
};

const events: readonly SocietyEvent[] = [
  { kind: "check", nodeId: "/staging", memberId: "verified", ok: true, verified: true },
  { kind: "rollup", nodeId: "/staging", memberId: "verified", summary: "checked cleanly" },
];

describe("society member-copy review queue", () => {
  it("orders failed, then unverified, then verified results", () => {
    const queue = societyMemberCopyReviewQueue([report], events);
    expect(queue.entries.map((entry) => [entry.memberId, entry.verdict])).toEqual([
      ["failed", "failed"],
      ["unverified", "unverified"],
      ["verified", "verified"],
    ]);
    expect(queue.entries[2]?.rollup).toBe("checked cleanly");
  });

  it("bulk-accepts verified rows only and never hands rejected rows to the merger", async () => {
    const base = societyMemberCopyReviewQueue([report], events);
    const bulk = bulkAcceptVerifiedSocietyReviews(base);
    expect(
      bulk.entries.filter((entry) => entry.decision === "accepted").map((entry) => entry.memberId),
    ).toEqual(["verified"]);

    const decided = decideSocietyReviewEntry(bulk, "unverified:unverified-task:0", "rejected");
    const merged: string[] = [];
    await mergeAcceptedSocietyMemberCopies(decided, (entry) => {
      merged.push(entry.memberId);
    });
    expect(merged).toEqual(["verified"]);
  });

  it("accepting one copy calls the existing merge seam, while rejecting another never does", async () => {
    const base = societyMemberCopyReviewQueue([report], events);
    const accepted = decideSocietyReviewEntry(base, "verified:verified-task:0", "accepted");
    const rejected = decideSocietyReviewEntry(accepted, "unverified:unverified-task:0", "rejected");
    const merged: string[] = [];
    await mergeAcceptedSocietyMemberCopies(rejected, (entry) => {
      merged.push(entry.memberId);
    });
    expect(merged).toEqual(["verified"]);
  });
});
