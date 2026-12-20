import { describe, expect, it } from "vitest";
import {
  buildChatActionReceipt,
  effectiveInstructionsSha256,
  formatChatActionReceipt,
  parseChatActionReceipt,
} from "./action-receipt.js";

describe("chat action receipts", () => {
  it("binds the effective instructions, skill identity and permission decision to a call", () => {
    const receipt = buildChatActionReceipt({
      callId: "call-7",
      tool: "file_write",
      instructions: "Follow the repository instructions.",
      skill: { name: "release", version: "2.4.0", signature: "key-fingerprint" },
      permission: { mode: "default", rule: "write-src", allowed: true },
      recordedAt: "2026-12-21T00:00:00.000Z",
    });

    expect(receipt.effectiveInstructionsSha256).toBe(
      effectiveInstructionsSha256("Follow the repository instructions."),
    );
    expect(formatChatActionReceipt(receipt)).toContain("skill release@2.4.0");
    expect(formatChatActionReceipt(receipt, true)).toContain('"effectiveInstructionsSha256"');
    expect(parseChatActionReceipt(receipt)).toEqual(receipt);
  });

  it("rejects tampered or incomplete records before persistence", () => {
    const receipt = buildChatActionReceipt({
      callId: "call-8",
      tool: "web_fetch",
      instructions: "instructions",
      permission: { mode: "plan", rule: "plan mode", allowed: false },
    });

    expect(
      parseChatActionReceipt({ ...receipt, effectiveInstructionsSha256: "not-a-digest" }),
    ).toBeUndefined();
    expect(
      parseChatActionReceipt({ ...receipt, permission: { ...receipt.permission, allowed: "yes" } }),
    ).toBeUndefined();
  });
});
