// round 7 (grade r3, s4): a call a reviewer answered with an instruction reached the reply from its result
// alone, so the reply holds no arguments for it; the approval request does. Its ARGUMENTS block shows them from that
// request (A-1042 / 80, as the card showed), and says where they are when this page does not hold the request, in place
// of "Not recorded: the model did not stream this call.". Deterministic fixtures only.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioChatToolCall, StudioInterrupt } from "@omega/studio-protocol/client";
import { ToolCallRow } from "./ToolCallRow.js";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const responded: StudioChatToolCall = {
  id: "refund-2", name: "issue_refund", arguments: null, ok: true, error: null,
  result: { approval: "responded", respondedBy: "reviewer", response: "Do not pay this refund; tell the customer a manager calls them back." }
};

const ask = (input: unknown): StudioInterrupt => ({
  id: "run_1:tool:refund-2", runId: "run_1", threadId: "thread_1", entryId: "refund-desk", workflowId: "refund-desk", kind: "tool",
  nodeId: "refund-desk", label: "issue_refund", key: "refund-2", checkpointId: "cp", reason: "Refunds move money.", input,
  answerSchema: null, breakpoint: null,
  tool: { toolName: "issue_refund", callId: "refund-2", tag: null, risk: null, inputSchema: {
    type: "object", properties: { order: { type: "string", title: "Order" }, amount: { type: "number", title: "Amount (EUR)" } }
  } },
  decisions: ["approve", "reject", "respond"], status: "resolved", createdAt: "2026-11-27T22:13:00.000Z", updatedAt: "2026-11-27T22:13:30.000Z",
  expiresAt: null,
  resolution: { decision: "respond", reason: null, answer: null, response: "Do not pay this refund.", actor: "token",
    resolvedAt: "2026-11-27T22:13:30.000Z", receiptId: "rc-2" }
}) as unknown as StudioInterrupt;

describe("r7: the ARGUMENTS block of a call answered with an instruction", () => {
  it("R7-ARGS-FROM-REQUEST shows the arguments the approval request holds, not Not recorded", () => {
    const html = renderToStaticMarkup(<ToolCallRow call={responded} review={ask({ order: "A-1042", amount: 80 })} />);
    expect(text(html)).not.toContain("Not recorded");
    expect(text(html)).toContain("As asked for approval:");
    expect(html).toContain('data-testid="chat-call-asked-arguments"');
    expect(text(html)).toContain("A-1042");
    expect(text(html)).toContain("80");
  });

  it("R7-ARGS-WHERE says the approval request holds them when this page does not have it", () => {
    const html = text(renderToStaticMarkup(<ToolCallRow call={responded} />));
    expect(html).not.toContain("Not recorded");
    expect(html).toContain("Not in this reply: the tool did not run, and the approval request for this call holds its arguments.");
  });

  it("R7-ARGS-UNSTREAMED keeps Not recorded for a call that ran with no streamed arguments and no request", () => {
    const ran: StudioChatToolCall = { id: "lookup-1", name: "lookup_order", arguments: null, ok: true, error: null, result: { order: "A-1042" } };
    expect(text(renderToStaticMarkup(<ToolCallRow call={ran} />))).toContain("Not recorded: the model did not stream this call.");
  });
});
