/**
 * What a permission command does to the chat session, read by the code that runs it.
 *
 * A command is run on a copy of the session state, and the copy is compared with the original, part by
 * part. So a new spelling or a new profile needs no change here; a new command that sets a permission
 * needs a line in `permissionCommands`, and session-permissions.test.ts fails without it.
 */

import { commandMatches, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  CHAT_PERMISSION_MODES,
  type ChatOperatorState,
  type ChatPermissionMode,
} from "./operator-state.js";
import { resolvePermissionProfile } from "./permission-profiles.js";
import {
  createSafetyControlSlashCommands,
  type SafetyControlSlashCommandInput,
} from "./safety-controls-surface.js";
import { createPermissionModeSlashCommand } from "./slash-command-composition.js";
import { formatBrowserAutonomyChange } from "./tui/browser-command-intent.js";

export type PermissionPart =
  "mode" | "profile rules" | "commands" | "folders" | "writable folders" | "browser";
export type PermissionDirection = "stricter" | "looser" | "both";

/** What the commands need besides the session state. */
export type SessionPermissionContext = Pick<
  SafetyControlSlashCommandInput,
  "workspaceRoot" | "getLastWorkflowReceipt"
> & { readonly env: NodeJS.ProcessEnv };

export interface PermissionCommand {
  /** The parts it sets, also when it sets them to what they are. */
  readonly parts: readonly PermissionPart[];
  /** The state after it. */
  readonly after: ChatOperatorState;
  /** True when it names something that does not exist or may not be used; the state stays as it is. */
  readonly refused: boolean;
  /** True for `/mode`: the caller says the new mode. */
  readonly saysMode: boolean;
  /** True when `line`, sent just before it, is the same command with another choice. */
  readonly replaces: (line: string) => boolean;
  readonly run: (state: ChatOperatorState, say: (text: string) => void) => void;
}

interface Entry {
  readonly parts: readonly PermissionPart[];
  readonly command: ChatSlashCommand<undefined>;
}

/** Every command that sets a permission of the session, on `state`. */
function permissionCommands(
  state: ChatOperatorState,
  context: SessionPermissionContext,
  write: (text: string) => void,
  preview?: SafetyControlSlashCommandInput["preview"],
): readonly Entry[] {
  const io = {
    env: context.env,
    stdout: {
      write(text: string) {
        write(text);
        return true;
      },
    },
  };
  const parts: Readonly<Record<string, readonly PermissionPart[]>> = {
    "/approve": ["commands"],
    "/sandbox-add-read-dir": ["folders"],
    "/add-dir --write": ["writable folders"],
    "/permission-profile": ["mode", "profile rules"],
  };
  const safety = createSafetyControlSlashCommands<undefined>({
    io,
    json: false,
    workspaceRoot: context.workspaceRoot,
    state,
    ...(context.getLastWorkflowReceipt === undefined
      ? {}
      : { getLastWorkflowReceipt: context.getLastWorkflowReceipt }),
    ...(preview === undefined ? {} : { preview }),
  });
  return [
    { parts: ["mode"], command: createPermissionModeSlashCommand(io, false, state, preview) },
    ...safety.flatMap((command) => {
      const sets = parts[command.name];
      return sets === undefined ? [] : [{ parts: sets, command }];
    }),
    {
      parts: ["browser"],
      command: {
        name: "/browser",
        summary: "",
        source: "builtin",
        match: (line) => /^\/browser\s+(?:auto|approve)$/iu.test(line.trim()),
        run(line) {
          state.browserAutonomy = /approve$/iu.test(line.trim()) ? "approve" : "auto";
          write(formatBrowserAutonomyChange(state.browserAutonomy));
        },
      },
    },
  ];
}

/** The state with its own copy of everything a permission command changes. */
export const copyPermissions = (state: ChatOperatorState): ChatOperatorState => ({
  ...state,
  approvedCommandPrefixes: [...state.approvedCommandPrefixes],
  extraReadDirs: [...state.extraReadDirs],
  extraWritableDirs: [...(state.extraWritableDirs ?? [])],
});

/** Read a line. Undefined when it sets no permission: another command, or one that only shows something. */
export function readPermissionCommand(
  line: string,
  state: ChatOperatorState,
  context: SessionPermissionContext,
): PermissionCommand | undefined {
  const find = (entries: readonly Entry[], text: string): Entry | undefined =>
    entries.find(({ command }) => commandMatches(command, text));
  const after = copyPermissions(state);
  let outcome: "read" | "refused" | undefined;
  const entries = permissionCommands(
    after,
    context,
    () => {},
    (what) => {
      outcome = what;
    },
  );
  const entry = find(entries, line);
  if (entry === undefined) {
    return undefined;
  }
  void entry.command.run(line, undefined);
  if (outcome === "read") {
    return undefined;
  }
  const { name } = entry.command;
  return {
    parts: entry.parts,
    after,
    refused: outcome === "refused",
    saysMode: name === "/mode",
    replaces: (other) =>
      ["/mode", "/permission-profile", "/browser"].includes(name) &&
      find(entries, other)?.command.name === name,
    run(target, say) {
      const said: string[] = [];
      const own = permissionCommands(target, context, (text) => said.push(text));
      void find(own, line)?.command.run(line, undefined);
      const text = said.join("").trim();
      if (text.length > 0 && (name !== "/mode" || outcome === "refused")) {
        say(text);
      }
    },
  };
}

/** Strictest first. */
const MODES_BY_STRICTNESS: readonly ChatPermissionMode[] = [
  "plan",
  "default",
  "auto-edit",
  "full-access",
];
if (MODES_BY_STRICTNESS.length !== CHAT_PERMISSION_MODES.length) {
  throw new Error("every permission mode needs a place in the order of strictness");
}

/** What the active profile forbids or asks about, one entry per rule. */
function profileRules(
  { permissionProfile }: ChatOperatorState,
  { workspaceRoot, env }: SessionPermissionContext,
): readonly string[] {
  if (permissionProfile === undefined) {
    return [];
  }
  const found = resolvePermissionProfile(permissionProfile, workspaceRoot, env);
  const tools = found.ok ? found.profile.tools : undefined;
  return [
    ...(tools?.deny ?? []).map((rule) => `deny ${rule}`),
    ...(tools?.ask ?? []).map((rule) => `ask ${rule}`),
  ];
}

/** How the permissions changed. A part that did not change is not in the result. */
export function comparePermissions(
  before: ChatOperatorState,
  after: ChatOperatorState,
  context: SessionPermissionContext,
): ReadonlyMap<PermissionPart, PermissionDirection> {
  const changed = new Map<PermissionPart, PermissionDirection>();
  const set = (part: PermissionPart, gained: boolean, lost: boolean): void => {
    if (gained || lost) {
      changed.set(part, gained && lost ? "both" : gained ? "looser" : "stricter");
    }
  };
  const lists = (part: PermissionPart, old: readonly string[], next: readonly string[]): void => {
    set(
      part,
      next.some((entry) => !old.includes(entry)),
      old.some((entry) => !next.includes(entry)),
    );
  };
  const rank = (state: ChatOperatorState): number =>
    MODES_BY_STRICTNESS.indexOf(state.permissionMode);
  set("mode", rank(after) > rank(before), rank(after) < rank(before));
  // A rule restricts, so a rule that is gone is what loosens.
  lists("profile rules", profileRules(after, context), profileRules(before, context));
  lists("commands", before.approvedCommandPrefixes, after.approvedCommandPrefixes);
  lists("folders", before.extraReadDirs, after.extraReadDirs);
  lists("writable folders", before.extraWritableDirs ?? [], after.extraWritableDirs ?? []);
  const asks = (state: ChatOperatorState): boolean => state.browserAutonomy === "approve";
  set("browser", asks(before) && !asks(after), !asks(before) && asks(after));
  return changed;
}
