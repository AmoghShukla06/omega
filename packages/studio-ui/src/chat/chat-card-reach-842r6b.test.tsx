// @vitest-environment jsdom
// round 6b (walk a28f11ce): the tool card above Chat's message box scrolls inside `.chat-decision`. At 1280x800
// and 390x844, with the editor open, "Respond instead — skips this call" sat below the card's sticky foot, past the
// scroller's bottom, under the message box; and the card's top scrolled out under the reply's "Waiting for you" line,
// cutting "Refunds move money." in half. jsdom cannot measure, so this reads where Respond sits (in the sticky foot,
// directly after its instruction box, after Approve and Reject) and the rules that pin the head and the foot.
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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const transport = vi.hoisted(() => ({ send: vi.fn(), getRun: vi.fn(async () => ({ steps: [] })) }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = { connection: { call: (request: (api: StudioClient) => unknown) => request(transport as unknown as StudioClient) }, epoch: 1, gate: { kind: "ready" } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(path.join(src, "chat/chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** The declarations of the first top-level rule whose selector list is exactly `selector`. */
const rule = (selector: string) => css.match(new RegExp(`(?:^|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`))?.[1] ?? "";

/** s1: issue_refund as the round-6 server lists it. */
const refund: StudioInterrupt = {
  runId: "run_1", threadId: "thread_1", entryId: "refund-desk", workflowId: "refund-desk", checkpointId: "cp", answerSchema: null,
  breakpoint: null, status: "pending", resolution: null, createdAt: "2026-11-28T02:38:15.180Z", updatedAt: "2026-11-28T02:38:15.180Z", expiresAt: null,
  id: "run_1:tool:refund-1", kind: "tool", nodeId: "refund-desk", label: "issue_refund", key: "refund-1", reason: "Refunds move money.",
  input: { order: "A-1042", amount: 80 },
  tool: { toolName: "issue_refund", callId: "refund-1", tag: null, risk: null, inputSchema: {
    type: "object", properties: { order: { type: "string", title: "Order", minLength: 1 }, amount: { type: "number", title: "Amount (EUR)", minimum: 1, maximum: 100 } },
    required: ["order", "amount"], additionalProperties: false } },
  decisions: ["approve", "edit", "reject", "respond"]
} as unknown as StudioInterrupt;

let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => root!.unmount());
  host?.remove();
  host = undefined; root = undefined;
});

/** The card as ChatAsk places it: inside `.chat-decision`, the scroller above the message box. */
async function mountInChat(): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <div className="chat-decision">
      <DecisionCard interrupt={refund} asker="Refund Desk" view={undefined} title={(id) => id} onDecided={() => undefined}
        onSelectNode={() => undefined} canOpenRecord={false} mayTakeFocus={() => false} />
    </div>));
  return host;
}
const follows = (first: Element, second: Element) => (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

function expectRespondInFoot(element: HTMLElement) {
  const respond = element.querySelector('[data-testid="decision-respond"]')!;
  const box = element.querySelector('[data-testid="respond-text"]')!;
  const foot = respond.closest(".decision-foot");
  // In the sticky foot, so the scroller's bottom shows it whatever the arguments above it scroll to.
  expect(foot).not.toBeNull();
  expect(box.closest(".decision-foot")).toBe(foot);
  // After the Approve and Reject row; the instruction box first, then its button with nothing between them.
  expect(follows(element.querySelector('[data-testid="decision-approve"]')!, box)).toBe(true);
  expect(follows(element.querySelector('[data-testid="decision-reject"]')!, box)).toBe(true);
  const block = box.closest(".decision-respond")!;
  expect(block.nextElementSibling?.contains(respond)).toBe(true);
  // Nothing of the form follows Respond inside the card's form: it is the foot's last control.
  expect(foot!.lastElementChild?.contains(respond)).toBe(true);
}

describe("G3 reach: Respond in Chat's tool card stays in the visible foot", () => {
  it("sits in the sticky foot, directly after its instruction box, with the editor closed", async () => {
    expectRespondInFoot(await mountInChat());
  });

  it("sits in the sticky foot, directly after its instruction box, with the editor open", async () => {
    const element = await mountInChat();
    await act(async () => { Simulate.click(element.querySelector('[data-testid="tool-edit"]')!); });
    await vi.waitFor(() => expect(element.querySelector('input[data-field="/amount"]')).not.toBeNull());
    expectRespondInFoot(element);
  });

  it("pins the foot to the scroller's bottom and keeps a focused field clear of it", () => {
    expect(rule(".chat-decision .decision-foot")).toMatch(/position: sticky; bottom: 0;/);
    // A focused argument field scrolls above the foot (Reason, Approve, Reject, the instruction box and Respond).
    const padding = rule(".chat-decision").match(/scroll-padding:\s*(\d+)px\s+0\s+(\d+)px/);
    expect(padding).not.toBeNull();
    expect(Number(padding![2])).toBeGreaterThanOrEqual(240);
  });
});

describe("Waiting line: the card's head does not scroll under the reply above it", () => {
  it("pins the card's head to the scroller's top, over the arguments that scroll", () => {
    const head = rule(".chat-decision .decision-head");
    expect(head).toMatch(/position: sticky; top: 0;/);
    expect(head).toMatch(/z-index: [1-9]/);
    // A focused field scrolls below the head, and the scroller has no top padding for scrolled text to show in above it.
    const scroller = rule(".chat-decision");
    expect(scroller).toMatch(/padding: 0 16px/);
    expect(Number(scroller.match(/scroll-padding:\s*(\d+)px/)?.[1] ?? 0)).toBeGreaterThanOrEqual(48);
  });
});
