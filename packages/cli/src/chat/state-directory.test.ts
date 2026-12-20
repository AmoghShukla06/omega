import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyWorkspaceChatState, resolveChatStateDirectory } from "./state-directory.js";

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
});
