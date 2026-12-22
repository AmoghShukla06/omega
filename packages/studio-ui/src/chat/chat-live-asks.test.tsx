// @vitest-environment jsdom
// A running chat reply says where its asks stand while the run goes on, from the run stream the chat already follows
// (its `studio.tool.started` and `studio.tool.finished` events, which carry each ask_agent call's wait and how its ask
// went): a line with who is asked and how many asks were sent, and a row per ask with its state (sending, waiting, then
// the call's outcome) when no tool row shows the same call. Once the run ends, the rows give the final
// states the chat view reads (an answered ask, a timed-out one a later call collected).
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

const QUICK = { agent: "travel-desk", request: "Which seat and trains does Rowan Vale take to and from Lisbon?" };
const SLOW = { agent: "travel-desk", request: "Find Rowan Vale's past Lisbon trips." };
/** QUICK's question as an answered row shows it: cut at 56 characters, the "…" included. */
const QUICK_SHOWN = "“Which seat and trains does Rowan Vale take to and from…”";
const TIMED_OUT_WORDS = "Stopped waiting · answer can be collected later";
const PAYROLL_ROW = "Refused by policy · Payroll's settings don't allow Trip Planner to ask. Contact Dana Okafor (Finance) to request access.";
const PAYROLL_SUMMARY = "Not sent · Payroll's settings don't allow Trip Planner to ask. Contact Dana Okafor (Finance) to request access.";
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
/** Each ask row as a person reads it, the answer line and its actions left out: its status words, call id and question. */
const heads = () => Array.from(host!.querySelectorAll('[data-testid="chat-ask"]')).map((row) => {
  const copy = row.cloneNode(true) as HTMLElement;
  copy.querySelector('[data-testid="chat-ask-answer"]')?.remove();
  copy.querySelector('[data-testid="asked-run-link"]')?.remove();
  copy.querySelector('[data-testid="chat-ask-collect"]')?.remove();
  return (copy.textContent ?? "").replace(/\s+/g, " ").trim();
});

describe("a running chat reply's asks", () => {
  it("says who is asked and where each ask stands while the run goes on, then the final states once it ends", async () => {
    view = chatView("running", []);
    await mount();
    expect(frames, "the chat follows the running reply's stream").toBeDefined();

    // The model asked for the call: it is being sent.
    await send(planned("ask-quick", "ask_agent", QUICK));
    expect(text('[data-testid="chat-ask"] .status-word')).toEqual(["Asking Travel Desk · sending"]);

    // The call started: it waits for Travel Desk, with its wait; the turn line says so with the count of the limit.
    await send(started("ask-quick", "ask_agent", QUICK, WAIT));
    expect(text('[data-testid="chat-ask-line"]')).toEqual(["Trip Planner is working on it · asked Travel Desk (ask-quick): waiting (3.0 s limit) · 1 of 4 asks sent"]);
    expect(text('[data-testid="chat-ask"] .status-word')).toEqual(["Asked Travel Desk · waiting (3.0 s limit)"]);
    expect(reply().querySelector('[data-testid="chat-ask"]')!.getAttribute("data-state")).toBe("waiting");

    // Answered; a second ask times out with an answer still pending; a collect call waits for it.
    await send(
      finished("ask-quick", "ask_agent", outcome({})),
      planned("ask-slow", "ask_agent", SLOW), started("ask-slow", "ask_agent", SLOW, WAIT),
      finished("ask-slow", "ask_agent", outcome({ status: "timed_out", code: "ask_timeout", sent: 2, runId: "run_desk_2", open: true })),
      planned("collect-slow", "ask_agent_result", { askId: "ask_2", timeoutMs: 20000 }), started("collect-slow", "ask_agent_result", { askId: "ask_2", timeoutMs: 20000 })
    );
    expect(text('[data-testid="chat-ask"] .status-word')).toEqual(["Answered by Travel Desk", TIMED_OUT_WORDS, "Collecting an ask · waiting"]);
    expect(text('[data-testid="chat-ask-line"]')).toEqual(["Trip Planner is working on it · asked Travel Desk (ask-slow): stopped waiting, answer can be collected later · 2 of 4 asks sent"]);

    // The run ends: the chat view read after it gives each call's final outcome; the working line goes.
    view = chatView("succeeded", [
      { id: "ask-quick", name: "ask_agent", arguments: QUICK, ok: true, result: null, error: null, ask: outcome({}) },
      { id: "ask-slow", name: "ask_agent", arguments: SLOW, ok: true, result: null, error: null,
        ask: outcome({ status: "timed_out", code: "ask_timeout", sent: 2, runId: "run_desk_2", open: false, collectedBy: { callId: "collect-slow", afterMs: 3000, status: "done" } }), ...WAIT },
      { id: "collect-slow", name: "ask_agent_result", arguments: { askId: "ask_2" }, ok: true, result: null, error: null, ask: outcome({ sent: 2, runId: "run_desk_2" }) }
    ], "Here is what Travel Desk told me.");
    await act(async () => { endStream!(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    for (let i = 0; i < 5 && reply().getAttribute("data-status") === "running"; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(reply().getAttribute("data-status")).toBe("succeeded");
    expect(text('[data-testid="chat-ask-line"]')).toEqual([]);
    expect(text('[data-testid="chat-ask"] .status-word')).toEqual(["Answered by Travel Desk", "Answer collected 3.0 s after the ask (collect-slow) · Trip Planner stopped waiting at 3.0 s", "Answered by Travel Desk"]);
  });

  it("once it ends with tool calls shown, the tool rows alone give the asks' final states", async () => {
    window.localStorage.setItem("omega-studio-chat-tool-calls", "shown");
    view = chatView("running", []);
    await mount();
    await send(started("ask-quick", "ask_agent", QUICK, WAIT), finished("ask-quick", "ask_agent", outcome({})));
    expect(text('[data-testid="chat-tool-call"] .status-word')).toEqual(["Answered by Travel Desk"]);
    expect(text('[data-testid="chat-ask"]')).toEqual([]);
    expect(text('[data-testid="chat-ask-line"]')).toHaveLength(1);

    view = chatView("succeeded", [{ id: "ask-quick", name: "ask_agent", arguments: QUICK, ok: true, result: null, error: null, ask: outcome({}) }], "Window seat.");
    await act(async () => { endStream!(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    for (let i = 0; i < 5 && reply().getAttribute("data-status") === "running"; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(reply().getAttribute("data-status")).toBe("succeeded");
    expect(reply().querySelector('[data-testid="chat-tool-calls"]')!.textContent).toContain("Answered by Travel Desk");
    expect(text('[data-testid="chat-ask"]')).toEqual([]);
    expect((reply().textContent ?? "").split("Answered by Travel Desk")).toHaveLength(2);
  });

  it("a refused ask recorded without a summary, and one not sent, keep the protocol's own words", async () => {
    view = chatView("running", []);
    await mount();
    const payroll = { agent: "payroll", request: "Allowance?" };
    await send(
      started("ask-1", "ask_agent", payroll, WAIT),
      finished("ask-1", "ask_agent", outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", sent: 0, runId: null })),
      started("ask-2", "ask_agent", QUICK, WAIT),
      finished("ask-2", "ask_agent", outcome({ status: "not_sent", code: "ask_run_limit", sent: 4, limit: 4, runId: null }))
    );
    expect(text('[data-testid="chat-ask"] .status-word')).toEqual(["Refused by policy · Payroll did not receive the question", "Not sent · ask limit 4 of 4"]);
    expect(Array.from(host!.querySelectorAll('[data-testid="chat-ask"]')).map((row) => row.getAttribute("data-state"))).toEqual(["refused", "not_sent"]);
  });
});

describe("step 4: a timed-out ask a later call collected reads collected while the run still runs", () => {
  const OPEN = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true });
  const COLLECT_ARGS = { askId: "ask_1", timeoutMs: 20000 };

  it("step 4: the collected row reads collected with no reload, and the line reports no open asks", async () => {
    view = chatView("running", []);
    await mount();
    await send(
      started("ask-1", "ask_agent", SLOW, WAIT),
      finished("ask-1", "ask_agent", OPEN),
      started("collect-1", "ask_agent_result", COLLECT_ARGS),
      finished("collect-1", "ask_agent_result", outcome({}), { collects: { callId: "ask-1", afterMs: 9300 } })
    );
    expect(reply().getAttribute("data-status")).toBe("running");
    expect(text('[data-testid="chat-ask"] .status-word')).toEqual(["Answer collected 9.3 s after the ask (collect-1) · Trip Planner stopped waiting at 3.0 s", "Answered by Travel Desk"]);
    expect(text('[data-testid="chat-ask-line"]')).toHaveLength(1);
    expect(text('[data-testid="chat-ask-line"]')[0]).toContain("no asks open");
  });

  it("step 4: the collect's finished frame before the ask's own finished frame gives the same collected row", async () => {
    view = chatView("running", []);
    await mount();
    await send(
      started("ask-1", "ask_agent", SLOW, WAIT),
      started("collect-1", "ask_agent_result", COLLECT_ARGS),
      finished("collect-1", "ask_agent_result", outcome({}), { collects: { callId: "ask-1", afterMs: 9300 } }),
      finished("ask-1", "ask_agent", OPEN)
    );
    expect(reply().getAttribute("data-status")).toBe("running");
    expect(text('[data-testid="chat-ask"] .status-word')).toEqual(["Answer collected 9.3 s after the ask (collect-1) · Trip Planner stopped waiting at 3.0 s", "Answered by Travel Desk"]);
    expect(text('[data-testid="chat-ask-line"]')).toHaveLength(1);
    expect(text('[data-testid="chat-ask-line"]')[0]).toContain("no asks open");
  });

  it("step 4: a chat view read mid-run whose call carries collectedBy wins over a stream row that told open", async () => {
    view = chatView("running", [
      { id: "ask-1", name: "ask_agent", arguments: SLOW, ok: true, result: null, error: null,
        ask: outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: false, collectedBy: { callId: "collect-1", afterMs: 9300, status: "done" } }) },
      { id: "collect-1", name: "ask_agent_result", arguments: COLLECT_ARGS, ok: true, result: null, error: null, ask: outcome({}) }
    ]);
    await mount();
    await send(started("ask-1", "ask_agent", SLOW, WAIT), finished("ask-1", "ask_agent", OPEN));
    expect(reply().getAttribute("data-status")).toBe("running");
    expect(text('[data-testid="chat-ask"] .status-word')).toEqual(["Answer collected 9.3 s after the ask (collect-1) · Trip Planner stopped waiting at 3.0 s", "Answered by Travel Desk"]);
    expect(text('[data-testid="chat-ask-line"]')).toHaveLength(1);
    expect(text('[data-testid="chat-ask-line"]')[0]).toContain("no asks open");
  });
});

describe("step 5: the running turn's line once the open ask was collected and the limit was reached", () => {
  it("step 5: reads Trip Planner is working on it · no asks open · 2 of 2 asks sent (limit reached)", async () => {
    const WAIT2 = { askWait: { timeoutMs: 3000, limit: 2 } };
    const payroll = { agent: "payroll", request: "Allowance?" };
    view = chatView("running", []);
    await mount();
    await send(
      started("ask-1", "ask_agent", SLOW, WAIT2),
      finished("ask-1", "ask_agent", outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true, sent: 1, limit: 2 }), { durationMs: 3000 }),
      started("ask-2", "ask_agent", payroll, WAIT2),
      finished("ask-2", "ask_agent", outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", sent: 1, limit: 2, runId: null })),
      started("ask-3", "ask_agent", QUICK, WAIT2),
      finished("ask-3", "ask_agent", outcome({ sent: 2, limit: 2, runId: "run_desk_3" })),
      started("collect-1", "ask_agent_result", { askId: "ask_1", timeoutMs: 20000 }),
      finished("collect-1", "ask_agent_result", outcome({ sent: 2, limit: 2, runId: "run_desk_1" }), { collects: { callId: "ask-1", afterMs: 9300 } }),
      started("ask-5", "ask_agent", QUICK, WAIT2),
      finished("ask-5", "ask_agent", outcome({ status: "not_sent", code: "ask_run_limit", sent: 2, limit: 2, runId: null }))
    );
    expect(reply().getAttribute("data-status")).toBe("running");
    expect(text('[data-testid="chat-ask-line"]')).toEqual(["Trip Planner is working on it · no asks open · 2 of 2 asks sent (limit reached)"]);
    expect(text('[data-testid="chat-ask"] .status-word')).toEqual([
      "Answer collected 9.3 s after the ask (collect-1) · Trip Planner stopped waiting at 3.0 s", "Refused by policy · Payroll did not receive the question", "Answered by Travel Desk", "Answered by Travel Desk",
      "Not sent · ask limit 2 of 2"
    ]);
    expect(text('[data-testid="chat-ask"][data-state="not_sent"] .chat-ask-next')).toEqual(["To try again, send the unsent question as a new message after this turn finishes. A new request starts with 2 asks."]);
  });
});

describe("step 2: an answered ask's answer shows under its row", () => {
  const SEAT = "An aisle seat on the 7:40 train from Porto to Lisbon. I have no note of a return train.";
  const LONG = "Rowan Vale's last Lisbon trip was Tuesday 12 to Friday 15 May 2026:\n  3 nights at Hotel Aurora. " + "x".repeat(200);
  const LONG_LINE = LONG.replace(/\s+/g, " ");
  const done = (answer: string, askId = "ask_x") => ({
    askId, status: "done", agent: { id: "travel-desk", name: "Travel Desk" }, answer, message: "Travel Desk answered from its own memory and tools."
  });

  it("step 2: while the run goes on, the ask's and the collect call's answers show as one line, a long one cut at 140 characters", async () => {
    view = chatView("running", []);
    await mount();
    await send(
      started("ask-1", "ask_agent", SLOW, WAIT),
      finished("ask-1", "ask_agent", outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true }),
        { result: { askId: "ask_1", status: "timed_out", open: true, message: "Travel Desk was still working when Trip Planner stopped waiting." } }),
      started("ask-3", "ask_agent", QUICK, WAIT),
      finished("ask-3", "ask_agent", outcome({ sent: 2, runId: "run_desk_3" }), { result: done(SEAT) }),
      started("collect-1", "ask_agent_result", { askId: "ask_1" }),
      finished("collect-1", "ask_agent_result", outcome({ sent: 2, runId: "run_desk_1" }), { result: done(LONG) })
    );
    expect(reply().getAttribute("data-status")).toBe("running");
    expect(text('[data-testid="chat-ask-answer"]')).toEqual([`Travel Desk: "${SEAT}"`, `Travel Desk: "${LONG_LINE.slice(0, 139)}…"`]);
    expect(host!.querySelector('[data-testid="chat-ask-answer"]')!.getAttribute("title")).toBe(SEAT);
    // One line: the answer's own line breaks and runs of spaces read as one space.
    expect(Array.from(host!.querySelectorAll('[data-testid="chat-ask-answer"]')).map((element) => element.textContent)[1]).toBe(`Travel Desk: "${LONG_LINE.slice(0, 139)}…"`);
    expect(text('[data-testid="chat-ask"]').some((row) => row.startsWith("Answered by Travel Desk"))).toBe(true);
  });

  it("step 2: a chat view read mid-run, after the ask returned, shows its answer", async () => {
    view = chatView("running", [{ id: "ask-3", name: "ask_agent", arguments: QUICK, ok: true, result: done(SEAT), error: null, ask: outcome({}) }]);
    await mount();
    expect(reply().getAttribute("data-status")).toBe("running");
    expect(text('[data-testid="chat-ask-answer"]')).toEqual([`Travel Desk: "${SEAT}"`]);
  });

  it("step 2: once the run ended with tool calls hidden, the answer still shows under the ask's row", async () => {
    view = chatView("running", []);
    await mount();
    await send(started("ask-3", "ask_agent", QUICK, WAIT), finished("ask-3", "ask_agent", outcome({}), { result: done(SEAT) }));
    view = chatView("succeeded", [{ id: "ask-3", name: "ask_agent", arguments: QUICK, ok: true, result: done(SEAT), error: null, ask: outcome({}) }], "Aisle seat.");
    await act(async () => { endStream!(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    for (let i = 0; i < 5 && reply().getAttribute("data-status") === "running"; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(reply().getAttribute("data-status")).toBe("succeeded");
    expect(text('[data-testid="chat-ask-answer"]')).toEqual([`Travel Desk: "${SEAT}"`]);
  });
});

describe("steps 2, 3 and 4: each ask row says which ask it is, why a refusal was not sent, and what an open timeout means", () => {
  const WAIT2 = { askWait: { timeoutMs: 3000, limit: 2 } };
  const payroll = { agent: "payroll", request: "What is Rowan Vale's travel allowance?" };
  const SEAT = "An aisle seat on the 7:40 train from Porto to Lisbon.";
  const TRIPS = "Three trips to Lisbon in 2026.";
  const AGENT = { id: "travel-desk", name: "Travel Desk" };
  const OPEN = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true, sent: 1, limit: 2 });
  const OPEN_RESULT = { askId: "ask_1", status: "timed_out", open: true, agent: AGENT, message: "Travel Desk was still working when Trip Planner stopped waiting." };
  const REFUSED = outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", sent: 1, limit: 2, runId: null });
  const REFUSED_RESULT = {
    askId: "ask_2", status: "refused", code: "ask_refused_by_target", agent: { id: "payroll", name: "Payroll" },
    message: "Payroll's settings refused this ask: they don't list Trip Planner, so Payroll didn't run or see the question.", refusalSummary: PAYROLL_SUMMARY
  };
  const done = (askId: string, answer: string) => ({ askId, status: "done", agent: AGENT, answer, message: "Travel Desk answered from its own memory and tools." });
  const COLLECTED_ASK = `Answer collected 9.3 s after the ask (collect-1) · Trip Planner stopped waiting at 3.0 s · ask-1 · “${SLOW.request}”`;
  const FIRST = [
    started("ask-1", "ask_agent", SLOW, WAIT2), finished("ask-1", "ask_agent", OPEN, { result: OPEN_RESULT, durationMs: 3000 }),
    started("ask-2", "ask_agent", payroll, WAIT2), finished("ask-2", "ask_agent", REFUSED, { result: REFUSED_RESULT }),
    started("ask-3", "ask_agent", QUICK, WAIT2), finished("ask-3", "ask_agent", outcome({ sent: 2, limit: 2, runId: "run_desk_3" }), { result: done("ask_3", SEAT) })
  ];
  const COLLECT = [
    started("collect-1", "ask_agent_result", { askId: "ask_1", timeoutMs: 20000 }),
    finished("collect-1", "ask_agent_result", outcome({ sent: 2, limit: 2, runId: "run_desk_1" }), { result: done("ask_1", TRIPS), collects: { callId: "ask-1", afterMs: 9300 } })
  ];

  it("step 2: the running line names the answered ask (ask-3) while ask-1 is open, and every row shows its call id", async () => {
    view = chatView("running", []);
    await mount();
    await send(...FIRST);
    expect(reply().getAttribute("data-status")).toBe("running");
    expect(text('[data-testid="chat-ask-line"]')).toEqual(["Trip Planner is working on it · answered by Travel Desk (ask-3) · 2 of 2 asks sent (limit reached)"]);
    expect(heads()).toEqual([`${TIMED_OUT_WORDS} · ask-1 · “${SLOW.request}”`, `${PAYROLL_ROW} · ask-2`, `Answered by Travel Desk · ask-3 · ${QUICK_SHOWN}`]);
    // The stopped ask offers Collect by its askId, disabled while the turn is being answered.
    const collect = Array.from(host!.querySelectorAll<HTMLButtonElement>('[data-testid="chat-ask-collect"]'));
    expect(collect.map((button) => [button.dataset.askId, button.disabled])).toEqual([["ask_1", true]]);
  });

  it("step 4: the timeout offers later collection, then reads collected once collect-1 collects it", async () => {
    view = chatView("running", []);
    await mount();
    await send(...FIRST);
    const rows = () => Array.from(host!.querySelectorAll('[data-testid="chat-ask"]'));
    expect(rows()[0]!.getAttribute("data-state")).toBe("timed_out");
    expect(text('[data-testid="chat-ask"] .status-word')[0]).toBe(TIMED_OUT_WORDS);
    await send(...COLLECT);
    expect(heads()[0]).toBe(COLLECTED_ASK);
    expect(reply().textContent).not.toContain(TIMED_OUT_WORDS);
  });

  it("step 4: the direct answer and the collected answer each show their own question and call id, the full question as a tooltip", async () => {
    view = chatView("running", []);
    await mount();
    await send(...FIRST, ...COLLECT);
    expect(heads()).toEqual([
      COLLECTED_ASK, `${PAYROLL_ROW} · ask-2`, `Answered by Travel Desk · ask-3 · ${QUICK_SHOWN}`,
      "Answered by Travel Desk · collect-1 · “Find Rowan Vale's past Lisbon trips.”"
    ]);
    const titles = Array.from(host!.querySelectorAll('[data-testid="chat-ask"] [data-testid="chat-ask-question"]')).map((element) => element.getAttribute("title"));
    expect(titles).toEqual([SLOW.request, QUICK.request, SLOW.request]);
    expect(text('[data-testid="chat-ask-answer"]')).toEqual([`Travel Desk: "${TRIPS}"`, `Travel Desk: "${SEAT}"`, `Travel Desk: "${TRIPS}"`]);
  });

  it("step 4: a chat view read mid-run, with no stream, gives the same questions and call ids", async () => {
    view = chatView("running", [
      { id: "ask-1", name: "ask_agent", arguments: SLOW, ok: true, error: null, result: { ...OPEN_RESULT, open: false, collectedBy: { callId: "collect-1", afterMs: 9300 } },
        ask: { ...OPEN, open: false, collectedBy: { callId: "collect-1", afterMs: 9300, status: "done" } }, ...WAIT2 },
      { id: "ask-2", name: "ask_agent", arguments: payroll, ok: true, error: null, result: REFUSED_RESULT, ask: REFUSED },
      { id: "ask-3", name: "ask_agent", arguments: QUICK, ok: true, error: null, result: done("ask_3", SEAT), ask: outcome({ sent: 2, limit: 2 }) },
      { id: "collect-1", name: "ask_agent_result", arguments: { askId: "ask_1" }, ok: true, error: null, result: done("ask_1", TRIPS), ask: outcome({ sent: 2, limit: 2 }) }
    ]);
    await mount();
    expect(heads()).toEqual([
      COLLECTED_ASK, `${PAYROLL_ROW} · ask-2`, `Answered by Travel Desk · ask-3 · ${QUICK_SHOWN}`,
      "Answered by Travel Desk · collect-1 · “Find Rowan Vale's past Lisbon trips.”"
    ]);
  });

  it("REGRESSION GUARD: a collect whose handle names no ask of this reply shows its call id and no borrowed question", async () => {
    view = chatView("running", [
      { id: "ask-3", name: "ask_agent", arguments: QUICK, ok: true, error: null, result: done("ask_3", SEAT), ask: outcome({}) },
      { id: "collect-9", name: "ask_agent_result", arguments: { askId: "ask_elsewhere" }, ok: true, error: null, result: done("ask_elsewhere", TRIPS), ask: outcome({}) }
    ]);
    await mount();
    expect(heads()).toEqual([`Answered by Travel Desk · ask-3 · ${QUICK_SHOWN}`, "Answered by Travel Desk · collect-9"]);
  });
});
