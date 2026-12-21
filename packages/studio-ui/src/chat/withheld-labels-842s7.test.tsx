// S7: chat uses one label for a masked edit, and the folded decision card still shows names only.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioChatToolCall, StudioInterrupt } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { DecisionCard } from "../interrupts/DecisionCard.js";
import { EDITED_VALUE_WITHHELD } from "../receipts/withheld-labels.js";
import { ChatToolDecided } from "./ChatToolDecided.js";
import { ToolCallRow, VALUE_WITHHELD } from "./ToolCallRow.js";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const mask = "reviewer note withheld";
const call: StudioChatToolCall = { id: "refund-3", name: "issue_refund", arguments: { order: "A-1043", amount: 25 }, ok: true, error: null, result: { ok: true } };
const approvedWith = (amount: number | string): StudioInterrupt => ({
  id: "run_1:tool:refund-3", runId: "run_1", threadId: "thread_1", entryId: "refund-desk", workflowId: "refund-desk", kind: "tool",
  nodeId: "refund-desk", label: "issue_refund", key: "refund-3", checkpointId: "cp", reason: "Refunds move money.", input: { order: "A-1043", amount: 80 },
  answerSchema: null, breakpoint: null,
  tool: { toolName: "issue_refund", callId: "refund-3", tag: null, risk: null, inputSchema: {
    type: "object", properties: { order: { type: "string", title: "Order" }, amount: { type: "number", title: "Amount (EUR)" } }
  } },
  decisions: ["approve", "reject"], status: "resolved", createdAt: "2026-11-27T21:59:00.000Z", updatedAt: "2026-11-27T22:00:00.000Z",
  expiresAt: null,
  resolution: { decision: "approve", reason: null, answer: null, edits: { order: "A-1043", amount }, actor: "local",
    resolvedAt: "2026-11-27T22:00:00.000Z", receiptId: "rc-3" }
});
const masked = approvedWith(mask);

function expectMaskedEdit(html: string) {
  const shown = text(html);
  expect(shown).toContain("Amount (EUR) Edited value withheld (content capture off) (edited; was 80)");
  expect(shown).toContain("Order A-1043");
  expect(shown).not.toContain(mask);
  expect(shown).not.toContain("Value withheld in this view");
  expect(shown).not.toContain("25");
}

describe("S7: edited values with capture off", () => {
  it("uses the shared label as the ToolCallRow export", () => {
    expect(VALUE_WITHHELD).toBe(EDITED_VALUE_WITHHELD);
  });

  it("shows the label and original value in tool-call Arguments", () => {
    expectMaskedEdit(renderToStaticMarkup(<ToolCallRow call={call} review={masked} captureOff />));
  });

  it("shows the label and original value in the decided chat card", () => {
    expectMaskedEdit(renderToStaticMarkup(<ChatToolDecided ask={masked} reply={undefined} captureOff />));
  });

  it.each([25, mask])("shows the recorded edit %s in the decided chat card without captureOff", (amount) => {
    const shown = text(renderToStaticMarkup(<ChatToolDecided ask={approvedWith(amount)} reply={undefined} />));
    expect(shown).toContain(`Amount (EUR) ${amount} (edited; was 80)`);
    expect(shown).toContain("Order A-1043");
    expect(shown).not.toContain(EDITED_VALUE_WITHHELD);
  });

  it("keeps an unedited argument that literally equals the API placeholder as its value", () => {
    const ask = { ...masked, input: { order: mask, amount: 80 },
      resolution: { ...masked.resolution!, edits: { order: mask, amount: mask } } };
    const row = text(renderToStaticMarkup(<ToolCallRow call={call} review={ask} captureOff />));
    const card = text(renderToStaticMarkup(<ChatToolDecided ask={ask} reply={undefined} captureOff />));
    for (const shown of [row, card]) {
      expect(shown).toContain(`Order ${mask} Amount (EUR) ${EDITED_VALUE_WITHHELD} (edited; was 80)`);
      expect(shown).not.toContain(`was ${mask}`);
    }
  });

  it("still marks an edit when the original string equals the display label", () => {
    const ask = { ...masked, input: { order: EDITED_VALUE_WITHHELD, amount: 80 },
      resolution: { ...masked.resolution!, edits: { order: mask, amount: 80 } } };
    const row = text(renderToStaticMarkup(<ToolCallRow call={call} review={ask} captureOff />));
    const card = text(renderToStaticMarkup(<ChatToolDecided ask={ask} reply={undefined} captureOff />));
    const edited = `Order ${EDITED_VALUE_WITHHELD} (edited; was ${EDITED_VALUE_WITHHELD})`;
    expect.soft(row).toContain(edited);
    expect(card).toContain(edited);
  });

  it("shows the withheld label as plain text, not as a code value", () => {
    for (const html of [renderToStaticMarkup(<ToolCallRow call={call} review={masked} captureOff />),
      renderToStaticMarkup(<ChatToolDecided ask={masked} reply={undefined} captureOff />)]) {
      expect(html).toMatch(/<span class="quiet argument-withheld" data-testid="argument-withheld">Edited value withheld \(content capture off\)<\/span>/);
      expect(html).not.toContain(`<code>${EDITED_VALUE_WITHHELD}</code>`);
      expect(html).toContain("<code>A-1043</code>");
    }
  });

  it("keeps the folded DecisionCard to edited names when the server masked the edits", () => {
    // Static rendering runs no connection effects; the masked interrupt is the capture-off projection.
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    const html = renderToStaticMarkup(<ConnectionProvider connection={connection}>
      <DecisionCard interrupt={masked} asker="Refund" view={undefined} title={(id) => id} onDecided={() => undefined}
        onSelectNode={() => undefined} canOpenRecord={false} />
    </ConnectionProvider>);
    expect(html).toContain('data-testid="decided"');
    const shown = text(html);
    expect(shown).toMatch(/^Approved by you · issue_refund · [^·]+ · amount edited$/);
    expect(shown).not.toMatch(/reviewer note withheld|withheld in this view|Edited value withheld|\b(?:25|80)\b|A-1043/i);
  });
});
