// @vitest-environment jsdom
// round 6: the approval card as the round-5 walk graded it. Deterministic fixtures only (the walk's own interrupts,
// as GET /studio/v1/interrupts listed them), no server and no model.
// G2: while a reply waits on its tool card, the reply says "Waiting for you", not "Writing…" or "Running".
// G3: Respond's button sits under its instruction box, below the Approve and Reject row.
// G4: a workflow approval's edited input reads "Approve with edits", as the tool card does.
// G5: a value the schema refuses blocks Approve (disabled) and one line says what to enter.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatMessage, StudioClient, StudioInterrupt } from "@omega/studio-protocol/client";
import { DecisionCard } from "./DecisionCard.js";
import { Transcript } from "../chat/Transcript.js";
import { approvalBlockedWords } from "../calls/approval-blocked.js";
import { formFromSchema } from "../input/form-schema.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const transport = vi.hoisted(() => ({ send: vi.fn(), getRun: vi.fn(async () => ({ steps: [] })) }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = { connection: { call: (request: (api: StudioClient) => unknown) => request(transport as unknown as StudioClient) }, epoch: 1, gate: { kind: "ready" } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));

const base = {
  runId: "run_1", threadId: "thread_1", entryId: "refund-desk", workflowId: "refund-desk", checkpointId: "cp", answerSchema: null,
  breakpoint: null, status: "pending", resolution: null, createdAt: "2026-11-28T02:38:15.180Z", updatedAt: "2026-11-28T02:38:15.180Z", expiresAt: null
} as const;

const REFUND_SCHEMA = {
  type: "object", properties: { order: { type: "string", title: "Order", minLength: 1 }, amount: { type: "number", title: "Amount (EUR)", minimum: 1, maximum: 100 } },
  required: ["order", "amount"], additionalProperties: false
};

/** s1: issue_refund as the round-6 server lists it. */
const refund: StudioInterrupt = {
  ...base, id: "run_1:tool:refund-1", kind: "tool", nodeId: "refund-desk", label: "issue_refund", key: "refund-1", reason: "Refunds move money.",
  input: { order: "A-1042", amount: 80 },
  tool: { toolName: "issue_refund", callId: "refund-1", tag: null, risk: null, inputSchema: REFUND_SCHEMA },
  decisions: ["approve", "edit", "reject", "respond"]
};

/** s5c: Refund edit, allowedDecisions ["approve","edit","reject"], with its step's inputSchema. */
const edit: StudioInterrupt = {
  ...base, id: "run_5:approval:review", workflowId: "refund-edit", entryId: "refund-edit", kind: "approval", nodeId: "review", label: null,
  key: "refund-edit", reason: "Check the refund, change the amount if needed.", input: { order: "A-4004", amount: 80 }, tool: null,
  decisions: ["approve", "edit", "reject"], allowedDecisions: ["approve", "edit", "reject"],
  inputSchema: { type: "object", properties: { order: { type: "string" }, amount: { type: "number", maximum: 100 } }, required: ["order", "amount"] }
};

let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => root!.unmount());
  host?.remove();
  host = undefined; root = undefined;
  transport.send.mockReset();
});

async function mount(node: ReactElement): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
  return host;
}
const card = (interrupt: StudioInterrupt, asker: string) => (
  <DecisionCard interrupt={interrupt} asker={asker} view={undefined} title={(id) => id} onDecided={() => undefined} onSelectNode={() => undefined}
    canOpenRecord={false} mayTakeFocus={() => false} />
);
const approveButton = (element: HTMLElement) => element.querySelector<HTMLButtonElement>('[data-testid="decision-approve"]')!;
async function change(field: HTMLInputElement, value: string) {
  await act(async () => { field.value = value; Simulate.change(field); });
}
async function openEditor(element: HTMLElement): Promise<HTMLInputElement> {
  await act(async () => { Simulate.click(element.querySelector('[data-testid="tool-edit"]')!); });
  await vi.waitFor(() => expect(element.querySelector('input[data-field="/amount"]')).not.toBeNull());
  return element.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
}
const follows = (first: Element, second: Element) => (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe("G2: the reply waiting on its tool card reads as the card does", () => {
  const reply = (status: "running" | "succeeded", text = ""): StudioChatMessage =>
    ({ role: "agent", turn: "t1", runId: "run_1", status, text, error: null,
      toolCalls: [{ id: "refund-1", name: "issue_refund", arguments: { order: "A-1042", amount: 80 }, ok: null, result: null }] } as unknown as StudioChatMessage);
  const show = (messages: readonly StudioChatMessage[], waitingOn?: StudioInterrupt) => mount(
    <Transcript messages={messages} navigation={messages.map(() => ({ choices: [], index: 0 }))} title="Refund Desk" loading={false}
      showTools actions={false} onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} waitingOn={waitingOn} />);

  it("says Waiting for you, with no Writing… and no Running, while the card waits", async () => {
    const element = await show([reply("running")], refund);
    expect(element.textContent).not.toContain("Writing…");
    expect(element.textContent).not.toContain("Running");
    expect(element.querySelector('[data-testid="chat-reply-status"]')?.getAttribute("data-status")).toBe("waiting");
    expect(element.querySelector('[data-testid="chat-reply-status"]')?.textContent).toContain("Waiting for you");
    expect(element.querySelector('[data-testid="chat-tool-call"]')?.textContent).toContain("Waiting for you");
  });

  it("says Writing… and Running for a reply with no card waiting on it", async () => {
    const element = await show([reply("running")], { ...refund, runId: "run_other" });
    expect(element.textContent).toContain("Writing…");
    expect(element.querySelector('[data-testid="chat-reply-status"]')?.textContent).toContain("Running");
  });
});

describe("G3: Respond follows its instruction box", () => {
  it("puts the instruction box first, Respond under it, and keeps Approve and Reject in their row", async () => {
    const element = await mount(card(refund, "Refund Desk"));
    const box = element.querySelector('[data-testid="respond-text"]')!;
    const respond = element.querySelector('[data-testid="decision-respond"]')!;
    expect(respond.textContent).toBe("Respond instead — skips this call");
    expect(follows(box, respond)).toBe(true);
    expect(follows(approveButton(element), box)).toBe(true);
    const row = approveButton(element).closest(".decision-actions")!;
    expect(row.querySelector('[data-testid="decision-reject"]')).not.toBeNull();
    expect(row.querySelector('[data-testid="decision-respond"]')).toBeNull();
  });

  it("sends the instruction typed in the box above it with one click", async () => {
    transport.send.mockResolvedValue({ interrupt: { ...refund, status: "resolved" }, receipt: { id: "rc", actor: "local", at: base.createdAt } });
    const element = await mount(card(refund, "Refund Desk"));
    const box = element.querySelector<HTMLTextAreaElement>('[data-testid="respond-text"]')!;
    await act(async () => { box.value = "Do not pay this refund."; Simulate.change(box); });
    await act(async () => { Simulate.click(element.querySelector('[data-testid="decision-respond"]')!); });
    expect(element.textContent).not.toContain("Add an instruction to respond.");
    expect(JSON.stringify(transport.send.mock.calls[0])).toContain("Do not pay this refund.");
  });
});

describe("G4: the workflow card's edited input reads Approve with edits", () => {
  it("says Approve, then Approve with edits once the amount is changed", async () => {
    const element = await mount(card(edit, "Review"));
    expect(approveButton(element).textContent).toBe("Approve");
    await change(element.querySelector<HTMLInputElement>('input[data-field="/amount"]')!, "60");
    expect(element.querySelector('[data-testid="approval-input-edited"]')?.textContent).toBe("Edited: amount");
    expect(approveButton(element).textContent).toBe("Approve with edits");
  });
});

describe("G5: a value the schema refuses blocks Approve", () => {
  it("the tool card: Approve disabled, and the line names the amount to enter", async () => {
    const element = await mount(card(refund, "Refund Desk"));
    const amount = await openEditor(element);
    await change(amount, "5000");
    expect(element.textContent).toContain("Amount (EUR) must be at most 100.");
    const approve = approveButton(element);
    expect(approve.disabled).toBe(true);
    expect(approve.getAttribute("aria-disabled")).toBe("true");
    expect(approve.textContent).toBe("Approve with edits");
    const line = element.querySelector('[data-testid="decision-blocked"]')!;
    expect(line.textContent).toBe("Approval is blocked. Enter an amount of EUR 100 or less, then approve the edit.");
    expect(approve.getAttribute("aria-describedby")).toBe(line.id);
    await act(async () => { Simulate.click(approve); });
    expect(transport.send).not.toHaveBeenCalled();
    await change(amount, "25");
    expect(element.querySelector('[data-testid="decision-blocked"]')).toBeNull();
    expect(approveButton(element).disabled).toBe(false);
    expect(approveButton(element).hasAttribute("aria-disabled")).toBe(false);
  });

  it("the workflow card: Approve disabled, and the line names the amount to enter", async () => {
    const element = await mount(card(edit, "Review"));
    const amount = element.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
    await change(amount, "500");
    expect(approveButton(element).disabled).toBe(true);
    expect(approveButton(element).getAttribute("aria-disabled")).toBe("true");
    expect(element.querySelector('[data-testid="decision-blocked"]')?.textContent)
      .toBe("Approval is blocked. Enter an amount of 100 or less, then approve the edit.");
    await change(amount, "60");
    expect(element.querySelector('[data-testid="decision-blocked"]')).toBeNull();
    expect(approveButton(element).disabled).toBe(false);
  });

  it("words the line from the field's title, unit and bound", () => {
    const field = (schema: object) => {
      const form = formFromSchema({ type: "object", properties: { value: schema } });
      if (!form.ok || form.field.kind !== "object") throw new Error("Expected an object form for the fixture");
      const value = form.field.properties[0];
      if (!value) throw new Error("Expected a value field in the fixture");
      return value.field;
    };
    const words = (schema: object, message: string) => approvalBlockedWords({ path: "/value", message, field: field(schema) }, "Approve with edits");
    expect(words({ type: "number", title: "Amount (EUR)", maximum: 100 }, "Amount (EUR) must be at most 100."))
      .toBe("Approval is blocked. Enter an amount of EUR 100 or less, then approve the edit.");
    expect(words({ type: "number", title: "Weight (kg)", minimum: 2 }, "Weight (kg) must be at least 2."))
      .toBe("Approval is blocked. Enter a weight of 2 kg or more, then approve the edit.");
    expect(words({ type: "string", title: "Order" }, "Fill in Order."))
      .toBe("Approval is blocked. Fix Order, then approve the edit.");
  });
});
