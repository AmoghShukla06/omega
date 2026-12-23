/**
 * What is typed while the chat starts, and must be in force before anything runs.
 *
 * A message or a command sent during start-up waits in the turn queue until the session is ready. Three
 * things cannot simply wait their turn there:
 *  - a command that restricts, stops or cancels runs before every waiting message;
 *  - `/queue clear`, `remove`, `edit` and `move` act on what waits at that moment, not later on what is
 *    left;
 *  - a permission command covers the right messages (startup-permissions.ts).
 */

import { parseGoalLoopCommand } from "../goal-loop.js";
import { sliceEditText } from "../queue-surface.js";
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
 * the session. A command whose effect depends on what it names keeps its place. The commands that set the
 * permissions of the chat are not here: they are read, not listed (startup-permissions.ts).
 */
export function runsBeforeWaitingMessages(line: string): boolean {
  const { command, verb } = slashWords(line);
  switch (command) {
    case "/sandbox":
      return verb === "on";
    case "/permissions":
    case "/allowed-tools":
    case "/share":
      return verb === "revoke";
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
    case "/goal":
      return parseGoalLoopCommand(earlier)?.kind === "start";
    case "/cancel-task":
    case "/stop-task":
      return (
        ["/resume-task", "/continue-task"].includes(before.command) && before.verb === now.verb
      );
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

const notWaiting = (done: string, id: number): string =>
  `nothing ${done} — no item ${id} waits in the queue yet. /queue lists the items once the session is ready.`;

function editWaiting(
  queue: TuiTurnQueue,
  id: number,
  text: string,
  isPermissionCommand: (line: string) => boolean,
): string {
  const old = queue.snapshot().items.find((item) => item.id === id)?.input;
  if (old === undefined) {
    return notWaiting("edited", id);
  }
  if (queue.commandOf(id) === "slash") {
    if (queue.isChoice(id) || isPermissionCommand(text)) {
      return "nothing edited — send a permission command itself, it then covers the right messages.";
    }
    if (runsBeforeWaitingMessages(old) || runsBeforeWaitingMessages(text)) {
      // The new command gets the place that is right for it, not the place of the old one.
      queue.remove(id);
      return `${nameHeldWork([{ input: old }])} will not run. ${holdSlashCommand(queue, text, isPermissionCommand)}`;
    }
  }
  return queue.edit(id, text).status === "edited"
    ? `edited item ${id} in the queue: ${nameHeldWork([{ input: text }])}`
    : `nothing edited — the new text of item ${id} is too long for the queue.`;
}

function moveWaiting(queue: TuiTurnQueue, id: number, position: number): string {
  const { items } = queue.snapshot();
  const item = items.find((candidate) => candidate.id === id);
  if (item === undefined) {
    return notWaiting("moved", id);
  }
  const isCommand = (candidate: { readonly id: number }): boolean =>
    queue.commandOf(candidate.id) === "slash";
  const passesChoice = items
    .slice(items.indexOf(item) + 1, position)
    .some((candidate) => queue.isChoice(candidate.id));
  if (
    queue.isChoice(id) ||
    passesChoice ||
    (isCommand(item) && runsBeforeWaitingMessages(item.input))
  ) {
    return `nothing moved — ${nameHeldWork([item])} keeps its place: a permission command covers only what was sent after it.`;
  }
  // Nothing moves in front of a command that restricts.
  const afterFirsts = items.reduce(
    (at, candidate, index) =>
      isCommand(candidate) && runsBeforeWaitingMessages(candidate.input) ? index + 1 : at,
    0,
  );
  const to = items.indexOf(item) < afterFirsts ? position : Math.max(position, afterFirsts + 1);
  return queue.move(id, to).status === "moved"
    ? `moved item ${id} to position ${to} in the queue: ${nameHeldWork([item])}`
    : `nothing moved — the queue has ${items.length} item${items.length === 1 ? "" : "s"}.`;
}

/**
 * Take a slash command sent before the session is ready. Returns what the user is told. A line for which
 * `isPermissionCommand` is true belongs to startup-permissions.ts; here it cannot come in through an edit.
 */
export function holdSlashCommand(
  queue: TuiTurnQueue,
  line: string,
  isPermissionCommand: (line: string) => boolean,
): string {
  const { command, verb, rest } = slashWords(line);
  if (["/queue", "/queued", "/turn-queue"].includes(command)) {
    if (verb === "clear" && rest.length === 0) {
      const dropped = queue.clearWaiting();
      const what =
        dropped.length === 0
          ? "nothing was waiting"
          : `${dropped.length} waiting item${dropped.length === 1 ? "" : "s"} will not run: ${nameHeldWork(dropped)}`;
      const choices = queue.waiting().filter((item) => queue.isChoice(item.id));
      const kept =
        choices.length === 0 ? "" : ` Still in force from the start: ${nameHeldWork(choices)}.`;
      return `queue cleared — ${what}. Prompts saved with this session are cleared too.${kept}`;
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
        : notWaiting("removed", id);
    }
    if (verb === "edit" && Number.isInteger(id) && id > 0) {
      const text = sliceEditText(line, rest[0]!);
      if (text.length > 0) {
        return editWaiting(queue, id, text, isPermissionCommand);
      }
    }
    const position = Number(rest[1]);
    if (
      (verb === "move" || verb === "mv") &&
      rest.length === 2 &&
      [id, position].every((value) => Number.isInteger(value) && value > 0)
    ) {
      return moveWaiting(queue, id, position);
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
 * Do not send what waits. Messages go back into the message box, commands are named. Commands that
 * restrict, and permission commands, still run.
 */
export function returnUnsentWork(
  queue: TuiTurnQueue,
  say: (text: string) => void,
  giveBack: ((text: string) => void) | undefined,
  options: {
    /** Only what waits before this item. */
    readonly before?: number;
    readonly because?: string;
    /** What the user can do before sending it again. */
    readonly check?: string;
  } = {},
): void {
  const work = queue.takeWaiting({
    keepFirst: true,
    ...(options.before === undefined ? {} : { before: options.before }),
  });
  const returned = giveBack === undefined ? [] : work.filter((item) => item.run === undefined);
  const named = work.filter((item) => !returned.includes(item));
  const because = options.because ?? "because the permission mode you asked for is not in force";
  const check = options.check ?? "check the permissions with /mode";
  if (named.length > 0) {
    say(
      `Not run, ${because}: ${nameHeldWork(named)}. ${check[0]!.toUpperCase()}${check.slice(1)}, then send it again.`,
    );
  }
  if (returned.length > 0) {
    say(
      returned.length === 1
        ? `Your message was not sent, ${because}. It is back in the message box: ${check}, then send it.`
        : `Your ${returned.length} messages were not sent, ${because}. They are back in the message box, in order: ${check}, then send them.`,
    );
    for (const item of returned) {
      giveBack?.(item.input);
    }
  }
}
