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
 * `now` cancels it first. The process then ends by that signal, once no command is left and after 2 seconds at the
 * latest. Work that blocks the process, such as an earlier command's large output, delays both.
 */
export function createSecondSignal(limitMs = SECOND_SIGNAL_END_MS): SecondSignal {
  const controller = new AbortController();
  let commands = 0;
  let stopping = false;
  let end: (() => void) | undefined;
  let handled = false;
  const update = (): void => {
    const handle = stopping && commands > 0 && end === undefined;
    if (handle === handled) return;
    handled = handle;
    for (const name of ["SIGINT", "SIGTERM"] as const)
      if (handle) process.on(name, onSignal);
      else process.off(name, onSignal);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    const limit = setTimeout(() => end?.(), limitMs).unref();
    end = () => {
      clearTimeout(limit); // process 1 of a container outlives its own signal, and then stops in the usual way
      process.kill(process.pid, signal);
    };
    update();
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
