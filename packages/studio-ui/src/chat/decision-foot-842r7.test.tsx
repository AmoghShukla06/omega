// @vitest-environment jsdom
// round 7 (blind grade r3, s3 at 1280x800 and 390x844): in Chat's tool card the sticky decision foot ("Reason
// (required to reject)", Approve, Reject, the instruction box and Respond) lay over the Amount box the person had just
// typed 25 into, and hid "Edited: amount" before approval. The card keeps the edited field and the edit summary clear of
// the foot: the scroller reserves the foot's measured height as its bottom scroll padding, and an edit (or a focused
// field) scrolls up by what the foot covers, and not past the card's sticky head. Approve names the value it approves
// ("Approve EUR 25 (was EUR 80)") when the edit is one number with a unit, else it reads "Approve with edits", and the
// blocked sentence names the button as it reads. jsdom cannot lay out, so the geometry is stubbed: the foot, the head,
// the field and the summary say where they are, and the test reads where the scroller moved.
// Deterministic fixtures only: no server and no model.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt } from "@omega/studio-protocol/client";
import { DecisionCard } from "../interrupts/DecisionCard.js";
import { approveEditWords } from "../calls/approval-blocked.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const transport = vi.hoisted(() => ({ send: vi.fn(async () => ({})), getRun: vi.fn(async () => ({ steps: [] })) }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = { connection: { call: (request: (api: StudioClient) => unknown) => request(transport as unknown as StudioClient) }, epoch: 1, gate: { kind: "ready" } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(path.join(src, "chat/chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** The declarations of the first top-level rule whose selector list is exactly `selector`. */
const rule = (selector: string) => css.match(new RegExp(`(?:^|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`))?.[1] ?? "";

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
 * at 492..740 (its natural place is lower, so the scroller can move the arguments up under the head), the Amount box at
 * 470..505 and "Edited: amount" under it at 515..535, both inside the scrolled content.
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
    return rect(0, 0);
  });
  // The sticky rules are chat.css's, which jsdom does not load: the head and the foot say so inline.
  element.querySelector<HTMLElement>(".decision-head")!.style.position = "sticky";
  element.querySelector<HTMLElement>(".decision-foot")!.style.position = "sticky";
  return scroller;
}

describe("s3: Approve names the value it approves", () => {
  it("reads Approve EUR 25 (was EUR 80) once the amount is 25, and sends the edited arguments", async () => {
    const element = await mountInChat();
    const amount = await openEditor(element);
    expect(approveButton(element).textContent).toBe("Approve");
    await change(amount, "25");
    expect(element.querySelector('[data-testid="tool-edited"]')?.textContent).toBe("Edited: amount");
    expect(approveButton(element).textContent).toBe("Approve EUR 25 (was EUR 80)");
    await act(async () => { Simulate.click(approveButton(element)); });
    expect(JSON.stringify(transport.send.mock.calls[0])).toContain('"amount":25');
  });

  it("reads Approve with edits while the amount is refused, and the blocked sentence names that button", async () => {
    const element = await mountInChat();
    const amount = await openEditor(element);
    await change(amount, "5000");
    expect(approveButton(element).textContent).toBe("Approve with edits");
    expect(element.querySelector('[data-testid="decision-blocked"]')?.textContent)
      .toBe("Approval is blocked. Enter an amount of EUR 100 or less, then approve the edit.");
  });

  it("reads Approve with edits when the edit is not one number with a unit", async () => {
    const element = await mountInChat();
    await openEditor(element);
    await change(element.querySelector<HTMLInputElement>('input[data-field="/order"]')!, "A-2000");
    expect(approveButton(element).textContent).toBe("Approve with edits");
    expect(approveEditWords(SCHEMA, { order: "A-1042", amount: 80 }, { order: "A-2000", amount: 25 }, ["order", "amount"])).toBe("Approve with edits");
    expect(approveEditWords({ properties: { weight: { type: "number", title: "Weight (kg)" } } }, { weight: 1 }, { weight: 2.5 }, ["weight"]))
      .toBe("Approve 2.5 kg (was 1 kg)");
    expect(approveEditWords({ properties: { amount: { type: "number" } } }, { amount: 80 }, { amount: 60 }, ["amount"])).toBe("Approve with edits");
    expect(approveEditWords(SCHEMA, { order: "A-1042", amount: 80 }, undefined, [])).toBe("Approve with edits");
  });
});

describe("s3: the sticky foot does not lie over the edited field or Edited: amount", () => {
  it("scrolls the edited Amount box and Edited: amount above the foot as the edit lands", async () => {
    const element = await mountInChat();
    const amount = await openEditor(element);
    const scroller = stubLayout(element);
    expect(scroller.scrollTop).toBe(0);
    amount.focus();
    await change(amount, "25");
    // Edited: amount ended at 535 under a foot from 492: the scroller moved the content up so both clear it.
    const foot = element.querySelector<HTMLElement>(".decision-foot")!.getBoundingClientRect();
    expect(amount.getBoundingClientRect().bottom).toBeLessThanOrEqual(foot.top);
    expect(element.querySelector<HTMLElement>('[data-testid="tool-edited"]')!.getBoundingClientRect().bottom).toBeLessThanOrEqual(foot.top);
    // And not up under the card's sticky head.
    expect(amount.getBoundingClientRect().top).toBeGreaterThanOrEqual(element.querySelector<HTMLElement>(".decision-head")!.getBoundingClientRect().bottom);
  });

  it("scrolls a field that takes focus clear of the foot", async () => {
    const element = await mountInChat();
    const amount = await openEditor(element);
    const scroller = stubLayout(element);
    await act(async () => { amount.focus(); Simulate.focus(amount); });
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(amount.getBoundingClientRect().bottom).toBeLessThanOrEqual(element.querySelector<HTMLElement>(".decision-foot")!.getBoundingClientRect().top);
  });

  it("leaves the scroller where it is when nothing edited sits under the foot", async () => {
    const element = await mountInChat();
    await openEditor(element);
    const scroller = stubLayout(element);
    const order = element.querySelector<HTMLInputElement>('input[data-field="/order"]')!;
    await act(async () => { order.focus(); Simulate.focus(order); });
    expect(scroller.scrollTop).toBe(0);
  });

  it("reserves the foot's measured height as the scroller's bottom scroll padding", async () => {
    const element = await mountInChat();
    await openEditor(element);
    const foot = element.querySelector<HTMLElement>(".decision-foot")!;
    Object.defineProperty(foot, "offsetHeight", { configurable: true, value: 248 });
    const amount = element.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
    await change(amount, "25");
    const scroller = element.querySelector<HTMLElement>('[data-testid="scroller"]')!;
    expect(scroller.style.getPropertyValue("--decision-foot-height")).toBe("248px");
    // chat.css reads it: the bottom scroll padding is the foot's height plus a gap, with the old figure as its fallback.
    expect(rule(".chat-decision")).toMatch(/scroll-padding-bottom:\s*calc\(var\(--decision-foot-height,\s*\d+px\)\s*\+\s*\d+px\)/);
  });
});
