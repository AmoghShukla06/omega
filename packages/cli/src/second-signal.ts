import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { SandboxRunCommand } from "@omega/core";

/** How long a second signal waits for the commands to end. One that ignores SIGTERM is killed after 1.5 s. */
const SECOND_SIGNAL_END_MS = 2_000;
/** How often the process groups of the commands are checked for processes. */
const GROUP_CHECK_MS = 1_000;
/** A turn of the event loop that takes longer can have had a signal arrive that it did not see. */
const SHORT_TURN_MS = 5;
/** The field of a run command whose function the local sandbox tells what it started. */
const SPAWN_OBSERVER: unique symbol = Symbol.for("omega.sandbox.spawn-observer");
type ObservedCommand = SandboxRunCommand & {
  readonly [SPAWN_OBSERVER]?: (spawn: { readonly pid?: number; readonly exited?: true }) => void;
};

/** What a second SIGINT or SIGTERM does while a server stops. */
export interface SecondSignal {
  /**
   * Runs one command of a tool, which gives `started` the id of the process group it leads, and calls what that
   * returns as soon as its first process has ended (see `tellGroup`). Work that starts no such group counts as running
   * until it ends.
   */
  readonly command: <T>(run: (started: (group: number) => () => void) => Promise<T>) => Promise<T>;
  /** Fires on a second signal that came while something ran: cancel everything. */
  readonly now: AbortSignal;
  /** The first signal has arrived. */
  stopping(): void;
  /** The server has stopped. */
  stopped(): void;
}

/** `command`, which also tells `started` about its process group. Windows has none. */
export function tellGroup(
  command: ObservedCommand,
  started: (group: number) => () => void,
): ObservedCommand {
  if (process.platform === "win32") return command;
  const other = Object.hasOwn(command, SPAWN_OBSERVER) ? command[SPAWN_OBSERVER] : undefined;
  let ended: (() => void) | undefined;
  return {
    ...command,
    [SPAWN_OBSERVER]: (spawn) => {
      if (spawn.pid !== undefined) ended = started(spawn.pid);
      if (spawn.exited) ended?.();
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

/** The variable core's local sandbox gives its commands, with a random value for each sandbox. */
const SANDBOX_VARIABLE = "_OMEGA_SBX_REAP_ID=";

/** The processes of this machine by id. The system can give an id to a new process, but not with the same start time. */
type Processes = ReadonlyMap<number, { readonly group: number; readonly start: string }>;

/** What `createSecondSignal` asks the system. Tests replace it. */
export interface SecondSignalHost {
  /** Every process, or only the one with this id. Undefined when they cannot be read. */
  processes(only?: number): Processes | undefined;
  /** Which sandbox started this process, or what started it. Undefined when that is unknown, as always on macOS. */
  sandboxOf(id: number): string | undefined;
  /** Whether the services that commands start are to be left running. */
  keepsServices(): boolean;
}

const HOST: SecondSignalHost = {
  processes(only) {
    const found = new Map<number, { group: number; start: string }>();
    try {
      if (process.platform === "linux") {
        for (const name of only === undefined ? readdirSync("/proc") : [String(only)]) {
          if (!Number.isInteger(Number(name))) continue;
          try {
            const stat = readFileSync(`/proc/${name}/stat`, "utf8");
            const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // the name can hold anything
            found.set(Number(name), { group: Number(fields[2]), start: fields[19]! });
          } catch {
            // It has ended.
          }
        }
      } else {
        const which = only === undefined ? ["-ax"] : ["-p", String(only)];
        const list = execFileSync("/bin/ps", [...which, "-o", "pid=,pgid=,lstart="], {
          encoding: "utf8",
          env: { LC_ALL: "C", TZ: "UTC" },
          timeout: 1_000,
          stdio: ["ignore", "pipe", "ignore"],
        });
        for (const line of list.trim().split("\n")) {
          const [pid, group, ...start] = line.trim().split(/\s+/);
          found.set(Number(pid), { group: Number(group), start: start.join(" ") });
        }
      }
    } catch {
      return undefined;
    }
    return found.has(only ?? process.pid) ? found : undefined;
  },
  sandboxOf(id) {
    try {
      const variables = readFileSync(`/proc/${id}/environ`, "utf8").split("\0");
      return variables.find((variable) => variable.startsWith(SANDBOX_VARIABLE));
    } catch {
      return undefined;
    }
  },
  // As core's sandbox does when a session ends.
  keepsServices: () =>
    process.env.OMEGA_KEEP_CONTAINER_SERVICES === "1" &&
    process.platform === "linux" &&
    (existsSync("/.dockerenv") || existsSync("/run/.containerenv")),
};

/**
 * Resolves once every signal that has arrived is handled. One waits for the event loop, and is lost when its handler
 * goes first. The turn that is under way may have looked for signals before this one came, so it does not count.
 */
async function signalsHandled(): Promise<void> {
  const turn = (): Promise<void> => new Promise((done) => void setImmediate(done));
  await turn();
  for (let began = -Infinity; performance.now() - began > SHORT_TURN_MS; ) {
    began = performance.now();
    await turn();
  }
}

/**
 * A second signal ends the process by the system's own action, which works however busy the process is. It is handled
 * here only while a process that a tool's command started is still there: a command leads its own process group, so it
 * would outlive this process. `now` cancels the commands. Once they have ended, after `limitMs` at the latest, or on a
 * third signal, `leave` runs, whatever is left in their groups is killed, and the process ends by the second signal.
 * Work that blocks the process, such as an earlier command's large output, delays that. A group that cannot be told
 * from another program's is left alone.
 */
export function createSecondSignal(
  limitMs = SECOND_SIGNAL_END_MS,
  leave?: () => void,
  host = HOST,
): SecondSignal {
  const controller = new AbortController();
  /** The groups that still have a process, also those of commands that have ended. */
  const groups = new Map<number, { seen: Processes; readonly sandbox: string | undefined }>();
  let commands = 0;
  let withoutGroup = 0;
  let stopping = false;
  let end: (() => void) | undefined;
  let handled = false;
  let releasing: Promise<void> | undefined;
  let check: NodeJS.Timeout | undefined;
  const handle = (needed: boolean): void => {
    if (needed === handled) return;
    handled = needed;
    for (const name of ["SIGINT", "SIGTERM"] as const)
      if (needed) process.on(name, onSignal);
      else process.off(name, onSignal);
  };
  const needed = (): boolean => stopping && (groups.size > 0 || withoutGroup > 0);
  /**
   * Forgets the groups that have ended, also when the system has given the id to another program since: a group is the
   * same one while a process last seen in it, or another one of its sandbox, is there. The first process of `ended` has
   * ended just now, so the group is what it left. False when the processes cannot be read. Without `compare` only the
   * groups without a process are forgotten, which costs next to nothing.
   */
  const look = (compare = true, ended?: number): boolean => {
    for (const group of groups.keys()) if (!signalGroup(group, 0)) groups.delete(group);
    if (!compare || groups.size === 0 || (ended !== undefined && !groups.has(ended))) return true;
    const all = host.processes();
    if (all === undefined) return false;
    for (const [group, known] of groups) {
      const members = new Map([...all].filter(([, found]) => found.group === group));
      const same =
        [...members].some(([pid, { start }]) => known.seen.get(pid)?.start === start) ||
        (known.sandbox !== undefined &&
          [...members.keys()].some((pid) => host.sandboxOf(pid) === known.sandbox));
      if (same || (group === ended && members.size > 0)) known.seen = members;
      else groups.delete(group);
    }
    return true;
  };
  const update = (compare?: boolean, ended?: number): void => {
    look(compare, ended);
    if (groups.size > 0) check ??= setInterval(() => update(), GROUP_CHECK_MS).unref();
    else {
      clearInterval(check);
      check = undefined;
    }
    if (needed()) handle(true);
    else if (handled)
      releasing ??= signalsHandled().then(() => {
        releasing = undefined;
        handle(needed());
      });
    if (commands === 0 || (groups.size === 0 && withoutGroup === 0)) end?.();
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (end !== undefined) return end();
    const limit = setTimeout(() => end?.(), limitMs).unref();
    end = () => {
      clearTimeout(limit);
      leave?.();
      if (look()) for (const group of groups.keys()) signalGroup(group, "SIGKILL");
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
      update(false);
      try {
        return await run((group) => {
          if (own === undefined) withoutGroup -= 1;
          own = group;
          const seen = host.processes(group) ?? new Map();
          groups.set(group, { seen, sandbox: host.sandboxOf(group) });
          update(false);
          return () => update(true, group);
        });
      } finally {
        commands -= 1;
        if (own === undefined) withoutGroup -= 1;
        else if (host.keepsServices()) groups.delete(own);
        update(false);
        await releasing; // before the command's output is worked through, which can take seconds
      }
    },
    stopping() {
      stopping = true;
      handle(true); // also when nothing runs: the second signal can have arrived together with the first
      update();
    },
    stopped: () => update(),
  };
}
