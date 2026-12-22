/** How long a second signal waits for the cancelled work to end. A tool's command that ignores SIGTERM is killed after 1.5 s. */
const SECOND_SIGNAL_END_MS = 2_000;

/** What a second SIGINT or SIGTERM does while a command stops. */
export interface SecondSignal {
  /** Fires on the second signal: cancel everything that is still running. */
  readonly now: AbortSignal;
  /** The command has stopped, so no second signal is expected any more. */
  finished(): void;
}

/**
 * From here a second SIGINT or SIGTERM ends the process by that signal, as soon as nothing keeps it running and
 * after 2 seconds at the latest. Not straight away: the commands its tools run lead their own process groups, so
 * they would outlive it. Cancelling the work ends them first.
 */
export function endOnSecondSignal(): SecondSignal {
  const controller = new AbortController();
  const finished = (): void => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    finished();
    const end = (): void => void process.kill(process.pid, signal);
    process.once("beforeExit", end);
    setTimeout(end, SECOND_SIGNAL_END_MS).unref();
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return { now: controller.signal, finished };
}
