import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createChatOperatorState } from "./operator-state.js";
import { comparePermissions, readPermissionCommand } from "./session-permissions.js";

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

  it("every place that sets a permission of the session is known", () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const sets =
      /\.(?:permissionMode|permissionProfile|browserAutonomy) = |approvedCommandPrefixes\.(?:push|splice|length = )|extraReadDirs\.(?:push|splice|length = )|pushUniqueBounded\([\w.]*(?:approvedCommandPrefixes|extraReadDirs)/gu;
    const found: Record<string, number> = {};
    for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (/\.tsx?$/u.test(file) && !/\.(?:test|test-helper)\.tsx?$/u.test(file)) {
        const count = readFileSync(path.join(src, file), "utf8").match(sets)?.length ?? 0;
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
      "chat/safety-controls-surface.ts": 6,
      "chat/session-permissions.ts": 1,
      "chat/slash-command-composition.ts": 1,
      "chat/tui/live-controller.ts": 10,
      "chat/tui/startup-permissions.ts": 3,
    });
  });
});
