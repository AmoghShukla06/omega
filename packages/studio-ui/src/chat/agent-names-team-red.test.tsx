// @vitest-environment jsdom
// an agent the entry carries and has not put on the team still has a name: the waiting row reads
// "Asked Reviewer · waiting (2 min limit)", not the id. Component test with the connection faked: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatAgentMessage, StudioNodeToolCall } from "@omega/studio-protocol/client";

const connection = vi.hoisted(() => ({
  info: { capabilities: ["runs"] },
  call: (work: (api: unknown) => Promise<unknown>) =>
    work({
      entries: async () => ({
        entries: [
          {
            id: "desk",
            label: "Desk",
            agents: [{ id: "reviewer", name: "Reviewer", team: false }],
          },
        ],
      }),
    }),
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0 }),
  useOptionalConnection: () => ({ connection, epoch: 0 }),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { ChatAskState, useAgentNames } = await import("./ChatAskState.js");

const at = "2026-11-29T10:00:00.000Z";
const message = {
  role: "agent",
  turn: "turn-1",
  runId: "run-1",
  status: "running",
  text: "",
  error: null,
  toolCalls: [],
} as unknown as StudioChatAgentMessage;
const ask = {
  callId: "ask-1",
  toolName: "ask_agent",
  source: "model",
  tag: null,
  status: "running",
  startedAt: at,
  durationMs: null,
  progress: [],
  error: null,
  arguments: { agent: "reviewer", request: "Please verify the report." },
  askedAgentId: "reviewer",
  askWait: { timeoutMs: 120_000, limit: null },
} as unknown as StudioNodeToolCall;
function Row(): ReturnType<typeof ChatAskState> {
  const names = useAgentNames(true);
  return (
    <ChatAskState
      {...({
        message,
        agent: "Planner",
        tools: [ask],
        names,
        toolsShown: false,
      } as unknown as Parameters<typeof ChatAskState>[0])}
    />
  );
}
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});

describe("useAgentNames", () => {
  it("names an agent only the entry carries", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<Row />);
    });
    for (let i = 0; i < 6; i += 1)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    expect(host.textContent).toContain("Asked Reviewer · waiting (2 min limit)");
    host.remove();
  });
});
