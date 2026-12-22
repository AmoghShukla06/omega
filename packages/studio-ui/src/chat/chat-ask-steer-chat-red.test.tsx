// @vitest-environment jsdom
// (JOURNEY-MULTIAGENT step 4): in served Chat, a running reply whose ask_agent call waits on a retained asked run
// offers Steer on its ask row, with "Show tool calls" off (the ask rows) and on (the tool row). Chat reads the run view's
// pendingAsks for the asked run, as the run story does. Component test over ChatView with the connection's api mocked:
// not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInfo, StudioSseFrame } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../changes/ProjectProvider.js", async (original) => {
  const actual = await original<typeof import("../changes/ProjectProvider.js")>();
  return { ...actual, useWaiting: () => ({ ...actual.useProject(), decisions: [], known: {} }) };
});
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()),
  useMediaQuery: () => false,
}));
vi.mock("../presets/usePresets.js", async (original) => ({
  ...(await original<typeof import("../presets/usePresets.js")>()),
  usePresets: () => ({ ref: null }),
}));
vi.mock("../presets/PresetPicker.js", async (original) => ({
  ...(await original<typeof import("../presets/PresetPicker.js")>()),
  PresetPicker: () => null,
}));
vi.mock("../presets/ModelPicker.js", async (original) => ({
  ...(await original<typeof import("../presets/ModelPicker.js")>()),
  ModelPicker: () => null,
}));
vi.mock("../threads/ThreadsRail.js", async (original) => ({
  ...(await original<typeof import("../threads/ThreadsRail.js")>()),
  ThreadsRail: () => null,
}));

const { ConnectionProvider } = await import("../connection/ConnectionProvider.js");
const { StudioConnection } = await import("../connection/connection.js");
const { ChatView } = await import("./ChatView.js");

const info: StudioInfo = {
  protocol: "studio-protocol/1.0",
  supported: ["1.0"],
  server: { name: "omega dev", version: "test" },
  project: { name: "p", source: "manifest", entries: 2, loadErrors: 0 },
  capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 },
};
const ASK = { agent: "travel-desk", request: "Find Rowan Vale's past Lisbon hotel stays." };
const view = {
  protocol: "studio-chat/1",
  threadId: "thread_1",
  entryId: "trip-planner",
  leaf: "run_1",
  transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: "Ask Travel Desk about hotels." },
    {
      role: "agent",
      turn: "t1",
      runId: "run_1",
      status: "running",
      text: "",
      error: null,
      toolCalls: [
        {
          id: "ask-1",
          name: "ask_agent",
          arguments: ASK,
          ok: null,
          result: null,
          error: null,
          askWait: { timeoutMs: 30000, limit: 4 },
        },
      ],
    },
  ],
  navigation: [
    { choices: [], index: 0 },
    { choices: [], index: 0 },
  ],
  activeRunId: "run_1",
} as unknown as StudioChatView;
const startedAsk = {
  event: "studio.tool.started",
  data: JSON.stringify({
    kind: "studio.tool.started",
    timestamp: "2026-11-29T10:00:00.000Z",
    workflowId: "trip-planner",
    workflowRunId: "run_1",
    traceId: "t",
    nodeId: "trip-planner",
    nodeKind: "agent",
    metadata: {
      toolCall: {
        callId: "ask-1",
        toolName: "ask_agent",
        source: "model",
        tag: null,
        arguments: ASK,
        askWait: { timeoutMs: 30000, limit: 4 },
      },
    },
  }),
};

let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (): Promise<Response> => {
      throw new Error("Unexpected network request");
    }),
  );
});
afterEach(async () => {
  if (root !== undefined)
    await act(async () => {
      root!.unmount();
    });
  host?.remove();
  root = undefined;
  host = undefined;
  window.localStorage.removeItem("omega-studio-chat-tool-calls");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(tools: "shown" | "hidden"): Promise<void> {
  window.localStorage.setItem("omega-studio-chat-tool-calls", tools);
  let frames: ((frame: Pick<StudioSseFrame, "event" | "data">) => void) | undefined;
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "chat").mockImplementation(async () => view);
  vi.spyOn(connection.api, "entries").mockResolvedValue({
    entries: [
      { id: "trip-planner", label: "Trip Planner" },
      { id: "travel-desk", label: "Travel Desk" },
    ],
  } as never);
  vi.spyOn(connection.api, "getRun").mockResolvedValue({
    id: "run_1",
    pendingAsks: [{ callId: "ask-1", agentId: "travel-desk", runId: "run_desk_1" }],
  } as never);
  vi.spyOn(connection.api, "streamRun").mockImplementation((_runId, options) => {
    frames = (frame) => options.onFrame?.(frame as StudioSseFrame);
    return { done: new Promise<void>(() => undefined) } as unknown as ReturnType<
      typeof connection.api.streamRun
    >;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 } as GraphRoute;
  await act(async () => {
    root!.render(
      <ConnectionProvider connection={connection}>
        <ChatView
          route={route}
          entryId="trip-planner"
          navigate={() => undefined}
          theme="light"
          onThreadChange={() => undefined}
          title="Trip Planner"
          runnable
          onGraph={() => undefined}
        />
      </ConnectionProvider>,
    );
  });
  for (let i = 0; i < 6 && frames === undefined; i += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  await act(async () => {
    frames!(startedAsk);
  });
  for (let i = 0; i < 8; i += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

describe("Steer on a running asked agent's row in served Chat", () => {
  it("offers Steer on the ask row with tool calls hidden", async () => {
    await mount("hidden");
    const steer = host!.querySelector('[data-testid="chat-ask-steer"]');
    expect(steer?.getAttribute("aria-label")).toBe("Steer Travel Desk");
  });

  it("offers Steer beside the tool row with tool calls shown", async () => {
    await mount("shown");
    expect(host!.querySelector('[data-testid="chat-tool-call"]')).not.toBeNull();
    const steer = host!.querySelector(
      '[data-testid="chat-tool-call"] [data-testid="chat-ask-steer"]',
    );
    expect(steer?.getAttribute("aria-label")).toBe("Steer Travel Desk");
  });
});
