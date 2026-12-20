import { afterEach, describe, expect, it, vi } from "vitest";
import {
  disableKeyboardEnhance,
  enableKeyboardEnhance,
  type TtyControlStream,
} from "./terminal-input.js";
import { suspendTuiToShell, type TuiSuspendProcess } from "./suspend-to-shell.js";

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
      pid: 42,
      once: vi.fn((_event, listener) => {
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
        fullscreen: true,
        mouseEnabled: true,
        onResume,
        process: signalProcess,
      }),
    ).toBe(true);

    expect(setRawMode).toHaveBeenNthCalledWith(1, false);
    expect(signalProcess.kill).toHaveBeenCalledWith(42, "SIGTSTP");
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

  it("does nothing when raw TTY suspension is unavailable", () => {
    const setRawMode = vi.fn();
    const signalProcess: TuiSuspendProcess = {
      pid: 42,
      once: vi.fn(),
      kill: vi.fn(() => true),
    };

    expect(
      suspendTuiToShell({
        stdout: { isTTY: false, write: vi.fn() },
        isRawModeSupported: false,
        setRawMode,
        onResume: vi.fn(),
        process: signalProcess,
      }),
    ).toBe(false);
    expect(setRawMode).not.toHaveBeenCalled();
    expect(signalProcess.kill).not.toHaveBeenCalled();
  });
});
