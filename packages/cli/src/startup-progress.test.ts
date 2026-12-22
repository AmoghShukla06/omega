import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatStartupProgressLine,
  paintStartupProgress,
  shouldShowStartupProgress,
  startStartupProgress,
  stopStartupProgress
} from "./startup-progress.js";

const CLEAR_LINE = "\r\u001B[2K";

function captureStderr(): { readonly writes: string[]; restore: () => void } {
  const writes: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return { writes, restore: () => { process.stderr.write = original as typeof process.stderr.write; } };
}

describe("startup progress line", () => {
  it("reports elapsed seconds in tenths, so the figure changes on every tick", () => {
    expect(formatStartupProgressLine(0)).toBe("  starting Omega… 0.0s");
    expect(formatStartupProgressLine(1234)).toBe("  starting Omega… 1.2s");
    expect(formatStartupProgressLine(3400)).toBe("  starting Omega… 3.4s");
    // A clock that appears to run backwards is reported as zero, never as a negative age.
    expect(formatStartupProgressLine(-50)).toBe("  starting Omega… 0.0s");
  });
});

describe("when the indicator is shown at all", () => {
  const base = {
    argv: ["node", "/x/omega", "chat", "--backend", "echo"],
    env: {} as Record<string, string | undefined>,
    stdoutIsTty: true,
    stderrIsTty: true
  };

  it("shows for an interactive chat on a real terminal", () => {
    expect(shouldShowStartupProgress(base)).toBe(true);
  });

  it("never writes into output something else is reading", () => {
    // Piped or redirected: a progress line would land in the file or the pipe.
    expect(shouldShowStartupProgress({ ...base, stdoutIsTty: false })).toBe(false);
    expect(shouldShowStartupProgress({ ...base, stderrIsTty: false })).toBe(false);
    // A receipt a machine parses, and a help screen a pager renders.
    expect(shouldShowStartupProgress({ ...base, argv: [...base.argv, "--json"] })).toBe(false);
    expect(shouldShowStartupProgress({ ...base, argv: ["node", "/x/omega", "chat", "--help"] })).toBe(false);
    expect(shouldShowStartupProgress({ ...base, argv: ["node", "/x/omega", "chat", "-h"] })).toBe(false);
  });

  it("is scoped to chat, and can be turned off", () => {
    expect(shouldShowStartupProgress({ ...base, argv: ["node", "/x/omega", "memory", "list"] })).toBe(false);
    expect(shouldShowStartupProgress({ ...base, argv: ["node", "/x/omega"] })).toBe(false);
    expect(shouldShowStartupProgress({ ...base, env: { OMEGA_STARTUP_PROGRESS: "0" } })).toBe(false);
  });
});

describe("the indicator's lifecycle", () => {
  let stderr: { readonly writes: string[]; restore: () => void };

  beforeEach(() => {
    vi.useFakeTimers();
    stderr = captureStderr();
  });

  afterEach(() => {
    stopStartupProgress();
    stderr.restore();
    vi.useRealTimers();
  });

  it("paints words immediately and a climbing figure once the event loop is alive", () => {
    // The loader does not yield, so the first paint cannot carry a number that would then sit
    // frozen. It carries words; the figure arrives with the first tick, already showing the true
    // time since process launch.
    const launchedAt = Date.now() - 500;
    startStartupProgress(launchedAt);
    expect(stderr.writes).toEqual([`${CLEAR_LINE}  starting Omega…`]);

    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(100);
    const figures = stderr.writes.slice(1).map((write) => write.replace(CLEAR_LINE, ""));
    expect(figures).toEqual(["  starting Omega… 0.6s", "  starting Omega… 0.7s"]);
    // Increasing, and back-dated to launch rather than to this call.
    expect(figures[1]! > figures[0]!).toBe(true);
  });

  // GATE-CT-014 — the interval cannot reach the screen during module loading: measured, a timer
  // armed beforehand records zero ticks across the whole phase, and splitting the load into three
  // dynamic imports does not wake it either. The figure the operator actually sees is written
  // synchronously at the chunk boundaries, which is the only moment the bootstrap is on the stack.
  it("paints a rising figure synchronously, without waiting for a tick", () => {
    const launchedAt = Date.now() - 300;
    startStartupProgress(launchedAt);
    expect(stderr.writes).toEqual([`${CLEAR_LINE}  starting Omega…`]);

    paintStartupProgress();
    vi.setSystemTime(Date.now() + 200);
    paintStartupProgress();

    const figures = stderr.writes.slice(1).map((write) => write.replace(CLEAR_LINE, ""));
    expect(figures).toEqual(["  starting Omega… 0.3s", "  starting Omega… 0.5s"]);
    // No timer was involved: the clock advanced but no interval callback ran.
    expect(stderr.writes).toHaveLength(3);
  });

  it("writes past a stderr wrapper installed after it started, so a held-back tail cannot strand half an erase", () => {
    // The bin's secret masker wraps stderr after this module has spoken, and it holds back the last
    // bytes of each write. Through it, the final "\r\u001b[2K" left "\r\u001b[" on the terminal at
    // start and printed a bare "2K" after the TUI exited.
    startStartupProgress(Date.now());
    const wrapped = process.stderr.write;
    const late: string[] = [];
    process.stderr.write = ((chunk: unknown) => {
      late.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      paintStartupProgress();
      stopStartupProgress();
    } finally {
      process.stderr.write = wrapped;
    }
    expect(late).toEqual([]);
    expect(stderr.writes.at(-1)).toBe(CLEAR_LINE);
  });

  it("erases its line before another stderr line, so a launch notice is not glued to the figure", () => {
    startStartupProgress(Date.now() - 700);
    vi.advanceTimersByTime(100);
    process.stderr.write("omega chat did not start: --learning takes on or off.\n");
    vi.advanceTimersByTime(300);
    expect(stderr.writes.slice(-2)).toEqual([CLEAR_LINE, "omega chat did not start: --learning takes on or off.\n"]);
  });

  it("paints nothing when the indicator is not running, so callers need no guard", () => {
    paintStartupProgress();
    expect(stderr.writes).toEqual([]);
  });

  it("erases its own line and restores stdout when it stops", () => {
    const original = process.stdout.write;
    startStartupProgress(Date.now());
    expect(process.stdout.write).not.toBe(original);

    stopStartupProgress();
    expect(stderr.writes.at(-1)).toBe(CLEAR_LINE);
    expect(process.stdout.write).toBe(original);

    // Nothing repaints after the stop, so no frame can carry a stale figure.
    const settled = stderr.writes.length;
    vi.advanceTimersByTime(1000);
    expect(stderr.writes.length).toBe(settled);
  });

  it("stands down the moment anything else writes to stdout", () => {
    startStartupProgress(Date.now());
    const originalStdout = process.stdout.write;
    process.stdout.write("the first real output\n");
    expect(process.stdout.write).not.toBe(originalStdout);
    expect(stderr.writes.at(-1)).toBe(CLEAR_LINE);
  });

  it("is idempotent in both directions", () => {
    startStartupProgress(Date.now());
    const afterFirstStart = stderr.writes.length;
    startStartupProgress(Date.now());
    expect(stderr.writes.length).toBe(afterFirstStart);

    stopStartupProgress();
    const afterFirstStop = stderr.writes.length;
    stopStartupProgress();
    expect(stderr.writes.length).toBe(afterFirstStop);
  });
});
