import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBaselineBashTools,
  type JsonObject,
  type Sandbox,
  type ToolDefinition,
} from "@omega/core";
import { chatSearchTool, workspaceSearchTool } from "./agent-runtime.js";
import { resolveFileMentions } from "./input-workflow.js";
import { createReadRootSandbox } from "./read-root-sandbox.js";

// What chat sends a model from the workspace, by any read-only route, follows the rules `file_read` follows.
// Every case starts many real searches or git commands, which a busy machine runs slowly.
vi.setConfig({ testTimeout: 60_000 });

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function workspace(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-model-reads-"));
  roots.push(root);
  write(root, files);
  return root;
}
function write(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
}
const tools = createBaselineBashTools({ loginShell: false });
async function run(
  name: string,
  input: JsonObject,
  sandbox: Sandbox,
): Promise<Record<string, unknown>> {
  const tool: ToolDefinition = [...tools, chatSearchTool(), workspaceSearchTool()].find(
    (candidate) => candidate.name === name,
  )!;
  return (await tool.execute(input, { sandbox } as never)) as Record<string, unknown>;
}
const ALL = { includeHidden: true, includeIgnored: true };
const FILES = {
  ".env": "MARK env\n",
  ".ssh/id": "MARK ssh\n",
  "secrets/a.txt": "MARK a\n",
  "secrets/.env": "MARK inner\n",
  "app.ts": "MARK app\n",
};

describe("chat's search tools and protected paths", () => {
  it("show nothing file_read refuses under chat's own policy, and say what was left out", async () => {
    const root = workspace(FILES);
    symlinkSync(".env", path.join(root, "link"));
    const sandbox = createReadRootSandbox({ primaryRoot: root });
    const found = await run("grep", { pattern: "MARK", ...ALL }, sandbox);
    expect(found["matches"]).toBe("./app.ts:1:MARK app\n");
    expect(found["protectedPathsSkipped"]).toEqual([".env", ".ssh", "secrets"]);
    expect((await run("find_files", { name: "*", ...ALL }, sandbox))["paths"]).toEqual(
      expect.not.arrayContaining(["./.env", "./.ssh/id", "./secrets/a.txt"]),
    );
    expect(JSON.stringify((await run("file_search", { query: "MARK" }, sandbox))["matches"])).toBe(
      '[{"path":"app.ts","line":1,"text":"MARK app"}]',
    );
    expect(
      JSON.stringify((await run("workspace_search", { query: "env" }, sandbox))["matches"]),
    ).toBe("[]");
    const mention = await resolveFileMentions("read @.env and @link and @secrets/a.txt", sandbox);
    expect(mention.input).not.toContain("MARK");
  });

  it("search a protected folder the operator added as a read dir, as file_read reads it", async () => {
    const root = workspace(FILES);
    symlinkSync("../.env", path.join(root, "secrets", "out"));
    const added: string[] = [];
    const sandbox = createReadRootSandbox({ primaryRoot: root, getExtraReadDirs: () => added });
    await expect(
      run("grep", { pattern: "MARK", path: "secrets", ...ALL }, sandbox),
    ).rejects.toThrow("protected path: secrets");
    added.push("secrets");
    expect(Buffer.from(await sandbox.readFileBytes("secrets/a.txt")).toString()).toBe("MARK a\n");
    await expect(sandbox.readFileBytes("secrets/.env")).rejects.toThrow("protected path");
    const whole = await run("grep", { pattern: "MARK", ...ALL }, sandbox);
    expect(String(whole["matches"]).trim().split("\n").sort()).toEqual([
      "./app.ts:1:MARK app",
      "./secrets/a.txt:1:MARK a",
    ]);
    const folder = await run("grep", { pattern: "MARK", path: "secrets", ...ALL }, sandbox);
    expect(folder["matches"]).toBe("secrets/a.txt:1:MARK a\n");
    expect(folder["protectedPathsSkipped"]).toEqual([".env"]);
    expect(
      (await run("grep", { pattern: "MARK", path: "secrets/a.txt" }, sandbox))["matches"],
    ).toBe("1:MARK a\n");
    expect(
      (await run("find_files", { name: "*", path: "secrets", ...ALL }, sandbox))["paths"],
    ).toEqual(["secrets/a.txt"]);
    for (const refused of ["secrets/.env", "secrets/out", ".env"]) {
      await expect(
        run("grep", { pattern: "MARK", path: refused, ...ALL }, sandbox),
        refused,
      ).rejects.toThrow("protected path");
    }
  });

  it("follow the wider reads of an isolated container session", async () => {
    const root = workspace({ ...FILES, ".omega/state.json": "MARK state\n" });
    const sandbox = createReadRootSandbox({ primaryRoot: root, containerFullAccess: true });
    const found = await run("grep", { pattern: "MARK", ...ALL }, sandbox);
    expect(String(found["matches"])).toContain("./.env:1:MARK env");
    expect(String(found["matches"])).not.toContain("MARK state");
    expect(found["protectedPathsSkipped"]).toEqual([".omega"]);
  });
});
