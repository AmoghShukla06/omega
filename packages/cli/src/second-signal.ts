import type { SandboxRunCommand } from "@omega/core";

/** How long a second signal waits for the commands to end. One that ignores SIGTERM is killed after 1.5 s. */
const SECOND_SIGNAL_END_MS = 2_000;
/** How often the process groups of the commands are checked for processes. */
const GROUP_CHECK_MS = 1_000;
/** The field of a run command whose function the local sandbox tells what it started. */
const SPAWN_OBSERVER: unique symbol = Symbol.for("omega.sandbox.spawn-observer");
type ObservedCommand = SandboxRunCommand & {
  readonly [SPAWN_OBSERVER]?: (spawn: { readonly pid?: number }) => void;
};

/** What a second SIGINT or SIGTERM does while a server stops. */
export interface SecondSignal {
  /**
   * Runs one command of a tool, which gives `started` the id of the process group it leads (see `tellGroup`). Work
   * that starts no such group counts as running until it ends.
   */
  readonly command: <T>(run: (started: (group: number) => void) => Promise<T>) => Promise<T>;
  /** Fires on a second signal that came while something ran: cancel everything. */
  readonly now: AbortSignal;
  /** The first signal has arrived. */
  stopping(): void;
  /** The server has stopped. */
  stopped(): void;
}

/** `command`, which also gives `started` the id of its process group. Windows has none. */
export function tellGroup(
  command: ObservedCommand,
  started: (group: number) => void,
): ObservedCommand {
  if (process.platform === "win32") return command;
  const other = Object.hasOwn(command, SPAWN_OBSERVER) ? command[SPAWN_OBSERVER] : undefined;
  return {
    ...command,
    [SPAWN_OBSERVER]: (spawn) => {
      if (spawn.pid !== undefined) started(spawn.pid);
      other?.(spawn);
    },
  };
}

/** Signals a process group. False when it has no process that this one may signal. */
function signalGroup(group: number, signal: "SIGKILL" | 0): boolean {
  try {
    return process.kill(-group, signal);
  } catch {
    return false;
  }
}

/**
 * A second signal ends the process by the system's own action, which works however busy the process is. It is handled
 * here only while a process that a tool's command started is still there: a command leads its own process group, so it
 * would outlive this process. `now` cancels the commands. Once they have ended, after `limitMs` at the latest, or on a
 * third signal, `leave` runs, whatever is left in their groups is killed, and the process ends by the second signal.
 * Work that blocks the process, such as an earlier command's large output, delays that.
 */
export function createSecondSignal(
  limitMs = SECOND_SIGNAL_END_MS,
  leave?: () => void,
): SecondSignal {
  const controller = new AbortController();
  /** The groups that still have a process, also those of commands that have ended. */
  const groups = new Set<number>();
  let commands = 0;
  let withoutGroup = 0;
  let stopping = false;
  let end: (() => void) | undefined;
  let handled = false;
  let check: NodeJS.Timeout | undefined;
  const handle = (needed: boolean): void => {
    if (needed === handled) return;
    handled = needed;
    for (const name of ["SIGINT", "SIGTERM"] as const)
      if (needed) process.on(name, onSignal);
      else process.off(name, onSignal);
  };
  const update = (): void => {
    for (const group of groups) if (!signalGroup(group, 0)) groups.delete(group);
    // Checked until none is left: the system may give the id of a group that has ended to another process.
    if (groups.size > 0) check ??= setInterval(update, GROUP_CHECK_MS).unref();
    else {
      clearInterval(check);
      check = undefined;
    }
    handle(stopping && (groups.size > 0 || withoutGroup > 0));
    if (commands === 0 || (groups.size === 0 && withoutGroup === 0)) end?.();
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (end !== undefined) return end();
    const limit = setTimeout(() => end?.(), limitMs).unref();
    end = () => {
      clearTimeout(limit);
      leave?.();
      for (const group of groups) signalGroup(group, "SIGKILL");
      groups.clear();
      handle(false);
      process.kill(process.pid, signal); // process 1 of a container outlives it, and then stops in the usual way
    };
    controller.abort();
    update();
  };
  return {
    now: controller.signal,
    async command(run) {
      commands += 1;
      withoutGroup += 1;
      let own: number | undefined;
      update();
      try {
        return await run((group) => {
          if (own === undefined) withoutGroup -= 1;
          own = group;
          groups.add(group);
          update();
        });
      } finally {
        commands -= 1;
        if (own === undefined) withoutGroup -= 1;
        else if (process.env.OMEGA_KEEP_CONTAINER_SERVICES === "1") groups.delete(own);
        update(); // before the command's output is worked through, which can take seconds
      }
    },
    stopping() {
      stopping = true;
      update();
    },
    stopped: update,
  };
}
