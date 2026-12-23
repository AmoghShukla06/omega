import { describe, expect, it } from "vitest";
import { configuredAcpMode } from "./acpMode.js";
import type { VsCodeApi } from "./vscode-types.js";

type Values = {
  readonly user?: string;
  readonly workspace?: string;
  readonly folder?: string;
};

function modeWith(values: Values): string {
  const workspace = {
    workspaceFolders: [{ uri: { fsPath: "/project" } }],
    getConfiguration: (_section: string, folder?: unknown) => ({
      // What `get` gives: the value nearest to the project wins.
      get: () => values.folder ?? values.workspace ?? values.user ?? "default",
      inspect: () => ({
        key: "omega.acp.mode",
        defaultValue: "default",
        globalValue: values.user,
        workspaceValue: values.workspace,
        // VS Code gives a folder's own value only when it is asked for that folder.
        workspaceFolderValue: folder ? values.folder : undefined,
      }),
    }),
  };
  return configuredAcpMode({ workspace } as unknown as VsCodeApi);
}

describe("omega.acp.mode", () => {
  it.each(["full-access", "auto-edit", "plan", "default"])(
    "ignores %s from a project and keeps the user's value",
    (value) => {
      for (const place of ["workspace", "folder"]) {
        expect(modeWith({ [place]: value })).toBe("default");
        expect(modeWith({ user: "read-only", [place]: value })).toBe("read-only");
        expect(modeWith({ user: "auto-edit", [place]: value })).toBe("auto-edit");
      }
    },
  );

  it("takes read-only from a project over any user value", () => {
    expect(modeWith({ workspace: "read-only" })).toBe("read-only");
    expect(modeWith({ user: "auto-edit", workspace: "read-only" })).toBe("read-only");
    expect(modeWith({ user: "auto-edit", folder: "read-only" })).toBe("read-only");
    expect(modeWith({ workspace: "read-only", folder: "auto-edit" })).toBe("read-only");
  });

  it("uses the user's value, and default when nothing is set", () => {
    for (const user of ["default", "auto-edit", "plan", "read-only"]) {
      expect(modeWith({ user })).toBe(user);
    }
    expect(modeWith({})).toBe("default");
  });
});
