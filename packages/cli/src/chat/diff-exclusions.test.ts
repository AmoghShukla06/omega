import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatDiffPathspecs } from "./diff-exclusions.js";
import {
  type ChatBackgroundWorktree,
  summarizeBackgroundWorktree,
} from "./background-worktrees.js";
import {
  createPromptWorkflowSlashCommands,
  type PromptWorkflowSlashContext,
} from "./prompt-workflow-surface.js";
import { readWorkspaceDiff } from "./tui/workspace-diff.js";

// Every case starts many real searches or git commands, which a busy machine runs slowly.
vi.setConfig({ testTimeout: 60_000 });

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function workspace(files: Record<string, string>, parent = tmpdir()): string {
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(path.join(parent, "omega-model-reads-"));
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
function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd: root,
    stdio: "ignore",
  });
}

describe("diffs chat puts in a model prompt and protected paths", () => {
  function changed(parent?: string): string {
    const root = workspace(
      {
        "app.ts": "one\n",
        ".env": "OLD env\n",
        "secrets/a.txt": "OLD a\n",
        "pkg/secrets/b.ts": "one\n",
        "pkg/.env": "OLD nested\n",
        "pkg/.env.example": "one\n",
        ".env.local": "OLD local\n",
        "pkg/.env.staging.local": "OLD staging\n",
        "pkg/.env.local.example": "one\n",
        "pkg/.env.d/a.txt": "OLD d\n",
      },
      parent,
    );
    git(root, "init", "-q");
    git(root, "add", "-A", "-f");
    git(root, "commit", "-qm", "init");
    write(root, { "app.ts": "two\n", ".env": "MARK env\n", "pkg/secrets/b.ts": "two\n" });
    write(root, { "pkg/.env": "MARK nested\n", "pkg/.env.example": "two\n" });
    write(root, { ".env.local": "MARK local\n", "pkg/.env.staging.local": "MARK staging\n" });
    write(root, { "pkg/.env.local.example": "two\n", "pkg/.env.d/a.txt": "MARK d\n" });
    rmSync(path.join(root, "secrets"), { recursive: true });
    return root;
  }

  it("the reviewer's workspace diff leaves them out, untracked files and links included", async () => {
    const root = changed();
    write(root, { ".ssh/id": "MARK ssh\n", "pkg/.ssh/id": "MARK ssh\n", "new.txt": "fresh\n" });
    write(root, { "pkg/.env.new": "MARK new\n", "pkg/.env.new.sample": "sample\n" });
    symlinkSync(".env", path.join(root, "link"));
    const diff = (await readWorkspaceDiff(root))!;
    expect(diff).toContain("+two");
    expect(diff).toContain("+fresh");
    expect(diff).toContain("pkg/secrets/b.ts");
    for (const template of [".env.example", ".env.local.example", ".env.new.sample"])
      expect(diff).toContain(`b/pkg/${template}`);
    expect(diff).not.toMatch(/b\/(?:pkg\/)?\.env(?:\.local|\.new|\.staging\.local)?$/mu);
    expect(diff).toContain("protected paths");
    expect(diff).not.toMatch(/MARK|OLD/u);
  });

  it("/review leaves them out for every scope", async () => {
    const root = changed();
    const scopes = ["--uncommitted", "--staged", "--commit HEAD", "--base HEAD~1"];
    const prompt = async (scope: string, workspace = root): Promise<string> => {
      const ctx: PromptWorkflowSlashContext = { pendingTurnInput: undefined };
      const out: string[] = [];
      const command = createPromptWorkflowSlashCommands<PromptWorkflowSlashContext>({
        io: {
          stdout: {
            write: (text: string) => {
              out.push(text);
              return true;
            },
          },
          workspace,
        },
        json: false,
      }).find((candidate) => candidate.name === "/review")!;
      await command.run(`/review ${scope}`, ctx);
      return `${String(ctx.pendingTurnInput)}\n${out.join("")}`;
    };
    expect(await prompt("--uncommitted")).toContain("+two");
    expect(await prompt("--uncommitted")).toContain("b/pkg/.env.local.example");
    // Files git does not track yet, also in a repository without a commit.
    const untracked = { "pkg/new.txt": "fresh\n", "pkg/.env.new": "MARK new\n" };
    write(root, { ...untracked, "pkg/.env.new.sample": "sample\n", "pkg/.ssh/id": "MARK ssh\n" });
    const unborn = workspace({ ...untracked, "pkg/.env.new.sample": "sample\n", ".env": "MARK\n" });
    git(unborn, "init", "-q");
    for (const folder of [root, path.join(root, "pkg"), unborn]) {
      const text = await prompt("--uncommitted", folder);
      expect(text, folder).toContain("+fresh");
      expect(text, folder).toContain("+sample");
      expect(text, folder).not.toMatch(/MARK|OLD/u);
    }
    git(root, "add", "-A", "-f");
    expect(await prompt("--staged")).toContain("+two");
    git(root, "commit", "-qm", "next");
    for (const scope of scopes) expect(await prompt(scope), scope).not.toMatch(/MARK|OLD/u);
    expect(await prompt("--commit HEAD")).toContain("+two");
    // Chat opened in a folder of the repository: git still shows the rest of it.
    const inside = path.join(root, "pkg");
    expect(await prompt("--commit HEAD", inside)).toContain("+two");
    for (const scope of scopes) expect(await prompt(scope, inside), scope).not.toMatch(/MARK|OLD/u);
  });

  it("a background lane's diff excerpt leaves them out, and its status still names the change", async () => {
    // Only a checkout in the background worktree area is summarized.
    const root = changed(path.join(tmpdir(), "omega-chat-worktrees"));
    const lane = { path: root, branch: "lane", baseRef: "HEAD" } as ChatBackgroundWorktree;
    // The first file git lists, in a folder whose name starts with white space.
    for (const first of [" ", ...(process.platform === "win32" ? [] : ["\t", "\n"])]) {
      const file = `${first}lead/.env.local`;
      mkdirSync(path.join(root, `${first}lead`));
      writeFileSync(path.join(root, file), "MARK lead\n");
      git(root, "add", "-f", file);
      const { diffSummary } = await summarizeBackgroundWorktree(lane);
      expect(diffSummary, JSON.stringify(first)).toContain("+two");
      expect(diffSummary, JSON.stringify(first)).not.toMatch(/MARK|OLD/u);
      git(root, "rm", "-q", "-f", file);
    }
    const summary = await summarizeBackgroundWorktree(lane);
    expect(summary.diffSummary).toContain("+two");
    expect(summary.diffSummary).not.toMatch(/MARK|OLD/u);
    expect(summary.diffSummary).toContain("b/pkg/.env.local.example");
    expect(summary.status).toContain(".env");
  });

  it("leaves the templates out too when git cannot list the changed files", async () => {
    const pathspecs = await chatDiffPathspecs("/w", async () => {
      throw new Error("git failed");
    });
    expect(pathspecs.some((entry) => /exclude,glob.*\*\*\/\.env\.\*$/u.test(entry))).toBe(true);
  });
});
