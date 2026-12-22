// round 7b (walk): with content capture off, a call approved with an edited amount read
// "Amount (EUR) reviewer note withheld (edited; was 80)" in its ARGUMENTS block, the instruction mask standing in for a
// number. An edited value the view withholds reads "Edited value withheld (content capture off)"; with capture on, the value shows as
// recorded. Deterministic fixtures only.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioChatToolCall, StudioInterrupt } from "@omega/studio-protocol/client";
import { ToolCallRow } from "./ToolCallRow.js";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const call: StudioChatToolCall = { id: "refund-3", name: "issue_refund", arguments: { order: "A-1043", amount: 60 }, ok: true, error: null, result: { ok: true } };
const approvedWith = (edits: unknown): StudioInterrupt => ({
  id: "run_1:tool:refund-3", runId: "run_1", threadId: "thread_1", entryId: "refund-desk", workflowId: "refund-desk", kind: "tool",
  nodeId: "refund-desk", label: "issue_refund", key: "refund-3", checkpointId: "cp", reason: null, input: { order: "A-1043", amount: 80 },
  answerSchema: null, breakpoint: null,
  tool: { toolName: "issue_refund", callId: "refund-3", tag: null, risk: null, inputSchema: {
    type: "object", properties: { order: { type: "string", title: "Order" }, amount: { type: "number", title: "Amount (EUR)" } }
  } },
  decisions: ["approve", "edit", "reject"], status: "resolved", createdAt: "2026-11-27T22:13:00.000Z", updatedAt: "2026-11-27T22:13:30.000Z",
  expiresAt: null,
  resolution: { decision: "approve", reason: null, answer: null, edits, actor: "local", resolvedAt: "2026-11-27T22:13:30.000Z", receiptId: "rc-3" }
}) as unknown as StudioInterrupt;

describe("r7b: an edited argument value with capture off", () => {
  it("reads Edited value withheld (content capture off), with the value it was", () => {
    const html = text(renderToStaticMarkup(<ToolCallRow call={call} review={approvedWith({ order: "A-1043", amount: "reviewer note withheld" })} captureOff />));
    expect(html).toContain("Amount (EUR) Edited value withheld (content capture off) (edited; was 80)");
    expect(html).not.toContain("reviewer note withheld");
    expect(html).toContain("Order A-1043");
  });

  it("with capture on, shows the edited value as recorded", () => {
    const html = text(renderToStaticMarkup(<ToolCallRow call={call} review={approvedWith({ order: "A-1043", amount: 60 })} />));
    expect(html).toContain("Amount (EUR) 60 (edited; was 80)");
  });
});
