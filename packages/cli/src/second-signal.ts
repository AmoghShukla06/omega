/** How long a second signal waits for the commands to end. One that ignores SIGTERM is killed after 1.5 s. */
const SECOND_SIGNAL_END_MS = 2_000;

/** What a second SIGINT or SIGTERM does while a server stops. */
export interface SecondSignal {
  /** Runs one command of a tool. */
  readonly command: <T>(run: () => Promise<T>) => Promise<T>;
  /** Fires on a second signal that came while a command ran: cancel everything. */
  readonly now: AbortSignal;
  /** The first signal has arrived. */
  stopping(): void;
  /** The server has stopped. */
  stopped(): void;
}

/**
 * A second signal ends the process by the system's own action, which works however busy the process is. Only while
 * a tool's command runs is it handled here: a command leads its own process group and would outlive the process, so
 * `now` cancels it first. The process then ends by that signal, once no command is left, after `limitMs` at the latest,
 * or on a third signal. `leave` runs just before. Work that blocks the process, such as an earlier command's large
 * output, delays all of it.
 */
export function createSecondSignal(
  limitMs = SECOND_SIGNAL_END_MS,
  leave?: () => void,
): SecondSignal {
  const controller = new AbortController();
  let commands = 0;
  let stopping = false;
  let end: (() => void) | undefined;
  let handled = false;
  const handle = (needed: boolean): void => {
    if (needed === handled) return;
    handled = needed;
    for (const name of ["SIGINT", "SIGTERM"] as const)
      if (needed) process.on(name, onSignal);
      else process.off(name, onSignal);
  };
  const update = (): void => handle(stopping && commands > 0);
  const onSignal = (signal: NodeJS.Signals): void => {
    if (end !== undefined) return end();
    const limit = setTimeout(() => end?.(), limitMs).unref();
    end = () => {
      clearTimeout(limit);
      leave?.();
      handle(false);
      process.kill(process.pid, signal); // process 1 of a container outlives it, and then stops in the usual way
    };
    controller.abort();
  };
  return {
    now: controller.signal,
    async command(run) {
      commands += 1;
      update();
      try {
        return await run();
      } finally {
        commands -= 1;
        update();
        if (commands === 0) end?.(); // before the command's output is worked through, which can take seconds
      }
    },
    stopping() {
      stopping = true;
      update();
    },
    stopped() {
      if (commands === 0) end?.();
    },
  };
}
