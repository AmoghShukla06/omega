/**
 * What is typed while the chat starts, and must be in force before anything runs.
 *
 * A message or a command sent during start-up waits in the turn queue until the session is ready. Three
 * things cannot simply wait their turn there:
 *  - a command that restricts, stops or cancels runs before every waiting message;
 *  - `/queue clear` and `/queue remove` act on what waits at that moment, not later on what is left;
 *  - a permission mode chosen before the session exists is remembered and applied before the first turn.
 *    A mode that cannot be applied is said, and what waits is not sent under another mode.
 */

import { parseGoalLoopCommand } from "../goal-loop.js";
import { launchArgValue } from "../managed-launch-policy.js";
import { checkManagedModePolicy, type ManagedSettings } from "../managed-settings.js";
import {
  CHAT_PERMISSION_MODES,
  describePermissionMode,
  type ChatPermissionMode,
} from "../operator-state.js";
import {
  formatTuiTurnQueueAddRefusal,
  type TuiTurnQueue,
  type TuiTurnQueueWaitingItem,
} from "./turn-queue.js";

/** The words of a slash line, without `--json`; the command itself and its verb in lower case. */
function slashWords(line: string): {
  readonly command: string;
  readonly verb: string;
  readonly rest: readonly string[];
} {
  const [command = "", verb = "", ...rest] = line
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "--json");
  return { command: command.toLowerCase(), verb: verb.toLowerCase(), rest };
}

/**
 * True for a command that only restricts, stops or cancels. It runs before every message that waits for
 * the session. A command that loosens, or whose effect depends on what it names, keeps its place.
 */
export function runsBeforeWaitingMessages(line: string): boolean {
  const { command, verb, rest } = slashWords(line);
  switch (command) {
    case "/sandbox":
      return verb === "on";
    case "/permissions":
    case "/allowed-tools":
    case "/share":
      return verb === "revoke";
    case "/permission-profile":
    case "/perm-profile":
      return verb === "use" && rest.length === 1 && rest[0]!.toLowerCase() === "readonly";
    case "/approve":
      // `/approve clear the cache` approves a command that starts with "clear".
      return verb === "revoke" || (verb === "clear" && rest.length === 0);
    case "/goal":
      return parseGoalLoopCommand(line)?.kind === "stop";
    case "/cancel-task":
    case "/stop-task":
      return true;
    case "/scripts":
      return verb === "cancel";
    default:
      return false;
  }
}

/**
 * Whether `first`, which runs before the waiting work, was typed to undo the earlier line. The earlier
 * line must then not run at all: after `first` it would bring back what the user just took away.
 */
function undoes(first: string, earlier: string): boolean {
  const now = slashWords(first);
  const before = slashWords(earlier);
  switch (now.command) {
    case "/sandbox":
      return before.command === "/sandbox" && before.verb === "off";
    case "/permission-profile":
    case "/perm-profile":
      return (
        ["/permission-profile", "/perm-profile"].includes(before.command) && before.verb === "use"
      );
    case "/goal":
      return parseGoalLoopCommand(earlier)?.kind === "start";
    case "/cancel-task":
    case "/stop-task":
      return (
        ["/resume-task", "/continue-task"].includes(before.command) && before.verb === now.verb
      );
    case "/approve": {
      if (
        before.command !== "/approve" ||
        ["", "list"].includes(before.verb) ||
        runsBeforeWaitingMessages(earlier)
      ) {
        return false;
      }
      const approved = earlier
        .trim()
        .split(/\s+/)
        .slice(1)
        .filter((word) => word !== "--json")
        .join(" ");
      return now.verb === "clear" || approved === now.rest.join(" ");
    }
    default:
      return false;
  }
}

/** Name held work for the transcript, each item cut to one short quote. */
export function nameHeldWork(work: readonly TuiTurnQueueWaitingItem[]): string {
  return work
    .map(({ input }) => `“${input.length > 60 ? `${input.slice(0, 57)}…` : input}”`)
    .join(", ");
}

/**
 * Take a slash command sent before the session is ready. Returns what the user is told.
 */
export function holdSlashCommand(queue: TuiTurnQueue, line: string): string {
  const { command, verb, rest } = slashWords(line);
  if (["/queue", "/queued", "/turn-queue"].includes(command)) {
    if (verb === "clear" && rest.length === 0) {
      const dropped = queue.clearWaiting();
      const what =
        dropped.length === 0
          ? "nothing was waiting"
          : `${dropped.length} waiting item${dropped.length === 1 ? "" : "s"} will not run: ${nameHeldWork(dropped)}`;
      return `queue cleared — ${what}. Prompts saved with this session are cleared too.`;
    }
    const id = Number(rest[0]);
    if (
      (verb === "remove" || verb === "rm") &&
      rest.length === 1 &&
      Number.isInteger(id) &&
      id > 0
    ) {
      // Never held: by the time the session is ready, the number can belong to a later message.
      const { removed } = queue.remove(id);
      return removed.length > 0
        ? `removed from the queue, will not run: ${nameHeldWork(removed)}`
        : `nothing removed — no item ${id} waits in the queue yet. /queue lists the items once the session is ready.`;
    }
  }
  const first = runsBeforeWaitingMessages(line);
  const undone = first
    ? queue
        .snapshot()
        .items.filter((item) => queue.commandOf(item.id) === "slash" && undoes(line, item.input))
    : [];
  for (const item of undone) {
    queue.remove(item.id);
  }
  const held = queue.add(line, line, {
    echoOnDrain: false,
    run: "slash",
    ...(first ? { first: true as const } : {}),
  });
  if (!held.accepted) {
    return formatTuiTurnQueueAddRefusal(held);
  }
  return first
    ? `still starting up — holding your command; it runs first, before any waiting message.${undone.length > 0 ? ` It replaces ${nameHeldWork(undone)}, which will not run.` : ""}`
    : "still starting up — holding your command; it runs as soon as the session is ready.";
}

/**
 * The user pressed stop: waiting commands must not run later on their own. Messages are not touched,
 * the App puts them back into the message box. Returns what the user is told, if there was anything.
 */
export function dropWaitingCommands(
  queue: TuiTurnQueue,
  options: { readonly keepFirst: boolean },
): string | undefined {
  const dropped = queue.takeWaiting({ commandsOnly: true, keepFirst: options.keepFirst });
  return dropped.length === 0
    ? undefined
    : `Stopped before it ran: ${nameHeldWork(dropped)}. Send it again if you still want it.`;
}

/**
 * Do not send what waits: the permission mode the user asked for is not in force. Messages go back into
 * the message box, commands are named. Commands that restrict still run.
 */
export function returnUnsentWork(
  queue: TuiTurnQueue,
  say: (text: string) => void,
  giveBack: ((text: string) => void) | undefined,
): void {
  const work = queue.takeWaiting({ keepFirst: true });
  const returned = giveBack === undefined ? [] : work.filter((item) => item.run === undefined);
  const named = work.filter((item) => !returned.includes(item));
  const because = "because the permission mode you asked for is not in force";
  if (named.length > 0) {
    say(
      `Not run, ${because}: ${nameHeldWork(named)}. Choose a mode with /mode, then send it again.`,
    );
  }
  if (returned.length > 0) {
    say(
      returned.length === 1
        ? `Your message was not sent, ${because}. It is back in the message box: choose a mode with /mode, then send it.`
        : `Your ${returned.length} messages were not sent, ${because}. They are back in the message box, in order: choose a mode with /mode, then send them.`,
    );
    for (const item of returned) {
      giveBack?.(item.input);
    }
  }
}

type BrowserAutonomy = "auto" | "approve";

/** The permission state of the session, once it exists. */
export interface StartedPermissionState {
  readonly settings: ManagedSettings;
  readonly mode: () => ChatPermissionMode;
  readonly setMode: (mode: ChatPermissionMode) => void;
  readonly setBrowser: (autonomy: BrowserAutonomy) => void;
}

/** The permission choices made before the session is ready. */
export interface StartupPermissions {
  /** The mode named on the command line (`--mode plan` or `--mode=plan`), when it is one. */
  readonly launchMode: ChatPermissionMode | undefined;
  /** What the user chose so far, else what the command line asks for. */
  readonly mode: () => ChatPermissionMode;
  readonly browser: () => BrowserAutonomy;
  /** Choose a mode: at once when the session's state exists, else as soon as it does. Says which. */
  readonly choose: (mode: ChatPermissionMode) => void;
  readonly chooseBrowser: (autonomy: BrowserAutonomy) => void;
  /** The session's state exists: apply what was chosen, within managed policy. */
  readonly apply: (state: StartedPermissionState) => void;
  /** True when the last mode asked for is not in force, so nothing may be sent under another one. */
  readonly refused: () => boolean;
}

export function createStartupPermissions(
  args: readonly string[],
  say: (text: string) => void,
): StartupPermissions {
  const asked = launchArgValue(args, "--mode");
  const launchMode = CHAT_PERMISSION_MODES.find((mode) => mode === asked);
  const launchFault =
    launchMode !== undefined || !args.some((arg) => arg === "--mode" || arg.startsWith("--mode="))
      ? undefined
      : asked === undefined
        ? "--mode needs a permission mode"
        : `"${asked}" is not a permission mode`;
  let chosen: ChatPermissionMode | undefined;
  let chosenBrowser: BrowserAutonomy | undefined;
  let state: StartedPermissionState | undefined;
  let refused = false;

  const refuse = (current: ChatPermissionMode, why: string): void => {
    refused = true;
    say(
      `${why} The permission mode is still ${describePermissionMode(current)}. Change it with /mode.`,
    );
  };
  const applyMode = (to: StartedPermissionState, mode: ChatPermissionMode): void => {
    const check = checkManagedModePolicy(to.settings, mode);
    if (!check.allowed) {
      refuse(
        to.mode(),
        `Not applied: ${check.reason ?? `managed policy does not allow permission mode "${mode}".`}`,
      );
      return;
    }
    refused = false;
    to.setMode(mode);
    say(`permission mode → ${describePermissionMode(mode)}`);
  };

  return {
    launchMode,
    mode: () => state?.mode() ?? chosen ?? launchMode ?? "default",
    browser: () => chosenBrowser ?? (args.includes("--browser-approve") ? "approve" : "auto"),
    choose(mode) {
      chosen = mode;
      if (state !== undefined) {
        applyMode(state, mode);
        return;
      }
      say(
        `still starting up — permission mode ${describePermissionMode(mode)} is set before your first message runs.`,
      );
    },
    chooseBrowser(autonomy) {
      chosenBrowser = autonomy;
    },
    apply(started) {
      state = started;
      if (chosenBrowser !== undefined) {
        started.setBrowser(chosenBrowser);
      }
      if (chosen !== undefined) {
        applyMode(started, chosen);
      } else if (launchFault !== undefined) {
        refuse(started.mode(), `${launchFault}: choose default, auto-edit, plan or full-access.`);
      }
    },
    refused: () => refused,
  };
}
