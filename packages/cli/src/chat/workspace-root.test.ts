import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatLaunchError } from "../chat-command/tui-routing.js";
import { chatLaunchWorkspaceRoot, workspaceRootLaunchError } from "./workspace-root.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("chat workspace root validation", () => {
  it("accepts an existing directory and resolves it", () => {
    const workspace = tempDir("omega-workspace-root-");

    expect(chatLaunchWorkspaceRoot(["--workspace", workspace])).toBe(path.resolve(workspace));
    expect(chatLaunchWorkspaceRoot([`--workspace=${workspace}`])).toBe(path.resolve(workspace));
    expect(workspaceRootLaunchError(["--workspace", workspace])).toBeUndefined();
  });

  it("rejects a missing workspace before startup", () => {
    const workspace = path.join(tempDir("omega-workspace-parent-"), "missing");

    expect(workspaceRootLaunchError(["--workspace", workspace])).toBe(
      `omega chat did not start: workspace not found: ${path.resolve(workspace)}.\n`,
    );
  });

  it("rejects a file workspace before startup", () => {
    const parent = tempDir("omega-workspace-file-");
    const workspace = path.join(parent, "not-a-folder");
    writeFileSync(workspace, "fixture", "utf8");

    expect(workspaceRootLaunchError(["--workspace", workspace])).toBe(
      `omega chat did not start: workspace is not a folder: ${path.resolve(workspace)}.\n`,
    );
  });

  it("returns exit 2 with a JSON error envelope", () => {
    const workspace = path.join(tempDir("omega-workspace-json-"), "missing");

    const refusal = chatLaunchError(["--json", "--workspace", workspace], process.env);

    expect(refusal).toEqual({
      message: `${JSON.stringify({
        ok: false,
        error: `omega chat did not start: workspace not found: ${path.resolve(workspace)}.`,
      })}\n`,
      exitCode: 2,
      stdout: true,
    });
  });
});
