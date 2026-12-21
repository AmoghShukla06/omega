// @vitest-environment jsdom
// a spawn ask declined with an instruction (the respond decision) reads as a decline wherever a rejection
// does: the panel's count and line, the folded ask card, Chat's decided card, and the panel's starting rows (a respond
// starts no child). Component tests with the trace tree and the waiting list mocked: not browser evidence.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt, StudioSubagent, StudioTraceNode } from "@omega/studio-protocol/client";

const store = vi.hoisted(() => ({
  pending: [] as unknown[], known: {} as Record<string, unknown>, version: 0, listeners: new Set<() => void>(),
  bump() { this.version += 1; for (const listener of this.listeners) listener(); }
}));
const trace = vi.hoisted(() => ({ nodes: [] as unknown[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../changes/ProjectProvider.js", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => { store.listeners.add(listener); return () => { store.listeners.delete(listener); }; };
  return {
    useWaiting: () => {
      useSyncExternalStore(subscribe, () => store.version);
      return { decisions: store.pending, pending: store.pending, known: store.known, runs: {}, record: () => undefined, leaving: new Set(), setLeaving: () => undefined };
    }
  };
});
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({
    runId, status: "succeeded", live: false, endedAt: "2026-11-24T10:00:09.000Z", subagents: [], nodes: trace.nodes
  }))
}));
vi.mock("../interrupts/DecisionCard.js", () => ({
  DecisionCard: ({ interrupt }: { readonly interrupt: StudioInterrupt }) => <div data-testid="decision-card" data-id={interrupt.id} />
}));

// The chip chunk the chat's ask and decided card load lazily (subagent-chip-loader.ts), loaded before any render.
await import("./subagent-chip.js");
const rows = await import("./subagent-rows.js");
const chatAsk = await import("../chat/ChatAsk.js");
const { useStartingSpawns } = await import("./subagent-pending.js");

const RESPONSE = "Use the reviewer profile instead.";
/** Core's tool answer for a responded call (runtime.ts): the instruction, no reason. */
const RESPONDED = JSON.stringify({ approval: "responded", respondedBy: "reviewer", response: RESPONSE });

function toolCall(callId: string): StudioTraceNode {
  return { kind: "tool", id: `tool:${callId}`, seq: 1, at: "2026-11-24T10:00:00.000Z", call: { callId, toolName: "subagent_session_start", source: "model",
    tag: "destructive", status: "not-run", startedAt: null, durationMs: null, progress: [], error: RESPONDED, arguments: null } } as unknown as StudioTraceNode;
}
function wait(interruptId: string): StudioTraceNode {
  return { kind: "wait", id: `wait:${interruptId}`, parentId: null, nodeId: "agent", occurrence: 1, waitKind: "tool", label: "subagent_session_start",
    decision: "respond", withdrawn: false } as unknown as StudioTraceNode;
}
function spawnAsk(id: string, status: "pending" | "resolved"): StudioInterrupt {
  return {
    id, runId: "run_2", threadId: "thread_1", entryId: "lead", workflowId: "lead", kind: "tool", nodeId: "agent", label: "subagent_session_start", key: id,
    checkpointId: "cp", reason: "destructive", input: { task: "Review it" }, answerSchema: null, breakpoint: null,
    tool: { toolName: "subagent_session_start", callId: `call_${id}`, inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject", "respond"],
    status, createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:02.000Z", expiresAt: null,
    resolution: status === "pending" ? null
      : { decision: "respond", reason: null, answer: null, response: RESPONSE, actor: "local", resolvedAt: "2026-11-24T10:00:02.000Z", receiptId: "rcpt_1" }
  } as StudioInterrupt;
}

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  trace.nodes = []; store.pending = []; store.known = {}; store.version = 0;
});
async function render(element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
  return host;
}

describe("a spawn ask declined with an instruction", () => {
  it("RESPOND-ROWS counts as a person's rejection, and the line gives the instruction", () => {
    const nodes = [toolCall("call_a1"), wait("a1")];
    expect(rows.subagentSpawnCallsNotAllowed(nodes)).toMatchObject({ count: 1, rejected: 1, reasons: [RESPONSE] });
    expect(rows.subagentNotStartedLine([] as StudioSubagent[], nodes)?.text).toBe(`You rejected the spawn call: ${RESPONSE}`);
  });

  it("RESPOND-SETTLES settles the ask from the trace's own wait", () => {
    expect(rows.spawnAskNotStarted([toolCall("call_a1"), wait("a1")], "a1", "call_a1")).toBe(RESPONSE);
  });

  it("RESPOND-FOLDED the folded ask card says You rejected when the trace records the respond", async () => {
    trace.nodes = [toolCall("call_a1"), wait("a1")];
    const page = await render(<chatAsk.ChatAsk ask={spawnAsk("a1", "pending")} agent="lead" />);
    expect(page.querySelector('[data-testid="decision-rejected"]')?.textContent).toBe("You rejected subagent_session_start");
    expect(page.querySelector('[data-testid="decision-not-started"]')!.textContent).toBe(`subagent_session_start not started: ${RESPONSE}`);
  });

  it("RESPOND-CHAT-DECIDED Chat keeps a You rejected card with the instruction once the ask is decided", async () => {
    const decided = spawnAsk("a1", "resolved");
    expect(chatAsk.decidedSpawnAsk({ a1: decided }, "thread_1", "run_2")?.id).toBe("a1");
    const page = await render(<chatAsk.ChatSpawnDecided ask={decided} />);
    expect(page.querySelector('[data-testid="decision-rejected"]')!.textContent).toBe("You rejected subagent_session_start");
    expect(page.querySelector('[data-testid="decision-not-started"]')!.textContent).toBe(`subagent_session_start not started: ${RESPONSE}`);
  });

  it("RESPOND-STARTING a respond decided elsewhere leaves the waiting list as a rejection, not as a starting child", async () => {
    let seen: readonly unknown[] = [];
    function Probe(): ReactElement {
      seen = useStartingSpawns("run_2", "thread_1").starting;
      return <div />;
    }
    store.pending = [spawnAsk("a1", "pending")];
    await render(<Probe />);
    expect(seen).toEqual([]);
    await act(async () => { store.known = { a1: spawnAsk("a1", "resolved") }; store.bump(); });
    expect(seen).toMatchObject([{ id: "a1", runId: "run_2", task: "Review it", rejected: true }]);
  });
});
