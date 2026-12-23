import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatAgent } from "./agent-runtime.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import {
  assertWorkspaceConfinedPath,
  createRewindCheckpointMiddleware,
  createRewindCheckpointStore,
  rewindCheckpointStoreForApp,
  RewindWorkspaceConfinementError
} from "./rewind-checkpoints.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(): string {
  const dir = makeTempDir("omega-rewind-git-");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Omega Test"], { cwd: dir });
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("git-backed rewind checkpoints", () => {
  it("captures a git tree snapshot, previews unified diff on dry-run without mutating, and restores files cleanly", async () => {
    const repo = initTempGitRepo();
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "app.ts"), "export const version = 1;\nexport const stable = true;\n");
    writeFileSync(path.join(repo, "src", "legacy.ts"), "export const legacy = true;\n");
    writeFileSync(path.join(repo, ".gitignore"), "ignored.log\n");
    execFileSync("git", ["add", "src/app.ts", "src/legacy.ts", ".gitignore"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });

    // Pre-existing untracked and gitignored files that must never be deleted on restore.
    writeFileSync(path.join(repo, "notes.txt"), "keep my personal notes\n");
    writeFileSync(path.join(repo, "ignored.log"), "keep ignored output\n");

    const store = createRewindCheckpointStore({ workspaceRoot: repo });
    const cp1 = await store.captureCheckpoint({ label: "turn-1" });

    expect(cp1.backend).toBe("git");
    expect(cp1.treeOid).toMatch(/^[0-9a-f]{40}$/u);
    expect(cp1.fileCount).toBe(3);
    expect(cp1.baselineUntrackedCount).toBe(1);

    // Verify the snapshot tree exists in git objects and real index stayed clean.
    const listedTree = execFileSync("git", ["ls-tree", "-r", "--name-only", cp1.treeOid!], { cwd: repo, encoding: "utf8" });
    expect(listedTree).toContain("src/app.ts");
    expect(listedTree).toContain("src/legacy.ts");
    expect(listedTree).not.toContain("notes.txt");

    // Simulate mutating turn: modify tracked file, delete tracked file, create new file.
    writeFileSync(path.join(repo, "src", "app.ts"), "export const version = 2;\nexport const stable = true;\n");
    rmSync(path.join(repo, "src", "legacy.ts"));
    writeFileSync(path.join(repo, "src", "created.ts"), "export const created = 42;\n");

    // Dry-run computes accurate diff preview without modifying any files.
    const preview = await store.previewRewind(1);
    expect(preview.applied).toBe(false);
    expect(preview.dryRun).toBe(true);
    expect(preview.checkpoint?.id).toBe(cp1.id);
    expect(preview.diff?.added).toEqual(["src/legacy.ts"]);
    expect(preview.diff?.modified).toEqual(["src/app.ts"]);
    expect(preview.diff?.deleted).toEqual(["src/created.ts"]);
    expect(preview.diff?.preservedUntracked).toEqual(["notes.txt"]);
    expect(preview.diff?.totalFilesChanged).toBe(3);
    expect(preview.diff?.unifiedDiff).toContain("--- a/src/app.ts");
    expect(preview.diff?.unifiedDiff).toContain("-export const version = 2;");
    expect(preview.diff?.unifiedDiff).toContain("+export const version = 1;");
    expect(preview.diff?.unifiedDiff).toContain("+++ b/src/legacy.ts");
    expect(preview.diff?.unifiedDiff).toContain("--- a/src/created.ts");

    // Confirm dry-run did not touch disk.
    expect(readFileSync(path.join(repo, "src", "app.ts"), "utf8")).toContain("version = 2");
    expect(existsSync(path.join(repo, "src", "legacy.ts"))).toBe(false);
    expect(existsSync(path.join(repo, "src", "created.ts"))).toBe(true);

    // Apply restore: modified restored, deleted recreated, post-checkpoint file removed, untracked + ignored preserved.
    const restored = await store.restoreRewind(1, { dryRun: false, trimTurns: false });
    expect(restored.applied).toBe(true);
    expect(restored.dryRun).toBe(false);
    expect(readFileSync(path.join(repo, "src", "app.ts"), "utf8")).toBe("export const version = 1;\nexport const stable = true;\n");
    expect(readFileSync(path.join(repo, "src", "legacy.ts"), "utf8")).toBe("export const legacy = true;\n");
    expect(existsSync(path.join(repo, "src", "created.ts"))).toBe(false);
    expect(readFileSync(path.join(repo, "notes.txt"), "utf8")).toBe("keep my personal notes\n");
    expect(readFileSync(path.join(repo, "ignored.log"), "utf8")).toBe("keep ignored output\n");
  });

  it("supports multi-turn rewind checkpoints while preserving pre-existing untracked files across turns", async () => {
    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, "app.txt"), "v0\n");
    execFileSync("git", ["add", "app.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "v0"], { cwd: repo });
    writeFileSync(path.join(repo, "preexisting.txt"), "untracked-before-session\n");

    const store = createRewindCheckpointStore({ workspaceRoot: repo });

    // Turn 1: edits app.txt to v1 and creates feature.txt.
    await store.captureCheckpoint({ label: "before-turn-1" });
    writeFileSync(path.join(repo, "app.txt"), "v1\n");
    writeFileSync(path.join(repo, "feature.txt"), "feature-v1\n");

    // Turn 2: edits app.txt to v2 and feature.txt to feature-v2.
    await store.captureCheckpoint({ label: "before-turn-2" });
    writeFileSync(path.join(repo, "app.txt"), "v2\n");
    writeFileSync(path.join(repo, "feature.txt"), "feature-v2\n");

    // Rewind 1 turn restores pre-Turn-2 (keeps Turn 1's edits and feature.txt v1).
    const r1 = await store.restoreRewind(1, { dryRun: false, trimTurns: false });
    expect(r1.applied).toBe(true);
    expect(readFileSync(path.join(repo, "app.txt"), "utf8")).toBe("v1\n");
    expect(readFileSync(path.join(repo, "feature.txt"), "utf8")).toBe("feature-v1\n");
    expect(readFileSync(path.join(repo, "preexisting.txt"), "utf8")).toBe("untracked-before-session\n");

    // Rewind 2 turns restores pre-Turn-1 (reverts app.txt to v0 and removes feature.txt, keeps preexisting.txt).
    const r2 = await store.restoreRewind(2, { dryRun: false, trimTurns: true });
    expect(r2.applied).toBe(true);
    expect(readFileSync(path.join(repo, "app.txt"), "utf8")).toBe("v0\n");
    expect(existsSync(path.join(repo, "feature.txt"))).toBe(false);
    expect(readFileSync(path.join(repo, "preexisting.txt"), "utf8")).toBe("untracked-before-session\n");
  });

  it("handles non-git workspace fallback with manifest snapshot, preview, and restore", async () => {
    const dir = makeTempDir("omega-rewind-nongit-");
    writeFileSync(path.join(dir, "config.json"), '{"mode":"initial"}\n');
    writeFileSync(path.join(dir, "unmanaged.txt"), "leave me alone\n");

    const store = createRewindCheckpointStore({ workspaceRoot: dir });
    const cp = await store.captureCheckpoint({ managedPaths: ["config.json"] });
    expect(cp.backend).toBe("manifest");
    expect(cp.treeOid).toBeUndefined();

    writeFileSync(path.join(dir, "config.json"), '{"mode":"broken"}\n');
    writeFileSync(path.join(dir, "unmanaged.txt"), "user updated this\n");

    const preview = await store.previewRewind(1);
    expect(preview.dryRun).toBe(true);
    expect(preview.diff?.backend).toBe("manifest");
    expect(preview.diff?.modified).toEqual(["config.json"]);
    expect(preview.diff?.preservedUntracked).toContain("unmanaged.txt");

    const restored = await store.restoreRewind(1);
    expect(restored.applied).toBe(true);
    expect(readFileSync(path.join(dir, "config.json"), "utf8")).toBe('{"mode":"initial"}\n');
    expect(readFileSync(path.join(dir, "unmanaged.txt"), "utf8")).toBe("user updated this\n");
  });

  it("rejects path traversal, reserved directories, and symlinks escaping workspace root", async () => {
    const outsideDir = makeTempDir("omega-rewind-outside-");
    const outsideFile = path.join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "outside-secret-content\n");

    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, "safe.txt"), "original\n");
    execFileSync("git", ["add", "safe.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });

    // Path traversal & absolute path & reserved directory rejections.
    expect(() => assertWorkspaceConfinedPath(repo, "../outside.txt")).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, "sub/../../outside.txt")).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, outsideFile)).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, ".git/config")).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, ".omega/hooks.json")).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, "bad\u0000name.txt")).toThrow(RewindWorkspaceConfinementError);

    // Symlink leaf and symlinked parent directory escaping workspace root.
    symlinkSync(outsideFile, path.join(repo, "escape-file.txt"));
    symlinkSync(outsideDir, path.join(repo, "escape-dir"));
    expect(() => assertWorkspaceConfinedPath(repo, "escape-file.txt")).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, "escape-dir/secret.txt")).toThrow(RewindWorkspaceConfinementError);

    // Explicit managedPaths with escaping symlink or traversal must reject.
    const store = createRewindCheckpointStore({ workspaceRoot: repo });
    await expect(store.captureCheckpoint({ managedPaths: ["../secret.txt"] })).rejects.toThrow(RewindWorkspaceConfinementError);
    await expect(store.captureCheckpoint({ managedPaths: ["escape-file.txt"] })).rejects.toThrow(RewindWorkspaceConfinementError);

    // Clean capture, then attacker replaces tracked file with a symlink pointing outside workspace before restore.
    rmSync(path.join(repo, "escape-file.txt"));
    rmSync(path.join(repo, "escape-dir"));
    await store.captureCheckpoint({ label: "clean" });
    rmSync(path.join(repo, "safe.txt"));
    symlinkSync(outsideFile, path.join(repo, "safe.txt"));

    const result = await store.restoreRewind(1);
    expect(result.applied).toBe(false);
    expect(result.reason).toBe("confinement-error");
    // Outside file must remain completely untouched.
    expect(readFileSync(outsideFile, "utf8")).toBe("outside-secret-content\n");
  });

  it("captures pre-turn checkpoints automatically via createChatOmegaRuntime middleware before mutating tools", async () => {
    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, "target.txt"), "before-agent-edit\n");
    execFileSync("git", ["add", "target.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });

    const editTool: ToolDefinition = {
      name: "write_file",
      description: "Write content to a file in the workspace.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: false
      },
      annotations: { readOnly: false },
      execute(args) {
        const record = args as { path: string; content: string };
        writeFileSync(path.join(repo, record.path), record.content);
        return { ok: true };
      }
    };

    let callCount = 0;
    const provider: ModelProvider = {
      id: "rewind-middleware-provider",
      supports: ["text"],
      async generate(_request: ModelRequest): Promise<ModelResponse> {
        callCount += 1;
        if (callCount === 1) {
          return {
            content: "Editing target.txt.",
            toolCalls: [{ id: "call-1", name: "write_file", arguments: { path: "target.txt", content: "after-agent-edit\n" } }]
          };
        }
        return { content: "Done editing." };
      }
    };
    const approveTool: ToolApprovalHandler = () => ({ approved: true });

    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools: [editTool],
      alwaysVisibleToolNames: [editTool.name],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env: {} },
      forgeHost: { workspaceRoot: repo }
    });

    const boundStore = rewindCheckpointStoreForApp(runtime.app);
    expect(boundStore).toBeDefined();
    expect(boundStore).toBe(runtime.rewindCheckpoints);

    const agent = chatAgent(provider.id, [editTool], undefined, { toolSurface: runtime.toolSurface });
    runtime.app.registerAgent(agent);
    await runtime.app.run(agent.spec.id, { input: "Update target.txt" });

    expect(readFileSync(path.join(repo, "target.txt"), "utf8")).toBe("after-agent-edit\n");
    expect(boundStore!.listCheckpoints().length).toBe(1);

    const restored = await boundStore!.restoreRewind(1);
    expect(restored.applied).toBe(true);
    expect(readFileSync(path.join(repo, "target.txt"), "utf8")).toBe("before-agent-edit\n");
  });

  it("keeps user edits when the agent ran a shell command or wrote a file that was untracked before the session", async () => {
    for (const call of [
      { name: "shell", arguments: { command: "make" } },
      { name: "write_file", arguments: { path: "draft.txt", content: "agent draft\n" } }
    ]) {
      const repo = initTempGitRepo();
      writeFileSync(path.join(repo, "app.txt"), "v0\n");
      execFileSync("git", ["add", "app.txt"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "v0"], { cwd: repo });
      writeFileSync(path.join(repo, "draft.txt"), "my draft\n");

      const store = createRewindCheckpointStore({ workspaceRoot: repo });
      const middleware = createRewindCheckpointMiddleware({ store, tools: [] });
      const context = { agent: { id: "chat" } } as never;
      await middleware.beforeAgent?.({ agentId: "chat" } as never);
      await middleware.beforeTool?.({ id: "call-1", ...call }, context);
      writeFileSync(path.join(repo, "app.txt"), "my edit\n");

      const restored = await store.restoreRewind(1);
      expect(restored).toMatchObject({ applied: false, reason: "no-file-changes" });
      expect(restored.diff?.notRestoredByDefault).toEqual(["app.txt"]);
      expect(readFileSync(path.join(repo, "app.txt"), "utf8")).toBe("my edit\n");
    }
  });
});
