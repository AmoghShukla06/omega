// round 6 (copy-mask lane): with content capture off, an edit request carries the whole argument object, so a
// field the reviewer left alone (Order A-1042) is not an edited value. Given the reviewed arguments, the projection
// masks only the keys whose value differs: the decision view keeps an untouched key equal to the original, and the
// receipt leaves it out, so "amount edited" is what the chat card and the run record say. Deterministic fixtures only.
import { describe, expect, it } from "vitest";
import { EDITED_VALUE_WITHHELD, withholdDecisionNotes, withholdReceiptNotes } from "./review-decision-view.js";

const reviewed = { order: "A-1042", amount: 45, lines: [{ sku: "S-1", qty: 1 }] };
const decision = { decision: "approve", reason: null, edits: { order: "A-1042", amount: 30, lines: [{ qty: 1, sku: "S-1" }] } };

describe("copy-mask: only edited keys are masked", () => {
  it("masks the changed key and keeps an untouched one equal to the reviewed arguments", () => {
    const masked = withholdDecisionNotes(decision, reviewed);
    expect(masked.edits).toEqual({ order: "A-1042", amount: EDITED_VALUE_WITHHELD, lines: [{ qty: 1, sku: "S-1" }] });
    expect(withholdDecisionNotes(masked, reviewed)).toBe(masked);
  });

  it("leaves untouched keys out of a receipt's masked edits", () => {
    const receipt = { action: "interrupt.resolve" as const, detail: { kind: "tool", decision: "approve", edits: decision.edits } };
    const masked = withholdReceiptNotes(receipt, reviewed);
    expect(masked.detail).toEqual({ kind: "tool", decision: "approve", edits: { amount: EDITED_VALUE_WITHHELD }, editsWithheld: true });
  });

  it("masks every key when the reviewed arguments are not known", () => {
    expect(withholdDecisionNotes(decision).edits).toEqual({ order: EDITED_VALUE_WITHHELD, amount: EDITED_VALUE_WITHHELD, lines: EDITED_VALUE_WITHHELD });
    const receipt = withholdReceiptNotes({ action: "interrupt.resolve" as const, detail: { decision: "approve", edits: decision.edits } });
    expect(receipt.detail).toEqual({ decision: "approve", edits: { order: EDITED_VALUE_WITHHELD, amount: EDITED_VALUE_WITHHELD, lines: EDITED_VALUE_WITHHELD }, editsWithheld: true });
  });
});
