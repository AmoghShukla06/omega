import { afterEach, describe, expect, it, vi } from "vitest";
import {
  disableKeyboardEnhance,
  enableKeyboardEnhance,
  type TtyControlStream,
} from "./terminal-input.js";
import {
  TUI_SUSPEND_FALLBACK_MS,
  suspendTuiToShell,
  type TuiSuspendProcess,
} from "./suspend-to-shell.js";

const output: TtyControlStream & { readonly writes: string[] } = {
  isTTY: true,
  writes: [],
  write(value) {
    this.writes.push(value);
  },
};

afterEach(() => {
  output.writes.length = 0;
  disableKeyboardEnhance(output);
});

describe("suspendTuiToShell", () => {
  it("restores terminal modes and redraws after SIGCONT", () => {
    let onContinue: (() => void) | undefined;
    const signalProcess: TuiSuspendProcess = {
      prependOnceListener: vi.fn((_event, listener) => {
        onContinue = listener;
      }),
      kill: vi.fn(() => true),
      off: vi.fn(),
    };
    const setRawMode = vi.fn();
    const onResume = vi.fn();
    // Make the test match a live TUI, which enabled this terminal mode at mount.
    enableKeyboardEnhance(output);
    output.writes.length = 0;

    expect(
      suspendTuiToShell({
        stdout: output,
        isRawModeSupported: true,
        setRawMode,
        holdFrames: vi.fn(),
        fullscreen: true,
        mouseEnabled: true,
        onResume,
        process: signalProcess,
      }),
    ).toBe(true);

    expect(setRawMode).toHaveBeenNthCalledWith(1, false);
    // Process id 0 is the caller's whole process group, as a terminal's Ctrl-Z stops it.
    expect(signalProcess.kill).toHaveBeenCalledWith(0, "SIGTSTP");
    expect(output.writes.join("")).toContain("\x1b[?1049l");
    expect(onResume).not.toHaveBeenCalled();

    onContinue!();
    expect(setRawMode).toHaveBeenNthCalledWith(2, true);
    expect(output.writes.join("")).toContain("\x1b[?1049h");
    expect(output.writes.join("")).toContain("\x1b[?2004h");
    expect(onResume).toHaveBeenCalledTimes(1);

    onContinue!();
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("restores the TUI itself when the stop is dropped and SIGCONT never comes", () => {
    vi.useFakeTimers();
    try {
      const signalProcess: TuiSuspendProcess = {
        prependOnceListener: vi.fn(),
        kill: vi.fn(() => true),
        off: vi.fn(),
      };
      const setRawMode = vi.fn();
      const onResume = vi.fn();
      expect(
        suspendTuiToShell({
          stdout: output,
          isRawModeSupported: true,
          setRawMode,
          holdFrames: vi.fn(),
          fullscreen: true,
          onResume,
          process: signalProcess,
        }),
      ).toBe(true);
      expect(onResume).not.toHaveBeenCalled();
      vi.advanceTimersByTime(TUI_SUSPEND_FALLBACK_MS);
      expect(signalProcess.off).toHaveBeenCalledWith("SIGCONT", expect.any(Function));
      expect(setRawMode).toHaveBeenLastCalledWith(true);
      expect(output.writes.join("")).toContain("\x1b[?1049h");
      expect(output.writes.join("")).toContain("\x1b[?2004h");
      expect(onResume).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a real resume clears the fallback, so the TUI is restored once", () => {
    vi.useFakeTimers();
    try {
      let onContinue: (() => void) | undefined;
      const signalProcess: TuiSuspendProcess = {
        prependOnceListener: vi.fn((_event, listener) => {
          onContinue = listener;
        }),
        kill: vi.fn(() => true),
        off: vi.fn(),
      };
      const onResume = vi.fn();
      suspendTuiToShell({
        stdout: output,
        isRawModeSupported: true,
        setRawMode: vi.fn(),
        holdFrames: vi.fn(),
        onResume,
        process: signalProcess,
      });
      onContinue!();
      vi.advanceTimersByTime(TUI_SUSPEND_FALLBACK_MS * 4);
      expect(onResume).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does nothing when raw TTY suspension is unavailable", () => {
    const setRawMode = vi.fn();
    const signalProcess: TuiSuspendProcess = {
      prependOnceListener: vi.fn(),
      kill: vi.fn(() => true),
    };

    expect(
      suspendTuiToShell({
        stdout: { isTTY: false, write: vi.fn() },
        isRawModeSupported: false,
        setRawMode,
        holdFrames: vi.fn(),
        onResume: vi.fn(),
        process: signalProcess,
      }),
    ).toBe(false);
    expect(setRawMode).not.toHaveBeenCalled();
    expect(signalProcess.kill).not.toHaveBeenCalled();
  });
});
