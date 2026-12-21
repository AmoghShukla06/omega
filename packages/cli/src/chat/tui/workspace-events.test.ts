import { describe, expect, it } from "vitest";
import { applyTuiEvent, initialTuiState, type TuiAppState, type TuiEvent } from "./state.js";
import type { TuiStatus } from "./types.js";
import {
  WORKSPACE_TUI_LIVE_DELTA_SEQ_BASE,
  createWorkspaceTuiEventAdapter,
  type WorkspaceTuiEvent,
  type WorkspaceTuiEventBase
} from "./workspace-events.js";

const STATUS: TuiStatus = {
  model: "remote",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const BASE: WorkspaceTuiEventBase = {
  schemaVersion: "omega-workspace/v1",
  seq: 1,
  conversationId: "conv-1",
  at: "2026-07-09T00:00:00.000Z"
};

type WorkspaceTuiEventBody = WorkspaceTuiEvent extends infer E
  ? E extends WorkspaceTuiEvent
    ? Omit<E, keyof WorkspaceTuiEventBase> & Pick<WorkspaceTuiEventBase, "seq">
    : never
  : never;

function base(): TuiAppState {
  return initialTuiState(STATUS);
}

function replay(events: readonly TuiEvent[], state = base()): TuiAppState {
  return events.reduce((next, event) => applyTuiEvent(next, event), state);
}

function event(body: WorkspaceTuiEventBody): WorkspaceTuiEvent {
  return { ...BASE, ...body } as WorkspaceTuiEvent;
}

function liveSeq(n: number): number {
  return WORKSPACE_TUI_LIVE_DELTA_SEQ_BASE + n;
}

describe("workspace TUI event adapter", () => {
  it("maps live message deltas, durable message_complete, and done into the existing stream reducer path", () => {
    const adapter = createWorkspaceTuiEventAdapter();
    let state = base();

    state = replay(adapter.apply(event({ seq: 1, type: "status", status: "active" })), state);
    state = replay(adapter.apply(event({ seq: liveSeq(1), type: "message_delta", messageId: "m-live", role: "agent", delta: "hel" })), state);
    state = replay(adapter.apply(event({ seq: liveSeq(2), type: "message_delta", messageId: "m-live", role: "agent", delta: "lo" })), state);

    expect(state.streaming).toBe("hello");
    expect(state.status).toMatchObject({ busy: true, statusLabel: "running" });

    state = replay(adapter.apply(event({
      seq: 2,
      type: "message_complete",
      message: { id: "m-final", role: "agent", text: "hello" }
    })), state);

    expect(state.streaming).toBe("");
    expect(state.messages.at(-1)).toMatchObject({ id: "m-final", role: "assistant", text: "hello" });

    state = replay(adapter.apply(event({ seq: 3, type: "status", status: "done" })), state);
    state = replay(adapter.apply(event({ seq: 4, type: "done" })), state);

    expect(state.turnsSettled).toBe(1);
    expect(state.status).toMatchObject({ busy: false, statusLabel: "ready" });
  });

  it("maps workspace activity and live output into TUI tool rows, then persists the terminal card on done", () => {
    const adapter = createWorkspaceTuiEventAdapter();
    let state = base();

    state = replay(adapter.apply(event({
      seq: 1,
      type: "activity",
      step: { id: "task-1:step-0", kind: "sandbox", title: "npm test", status: "start" }
    })), state);
    expect(state.tools.at(-1)).toMatchObject({ id: "task-1:step-0", name: "terminal_exec", state: "running", detail: "npm test" });

    state = replay(adapter.apply(event({
      seq: liveSeq(1),
      type: "activity_output",
      stepId: "task-1:step-0",
      stream: "stdout",
      chunk: "one\n"
    })), state);
    state = replay(adapter.apply(event({
      seq: liveSeq(2),
      type: "activity_output",
      stepId: "task-1:step-0",
      stream: "stdout",
      chunk: "two\n"
    })), state);
    expect(state.tools.at(-1)?.output).toBe("one\ntwo");

    state = replay(adapter.apply(event({
      seq: 2,
      type: "activity",
      step: {
        id: "task-1:step-0",
        kind: "sandbox",
        title: "npm test",
        status: "ok",
        detail: { exitCode: 0, durationMs: 1200, outputTail: { stdout: "one\ntwo\n" } }
      }
    })), state);
    expect(state.tools).toHaveLength(0);
    expect(state.toolRun.at(-1)).toMatchObject({ name: "terminal_exec", state: "ok", output: "one\ntwo", summary: "exit 0", elapsedMs: 1200 });

    state = replay(adapter.apply(event({ seq: 3, type: "status", status: "done" })), state);
    state = replay(adapter.apply(event({ seq: 4, type: "done" })), state);

    expect(state.toolRun).toHaveLength(0);
    expect(state.messages.at(-1)).toMatchObject({
      role: "tool",
      tool: { name: "terminal_exec", state: "ok", output: "one\ntwo", summary: "exit 0" }
    });
  });

  it("dedupes durable seq replay while keeping the resume cursor snapshotable", () => {
    const adapter = createWorkspaceTuiEventAdapter();

    expect(adapter.apply(event({ seq: 7, type: "status", status: "active" }))).toHaveLength(1);
    expect(adapter.apply(event({ seq: 7, type: "status", status: "active" }))).toEqual([]);
    expect(adapter.snapshot().lastDurableSeq).toBe(7);

    const resumed = createWorkspaceTuiEventAdapter(adapter.snapshot());
    expect(resumed.apply(event({ seq: 7, type: "done" }))).toEqual([]);
    expect(resumed.apply(event({ seq: 8, type: "done" })).map((item) => item.type)).toEqual(["streamEnd", "status"]);
  });

  it("treats reconnect live narration snapshots as replacement prefixes instead of duplicate deltas", () => {
    const adapter = createWorkspaceTuiEventAdapter();

    expect(adapter.apply(event({ seq: liveSeq(1), type: "message_delta", messageId: "m-live", role: "agent", delta: "hel" }))).toEqual([
      { type: "streamDelta", text: "hel" }
    ]);
    expect(adapter.apply(event({ seq: liveSeq(2), type: "message_delta", messageId: "m-live", role: "agent", delta: "lo" }))).toEqual([
      { type: "streamDelta", text: "lo" }
    ]);

    adapter.resetLiveDeltas();

    expect(adapter.apply(event({ seq: liveSeq(1), type: "message_delta", messageId: "m-live", role: "agent", delta: "hello" }))).toEqual([]);
    expect(adapter.apply(event({ seq: liveSeq(2), type: "message_delta", messageId: "m-live", role: "agent", delta: "!" }))).toEqual([
      { type: "streamDelta", text: "!" }
    ]);
  });

  it("treats reconnect live output snapshots as replacement tails instead of duplicate terminal output", () => {
    const adapter = createWorkspaceTuiEventAdapter();
    let state = replay(adapter.apply(event({
      seq: 1,
      type: "activity",
      step: { id: "task-1:step-0", kind: "sandbox", title: "node script.js", status: "start" }
    })));

    state = replay(adapter.apply(event({ seq: liveSeq(1), type: "activity_output", stepId: "task-1:step-0", stream: "stdout", chunk: "one\n" })), state);
    state = replay(adapter.apply(event({ seq: liveSeq(2), type: "activity_output", stepId: "task-1:step-0", stream: "stdout", chunk: "two\n" })), state);
    expect(state.tools.at(-1)?.output).toBe("one\ntwo");

    adapter.resetLiveDeltas();
    state = replay(adapter.apply(event({ seq: liveSeq(1), type: "activity_output", stepId: "task-1:step-0", stream: "stdout", chunk: "one\ntwo\n" })), state);
    expect(state.tools.at(-1)?.output).toBe("one\ntwo");

    state = replay(adapter.apply(event({ seq: liveSeq(2), type: "activity_output", stepId: "task-1:step-0", stream: "stdout", chunk: "three\n" })), state);
    expect(state.tools.at(-1)?.output).toBe("one\ntwo\nthree");
  });

  it("maps workspace approval context and remote-only choices into the approval queue", () => {
    const adapter = createWorkspaceTuiEventAdapter();
    let state = replay(adapter.apply(event({
      seq: 1,
      type: "approval_request",
      approval: {
        id: "ap-1",
        title: "Approve command",
        detail: "Deletes generated output before rebuilding.",
        risk: "high",
        requestedAt: "2026-07-09T00:00:01.000Z",
        proposedAction: { kind: "command", summary: "rm -rf tmp" }
      }
    })));

    expect(state.approvals).toEqual([{
      id: "ap-1",
      command: "rm -rf tmp",
      risk: "high",
      detail: "Deletes generated output before rebuilding.",
      kind: "command",
      requestedAt: "2026-07-09T00:00:01.000Z",
      allowedDecisions: ["once", "deny"],
      allowPermanent: false
    }]);

    state = replay(adapter.apply(event({ seq: 2, type: "approval_resolved", approvalId: "ap-1", decision: "approve" })), state);
    expect(state.approvals).toEqual([]);
  });

  it("stamps the trusted remote host onto approvals and settled tool cards", () => {
    const adapter = createWorkspaceTuiEventAdapter(undefined, "https://workspace.example");
    let state = replay(adapter.apply(event({
      seq: 1,
      type: "approval_request",
      approval: { id: "ap-remote", title: "Approve command", risk: "high" }
    })));
    expect(state.approvals[0]).toMatchObject({ executionTarget: "https://workspace.example" });

    state = replay(adapter.apply(event({
      seq: 2,
      type: "activity",
      step: { id: "step-remote", kind: "sandbox", title: "pwd", status: "start" }
    })), state);
    state = replay(adapter.apply(event({
      seq: 3,
      type: "activity",
      step: { id: "step-remote", kind: "sandbox", title: "pwd", status: "ok", detail: { exitCode: 0 } }
    })), state);

    expect(state.toolRun.at(-1)).toMatchObject({ executionTarget: "https://workspace.example" });
  });

  it("maps a remote question request and resolution into the question queue", () => {
    const adapter = createWorkspaceTuiEventAdapter();
    let state = base();
    state = replay(adapter.apply(event({
      seq: 1,
      type: "question_request",
      question: {
        id: "question-1",
        question: "Which database should we use?",
        options: [{ label: "SQLite", value: "sqlite" }, { label: "Postgres", value: "postgres" }],
        multiSelect: false,
        allowFreeText: true,
      },
    })), state);
    expect(state.questions).toEqual([{
      id: "question-1",
      question: "Which database should we use?",
      options: [{ label: "SQLite", value: "sqlite" }, { label: "Postgres", value: "postgres" }],
      multiSelect: false,
      allowFreeText: true,
    }]);
    state = replay(adapter.apply(event({ seq: 2, type: "question_resolved", questionId: "question-1" })), state);
    expect(state.questions).toEqual([]);
  });

  it("resolves one queued approval externally without dismissing another", () => {
    const adapter = createWorkspaceTuiEventAdapter();
    let state = base();
    state = replay(adapter.apply(event({
      seq: 1,
      type: "approval_request",
      approval: { id: "ap-1", title: "First", risk: "medium", requestedAt: BASE.at }
    })), state);
    state = replay(adapter.apply(event({
      seq: 2,
      type: "approval_request",
      approval: { id: "ap-2", title: "Second", risk: "high", requestedAt: BASE.at }
    })), state);

    state = replay(adapter.apply(event({ seq: 3, type: "approval_resolved", approvalId: "ap-2", decision: "deny" })), state);

    expect(state.approvals.map((request) => request.id)).toEqual(["ap-1"]);
  });
});
