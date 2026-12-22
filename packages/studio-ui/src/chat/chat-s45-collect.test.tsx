// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioAskOutcome, StudioChatAgentMessage, StudioChatToolCall } from "@omega/studio-protocol/client";
import { ChatAskState } from "./ChatAskState.js";
import { ToolCallRow } from "./ToolCallRow.js";
import * as chatAsks from "./chat-asks.js";

const AGENT = { id: "travel-desk", name: "Travel Desk" };
const ASK_ID = "ask_travel_42";
const timedOut: StudioAskOutcome = {
  status: "timed_out", code: "ask_timeout", agentId: AGENT.id, agentName: AGENT.name,
  sent: 1, limit: 2, runId: null, open: true
};
const call = (extra: Partial<StudioChatToolCall> = {}): StudioChatToolCall => ({
  id: "call-ask", name: "ask_agent", ok: true, error: null,
  arguments: { agent: AGENT.id, request: "Which train?" }, result: { askId: ASK_ID, status: "timed_out", open: true }, ask: timedOut,
  ...extra
});
const message = (toolCalls: readonly StudioChatToolCall[]): StudioChatAgentMessage => ({
  role: "agent", turn: "turn-1", runId: "run-1", status: "running", text: "", error: null, toolCalls
});

type ChatAskProps = Parameters<typeof ChatAskState>[0];
type ToolRowProps = Parameters<typeof ToolCallRow>[0];
const chatProps = (onCollect: (value: { askId: string; agentName: string }) => void, calls: readonly StudioChatToolCall[] = [call()]): ChatAskProps => ({
  message: message(calls), agent: "Trip Planner", tools: undefined, names: new Map(), toolsShown: false,
  onCollect,
} as unknown as ChatAskProps);
const toolProps = (onCollect: (value: { askId: string; agentName: string }) => void, item = call()): ToolRowProps => ({
  call: item, caller: "Trip Planner", onCollect,
} as unknown as ToolRowProps);

let host: HTMLDivElement;
let root: Root | undefined;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  host?.remove();
  vi.unstubAllGlobals();
});

async function mount(element: ReactElement): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  const mounted = root = createRoot(host);
  await act(async () => { mounted.render(element); });
}

function collectButtons(row: Element): HTMLButtonElement[] {
  return Array.from(row.querySelectorAll("button")).filter((button) => {
    const label = button.getAttribute("aria-label") ?? button.textContent;
    return label?.trim() === "Collect" && button.closest('[hidden], [aria-hidden="true"]') === null;
  });
}

describe("S5 collect action in chat ask rows", () => {
  it("provides the exact same-thread collection message for ChatView wiring", () => {
    const collectMessageText = (chatAsks as unknown as { collectMessageText?: (askId: string, agentName: string) => string }).collectMessageText;
    expect(collectMessageText).toBeTypeOf("function");
    expect(collectMessageText?.(ASK_ID, AGENT.name)).toBe(`Collect the answer of ask ${ASK_ID} from ${AGENT.name} (ask_agent_result with askId "${ASK_ID}").`);
  });

  it.each(["compact ask row", "tool row"])("shows Collect for a stopped open ask in the %s", async (kind) => {
    const onCollect = vi.fn();
    await mount(kind === "compact ask row"
      ? <ChatAskState {...chatProps(onCollect)} />
      : <ul><ToolCallRow {...toolProps(onCollect)} /></ul>);
    const row = host.querySelector(kind === "compact ask row" ? 'li[data-testid="chat-ask"]' : 'li[data-testid="chat-tool-call"]');
    expect(row).not.toBeNull();
    const buttons = collectButtons(row!);
    expect(buttons).toHaveLength(1);
    await act(async () => { buttons[0]!.click(); });
    expect(onCollect.mock.calls).toEqual([[{ askId: ASK_ID, agentName: AGENT.name }]]);
  });

  it("collects an open handle when its exact askId is on the tool call rather than the result", async () => {
    const onCollect = vi.fn();
    const handle = { ...call({ ask: { ...timedOut, status: "open", code: null }, result: null }), askId: "ask-exact" };
    await mount(<ul><ToolCallRow {...toolProps(onCollect, handle)} /></ul>);
    const buttons = collectButtons(host);
    expect(buttons).toHaveLength(1);
    await act(async () => { buttons[0]!.click(); });
    expect(onCollect.mock.calls).toEqual([[{ askId: "ask-exact", agentName: "Travel Desk" }]]);
  });

  it.each([
    ["answered ask", call({ ask: { ...timedOut, status: "done", code: null, open: false }, result: { askId: ASK_ID, status: "done" } })],
    ["collected ask (even with a stale open flag)", call({ ask: { ...timedOut, collectedBy: { callId: "collect", afterMs: 10 } } })],
    ["refused ask", call({ ask: { ...timedOut, status: "refused", code: "ask_unknown_handle", open: false }, result: { askId: ASK_ID, status: "refused" } })],
    ["closed timeout", call({ ask: { ...timedOut, open: false }, result: { askId: ASK_ID, status: "timed_out", open: false } })],
    ["poll from ask_agent_result", call({ name: "ask_agent_result", ask: { ...timedOut, status: "open", code: null } })],
    ["ask without an askId", call({ result: { status: "timed_out", open: true } })]
  ] as const)("does not show Collect for the %s", async (_label, item) => {
    const onCollect = vi.fn();
    await mount(<><ChatAskState {...chatProps(onCollect, [item])} /><ul><ToolCallRow {...toolProps(onCollect, item)} /></ul></>);
    expect(host.querySelectorAll('li[data-testid="chat-ask"], li[data-testid="chat-tool-call"]')).toHaveLength(2);
    expect(collectButtons(host)).toEqual([]);
  });
});
