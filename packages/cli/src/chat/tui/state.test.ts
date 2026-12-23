import { describe, expect, it } from "vitest";
import { applyTuiEvent, initialTuiState, type TuiAppState } from "./state.js";
import type { TuiStatus } from "./types.js";

const STATUS: TuiStatus = {
  model: "echo",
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

function base(): TuiAppState {
  return initialTuiState(STATUS);
}

describe("tui state reducer", () => {
  it("keeps a long synthetic session deterministic across 10,000 turns", () => {
    let s = base();
    const turns = 10_000;
    for (let i = 0; i < turns; i += 1) {
      s = applyTuiEvent(s, { type: "localEcho", text: `question ${i}` });
      s = applyTuiEvent(s, { type: "streamDelta", text: `answer ${i}` });
      s = applyTuiEvent(s, { type: "streamEnd" });
    }

    expect(s.messages).toHaveLength(turns * 2);
    expect(s.messages[0]).toMatchObject({ role: "user", text: "question 0" });
    expect(s.messages.at(-1)).toMatchObject({ role: "assistant", text: `answer ${turns - 1}` });
    expect(s.streaming).toBe("");
    expect(s.tools).toEqual([]);
    expect(s.toolRun).toEqual([]);
  });

  it("echoes a user message", () => {
    const s = applyTuiEvent(base(), { type: "localEcho", text: "hello" });
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]).toMatchObject({ role: "user", text: "hello" });
  });

  it("accumulates stream deltas then finalizes on streamEnd", () => {
    let s = base();
    s = applyTuiEvent(s, { type: "streamDelta", text: "ag" });
    s = applyTuiEvent(s, { type: "streamDelta", text: "emo" });
    expect(s.streaming).toBe("agemo");
    s = applyTuiEvent(s, { type: "streamEnd" });
    expect(s.streaming).toBe("");
    expect(s.messages.at(-1)).toMatchObject({ role: "assistant", text: "agemo" });
  });

  it("running tool tracks live; reaching ok buffers and flushes at the next boundary", () => {
    let s = base();
    s = applyTuiEvent(s, { type: "tool", tool: { id: "t1", name: "browser_open", state: "running" } });
    expect(s.tools).toHaveLength(1);
    expect(s.tools[0]!.state).toBe("running");
    s = applyTuiEvent(s, { type: "tool", tool: { id: "t1", name: "browser_open", state: "ok" } });
    expect(s.tools).toHaveLength(0);
    expect(s.toolRun).toHaveLength(1);
    expect(s.messages).toHaveLength(0);
    s = applyTuiEvent(s, { type: "streamEnd" });
    expect(s.toolRun).toHaveLength(0);
    expect(s.messages.at(-1)).toMatchObject({ role: "tool", tool: { name: "browser_open", state: "ok" } });
  });

  it("merges status partials", () => {
    const s = applyTuiEvent(base(), { type: "status", status: { busy: true, statusLabel: "thinking", inputTokens: 42 } });
    expect(s.status).toMatchObject({ busy: true, statusLabel: "thinking", inputTokens: 42, model: "echo" });
  });

  it("a settledTurn status frame bumps turnsSettled (the drain trigger); bare busy edges do not", () => {
    let s = base();
    expect(s.turnsSettled).toBe(0);
    // interrupt-style frame: busy flips false WITHOUT settledTurn → no completion counted (Esc holds the queue)
    s = applyTuiEvent(s, { type: "status", status: { busy: false, statusLabel: "interrupted" } });
    expect(s.turnsSettled).toBe(0);
    // a genuine completion frame counts once and the flag never parks in status
    s = applyTuiEvent(s, { type: "status", status: { busy: false, statusLabel: "ready", settledTurn: true } });
    expect(s.turnsSettled).toBe(1);
    expect(s.status.settledTurn).toBeUndefined();
    // later partial frames (HUD refreshes) do not re-count the same completion
    s = applyTuiEvent(s, { type: "status", status: { statusLabel: "ready" } });
    expect(s.turnsSettled).toBe(1);
  });

  it("the startup ready frame (sessionReady) is a drain point too, and never parks in status", () => {
    let s = base();
    s = applyTuiEvent(s, { type: "status", status: { busy: true, statusLabel: "starting" } });
    s = applyTuiEvent(s, { type: "status", status: { busy: false, statusLabel: "ready", sessionReady: true } });
    expect(s.turnsSettled).toBe(1);
    expect(s.status.sessionReady).toBeUndefined();
  });

  it("queues approvals by id and removes only the matching resolution", () => {
    let s = applyTuiEvent(base(), { type: "approval", request: { id: "x", command: "rm -rf /", risk: "high" } });
    s = applyTuiEvent(s, { type: "approval", request: { id: "y", command: "pnpm publish", risk: "high" } });
    expect(s.approvals.map((request) => request.id)).toEqual(["x", "y"]);
    expect(applyTuiEvent(s, { type: "approvalResolved", id: "unknown" })).toBe(s);
    s = applyTuiEvent(s, { type: "approvalResolved", id: "y" });
    expect(s.approvals).toEqual([{ id: "x", command: "rm -rf /", risk: "high" }]);
    s = applyTuiEvent(s, { type: "approvalResolved", id: "x" });
    expect(s.approvals).toEqual([]);
  });

  it("streamEnd with no streaming text clears tools/thinking without adding a message", () => {
    let s = applyTuiEvent(base(), { type: "tool", tool: { id: "t1", name: "x", state: "running" } });
    s = applyTuiEvent(s, { type: "thinking", thinking: { text: "hmm", streaming: true } });
    s = applyTuiEvent(s, { type: "streamEnd" });
    expect(s.tools).toHaveLength(0);
    expect(s.thinking).toBeUndefined();
    expect(s.messages).toHaveLength(0);
  });

  it("sets the live society tree, then clears it when the turn settles (streamEnd)", () => {
    let s = applyTuiEvent(base(), {
      type: "societyTree",
      tree: { rootId: "root", nodes: new Map([["root", { id: "root", title: "t", status: "running", agents: [], childIds: [] }]]), totalAgents: 1, totalTools: 0 }
    });
    expect(s.societyTree?.rootId).toBe("root");
    // a society turn settles its single answer via the stream path → streamEnd clears the (turn-scoped) tree
    s = applyTuiEvent(s, { type: "streamDelta", text: "merged answer" });
    s = applyTuiEvent(s, { type: "streamEnd" });
    expect(s.societyTree).toBeUndefined();
    expect(s.messages.at(-1)).toMatchObject({ role: "assistant", text: "merged answer" });
  });

  it("clear/loadTranscript also drop any in-flight society tree", () => {
    const withTree = applyTuiEvent(base(), {
      type: "societyTree",
      tree: { rootId: "root", nodes: new Map(), totalAgents: 0, totalTools: 0 }
    });
    expect(applyTuiEvent(withTree, { type: "clear" }).societyTree).toBeUndefined();
    expect(applyTuiEvent(withTree, { type: "loadTranscript", messages: [] }).societyTree).toBeUndefined();
  });

  it("loadTranscript replaces the whole transcript + clears the in-flight stream (SE1b)", () => {
    let s = applyTuiEvent(base(), { type: "message", message: { id: "old", role: "user", text: "old turn" } });
    s = applyTuiEvent(s, { type: "streamDelta", text: "partial" });
    s = applyTuiEvent(s, {
      type: "loadTranscript",
      messages: [
        { id: "r0", role: "user", text: "resumed q" },
        { id: "r1", role: "assistant", text: "resumed a" }
      ]
    });
    expect(s.messages.map((m) => m.id)).toEqual(["r0", "r1"]); // old transcript replaced
    expect(s.streaming).toBe(""); // in-flight stream cleared
  });

  it("replaces a row in place when the message is marked as an update of it", () => {
    let s = applyTuiEvent(base(), { type: "message", message: { id: "a1", updatesRow: true, role: "assistant", text: "first answer" } });
    s = applyTuiEvent(s, { type: "message", message: { id: "u1", role: "user", text: "question" } });
    s = applyTuiEvent(s, { type: "message", message: { id: "a1", updatesRow: true, role: "assistant", text: "first answer" } });
    expect(s.rowRewrites).toBe(0);
    s = applyTuiEvent(s, { type: "message", message: { id: "a1", updatesRow: true, role: "assistant", text: "retried answer" } });

    expect(s.messages.map((message) => message.id)).toEqual(["a1", "u1"]);
    expect(s.messages.map((message) => message.text)).toEqual(["retried answer", "question"]);
    expect(s.rowRewrites).toBe(1);
  });

  it("adds a row for every message that is not marked, even when its id is taken", () => {
    const notice = { id: "sys-0", role: "system", text: "Not sent" } as const;
    let s = base();
    for (let n = 0; n < 4; n += 1) s = applyTuiEvent(s, { type: "message", message: notice });
    // A restored transcript can already hold the id the next notice would get.
    s = applyTuiEvent(s, { type: "loadTranscript", messages: [notice, { ...notice, id: "sys-0:2" }] });
    s = applyTuiEvent(s, { type: "message", message: notice });
    s = applyTuiEvent(s, { type: "tool", tool: { id: "t1", name: "edit_file", state: "failed" } });
    s = applyTuiEvent(s, { type: "tool", tool: { id: "t1", name: "edit_file", state: "failed" } });

    expect(s.messages).toHaveLength(5);
    expect(new Set(s.messages.map((message) => message.id)).size).toBe(5);
    expect(s.rowRewrites).toBe(0);
  });

  it("dedupes repeated ids in a restored transcript and keeps durable order", () => {
    const s = applyTuiEvent(base(), {
      type: "loadTranscript",
      messages: [
        { id: "u1", role: "user", text: "question" },
        { id: "a1", role: "assistant", text: "stale answer" },
        { id: "u1", role: "user", text: "edited question" },
        { id: "a2", role: "assistant", text: "next answer" }
      ]
    });

    expect(s.messages.map((message) => message.id)).toEqual(["u1", "a1", "a2"]);
    expect(s.messages.map((message) => message.text)).toEqual(["edited question", "stale answer", "next answer"]);
  });
});

describe("controller notices never erase the in-flight answer", () => {
  // Measured: a post-answer audit receipt, a provider-recovery line ("…the partial reply already
  // shown"), a steer receipt or a guard receipt landing mid-stream set `streaming: ""`, so the visible
  // answer vanished and reappeared later as the a-seg / a-final message.
  it("a system notice lands in the transcript while the streamed text stays live", () => {
    let s = applyTuiEvent(base(), { type: "streamDelta", text: "Draft answer." });
    s = applyTuiEvent(s, { type: "message", message: { id: "audit", role: "system", text: "checking the answer" } });
    expect(s.streaming).toBe("Draft answer.");
    expect(s.messages.at(-1)).toMatchObject({ role: "system", text: "checking the answer" });
  });

  it("the controller's continuation sequence settles ONE answer, with no duplicate", () => {
    // live-controller dispatchAutomaticContinuation: receipt, then "\n\n", then the revision streams,
    // then `a-final` replaces the whole live buffer with the accepted text.
    let s = applyTuiEvent(base(), { type: "streamDelta", text: "Draft answer." });
    s = applyTuiEvent(s, { type: "message", message: { id: "audit", role: "system", text: "checking" } });
    s = applyTuiEvent(s, { type: "streamDelta", text: "\n\n" });
    s = applyTuiEvent(s, { type: "streamDelta", text: "Revised answer." });
    expect(s.streaming).toBe("Draft answer.\n\nRevised answer.");
    s = applyTuiEvent(s, { type: "message", message: { id: "a-final", role: "assistant", text: "Revised answer." } });
    s = applyTuiEvent(s, { type: "streamEnd" });
    expect(s.messages.filter((message) => message.role === "assistant").map((message) => message.text))
      .toEqual(["Revised answer."]);
  });

  it("an assistant message still replaces the live buffer (a-seg / a-final contract)", () => {
    let s = applyTuiEvent(base(), { type: "streamDelta", text: "narration" });
    s = applyTuiEvent(s, { type: "message", message: { id: "a-seg", role: "assistant", text: "narration" } });
    expect(s.streaming).toBe("");
    s = applyTuiEvent(s, { type: "streamEnd" });
    expect(s.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
  });

  it("a control message may discard unresolved narration explicitly (handoff)", () => {
    let s = applyTuiEvent(base(), { type: "streamDelta", text: "unresolved narration" });
    s = applyTuiEvent(s, { type: "message", message: { id: "handoff", role: "system", text: "Handed off.", liveStream: "discard" } });
    s = applyTuiEvent(s, { type: "streamEnd" });
    expect(s.messages.map((message) => message.text)).toEqual(["Handed off."]);
  });

  it("a terminal error folds the partial reply above itself, in reading order", () => {
    let s = applyTuiEvent(base(), { type: "streamDelta", text: "partial reply" });
    s = applyTuiEvent(s, { type: "message", message: { id: "err", role: "system", text: "Message failed", liveStream: "fold" } });
    expect(s.streaming).toBe("");
    s = applyTuiEvent(s, { type: "streamEnd" });
    expect(s.messages.map((message) => `${message.role}:${message.text}`))
      .toEqual(["assistant:partial reply", "system:Message failed"]);
  });
});

describe("tool cards persist into the transcript", () => {
  it("a tool reaching ok buffers then flushes to a persistent tool card", () => {
    let s = applyTuiEvent(base(), { type: "tool", tool: { id: "t1", name: "browser_open", state: "running" } });
    expect(s.tools).toHaveLength(1);
    expect(s.messages).toHaveLength(0);
    s = applyTuiEvent(s, { type: "tool", tool: { id: "t1", name: "browser_open", state: "ok", detail: "opened example.com" } });
    expect(s.tools).toHaveLength(0); // live spinner cleared
    expect(s.toolRun).toHaveLength(1);
    s = applyTuiEvent(s, { type: "message", message: { id: "a1", role: "assistant", text: "done" } });
    const card = s.messages.find((message) => message.role === "tool")!;
    expect(card.role).toBe("tool");
    expect(card.tool).toMatchObject({ name: "browser_open", state: "ok", detail: "opened example.com" });
  });
  it("a failed tool persists a failed card", () => {
    let s = applyTuiEvent(base(), { type: "tool", tool: { id: "t2", name: "grep", state: "running" } });
    s = applyTuiEvent(s, { type: "tool", tool: { id: "t2", name: "grep", state: "failed" } });
    expect(s.messages.at(-1)?.tool?.state).toBe("failed");
  });
});
