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
// Ink hides the cursor for as long as the chat runs.
const CURSOR_SHOW = "\x1b[?25h";
const CURSOR_HIDE = "\x1b[?25l";

export interface TuiSuspendProcess {
  prependOnceListener(event: "SIGCONT", listener: () => void): unknown;
  kill(pid: number, signal: "SIGTSTP"): boolean;
  off?(event: "SIGCONT", listener: () => void): unknown;
}

/**
 * How long a suspend waits for the stop to take hold before it restores the TUI itself. Linux and the
 * BSDs drop SIGTSTP for an orphaned process group (`ssh -t host omega chat`, `tmux new 'omega chat'`,
 * `kitty omega`, PID 1 in `docker run -it`): kill() succeeds, nothing stops and SIGCONT never comes.
 */
export const TUI_SUSPEND_FALLBACK_MS = 250;

export interface SuspendTuiToShellOptions {
  readonly stdout?: TtyControlStream;
  readonly isRawModeSupported: boolean;
  /**
   * The terminal's own switch (`stdin.setRawMode`). The one of Ink's `useStdin` counts who asked for raw mode and
   * leaves the terminal as it is while a key hook is mounted, so after `fg` the chat would get whole lines, not keys.
   */
  readonly setRawMode: (enabled: boolean) => void;
  /** Ink's `useStdout().holdFrames`: nothing is drawn between the two calls, so no frame lands on the shell's screen. */
  readonly holdFrames: (held: boolean) => void;
  readonly fullscreen?: boolean;
  readonly mouseEnabled?: boolean;
  readonly onResume: () => void;
  readonly process?: TuiSuspendProcess;
}

/**
 * A stop the chat did not ask for (`kill -TSTP`, `kill -STOP`) gives it no moment to hand the terminal over. The
 * shell then sets the terminal to whole lines and turns bracketed paste off, and `fg` brings neither back.
 * After any stop, Ctrl-Z too, the window may have another size: the shell got the signal for it, not the chat.
 * Returns what ends this.
 */
export function restoreTuiAfterStop(options: {
  readonly stdout: TtyControlStream & { readonly _refreshSize?: () => void };
  /** The terminal's own switch, as in {@link SuspendTuiToShellOptions.setRawMode}. */
  readonly setRawMode: (enabled: boolean) => void;
  /** False while another program, such as the person's editor, has the terminal. */
  readonly ownsTerminal: () => boolean;
}): () => void {
  const onContinue = (): void => {
    options.stdout._refreshSize?.(); // emits "resize" when the size changed
    if (!options.ownsTerminal()) return;
    // Node skips a mode it believes is set already, so switch it off first.
    options.setRawMode(false);
    options.setRawMode(true);
    writeTtyControlSequence(options.stdout, BRACKETED_PASTE_ENABLE);
  };
  process.on("SIGCONT", onContinue);
  return () => {
    process.off("SIGCONT", onContinue);
  };
}

/** Suspend a raw-mode TUI like a normal POSIX terminal program and restore it after `fg`. */
export function suspendTuiToShell(options: SuspendTuiToShellOptions): boolean {
  const { stdout } = options;
  if (!options.isRawModeSupported || stdout?.isTTY !== true) {
    return false;
  }

  const signalProcess = options.process ?? process;
  let resumed = false;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const onContinue = (): void => {
    if (fallback !== undefined) clearTimeout(fallback);
    fallback = undefined;
    if (resumed) return;
    resumed = true;
    if (options.fullscreen === true) {
      writeTtyControlSequence(stdout, ALT_SCREEN_ENABLE);
    }
    writeTtyControlSequence(stdout, CURSOR_HIDE);
    writeTtyControlSequence(stdout, BRACKETED_PASTE_ENABLE);
    enableKeyboardEnhance(stdout);
    if (options.mouseEnabled === true) {
      writeTtyControlSequence(stdout, MOUSE_ENABLE);
    }
    options.setRawMode(true);
    options.holdFrames(false);
    options.onResume();
  };

  try {
    options.holdFrames(true);
    options.setRawMode(false);
    disableKeyboardEnhance(stdout);
    writeTtyControlSequence(stdout, BRACKETED_PASTE_DISABLE);
    if (options.mouseEnabled === true) {
      writeTtyControlSequence(stdout, MOUSE_DISABLE);
    }
    if (options.fullscreen === true) {
      writeTtyControlSequence(stdout, ALT_SCREEN_DISABLE);
    }
    writeTtyControlSequence(stdout, CURSOR_SHOW);
    // Ahead of Ink's own SIGCONT listener, which paints: the chat must be back on its own screen first, or
    // that frame lands on the shell's.
    signalProcess.prependOnceListener("SIGCONT", onContinue);
    // Stop the whole foreground process group, as the terminal's own Ctrl-Z does: under `npx` the npm
    // parent shares the group, and stopping only omega leaves the shell waiting on a job that runs.
    if (!signalProcess.kill(0, "SIGTSTP")) {
      signalProcess.off?.("SIGCONT", onContinue);
      onContinue();
      return false;
    }
    // A stopped process runs no timers, so this fires only when the stop was dropped (or right after a
    // real resume, where `resumed` makes it a no-op).
    fallback = setTimeout(() => {
      signalProcess.off?.("SIGCONT", onContinue);
      onContinue();
    }, TUI_SUSPEND_FALLBACK_MS);
    return true;
  } catch {
    signalProcess.off?.("SIGCONT", onContinue);
    onContinue();
    return false;
  }
}
