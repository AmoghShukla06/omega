import { MOUSE_ENABLE, MOUSE_DISABLE } from "./mouse.js";
import {
  disableKeyboardEnhance,
  enableKeyboardEnhance,
  writeTtyControlSequence,
  type TtyControlStream,
} from "./terminal-input.js";

const BRACKETED_PASTE_ENABLE = "\x1b[?2004h";
const BRACKETED_PASTE_DISABLE = "\x1b[?2004l";
const ALT_SCREEN_ENABLE = "\x1b[?1049h";
const ALT_SCREEN_DISABLE = "\x1b[?1049l";

export interface TuiSuspendProcess {
  readonly pid: number;
  once(event: "SIGCONT", listener: () => void): unknown;
  kill(pid: number, signal: "SIGTSTP"): boolean;
  off?(event: "SIGCONT", listener: () => void): unknown;
}

export interface SuspendTuiToShellOptions {
  readonly stdout?: TtyControlStream;
  readonly isRawModeSupported: boolean;
  readonly setRawMode: (enabled: boolean) => void;
  readonly fullscreen?: boolean;
  readonly mouseEnabled?: boolean;
  readonly onResume: () => void;
  readonly process?: TuiSuspendProcess;
}

/** Suspend a raw-mode TUI like a normal POSIX terminal program and restore it after `fg`. */
export function suspendTuiToShell(options: SuspendTuiToShellOptions): boolean {
  const { stdout } = options;
  if (!options.isRawModeSupported || stdout?.isTTY !== true) {
    return false;
  }

  const signalProcess = options.process ?? process;
  let resumed = false;
  const onContinue = (): void => {
    if (resumed) return;
    resumed = true;
    if (options.fullscreen === true) {
      writeTtyControlSequence(stdout, ALT_SCREEN_ENABLE);
    }
    writeTtyControlSequence(stdout, BRACKETED_PASTE_ENABLE);
    enableKeyboardEnhance(stdout);
    if (options.mouseEnabled === true) {
      writeTtyControlSequence(stdout, MOUSE_ENABLE);
    }
    options.setRawMode(true);
    options.onResume();
  };

  try {
    options.setRawMode(false);
    disableKeyboardEnhance(stdout);
    writeTtyControlSequence(stdout, BRACKETED_PASTE_DISABLE);
    if (options.mouseEnabled === true) {
      writeTtyControlSequence(stdout, MOUSE_DISABLE);
    }
    if (options.fullscreen === true) {
      writeTtyControlSequence(stdout, ALT_SCREEN_DISABLE);
    }
    signalProcess.once("SIGCONT", onContinue);
    if (!signalProcess.kill(signalProcess.pid, "SIGTSTP")) {
      signalProcess.off?.("SIGCONT", onContinue);
      onContinue();
      return false;
    }
    return true;
  } catch {
    signalProcess.off?.("SIGCONT", onContinue);
    onContinue();
    return false;
  }
}
