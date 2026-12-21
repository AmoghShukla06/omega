// @vitest-environment jsdom
// Chat's transcript: a settled reply that grows later (its totals, reasoning summary or reviews arrive) stays in view while
// the reader is at the bottom, and stops following once they scroll up; a failed, stopped or waiting reply says its status
// once (the reply status), not again at the start of its run line.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { Transcript } from "./Transcript.js";

const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

const user = (turn: string, text: string) => ({ role: "user", turn, text }) as unknown as StudioChatMessage;
const agent = (turn: string, runId: string, status: string) =>
  ({ role: "agent", turn, runId, status, text: "ok", toolCalls: [], error: status === "failed" ? "Provider timed out." : null }) as unknown as StudioChatMessage;

let root: Root | undefined, host: HTMLElement | undefined;
const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal("ResizeObserver", class {
    private readonly entry: { callback: ResizeObserverCallback; targets: Element[] };
    constructor(callback: ResizeObserverCallback) { this.entry = { callback, targets: [] }; observers.push(this.entry); }
    observe(target: Element) { this.entry.targets.push(target); }
    unobserve() { /* not used */ }
    disconnect() { this.entry.targets.length = 0; }
  });
});
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); });

async function show(messages: readonly StudioChatMessage[]): Promise<HTMLElement> {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root!.render(<ConnectionProvider connection={connection}>
      <Transcript messages={messages} navigation={messages.map(() => ({ choices: [], index: 0 }))} title="Support" loading={false}
        showTools={false} actions={false} onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} />
    </ConnectionProvider>);
  });
  return host;
}

const grow = () => act(() => { for (const observer of observers) if (observer.targets.length > 0) observer.callback([], observer as unknown as ResizeObserver); });

describe("a reply that grows after it settles", () => {
  it("keeps the end of the conversation in view while the reader is at the bottom", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const view = await show([user("t1", "Where is my order?"), agent("t1", "run-1", "succeeded")]);
    const column = view.querySelector(".chat-column")!;
    expect(observers.some((observer) => observer.targets.includes(column)), "the column is observed").toBe(true);
    scrolled.mockClear();
    grow();
    expect(scrolled, "scrolled to the end again").toHaveBeenCalled();
  });
  it("stops following once the reader scrolls up", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const view = await show([user("t1", "Where is my order?"), agent("t1", "run-1", "succeeded")]);
    const scroller = view.querySelector<HTMLElement>("[data-testid=chat-transcript]")!;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
    scroller.scrollTop = 200;
    act(() => { scroller.dispatchEvent(new Event("wheel", { bubbles: true })); scroller.dispatchEvent(new Event("scroll", { bubbles: true })); });
    scrolled.mockClear();
    grow();
    expect(scrolled, "left where the reader is").not.toHaveBeenCalled();
  });
});

describe("a reply that did not succeed", () => {
  for (const status of ["failed", "cancelled"]) {
    it(`says ${status} once, in the reply status, not again on its run line`, async () => {
      Element.prototype.scrollIntoView = vi.fn();
      const view = await show([user("t1", "Where is my order?"), agent("t1", "run-1", status)]);
      const message = view.querySelector("[data-testid=chat-message][data-role=agent]")!;
      expect(message.querySelector("[data-testid=chat-reply-status]"), "reply status").not.toBeNull();
      expect(message.querySelector("[data-testid=turn-status]"), "run line status").toBeNull();
    });
  }
  it("keeps the status on the run line of a reply that succeeded", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const view = await show([user("t1", "Where is my order?"), agent("t1", "run-1", "succeeded")]);
    expect(view.querySelector("[data-testid=chat-message][data-role=agent] [data-testid=turn-status]")).not.toBeNull();
  });
});
