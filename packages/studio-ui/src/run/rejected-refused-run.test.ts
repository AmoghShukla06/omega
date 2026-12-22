// ends a run whose approval a person rejected as `refused`, not `failed`. Studio said such a run as
// "Run started → Cancelled" and lost "Rejected at <step> by <who>: <reason>", because every rejection path asked for
// `failed`. A rejected run reads Rejected, with the step, who and why, whichever of the two statuses it ended with.
import { describe, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol";
import { isRejectedRun, runLook, runStatusLook } from "./status.js";
import { threadLook } from "../home/home-model.js";
import { runLine } from "../story/run-line.js";
import { runStartedWords } from "../story/run-started.js";
import { listLook } from "../threads/RunMark.js";
import { withdrawnWords } from "../interrupts/DecisionCard.js";

type Steps = Pick<StudioRunView, "steps">;
const rejectedView = {
  steps: [
    { nodeId: "input", status: "succeeded" },
    { nodeId: "discount", status: "failed", metadata: { failure: "approval_rejected", approvalId: "appr_discount" } }
  ]
} as unknown as Steps;
const stoppedView = { steps: [{ nodeId: "input", status: "succeeded" }] } as unknown as Steps;
const title = (nodeId: string) => (nodeId === "discount" ? "Discount" : nodeId);

describe("a run a person's rejection ended reads Rejected (refused)", () => {
  it("a refused run with a rejected approval is a rejected run, as a failed one is", () => {
    expect(isRejectedRun("refused", rejectedView)).toBe(true);
    expect(isRejectedRun("failed", rejectedView)).toBe(true);
    expect(isRejectedRun("refused", stoppedView)).toBe(false);
    expect(isRejectedRun("cancelled", rejectedView)).toBe(false);
  });

  it("its look is Rejected, not Cancelled", () => {
    expect(runLook("refused", rejectedView).word).toBe("Rejected");
    expect(runLook("refused", stoppedView).word).not.toBe("Rejected");
  });

  it("its run line says Rejected at the step, by whom, and why", () => {
    const line = runLine({ status: "refused", totals: undefined, failedAt: "Discount", rejected: { by: "you", reason: "Not for this order" } });
    expect(line.word).toBe("Rejected at Discount by you: Not for this order");
  });

  it("its Run started line names the rejection and its reason", () => {
    expect(runStartedWords("refused", rejectedView, undefined, "Not for this order", title).words)
      .toBe("Run started → Rejected: Not for this order");
  });

  it("its conversations-list mark reads Rejected", () => {
    expect(listLook("refused", rejectedView).word).toBe("Rejected");
    expect(listLook("refused", stoppedView).word).not.toBe("Rejected");
  });

  it("a question it withdrew says the rejection ended the turn", () => {
    expect(withdrawnWords("2026-11-30T10:13:00Z", "refused", false, "2026-11-30T10:13:00Z", "Refund"))
      .toMatch(/^Nothing to decide: rejecting Refund ended this turn at /);
  });

  it("a view with the status alone, such as a Home tile, says Refused, not Cancelled", () => {
    expect(runStatusLook("refused").word).toBe("Refused");
    expect(threadLook({ status: "idle", lastRunStatus: "refused" })?.word).toBe("Refused");
    expect(runLook("refused", stoppedView).word).toBe("Refused");
  });
});
