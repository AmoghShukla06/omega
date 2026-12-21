import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { WorkingIndicator, type LiveActivitySource } from "./WorkingIndicator.js";
import { defaultTuiTheme, plainTuiTheme, TUI_SPINNER_FRAMES } from "../theme.js";
import { formatTurnRetryStatus } from "../turn-retry.js";
import { STILL_ACTIVITY_GLYPH } from "../live-activity.js";

describe("WorkingIndicator", () => {
  it("shows a spinner frame, the label, elapsed seconds, and the interrupt hint", () => {
    const { lastFrame } = render(<WorkingIndicator theme={defaultTuiTheme} label="thinking" />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain(TUI_SPINNER_FRAMES[0]); // deterministic first frame
    expect(frame).toContain("thinking");
    expect(frame).toContain("0s");
    expect(frame).toContain("esc to interrupt");
  });

  it("defaults the label to 'working'", () => {
    const { lastFrame } = render(<WorkingIndicator theme={defaultTuiTheme} />);
    expect(lastFrame() ?? "").toContain("working");
  });
});

describe("WorkingIndicator elapsed clock at /motion off", () => {
  // `off` stops decoration, not information: the working line used to read "0s · esc to interrupt"
  // for the whole turn, so every long turn looked hung.
  it("keeps counting (calmly) with motion off, behind a still dot instead of a frozen spinner frame", async () => {
    vi.useFakeTimers();
    try {
      const { lastFrame } = render(<WorkingIndicator theme={defaultTuiTheme} label="thinking" motion="off" />);
      expect(lastFrame() ?? "").toContain("0s");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lastFrame() ?? "").toContain("10s");
      expect(lastFrame() ?? "").toContain(STILL_ACTIVITY_GLYPH);
      expect(lastFrame() ?? "").not.toContain(TUI_SPINNER_FRAMES[0]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("WorkingIndicator as the live activity line", () => {
  const base = (over: Partial<LiveActivitySource> = {}): LiveActivitySource => ({
    busySince: Date.now(),
    lastDataAt: Date.now(),
    statusLabel: "thinking",
    labelSince: Date.now(),
    tools: [],
    answerStreaming: false,
    outputChars: 0,
    ...over,
  });

  it("animates at no more than 10 frames a second", async () => {
    vi.useFakeTimers();
    try {
      const { lastFrame } = render(<WorkingIndicator theme={defaultTuiTheme} activity={() => base()} />);
      const seen = new Set<string>();
      for (let i = 0; i < 10; i += 1) {
        await vi.advanceTimersByTimeAsync(50);
        seen.add((lastFrame() ?? "").trim().charAt(0));
      }
      // 500 ms at 100 ms a frame: five distinct frames at most (plus the first).
      expect(seen.size).toBeLessThanOrEqual(6);
      expect(seen.size).toBeGreaterThanOrEqual(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the reasoning summary while thinking, and a token estimate once output streams", () => {
    const { lastFrame } = render(
      <WorkingIndicator theme={defaultTuiTheme} columns={120} activity={() => base({ thinkingText: "**Planning the migration**", thinkingStreaming: true, outputChars: 4_800 })} />,
    );
    expect(lastFrame() ?? "").toContain("thinking · Planning the migration");
    expect(lastFrame() ?? "").toContain("~1.2k tokens");
  });

  it("names the tools that run", () => {
    const { lastFrame } = render(
      <WorkingIndicator theme={defaultTuiTheme} activity={() => base({ tools: [{ id: "1", name: "read_file", state: "running" }, { id: "2", name: "read_file", state: "running" }, { id: "3", name: "file_read", state: "running" }] })} />,
    );
    expect(lastFrame() ?? "").toContain("reading 3 files");
  });

  it("counts a retry down behind a still ↻", async () => {
    vi.useFakeTimers();
    try {
      const at = Date.now();
      const label = formatTurnRetryStatus({ retry: 1, maxRetries: 2, delayMs: 4_000, reason: "rate limited", error: new Error("429") });
      const { lastFrame } = render(<WorkingIndicator theme={defaultTuiTheme} columns={100} activity={() => base({ statusLabel: label, labelSince: at, busySince: at })} />);
      expect(lastFrame() ?? "").toContain("↻ retrying in 4s · rate limited · attempt 1 of 2");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(lastFrame() ?? "").toContain("retrying in 2s");
      expect(lastFrame() ?? "").toContain("esc to cancel");
    } finally {
      vi.useRealTimers();
    }
  });

  it("over a silent stream: a calm note, then a still ! with the way out", async () => {
    vi.useFakeTimers();
    try {
      const at = Date.now();
      const { lastFrame } = render(<WorkingIndicator theme={defaultTuiTheme} activity={() => base({ busySince: at, lastDataAt: at, labelSince: at })} />);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(lastFrame() ?? "").toContain("no data for 16s");
      expect(lastFrame() ?? "").toContain("esc to interrupt");
      await vi.advanceTimersByTimeAsync(15_000);
      const frame = lastFrame() ?? "";
      expect(frame.trim().startsWith("!")).toBe(true);
      expect(frame).toContain("no data for 31s");
      expect(frame).toContain("esc to stop · ↑ to resend");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fits one row at 40 columns", () => {
    const { lastFrame } = render(
      <WorkingIndicator theme={defaultTuiTheme} columns={40} activity={() => base({ thinkingText: "**A rather long reasoning summary that will not fit**", thinkingStreaming: true, outputChars: 50_000 })} />,
    );
    const rows = (lastFrame() ?? "").split("\n").filter((row) => row.trim().length > 0);
    expect(rows).toHaveLength(1);
    expect([...rows[0]!].length).toBeLessThanOrEqual(40);
  });

  it("carries its meaning in glyphs and words under NO_COLOR (the plain theme)", () => {
    // One fixed instant: read inside the source, `Date.now()` could pass the line's mount time and show 34s.
    vi.useFakeTimers();
    try {
      const at = Date.now();
      const { lastFrame } = render(
        <WorkingIndicator theme={plainTuiTheme} motion="off" activity={() => base({ busySince: at - 40_000, lastDataAt: at - 35_000 })} />,
      );
      const frame = lastFrame() ?? "";
      expect(frame).toContain("!");
      expect(frame).toContain("no data for 35s");
      expect(frame).not.toMatch(/\u001b\[3[0-9];|\u001b\[38;/); // no colour codes
    } finally {
      vi.useRealTimers();
    }
  });
});
