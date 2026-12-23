import { formatFailoverReceipt } from "../durable-turn.js";
import { describe, expect, it } from "vitest";
import {
  appendedChars,
  describeLiveActivity,
  fitLiveActivity,
  formatActivityElapsed,
  formatTokenEstimate,
  formatTurnSettle,
  parseFailoverNotice,
  parseRetryLabel,
  runningToolsPhrase,
  stallThresholdsFromEnv,
  turnFailureReason,
  INTERRUPT_HINT,
  QUIET_NOTICE_MS,
  SLOW_TOOL_NOTICE_MS,
  STALL_NOTICE_MS,
  STALLED_HINT,
  WAITING_PHASE,
  type LiveActivityInput,
} from "./live-activity.js";
import { formatTransportRetryStatus, formatTurnRetryStatus } from "./turn-retry.js";

const T0 = 1_700_000_000_000;

function input(over: Partial<LiveActivityInput> = {}): LiveActivityInput {
  return {
    now: T0,
    busySince: T0,
    lastDataAt: T0,
    statusLabel: "thinking",
    labelSince: T0,
    tools: [],
    answerStreaming: false,
    outputChars: 0,
    ...over,
  };
}

const lineText = (over: Partial<LiveActivityInput>, columns = 120): string =>
  fitLiveActivity(describeLiveActivity(input(over)), columns)
    .map((s) => s.text)
    .join("");

describe("formatting", () => {
  it("formats elapsed time compactly", () => {
    expect(formatActivityElapsed(0)).toBe("0s");
    expect(formatActivityElapsed(-5)).toBe("0s");
    expect(formatActivityElapsed(Number.NaN)).toBe("0s");
    expect(formatActivityElapsed(12_900)).toBe("12s");
    expect(formatActivityElapsed(64_000)).toBe("1m 04s");
    expect(formatActivityElapsed(3_725_000)).toBe("1h 02m");
  });

  it("estimates tokens from characters (chars / 4), marked as an estimate", () => {
    expect(formatTokenEstimate(0)).toBeUndefined();
    expect(formatTokenEstimate(3)).toBe("~1 token");
    expect(formatTokenEstimate(3_360)).toBe("~840 tokens");
    expect(formatTokenEstimate(4_800)).toBe("~1.2k tokens");
    expect(formatTokenEstimate(48_000)).toBe("~12k tokens");
  });

  it("counts what a sliding reasoning window appended", () => {
    expect(appendedChars("", "abc")).toBe(3);
    expect(appendedChars("abc", "abcdef")).toBe(3);
    const before = "x".repeat(10) + "the quick brown fox jumps over the lazy dog and keeps running";
    const after = before.slice(20) + " far away";
    expect(appendedChars(before, after)).toBe(" far away".length);
    expect(appendedChars("something old entirely", "brand new reasoning")).toBe(
      "brand new reasoning".length,
    );
    expect(appendedChars("abc", "")).toBe(0);
  });
});

describe("runningToolsPhrase", () => {
  it("groups like tools into one plain phrase", () => {
    expect(
      runningToolsPhrase([
        { id: "1", name: "read_file", state: "running", detail: "a.ts" },
        { id: "2", name: "file_read", state: "running", detail: "b.ts" },
        { id: "3", name: "read_file", state: "running", detail: "c.ts" },
      ]),
    ).toBe("reading 3 files");
  });

  it("names a test run and other shell commands by what they do", () => {
    expect(
      runningToolsPhrase([
        { id: "1", name: "shell", state: "running", detail: "pnpm vitest run src" },
      ]),
    ).toBe("running tests");
    expect(
      runningToolsPhrase([
        { id: "1", name: "bash", state: "running", detail: "cargo test -p core" },
      ]),
    ).toBe("running tests");
    expect(
      runningToolsPhrase([
        { id: "1", name: "shell", state: "running", detail: "git status --short" },
      ]),
    ).toBe("running git status");
  });

  it("joins two kinds, counts the rest, and ignores finished or queued rows", () => {
    expect(
      runningToolsPhrase([
        { id: "1", name: "read_file", state: "running" },
        { id: "2", name: "grep", state: "running" },
        { id: "3", name: "web_search", state: "running" },
        { id: "4", name: "write_file", state: "ok" },
        { id: "5", name: "write_file", state: "queued" },
      ]),
    ).toBe("reading 1 file · searching the code · +1 more");
    expect(runningToolsPhrase([{ id: "1", name: "read_file", state: "ok" }])).toBeUndefined();
  });

  it("covers the web, the browser, helpers and unknown MCP tools", () => {
    expect(
      runningToolsPhrase([
        { id: "1", name: "web_fetch", state: "running", detail: "https://docs.example.com/a" },
      ]),
    ).toBe("fetching docs.example.com");
    expect(runningToolsPhrase([{ id: "1", name: "browser_click", state: "running" }])).toBe(
      "using the browser",
    );
    expect(
      runningToolsPhrase([
        { id: "1", name: "society:file_read", state: "running" },
        { id: "2", name: "elastic:grep", state: "running" },
      ]),
    ).toBe("2 helpers working");
    expect(runningToolsPhrase([{ id: "1", name: "github_create_issue", state: "running" }])).toBe(
      "using Github Create Issue",
    );
  });
});

describe("parsers", () => {
  it("reads both retry labels the controller paints (turn-retry.ts)", () => {
    expect(
      parseRetryLabel(
        formatTurnRetryStatus({
          retry: 1,
          maxRetries: 2,
          delayMs: 4000,
          reason: "rate limited",
          error: new Error("429"),
        }),
      ),
    ).toEqual({ kind: "retrying", attempt: 1, max: 2, reason: "rate limited", delayMs: 4000 });
    expect(
      parseRetryLabel(
        formatTransportRetryStatus({
          retry: 2,
          maxRetries: 3,
          delayMs: 1500,
          reason: "network error",
          error: new Error("x"),
        }),
      ),
    ).toEqual({ kind: "reconnecting", attempt: 2, max: 3, reason: "network error", delayMs: 1500 });
    expect(parseRetryLabel("thinking")).toBeUndefined();
  });

  it("reads a failover receipt", () => {
    expect(
      parseFailoverNotice(
        "⇄ failover — gpt-5 was rate limited; switched to claude-opus-4-8, re-running this turn",
      ),
    ).toEqual({ from: "gpt-5", reason: "rate limited", to: "claude-opus-4-8" });
    expect(
      parseFailoverNotice(
        formatFailoverReceipt({
          from: "gpt-5",
          to: "OpenRouter",
          reason: "rate limited",
          switchBack: "/model openai gpt-5",
        }),
      ),
    ).toEqual({ from: "gpt-5", reason: "rate limited", to: "OpenRouter" });
    expect(parseFailoverNotice("hello")).toBeUndefined();
  });

  it("recognises a turn-ending failure and keeps its plain-words cause", () => {
    expect(
      turnFailureReason(
        "Message failed: the provider rate limited this request.\nTry again in a minute.\n[TUI-TURN-001]",
      ),
    ).toBe("the provider rate limited this request");
    expect(
      turnFailureReason(
        "Insufficient Future AGI Gateway credits (balance: $0.0000, required: $0.0100).\nTop up: …\n[TUI-CREDITS-402]",
      ),
    ).toContain("Insufficient Future AGI Gateway credits");
    // A tool failure is not a turn failure.
    expect(turnFailureReason("✗ shell failed [TUI-TOOL-001]")).toBeUndefined();
    expect(turnFailureReason("[TUI-TURN-001]")).toBe("the turn could not finish");
  });

  it("reads the stall threshold override, falling back on anything odd", () => {
    expect(stallThresholdsFromEnv({ OMEGA_TUI_STALL_NOTICE_MS: "4000" })).toEqual({
      quietAfterMs: 2000,
      stallAfterMs: 4000,
    });
    expect(stallThresholdsFromEnv({ OMEGA_TUI_STALL_NOTICE_MS: "-1" })).toEqual({
      quietAfterMs: QUIET_NOTICE_MS,
      stallAfterMs: STALL_NOTICE_MS,
    });
    expect(stallThresholdsFromEnv({ OMEGA_TUI_STALL_NOTICE_MS: "soon" })).toEqual({
      quietAfterMs: QUIET_NOTICE_MS,
      stallAfterMs: STALL_NOTICE_MS,
    });
    expect(stallThresholdsFromEnv(undefined)).toEqual({
      quietAfterMs: QUIET_NOTICE_MS,
      stallAfterMs: STALL_NOTICE_MS,
    });
  });
});

describe("describeLiveActivity", () => {
  it("says thinking, with the latest reasoning summary, the elapsed time and the way to stop", () => {
    const view = describeLiveActivity(
      input({
        now: T0 + 8_000,
        lastDataAt: T0 + 7_500,
        thinkingText: "**Planning the migration**\nfirst I will",
        thinkingStreaming: true,
        outputChars: 1200,
      }),
    );
    expect(view).toMatchObject({
      tone: "working",
      phase: "thinking",
      summary: "Planning the migration",
      elapsed: "8s",
      counter: "~300 tokens",
      hint: INTERRUPT_HINT,
    });
  });

  it("the controller mirrors the reasoning summary into the label; it still reads as thinking", () => {
    const view = describeLiveActivity(
      input({
        statusLabel: "Planning the migration",
        thinkingText: "**Planning the migration**",
        thinkingStreaming: false,
      }),
    );
    expect(view.phase).toBe("thinking");
    expect(view.summary).toBe("Planning the migration");
  });

  it("switches to writing once the answer streams", () => {
    expect(
      describeLiveActivity(
        input({ answerStreaming: true, thinkingText: "**x**", thinkingStreaming: true }),
      ).phase,
    ).toBe("writing");
  });

  it("names running tools, and says when one has been running a long time", () => {
    const tools = [{ id: "1", name: "shell", state: "running" as const, detail: "npm test" }];
    expect(describeLiveActivity(input({ tools, oldestToolSince: T0 })).phase).toBe("running tests");
    const slow = describeLiveActivity(
      input({ tools, oldestToolSince: T0, now: T0 + SLOW_TOOL_NOTICE_MS + 2_000, lastDataAt: T0 }),
    );
    expect(slow).toMatchObject({ tone: "slow", notice: "still running after 1m 02s" });
  });

  it("a quiet tool is not a stall", () => {
    const view = describeLiveActivity(
      input({
        tools: [{ id: "1", name: "shell", state: "running", detail: "sleep 40" }],
        oldestToolSince: T0,
        now: T0 + 45_000,
      }),
    );
    expect(view.tone).toBe("working");
    expect(view.notice).toBeUndefined();
  });

  it("counts a retry wait down from when its label appeared", () => {
    const label = formatTurnRetryStatus({
      retry: 1,
      maxRetries: 2,
      delayMs: 4000,
      reason: "rate limited",
      error: new Error("429"),
    });
    expect(
      describeLiveActivity(input({ statusLabel: label, labelSince: T0, now: T0 + 100 })),
    ).toMatchObject({
      tone: "retry",
      phase: "retrying in 4s",
      summary: "rate limited · attempt 1 of 2",
      hint: "esc to cancel",
    });
    expect(
      describeLiveActivity(input({ statusLabel: label, labelSince: T0, now: T0 + 2_500 })).phase,
    ).toBe("retrying in 2s");
    expect(
      describeLiveActivity(input({ statusLabel: label, labelSince: T0, now: T0 + 4_100 })).phase,
    ).toBe("retrying now");
    const reconnect = formatTransportRetryStatus({
      retry: 1,
      maxRetries: 3,
      delayMs: 500,
      reason: "network error",
      error: new Error("x"),
    });
    expect(describeLiveActivity(input({ statusLabel: reconnect })).phase).toBe(
      "reconnecting in 1s",
    );
  });

  it("names core's stalled-stream resend and a provider recovery", () => {
    expect(
      describeLiveActivity(input({ statusLabel: "Model stream stalled; retrying (1/1)…" })),
    ).toMatchObject({ tone: "retry", phase: "stream stalled · sending again" });
    expect(
      describeLiveActivity(input({ statusLabel: "recovering after provider error" })).tone,
    ).toBe("retry");
  });

  it("never shows a silent spinner over a quiet stream: a calm note, then a warning with the way out", () => {
    const calm = describeLiveActivity(input({ now: T0 + 5_000 }));
    expect(calm.notice).toBeUndefined();
    const quiet = describeLiveActivity(input({ now: T0 + QUIET_NOTICE_MS + 3_000 }));
    expect(quiet).toMatchObject({
      tone: "quiet",
      phase: "waiting for provider",
      notice: "no data for 18s",
      hint: INTERRUPT_HINT,
    });
    const stalled = describeLiveActivity(
      input({ now: T0 + 64_000, lastDataAt: T0 + 30_000, answerStreaming: true }),
    );
    expect(stalled).toMatchObject({
      tone: "stalled",
      phase: "writing",
      notice: "no data for 34s",
      elapsed: "1m 04s",
      hint: STALLED_HINT,
    });
  });

  it("shows a one-off status notice beside the phase for a few seconds", () => {
    const statusNotice = {
      text: "sleep-inhibitor: `systemd-inhibit` unavailable — this machine may sleep during long turns.",
      at: T0,
    };
    expect(describeLiveActivity(input({ statusNotice, now: T0 + 1_000 }))).toMatchObject({
      phase: "thinking",
      summary: statusNotice.text,
    });
    expect(
      describeLiveActivity(input({ statusNotice, now: T0 + 9_000, lastDataAt: T0 + 8_500 }))
        .summary,
    ).toBeUndefined();
  });

  it("honours injected thresholds", () => {
    expect(
      describeLiveActivity(input({ now: T0 + 600, quietAfterMs: 200, stallAfterMs: 500 })).tone,
    ).toBe("stalled");
  });

  it("keeps a specific pass label as the phase; it waits on a model, so its silence is named too", () => {
    expect(
      describeLiveActivity(input({ statusLabel: "verifying answer grounding", now: T0 + 2_000 })),
    ).toMatchObject({ tone: "working", phase: "verifying answer grounding" });
    expect(
      describeLiveActivity(input({ statusLabel: "verifying answer grounding", now: T0 + 40_000 })),
    ).toMatchObject({
      tone: "stalled",
      phase: "verifying answer grounding",
      notice: "no data for 40s",
    });
  });

  it("a command, a shell, start-up or compaction is not a model call: its silence is not a stall", () => {
    for (const statusLabel of [
      "running /plan",
      "running /plan · step 2 of 5",
      "shell: npm",
      "starting",
      "compacting context",
    ]) {
      const view = describeLiveActivity(input({ statusLabel, now: T0 + 60_000 }));
      expect(view, statusLabel).toMatchObject({ tone: "working", phase: statusLabel });
      expect(view.notice).toBeUndefined();
    }
  });

  it("a quiet model call with no reasoning to show is a wait on the provider, not thinking", () => {
    // Before the quiet note it is thinking; after it, the line says what it waits on.
    expect(describeLiveActivity(input({ now: T0 + 14_000 })).phase).toBe("thinking");
    for (const statusLabel of ["thinking", "working", "running tools", ""]) {
      expect(
        describeLiveActivity(input({ statusLabel, now: T0 + 16_000 })).phase,
        statusLabel,
      ).toBe(WAITING_PHASE);
    }
    // Reasoning on screen, an answer that stopped, or a specific pass keep their own words.
    expect(
      describeLiveActivity(
        input({
          now: T0 + 16_000,
          thinkingText: "**Weighing the options**",
          thinkingStreaming: true,
        }),
      ),
    ).toMatchObject({
      phase: "thinking",
      summary: "Weighing the options",
      notice: "no data for 16s",
    });
    expect(describeLiveActivity(input({ now: T0 + 16_000, answerStreaming: true })).phase).toBe(
      "writing",
    );
    expect(
      describeLiveActivity(input({ statusLabel: "verifying answer grounding", now: T0 + 16_000 }))
        .phase,
    ).toBe("verifying answer grounding");
  });

  it("a mirrored reasoning summary that went stale (the reasoning was cleared at a tool call) is not shown, and still stalls", () => {
    const stale = input({
      statusLabel: "Planning the migration",
      reasoningLabel: "Planning the migration",
      now: T0 + 40_000,
      lastDataAt: T0 + 5_000,
    });
    expect(describeLiveActivity(stale)).toMatchObject({
      tone: "stalled",
      phase: WAITING_PHASE,
      notice: "no data for 35s",
    });
    expect(describeLiveActivity(stale).summary).toBeUndefined();
    expect(
      describeLiveActivity(
        input({
          statusLabel: "Planning the migration",
          reasoningLabel: "Planning the migration",
          answerStreaming: true,
        }),
      ).phase,
    ).toBe("writing");
  });

  it("names a recent failover, then lets it go", () => {
    const failover = { from: "gpt-5", reason: "rate limited", to: "claude-opus-4-8", at: T0 };
    expect(describeLiveActivity(input({ failover, now: T0 + 1_000 }))).toMatchObject({
      tone: "retry",
      summary: "switched to claude-opus-4-8 (gpt-5 rate limited)",
    });
    expect(
      describeLiveActivity(input({ failover, now: T0 + 20_000, lastDataAt: T0 + 19_000 })).summary,
    ).toBeUndefined();
  });
});

describe("plain text only", () => {
  it("nothing a model or a tool sends can drive the terminal through the line", () => {
    const text = lineText({
      thinkingText: "**Plan \u001b[2J\u001b]0;pwned\u0007 now**",
      thinkingStreaming: true,
    });
    expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    expect(text).toContain("thinking · Plan [2J ]0;pwned now");
  });
});

describe("fitLiveActivity", () => {
  const busy = {
    now: T0 + 12_000,
    lastDataAt: T0 + 11_000,
    thinkingText: "**Planning the database migration for the orders table**",
    thinkingStreaming: true,
    outputChars: 4_800,
  };

  it("shows everything at 120 columns", () => {
    expect(lineText(busy)).toBe(
      "thinking · Planning the database migration for the orders table  12s · ~1.2k tokens · esc to interrupt",
    );
  });

  it("at 80 columns drops the counter and clips the summary, keeping phase, time and hint", () => {
    const text = lineText(busy, 80);
    expect(text.startsWith("thinking · Planning the database migration")).toBe(true);
    expect(text).toContain("…");
    expect(text.endsWith("  12s · esc to interrupt")).toBe(true);
    expect(text).not.toContain("tokens");
    expect([...text].length).toBe(77);
  });

  it("at 30 columns keeps the phase and the elapsed time", () => {
    expect(lineText(busy, 30)).toBe("thinking  12s");
  });

  it("drops a summary that cannot keep 12 readable cells", () => {
    expect(lineText(busy, 40)).toBe("thinking  12s · esc to interrupt");
  });

  it("a stall keeps its notice and its way out at 80 columns", () => {
    const text = lineText(
      { now: T0 + 64_000, lastDataAt: T0 + 30_000, answerStreaming: true, outputChars: 9_000 },
      80,
    );
    expect(text).toContain("no data for 34s");
    expect(text).toContain(STALLED_HINT);
    expect([...text].length).toBeLessThanOrEqual(77);
  });

  it("never exceeds the budget from 24 to 120 columns, whatever the state", () => {
    const states: Partial<LiveActivityInput>[] = [
      busy,
      { now: T0 + 64_000, lastDataAt: T0 + 30_000, answerStreaming: true, outputChars: 9_000 },
      {
        now: T0 + 64_000,
        lastDataAt: T0 + 30_000,
        statusLabel: "Model stream stalled; retrying (1/1)…",
      },
      {
        statusLabel: formatTurnRetryStatus({
          retry: 1,
          maxRetries: 2,
          delayMs: 4000,
          reason: "rate limited",
          error: new Error("429"),
        }),
      },
      {
        tools: [{ id: "1", name: "shell", state: "running", detail: "npm test" }],
        oldestToolSince: T0,
        now: T0 + 70_000,
      },
    ];
    for (const state of states) {
      for (let columns = 24; columns <= 120; columns += 8) {
        const text = lineText(state, columns);
        expect([...text].length, `${columns}: ${text}`).toBeLessThanOrEqual(columns - 3);
      }
    }
  });

  it("a stall at 40 columns still says there is no data and how to stop", () => {
    const text = lineText({ now: T0 + 64_000, lastDataAt: T0 + 30_000, answerStreaming: true }, 40);
    expect(text).toContain("no data");
    expect(text).toContain("esc");
  });
});

describe("formatTurnSettle", () => {
  it("says how a busy period ended, without the words the busy line uses", () => {
    expect(
      formatTurnSettle({ outcome: "done", elapsedMs: 12_000, tools: 3, outputChars: 4_800 }),
    ).toBe("✓ done in 12s · 3 tools · ~1.2k tokens");
    expect(formatTurnSettle({ outcome: "done", elapsedMs: 2_000, tools: 0, outputChars: 0 })).toBe(
      "✓ done in 2s",
    );
    expect(
      formatTurnSettle({
        outcome: "failed",
        elapsedMs: 4_000,
        tools: 0,
        outputChars: 0,
        reason: "rate limited",
      }),
    ).toBe("✗ failed after 4s — rate limited");
    expect(
      formatTurnSettle({ outcome: "interrupted", elapsedMs: 9_000, tools: 1, outputChars: 10 }),
    ).toBe("■ interrupted after 9s");
    for (const text of [
      formatTurnSettle({ outcome: "done", elapsedMs: 1, tools: 1, outputChars: 1 }),
      formatTurnSettle({ outcome: "failed", elapsedMs: 1, tools: 0, outputChars: 0 }),
    ]) {
      expect(text).not.toMatch(/working|thinking/i);
    }
  });
});
