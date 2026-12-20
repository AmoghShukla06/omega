import { describe, expect, it } from "vitest";
import {
  childLifecycleState,
  childStatusLabel,
  formatChildStatus,
  normalizeChildReasonCode,
  normalizeChildStatus,
} from "./child-status.js";

describe("child status", () => {
  it("normalizes the shared lifecycle states and keeps a safe reason code", () => {
    expect(normalizeChildStatus("waiting", "needs-user-input")).toEqual({
      state: "waiting_for_input",
      reasonCode: "needs-user-input",
    });
    expect(normalizeChildStatus("timed_out", "deadline_exceeded")).toEqual({
      state: "timed_out",
      reasonCode: "deadline_exceeded",
    });
    expect(normalizeChildReasonCode(" model-error ")).toBe("model-error");
    expect(normalizeChildReasonCode("429 rate limit")).toBeUndefined();
  });

  it("renders states as operator-facing labels while retaining machine-readable formatting", () => {
    expect(childStatusLabel("failed_early")).toBe("failed before starting");
    expect(formatChildStatus({ state: "waiting_for_input", reasonCode: "approval_required" })).toBe(
      "waiting for input [approval_required]",
    );
    expect(childLifecycleState("retrying")).toBe("retrying");
  });
});
