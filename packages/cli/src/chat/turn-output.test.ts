import type { JsonObject, MemoryRecord, RunOutput, ToolResult } from "@omega/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { renderFailedTurnOutput, renderPostTurnActions, renderSuccessfulTurnOutput } from "./turn-output.js";
import type { ChatLearnedRecord, ChatSentinelRecord, ChatToolCallRecord } from "./types.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function toolResult(input: { readonly id: string; readonly name: string; readonly ok?: boolean; readonly content?: JsonObject; readonly error?: string }): ToolResult {
  return {
    id: input.id,
    name: input.name,
    ok: input.ok ?? true,
    content: input.content ?? {},
    ...(input.error !== undefined ? { error: input.error } : {})
  };
}

function memory(input: { readonly id: string; readonly scope: MemoryRecord["scope"]; readonly content: string }): MemoryRecord {
  return {
    id: input.id,
    scope: input.scope,
    kind: "semantic",
    content: input.content,
    tags: ["project"],
    importance: 0.8,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z"
  };
}

function run(overrides: Partial<RunOutput> = {}): RunOutput {
  return {
    id: "run-1",
    agentId: "omega-chat",
    sessionId: "session-1",
    content: "assistant reply",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace-1",
    ...overrides
  };
}

const toolCalls: ChatToolCallRecord[] = [
  { id: "call-1", name: "file_read", argumentKeys: ["path"] }
];

const learned: ChatLearnedRecord = {
  convention: "always run tests",
  scope: "workspace",
  projectId: "project-1",
  decision: "promote",
  gateFingerprint: "abc123",
  recordId: "mem-1",
  via: "command"
};

const sentinel: ChatSentinelRecord = {
  protocol: "omega-chat-sentinel/v0",
  level: "warn",
  summary: "repeated action",
  repeatStreak: 3,
  stallStreak: 0,
  totalTokens: 1200,
  totalCostUsd: 0.02,
  recommendation: "Try /stop and revise the plan."
};

describe("successful turn output", () => {
  it.each([
    { json: false, turnRich: false, turnLiveStream: false, streamed: "" },
    { json: false, turnRich: false, turnLiveStream: true, streamed: "cut answer" },
    { json: false, turnRich: true, turnLiveStream: false, streamed: "" },
    { json: true, turnRich: false, turnLiveStream: false, streamed: "" }
  ])("makes an output-limited turn explicit: %j", (mode) => {
    const out = capture();
    const outputTruncation = { reason: "output_limit" as const, providerStopReason: "MAX_TOKENS" };
    renderSuccessfulTurnOutput({
      ...mode, io: { stdout: out.stdout, color: false }, isTty: false,
      turn: 1, line: "Explain.", events: [], run: run({ content: "cut answer", outputTruncation }),
      content: "cut answer", toolCalls: [], attempt: 1, sessionCost: { priced: false, usd: 0 }
    });
    if (mode.json) {
      expect(JSON.parse(out.text()).outputTruncation).toEqual(outputTruncation);
      expect(JSON.parse(out.text()).content).toBe("cut answer");
    } else {
      expect(out.text()).toContain("truncated: output limit");
    }
  });
  it("emits the JSON turn record shape without human cards", () => {
    const out = capture();

    renderSuccessfulTurnOutput({
      io: { stdout: out.stdout },
      json: true,
      isTty: false,
      turnRich: false,
      turnLiveStream: false,
      streamed: "",
      turn: 1,
      line: "read it",
      events: [{ event: "model.stream.completed" }],
      run: run({ toolResults: [toolResult({ id: "result-1", name: "file_read", content: { content: "hello\nworld" } })] }),
      content: "assistant reply",
      toolCalls,
      learned,
      sentinelRecord: sentinel,
      attempt: 1,
      sessionCost: { priced: false, usd: 0 }
    });

    const parsed = JSON.parse(out.text()) as { content: string; toolCalls: unknown[]; toolResults: Array<{ summary: string }>; learned?: unknown; sentinel?: unknown };
    expect(parsed.content).toBe("assistant reply");
    expect(parsed.toolCalls).toEqual(toolCalls);
    expect(parsed.toolResults).toEqual([{ id: "result-1", name: "file_read", ok: true, summary: "read 2 lines" }]);
    expect(parsed.learned).toEqual(learned);
    expect(parsed.sentinel).toEqual(sentinel);
    expect(out.text()).not.toContain("recovered after");
  });

  it("renders human assistant, recall, recovery, context, learned, cost, and sentinel cards", () => {
    const out = capture();

    renderSuccessfulTurnOutput({
      io: { stdout: out.stdout, color: false },
      json: false,
      isTty: false,
      turnRich: false,
      turnLiveStream: false,
      streamed: "",
      turn: 2,
      line: "continue",
      events: [],
      run: run({
        usage: { inputTokens: 1000, outputTokens: 500 },
        memoriesRecalled: [
          memory({ id: "durable", scope: "workspace", content: "database is postgres" }),
          memory({ id: "session", scope: "session", content: "temporary chat note" })
        ],
        contextRot: [{
          protocol: "omega-context-rot-signal/v0",
          kind: "empty_result_consumed",
          toolCallId: "call-1",
          toolName: "file_search",
          turn: 2,
          disposition: "continue_logged",
          detail: "empty search result"
        }]
      }),
      content: "assistant reply",
      toolCalls: [],
      learned,
      sentinelRecord: sentinel,
      attempt: 3,
      turnCostUsd: 0.0105,
      sessionCost: { priced: true, usd: 0.021 }
    });

    const text = out.text();
    expect(text).toContain("assistant reply");
    expect(text).toContain("recalled 1 memory item for this project");
    expect(text).toContain('recalled: "database is postgres"');
    expect(text).not.toContain("temporary chat note");
    expect(text).toContain("recovered after 2 retries");
    expect(text).toContain("context check: flagged empty result consumed from 'file_search'");
    expect(text).toContain("✓ saved to project memory");
    expect(text).toContain("1000 tok in · 500 out");
    expect(text).toContain("sentinel warning: repeated action");
  });

  it("does not duplicate content already streamed live in rich mode", () => {
    const out = capture();

    renderSuccessfulTurnOutput({
      io: { stdout: out.stdout, color: false },
      json: false,
      isTty: true,
      turnRich: true,
      turnLiveStream: true,
      streamed: "assistant reply",
      turn: 1,
      line: "hi",
      events: [],
      run: run(),
      content: "assistant reply",
      toolCalls: [],
      attempt: 1,
      sessionCost: { priced: false, usd: 0 }
    });

    expect(out.text()).toBe("\n");
  });

  it("appends only the missing suffix when completed content extends streamed live text", () => {
    const out = capture();

    renderSuccessfulTurnOutput({
      io: { stdout: out.stdout, color: false },
      json: false,
      isTty: true,
      turnRich: true,
      turnLiveStream: true,
      streamed: "partial answer",
      turn: 1,
      line: "hi",
      events: [],
      run: run(),
      content: "partial answer with final suffix",
      toolCalls: [],
      attempt: 1,
      sessionCost: { priced: false, usd: 0 }
    });

    expect(out.text()).toBe(" with final suffix\n");
  });

  it("renders a compact final update when completed content replaces streamed live text", () => {
    const out = capture();

    renderSuccessfulTurnOutput({
      io: { stdout: out.stdout, color: false },
      json: false,
      isTty: true,
      turnRich: true,
      turnLiveStream: true,
      streamed: "stale streamed answer",
      turn: 1,
      line: "hi",
      events: [],
      run: run(),
      content: "canonical final answer\nwith corrected detail",
      toolCalls: [],
      attempt: 1,
      sessionCost: { priced: false, usd: 0 }
    });

    expect(out.text()).toBe("\n  final update:\n  canonical final answer\n  with corrected detail\n");
  });

  it("uses the injected terminal width for rich turn rendering", () => {
    const out = capture();
    const stdout = Object.assign(out.stdout, { columns: 24 });

    renderSuccessfulTurnOutput({
      io: { stdout, color: false },
      json: false,
      isTty: true,
      turnRich: true,
      turnLiveStream: false,
      streamed: "",
      turn: 1,
      line: "rule",
      events: [],
      run: run(),
      content: "---",
      toolCalls: [],
      attempt: 1,
      sessionCost: { priced: false, usd: 0 }
    });

    expect(out.text().split("\n")[0]).toHaveLength(24);
  });

  it("renders post-turn actions only for interactive human output", () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const human = capture();
    renderPostTurnActions({ stdout: human.stdout }, { json: false, isTty: true });
    expect(human.text()).toBe("  Next: /copy | /last | /now | /diff | /test [command] | /release checklist | /handoff | /actions\n");

    const nonInteractive = capture();
    renderPostTurnActions({ stdout: nonInteractive.stdout }, { json: false, isTty: false });
    expect(nonInteractive.text()).toBe("");

    const json = capture();
    renderPostTurnActions({ stdout: json.stdout }, { json: true, isTty: true });
    expect(json.text()).toBe("");
  });
});

describe("failed turn output", () => {
  it("leads human failures with one existing recovery preview action", () => {
    const out = capture();

    renderFailedTurnOutput({
      io: { stdout: out.stdout },
      json: false,
      turn: 4,
      line: "fix it",
      message: "503 Service Unavailable",
      attempt: 3,
      maxAttempts: 3
    });

    const text = out.text();
    expect(text).toContain("Turn failed.\n  Use /retry --json to preview the last request.");
    expect(text).toContain("State: retry budget exhausted after 3/3 attempts");
    expect(text.split("\n")).toContain("  Details withheld.");
    expect(text.match(/\/retry/g)).toHaveLength(1);
    expect(text).not.toContain("queue:");
    expect(text).not.toContain("interrupted:");
    expect(text).not.toContain("safety:");
  });

  it("withholds multiline provider errors in human failures", () => {
    const out = capture();
    const longMessage = `first line\n${"x".repeat(260)}\nsecret-ish tail should not render in human output`;

    renderFailedTurnOutput({
      io: { stdout: out.stdout },
      json: false,
      turn: 1,
      line: "fail",
      message: longMessage,
      attempt: 1,
      maxAttempts: 3
    });

    const text = out.text();
    expect(text.split("\n")).toContain("  Details withheld.");
    expect(text).toContain("State: failed fast on attempt 1/3");
    expect(text).not.toContain("first line");
    expect(text).not.toContain("x".repeat(20));
    expect(text).not.toContain("secret-ish tail");
  });

  it("adds recovery metadata to JSON failures without removing legacy fields", () => {
    const out = capture();

    renderFailedTurnOutput({
      io: { stdout: out.stdout },
      json: true,
      turn: 5,
      line: "retry this",
      message: "401 Unauthorized",
      attempt: 1,
      maxAttempts: 3
    });

    const parsed = JSON.parse(out.text()) as {
      turn: number;
      input: string;
      error: string;
      recovery: {
        protocol: string;
        status: string;
        commands: { retry: string; previewRetry: string; inspect: string[]; editHistory: string };
        execution: {
          automaticReplay: boolean;
          previewRunsModelTurn: boolean;
          retryStartsModelTurn: boolean;
          historyMutation: string;
        };
        failure: {
          detail: string;
          attempts: number;
          maxAttempts: number;
          retried: boolean;
          retryBudgetExhausted: boolean;
          disposition: string;
        };
        settledStates: Array<{
          state: string;
          lifecycle: string;
          summary: string;
          recovery: string;
          commands: string[];
          automaticReplay: boolean;
        }>;
        next: string[];
        safety: Record<string, boolean>;
      };
    };
    expect(parsed).toMatchObject({
      turn: 5,
      input: "retry this",
      error: "401 Unauthorized",
      recovery: {
        protocol: "omega-chat-turn-failure-recovery/v0",
        status: "failed",
        failure: {
          detail: "401 Unauthorized",
          attempts: 1,
          maxAttempts: 3,
          retried: false,
          retryBudgetExhausted: false,
          disposition: "failed-fast"
        },
        commands: {
          retry: "/retry",
          previewRetry: "/retry --json",
          inspect: ["/history --json", "/last", "/status --json", "/activity --json"],
          editHistory: "/rewind 1 --json"
        },
        execution: {
          automaticReplay: false,
          previewRunsModelTurn: false,
          retryStartsModelTurn: true,
          historyMutation: "append-new-attempt"
        },
        settledStates: [
          {
            state: "failed",
            lifecycle: "settled",
            summary: "the turn ended with an error; the chat session is still usable",
            recovery: "inspect the transcript, preview with /retry --json, or use /retry to start a fresh model turn",
            commands: ["/retry", "/retry --json", "/history --json", "/last", "/rewind 1 --json", "/status --json", "/activity --json", "/now --json"],
            automaticReplay: false
          },
          {
            state: "interrupted",
            lifecycle: "settled",
            summary: "the turn was stopped by Ctrl-C, /stop, or /cancel; partial assistant text is preserved",
            recovery: "revise the next prompt, inspect history, or use /retry if the same request should run again",
            commands: ["/retry", "/retry --json", "/history --json", "/rewind 1 --json", "/activity --json", "/now --json"],
            automaticReplay: false
          }
        ],
        next: ["/retry", "/retry --json", "/history --json", "/last", "/rewind 1 --json", "/status --json", "/activity --json", "/now --json"],
        safety: {
          commandOnly: true,
          runsCommands: false,
          runsShell: false,
          writes: false,
          liveNetwork: false,
          readsSecrets: false,
          modelTurn: false
        }
      }
    });
  });
});

describe("line-mode output sanitization (QA #13)", () => {
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);
  const NUL = String.fromCharCode(0);

  it("strips model-injected OSC title spoofs and NUL from plain line-mode output", () => {
    const out = capture();

    renderSuccessfulTurnOutput({
      io: { stdout: out.stdout },
      json: false,
      isTty: false,
      turnRich: false,
      turnLiveStream: false,
      streamed: "",
      turn: 1,
      line: "hi",
      events: [],
      run: run(),
      content: `safe ${ESC}]0;evil${BEL} text ${NUL}here ${ESC}[2J`,
      toolCalls: [],
      attempt: 1,
      sessionCost: { priced: false, usd: 0 }
    });

    const text = out.text();
    expect(text).toContain("safe  text here");
    expect(text).not.toContain(ESC);
    expect(text).not.toContain(BEL);
    expect(text).not.toContain(NUL);
  });

  it("strips escape sequences from the missing-stream suffix and the rich final update", () => {
    const suffixOut = capture();
    renderSuccessfulTurnOutput({
      io: { stdout: suffixOut.stdout },
      json: false,
      isTty: false,
      turnRich: false,
      turnLiveStream: true,
      streamed: "partial",
      turn: 1,
      line: "hi",
      events: [],
      run: run(),
      content: `partial tail ${ESC}]0;evil${BEL}`,
      toolCalls: [],
      attempt: 1,
      sessionCost: { priced: false, usd: 0 }
    });
    expect(suffixOut.text()).toContain(" tail ");
    expect(suffixOut.text()).not.toContain(ESC);

    const finalOut = capture();
    renderSuccessfulTurnOutput({
      io: { stdout: finalOut.stdout },
      json: false,
      isTty: false,
      turnRich: false,
      turnLiveStream: true,
      streamed: "diverged",
      turn: 1,
      line: "hi",
      events: [],
      run: run(),
      content: `replaced ${NUL}content ${ESC}[31m`,
      toolCalls: [],
      attempt: 1,
      sessionCost: { priced: false, usd: 0 }
    });
    expect(finalOut.text()).toContain("replaced content");
    expect(finalOut.text()).not.toContain(ESC);
    expect(finalOut.text()).not.toContain(NUL);
  });

  it("keeps JSON mode byte-faithful (JSON.stringify already neutralizes control chars)", () => {
    const out = capture();
    const content = `raw ${ESC}]0;evil${BEL} kept`;
    renderSuccessfulTurnOutput({
      io: { stdout: out.stdout },
      json: true,
      isTty: false,
      turnRich: false,
      turnLiveStream: false,
      streamed: "",
      turn: 1,
      line: "hi",
      events: [],
      run: run(),
      content,
      toolCalls: [],
      attempt: 1,
      sessionCost: { priced: false, usd: 0 }
    });
    const parsed = JSON.parse(out.text()) as { content: string };
    expect(parsed.content).toBe(content); // protocol stays lossless; escaping happens at parse boundaries
    expect(out.text()).not.toContain(ESC); // the raw stream itself carries \u-escapes, not live ESC bytes
  });
});

describe("a failed turn's --json record keeps the work done before the failure", () => {
  const progress = {
    toolCalls: [{ id: "call-1", name: "shell", argumentKeys: ["command"] }] as unknown as readonly ChatToolCallRecord[],
    toolResults: [toolResult({ id: "call-1", name: "shell", content: { exitCode: 0, stdout: "tests passed" } })],
    partialContent: "Edited the parser; running the tests next."
  };

  it("keeps the tool calls, their results and the partial answer in a one-shot record", () => {
    const out = capture();
    renderFailedTurnOutput({
      io: { stdout: out.stdout },
      json: true,
      turn: 1,
      line: "fix the parser",
      message: "fetch failed",
      progress,
      oneShot: { backend: "placeholder-proxy", model: "placeholder-model" }
    });
    const record = JSON.parse(out.text()) as Record<string, unknown>;
    expect(record["error"]).toBe("fetch failed");
    expect(record["toolCalls"]).toEqual([expect.objectContaining({ id: "call-1", name: "shell" })]);
    expect(record["toolResults"]).toEqual([expect.objectContaining({ id: "call-1", name: "shell", ok: true })]);
    expect(record["partialContent"]).toBe("Edited the parser; running the tests next.");
    expect(record["recovery"]).toEqual(expect.objectContaining({ protocol: "omega-chat-one-shot-turn-failure/v0" }));
  });

  it("keeps them in a line-mode record too, and adds nothing when the turn did nothing", () => {
    const withWork = capture();
    renderFailedTurnOutput({ io: { stdout: withWork.stdout }, json: true, turn: 2, line: "go", message: "fetch failed", progress });
    expect(Object.keys(JSON.parse(withWork.text()) as object)).toEqual(["turn", "input", "error", "toolCalls", "toolResults", "partialContent", "recovery"]);

    const idle = capture();
    renderFailedTurnOutput({ io: { stdout: idle.stdout }, json: true, turn: 3, line: "go", message: "fetch failed", progress: { toolCalls: [], toolResults: [], partialContent: "" } });
    expect(Object.keys(JSON.parse(idle.text()) as object)).toEqual(["turn", "input", "error", "recovery"]);
  });
});
