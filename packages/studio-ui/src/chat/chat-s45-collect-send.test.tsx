// @vitest-environment jsdom
// S5: a stopped ask's Collect in Chat sends the collection message through the chat's own send, in the same
// thread, naming the ask's exact askId; it is disabled while a reply runs and absent where the transcript cannot be written.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInfo } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../changes/ProjectProvider.js", async (original) => {
  const actual = await original<typeof import("../changes/ProjectProvider.js")>();
  return { ...actual, useWaiting: () => ({ ...actual.useProject(), decisions: [], known: {} }) };
});
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => false }));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
vi.mock("../presets/ModelPicker.js", async (original) => ({ ...(await original<typeof import("../presets/ModelPicker.js")>()), ModelPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));

const { ConnectionProvider } = await import("../connection/ConnectionProvider.js");
const { StudioConnection } = await import("../connection/connection.js");
const { ChatView } = await import("./ChatView.js");

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "p", source: "manifest", entries: 2, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};

const ASK_ID = "ask_travel_42";
const STOPPED = {
  id: "ask-1", name: "ask_agent", ok: true, error: null, arguments: { agent: "travel-desk", request: "Find Rowan Vale's past Lisbon trips." },
  result: { askId: ASK_ID, status: "timed_out", open: true, agent: { id: "travel-desk", name: "Travel Desk" } },
  ask: { status: "timed_out", code: "ask_timeout", agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: null, open: true }
};
const chatView = (status: "running" | "succeeded"): StudioChatView => ({
  protocol: "studio-chat/1", threadId: "thread_1", entryId: "trip-planner", leaf: "run_1", transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: "Plan Rowan Vale's Lisbon trip." },
    { role: "agent", turn: "t1", runId: "run_1", status, text: status === "running" ? "" : "Travel Desk is still looking.", error: null, toolCalls: [STOPPED] }
  ],
  navigation: [{ choices: [], index: 0 }, { choices: [], index: 0 }],
  activeRunId: status === "running" ? "run_1" : null
} as unknown as StudioChatView);

let root: Root | undefined;
let host: HTMLElement | undefined;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (): Promise<Response> => { throw new Error("Unexpected network request"); }));
  window.localStorage.removeItem("omega-studio-chat-tool-calls");
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function mount(view: StudioChatView, props: { runnable?: boolean; appendOnly?: boolean; holdRereads?: boolean } = {}) {
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  let reads = 0;
  // With holdRereads, every view read after the first stays in flight (the read after a send has not come back).
  vi.spyOn(connection.api, "chat").mockImplementation(() => (props.holdRereads === true && reads++ > 0 ? new Promise<StudioChatView>(() => undefined) : Promise.resolve(view)));
  vi.spyOn(connection.api, "entries").mockResolvedValue({ entries: [{ id: "trip-planner", label: "Trip Planner" }, { id: "travel-desk", label: "Travel Desk" }] } as never);
  vi.spyOn(connection.api, "streamRun").mockImplementation(() => ({ done: new Promise<void>(() => undefined) }) as unknown as ReturnType<typeof connection.api.streamRun>);
  const sent = vi.spyOn(connection.api, "sendChatMessage").mockResolvedValue({ id: "run_2" } as never);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 } as GraphRoute;
  await act(async () => {
    root!.render(
      <ConnectionProvider connection={connection}>
        <ChatView route={route} entryId="trip-planner" navigate={() => undefined} theme="light" onThreadChange={() => undefined}
          title="Trip Planner" runnable={props.runnable ?? true} appendOnly={props.appendOnly ?? false} onGraph={() => undefined} />
      </ConnectionProvider>
    );
  });
  for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return sent;
}

const collectButtons = () => Array.from(host!.querySelectorAll<HTMLButtonElement>('[data-testid="chat-ask-collect"]'));

describe("S5 Collect in ChatView", () => {
  it("sends the exact collection message in the same thread once the reply has ended", async () => {
    const sent = await mount(chatView("succeeded"));
    const [button] = collectButtons();
    expect(button?.disabled).toBe(false);
    expect(button?.title).toContain(ASK_ID);
    await act(async () => { button!.click(); });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![0]).toBe("thread_1");
    expect(sent.mock.calls[0]![1]).toMatchObject({ message: `Collect the answer of ask ${ASK_ID} from Travel Desk (ask_agent_result with askId "${ASK_ID}").` });
  });

  it("is disabled while the reply is running and sends nothing", async () => {
    const sent = await mount(chatView("running"));
    const [button] = collectButtons();
    expect(button?.disabled).toBe(true);
    await act(async () => { button!.click(); });
    expect(sent).not.toHaveBeenCalled();
  });

  it("stays disabled for the reply a send started while the view read after it is in flight", async () => {
    const sent = await mount(chatView("succeeded"), { holdRereads: true });
    await act(async () => { collectButtons()[0]!.click(); });
    for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(sent).toHaveBeenCalledTimes(1);
    const [button] = collectButtons();
    expect(button?.disabled).toBe(true);
    await act(async () => { button!.click(); });
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("is absent where the transcript cannot be written", async () => {
    await mount(chatView("succeeded"), { runnable: false });
    expect(host!.querySelector('[data-testid="chat-ask"]')).not.toBeNull();
    expect(collectButtons()).toEqual([]);
  });
});
