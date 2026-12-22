import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  copyWorkspaceChatState,
  resolveChatStateDirectory,
  resolveChatStateLocation,
  withConfiguredChatStateDirectory,
} from "./state-directory.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("chat state directory", () => {
  it("copies private .omega state to the keyed user location without deleting the source", () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-state-workspace-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "omega-state-root-"));
    roots.push(workspace, stateRoot);
    const source = path.join(workspace, ".omega");
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, "chat-memory.json"), "memory\n", { encoding: "utf8" });
    writeFileSync(path.join(source, "team-policy.md"), "keep in project\n", { encoding: "utf8" });

    const result = copyWorkspaceChatState(workspace, { OMEGA_STATE_DIR: stateRoot });
    expect(result.ok).toBe(true);
    const target = resolveChatStateDirectory(workspace, { OMEGA_STATE_DIR: stateRoot });
    expect(readFileSync(path.join(target, "chat-memory.json"), "utf8")).toBe("memory\n");
    expect(() => readFileSync(path.join(target, "team-policy.md"), "utf8")).toThrow();
    expect(readFileSync(path.join(source, "chat-memory.json"), "utf8")).toBe("memory\n");
  });

  it("gives the stores and /status one path when config and XDG_STATE_HOME are both set", () => {
    const workspace = "/work/project";
    const env: NodeJS.ProcessEnv = { XDG_STATE_HOME: "/tmp/xdg-state" };
    const storeEnv = withConfiguredChatStateDirectory({ env }, workspace, "/srv/omega-state").env;
    const status = resolveChatStateDirectory(workspace, env, "/srv/omega-state");
    expect(status.startsWith(path.join("/srv/omega-state", "projects"))).toBe(true);
    expect(resolveChatStateDirectory(workspace, storeEnv)).toBe(status);
    // XDG_STATE_HOME alone moves nothing.
    expect(resolveChatStateLocation(workspace, env)).toEqual({
      directory: path.join(workspace, ".omega"),
      source: "workspace",
    });
    expect(withConfiguredChatStateDirectory({ env }, workspace).env).toBe(env);
  });

  it("expands ~ and refuses a relative state directory instead of writing under the current directory", () => {
    const workspace = "/work/project";
    expect(
      resolveChatStateDirectory(workspace, {}, "~/state/omega").startsWith(
        path.join(homedir(), "state", "omega", "projects"),
      ),
    ).toBe(true);
    expect(
      resolveChatStateDirectory(workspace, { OMEGA_STATE_DIR: "~/s" }).startsWith(
        path.join(homedir(), "s", "projects"),
      ),
    ).toBe(true);
    for (const location of [
      resolveChatStateLocation(workspace, {}, "state/omega"),
      resolveChatStateLocation(workspace, { OMEGA_STATE_DIR: "./state" }),
      resolveChatStateLocation(workspace, { OMEGA_CHAT_STATE_DIR: "rel" }),
    ]) {
      expect(location.directory).toBe(path.join(workspace, ".omega"));
      expect(location.source).toBe("workspace");
      expect(location.warning).toContain("relative state directory");
    }
    expect(withConfiguredChatStateDirectory({ env: {} }, workspace, "state/omega").env).toEqual({});
  });
});
