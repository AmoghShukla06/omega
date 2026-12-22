import { useEffect, useRef } from "react";
import { useStdin } from "ink";
import { createTerminalInputGuard, installTerminalInputGuard, type GuardableEmitter, type TerminalInputGuard } from "./terminal-input-guard.js";

export interface TerminalInputGuardHookOptions {
  /** A second Ctrl-C inside this window exits, whatever overlay or turn is active. */
  readonly exitWindowMs: number;
  /** The exit itself (the App passes `controller.stop`). */
  readonly onExit: () => void;
  /** A first Ctrl-C was seen (it still reaches the active handlers). */
  readonly onArmed?: () => void;
  /** A key handler threw; the key was dropped for that handler and the session kept running. */
  readonly onListenerError?: (error: unknown) => void;
  /** An SGR mouse report; return true to consume it (see TerminalInputGuardOptions.onMouse). */
  readonly onMouse?: (event: string) => boolean;
  /** Would Alt+`ch` act right now? False splits a merged ESC + `ch` into Esc then `ch` (rule 6). */
  readonly metaChordIsLive?: (ch: string) => boolean;
}

/** What the App can ask of the installed guard. */
export interface TerminalInputGuardHandle {
  /** See {@link TerminalInputGuard.disarm}: the Ctrl-C just seen did something else, so it arms nothing. */
  readonly disarmCtrlCExit: () => void;
}

/**
 * Mount the {@link createTerminalInputGuard} in front of Ink's stdin emitter for the life of the app.
 * The callbacks are read through a ref, so the guard is installed exactly once and always calls the
 * latest closures (the exit and hint paths close over App state that changes every render).
 */
export function useTerminalInputGuard(options: TerminalInputGuardHookOptions): TerminalInputGuardHandle {
  const { internal_eventEmitter: emitter } = useStdin();
  const latest = useRef(options);
  latest.current = options;
  const installed = useRef<TerminalInputGuard | undefined>(undefined);
  const handle = useRef<TerminalInputGuardHandle>({ disarmCtrlCExit: () => installed.current?.disarm() });
  useEffect(() => {
    if (emitter === undefined) {
      return;
    }
    const guard = createTerminalInputGuard({
      exitWindowMs: latest.current.exitWindowMs,
      onExit: () => latest.current.onExit(),
      onArmed: () => latest.current.onArmed?.(),
      onMouse: (event) => latest.current.onMouse?.(event) === true,
      metaChordIsLive: (ch) => latest.current.metaChordIsLive?.(ch) ?? true,
    });
    installed.current = guard;
    const uninstall = installTerminalInputGuard(emitter as unknown as GuardableEmitter, guard, (error) => {
      try {
        latest.current.onListenerError?.(error);
      } catch {
        // The reporter must never become the next failure on the input path.
      }
    });
    return () => {
      if (installed.current === guard) { installed.current = undefined; }
      uninstall();
    };
  }, [emitter]);
  return handle.current;
}
