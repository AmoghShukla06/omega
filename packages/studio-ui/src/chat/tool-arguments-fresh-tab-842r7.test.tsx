// @vitest-environment jsdom
// round 7 (verifier, ARGUMENTS fallback): a tab opened after a decision holds only the pending requests in its
// project snapshot, so a tool row of an earlier reply had no request to show arguments from: a call answered with an
// instruction showed only "Not in this reply: …", and an approved call whose arguments the model did not stream said
// "Not recorded". Opening such a row reads the run's decided approval requests (GET /studio/v1/interrupts?runId=…&status=all)
// once per run and shows the arguments its request asked about; with no request found, the row keeps its honest words.
// Deterministic fixtures only: no server and no model.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatToolCall, StudioChatView, StudioInterrupt } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const held = vi.hoisted(() => ({
  view: undefined as StudioChatView | undefined,
  interrupts: vi.fn(async (_filter: unknown): Promise<unknown> => ({ interrupts: [] }))
}));

vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listInterrupts: (_api: unknown, filter: unknown) => held.interrupts(filter)
}));
vi.mock("./useChat.js", async (original) => ({
  ...(await original<typeof import("./useChat.js")>()),
  useChat: () => ({
    view: held.view, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => true, edit: async () => false, retry: async () => false, stop: () => undefined
  })
}));
// A fresh tab: the project snapshot holds no decided request (only pending ones, and none is pending here).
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
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

const SCHEMA = { type: "object", properties: { order: { type: "string", title: "Order" }, amount: { type: "number", title: "Amount (EUR)" } } };
const request = (callId: string, decision: "approve" | "respond"): StudioInterrupt => ({
  id: `run_1:tool:${callId}`, runId: "run_1", threadId: "thread_1", entryId: "refund-desk", workflowId: "refund-desk", kind: "tool",
  nodeId: "refund-desk", label: "issue_refund", key: callId, checkpointId: "cp", reason: "Refunds move money.", input: { order: "A-1042", amount: 80 },
  answerSchema: null, breakpoint: null, tool: { toolName: "issue_refund", callId, tag: null, risk: null, inputSchema: SCHEMA },
  decisions: ["approve", "reject", "respond"], status: "resolved", createdAt: "2026-11-27T22:13:00.000Z", updatedAt: "2026-11-27T22:13:30.000Z", expiresAt: null,
  resolution: { decision, reason: null, answer: null, ...(decision === "respond" ? { response: "Call them first." } : {}), actor: "token",
    resolvedAt: "2026-11-27T22:13:30.000Z", receiptId: "rc" }
}) as unknown as StudioInterrupt;

const RESPONDED: StudioChatToolCall = {
  id: "refund-2", name: "issue_refund", arguments: null, ok: true, error: null,
  result: { approval: "responded", respondedBy: "reviewer", response: "Call them first." }
};
const APPROVED: StudioChatToolCall = { id: "refund-3", name: "issue_refund", arguments: null, ok: true, error: null, result: { refunded: 80 } };

const viewWith = (calls: readonly StudioChatToolCall[]): StudioChatView => ({
  protocol: "studio-chat/1", threadId: "thread_1", entryId: "refund-desk", leaf: "run_1", transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: "Refund order A-1042" },
    { role: "agent", turn: "t1", runId: "run_1", status: "succeeded", text: "Done.", error: null, toolCalls: calls }
  ],
  navigation: [{ choices: [], index: 0 }, { choices: [], index: 0 }],
  activeRunId: null
} as unknown as StudioChatView);

let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { window.localStorage.setItem("omega-studio-chat-tool-calls", "shown"); });
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; held.view = undefined;
  window.localStorage.clear();
});

async function mount(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 } as GraphRoute;
  await act(async () => {
    root!.render(<ConnectionProvider connection={connection}>
      <ChatView route={route} entryId="refund-desk" navigate={() => undefined} theme="light" onThreadChange={() => undefined} title="Refund Desk"
        runnable onGraph={() => undefined} />
    </ConnectionProvider>);
  });
  return host;
}
const row = (callId: string) => host!.querySelector<HTMLElement>(`[data-testid="chat-tool-call"][data-call-id="${callId}"]`)!;
const text = (element: HTMLElement) => (element.textContent ?? "").replace(/\s+/g, " ");
async function expand(callId: string) {
  await act(async () => {
    const details = row(callId).querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  await act(async () => { await Promise.resolve(); });
}

describe("r7: a fresh tab's tool row reads its decided approval request", () => {
  it("R7-ARGS-FRESH-RESPOND: an instruction-answered call shows the arguments its request asked about", async () => {
    held.view = viewWith([RESPONDED]);
    held.interrupts.mockReset().mockResolvedValue({ interrupts: [request("refund-2", "respond")] });
    await mount();
    expect(held.interrupts).not.toHaveBeenCalled();
    await expand("refund-2");
    expect(held.interrupts).toHaveBeenCalledWith({ runId: "run_1", status: "all" });
    const shown = text(row("refund-2"));
    expect(shown).toContain("As asked for approval:");
    expect(row("refund-2").querySelector('[data-testid="chat-call-asked-arguments"]')).not.toBeNull();
    expect(shown).toContain("A-1042");
    expect(shown).not.toContain("Not in this reply");
  });

  it("R7-ARGS-FRESH-APPROVED: an approved call with no streamed arguments shows its request's arguments, not Not recorded", async () => {
    held.view = viewWith([APPROVED, RESPONDED]);
    held.interrupts.mockReset().mockResolvedValue({ interrupts: [request("refund-3", "approve"), request("refund-2", "respond")] });
    await mount();
    await expand("refund-3");
    const shown = text(row("refund-3"));
    expect(shown).toContain("As asked for approval:");
    expect(shown).toContain("A-1042");
    expect(shown).not.toContain("Not recorded");
    // Once per run: the other row of the same reply uses the same read.
    await expand("refund-2");
    expect(text(row("refund-2"))).toContain("As asked for approval:");
    expect(held.interrupts).toHaveBeenCalledTimes(1);
  });

  it("R7-ARGS-FRESH-NONE: with no request for the call, the rows keep their honest words", async () => {
    held.view = viewWith([APPROVED, RESPONDED]);
    held.interrupts.mockReset().mockResolvedValue({ interrupts: [] });
    await mount();
    await expand("refund-3");
    await expand("refund-2");
    expect(text(row("refund-3"))).toContain("Not recorded: the model did not stream this call.");
    expect(text(row("refund-2"))).toContain("Not in this reply: the tool did not run, and the approval request for this call holds its arguments.");
  });

  it("R7-ARGS-FRESH-FAILED: a failed read leaves the honest words", async () => {
    held.view = viewWith([RESPONDED]);
    held.interrupts.mockReset().mockRejectedValue(new Error("offline"));
    await mount();
    await expand("refund-2");
    expect(text(row("refund-2"))).toContain("Not in this reply: the tool did not run, and the approval request for this call holds its arguments.");
  });
});
