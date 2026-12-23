/**
 * Permission commands sent while the chat starts.
 *
 * The rule: a message runs with the permissions that were on screen when it was sent, or with stricter
 * ones. All permission commands wait in the turn queue, in the order sent. Just before the session is
 * ready, `settle` reads each of them with the code that runs it (session-permissions.ts) and compares:
 *  - a stricter one runs now, and replaces the commands before it that set the same thing;
 *  - a looser one keeps its place, so that it covers only what was sent after it;
 *  - one that is both, or whose choice cannot be read, sends the messages before it back.
 * A choice that is not in force afterwards is said, and nothing is sent under another one.
 */

import { launchArgValue } from "../managed-launch-policy.js";
import { checkManagedModePolicy, type ManagedSettings } from "../managed-settings.js";
import {
  CHAT_PERMISSION_MODES,
  createChatOperatorState,
  describePermissionMode,
  type ChatOperatorState,
  type ChatPermissionMode,
} from "../operator-state.js";
import {
  comparePermissions,
  copyPermissions,
  readPermissionCommand,
  type PermissionCommand,
  type PermissionPart,
  type SessionPermissionContext,
} from "../session-permissions.js";
import { nameHeldWork, returnUnsentWork } from "./startup-hold.js";
import { formatTuiTurnQueueAddRefusal, type TuiTurnQueue } from "./turn-queue.js";

type BrowserAutonomy = ChatOperatorState["browserAutonomy"];

/** The permissions of the session, once they exist. */
export interface StartedPermissions {
  readonly state: ChatOperatorState;
  readonly settings: ManagedSettings;
  readonly setMode: (mode: ChatPermissionMode) => void;
  readonly setBrowser: (autonomy: BrowserAutonomy) => void;
}

export interface StartupPermissions {
  /** The mode named on the command line (`--mode plan` or `--mode=plan`), when it is one. */
  readonly launchMode: ChatPermissionMode | undefined;
  /** What is in force once everything that waits has run. */
  readonly mode: () => ChatPermissionMode;
  readonly browser: () => BrowserAutonomy;
  /** Take a permission command sent before the session is ready. False for any other line. */
  readonly hold: (line: string) => boolean;
  /** True for a line that `hold` takes. */
  readonly isChoice: (line: string) => boolean;
  /** The session's permissions exist. */
  readonly attach: (started: StartedPermissions) => void;
  /** Put in force what must be, before the first message. Call it in the same step that says "ready". */
  readonly settle: () => void;
  /** The session is ready: run a permission command whose turn in the queue has come. False for any other line. */
  readonly run: (line: string) => boolean;
  /** The session is ready and the user just sent this line: it replaces waiting choices for the same thing. */
  readonly typed: (line: string) => void;
  /** The user chose just now: a choice for the same thing that still waits is out of date. */
  readonly supersede: (parts: readonly PermissionPart[]) => void;
  /** Call it before another command from the queue runs, and the result after it. */
  readonly watch: () => () => void;
}

export function createStartupPermissions(
  args: readonly string[],
  context: SessionPermissionContext,
  queue: () => TuiTurnQueue,
  say: (text: string) => void,
  giveBack: () => ((text: string) => void) | undefined,
): StartupPermissions {
  const asked = launchArgValue(args, "--mode");
  const launchMode = CHAT_PERMISSION_MODES.find((mode) => mode === asked);
  let fault =
    launchMode !== undefined || !args.some((arg) => arg === "--mode" || arg.startsWith("--mode="))
      ? undefined
      : asked === undefined
        ? "--mode needs a permission mode"
        : `"${asked}" is not a permission mode`;
  let started: StartedPermissions | undefined;
  /** Counts the user's own choices, so that a slower command is not blamed for one of them. */
  let choices = 0;
  /** Until the session's own state exists: what the command line asks for. */
  const expected = createChatOperatorState(undefined);
  expected.permissionMode = launchMode ?? expected.permissionMode;
  expected.browserAutonomy = args.includes("--browser-approve") ? "approve" : "auto";

  const now = (): ChatOperatorState => started?.state ?? expected;
  const compare = (before: ChatOperatorState, after: ChatOperatorState) =>
    comparePermissions(before, after, context);

  const read = (line: string): PermissionCommand | undefined =>
    readPermissionCommand(line, now(), context);

  interface Step {
    readonly id: number;
    readonly input: string;
    readonly command: PermissionCommand;
    /** False when managed policy or an unknown name stops it. */
    readonly allowed: boolean;
    readonly before: ChatOperatorState;
  }
  const allowed = (command: PermissionCommand): boolean =>
    !command.refused &&
    (started === undefined ||
      checkManagedModePolicy(started.settings, command.after.permissionMode).allowed);
  /** The waiting permission commands, each with the permissions it finds and leaves. */
  const steps = (): { readonly found: readonly Step[]; readonly last: ChatOperatorState } => {
    let state = now();
    const found: Step[] = [];
    for (const { id, input } of queue().waiting()) {
      const command = queue().isChoice(id)
        ? readPermissionCommand(input, state, context)
        : undefined;
      if (command !== undefined) {
        const step = { id, input, command, allowed: allowed(command), before: state };
        found.push(step);
        state = step.allowed ? command.after : state;
      }
    }
    return { found, last: state };
  };
  const drop = (items: readonly { readonly id: number; readonly input: string }[]): void => {
    for (const { id } of items) {
      queue().remove(id);
    }
  };
  const sameThing = (one: readonly PermissionPart[], other: readonly PermissionPart[]): boolean =>
    one.some((part) => other.includes(part));

  /** Nothing is sent: the permissions are not the ones the user asked for. */
  const refuse = (why: string): void => {
    say(
      `${why} The permission mode is still ${describePermissionMode(now().permissionMode)}. Change it with /mode.`,
    );
    returnUnsentWork(queue(), say, giveBack());
  };
  /** The same for a folder the chat may not write to: the permission mode has nothing to do with it. */
  const refuseFolder = (line: string): void => {
    const folder = line
      .trim()
      .replace(/^\/(?:add-dir\s+--write|add-repo|repo-add)/iu, "")
      .replace(/\s+--json(?=\s|$)/gu, "")
      .trim();
    const why =
      folder.length === 0
        ? `“${line.trim()}” names no folder`
        : `the chat cannot get write access to “${folder}”`;
    say(`Not applied: ${why}. To add a folder: /add-dir --write <path>.`);
    returnUnsentWork(queue(), say, giveBack(), {
      because: `because ${why}`,
      check: "add a folder with /add-dir --write <path> if you need one",
    });
  };
  /** Run one command on the session's own state. */
  const apply = (command: PermissionCommand, to: StartedPermissions): void => {
    const { state } = to;
    const modeBefore = state.permissionMode;
    command.run(state, say);
    const mode = state.permissionMode;
    if (command.saysMode) {
      state.permissionMode = modeBefore; // `setMode` records the change
    }
    to.setMode(mode);
    to.setBrowser(state.browserAutonomy);
    if (!command.refused && (command.saysMode || mode !== modeBefore)) {
      say(`permission mode → ${describePermissionMode(mode)}`);
    }
  };
  /** Run a command that waited, and check that it did what is read from it. */
  const execute = (line: string, to: StartedPermissions): void => {
    const command = read(line);
    if (command === undefined) {
      return;
    }
    const policy = checkManagedModePolicy(to.settings, command.after.permissionMode);
    if (!command.refused && !policy.allowed) {
      const reason = policy.reason ?? "managed policy does not allow this permission mode.";
      refuse(`Not applied: ${reason}`);
      return;
    }
    apply(command, to);
    if (command.refused && command.parts.includes("writable folders")) {
      refuseFolder(line);
      return;
    }
    if (command.refused || compare(command.after, to.state).size > 0) {
      refuse(`Not applied: “${line.trim()}”.`);
      return;
    }
    if (command.parts.includes("mode")) {
      fault = undefined;
    }
  };

  /** One change to the queue or to the permissions; false when nothing is left to do. */
  const settleOne = (to: StartedPermissions): boolean => {
    const waiting = queue().waiting();
    const earlier: Step[] = [];
    for (const step of steps().found) {
      const { command } = step;
      const directions = new Set(compare(step.before, command.after).values());
      const at = waiting.findIndex((item) => item.id === step.id);
      const ahead = waiting.slice(0, at).filter((item) => !queue().isChoice(item.id));
      const stricter = directions.size === 1 && directions.has("stricter");
      const mixed = directions.size > 1 || directions.has("both");
      const rivals = earlier.filter((other) => sameThing(other.command.parts, command.parts));
      if (stricter && step.allowed && rivals.length > 0) {
        drop(rivals);
        say(`${nameHeldWork(rivals)} will not run: “${step.input}” replaces it.`);
        return true;
      }
      if (ahead.length === 0 || stricter || command.refused) {
        drop([step]);
        execute(step.input, to);
        return true;
      }
      if (mixed) {
        returnUnsentWork(queue(), say, giveBack(), {
          before: step.id,
          because: `because “${step.input}”, which you sent after it, both allows and forbids more`,
        });
        return true;
      }
      earlier.push(step);
    }
    return false;
  };
  const settle = (): void => {
    if (started === undefined) {
      return;
    }
    while (settleOne(started)) {
      // Each step takes at least one item out of the queue.
    }
    if (fault !== undefined) {
      const why = fault;
      fault = undefined;
      refuse(`${why}: choose default, auto-edit, plan or full-access.`);
    }
  };
  const supersede = (parts: readonly PermissionPart[]): void => {
    choices += 1;
    const old = steps().found.filter((step) => sameThing(step.command.parts, parts));
    if (old.length > 0) {
      drop(old);
      say(`${nameHeldWork(old)} will not run: your new choice replaces it.`);
    }
  };

  return {
    launchMode,
    mode: () => steps().last.permissionMode,
    browser: () => steps().last.browserAutonomy,
    isChoice: (line) => read(line) !== undefined,
    hold(line) {
      const command = read(line);
      if (command === undefined) {
        return false;
      }
      // Shift+Tab three times is one choice.
      const last = queue().waiting().at(-1);
      const previous = steps().found.at(-1);
      if (previous !== undefined && previous.id === last?.id && command.replaces(previous.input)) {
        drop([previous]);
      }
      const added = queue().add(line, line, { echoOnDrain: false, run: "slash", choice: true });
      if (!added.accepted) {
        say(formatTuiTurnQueueAddRefusal(added));
        return true;
      }
      settle();
      if (queue().isChoice(added.item.id)) {
        say(
          command.refused
            ? `still starting up — “${line.trim()}” cannot be read yet. Nothing you sent runs before it is.`
            : `still starting up — “${line.trim()}” is in force before anything you send after it. What you sent before it never gets more access than it had.`,
        );
      }
      return true;
    },
    attach(to) {
      started = to;
      settle();
    },
    settle,
    run(line) {
      if (started === undefined || read(line) === undefined) {
        return false;
      }
      execute(line, started);
      return true;
    },
    typed(line) {
      const command = read(line);
      if (command?.refused === false) {
        supersede(command.parts);
      }
    },
    supersede,
    watch() {
      const before = copyPermissions(now());
      const made = choices;
      return () => {
        const changed = [...compare(before, now()).values()];
        if (choices === made && changed.some((direction) => direction !== "stricter")) {
          returnUnsentWork(queue(), say, giveBack(), {
            because: "because the command before it changed what the chat may do",
          });
        }
      };
    },
  };
}
