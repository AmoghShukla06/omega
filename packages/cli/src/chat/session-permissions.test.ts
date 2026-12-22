import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createChatOperatorState, type ChatOperatorState } from "./operator-state.js";
import { comparePermissions, readPermissionCommand } from "./session-permissions.js";

/** Every field of the session state: true when it is a permission. A new field does not compile until it is here. */
const FIELDS: Readonly<Record<keyof ChatOperatorState, boolean>> = {
  permissionMode: true,
  permissionProfile: true,
  approvedCommandPrefixes: true,
  extraReadDirs: true,
  extraWritableDirs: true,
  browserAutonomy: true,
  declinedWritePaths: false, // filled by the user's answers, not by a command
  rawMode: false,
  verboseMode: false,
  fastMode: false,
  effort: false,
  effortBeforeFast: false,
  effortByModel: false,
  effortChosen: false,
  fastTier: false,
  fastSteering: false,
  personality: false,
  outputStyle: false,
  goal: false,
  title: false,
  theme: false,
  statusline: false,
  keymap: false,
  vimMode: false,
  activeAgent: false,
  sideNotes: false,
  feedbackItems: false,
  archivedAt: false,
  locale: false,
};
const PERMISSIONS = Object.entries(FIELDS).flatMap(([name, permission]) =>
  permission ? [name] : [],
);
const anyOf = `(?:${PERMISSIONS.join("|")})`;
/** Source code that sets a permission of the session. */
const SETS = new RegExp(
  String.raw`\.${anyOf} (?:\?\?)?= |\.${anyOf}[?!]*\.(?:push|pop|shift|unshift|splice|length = )|pushUniqueBounded\([\w.]*${anyOf}`,
  "gu",
);

const context = { workspaceRoot: "/", env: { HOME: "/none", OMEGA_HOME: "/none" } };
const read = (line: string) =>
  readPermissionCommand(line, createChatOperatorState(undefined), context);

describe("what a line does to the permissions", () => {
  it.each([
    ["/mode plan", { mode: "stricter" }],
    ["/permission-mode full", { mode: "looser" }],
    ["/permission-profile use full-access", { mode: "looser" }],
    ["/perm-profile readonly --json", { mode: "stricter" }],
    ["/approve clear the cache", { commands: "looser" }],
    ["/approve clear", {}],
    ["/sandbox-add-read-dir ../shared", { folders: "looser" }],
    ["/add-dir --write ../backend", { "writable folders": "looser" }],
    ["/add-repo ../backend", { "writable folders": "looser" }],
    ["/repo-add ../backend --json", { "writable folders": "looser" }],
    ["/browser approve", { browser: "stricter" }],
  ])("%s", (line, changed) => {
    const state = createChatOperatorState(undefined);
    const command = readPermissionCommand(line, state, context)!;
    expect(command.refused).toBe(false);
    expect(Object.fromEntries(comparePermissions(state, command.after, context))).toEqual(changed);
    expect(state).toEqual(createChatOperatorState(undefined)); // only the copy changed
  });

  it.each([
    "/permission-profile use nosuch",
    "/permission-profile use",
    "/mode yolo",
    "/mode nosuch",
    "/add-dir --write",
    "/add-dir --write /",
    "/add-repo",
  ])("%s is refused", (line) => {
    expect(read(line)).toMatchObject({ refused: true });
  });

  it.each([
    "/mode",
    "/permission-profile",
    "/permission-profile show readonly",
    "/approve list",
    "/browser",
    "/permissions revoke 1",
    "/tools",
  ])("%s sets nothing", (line) => {
    expect(read(line)).toBeUndefined();
  });

  it.each(PERMISSIONS)("the search below finds code that sets %s", (field) => {
    for (const code of [
      `state.${field} = value;`,
      `state.${field} ??= [];`,
      `state.${field}.push(value);`,
      `state.${field}?.splice(0, 1);`,
      `state.${field}!.length = 0;`,
      `pushUniqueBounded(input.state.${field}, value, 20);`,
      `pushUniqueBounded(input.state.${field} ?? [], value, 20);`,
    ]) {
      expect(code.match(SETS), code).toHaveLength(1);
    }
    expect(`if (state.${field} === value) read(state.${field});`.match(SETS)).toBeNull();
  });

  it("two folders sent one after the other are both granted", () => {
    expect(read("/add-dir --write ../two")!.replaces("/add-dir --write ../one")).toBe(false);
    expect(read("/mode plan")!.replaces("/mode default")).toBe(true);
  });

  it("every place that sets a permission of the session is known", () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const found: Record<string, number> = {};
    for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (/\.tsx?$/u.test(file) && !/\.(?:test|test-helper)\.tsx?$/u.test(file)) {
        const count = readFileSync(path.join(src, file), "utf8").match(SETS)?.length ?? 0;
        if (count > 0) {
          found[file.split(path.sep).join("/")] = count;
        }
      }
    }
    // A new command that sets a permission belongs in `permissionCommands` (session-permissions.ts):
    // only then does it cover the right messages when it is sent while the chat starts.
    expect(found).toEqual({
      "chat-command.ts": 7,
      "chat/config.ts": 1,
      "chat/operator-state.ts": 1,
      "chat/safety-controls-surface.ts": 8,
      "chat/session-permissions.ts": 1,
      "chat/slash-command-composition.ts": 1,
      "chat/tui/live-controller.ts": 10,
      "chat/tui/startup-permissions.ts": 3,
    });
  });
});
