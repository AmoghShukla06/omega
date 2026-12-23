import { describe, expect, it, vi } from "vitest";
import type { AcpClient } from "./acpClient.js";
import { configuredAcpMode } from "./acpMode.js";
import { OmegaChatViewProvider } from "./chatViewProvider.js";
import type { OmegaDiffProvider } from "./diffProvider.js";
import type { VsCodeApi } from "./vscode-types.js";

type Values = {
  readonly user?: string;
  readonly workspace?: string;
  readonly folder?: string;
};

function editorWith(values: Values): VsCodeApi {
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
  return { workspace, window: { showErrorMessage: vi.fn() } } as unknown as VsCodeApi;
}

function modeWith(values: Values): string {
  return configuredAcpMode(editorWith(values));
}

/** The mode the chat panel asks the server for when the first message starts a session. */
async function panelModeWith(values: Values): Promise<unknown> {
  const newSession = vi.fn(async () => undefined);
  const acp = {
    isConnected: true,
    currentSessionId: undefined,
    on: () => undefined,
    newSession,
    prompt: async () => ({ stopReason: "end_turn" }),
    listSessions: async () => [],
  };
  const panel = new OmegaChatViewProvider({
    vscode: editorWith(values),
    acp: acp as unknown as AcpClient,
    diffProvider: {} as OmegaDiffProvider,
    workspaceRoot: "/project",
  });
  await panel.sendPrompt("hello");
  expect(newSession).toHaveBeenCalledTimes(1);
  return (newSession.mock.calls[0] as unknown[] | undefined)?.[1];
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

  it("starts the chat panel's first session in the same mode", async () => {
    expect(await panelModeWith({ workspace: "full-access" })).toBe("default");
    expect(await panelModeWith({ folder: "full-access" })).toBe("default");
    expect(await panelModeWith({ user: "auto-edit", workspace: "read-only" })).toBe("read-only");
    expect(await panelModeWith({ user: "full-access" })).toBe("full-access");
  });

  it("uses the user's value, and default when nothing is set", () => {
    for (const user of ["default", "auto-edit", "plan", "read-only"]) {
      expect(modeWith({ user })).toBe(user);
    }
    expect(modeWith({})).toBe("default");
  });
});
