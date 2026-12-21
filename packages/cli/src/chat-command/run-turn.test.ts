import type { RunOutput } from "@omega/core";
import { describe, expect, it } from "vitest";
import type { ChatActiveTurnActivity, ChatActiveTurnActivityUpdate } from "../chat/active-turn-activity.js";
import type { ChatCommandIo } from "../chat/types.js";
import {
  runChatCommandTurnRuntime,
  type ChatCommandTurnRuntimeHooks,
} from "./run-turn.js";

function makeRunOutput(overrides: Partial<RunOutput> = {}): RunOutput {
  return {
    id: "run-1",
    agentId: "agent-chat",
    sessionId: "session-1",
    content: "done",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace-1",
    ...overrides,
  };
}

function makeIo(): { readonly io: ChatCommandIo; readonly text: () => string } {
  let output = "";
  return {
    io: {
      stdout: {
        write(chunk: string) {
          output += chunk;
          return true;
        },
      },
    },
    text: () => output,
  };
}

function makeActivity(): {
  readonly activity: ChatActiveTurnActivity;
  readonly updates: ChatActiveTurnActivityUpdate[];
  readonly stopped: () => number;
} {
  const updates: ChatActiveTurnActivityUpdate[] = [];
  let stopCount = 0;
  return {
    activity: {
      refresh: () => undefined,
      set: (next) => { updates.push(next); },
      start: () => undefined,
      stop: () => { stopCount += 1; },
    },
    updates,
    stopped: () => stopCount,
  };
}

describe("chat command turn runtime", () => {
  it("streams text, records tool calls, renders tool results, and captures completed content", async () => {
    const { io, text } = makeIo();
    const { activity, updates, stopped } = makeActivity();

    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller: new AbortController(),
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 0,
      sleep: async () => undefined,
      run: async (hooks: ChatCommandTurnRuntimeHooks) => {
        hooks.onModelStreamEvent({ kind: "model.stream.started" });
        hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "hello" });
        hooks.onModelStreamEvent({
          kind: "model.stream.tool_call",
          toolCall: { id: "call-1", name: "file_read", arguments: { path: "README.md" } },
        });
        hooks.onToolResult({
          id: "result-1",
          name: "file_read",
          ok: true,
          content: { content: "line 1\nline 2" },
        });
        hooks.onModelStreamEvent({ kind: "model.stream.completed", response: { content: "hello final" } });
        return makeRunOutput({ content: "hello final" });
      },
    });

    expect(result.output?.id).toBe("run-1");
    expect(result.runError).toBeUndefined();
    expect(result.streamed).toBe("hello");
    expect(result.completedContent).toBe("hello final");
    expect(result.toolCalls).toEqual([
      expect.objectContaining({ id: "call-1", name: "file_read" }),
    ]);
    expect(result.toolResults).toEqual([
      expect.objectContaining({ id: "result-1", name: "file_read", ok: true }),
    ]);
    expect(text()).toContain("hello");
    expect(text()).toContain("read README.md");
    expect(text()).toContain("2 lines");
    expect(updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "thinking", attempt: 1 }),
      expect.objectContaining({ phase: "tool", toolName: "file_read", toolCount: 1 }),
      expect.objectContaining({ phase: "composing", toolCount: 1 }),
    ]));
    expect(stopped()).toBeGreaterThan(0);
  });

  it("retries transient failures and resets per-attempt stream accumulators", async () => {
    const { io, text } = makeIo();
    const { activity, updates } = makeActivity();
    let calls = 0;

    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller: new AbortController(),
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 1,
      sleep: async () => undefined,
      run: async (hooks: ChatCommandTurnRuntimeHooks) => {
        calls += 1;
        hooks.onModelStreamEvent({ kind: "model.stream.delta", content: calls === 1 ? "stale" : "fresh" });
        if (calls === 1) {
          throw new Error("provider 500 temporarily unavailable");
        }
        return makeRunOutput({ id: "run-2", content: "fresh final" });
      },
    });

    expect(calls).toBe(2);
    expect(result.attempt).toBe(2);
    expect(result.output?.id).toBe("run-2");
    expect(result.runError).toBeUndefined();
    expect(result.streamed).toBe("fresh");
    expect(text()).toContain("retrying 1/1");
    expect(updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "retrying", attempt: 2 }),
      expect.objectContaining({ phase: "waiting", attempt: 2 }),
    ]));
  });

  it("retries empty model output (outputTokens === 0, zero tool calls) with exponential backoff", async () => {
    const { io, text } = makeIo();
    const { activity } = makeActivity();
    const sleeps: number[] = [];
    let calls = 0;

    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller: new AbortController(),
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 3,
      sleep: async (ms) => { sleeps.push(ms); },
      run: async (hooks: ChatCommandTurnRuntimeHooks) => {
        calls += 1;
        if (calls <= 2) {
          hooks.onModelStreamEvent({
            kind: "model.stream.completed",
            response: { content: "", usage: { inputTokens: 100, outputTokens: 0 } },
          });
          return makeRunOutput({ id: `run-${calls}`, content: "", usage: { inputTokens: 100, outputTokens: 0 } });
        }
        hooks.onModelStreamEvent({
          kind: "model.stream.completed",
          response: { content: "recovered answer", usage: { inputTokens: 100, outputTokens: 12 } },
        });
        return makeRunOutput({ id: "run-3", content: "recovered answer", usage: { inputTokens: 100, outputTokens: 12 } });
      },
    });

    expect(calls).toBe(3);
    expect(result.attempt).toBe(3);
    expect(result.output?.content).toBe("recovered answer");
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]!).toBeGreaterThan(sleeps[0]!);
    expect(text()).toContain("empty model output; retrying 1/3");
    expect(text()).toContain("empty model output; retrying 2/3");
  });

  it("retries mid-stream SSE truncation (missing/null finish_reason or error finish_reason with partial text and zero tool calls)", async () => {
    const { io, text } = makeIo();
    const { activity } = makeActivity();
    const sleeps: number[] = [];
    let calls = 0;

    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller: new AbortController(),
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 3,
      sleep: async (ms) => { sleeps.push(ms); },
      run: async (hooks: ChatCommandTurnRuntimeHooks) => {
        calls += 1;
        if (calls === 1) {
          hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "I'll start by inspec" });
          hooks.onModelStreamEvent({
            kind: "model.stream.completed",
            response: {
              content: "I'll start by inspec",
              raw: { provider: "chat-completions", api: "chat.completions", finishReasons: [] },
            },
          });
          return makeRunOutput({ id: "run-1", content: "I'll start by inspec" });
        }
        if (calls === 2) {
          hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "Partial again" });
          hooks.onModelStreamEvent({
            kind: "model.stream.completed",
            response: {
              content: "Partial again",
              raw: { provider: "chat-completions", api: "chat.completions", finishReasons: ["error"] },
            },
          });
          return makeRunOutput({ id: "run-2", content: "Partial again" });
        }
        hooks.onModelStreamEvent({
          kind: "model.stream.completed",
          response: {
            content: "Complete verified response.",
            raw: { provider: "chat-completions", api: "chat.completions", finishReasons: ["stop"] },
          },
        });
        return makeRunOutput({ id: "run-3", content: "Complete verified response." });
      },
    });

    expect(calls).toBe(3);
    expect(result.attempt).toBe(3);
    expect(result.output?.content).toBe("Complete verified response.");
    expect(sleeps).toHaveLength(2);
    expect(text()).toContain("truncated model stream; retrying 1/3");
    expect(text()).toContain("truncated model stream; retrying 2/3");
  });
});
