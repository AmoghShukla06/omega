// round 5: what Chat shows of a tool call after its decision. Deterministic fixtures only (the round-4 walk's
// calls, as the chat view listed them), no server and no model.
// D: a call a reviewer answered with an instruction did not run: its row says so, not "Done".
// G: a call approved with edited arguments shows those arguments (not "Not recorded"), and its state goes from
//    "Waiting for you" through "Approved with edits — running" to "Done".
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioChatAgentMessage, StudioChatToolCall, StudioInterrupt } from "@omega/studio-protocol/client";
import { ToolCallRow } from "./ToolCallRow.js";
import { ChatToolDecided, decidedToolAsk } from "./ChatToolDecided.js";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const responded: StudioChatToolCall = {
  id: "refund-2", name: "issue_refund", arguments: null, ok: true, error: null,
  result: { approval: "responded", respondedBy: "reviewer", response: "Do not pay this refund; tell the customer a manager calls them back by Friday." }
};
const ran: StudioChatToolCall = {
  id: "refund-1", name: "issue_refund", arguments: null, ok: true, error: null, result: { refunded: 25, order: "A-1042", currency: "EUR" }
};

const edited: StudioInterrupt = {
  id: "run_1:tool:refund-1", runId: "run_1", threadId: "thread_1", entryId: "refund-desk", workflowId: "refund-desk", kind: "tool",
  nodeId: "refund-desk", label: "issue_refund", key: "refund-1", checkpointId: "cp", reason: "Refunds move money.", input: { order: "A-1042", amount: 80 },
  answerSchema: null, breakpoint: null,
  tool: { toolName: "issue_refund", callId: "refund-1", tag: null, risk: null, inputSchema: {
    type: "object", properties: { order: { type: "string", title: "Order" }, amount: { type: "number", title: "Amount (EUR)", maximum: 100 } }
  } },
  decisions: ["approve", "reject", "respond"], status: "resolved", createdAt: "2026-11-27T22:13:00.000Z", updatedAt: "2026-11-27T22:13:30.000Z",
  expiresAt: null,
  resolution: { decision: "approve", reason: null, answer: null, edits: { order: "A-1042", amount: 25 }, actor: "local",
    resolvedAt: "2026-11-27T22:13:30.000Z", receiptId: "rc-1" }
};
const reply = (status: StudioChatAgentMessage["status"], toolCalls: readonly StudioChatToolCall[]): StudioChatAgentMessage =>
  ({ role: "agent", turn: "turn_1", runId: "run_1", status, text: "", error: null, toolCalls });

describe("D: a call answered with an instruction did not run", () => {
  it("reads Not run — instruction sent to the model, not Done", () => {
    const html = renderToStaticMarkup(<ToolCallRow call={responded} />);
    expect(text(html)).toContain("Not run — instruction sent to the model");
    expect(text(html)).not.toContain("Done");
  });

  it("an ordinary result still reads Done", () => {
    expect(text(renderToStaticMarkup(<ToolCallRow call={ran} />))).toContain("Done");
  });
});

describe("G: a call approved with edits shows what it ran with", () => {
  it("the tool row shows the edited arguments in place of Not recorded", () => {
    const html = text(renderToStaticMarkup(<ToolCallRow call={ran} review={edited} />));
    expect(html).not.toContain("Not recorded");
    expect(html).toContain("Edited before it ran");
    expect(html).toContain("25");
    expect(html).toContain("A-1042");
  });

  it("the decided card reads Approved with edits — running while the call runs, with the arguments it runs with", () => {
    const html = text(renderToStaticMarkup(<ChatToolDecided ask={edited} reply={reply("running", [])} />));
    expect(html).toContain("Approved with edits — running");
    expect(html).not.toContain("Done");
    expect(html).not.toContain("Not recorded");
    expect(html).toContain("Amount (EUR)");
    expect(html).toContain("25");
    expect(html).toContain("was 80");
  });

  it("reads Done once the call has its result", () => {
    const html = text(renderToStaticMarkup(<ChatToolDecided ask={edited} reply={reply("succeeded", [ran])} />));
    expect(html).toContain("Done");
    expect(html).not.toContain("running");
    expect(html).toContain("25");
  });

  it("is the shown run's latest tool call approved with edits", () => {
    const plain: StudioInterrupt = { ...edited, id: "run_1:tool:refund-0", resolution: { ...edited.resolution!, edits: undefined as never, resolvedAt: "2026-11-27T22:14:00.000Z" } };
    delete (plain.resolution as { edits?: unknown }).edits;
    const pending: StudioInterrupt = { ...edited, id: "run_1:tool:refund-3", status: "pending", resolution: null };
    const other: StudioInterrupt = { ...edited, id: "run_2:tool:refund-1", runId: "run_2" };
    const known = { [edited.id]: edited, [plain.id]: plain, [pending.id]: pending, [other.id]: other };
    expect(decidedToolAsk(known, "thread_1", "run_1")).toBe(edited);
    expect(decidedToolAsk(known, "thread_1", "run_9")).toBeUndefined();
    expect(decidedToolAsk(known, undefined, "run_1")).toBeUndefined();
  });
});
