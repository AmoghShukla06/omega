// @vitest-environment jsdom
// (JOURNEY-MULTIAGENT step 4): a row for an agent that is still working offers Steer: a one-line message that
// StudioClient.steer posts to the asked run. The receipt says what happened to it and stays on the row. Component test
// with the connection mocked: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatAgentMessage, StudioNodeToolCall } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ steer: vi.fn() }));
const connection = vi.hoisted(() => ({
  info: { capabilities: ["runs"] },
  call: (work: (api: unknown) => Promise<unknown>) =>
    work({
      entries: async () => ({ entries: [{ id: "reviewer", label: "Reviewer" }] }),
      steer: (...args: unknown[]) => held.steer(...args),
    }),
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0 }),
  useOptionalConnection: () => ({ connection, epoch: 0 }),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { ChatAskState } = await import("./ChatAskState.js");
type ChatAskProps = Parameters<typeof ChatAskState>[0];

const at = "2026-11-29T10:00:00.000Z";
const message = (): StudioChatAgentMessage => ({
  role: "agent",
  turn: "turn-1",
  runId: "run-1",
  status: "running",
  text: "",
  error: null,
  toolCalls: [],
});
const node = (extra: Partial<StudioNodeToolCall>): StudioNodeToolCall =>
  ({
    callId: "ask-1",
    toolName: "ask_agent",
    source: "model",
    tag: null,
    status: "running",
    startedAt: at,
    durationMs: null,
    progress: [],
    error: null,
    arguments: { agent: "reviewer", request: "Check report.txt" },
    askedRunId: "run_reviewer_1",
    askedAgentId: "reviewer",
    askWait: { timeoutMs: 30_000, limit: null },
    ...extra,
  }) as unknown as StudioNodeToolCall;
const DELIVERED = {
  runId: "run_reviewer_1",
  status: "delivered",
  agent: { id: "reviewer", name: "Reviewer" },
  step: 2,
  receipt: "Steer delivered to Reviewer at step 2",
};
const LATE = {
  runId: "run_reviewer_1",
  status: "not_delivered",
  reason: "finished_first",
  agent: { id: "reviewer", name: "Reviewer" },
  receipt: "Not delivered: Reviewer finished first. Resend:",
  resend: 'omega runs steer run_reviewer_1 "use the v2 table" --server http://127.0.0.1:4190',
};

let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  held.steer.mockReset();
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
});

async function show(
  tools: readonly StudioNodeToolCall[],
  status: "running" | "done" = "running",
): Promise<void> {
  root = createRoot(host);
  const props = {
    message: { ...message(), status },
    agent: "Planner",
    tools,
    names: new Map([["reviewer", "Reviewer"]]),
    toolsShown: false,
  };
  await act(async () => {
    root!.render(<ChatAskState {...(props as unknown as ChatAskProps)} />);
  });
}
const settle = async () => {
  for (let i = 0; i < 6; i += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};
const q = <T extends Element = HTMLElement>(id: string) =>
  host.querySelector<T>(`[data-testid="${id}"]`);

async function send(text: string): Promise<void> {
  await act(async () => {
    q("chat-ask-steer")!.click();
  });
  await settle();
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Message for Reviewer"]')!;
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const button = Array.from(host.querySelectorAll("button")).find(
    (item) => item.textContent === "Send",
  )!;
  await act(async () => {
    button.click();
  });
  await settle();
}

describe("Steer on a running asked agent's row in Chat", () => {
  it("offers Steer on a waiting row and posts the message to the asked run", async () => {
    held.steer.mockResolvedValue(DELIVERED);
    await show([node({})]);
    expect(q("chat-ask")?.getAttribute("data-state")).toBe("waiting");
    expect(q("chat-ask-steer")?.getAttribute("aria-label")).toBe("Steer Reviewer");
    await send("focus on the totals");
    expect(held.steer).toHaveBeenCalledWith("run_reviewer_1", "focus on the totals");
    const receipt = q("chat-ask-steer-receipt");
    expect(receipt?.getAttribute("role")).toBe("status");
    expect(receipt?.textContent).toBe("Steer delivered to Reviewer at step 2");
  });

  it("says when the agent finished first and gives the resend command on its own line", async () => {
    held.steer.mockResolvedValue({ ...LATE, runId: "run_reviewer_1" });
    await show([node({})]);
    await send("use the v2 table");
    const receipt = q("chat-ask-steer-receipt")!;
    expect(receipt.textContent).toContain("Not delivered: Reviewer finished first. Resend:");
    expect(receipt.querySelector("code")?.textContent).toBe(LATE.resend);
  });

  it("words a refusal", async () => {
    held.steer.mockRejectedValue(new Error("run_not_steerable: not running here"));
    await show([node({ askedRunId: "run_reviewer_9" } as never)]);
    await send("hello");
    expect(q("chat-ask-steer-receipt")?.textContent).toContain(
      "run_not_steerable: not running here",
    );
  });

  it("keeps the receipt once the row is answered, and offers no Steer then", async () => {
    held.steer.mockResolvedValue({ ...DELIVERED, runId: "run_reviewer_2" });
    await show([node({ askedRunId: "run_reviewer_2" } as never)]);
    await send("hello");
    await act(async () => {
      root!.unmount();
    });
    root = createRoot(host);
    const done = node({
      askedRunId: "run_reviewer_2",
      status: "succeeded",
      result: { askId: "a", status: "done", answer: "ok", runId: "run_reviewer_2" },
      ask: {
        status: "done",
        code: null,
        agentId: "reviewer",
        agentName: "Reviewer",
        sent: 1,
        limit: null,
        runId: "run_reviewer_2",
        open: false,
      },
    } as never);
    await act(async () => {
      root!.render(
        <ChatAskState
          {...({
            message: { ...message(), status: "running" },
            agent: "Planner",
            tools: [done],
            names: new Map(),
            toolsShown: false,
          } as unknown as ChatAskProps)}
        />,
      );
    });
    expect(q("chat-ask")?.getAttribute("data-state")).toBe("done");
    expect(q("chat-ask-steer")).toBeNull();
    expect(q("chat-ask-steer-receipt")?.textContent).toBe("Steer delivered to Reviewer at step 2");
  });

  it("offers no Steer on an answered row", async () => {
    const done = node({
      status: "succeeded",
      result: { askId: "a", status: "done", answer: "ok", runId: "run_reviewer_1" },
      ask: {
        status: "done",
        code: null,
        agentId: "reviewer",
        agentName: "Reviewer",
        sent: 1,
        limit: null,
        runId: "run_reviewer_1",
        open: false,
      },
    } as never);
    await show([done]);
    expect(q("chat-ask")?.getAttribute("data-state")).toBe("done");
    expect(q("chat-ask-steer")).toBeNull();
  });
});
