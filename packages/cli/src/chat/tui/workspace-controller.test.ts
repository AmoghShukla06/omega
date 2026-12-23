import { describe, expect, it, vi } from "vitest";
import type { TuiApprovalRequest, TuiEventHandlers, TuiMessage, TuiStatus, TuiTool } from "./types.js";
import { approvalEnterDefault } from "./components/approval-default-tier.js";
import { orderResumableSessions } from "../session-switch.js";
import {
  WORKSPACE_TUI_LIVE_DELTA_SEQ_BASE,
  type WorkspaceTuiEvent,
  type WorkspaceTuiEventBase
} from "./workspace-events.js";
import {
  createWorkspaceTuiController,
  emitWorkspaceTuiEventToHandlers,
  resolveWorkspaceTuiControllerSelection
} from "./workspace-controller.js";

const ESC = "\u001b";
const BEL = "\u0007";
const C1_CSI = "\u009b";
const C1_OSC = "\u009d";
const BIDI_OVERRIDE = "\u202e";
const UNSAFE_TERMINAL_CHAR = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

const BASE: WorkspaceTuiEventBase = {
  schemaVersion: "omega-workspace/v1",
  seq: 1,
  conversationId: "conv/1",
  at: "2026-07-09T00:00:00.000Z"
};

describe("resolveWorkspaceTuiControllerSelection", () => {
  it("stays disabled unless remote workspace TUI mode is explicitly requested", () => {
    expect(resolveWorkspaceTuiControllerSelection(["--tui"], {})).toBeUndefined();
  });

  it("accepts explicit server/auth/agent args for opt-in remote workspace TUI mode", () => {
    const selection = resolveWorkspaceTuiControllerSelection(
      [
        "--tui",
        "--workspace-server",
        "http://127.0.0.1:8787/",
        "--workspace-server-api-key-env",
        "OMEGA_TEST_TOKEN",
        "--workspace-agent",
        "researcher",
        "--workspace-mode",
        "society",
        "--workspace-title",
        "Launch plan",
        "--workspace-conversation",
        "conv_existing"
      ],
      { OMEGA_TEST_TOKEN: "secret" }
    );

    expect(selection?.options).toMatchObject({
      baseUrl: "http://127.0.0.1:8787",
      apiKey: "secret",
      agentId: "researcher",
      mode: "society",
      title: "Launch plan",
      conversationId: "conv_existing"
    });
  });

  it("can be enabled entirely from environment for daemon-attached TUI runs", () => {
    const selection = resolveWorkspaceTuiControllerSelection([], {
      OMEGA_WORKSPACE_TUI: "1",
      OMEGA_WORKSPACE_SERVER_URL: "http://daemon.local/",
      OMEGA_WORKSPACE_API_KEY: "workspace-key"
    });

    expect(selection?.options).toMatchObject({
      baseUrl: "http://daemon.local",
      apiKey: "workspace-key"
    });
  });

  it("uses daemon targeting defaults only when daemon transport is explicit", () => {
    const selection = resolveWorkspaceTuiControllerSelection(
      ["--workspace-transport", "daemon", "--api-key", "inline-key"],
      {}
    );

    expect(selection?.options).toMatchObject({
      baseUrl: "http://127.0.0.1:8787",
      apiKey: "inline-key"
    });
  });

  it("lets explicit local transport override remote workspace env", () => {
    expect(resolveWorkspaceTuiControllerSelection(["--workspace-transport", "local"], {
      OMEGA_WORKSPACE_TUI_SERVER_URL: "http://daemon.local",
      OMEGA_WORKSPACE_API_KEY: "workspace-key"
    })).toBeUndefined();
  });
});

describe("workspace TUI controller", () => {
  it("lists remote conversations and loads transcript detail with bearer auth", async () => {
    const calls: FetchCall[] = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      if (String(url).endsWith("/workspace/conversations")) {
        return jsonResponse(200, {
          conversations: [
            { id: "conv-new", title: "Newest run", createdAt: "2026-07-09T02:00:00.000Z", turns: 3, usage: { totalTokens: 1200, costUsd: 0.0123, costPriced: true } },
            { id: "conv-current", title: "Current run", createdAt: "2026-07-09T01:00:00.000Z" }
          ]
        });
      }
      return jsonResponse(200, {
        conversation: { id: "conv-new" },
        messages: [
          { id: "u1", role: "user", text: "question" },
          { id: "a1", role: "agent", text: "answer" },
          { id: "bad", role: "unknown", text: "ignored" }
        ]
      });
    });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      apiKey: "secret",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-current"
    });

    const sessions = await controller.listSessions!();
    const transcript = await controller.loadSessionTranscript!("conv-new");

    expect(sessions).toEqual([
      { id: "conv-new", title: "Newest run", turns: 3, createdAt: "2026-07-09T02:00:00.000Z", current: false, usage: { totalTokens: 1200, costUsd: 0.0123, costPriced: true } },
      { id: "conv-current", title: "Current run", turns: 0, turnsUnknown: true, createdAt: "2026-07-09T01:00:00.000Z", current: true }
    ]);
    expect(transcript).toEqual([
      { id: "u1", role: "user", text: "question" },
      { id: "a1", role: "assistant", text: "answer" }
    ]);
    expect(calls).toEqual([
      expect.objectContaining({
        method: "GET",
        url: "https://api.omega.test/workspace/conversations",
        authorization: "Bearer secret",
        accept: "application/json"
      }),
      expect.objectContaining({
        method: "GET",
        url: "https://api.omega.test/workspace/conversations/conv-new",
        authorization: "Bearer secret",
        accept: "application/json"
      })
    ]);
  });

  it("includes server-reported usage in the picker data and /cost receipt", async () => {
    const seen = collectHandlers();
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith("/workspace/conversations")) {
        return jsonResponse(200, {
          conversations: [{
            id: "conv-current",
            createdAt: "2026-07-09T01:00:00.000Z",
            turns: 2,
            usage: { totalTokens: 900, costUsd: 0.0042, costPriced: true }
          }]
        });
      }
      if (String(url).endsWith("/workspace/conversations/conv-current")) {
        return jsonResponse(200, {
          conversation: {
            id: "conv-current",
            createdAt: "2026-07-09T01:00:00.000Z",
            turns: 2,
            usage: { totalTokens: 900, costUsd: 0.0042, costPriced: true }
          },
          messages: []
        });
      }
      if (String(url).endsWith("/workspace/conversations/conv-current/events")) {
        return sseResponse([
          eventFor("conv-current", { seq: 1, type: "status", status: "done" }),
          eventFor("conv-current", { seq: 2, type: "done" })
        ]);
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-current"
    });

    await expect(controller.listSessions!()).resolves.toEqual([{
      id: "conv-current",
      turns: 2,
      createdAt: "2026-07-09T01:00:00.000Z",
      current: true,
      usage: { totalTokens: 900, costUsd: 0.0042, costPriced: true }
    }]);
    controller.start(seen.handlers);
    controller.dispatchSlash!("/cost --json");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(1));
    expect(seen.messages[0]?.text).toContain('"totalTokens":900');
    expect(seen.messages[0]?.text).toContain('"usd":0.0042');
    controller.stop();
  });

  // TUI-B04 verify MEDIUM-3: the hosted list has no turn field, the controller reported 0 turns, and
  // the resume picker then dropped every untitled conversation as an empty launch.
  it("an untitled hosted conversation keeps its place in the resume order; its last activity is used", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith("/workspace/conversations")) {
        return jsonResponse(200, {
          conversations: [
            { id: "conv-untitled", title: "", createdAt: "2026-07-09T01:00:00.000Z", updatedAt: "2026-07-09T03:00:00.000Z" },
            { id: "conv-titled", title: "Titled run", createdAt: "2026-07-09T02:00:00.000Z", updatedAt: "2026-07-09T02:30:00.000Z" },
            { id: "conv-counted", title: "", turns: 2, createdAt: "2026-07-09T00:30:00.000Z", updatedAt: "not a date" }
          ]
        });
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      apiKey: "secret",
      fetch: fetchMock as unknown as typeof fetch
    });

    const sessions = await controller.listSessions!();
    expect(sessions.find((row) => row.id === "conv-untitled")).toEqual({
      id: "conv-untitled",
      turns: 0,
      turnsUnknown: true,
      createdAt: "2026-07-09T01:00:00.000Z",
      updatedAt: "2026-07-09T03:00:00.000Z",
      current: false
    });
    // A real count from the server is kept as a count, and an unparseable updatedAt is dropped.
    expect(sessions.find((row) => row.id === "conv-counted")).toEqual({
      id: "conv-counted",
      turns: 2,
      createdAt: "2026-07-09T00:30:00.000Z",
      current: false
    });
    expect(orderResumableSessions(sessions).map((row) => row.id)).toEqual(["conv-untitled", "conv-titled", "conv-counted"]);
  });

  it("switches remote conversations with a fresh sequence fence and ignores late old-stream events", async () => {
    const calls: FetchCall[] = [];
    const oldStream = deferred<Response>();
    const settled = deferred<void>();
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      const path = String(url);
      if (path.endsWith("/conv-A/events")) {
        return oldStream.promise;
      }
      if (path.endsWith("/conv-B")) {
        return jsonResponse(200, { conversation: { id: "conv-B" }, messages: [] });
      }
      if (path.endsWith("/conv-B/events")) {
        return sseResponse([
          eventFor("conv-B", { seq: 1, type: "message_complete", message: { id: "b1", role: "agent", text: "from B" } }),
          eventFor("conv-B", { seq: 2, type: "status", status: "done" }),
          eventFor("conv-B", { seq: 3, type: "done" })
        ]);
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers({ onSettled: () => settled.resolve() });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-A"
    });

    controller.start(seen.handlers);
    await controller.attachSession!("conv-B");
    await settled.promise;
    oldStream.resolve(sseResponse([
      eventFor("conv-A", { seq: 1, type: "message_complete", message: { id: "a-late", role: "agent", text: "late A" } }),
      eventFor("conv-A", { seq: 2, type: "done" })
    ]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.stop();

    expect(seen.messages).toEqual([{ id: "b1", updatesRow: true, role: "assistant", text: "from B" }]);
    expect(seen.status.at(-1)).toMatchObject({ busy: false, statusLabel: "ready", settledTurn: true });
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.omega.test/workspace/conversations/conv-A/events",
      "https://api.omega.test/workspace/conversations/conv-B",
      "https://api.omega.test/workspace/conversations/conv-B/events"
    ]);
  });

  it("reattaches the current conversation as a fenced replay instead of treating it as a no-op", async () => {
    const oldStream = deferred<Response>();
    const settled = deferred<void>();
    let eventStreamCalls = 0;
    const fetchMock = vi.fn(async (url: string | URL) => {
      const path = String(url);
      if (path.endsWith("/conv-current/events")) {
        eventStreamCalls += 1;
        if (eventStreamCalls === 1) return oldStream.promise;
        return sseResponse([
          eventFor("conv-current", {
            seq: 1,
            type: "message_complete",
            message: { id: "current-1", role: "agent", text: "rebuilt current transcript" }
          }),
          eventFor("conv-current", { seq: 2, type: "done" })
        ]);
      }
      if (path.endsWith("/conv-current")) {
        return jsonResponse(200, { conversation: { id: "conv-current" }, messages: [] });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers({ onSettled: () => settled.resolve() });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-current"
    });

    controller.start(seen.handlers);
    await controller.attachSession!("conv-current");
    await settled.promise;
    oldStream.resolve(sseResponse([]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.stop();

    expect(eventStreamCalls).toBe(2);
    expect(seen.messages).toEqual([
      { id: "current-1", updatesRow: true, role: "assistant", text: "rebuilt current transcript" }
    ]);
  });

  it("creates a remote workspace conversation and feeds SSE events into TUI handlers", async () => {
    const calls: FetchCall[] = [];
    const settled = deferred<void>();
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      if (calls.length === 1) {
        return jsonResponse(201, { conversation: { id: "conv/1" } });
      }
      return sseResponse([
        event({ seq: 1, type: "status", status: "active" }),
        event({ seq: liveSeq(1), type: "message_delta", messageId: "msg-1", role: "agent", delta: "hel" }),
        event({ seq: liveSeq(2), type: "message_delta", messageId: "msg-1", role: "agent", delta: "lo" }),
        event({ seq: 2, type: "message_complete", message: { id: "msg-1", role: "agent", text: "hello" } }),
        event({ seq: 3, type: "status", status: "done" }),
        event({ seq: 4, type: "done" })
      ]);
    });
    const seen = collectHandlers({ onSettled: () => settled.resolve() });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test/",
      apiKey: "secret",
      fetch: fetchMock as unknown as typeof fetch,
      agentId: "aria",
      mode: "agent",
      title: "TUI run"
    });

    controller.start(seen.handlers);
    controller.submit("hello remote");
    await settled.promise;

    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.omega.test/workspace/conversations",
      authorization: "Bearer secret",
      body: { input: "hello remote", agentId: "aria", mode: "agent", title: "TUI run" }
    });
    expect(calls[1]).toMatchObject({
      method: "GET",
      url: "https://api.omega.test/workspace/conversations/conv%2F1/events",
      authorization: "Bearer secret",
      accept: "text/event-stream"
    });
    expect(seen.deltas).toEqual(["hel", "lo"]);
    expect(seen.messages).toContainEqual({ id: "msg-1", updatesRow: true, role: "assistant", text: "hello" });
    expect(seen.streamEnds).toBe(1);
    expect(seen.status.at(-1)).toMatchObject({ busy: false, statusLabel: "ready", settledTurn: true });
  });

  it("stamps the controller origin onto remote approval and tool handlers", async () => {
    const settled = deferred<void>();
    const fetchMock = vi.fn(async () => sseResponse([
      event({
        seq: 1,
        type: "approval_request",
        approval: { id: "ap-origin", title: "Approve command", risk: "high" }
      }),
      event({
        seq: 2,
        type: "activity",
        step: { id: "step-origin", kind: "sandbox", title: "pwd", status: "start" }
      }),
      event({
        seq: 3,
        type: "activity",
        step: { id: "step-origin", kind: "sandbox", title: "pwd", status: "ok", detail: { exitCode: 0 } }
      }),
      event({ seq: 4, type: "status", status: "done" }),
      event({ seq: 5, type: "done" })
    ]));
    const seen = collectHandlers({ onSettled: () => settled.resolve() });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test/root/",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv/1"
    });

    controller.start(seen.handlers);
    await settled.promise;

    expect(seen.approvals[0]).toMatchObject({ executionTarget: "https://api.omega.test/root" });
    expect(seen.tools.at(-1)).toMatchObject({ executionTarget: "https://api.omega.test/root" });
    controller.stop();
  });

  it("sanitizes daemon SSE messages, deltas, and tool metadata before TUI handlers", async () => {
    const settled = deferred<void>();
    const fetchMock = vi.fn(async () => sseResponse([
      event({
        seq: liveSeq(1),
        type: "message_delta",
        messageId: "msg-unsafe",
        role: "agent",
        delta: `live${ESC}]0;SSE_TITLE_INJECTION${BEL} text${ESC}[2J${BIDI_OVERRIDE}`
      }),
      event({
        seq: 1,
        type: "activity",
        step: {
          id: "step-1",
          kind: "tool",
          title: `inspect${ESC}]52;c;SSE_CLIPBOARD_INJECTION${BEL}\nforged detail`,
          status: "start"
        }
      }),
      event({
        seq: 2,
        type: "message_complete",
        message: {
          id: "msg-unsafe",
          role: "agent",
          text: `settled${C1_OSC}0;SSE_C1_TITLE_INJECTION${BEL} text\nsecond line${BEL}`
        }
      }),
      event({ seq: 3, type: "status", status: "done" }),
      event({ seq: 4, type: "done" })
    ]));
    const seen = collectHandlers({ onSettled: () => settled.resolve() });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv/1"
    });

    controller.start(seen.handlers);
    await settled.promise;

    expect(seen.deltas).toEqual(["live text"]);
    expect(seen.tools[0]?.detail).toBe("inspect forged detail");
    expect(seen.messages).toContainEqual({
      id: "msg-unsafe",
      updatesRow: true,
      role: "assistant",
      text: "settled text\nsecond line"
    });
    const output = [...seen.deltas, ...seen.tools.map((tool) => tool.detail ?? ""), ...seen.messages.map((message) => message.text)].join("\n");
    expect(output).not.toMatch(UNSAFE_TERMINAL_CHAR);
    expect(output).not.toContain("SSE_TITLE_INJECTION");
    expect(output).not.toContain("SSE_CLIPBOARD_INJECTION");
    expect(output).not.toContain("SSE_C1_TITLE_INJECTION");
    controller.stop();
  });

  it("posts follow-up guidance and resumes SSE strictly after the last durable seq", async () => {
    const calls: FetchCall[] = [];
    const settles = deferredCount(2);
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      if (calls.length === 1) {
        return jsonResponse(201, { conversation: { id: "conv-1" } });
      }
      if (calls.length === 2) {
        return sseResponse([
          eventFor("conv-1", { seq: 1, type: "status", status: "active" }),
          eventFor("conv-1", { seq: 2, type: "status", status: "done" }),
          eventFor("conv-1", { seq: 3, type: "done" })
        ]);
      }
      if (calls.length === 3) {
        return jsonResponse(202, { message: { id: "u2", role: "user", text: "next" } });
      }
      return sseResponse([
        eventFor("conv-1", { seq: 4, type: "status", status: "active" }),
        eventFor("conv-1", { seq: 5, type: "done" })
      ]);
    });
    const seen = collectHandlers({ onSettled: () => settles.tick() });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });

    controller.start(seen.handlers);
    controller.submit("first");
    await settles.waitFor(1);
    controller.submit("next");
    await settles.waitFor(2);

    expect(calls[2]).toMatchObject({
      method: "POST",
      url: "https://api.omega.test/workspace/conversations/conv-1/messages",
      body: { input: "next" }
    });
    expect(calls[3]).toMatchObject({
      method: "GET",
      url: "https://api.omega.test/workspace/conversations/conv-1/events",
      lastEventId: "3"
    });
  });

  it("reconnects a dropped workspace stream, resumes from its cursor, and flushes typed input once", async () => {
    const calls: FetchCall[] = [];
    const reconnected = deferred<Response>();
    const settled = deferred<void>();
    let firstStream = true;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      const path = String(url);
      if (path.endsWith("/events")) {
        if (firstStream) {
          firstStream = false;
          return sseResponse([eventFor("conv-1", { seq: 1, type: "status", status: "active" })]);
        }
        return reconnected.promise;
      }
      if (path.endsWith("/messages")) {
        return jsonResponse(202, { message: { id: "u1", role: "user", text: "typed during outage" } });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers({ onSettled: () => settled.resolve() });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-1"
    });

    controller.start(seen.handlers);
    await vi.waitFor(() => expect(seen.status.some((item) => item.statusLabel?.startsWith("reconnecting remote workspace"))).toBe(true));
    controller.submit("typed during outage");
    await vi.waitFor(() => expect(calls.filter((call) => call.url.endsWith("/events"))).toHaveLength(2));
    expect(calls[1]).toMatchObject({
      method: "GET",
      url: "https://api.omega.test/workspace/conversations/conv-1/events",
      lastEventId: "1"
    });

    reconnected.resolve(sseResponse([
      eventFor("conv-1", { seq: 2, type: "status", status: "done" }),
      eventFor("conv-1", { seq: 3, type: "done" })
    ]));
    await settled.promise;

    expect(calls.filter((call) => call.url.endsWith("/messages"))).toHaveLength(1);
    expect(calls.find((call) => call.url.endsWith("/messages"))).toMatchObject({
      method: "POST",
      body: { input: "typed during outage" },
      idempotencyKey: expect.stringMatching(/^omega-tui-message-[0-9a-f-]{36}$/u)
    });
    expect(seen.status.some((item) => item.statusLabel === "remote workspace reconnected")).toBe(true);
    controller.stop();
  });

  it("sends input queued after the reconnect budget ran out once the network is back", async () => {
    const calls: FetchCall[] = [];
    const settled = deferred<void>();
    let online = false;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      if (!online) throw new TypeError("fetch failed");
      const path = String(url);
      if (path.endsWith("/events")) {
        return sseResponse([eventFor("conv-1", { seq: 1, type: "done" })]);
      }
      if (path.endsWith("/messages")) {
        return jsonResponse(202, { message: { id: "u", role: "user", text: "ok" } });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers({ onSettled: () => settled.resolve() });
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-1"
    });
    const eventGets = () => calls.filter((call) => call.url.endsWith("/events")).length;

    controller.start(seen.handlers);
    controller.submit("first");
    // The recovering stream spends its whole reconnect budget and ends with an error.
    await vi.waitFor(() => expect(seen.status.some((item) => item.statusLabel === "error")).toBe(true), { timeout: 5_000 });
    expect(eventGets()).toBeGreaterThanOrEqual(4);
    online = true;
    controller.submit("second");
    await settled.promise;

    expect(calls.filter((call) => call.url.endsWith("/messages") && call.method === "POST").slice(-2).map((call) => call.body))
      .toEqual([{ input: "first" }, { input: "second" }]);
    controller.stop();
  }, 10_000);

  it("sends input still queued when a plain (not recovering) stream reopens, and input typed after it", async () => {
    const calls: FetchCall[] = [];
    let eventGets = 0;
    let messagePosts = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      const path = String(url);
      if (path.endsWith("/events")) {
        eventGets += 1;
        // The recovering stream opened for the failed send ends with a server error, so the queue stays.
        if (eventGets === 2) return new Response("unavailable", { status: 500 });
        return openSseResponse(init?.signal);
      }
      if (path.endsWith("/messages")) {
        messagePosts += 1;
        if (messagePosts === 1) throw new TypeError("fetch failed");
        return jsonResponse(202, { message: { id: `u${messagePosts}`, role: "user", text: "ok" } });
      }
      if (path.endsWith("/cancel")) return jsonResponse(503, { error: "temporarily unavailable" });
      if (path.endsWith("/workspace/conversations/conv-1")) {
        return jsonResponse(200, { conversation: { id: "conv-1", status: "active" }, messages: [] });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-1"
    });
    const sent = () => calls.filter((call) => call.url.endsWith("/messages") && call.method === "POST");

    controller.start(seen.handlers);
    await vi.waitFor(() => expect(eventGets).toBe(1));
    controller.submit("A");
    await vi.waitFor(() => expect(seen.status.some((item) => item.statusLabel === "error")).toBe(true));
    // A failed cancel restarts a plain stream while A is still queued.
    await controller.interrupt();
    expect(seen.status.some((item) => item.statusLabel === "cancel failed; run still active")).toBe(true);
    controller.submit("B");

    await vi.waitFor(() => expect(sent().map((call) => call.body)).toEqual([{ input: "A" }, { input: "A" }, { input: "B" }]));
    // The retried send of A reuses its idempotency key, so the server applies it once.
    expect(sent()[1]!.idempotencyKey).toBe(sent()[0]!.idempotencyKey);
    expect(seen.status.at(-1)?.statusLabel).not.toBe("queued while reconnecting remote workspace");
    controller.stop();
  });

  it("sends the queue in order when input is typed while that plain stream is still connecting", async () => {
    const calls: FetchCall[] = [];
    const reopened = deferred<Response>();
    let eventGets = 0;
    let messagePosts = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      const path = String(url);
      if (path.endsWith("/events")) {
        eventGets += 1;
        if (eventGets === 2) return new Response("unavailable", { status: 500 });
        // The plain stream the failed cancel restarts has not connected yet.
        if (eventGets === 3) return reopened.promise;
        return openSseResponse(init?.signal);
      }
      if (path.endsWith("/messages")) {
        messagePosts += 1;
        if (messagePosts === 1) throw new TypeError("fetch failed");
        return jsonResponse(202, { message: { id: `u${messagePosts}`, role: "user", text: "ok" } });
      }
      if (path.endsWith("/cancel")) return jsonResponse(503, { error: "temporarily unavailable" });
      if (path.endsWith("/workspace/conversations/conv-1")) {
        return jsonResponse(200, { conversation: { id: "conv-1", status: "active" }, messages: [] });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-1"
    });
    const sent = () => calls.filter((call) => call.url.endsWith("/messages") && call.method === "POST");

    controller.start(seen.handlers);
    await vi.waitFor(() => expect(eventGets).toBe(1));
    controller.submit("A");
    await vi.waitFor(() => expect(seen.status.some((item) => item.statusLabel === "error")).toBe(true));
    await controller.interrupt();
    await vi.waitFor(() => expect(eventGets).toBe(3));
    controller.submit("B");

    // A and B go out while the stream is still connecting, A first, without waiting for it.
    await vi.waitFor(() => expect(sent().map((call) => call.body)).toEqual([{ input: "A" }, { input: "A" }, { input: "B" }]));
    expect(seen.status.at(-1)).toMatchObject({ busy: true, statusLabel: "queued guidance sent" });
    reopened.resolve(openSseResponse(undefined));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent()).toHaveLength(3);
    controller.stop();
  });

  it("tells the user to reattach when a server upgrade removes the conversation stream", async () => {
    const seen = collectHandlers();
    const fetchMock = vi.fn(async () => new Response("gone", { status: 410 }));
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-upgraded"
    });

    controller.start(seen.handlers);
    await vi.waitFor(() => expect(seen.messages.at(-1)?.text).toContain("reattach the session after the workspace server upgrade"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seen.status.at(-1)).toMatchObject({ busy: false, statusLabel: "error" });
    controller.stop();
  });

  it("awaits the approval HTTP acknowledgement before reporting the matching resolution", async () => {
    const calls: FetchCall[] = [];
    const acknowledgement = deferred<Response>();
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      return acknowledgement.promise;
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      apiKey: "secret",
      fetch: fetchMock as unknown as typeof fetch
    });

    controller.start(seen.handlers);
    const resolution = Promise.resolve(controller.resolveApproval("ap/1", "once"));

    expect(seen.resolvedApprovalIds).toEqual([]);
    acknowledgement.resolve(jsonResponse(200, { approvalId: "ap/1", decision: "approve", at: "2026-07-09T00:00:00.000Z" }));
    await resolution;

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.omega.test/workspace/approvals/ap%2F1",
      authorization: "Bearer secret",
      body: { decision: "approve" }
    });
    expect(seen.resolvedApprovalIds).toEqual(["ap/1"]);
  });

  // P0 follow-up — the approval POST had no signal and no timeout, so a stalled server kept it open
  // forever behind the card (which the App releases after 15s). It is now aborted and reported.
  it("aborts an approval POST the server never answers, leaves it unresolved, and says so", async () => {
    let seenSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      seenSignal = init?.signal ?? undefined;
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      approvalPostTimeoutMs: 20
    });
    controller.start(seen.handlers);

    const resolveOnce = async (): Promise<void> => { await controller.resolveApproval("ap-1", "deny"); };
    await expect(resolveOnce()).rejects.toThrow("not acknowledged");
    expect(seenSignal?.aborted).toBe(true);
    expect(seen.resolvedApprovalIds).toEqual([]);
    expect(seen.messages.at(-1)?.text).toContain("remote workspace error");
  });

  it("rejects a failed approval POST, leaves it unresolved, and permits a successful retry", async () => {
    const calls: FetchCall[] = [];
    let attempt = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      attempt += 1;
      return attempt === 1
        ? jsonResponse(503, { error: "temporarily unavailable" })
        : jsonResponse(200, { approvalId: "ap-1", decision: "approve" });
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    const resolveOnce = async (): Promise<void> => { await controller.resolveApproval("ap-1", "once"); };
    await expect(resolveOnce()).rejects.toThrow("failed with 503");
    expect(seen.resolvedApprovalIds).toEqual([]);
    expect(seen.messages.at(-1)?.text).toContain("remote workspace error");

    await resolveOnce();
    expect(calls).toHaveLength(2);
    expect(seen.resolvedApprovalIds).toEqual(["ap-1"]);
  });

  it("waits for cancel acknowledgement, exposes stopping state, and coalesces double stop", async () => {
    const calls: FetchCall[] = [];
    const acknowledgement = deferred<Response>();
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      const path = String(url);
      if (path.endsWith("/events")) return openSseResponse(init?.signal);
      if (path.endsWith("/cancel")) return acknowledgement.promise;
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-1"
    });
    controller.start(seen.handlers);

    const first = controller.interrupt();
    const second = controller.interrupt();
    await vi.waitFor(() => expect(calls.filter((call) => call.url.endsWith("/cancel"))).toHaveLength(1));
    expect(seen.status.at(-1)).toMatchObject({ busy: true, statusLabel: "stopping remote run" });
    expect(seen.status.some((status) => status.statusLabel === "interrupted")).toBe(false);

    acknowledgement.resolve(jsonResponse(202, { conversation: { id: "conv-1", status: "canceled" } }));
    await Promise.all([first, second]);

    expect(seen.status.at(-1)).toMatchObject({ busy: false, statusLabel: "interrupted" });
    expect(calls.filter((call) => call.url.endsWith("/cancel"))).toHaveLength(1);
    controller.stop();
  });

  it("keeps a failed cancel attached and busy, then permits an acknowledged retry", async () => {
    const calls: FetchCall[] = [];
    let cancelAttempts = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      const path = String(url);
      if (path.endsWith("/events")) return openSseResponse(init?.signal);
      if (path.endsWith("/cancel")) {
        cancelAttempts += 1;
        return cancelAttempts === 1
          ? jsonResponse(503, { error: "temporarily unavailable" })
          : jsonResponse(202, { conversation: { id: "conv-1", status: "canceled" } });
      }
      if (path.endsWith("/workspace/conversations/conv-1")) {
        return jsonResponse(200, { conversation: { id: "conv-1", status: "active" }, messages: [] });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-1"
    });
    controller.start(seen.handlers);

    await controller.interrupt();
    expect(seen.status.at(-1)).toMatchObject({ busy: true, statusLabel: "cancel failed; run still active" });
    expect(seen.messages.at(-1)?.text).toContain("run remains attached");
    expect(seen.status.some((status) => status.statusLabel === "interrupted")).toBe(false);

    await controller.interrupt();
    expect(cancelAttempts).toBe(2);
    expect(seen.status.at(-1)).toMatchObject({ busy: false, statusLabel: "interrupted" });
    controller.stop();
  });

  it("reconciles a lost cancel response through conversation detail", async () => {
    const calls: FetchCall[] = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      const path = String(url);
      if (path.endsWith("/events")) return openSseResponse(init?.signal);
      if (path.endsWith("/cancel")) throw new TypeError("socket closed after write");
      if (path.endsWith("/workspace/conversations/conv-1")) {
        return jsonResponse(200, { conversation: { id: "conv-1", status: "canceled" }, messages: [] });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      conversationId: "conv-1"
    });
    controller.start(seen.handlers);

    await controller.interrupt();

    expect(calls.some((call) => call.method === "GET" && call.url.endsWith("/workspace/conversations/conv-1"))).toBe(true);
    expect(seen.status.at(-1)).toMatchObject({ busy: false, statusLabel: "interrupted" });
    expect(seen.messages.some((message) => message.text.includes("stop failed"))).toBe(false);
    controller.stop();
  });

  it("queues stop behind a pending conversation create and never opens an uncanceled stream", async () => {
    const calls: FetchCall[] = [];
    const created = deferred<Response>();
    const canceled = deferred<Response>();
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      const path = String(url);
      if (path.endsWith("/workspace/conversations")) return created.promise;
      if (path.endsWith("/cancel")) return canceled.promise;
      if (path.endsWith("/events")) return openSseResponse(init?.signal);
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);
    controller.submit("start a long run");
    await vi.waitFor(() => expect(calls.some((call) => call.url.endsWith("/workspace/conversations"))).toBe(true));

    const stop = controller.interrupt();
    expect(seen.status.at(-1)).toMatchObject({ busy: true, statusLabel: "stopping remote run" });
    created.resolve(jsonResponse(201, { conversation: { id: "conv-new", status: "active" } }));
    await vi.waitFor(() => expect(calls.some((call) => call.url.endsWith("/conv-new/cancel"))).toBe(true));
    expect(calls.some((call) => call.url.endsWith("/conv-new/events"))).toBe(false);

    canceled.resolve(jsonResponse(202, { conversation: { id: "conv-new", status: "canceled" } }));
    await stop;
    expect(seen.status.at(-1)).toMatchObject({ busy: false, statusLabel: "interrupted" });
    expect(calls.some((call) => call.url.endsWith("/conv-new/events"))).toBe(false);
    controller.stop();
  });

  it("rejects unsupported remote session/always decisions without posting", async () => {
    const fetchMock = vi.fn();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });

    const resolveSession = async (): Promise<void> => { await controller.resolveApproval("ap-1", "session"); };
    const resolveAlways = async (): Promise<void> => { await controller.resolveApproval("ap-1", "always"); };
    await expect(resolveSession()).rejects.toThrow("do not support the session decision");
    await expect(resolveAlways()).rejects.toThrow("do not support the always decision");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("exposes remote identity and reads bounded managed inventory with exact encoded GET paths", async () => {
    const calls: FetchCall[] = [];
    const connectorId = "github hosted/v2?ref#one";
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      const path = String(url);
      if (path.endsWith("/os/connectors")) {
        return jsonResponse(200, {
          schemaVersion: "omega-os-connectors/v1",
          generatedAt: "2026-07-11T00:00:00.000Z",
          connectors: [{
            id: connectorId,
            name: "GitHub Hosted",
            description: "Repository operations",
            status: "connected",
            origin: "catalog",
            auth: "oauth",
            toolCount: 2,
            bindings: [{ agent: "reviewer", boundTools: ["github.search"] }],
            accessToken: "connector-list-secret"
          }]
        });
      }
      if (path.endsWith("/tools")) {
        return jsonResponse(200, {
          schemaVersion: "omega-os-connectors/v1",
          id: connectorId,
          tools: [
            { name: "github.search", description: "Search repositories", risk: "low", secret: "tool-secret" },
            { name: "github.write", description: "Update a repository", risk: "high" }
          ]
        });
      }
      if (path.includes("/os/connectors/")) {
        return jsonResponse(200, {
          schemaVersion: "omega-os-connectors/v1",
          id: connectorId,
          name: "GitHub Hosted",
          description: "Repository operations",
          status: "connected",
          origin: "catalog",
          auth: "oauth",
          toolCount: 2,
          bindings: [{ agent: "reviewer", boundTools: ["github.search"] }],
          apiKey: "detail-secret",
          headers: { authorization: "detail-secret" }
        });
      }
      if (path.endsWith("/os/channels")) {
        return jsonResponse(200, {
          schemaVersion: "os-channels/v1",
          generatedAt: "2026-07-11T00:00:00.000Z",
          total: 1,
          channels: [{
            channelId: "managed-runs",
            scope: { kind: "tenant", accountId: "acct-1", orgId: "org-1" },
            events: 7,
            subscriptions: { total: 2, active: 1, disabled: 1 },
            deliveries: { total: 4, pending: 1, delivered: 2, deadLetter: 1 },
            lastEventAt: "2026-07-11T01:00:00.000Z",
            signingSecret: "channel-secret"
          }]
        });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test/root/",
      apiKey: "operator-secret",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    expect(controller.controllerIdentity).toEqual({ kind: "remote", origin: "https://api.omega.test/root" });
    controller.dispatchSlash!("/connectors");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(1));
    controller.dispatchSlash!(`/connectors show ${connectorId}`);
    await vi.waitFor(() => expect(seen.messages).toHaveLength(2));
    controller.dispatchSlash!(`/connectors tools ${connectorId}`);
    await vi.waitFor(() => expect(seen.messages).toHaveLength(3));
    controller.dispatchSlash!("/webhooks");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(4));

    const encoded = "github%20hosted%2Fv2%3Fref%23one";
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.omega.test/root/os/connectors",
      `https://api.omega.test/root/os/connectors/${encoded}`,
      `https://api.omega.test/root/os/connectors/${encoded}/tools`,
      "https://api.omega.test/root/os/channels"
    ]);
    expect(calls.every((call) => call.method === "GET" && call.authorization === "Bearer operator-secret" && call.accept === "application/json")).toBe(true);
    expect(calls.every((call) => call.body === undefined)).toBe(true);
    const output = seen.messages.map((message) => message.text).join("\n");
    expect(output).toContain("origin: https://api.omega.test/root");
    expect(output).toContain("GitHub Hosted");
    expect(output).toContain("github.search");
    expect(output).toContain("managed-runs");
    expect(output).toContain("1 pending, 2 delivered, 1 dead-letter");
    expect(output).not.toContain("operator-secret");
    expect(output).not.toContain("connector-list-secret");
    expect(output).not.toContain("detail-secret");
    expect(output).not.toContain("tool-secret");
    expect(output).not.toContain("channel-secret");
    controller.stop();
  });

  it("sends exact governed connector OAuth and API-key requests without exposing non-start URLs or secrets", async () => {
    const calls: FetchCall[] = [];
    const connectorId = "google/drive%?#";
    const agentId = "agent/one%?#";
    const responses = [
      {
        schemaVersion: "omega-os-connector-oauth/v1",
        connectorId,
        configured: true,
        bindings: [{
          bindingId: "oauth-binding",
          connectorId,
          agentId,
          refreshable: true,
          expiresAt: "2026-07-12T00:00:00.000Z",
          mount: { status: "mounted", boundTools: ["drive.read"], error: "OAUTH_MOUNT_SECRET" },
          refresh: { status: "succeeded", error: "OAUTH_REFRESH_SECRET" }
        }],
        authorizeUrl: "https://NON_START_AUTHORIZE_URL_SECRET.example/status"
      },
      {
        schemaVersion: "omega-os-connector-oauth/v1",
        connectorId,
        agentId,
        authorizeUrl: "https://provider.example/authorize?state=opaque-state"
      },
      {
        schemaVersion: "omega-os-connector-oauth/v1",
        connectorId,
        agentId,
        remounted: true,
        boundTools: ["drive.read"],
        authorizeUrl: "https://NON_START_AUTHORIZE_URL_SECRET.example/remount",
        accessToken: "OAUTH_RESPONSE_SECRET"
      },
      {
        schemaVersion: "omega-os-connector-oauth/v1",
        connectorId,
        agentId,
        disconnected: true,
        authorizeUrl: "https://NON_START_AUTHORIZE_URL_SECRET.example/disconnect",
        refreshToken: "OAUTH_DISCONNECT_SECRET"
      },
      {
        schemaVersion: "omega-os-connector-api-key/v1",
        connectorId,
        bindings: [{
          bindingId: "api-binding",
          connectorId,
          agentId,
          generation: 2,
          mount: { status: "mounted", boundTools: ["drive.read"], error: "API_KEY_MOUNT_SECRET" }
        }],
        apiKey: "API_KEY_STATUS_SECRET",
        authorizeUrl: "https://NON_START_AUTHORIZE_URL_SECRET.example/api-status"
      },
      {
        schemaVersion: "omega-os-connector-api-key/v1",
        connected: true,
        remounted: true,
        binding: {
          bindingId: "api-binding",
          connectorId,
          agentId,
          generation: 2,
          mount: { status: "mounted", boundTools: ["drive.read"], error: "API_KEY_REMOUNT_SECRET" }
        },
        authorizeUrl: "https://NON_START_AUTHORIZE_URL_SECRET.example/api-remount"
      },
      {
        schemaVersion: "omega-os-connector-api-key/v1",
        connectorId,
        agentId,
        disconnected: true,
        detached: true,
        credential: "API_KEY_DISCONNECT_SECRET",
        authorizeUrl: "https://NON_START_AUTHORIZE_URL_SECRET.example/api-disconnect"
      }
    ];
    let responseIndex = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      return jsonResponse(200, responses[responseIndex++]!);
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test/root",
      apiKey: "operator-secret",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    const commands = [
      `/connectors oauth status ${connectorId} --agent ${agentId}`,
      `/connectors oauth start ${connectorId} --agent ${agentId}`,
      `/connectors oauth remount ${connectorId} --agent ${agentId}`,
      `/connectors oauth disconnect ${connectorId} --agent ${agentId} --confirm`,
      `/connectors api-key status ${connectorId} --agent ${agentId}`,
      `/connectors api-key remount ${connectorId} --agent ${agentId}`,
      `/connectors api-key disconnect ${connectorId} --agent ${agentId} --confirm`
    ];
    for (const [index, command] of commands.entries()) {
      controller.dispatchSlash!(command);
      await vi.waitFor(() => expect(seen.messages).toHaveLength(index + 1));
    }

    const connectorSegment = "google%2Fdrive%25%3F%23";
    const agentSegment = "agent%2Fone%25%3F%23";
    expect(calls.map((call) => ({
      url: call.url,
      method: call.method,
      contentType: call.contentType,
      body: call.body
    }))).toEqual([
      { url: `https://api.omega.test/root/os/connectors/${connectorSegment}/oauth`, method: "GET", contentType: undefined, body: undefined },
      { url: `https://api.omega.test/root/os/connectors/${connectorSegment}/oauth/start`, method: "POST", contentType: "application/json", body: { agentId } },
      { url: `https://api.omega.test/root/os/connectors/${connectorSegment}/oauth/remount`, method: "POST", contentType: "application/json", body: { agentId } },
      { url: `https://api.omega.test/root/os/connectors/${connectorSegment}/oauth`, method: "DELETE", contentType: "application/json", body: { agentId } },
      { url: `https://api.omega.test/root/os/connectors/${connectorSegment}/api-key?agentId=${agentSegment}`, method: "GET", contentType: undefined, body: undefined },
      { url: `https://api.omega.test/root/os/connectors/${connectorSegment}/api-key/remount`, method: "POST", contentType: "application/json", body: { agentId } },
      { url: `https://api.omega.test/root/os/connectors/${connectorSegment}/api-key?agentId=${agentSegment}`, method: "DELETE", contentType: undefined, body: undefined }
    ]);
    expect(calls.every((call) => call.accept === "application/json" && call.authorization === "Bearer operator-secret")).toBe(true);
    const output = seen.messages.map((message) => message.text).join("\n");
    expect(output.match(/authorize URL:/g)).toHaveLength(1);
    expect(output).toContain("https://provider.example/authorize?state=opaque-state");
    for (const hidden of [
      "NON_START_AUTHORIZE_URL_SECRET",
      "OAUTH_MOUNT_SECRET",
      "OAUTH_REFRESH_SECRET",
      "OAUTH_RESPONSE_SECRET",
      "OAUTH_DISCONNECT_SECRET",
      "API_KEY_MOUNT_SECRET",
      "API_KEY_REMOUNT_SECRET",
      "API_KEY_STATUS_SECRET",
      "API_KEY_DISCONNECT_SECRET",
      "operator-secret"
    ]) {
      expect(output).not.toContain(hidden);
    }
    controller.stop();
  });

  it("refuses API-key connect and rotate credentials in the TUI without sending or reflecting them", () => {
    const fetchMock = vi.fn();
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    controller.dispatchSlash!("/connectors api-key connect stripe --agent billing --credential sk-live-connect-secret");
    controller.dispatchSlash!("/connectors api-key rotate stripe --agent billing --api-key sk-live-rotate-secret");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(seen.messages).toHaveLength(2);
    const output = seen.messages.map((message) => message.text).join("\n");
    expect(output).toContain("API-key credentials are not accepted in the TUI");
    expect(output).toContain("omega os connectors api-key connect/rotate");
    expect(output).toContain("--credential-env");
    expect(output).not.toContain("sk-live-connect-secret");
    expect(output).not.toContain("sk-live-rotate-secret");
    controller.stop();
  });

  it("sends exact webhook read and governed mutation requests while omitting payloads, metadata, and secrets", async () => {
    const calls: FetchCall[] = [];
    const channelId = "ops/channel%?#";
    const eventId = "event/id%?#";
    const subscriptionId = "sub/id%?#";
    const deliveryId = "delivery/id%?#";
    const event = {
      id: "event-row",
      seq: 7,
      at: "2026-07-11T01:00:00.000Z",
      eventId: "provider-event",
      agentId: "reviewer",
      taskId: "task-1",
      payload: { token: "FULL_PAYLOAD_SECRET" },
      metadata: { authorization: "FULL_METADATA_SECRET" },
      apiKey: "EVENT_API_KEY_SECRET"
    };
    const subscription = {
      id: "subscription-row",
      status: "active",
      agentId: "reviewer",
      eventTypes: ["repo.updated"],
      headerNames: ["x-tenant"],
      hasSigningSecret: true,
      retryPolicy: { maxAttempts: 4 },
      url: "https://TARGET_URL_SECRET.example/hook?token=URL_QUERY_SECRET",
      signingSecret: "SIGNING_SECRET",
      headers: { authorization: "HEADER_SECRET" }
    };
    const delivery = {
      id: "delivery-row",
      status: "pending",
      subscriptionId: "subscription-row",
      eventKey: "event-row",
      attempts: 1,
      targetUrl: "https://DELIVERY_TARGET_SECRET.example/hook",
      error: "DELIVERY_ERROR_SECRET",
      attemptHistory: [{ error: "ATTEMPT_HISTORY_SECRET" }]
    };
    const responses = [
      {
        schemaVersion: "os-channels/v1",
        total: 55,
        items: Array.from({ length: 55 }, (_, index) => ({
          ...event,
          id: `event-${index}`,
          payload: { token: `FULL_PAYLOAD_SECRET_${index}` },
          metadata: { token: `FULL_METADATA_SECRET_${index}` }
        }))
      },
      { schemaVersion: "os-channels/v1", event },
      { schemaVersion: "os-channels/v1", subscriptions: [subscription] },
      { schemaVersion: "os-channels/v1", subscription },
      { schemaVersion: "os-channels/v1", total: 1, counts: { pending: 1, delivered: 0, deadLetter: 0 }, deliveries: [delivery] },
      {
        schemaVersion: "os-channels/v1",
        total: 1,
        items: [{
          id: "schema-1",
          eventType: "repo.updated",
          version: 1,
          digest: "sha256:public-digest",
          schema: { properties: { token: { const: "SCHEMA_BODY_SECRET" } } },
          signingSecret: "SCHEMA_SIGNING_SECRET"
        }]
      },
      {
        schemaVersion: "os-channels/v1",
        total: 1,
        items: [{
          id: "replay-1",
          subscriptionId: "subscription-row",
          from: "2026-07-10T00:00:00.000Z",
          to: "2026-07-11T00:00:00.000Z",
          limit: 10,
          selected: 1,
          sourceEventIds: ["REPLAY_SOURCE_SECRET"],
          metadata: { token: "REPLAY_METADATA_SECRET" }
        }]
      },
      { schemaVersion: "os-channels/v1", event, delivery },
      { schemaVersion: "os-channels/v1", event, total: 1, counts: { pending: 1 }, deliveries: [delivery] },
      { schemaVersion: "os-channels/v1", delivery },
      { schemaVersion: "os-channels/v1", subscription: { ...subscription, status: "disabled" } }
    ];
    let responseIndex = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(fetchCall(url, init));
      return jsonResponse(200, responses[responseIndex++]!);
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      apiKey: "operator-secret",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    const commands = [
      `/webhooks events ${channelId}`,
      `/webhooks event ${channelId} ${eventId}`,
      `/webhooks subscriptions ${channelId}`,
      `/webhooks subscription ${channelId} ${subscriptionId}`,
      `/webhooks deliveries ${channelId} ${eventId}`,
      `/webhooks schemas ${channelId}`,
      `/webhooks replays ${channelId}`,
      `/webhooks test ${channelId} ${subscriptionId}`,
      `/webhooks emit ${channelId} ${eventId} --subscription ${subscriptionId} --confirm`,
      `/webhooks redrive ${channelId} ${eventId} ${deliveryId} --confirm`,
      `/webhooks disable ${channelId} ${subscriptionId} --confirm`
    ];
    for (const [index, command] of commands.entries()) {
      controller.dispatchSlash!(command);
      await vi.waitFor(() => expect(seen.messages).toHaveLength(index + 1));
    }

    const channelSegment = "ops%2Fchannel%25%3F%23";
    const eventSegment = "event%2Fid%25%3F%23";
    const subscriptionSegment = "sub%2Fid%25%3F%23";
    const deliverySegment = "delivery%2Fid%25%3F%23";
    expect(calls.map((call) => ({ url: call.url, method: call.method, body: call.body }))).toEqual([
      { url: `https://api.omega.test/os/channels/${channelSegment}/events`, method: "GET", body: undefined },
      { url: `https://api.omega.test/os/channels/${channelSegment}/events/${eventSegment}`, method: "GET", body: undefined },
      { url: `https://api.omega.test/os/channels/${channelSegment}/subscriptions`, method: "GET", body: undefined },
      { url: `https://api.omega.test/os/channels/${channelSegment}/subscriptions/${subscriptionSegment}`, method: "GET", body: undefined },
      { url: `https://api.omega.test/os/channels/${channelSegment}/events/${eventSegment}/deliveries`, method: "GET", body: undefined },
      { url: `https://api.omega.test/os/channels/${channelSegment}/schemas`, method: "GET", body: undefined },
      { url: `https://api.omega.test/os/channels/${channelSegment}/replays`, method: "GET", body: undefined },
      { url: `https://api.omega.test/os/channels/${channelSegment}/subscriptions/${subscriptionSegment}/test`, method: "POST", body: undefined },
      { url: `https://api.omega.test/os/channels/${channelSegment}/events/${eventSegment}/emit`, method: "POST", body: { subscriptionId } },
      { url: `https://api.omega.test/os/channels/${channelSegment}/events/${eventSegment}/deliveries/${deliverySegment}/redrive`, method: "POST", body: undefined },
      { url: `https://api.omega.test/os/channels/${channelSegment}/subscriptions/${subscriptionSegment}`, method: "DELETE", body: undefined }
    ]);
    expect(calls.every((call) => call.accept === "application/json" && call.authorization === "Bearer operator-secret")).toBe(true);
    expect(calls[8]?.contentType).toBe("application/json");
    const output = seen.messages.map((message) => message.text).join("\n");
    expect(seen.messages[0]?.text).toContain("events: 55 (showing first 50)");
    expect(seen.messages[0]?.text).toContain("event-49");
    expect(seen.messages[0]?.text).not.toContain("event-50");
    for (const hidden of [
      "FULL_PAYLOAD_SECRET",
      "FULL_METADATA_SECRET",
      "EVENT_API_KEY_SECRET",
      "TARGET_URL_SECRET",
      "URL_QUERY_SECRET",
      "SIGNING_SECRET",
      "HEADER_SECRET",
      "DELIVERY_TARGET_SECRET",
      "DELIVERY_ERROR_SECRET",
      "ATTEMPT_HISTORY_SECRET",
      "SCHEMA_BODY_SECRET",
      "SCHEMA_SIGNING_SECRET",
      "REPLAY_SOURCE_SECRET",
      "REPLAY_METADATA_SECRET",
      "operator-secret"
    ]) {
      expect(output).not.toContain(hidden);
    }
    controller.stop();
  });

  it("requires confirmation and bounded exact arguments before any managed mutation", () => {
    const fetchMock = vi.fn();
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    for (const command of [
      "/connectors oauth disconnect github --agent reviewer",
      "/connectors api-key disconnect stripe --agent billing",
      "/webhooks emit managed-runs evt-1",
      "/webhooks redrive managed-runs evt-1 delivery-1",
      "/webhooks disable managed-runs subscription-1"
    ]) {
      controller.dispatchSlash!(command);
    }
    controller.dispatchSlash!(`/webhooks events ${"x".repeat(257)}`);
    controller.dispatchSlash!("/connectors oauth status github --agent reviewer --unknown value");
    controller.dispatchSlash!("/webhooks event channel event extra");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(seen.messages.slice(0, 5).every((message) => message.text.includes("--confirm"))).toBe(true);
    expect(seen.messages).toHaveLength(8);
    expect(seen.messages.slice(5).every((message) => message.text.includes("usage:"))).toBe(true);
    controller.stop();
  });

  it("strips terminal controls and row-forging newlines from all remote inventory views", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const path = String(url);
      if (path.endsWith("/tools")) {
        return jsonResponse(200, {
          schemaVersion: "omega-os-connectors/v1",
          tools: [{
            name: `git.${ESC}]52;c;TOOL_CLIPBOARD_INJECTION${BEL}search`,
            risk: `l${ESC}[2Jow`,
            description: `Search repositories\nwithout forging a tool row${BEL}${BIDI_OVERRIDE}`
          }]
        });
      }
      if (path.endsWith("/os/channels")) {
        return jsonResponse(200, {
          schemaVersion: "os-channels/v1",
          channels: [{
            channelId: `managed${ESC}]0;CHANNEL_TITLE_INJECTION${BEL}-runs\ncontinued-channel`,
            scope: {
              kind: "tenant",
              accountId: `acct${C1_OSC}52;c;CHANNEL_C1_CLIPBOARD_INJECTION${BEL}-1`
            },
            events: 1,
            subscriptions: { total: 1, active: 1 },
            deliveries: { pending: 0, delivered: 1, deadLetter: 0 }
          }]
        });
      }
      return jsonResponse(200, {
        schemaVersion: "omega-os-connectors/v1",
        connectors: [{
          id: `git${ESC}]0;CONNECTOR_TITLE_INJECTION${BEL}hub\ncontinued-id`,
          name: `Git${ESC}[2JHub${BIDI_OVERRIDE}`,
          status: `con${C1_CSI}31mnected`,
          origin: `cat${BEL}alog`,
          bindings: [{ agent: `review${ESC}]52;c;AGENT_CLIPBOARD_INJECTION${BEL}er` }]
        }]
      });
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    controller.dispatchSlash!("/connectors");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(1));
    controller.dispatchSlash!("/connectors tools github");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(2));
    controller.dispatchSlash!("/webhooks");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(3));

    const [connectors, tools, channels] = seen.messages.map((message) => message.text);
    expect(connectors).toContain("github continued-id | GitHub | connected | catalog | agents: reviewer");
    expect(tools).toContain("git.search | risk: low | Search repositories without forging a tool row");
    expect(channels).toContain("managed-runs continued-channel | tenant: acct-1");
    const output = seen.messages.map((message) => message.text).join("\n");
    expect(output).not.toMatch(UNSAFE_TERMINAL_CHAR);
    for (const marker of [
      "CONNECTOR_TITLE_INJECTION",
      "AGENT_CLIPBOARD_INJECTION",
      "TOOL_CLIPBOARD_INJECTION",
      "CHANNEL_TITLE_INJECTION",
      "CHANNEL_C1_CLIPBOARD_INJECTION"
    ]) {
      expect(output).not.toContain(marker);
    }
    expect(connectors?.split("\n")).toHaveLength(4);
    expect(tools?.split("\n")).toHaveLength(5);
    expect(channels?.split("\n")).toHaveLength(4);
    controller.stop();
  });

  it.each([
    [401, "unauthorized (401)"],
    [403, "forbidden (403)"],
    [404, "not found (404)"],
    [409, "conflict (409)"],
    [503, "unavailable (503)"]
  ])("renders a secret-free managed inventory message for HTTP %i", async (status, expected) => {
    const fetchMock = vi.fn(async () => jsonResponse(status, {
      message: "server body must stay hidden",
      credential: "response-secret"
    }));
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      apiKey: "operator-secret",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    controller.dispatchSlash!("/connectors show missing/id");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(1));

    expect(seen.messages[0]?.text).toContain(expected);
    expect(seen.messages[0]?.text).toContain("origin: https://api.omega.test");
    expect(seen.messages[0]?.text).not.toContain("server body must stay hidden");
    expect(seen.messages[0]?.text).not.toContain("response-secret");
    expect(seen.messages[0]?.text).not.toContain("operator-secret");
    controller.stop();
  });

  it.each([
    ["malformed JSON", () => new Response("{not-json", { status: 200, headers: { "content-type": "application/json" } }), "malformed JSON"],
    ["invalid UTF-8", () => new Response(new Uint8Array([0xc3, 0x28]), { status: 200, headers: { "content-type": "application/json" } }), "invalid UTF-8"],
    ["unsupported schema", () => jsonResponse(200, { schemaVersion: "unexpected/v1", items: [] }), "unsupported schema"]
  ])("fails closed on managed %s without rendering response data", async (_label, response, expected) => {
    const fetchMock = vi.fn(async () => response());
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    controller.dispatchSlash!("/webhooks events managed-runs");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(1));

    expect(seen.messages[0]?.text).toContain("malformed response");
    expect(seen.messages[0]?.text).toContain(expected);
    expect(seen.messages[0]?.text).not.toContain("{not-json");
    controller.stop();
  });

  it("rejects an oversized managed inventory response before rendering it", async () => {
    const fetchMock = vi.fn(async () => new Response("x".repeat(1_048_577), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    controller.dispatchSlash!("/connectors");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(1));

    expect(seen.messages[0]?.text).toContain("malformed response");
    expect(seen.messages[0]?.text).toContain("exceeded the managed 1 MiB limit");
    controller.stop();
  });

  it("fences a stale inventory completion after a newer remote command", async () => {
    const first = deferred<Response>();
    let firstSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/os/connectors")) firstSignal = init?.signal;
      if (String(url).endsWith("/os/connectors")) return first.promise;
      return jsonResponse(200, {
        schemaVersion: "os-channels/v1",
        generatedAt: "2026-07-11T00:00:00.000Z",
        total: 1,
        channels: [{
          channelId: "newer-channel",
          scope: { kind: "deployment", deploymentId: "dep-1" },
          events: 0,
          subscriptions: { total: 0, active: 0, disabled: 0 },
          deliveries: { total: 0, pending: 0, delivered: 0, deadLetter: 0 }
        }]
      });
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    controller.dispatchSlash!("/connectors");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.dispatchSlash!("/webhooks");
    expect(firstSignal?.aborted).toBe(true);
    await vi.waitFor(() => expect(seen.messages[0]?.text).toContain("newer-channel"));
    first.resolve(jsonResponse(200, {
      schemaVersion: "omega-os-connectors/v1",
      connectors: [{ id: "stale-connector", name: "Stale", status: "available", origin: "catalog" }]
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seen.messages).toHaveLength(1);
    expect(seen.messages[0]?.text).not.toContain("stale-connector");
    controller.stop();
  });

  it("aborts and fences a pending managed request when the controller stops", async () => {
    const pending = deferred<Response>();
    let requestSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      requestSignal = init?.signal;
      return pending.promise;
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    controller.dispatchSlash!("/webhooks events managed-runs");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.stop();
    expect(requestSignal?.aborted).toBe(true);
    pending.resolve(jsonResponse(200, {
      schemaVersion: "os-channels/v1",
      total: 1,
      items: [{ id: "must-not-render" }]
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seen.messages).toHaveLength(0);
    controller.dispatchSlash!("/webhooks");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails closed for local-only and unimplemented remote slash commands without fetching", () => {
    const fetchMock = vi.fn();
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    for (const command of ["/connect", "/channels", "/mcp", "/not-implemented"]) {
      controller.dispatchSlash!(command);
    }

    expect(fetchMock).not.toHaveBeenCalled();
    expect(seen.messages).toHaveLength(4);
    expect(seen.messages.every((message) => message.text.includes("no local backend state was used"))).toBe(true);
    expect(seen.messages.slice(0, 3).every((message) => message.text.includes("/connectors and /webhooks"))).toBe(true);
    expect(seen.messages.map((message) => message.text).join("\n")).toContain("remote https://api.omega.test");
    controller.stop();
  });

  it("caps connector and tool output while retaining the remote totals", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => String(url).endsWith("/tools")
      ? jsonResponse(200, {
          schemaVersion: "omega-os-connectors/v1",
          tools: Array.from({ length: 105 }, (_, index) => ({ name: `tool-${index}` }))
        })
      : jsonResponse(200, {
          schemaVersion: "omega-os-connectors/v1",
          connectors: Array.from({ length: 55 }, (_, index) => ({
            id: `connector-${index}`,
            name: `Connector ${index}`,
            status: "available",
            origin: "catalog"
          }))
        }));
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch
    });
    controller.start(seen.handlers);

    controller.dispatchSlash!("/connectors");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(1));
    controller.dispatchSlash!("/connectors tools bounded");
    await vi.waitFor(() => expect(seen.messages).toHaveLength(2));

    expect(seen.messages[0]?.text).toContain("connectors: 55 (showing first 50)");
    expect(seen.messages[0]?.text).toContain("connector-49");
    expect(seen.messages[0]?.text).not.toContain("connector-50");
    expect(seen.messages[1]?.text).toContain("tools: 105 (showing first 100)");
    expect(seen.messages[1]?.text).toContain("tool-99");
    expect(seen.messages[1]?.text).not.toContain("tool-100");
    controller.stop();
  });
});

interface FetchCall {
  readonly url: string;
  readonly method: string;
  readonly authorization?: string;
  readonly accept?: string;
  readonly contentType?: string;
  readonly lastEventId?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
}

function collectHandlers(callbacks: { readonly onSettled?: () => void; readonly onApprovalResolved?: (id: string) => void } = {}) {
  const messages: TuiMessage[] = [];
  const deltas: string[] = [];
  const tools: TuiTool[] = [];
  const approvals: TuiApprovalRequest[] = [];
  const status: Partial<TuiStatus>[] = [];
  let streamEnds = 0;
  const resolvedApprovalIds: string[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onStreamDelta: (text) => deltas.push(text),
    onStreamEnd: () => { streamEnds += 1; },
    onTool: (tool) => tools.push(tool),
    onThinking: () => {},
    onStatus: (patch) => {
      status.push(patch);
      if (patch.settledTurn === true) {
        callbacks.onSettled?.();
      }
    },
    onApproval: (request) => approvals.push(request),
    onApprovalResolved: (id) => {
      resolvedApprovalIds.push(id);
      callbacks.onApprovalResolved?.(id);
    },
    onModelOptions: () => {},
    onExit: () => {}
  };
  return {
    handlers,
    messages,
    deltas,
    tools,
    approvals,
    status,
    get streamEnds() { return streamEnds; },
    resolvedApprovalIds
  };
}

function fetchCall(url: string | URL, init?: RequestInit): FetchCall {
  const headers = init?.headers as Record<string, string> | undefined;
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
  return {
    url: String(url),
    method: init?.method ?? "GET",
    ...(headers?.authorization !== undefined ? { authorization: headers.authorization } : {}),
    ...(headers?.accept !== undefined ? { accept: headers.accept } : {}),
    ...(headers?.["content-type"] !== undefined ? { contentType: headers["content-type"] } : {}),
    ...(headers?.["last-event-id"] !== undefined ? { lastEventId: headers["last-event-id"] } : {}),
    ...(headers?.["idempotency-key"] !== undefined ? { idempotencyKey: headers["idempotency-key"] } : {}),
    ...(body !== undefined ? { body } : {})
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sseResponse(events: readonly WorkspaceTuiEvent[]): Response {
  return new Response(events.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

function openSseResponse(signal: AbortSignal | null | undefined): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal?.aborted) {
        controller.close();
        return;
      }
      signal?.addEventListener("abort", () => controller.close(), { once: true });
    }
  }), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

type WorkspaceTuiEventBody = WorkspaceTuiEvent extends infer E
  ? E extends WorkspaceTuiEvent
    ? Omit<E, keyof WorkspaceTuiEventBase> & Pick<WorkspaceTuiEventBase, "seq">
    : never
  : never;

function event(body: WorkspaceTuiEventBody): WorkspaceTuiEvent {
  return { ...BASE, ...body } as WorkspaceTuiEvent;
}

function eventFor(conversationId: string, body: WorkspaceTuiEventBody): WorkspaceTuiEvent {
  return { ...BASE, conversationId, ...body } as WorkspaceTuiEvent;
}

function liveSeq(n: number): number {
  return WORKSPACE_TUI_LIVE_DELTA_SEQ_BASE + n;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function deferredCount(target: number) {
  let count = 0;
  const waiters: Array<{ readonly target: number; readonly resolve: () => void }> = [];
  return {
    tick() {
      count += 1;
      for (const waiter of [...waiters]) {
        if (count >= waiter.target) {
          waiter.resolve();
        }
      }
    },
    waitFor(nextTarget: number): Promise<void> {
      if (count >= nextTarget) {
        return Promise.resolve();
      }
      return new Promise((resolve) => waiters.push({ target: Math.min(nextTarget, target), resolve }));
    }
  };
}

// Tiered approval default: only this process's own gate may open a card on "once". A remote workspace's
// card cannot vouch for where its action lands or that /undo here reverts it, so the relay strips the
// two fields that would let it (approval-default-tier.ts), whatever the daemon sends.
describe("workspace approval relay", () => {
  it("strips fromLocalGate and workspaceContained, so a relayed edit card opens on deny", () => {
    const seen: TuiApprovalRequest[] = [];
    const claimed: TuiApprovalRequest = {
      id: "ap-remote",
      command: "edit src/deploy.ts",
      risk: "low",
      factor: "file_edit",
      kind: "file_edit",
      allowedDecisions: ["deny", "once"],
      workspaceContained: true,
      fromLocalGate: true
    };
    expect(approvalEnterDefault(claimed)).toBe("once");
    emitWorkspaceTuiEventToHandlers(
      { type: "approval", request: claimed },
      { onApproval: (request: TuiApprovalRequest) => { seen.push(request); } } as unknown as TuiEventHandlers
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty("fromLocalGate");
    expect(seen[0]).not.toHaveProperty("workspaceContained");
    expect(seen[0]!.command).toBe("edit src/deploy.ts");
    expect(approvalEnterDefault(seen[0]!)).toBe("deny");
  });
});

// Lead ruling 266: the HUD prints the name typed beside the model id (`fable-5-1 (from fable)`), so a relayed status
// cleans both strings of `requestedModel` as it cleans `model`.
describe("workspace status relay", () => {
  it("cleans requestedModel's name and id before the HUD prints them", () => {
    const seen: Partial<TuiStatus>[] = [];
    emitWorkspaceTuiEventToHandlers(
      {
        type: "status",
        status: { model: `claude-fable-5-1${ESC}[2J`, requestedModel: { name: `fable${ESC}]0;title${BEL}${BIDI_OVERRIDE}`, model: `claude-fable-5-1${C1_CSI}31m` } }
      },
      { onStatus: (status: Partial<TuiStatus>) => { seen.push(status); } } as unknown as TuiEventHandlers
    );
    expect(seen).toHaveLength(1);
    const relayed = seen[0]!;
    expect(relayed.requestedModel).toBeDefined();
    for (const text of [relayed.model!, relayed.requestedModel!.name, relayed.requestedModel!.model]) {
      expect(text).not.toMatch(UNSAFE_TERMINAL_CHAR);
    }
    expect(relayed.requestedModel!.name).toContain("fable");
  });
});

describe("remote workspace ready probe (A11)", () => {
  it("reports ready only after the session list answers", async () => {
    const listed = deferred<Response>();
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url) === "https://api.omega.test/workspace/conversations") return listed.promise;
      throw new Error(`Unexpected fetch: ${String(url)}`);
    });
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      probeOnStart: true
    });

    controller.start(seen.handlers);
    expect(seen.status.at(-1)).toMatchObject({ statusLabel: "connecting to remote workspace" });
    expect(seen.status.some((status) => status.statusLabel === "remote workspace ready")).toBe(false);

    listed.resolve(jsonResponse(200, { conversations: [] }));
    await vi.waitFor(() => expect(seen.status.at(-1)).toMatchObject({ statusLabel: "remote workspace ready" }));
    controller.stop();
  });

  it("reports an error, not ready, when the session list fails", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(503, { error: "down" }));
    const seen = collectHandlers();
    const controller = createWorkspaceTuiController({
      baseUrl: "https://api.omega.test",
      fetch: fetchMock as unknown as typeof fetch,
      probeOnStart: true
    });

    controller.start(seen.handlers);
    await vi.waitFor(() => expect(seen.status.at(-1)).toMatchObject({ busy: false, statusLabel: "error" }));
    controller.stop();

    expect(seen.status.some((status) => status.statusLabel === "remote workspace ready")).toBe(false);
    expect(seen.messages.at(-1)?.text).toContain("session list failed");
  });

  it("classifies auth, missing, incompatible, unreachable and TLS failures with next steps", async () => {
    const tlsError = Object.assign(new TypeError("fetch failed"), { cause: { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" } });
    const unreachableError = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    const cases: readonly {
      readonly response?: Response;
      readonly error?: unknown;
      readonly expected: string;
    }[] = [
      { response: jsonResponse(401, {}), expected: "rejected its API key" },
      { response: jsonResponse(404, {}), expected: "missing or outdated" },
      { response: jsonResponse(200, { schemaVersion: "omega-workspace/v0", conversations: [] }), expected: "incompatible workspace API" },
      { error: unreachableError, expected: "cannot reach" },
      { error: tlsError, expected: "TLS verification failed" }
    ];

    for (const testCase of cases) {
      const fetchMock = vi.fn(async () => {
        if (testCase.error !== undefined) throw testCase.error;
        return testCase.response!;
      });
      const seen = collectHandlers();
      const controller = createWorkspaceTuiController({
        baseUrl: "https://api.omega.test",
        fetch: fetchMock as unknown as typeof fetch,
        probeOnStart: true
      });

      controller.start(seen.handlers);
      await vi.waitFor(() => expect(seen.status.at(-1)).toMatchObject({ busy: false, statusLabel: "error" }));
      expect(seen.messages.at(-1)?.text).toContain(testCase.expected);
      controller.stop();
    }
  });

  it("is enabled for CLI-resolved remote workspace sessions", () => {
    const selection = resolveWorkspaceTuiControllerSelection(["--tui", "--workspace-server", "http://127.0.0.1:8787/"], {});
    expect(selection?.options.probeOnStart).toBe(true);
  });
});
