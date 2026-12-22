// @vitest-environment jsdom
// with "Show tool calls" on, a running reply's tool rows (ToolCallRow over the message's tool calls) say how each
// finished call went from the run stream's own studio.tool.finished events (its ok, result and ask outcome), not
// "Running" with no result. A collect's `collects` makes the ask it collected read collected on its tool row and in
// its shown result (open false, collectedBy), live and after a reload mid-run, in any frame order, with the same text
// the chat view gives once the run ends. A wait:"handle" ask a later call collected, and a status poll of it, read
// collected rather than offering later collection. Component tests with the connection mocked: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioAskOutcome, StudioChatView, StudioInfo, StudioSseFrame } from "@omega/studio-protocol/client";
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

const MESSAGE = "Plan Rowan Vale's usual Lisbon trip. Ask Travel Desk what it knows.";
const outcome = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
  status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 4, runId: "run_desk_1", open: false, ...extra
});
const chatView = (status: "running" | "succeeded", toolCalls: readonly unknown[], text = ""): StudioChatView => ({
  protocol: "studio-chat/1", threadId: "thread_1", entryId: "trip-planner", leaf: "run_1", transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: MESSAGE },
    { role: "agent", turn: "t1", runId: "run_1", status, text, error: null, toolCalls }
  ],
  navigation: [{ choices: [], index: 0 }, { choices: [], index: 0 }],
  activeRunId: status === "running" ? "run_1" : null
} as unknown as StudioChatView);

/** A run event as the run stream gives it (the frame's data). */
const event = (data: Record<string, unknown>): Pick<StudioSseFrame, "event" | "data"> => ({
  event: String(data.kind), data: JSON.stringify({ timestamp: "2026-11-27T10:00:00.000Z", workflowId: "trip-planner", workflowRunId: "run_1",
    traceId: "trace_1", nodeId: "trip-planner", nodeKind: "agent", ...data })
});
const planned = (id: string, name: string, args: Record<string, unknown>) => event({ kind: "workflow.model.stream", metadata: { chat: { toolCall: { id, name, arguments: args } } } });
const started = (callId: string, toolName: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  event({ kind: "studio.tool.started", metadata: { toolCall: { callId, toolName, source: "model", tag: null, arguments: args, ...extra } } });
const finished = (callId: string, toolName: string, ask: StudioAskOutcome, extra: Record<string, unknown> = {}) =>
  event({ kind: "studio.tool.finished", metadata: { toolCall: { callId, toolName, source: "model", tag: null, ok: true, error: null, durationMs: 1500, ask, ...extra } } });

const QUICK = { agent: "travel-desk", request: "Which seat does Rowan Vale take on the Porto to Lisbon train?" };
const SLOW = { agent: "travel-desk", request: "Find Rowan Vale's past Lisbon hotel stays." };
const WAIT = { askWait: { timeoutMs: 3000, limit: 4 } };

let root: Root | undefined;
let host: HTMLElement | undefined;
let frames: ((frame: Pick<StudioSseFrame, "event" | "data">) => void) | undefined;
let endStream: (() => void) | undefined;
let view: StudioChatView;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (): Promise<Response> => { throw new Error("Unexpected network request"); }));
  window.localStorage.removeItem("omega-studio-chat-tool-calls");
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; frames = undefined; endStream = undefined;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function mount(): Promise<void> {
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "chat").mockImplementation(async () => view);
  // The project's agents: who an ask names before its outcome does.
  vi.spyOn(connection.api, "entries").mockResolvedValue({ entries: [{ id: "trip-planner", label: "Trip Planner" }, { id: "travel-desk", label: "Travel Desk" }] } as never);
  vi.spyOn(connection.api, "streamRun").mockImplementation((_runId, options) => {
    frames = (frame) => options.onFrame?.(frame as StudioSseFrame);
    return { done: new Promise<void>((resolve) => { endStream = resolve; }) } as unknown as ReturnType<typeof connection.api.streamRun>;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 } as GraphRoute;
  await act(async () => {
    root!.render(
      <ConnectionProvider connection={connection}>
        <ChatView route={route} entryId="trip-planner" navigate={() => undefined} theme="light" onThreadChange={() => undefined}
          title="Trip Planner" runnable onGraph={() => undefined} />
      </ConnectionProvider>
    );
  });
  for (let i = 0; i < 5 && frames === undefined; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

const send = async (...items: Array<Pick<StudioSseFrame, "event" | "data">>) => { await act(async () => { for (const item of items) frames!(item); }); };
const text = (selector: string) => Array.from(host!.querySelectorAll(selector)).map((element) => (element.textContent ?? "").replace(/\s+/g, " ").trim());
const reply = () => host!.querySelector('[data-testid="chat-message"][data-role="agent"]')!;

/** The tool rows as a person reads them: each call's id, its status words and its opened body (arguments and result). */
const toolRows = () => Array.from(reply().querySelectorAll('[data-testid="chat-tool-call"]')).map((row) => ({
  id: row.getAttribute("data-call-id"),
  status: (row.querySelector(".chat-call-status")?.textContent ?? "").replace(/\s+/g, " ").trim(),
  body: row.querySelector(".chat-call-body")?.textContent ?? ""
}));
const toolList = () => reply().querySelector('[data-testid="chat-tool-calls"]')?.textContent ?? "";
async function endWith(next: StudioChatView): Promise<void> {
  view = next;
  await act(async () => { endStream!(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  for (let i = 0; i < 5 && reply().getAttribute("data-status") === "running"; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(reply().getAttribute("data-status")).toBe("succeeded");
}

it("shows and settles tool rows from tool events alone while a non-streaming model's reply is running", async () => {
  window.localStorage.setItem("omega-studio-chat-tool-calls", "shown");
  view = chatView("running", []);
  await mount();
  const args = { order_id: "A-1001" };
  await send(started("lookup-1", "lookup_order", args), started("lookup-2", "lookup_order", { order_id: "A-1002" }));
  expect(toolRows().map(({ id, status }) => [id, status])).toEqual([["lookup-1", "Running"], ["lookup-2", "Running"]]);
  expect(toolRows()[0]?.body).toContain("A-1001");
  const finish = (callId: string, fields: Record<string, unknown>) => event({ kind: "studio.tool.finished", metadata: {
    toolCall: { callId, toolName: "lookup_order", source: "model", tag: null, ...fields }
  } });
  await send(finish("lookup-1", { ok: true, result: { found: "The order is ready." } }), finish("lookup-2", { ok: false, error: "Order not found." }));
  expect(reply().getAttribute("data-status")).toBe("running");
  expect(toolRows().map(({ id, status }) => [id, status])).toEqual([["lookup-1", "Done"], ["lookup-2", "Failed"]]);
  expect(toolRows()[0]?.body).toContain("The order is ready.");
  expect(toolRows()[1]?.body).toContain("Order not found.");
  // A plan or replay for the same call cannot add a second row or reset its outcome.
  await send(planned("lookup-1", "lookup_order", args), started("lookup-2", "lookup_order", { order_id: "A-1002" }));
  expect(toolRows().map(({ id, status }) => [id, status])).toEqual([["lookup-1", "Done"], ["lookup-2", "Failed"]]);
  expect(toolRows()[1]?.body).toContain("Order not found.");
});

const AGENT = { id: "travel-desk", name: "Travel Desk" };
const BY = { callId: "collect-1", afterMs: 9300, status: "done" } as const;
const COLLECTED_STATUS = "Answer collected 9.3 s after the ask (collect-1) · Trip Planner stopped waiting at 3.0 s";
const SEAT = "An aisle seat on the 7:40 train from Porto to Lisbon.";
const COLLECT_ARGS = { askId: "ask_1", timeoutMs: 20000 };
const TIMED_OUT = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true });
const TIMEOUT_INTRO = "Travel Desk was still working when Trip Planner stopped waiting, 3 s after the ask.";
const TIMED_OUT_RESULT = {
  askId: "ask_1", status: "timed_out", open: true, agent: AGENT,
  message: `${TIMEOUT_INTRO} The ask stayed open for Trip Planner to collect.\nIf Trip Planner replies before collecting it, Travel Desk keeps working, and Trip Planner can collect the answer in a later request of this session.`
};
const DONE = outcome({ sent: 1, runId: "run_desk_1" });
const DONE_RESULT = { askId: "ask_1", status: "done", agent: AGENT, answer: SEAT, message: "Travel Desk answered from its own memory and tools." };
/** The server's chat view closes the result and replaces the pending-only guidance with the collection facts. */
const COLLECTED_RESULT = {
  ...TIMED_OUT_RESULT, open: false, collectedBy: BY,
  message: `${TIMEOUT_INTRO} The ask stayed open after the timeout. Trip Planner collected the answer in collect-1, 9.3 s after the ask.`
};
const COLLECTED = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: false, collectedBy: BY });

const ASK_FRAMES = {
  planAsk: planned("ask-1", "ask_agent", SLOW),
  startAsk: started("ask-1", "ask_agent", SLOW, WAIT),
  endAsk: finished("ask-1", "ask_agent", TIMED_OUT, { result: TIMED_OUT_RESULT, durationMs: 4700 }),
  planCollect: planned("collect-1", "ask_agent_result", COLLECT_ARGS),
  startCollect: started("collect-1", "ask_agent_result", COLLECT_ARGS),
  endCollect: finished("collect-1", "ask_agent_result", DONE, { result: DONE_RESULT, collects: { callId: "ask-1", afterMs: 9300 } })
};
type FrameName = keyof typeof ASK_FRAMES;
const LOADED = chatView("succeeded", [
  { id: "ask-1", name: "ask_agent", arguments: SLOW, ok: true, result: COLLECTED_RESULT, error: null, ask: COLLECTED, ...WAIT },
  { id: "collect-1", name: "ask_agent_result", arguments: COLLECT_ARGS, ok: true, result: DONE_RESULT, error: null, ask: DONE }
], "Aisle seat.");

describe("with tool calls shown, a running reply's tool rows follow the run stream", () => {
  const orders: readonly (readonly FrameName[])[] = [
    ["planAsk", "startAsk", "endAsk", "planCollect", "startCollect", "endCollect"],
    ["planAsk", "startAsk", "planCollect", "startCollect", "endCollect", "endAsk"],
    ["startAsk", "endAsk", "startCollect", "endCollect", "planAsk", "planCollect"]
  ];

  it.each(orders.map((order) => [order.join(", "), order] as const))("frames %s: each finished call reads how it went, the collected ask reads collected, as the loaded view does", async (_name, order) => {
    window.localStorage.setItem("omega-studio-chat-tool-calls", "shown");
    view = chatView("running", []);
    await mount();
    await send(...order.map((name) => ASK_FRAMES[name]));
    expect(reply().getAttribute("data-status")).toBe("running");
    const rows = toolRows();
    expect(rows.map((row) => row.id)).toEqual(["ask-1", "collect-1"]);
    expect(rows.map((row) => row.status)).toEqual([COLLECTED_STATUS, "Answered by Travel Desk"]);
    for (const row of rows) {
      expect(row.status).not.toBe("Running");
      expect(row.body).not.toContain("No result yet");
    }
    // The collected ask's shown result says it is not open, matching the collapsed row.
    expect(rows[0]!.body).toMatch(/"open":\s*false/);
    expect(rows[0]!.body).not.toMatch(/"open":\s*true/);
    expect(rows[0]!.body).toContain("collect-1");
    expect(rows[1]!.body).toContain(SEAT);
    expect(text('[data-testid="chat-ask"]')).toEqual([]);
    expect(text('[data-testid="chat-ask-line"]')).toEqual(["Trip Planner is working on it · no asks open · 1 of 4 asks sent"]);
    const live = toolList();

    // Once the run ends the chat view gives the same tool rows, word for word.
    await endWith(LOADED);
    expect(toolList()).toBe(live);
  });

  it("after a reload mid-run, a view read before the collect and the stream's replay give the collected status on its tool row", async () => {
    window.localStorage.setItem("omega-studio-chat-tool-calls", "shown");
    view = chatView("running", [
      { id: "ask-1", name: "ask_agent", arguments: SLOW, ok: true, result: TIMED_OUT_RESULT, error: null, ask: TIMED_OUT },
      { id: "collect-1", name: "ask_agent_result", arguments: COLLECT_ARGS, ok: null, result: null, error: null }
    ]);
    await mount();
    await send(ASK_FRAMES.startAsk, ASK_FRAMES.endAsk, ASK_FRAMES.startCollect, ASK_FRAMES.endCollect);
    expect(reply().getAttribute("data-status")).toBe("running");
    const rows = toolRows();
    expect(rows.map((row) => row.status)).toEqual([COLLECTED_STATUS, "Answered by Travel Desk"]);
    expect(rows[0]!.body).toMatch(/"open":\s*false/);
    expect(rows[0]!.body).not.toMatch(/"open":\s*true/);
    expect(text('[data-testid="chat-ask"]')).toEqual([]);
    const live = toolList();
    await endWith(LOADED);
    expect(toolList()).toBe(live);
  });

  it("after a reload mid-run, a view that read the ask collected keeps it collected over the stream's open outcome", async () => {
    window.localStorage.setItem("omega-studio-chat-tool-calls", "shown");
    view = chatView("running", [
      { id: "ask-1", name: "ask_agent", arguments: SLOW, ok: true, result: COLLECTED_RESULT, error: null, ask: COLLECTED, ...WAIT },
      { id: "collect-1", name: "ask_agent_result", arguments: COLLECT_ARGS, ok: true, result: DONE_RESULT, error: null, ask: DONE }
    ]);
    await mount();
    await send(ASK_FRAMES.startAsk, ASK_FRAMES.endAsk);
    const rows = toolRows();
    expect(rows.map((row) => row.status)).toEqual([COLLECTED_STATUS, "Answered by Travel Desk"]);
    expect(rows[0]!.body).not.toMatch(/"open":\s*true/);
    const live = toolList();
    await endWith(LOADED);
    expect(toolList()).toBe(live);
  });
});

describe("a wait:\"handle\" ask a later call collected, and a status poll of it, read collected", () => {
  const HANDLE_ARGS = { ...SLOW, wait: "handle" };
  const POLL_ARGS = { askId: "ask_1", timeoutMs: 0 };
  const HANDLE = outcome({ status: "open", runId: "run_desk_1", open: true });
  const RUNNING_RESULT = { askId: "ask_1", status: "running", agent: AGENT, message: "Travel Desk is working on it." };
  const HANDLE_COLLECTED = { ...HANDLE, open: false, collectedBy: BY };
  // The server's chat view closes the handle's and the poll's running results once the ask is collected.
  const SETTLED_RUNNING_RESULT = { ...RUNNING_RESULT, open: false, collectedBy: BY };
  const frames = () => [
    planned("ask-1", "ask_agent", HANDLE_ARGS), started("ask-1", "ask_agent", HANDLE_ARGS, WAIT),
    finished("ask-1", "ask_agent", HANDLE, { result: RUNNING_RESULT }),
    planned("poll-1", "ask_agent_result", POLL_ARGS), started("poll-1", "ask_agent_result", POLL_ARGS),
    finished("poll-1", "ask_agent_result", HANDLE, { result: RUNNING_RESULT }),
    planned("collect-1", "ask_agent_result", COLLECT_ARGS), started("collect-1", "ask_agent_result", COLLECT_ARGS),
    finished("collect-1", "ask_agent_result", DONE, { result: DONE_RESULT, collects: { callId: "ask-1", afterMs: 9300 } })
  ];
  const loaded = () => chatView("succeeded", [
    { id: "ask-1", name: "ask_agent", arguments: HANDLE_ARGS, ok: true, result: SETTLED_RUNNING_RESULT, error: null, ask: HANDLE_COLLECTED },
    { id: "poll-1", name: "ask_agent_result", arguments: POLL_ARGS, ok: true, result: SETTLED_RUNNING_RESULT, error: null, ask: HANDLE_COLLECTED },
    { id: "collect-1", name: "ask_agent_result", arguments: COLLECT_ARGS, ok: true, result: DONE_RESULT, error: null, ask: DONE }
  ], "Aisle seat.");

  it("while the run goes on: the handle reads collected by collect-1, the poll does not offer later collection, and no ask is open", async () => {
    view = chatView("running", []);
    await mount();
    await send(...frames());
    expect(reply().getAttribute("data-status")).toBe("running");
    const rows = text('[data-testid="chat-ask"] .status-word');
    expect(rows).toEqual(["Asked Travel Desk · collected by collect-1, 9.3 s after the ask", "Checked on the ask to Travel Desk · collected by collect-1, 9.3 s after the ask", "Answered by Travel Desk"]);
    for (const row of rows) expect(row).not.toContain("answer can be collected later");
    expect(text('[data-testid="chat-ask-line"]')).toEqual(["Trip Planner is working on it · no asks open · 1 of 4 asks sent"]);
  });

  it("with tool calls shown, live and once loaded: no tool row offers later collection, and both read the same", async () => {
    window.localStorage.setItem("omega-studio-chat-tool-calls", "shown");
    view = chatView("running", []);
    await mount();
    await send(...frames());
    expect(toolRows().map((row) => row.status)).toEqual([
      "Asked Travel Desk · collected by collect-1, 9.3 s after the ask", "Checked on the ask to Travel Desk · collected by collect-1, 9.3 s after the ask", "Answered by Travel Desk"
    ]);
    const live = toolList();
    expect(live).not.toContain("answer can be collected later");
    await endWith(loaded());
    expect(toolList()).not.toContain("answer can be collected later");
    expect(toolList()).toBe(live);
  });
});

describe("steps 3 and 4: a closed tool row says why a refusal was not sent, what an open timeout means, and which question was answered", () => {
  const QUESTION = { agent: "travel-desk", request: "Which seat and trains does Rowan Vale take to and from Lisbon?" };
  const PAYROLL_ARGS = { agent: "payroll", request: "What is Rowan Vale's travel allowance?" };
  const SUMMARY = "Not sent · Payroll's settings don't allow Trip Planner to ask. Contact Dana Okafor (Finance) to request access.";
  const TIMED_OUT_WORDS = "Stopped waiting · answer can be collected later";
  const REFUSED = outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", runId: null });
  const REFUSED_RESULT = { askId: "ask_2", status: "refused", code: "ask_refused_by_target", agent: { id: "payroll", name: "Payroll" }, message: "Payroll's settings refused this ask.", refusalSummary: SUMMARY };
  const ANSWER_3 = { ...DONE_RESULT, askId: "ask_3" };
  /** Each tool row's closed summary as a person reads it, one label after another. */
  const summaries = () => Array.from(reply().querySelectorAll('[data-testid="chat-tool-call"] > details > summary')).map((summary) =>
    Array.from(summary.children).map((label) => (label.textContent ?? "").replace(/\s+/g, " ").trim()).join(" "));

  it("while the run goes on: the open timeout and the refusal read in full words, each answered call shows its question", async () => {
    window.localStorage.setItem("omega-studio-chat-tool-calls", "shown");
    view = chatView("running", [
      { id: "ask-1", name: "ask_agent", arguments: SLOW, ok: true, result: TIMED_OUT_RESULT, error: null, ask: TIMED_OUT },
      { id: "ask-2", name: "ask_agent", arguments: PAYROLL_ARGS, ok: true, result: REFUSED_RESULT, error: null, ask: REFUSED },
      { id: "ask-3", name: "ask_agent", arguments: QUESTION, ok: true, result: ANSWER_3, error: null, ask: DONE }
    ]);
    await mount();
    expect(toolRows().map((row) => row.status)).toEqual([TIMED_OUT_WORDS, SUMMARY.replace("Not sent", "Refused by policy"), "Answered by Travel Desk"]);
    expect(summaries()[0]).toBe(`ask_agent ${TIMED_OUT_WORDS} “${SLOW.request}”`);
    expect(summaries()[2]).toBe(`ask_agent Answered by Travel Desk “Which seat and trains does Rowan Vale take to and from…” “${SEAT}”`);
    // The refusal is still a refusal.
    expect(reply().querySelector('[data-call-id="ask-2"] .chat-call-status .status-mark')!.className).toContain("tone-warning");
  });

  it("once loaded: the collected answer's closed row shows the question of the ask it collected", async () => {
    window.localStorage.setItem("omega-studio-chat-tool-calls", "shown");
    view = LOADED;
    await mount();
    expect(summaries()).toEqual([
      `ask_agent ${COLLECTED_STATUS} “${SLOW.request}” “${SEAT}”`,
      `ask_agent_result Answered by Travel Desk “Find Rowan Vale's past Lisbon hotel stays.” “${SEAT}”`
    ]);
    expect(reply().querySelector('[data-call-id="collect-1"] summary [title="Find Rowan Vale\'s past Lisbon hotel stays."]')).not.toBeNull();
  });
});
