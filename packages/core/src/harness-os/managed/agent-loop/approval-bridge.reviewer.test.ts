/**
 * A3: a managed `ApprovalOutcome` names who decided (`reviewerId`), and the approval bridge records that reviewer on
 * the runtime decision. Without one, an approval keeps the `managed-agent` reviewer.
 */
import { describe, expect, it, vi } from "vitest";

import type { ToolApprovalRequest } from "../../../types.js";
import type { ApprovalOutcome, ManagedTaskExecutionContext } from "../types.js";
import { createApprovalBridge } from "./approval-bridge.js";

const request: ToolApprovalRequest = {
  id: "approval-reviewer",
  callId: "call-reviewer",
  toolName: "reviewed_action",
  arguments: { target: "original" },
  reason: "review required"
};

// The intersection keeps this file compiling on BASE, where the outcome arms have no reviewerId.
function handlerFor(outcome: ApprovalOutcome | (ApprovalOutcome & { readonly reviewerId?: string })) {
  const requestApproval = vi.fn(async (): Promise<ApprovalOutcome> => outcome as ApprovalOutcome);
  return createApprovalBridge({ requestApproval } as unknown as ManagedTaskExecutionContext).handler;
}

describe("managed approval bridge reviewer (RED)", () => {
  it("records the reviewer an approved outcome names", async () => {
    await expect(handlerFor({ status: "approved", reviewerId: "ana" })(request)).resolves.toStrictEqual({
      approved: true,
      reason: "approved (governed)",
      reviewerId: "ana"
    });
  });

  it("records the reviewer on an approved edit", async () => {
    await expect(handlerFor({ status: "approved", arguments: { target: "reviewed" }, reviewerId: "ana" })(request)).resolves.toStrictEqual({
      approved: true,
      reason: "approved (governed)",
      reviewerId: "ana",
      arguments: { target: "reviewed" }
    });
  });

  it("keeps the reviewer of a responded outcome", async () => {
    await expect(handlerFor({ status: "responded", response: "Use the dry run.", reviewerId: "ana" })(request)).resolves.toStrictEqual({
      approved: false,
      response: "Use the dry run.",
      reviewerId: "ana"
    });
  });
});

describe("managed approval bridge reviewer defaults (regression)", () => {
  it("keeps managed-agent for an approved outcome without a reviewer", async () => {
    await expect(handlerFor({ status: "approved" })(request)).resolves.toStrictEqual({
      approved: true,
      reason: "approved (governed)",
      reviewerId: "managed-agent"
    });
  });

  it("keeps managed-agent for a blank reviewer", async () => {
    await expect(handlerFor({ status: "approved", reviewerId: "  " })(request)).resolves.toStrictEqual({
      approved: true,
      reason: "approved (governed)",
      reviewerId: "managed-agent"
    });
  });

  it("adds no reviewer to a responded outcome without one", async () => {
    await expect(handlerFor({ status: "responded", response: "Use the dry run." })(request)).resolves.toStrictEqual({
      approved: false,
      response: "Use the dry run."
    });
  });

  it("ignores a reviewerId only Object.prototype holds", async () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "reviewerId");
    Object.defineProperty(Object.prototype, "reviewerId", { configurable: true, writable: true, value: "intruder" });
    try {
      const approved = await handlerFor({ status: "approved" })(request);
      const responded = await handlerFor({ status: "responded", response: "Use the dry run." })(request);
      expect(Object.getOwnPropertyDescriptor(approved, "reviewerId")?.value).toBe("managed-agent");
      expect(Object.hasOwn(responded, "reviewerId")).toBe(false);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "reviewerId");
      else Object.defineProperty(Object.prototype, "reviewerId", previous);
    }
  });
});
