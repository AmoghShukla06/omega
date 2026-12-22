// @vitest-environment jsdom
// round 7 (verifier, s3 resized): with the tool card open in Chat, Amount set to 25 and the Amount box focused,
// resizing the window from 1440x900 to 390x844 left the sticky decision foot over the Amount box and "Edited: amount"
// (the foot from y=505, Amount at 513-547, Edited at 557-576, the scroller at scrollTop 0). A resize of the foot or of
// its scroller keeps the focused field and the edit summary clear of the foot, as an edit landing does. jsdom cannot lay
// out or observe sizes, so the geometry is stubbed (first as the wide window had it, then as the narrow one) and the
// ResizeObserver is a stand-in the test fires; the test reads where the scroller moved.
// Deterministic fixtures only: no server and no model.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt } from "@omega/studio-protocol/client";
import { DecisionCard } from "../interrupts/DecisionCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const transport = vi.hoisted(() => ({ send: vi.fn(async () => ({})), getRun: vi.fn(async () => ({ steps: [] })) }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = { connection: { call: (request: (api: StudioClient) => unknown) => request(transport as unknown as StudioClient) }, epoch: 1, gate: { kind: "ready" } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));

/** Every ResizeObserver the page made, with what it watches, so the test can say "these changed size". */
const observers: { readonly callback: ResizeObserverCallback; readonly watched: Set<Element>; readonly self: ResizeObserver }[] = [];
class StandInObserver {
  readonly watched = new Set<Element>();
  constructor(callback: ResizeObserverCallback) { observers.push({ callback, watched: this.watched, self: this as unknown as ResizeObserver }); }
  observe(element: Element) { this.watched.add(element); }
  unobserve(element: Element) { this.watched.delete(element); }
  disconnect() { this.watched.clear(); }
}

const SCHEMA = {
  type: "object", properties: { order: { type: "string", title: "Order", minLength: 1 }, amount: { type: "number", title: "Amount (EUR)", minimum: 1, maximum: 100 } },
  required: ["order", "amount"], additionalProperties: false
};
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
  observers.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const rect = (top: number, bottom: number) => ({ top, bottom, left: 16, right: 356, width: 340, height: bottom - top, x: 16, y: top, toJSON: () => ({}) }) as DOMRect;

/** Where things sit, by window: the scroller, the sticky head and foot, and the Amount box and summary before scrolling. */
interface Layout { readonly scroller: readonly [number, number]; readonly head: readonly [number, number]; readonly foot: readonly [number, number];
  readonly amount: readonly [number, number]; readonly edited: readonly [number, number] }
/** 1440x900: the foot sits low, so the edited Amount box and its summary are clear of it with the scroller at the top. */
const WIDE: Layout = { scroller: [244, 760], head: [244, 285], foot: [600, 760], amount: [488, 522], edited: [532, 551] };
/** 390x844 after the resize: the foot wraps taller and starts at 505, over the Amount box (513-547) and the summary (557-576). */
const NARROW: Layout = { scroller: [244, 759], head: [244, 311], foot: [505, 759], amount: [513, 547], edited: [557, 576] };

it("keeps the focused Amount box and Edited: amount clear of the foot when the window narrows from 1440x900 to 390x844", async () => {
  vi.stubGlobal("ResizeObserver", StandInObserver);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <div className="chat-decision" data-testid="scroller" style={{ overflow: "auto" }}>
      <DecisionCard interrupt={refund} asker="Refund Desk" view={undefined} title={(id) => id} onDecided={() => undefined}
        onSelectNode={() => undefined} canOpenRecord={false} mayTakeFocus={() => false} />
    </div>));
  const element = host;
  await act(async () => { Simulate.click(element.querySelector('[data-testid="tool-edit"]')!); });
  await vi.waitFor(() => expect(element.querySelector('input[data-field="/amount"]')).not.toBeNull());
  const amount = element.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
  const scroller = element.querySelector<HTMLElement>('[data-testid="scroller"]')!;
  const foot = element.querySelector<HTMLElement>(".decision-foot")!;
  // The sticky rules are chat.css's, which jsdom does not load: the head and the foot say so inline.
  element.querySelector<HTMLElement>(".decision-head")!.style.position = "sticky";
  foot.style.position = "sticky";
  let layout = WIDE;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const scrolled = ([top, bottom]: readonly [number, number]) => rect(top - scroller.scrollTop, bottom - scroller.scrollTop);
    if (this === scroller) return rect(...layout.scroller);
    if (this.classList.contains("decision-head")) return rect(...layout.head);
    if (this.classList.contains("decision-foot")) return rect(...layout.foot);
    if (this.matches('input[data-field="/amount"]')) return scrolled(layout.amount);
    if (this.matches('[data-testid="tool-edited"]')) return scrolled(layout.edited);
    return rect(0, 0);
  });

  await act(async () => { amount.focus(); Simulate.focus(amount); });
  await act(async () => { amount.value = "25"; Simulate.change(amount); });
  expect(element.querySelector('[data-testid="tool-edited"]')?.textContent).toBe("Edited: amount");
  // Wide, nothing edited is under the foot, so the scroller stays at the top.
  expect(scroller.scrollTop).toBe(0);
  expect(document.activeElement).toBe(amount);

  // The window narrows: the foot wraps taller and the content moves under it. The foot and its scroller change size.
  layout = NARROW;
  Object.defineProperty(foot, "offsetHeight", { configurable: true, value: 254 });
  const resized = observers.filter((observer) => observer.watched.has(foot) || observer.watched.has(scroller));
  expect(resized.length).toBeGreaterThan(0);
  await act(async () => {
    for (const observer of resized) {
      const entries = [...observer.watched].filter((watched) => watched === foot || watched === scroller)
        .map((target) => ({ target, contentRect: target.getBoundingClientRect() }) as unknown as ResizeObserverEntry);
      observer.callback(entries, observer.self);
    }
  });

  const footTop = foot.getBoundingClientRect().top;
  const headBottom = element.querySelector<HTMLElement>(".decision-head")!.getBoundingClientRect().bottom;
  const edited = element.querySelector<HTMLElement>('[data-testid="tool-edited"]')!;
  expect(scroller.style.getPropertyValue("--decision-foot-height")).toBe("254px");
  expect(scroller.scrollTop).toBeGreaterThan(0);
  expect(amount.getBoundingClientRect().bottom).toBeLessThanOrEqual(footTop);
  expect(edited.getBoundingClientRect().bottom).toBeLessThanOrEqual(footTop);
  // And not up under the card's sticky head.
  expect(amount.getBoundingClientRect().top).toBeGreaterThanOrEqual(headBottom);
  expect(document.activeElement).toBe(amount);
});
