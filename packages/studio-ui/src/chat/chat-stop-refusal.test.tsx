// @vitest-environment jsdom
// A Chat send a stopped deployment refused (S6 with's Chat stop UI): the refusal line shows where Chat
// says it (chat/ChatStop.tsx, a lazy chunk) and survives the reread after it, and clears on the next send, on another
// conversation and on a return to running. Under omega dev, so the refusal shows alone, beside the stopped notice. Unit
// interaction assertions against a stubbed fetch in jsdom, not browser or live-server evidence.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInfo, StudioPresetCatalog, StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { publishDeploymentStop } from "../deployment/stop-state.js";
import { deferred } from "../presets/actions.test-helpers.js";
import { isGraphRoute, type GraphRoute } from "../router/routes.js";
import { ChatView } from "./ChatView.js";

const entryId = "support";
const emptyView: StudioChatView = {
  protocol: "studio-chat/1", threadId: "thread_new", entryId, leaf: null,
  transcript: [], transcriptHash: "sha256:0", navigation: [], activeRunId: null
};
const existingView: StudioChatView = {
  ...emptyView, threadId: "thread_existing", leaf: "run_1",
  transcript: [
    { role: "user", turn: "turn_1", text: "First question" },
    { role: "agent", turn: "turn_1", runId: "run_1", status: "succeeded", text: "First answer", error: null, toolCalls: [] }
  ],
  navigation: [{ choices: [], index: 0 }, { choices: [{ id: "run_1", leaf: "run_1" }], index: 0 }]
};
const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "p", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const freshThread: StudioThread = {
  id: emptyView.threadId, entryId, name: "Conversation 1", metadata: {}, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-29T00:00:00Z", updatedAt: "2026-11-29T00:00:00Z"
};
const existingRun: StudioRunView = {
  id: "run_1", entryId, threadId: existingView.threadId, workflowId: entryId, traceId: "trace_1", status: "succeeded",
  createdAt: freshThread.createdAt, startedAt: freshThread.createdAt, updatedAt: freshThread.updatedAt, endedAt: freshThread.updatedAt,
  output: null, supersteps: 0, steps: [], checkpoints: []
};
const presets: StudioPresetCatalog = {
  protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: [],
  options: { agents: [], nodes: [], contextSchema: null, problems: [] }
};
const refusal = "Not sent: this deployment is stopped, so nothing ran.";
const stoppedReply = () => Response.json({ error: { code: "deployment_stopped", message: "This deployment is stopped" } }, { status: 503 });
// The composer's note line and Chat's stop refusal line (ChatStop.tsx): a stop refusal shows in the second.
const note = () => ["chat-note", "chat-stop-refusal"].map((id) => host.querySelector(`[data-testid="${id}"]`)?.textContent ?? "").join("");

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: query === "(min-width: 1100px)", addEventListener: vi.fn(), removeEventListener: vi.fn()
  })));
  publishDeploymentStop({ mode: "plain", served: false });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  publishDeploymentStop({ mode: null, served: false });
  vi.unstubAllGlobals();
});

async function mount(view: StudioChatView, newConversation = false) {
  const chatPath = `/studio/v1/threads/${view.threadId}/chat`;
  const sends: unknown[] = [];
  let reads = 0;
  const reload = deferred<void>();
  const secondSend = deferred<Response>();
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(input).pathname;
    if ((path === chatPath || path === "/studio/v1/threads/thread_new/chat") && init?.method === "GET") {
      if (path === chatPath && ++reads > 1) await reload.promise;
      return Response.json(path === chatPath ? view : emptyView);
    }
    if (path === `${chatPath}/messages` && init?.method === "POST") {
      sends.push(JSON.parse(String(init.body)) as unknown);
      return sends.length === 1 ? stoppedReply() : secondSend.promise;
    }
    if (path === "/studio/v1/info") return Response.json(info);
    if (path === "/studio/v1/entries") return Response.json({ entries: [] });
    if (path === `/studio/v1/entries/${entryId}/presets`) return Response.json(presets);
    if (path === "/studio/v1/threads/count") return Response.json({ count: 0 });
    if (path === "/studio/v1/threads") {
      return init?.method === "POST" ? Response.json(freshThread, { status: 201 }) : Response.json({ threads: [], total: 0, nextOffset: null });
    }
    if (path === `/studio/v1/threads/${view.threadId}`) return Response.json({ ...freshThread, id: view.threadId });
    if (path === `/studio/v1/runs/${existingRun.id}`) return Response.json(existingRun);
    throw new Error(`Unexpected Studio request: ${init?.method ?? "GET"} ${path}`);
  }));
  const connection = new StudioConnection("http://127.0.0.1:4190", "test-key");
  function Page() {
    const [route, setRoute] = useState<GraphRoute>(newConversation
      ? { kind: "entry", entryId, runId: undefined, xray: 0 }
      : { kind: "thread", threadId: view.threadId, runId: undefined, xray: 0 });
    return <ConnectionProvider connection={connection}>
      <ChatView route={route} entryId={entryId} navigate={(next) => { if (isGraphRoute(next)) setRoute(next); }}
        theme="light" onThreadChange={() => undefined} title="Support" runnable onGraph={() => undefined} />
    </ConnectionProvider>;
  }
  await act(async () => { root.render(<Page />); });
  if (newConversation) await click("thread-new");
  expect(reads).toBe(1);
  return {
    sends, reads: () => reads,
    settleReload: async () => { await act(async () => { reload.resolve(); }); },
    refuseSecondSend: async () => { await act(async () => { secondSend.resolve(stoppedReply()); }); },
    newConversation: async () => { await click("thread-new"); }
  };
}

async function click(testId: string): Promise<void> {
  const button = host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
  await act(async () => { button.click(); });
  // The Chat stop line is a separate chunk (Composer.tsx): let it load before reading the page.
  await act(async () => { await vi.dynamicImportSettled(); });
}

async function send(message: string): Promise<void> {
  const field = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => { setValue.call(field, message); field.dispatchEvent(new Event("input", { bubbles: true })); });
  await click("chat-send");
}

describe("a stopped deployment refusing a Studio chat send", () => {
  it("keeps the refusal line after the existing conversation reload settles", async () => {
    const chat = await mount(existingView);
    await send("Follow-up");
    expect(chat.sends).toEqual([expect.objectContaining({ message: "Follow-up", after: "run_1" })]);
    expect(note()).toContain(refusal);
    expect(chat.reads()).toBe(2);
    await chat.settleReload();
    expect(note()).toContain(refusal);
  });

  it("keeps the refusal line after reloading a new conversation's refused first message", async () => {
    const chat = await mount(emptyView, true);
    await send("First message");
    expect(chat.sends).toEqual([expect.objectContaining({ message: "First message", after: null })]);
    expect(note()).toContain(refusal);
    expect(chat.reads()).toBe(2);
    await chat.settleReload();
    expect(note()).toContain(refusal);
  });

  it("clears the previous refusal when the next send starts, before that send answers", async () => {
    const chat = await mount(existingView);
    await send("Follow-up");
    expect(note()).toContain(refusal);
    // Keep the reload pending so that only the second send can clear the first refusal.
    await send("Second attempt");
    expect(chat.sends).toHaveLength(2);
    expect(note()).toBe("");
    await chat.refuseSecondSend();
    expect(note()).toContain(refusal);
    await chat.settleReload();
  });

  it("clears a refusal when New conversation opens another thread", async () => {
    const chat = await mount(existingView);
    await send("Follow-up");
    expect(note()).toContain(refusal);
    await chat.newConversation();
    expect(note()).toBe("");
  });

  it("clears the refusal when the deployment returns to running", async () => {
    const chat = await mount(existingView);
    await send("Follow-up");
    expect(note()).toContain(refusal);
    expect(host.querySelector('[data-testid="deployment-stop-notice"]')?.getAttribute("data-mode")).toBe("plain");
    // Hold the reload here too: a successful view read must not mask a missing resume clear.
    act(() => publishDeploymentStop({ mode: "running" }));
    expect(host.querySelector('[data-testid="deployment-stop-notice"]')).toBeNull();
    expect(note()).toBe("");
    await chat.settleReload();
    expect(note()).toBe("");
  });
});
