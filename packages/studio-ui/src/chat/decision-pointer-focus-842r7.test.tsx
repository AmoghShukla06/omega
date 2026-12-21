// @vitest-environment jsdom
// round 7 (lens, probe3 at 1280x800 and 390x844): with Amount edited to 25 and the card scrolled back to its top,
// "Edited: amount" sits under Chat's sticky decision foot. A press on "Raw JSON" focused the link on mousedown, the card
// scrolled 64 px to bring the edit line clear of the foot before mouseup, and the click landed elsewhere: the first click
// did nothing. A field that takes focus from a pointer is not moved under the pointer; keyboard focus and edits keep
// scrolling the edited field and the edit line clear of the foot. jsdom cannot lay out, so the geometry is stubbed as in
// decision-foot-842r7.test.tsx. Deterministic fixtures only: no server and no model.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt } from "@omega/studio-protocol/client";
import { DecisionCard } from "../interrupts/DecisionCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const transport = vi.hoisted(() => ({ send: vi.fn(async () => ({})), getRun: vi.fn(async () => ({ steps: [] })) }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = { connection: { call: (request: (api: StudioClient) => unknown) => request(transport as unknown as StudioClient) }, epoch: 1, gate: { kind: "ready" } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));

const SCHEMA = {
  type: "object", properties: { order: { type: "string", title: "Order", minLength: 1 }, amount: { type: "number", title: "Amount (EUR)", minimum: 1, maximum: 100 } },
  required: ["order", "amount"], additionalProperties: false
};
/** s3: issue_refund as the round-6 server lists it. */
const refund: StudioInterrupt = {
  runId: "run_1", threadId: "thread_1", entryId: "refund-desk", workflowId: "refund-desk", checkpointId: "cp", answerSchema: null,
  breakpoint: null, status: "pending", resolution: null, createdAt: "2026-11-28T02:38:15.180Z", updatedAt: "2026-11-28T02:38:15.180Z", expiresAt: null,
  id: "run_1:tool:refund-1", kind: "tool", nodeId: "refund-desk", label: "issue_refund", key: "refund-1", reason: "Refunds move money.",
  input: { order: "A-1042", amount: 80 },
  tool: { toolName: "issue_refund", callId: "refund-1", tag: null, risk: null, inputSchema: SCHEMA },
  decisions: ["approve", "edit", "reject", "respond"]
} as unknown as StudioInterrupt;

let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => root!.unmount());
  host?.remove();
  host = undefined; root = undefined;
  vi.restoreAllMocks();
  transport.send.mockClear();
});

/** The card as ChatAsk places it: inside `.chat-decision`, the scroller above the message box (its overflow inline, for jsdom). */
async function mountInChat(): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <div className="chat-decision" data-testid="scroller" style={{ overflow: "auto" }}>
      <DecisionCard interrupt={refund} asker="Refund Desk" view={undefined} title={(id) => id} onDecided={() => undefined}
        onSelectNode={() => undefined} canOpenRecord={false} mayTakeFocus={() => false} />
    </div>));
  return host;
}
const approveButton = (element: HTMLElement) => element.querySelector<HTMLButtonElement>('[data-testid="decision-approve"]')!;
async function openEditor(element: HTMLElement): Promise<HTMLInputElement> {
  await act(async () => { Simulate.click(element.querySelector('[data-testid="tool-edit"]')!); });
  await vi.waitFor(() => expect(element.querySelector('input[data-field="/amount"]')).not.toBeNull());
  return element.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
}
async function change(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => { field.value = value; Simulate.change(field); });
}

/** A rect at `top`..`bottom` (the card is 340 px wide; only the vertical edges matter here). */
const rect = (top: number, bottom: number) => ({ top, bottom, left: 16, right: 356, width: 340, height: bottom - top, x: 16, y: top, toJSON: () => ({}) }) as DOMRect;

/**
 * Lays the card out as the 390x844 shot had it, moved by the scroller's scrollTop: the head sticks at 210..305, the foot
 * at 492..740 (its natural place is lower, so the scroller can move the arguments up under the head), "Raw JSON" at
 * 380..396, the Amount box at 470..505 and "Edited: amount" under it at 515..535, all inside the scrolled content.
 */
function stubLayout(element: HTMLElement): HTMLElement {
  const scroller = element.querySelector<HTMLElement>('[data-testid="scroller"]')!;
  const at = (top: number, bottom: number) => () => rect(top - scroller.scrollTop, bottom - scroller.scrollTop);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return rect(210, 740);
    if (this.classList.contains("decision-head")) return rect(210, 305);
    if (this.classList.contains("decision-foot")) return rect(492, 740);
    if (this.matches('input[data-field="/amount"]')) return at(470, 505)();
    if (this.matches('[data-testid="tool-edited"]')) return at(515, 535)();
    if (this.matches('input[data-field="/order"]')) return at(330, 365)();
    if (this.matches('[data-testid="tool-mode"]')) return at(380, 396)();
    return rect(0, 0);
  });
  // The sticky rules are chat.css's, which jsdom does not load: the head and the foot say so inline.
  element.querySelector<HTMLElement>(".decision-head")!.style.position = "sticky";
  element.querySelector<HTMLElement>(".decision-foot")!.style.position = "sticky";
  return scroller;
}

const press = async (target: HTMLElement) => {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    target.focus();
    Simulate.focus(target);
  });
};
const release = async (target: HTMLElement) => {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    target.click();
  });
};

describe("a pointer press does not move the control under the pointer", () => {
  it("leaves the card where it is while Raw JSON is pressed, and the click switches to Raw JSON", async () => {
    const element = await mountInChat();
    const amount = await openEditor(element);
    const scroller = stubLayout(element);
    await change(amount, "25");
    // The person scrolls the card back to its top: Edited: amount (515..535) is under the foot (from 492) again.
    scroller.scrollTop = 0;
    const link = element.querySelector<HTMLButtonElement>('[data-testid="tool-mode"]')!;
    expect(link.textContent).toBe("Raw JSON");
    await press(link);
    expect(scroller.scrollTop).toBe(0);
    await release(link);
    expect(element.querySelector('[data-testid="tool-raw"]')).not.toBeNull();
  });

  it("leaves the card where it is while the Amount box is pressed", async () => {
    const element = await mountInChat();
    const amount = await openEditor(element);
    const scroller = stubLayout(element);
    await press(amount);
    expect(scroller.scrollTop).toBe(0);
    await release(amount);
    expect(scroller.scrollTop).toBe(0);
  });

  it("scrolls a field that takes keyboard focus after a click clear of the foot", async () => {
    const element = await mountInChat();
    const amount = await openEditor(element);
    const scroller = stubLayout(element);
    const order = element.querySelector<HTMLInputElement>('input[data-field="/order"]')!;
    await press(order);
    await release(order);
    await act(async () => {
      order.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      amount.focus();
      Simulate.focus(amount);
    });
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(amount.getBoundingClientRect().bottom).toBeLessThanOrEqual(element.querySelector<HTMLElement>(".decision-foot")!.getBoundingClientRect().top);
  });
});
