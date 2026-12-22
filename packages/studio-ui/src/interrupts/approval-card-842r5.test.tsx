// @vitest-environment jsdom
// round 5: the approval card as the round-4 walk graded it. Deterministic fixtures only (the walk's own interrupts,
// as GET /studio/v1/interrupts listed them), no server and no model.
// C: a card offers only the decisions its interrupt lists and its allowedDecisions take; a reject-only card says so.
// E: the tool card shows the API's reason, edits only after an explicit "Edit arguments", and its Respond says it skips the call.
// F: an edited argument is checked against the tool's schema while it is typed, before any Approve.
// H: a handoff gate says why it offers no edit and no instruction, with the agents' names.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioGraphDocument, StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { DecisionCard } from "./DecisionCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const transport = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: {
  call: (request: (api: StudioClient) => unknown) => request(transport as unknown as StudioClient)
} }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));

const base = {
  runId: "run_1", threadId: "thread_1", entryId: "refund-desk", workflowId: "refund-desk", checkpointId: "cp", answerSchema: null,
  breakpoint: null, status: "pending", resolution: null, createdAt: "2026-11-27T22:39:32.305Z", updatedAt: "2026-11-27T22:39:32.305Z", expiresAt: null
} as const;

/** s1: issue_refund as the walk's interrupt list had it. */
const refund: StudioInterrupt = {
  ...base, id: "run_1:tool:refund-1", kind: "tool", nodeId: "refund-desk", label: "issue_refund", key: "refund-1", reason: "Refunds move money.",
  input: { order: "A-1042", amount: 80 },
  tool: { toolName: "issue_refund", callId: "refund-1", tag: null, risk: null, inputSchema: {
    type: "object", properties: { order: { type: "string", title: "Order", minLength: 1 }, amount: { type: "number", title: "Amount (EUR)", minimum: 1, maximum: 100 } },
    required: ["order", "amount"], additionalProperties: false
  } },
  decisions: ["approve", "reject", "respond"]
};

/** s5a: Refund hold, allowedDecisions ["reject"]. */
const hold: StudioInterrupt = {
  ...base, id: "run_2:approval:hold", workflowId: "refund-hold", entryId: "refund-hold", kind: "approval", nodeId: "hold", label: null, key: "refund-hold",
  reason: "This refund can only be stopped here.", input: { order: "A-2001", amount: 40 }, tool: null, decisions: ["reject"], allowedDecisions: ["reject"]
};

/** s5b: Refund review, allowedDecisions ["approve","reject"] while the round-4 server listed respond in `decisions`. */
const review: StudioInterrupt = {
  ...base, id: "run_3:approval:review", workflowId: "refund-review", entryId: "refund-review", kind: "approval", nodeId: "review", label: null,
  key: "refund-review", reason: "Check the refund before it is paid.", input: { order: "A-3003", amount: 80 }, tool: null,
  decisions: ["approve", "reject", "respond"], allowedDecisions: ["approve", "reject"]
};

/** s6: the handoff gate from triage to security. */
const handoff: StudioInterrupt = {
  ...base, id: "run_4:approval:security", workflowId: "handoff-desk", entryId: "handoff-desk", kind: "approval", nodeId: "security", label: null,
  key: "handoff:triage-security", reason: "Handoff from triage to security requires approval (handoffPolicies requireApproval).",
  input: "Triage read: My account was taken over.. Handing this to Security.", tool: null, decisions: ["approve", "reject"]
};
const handoffView = { steps: [
  { nodeId: "input", kind: "input", status: "succeeded", output: "My account was taken over." },
  { nodeId: "triage", kind: "agent", status: "succeeded", output: "Triage read: My account was taken over.. Handing this to Security." },
  { nodeId: "security", kind: "agent", status: "waiting" }
] } as unknown as StudioRunView;
const holdView = { steps: [
  { nodeId: "input", kind: "input", status: "succeeded", output: { order: "A-2001", amount: 40 } },
  { nodeId: "hold", kind: "approval", status: "waiting" }
] } as unknown as StudioRunView;
const names: Record<string, string> = { triage: "Triage", security: "Security", hold: "Hold", review: "Review", input: "Input" };
const title = (id: string) => names[id] ?? id;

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
const card = (interrupt: StudioInterrupt, asker: string, view?: StudioRunView, graph?: StudioGraphDocument) => (
  <DecisionCard interrupt={interrupt} asker={asker} view={view} title={title} onDecided={() => undefined} onSelectNode={() => undefined}
    canOpenRecord={false} mayTakeFocus={() => false} graph={graph} />
);
const testIds = (element: HTMLElement, id: string) => [...element.querySelectorAll(`[data-testid="${id}"]`)];
const head = (element: HTMLElement) => element.querySelector(".decision-head strong")?.textContent ?? "";
async function change(field: HTMLInputElement, value: string) {
  await act(async () => { field.value = value; Simulate.change(field); });
}
async function openEditor(element: HTMLElement): Promise<void> {
  const edit = element.querySelector<HTMLButtonElement>('[data-testid="tool-edit"]');
  expect(edit?.textContent).toBe("Edit arguments");
  await act(async () => { Simulate.click(edit!); });
  await vi.waitFor(() => expect(element.querySelector('input[data-field="/amount"]')).not.toBeNull());
}

describe("C: the card offers the decisions its interrupt takes", () => {
  it("a reject-only gate offers Reject alone and is not headed as an approval", async () => {
    const element = await mount(card(hold, "Hold", holdView));
    expect(testIds(element, "decision-reject")).toHaveLength(1);
    expect(testIds(element, "decision-approve")).toHaveLength(0);
    expect(testIds(element, "decision-respond")).toHaveLength(0);
    expect(head(element)).not.toContain("needs your approval");
    expect(head(element)).toBe("Hold is a reject-only gate");
    expect(element.querySelector('[data-testid="decision"]')?.getAttribute("aria-label")).toBe("Hold is a reject-only gate");
    expect(element.querySelector('[data-testid="decision-approving"]')?.textContent).toContain("What you are reviewing (from Input)");
  });

  it("an approval step whose allowedDecisions lack respond offers no Respond, even when its decisions list it", async () => {
    const element = await mount(card(review, "Review"));
    expect(testIds(element, "decision-approve")).toHaveLength(1);
    expect(testIds(element, "decision-reject")).toHaveLength(1);
    expect(testIds(element, "decision-respond")).toHaveLength(0);
    expect(element.textContent).not.toContain("Instruction for the agent");
    expect(head(element)).toBe("Review needs your approval");
  });

  it("a tool card whose allowedDecisions lack edit offers no Edit arguments, and lacking respond no Respond", async () => {
    const element = await mount(card({ ...refund, allowedDecisions: ["approve", "reject"] }, "Refund Desk"));
    expect(testIds(element, "decision-approve")).toHaveLength(1);
    expect(testIds(element, "tool-edit")).toHaveLength(0);
    expect(testIds(element, "decision-respond")).toHaveLength(0);
  });
});

describe("E: the tool card's reason, explicit edit and Respond", () => {
  it("shows the API's reason and the arguments read-only before Edit arguments is chosen", async () => {
    const element = await mount(card(refund, "Refund Desk"));
    expect(element.querySelector('[data-testid="decision-why"]')?.textContent).toBe("Refunds move money.");
    expect(element.querySelector("input[data-field]")).toBeNull();
    expect(element.querySelector("textarea[data-testid='tool-raw']")).toBeNull();
    const shown = element.querySelector('[data-testid="tool-arguments"]')?.textContent ?? "";
    expect(shown).toContain("Order");
    expect(shown).toContain("A-1042");
    expect(shown).toContain("Amount (EUR)");
    expect(shown).toContain("80");
    await openEditor(element);
    expect(element.querySelector<HTMLInputElement>('input[data-field="/amount"]')?.value).toBe("80");
  });

  it("names Respond as the choice that skips the call", async () => {
    const element = await mount(card(refund, "Refund Desk"));
    expect(element.querySelector('[data-testid="decision-respond"]')?.textContent).toBe("Respond instead — skips this call");
    // Round 6 (G3): the button sits under its instruction box, below the Approve and Reject row (round 6b: both close the
    // foot, so Chat's sticky foot keeps Respond in view; chat/chat-card-reach-842r6b.test.tsx).
    const respond = element.querySelector('[data-testid="decision-respond"]')!;
    expect(element.querySelector('[data-testid="decision-reject"]')!.compareDocumentPosition(respond) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(element.querySelector('[data-testid="respond-text"]')!.compareDocumentPosition(respond) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("approves the model's arguments without opening the editor", async () => {
    transport.send.mockResolvedValue({ interrupt: { ...refund, status: "resolved" }, receipt: { id: "rc", actor: "local", at: base.createdAt } });
    const element = await mount(card(refund, "Refund Desk"));
    await act(async () => { Simulate.click(element.querySelector('[data-testid="decision-approve"]')!); });
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(transport.send.mock.calls[0])).not.toContain("edits");
  });
});

describe("F: edited arguments are checked while they are typed", () => {
  it("shows the schema's error under the field before Approve, and clears it once the value fits", async () => {
    const element = await mount(card(refund, "Refund Desk"));
    await openEditor(element);
    const amount = element.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
    await change(amount, "5000");
    expect(transport.send).not.toHaveBeenCalled();
    expect(element.textContent).toContain("Amount (EUR) must be at most 100.");
    expect(amount.getAttribute("aria-invalid")).toBe("true");
    await change(amount, "25");
    expect(element.textContent).not.toContain("must be at most 100");
    expect(amount.getAttribute("aria-invalid")).toBe("false");
    expect(element.querySelector('[data-testid="tool-edited"]')?.textContent).toContain("amount");
  });
});

describe("H: a handoff gate says why it takes no edit and no instruction", () => {
  it("names the agents the handoff passes between", async () => {
    const element = await mount(card(handoff, "Security", handoffView));
    expect(element.querySelector('[data-testid="decision-handoff"]')?.textContent).toBe(
      "Approve to pass this exact handoff from Triage to Security, or reject to stop it. Edits and instructions do not apply to handoffs.");
    expect(testIds(element, "decision-respond")).toHaveLength(0);
    expect(testIds(element, "approval-input-mode")).toHaveLength(0);
  });

  it("reads the handoff's source from the graph's edge when the run shows no step before it", async () => {
    const graph = { edges: [{ id: "triage-security", source: "triage", target: "security" }] } as unknown as StudioGraphDocument;
    const element = await mount(card(handoff, "Security", undefined, graph));
    expect(element.querySelector('[data-testid="decision-handoff"]')?.textContent).toContain("from Triage to Security");
  });
});
