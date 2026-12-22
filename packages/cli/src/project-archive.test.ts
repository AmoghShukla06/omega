import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  exportProjectArchive,
  importProjectArchive,
  projectArchiveCommand,
  projectArchiveHelp,
} from "./project-archive.js";

const session = (workspace: string) => ({
  id: "record-1",
  agent: {
    id: "chat",
    name: "Chat",
    instructions: "Use the local workspace",
    model: "echo",
    skills: ["private-skill"],
  },
  input: {
    input: "",
    sessionId: "session-1",
    userId: "alice",
    workspaceId: path.basename(workspace),
  },
  status: "running",
  sessionId: "session-1",
  traceId: "trace-1",
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
  checkpoints: [],
  metadata: {
    chatSessionId: "session-1",
    chatSessionProtocol: "omega-chat-session-transcript/v0",
    projectId: path.basename(workspace),
    userId: "alice",
    transcript: [{ role: "user", content: "Keep this local conversation" }],
    backgroundTasks: [
      {
        id: "task-1",
        target: "coder",
        task: "work",
        status: "running",
        startedAt: "2026-12-20T00:00:00.000Z",
        carriedTurns: 0,
        worktree: {
          path: path.join(workspace, ".omega", "worktrees", "task-1"),
          branch: "task-1",
          baseRef: "main",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      },
    ],
    backgroundArtifacts: [
      {
        id: "artifact-1",
        taskId: "task-1",
        agent: "coder",
        scope: "all",
        task: "work",
        result: "done",
        createdAt: "2026-12-20T00:00:00.000Z",
        carriedTurns: 0,
        worktree: {
          path: path.join(workspace, ".omega", "worktrees", "task-1"),
          branch: "task-1",
          baseRef: "main",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      },
    ],
  },
});

describe("project archive", () => {
  it("round-trips allowlisted local state, remaps paths, recovers tasks, and omits secrets/worktrees", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-project-archive-"));
    const source = path.join(root, "source");
    const target = path.join(root, "relocated");
    await Promise.all([
      writeFile(path.join(root, ".keep"), "fixture"),
      writeFile(path.join(root, "unused"), "fixture"),
    ]);
    await mkdir(path.join(source, ".omega"), { recursive: true });
    await mkdir(target, { recursive: true });
    await writeFile(
      path.join(source, ".omega", "chat-sessions.json"),
      `${JSON.stringify([session(source)], null, 2)}\n`,
    );
    await writeFile(
      path.join(source, ".omega", "chat.config.json"),
      JSON.stringify({
        backend: "echo",
        model: "echo",
        tokenBudget: 1000,
        apiKey: "sk-this-must-not-travel",
        mcpServers: [{ name: "connector", command: "secret-tool" }],
        memoryStore: ".omega/memory.json",
        setup: { sandboxRoots: [path.join(source, "src")] },
      }),
    );

    const archive = path.join(root, "project.omega.json");
    await exportProjectArchive(archive, source);
    const archiveText = await readFile(archive, "utf8");
    expect(archiveText).not.toContain("sk-this-must-not-travel");
    expect(archiveText).not.toContain("mcpServers");
    expect(archiveText).not.toContain("worktree");
    expect(archiveText).toContain("$OMEGA_WORKSPACE/src");

    const imported = await importProjectArchive(archive, target);
    expect(imported.sessions).toBe(1);
    expect(imported.staleTasks).toBe(1);
    const restored = JSON.parse(
      await readFile(path.join(target, ".omega", "chat-sessions.json"), "utf8"),
    ) as {
      input: Record<string, unknown>;
      metadata: Record<string, unknown>;
      status: string;
    }[];
    expect(restored[0]!.input.userId).toBe("alice");
    expect(restored[0]!.metadata.projectId).toBe(path.basename(target));
    expect(restored[0]!.metadata.userId).toBe("alice");
    expect(restored[0]!.status).toBe("failed");
    expect(restored[0]!.metadata.backgroundTasks).toMatchObject([{ status: "stale" }]);
    expect(JSON.stringify(restored)).not.toContain("worktree");
    const config = JSON.parse(
      await readFile(path.join(target, ".omega", "chat.config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(config).toEqual({
      backend: "echo",
      model: "echo",
      tokenBudget: 1000,
      setup: { sandboxRoots: [path.join(target, "src")] },
    });
    await rm(root, { recursive: true, force: true });
  });

  it("refuses an existing managed target without changing it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-project-archive-target-"));
    const source = path.join(root, "source");
    const target = path.join(root, "target");
    await mkdir(path.join(source, ".omega"), { recursive: true });
    await mkdir(path.join(target, ".omega"), { recursive: true });
    await writeFile(path.join(source, ".omega", "chat-sessions.json"), "[]\n");
    const archive = path.join(root, "project.omega.json");
    await exportProjectArchive(archive, source);
    const existing = "do not overwrite";
    await writeFile(path.join(target, ".omega", "chat.config.json"), existing);
    await expect(importProjectArchive(archive, target)).rejects.toThrow(
      "refusing to overwrite existing .omega/chat.config.json",
    );
    expect(await readFile(path.join(target, ".omega", "chat.config.json"), "utf8")).toBe(existing);
    await rm(root, { recursive: true, force: true });
  });

  it("documents the project snapshot commands and owns command help", async () => {
    expect(projectArchiveHelp()).toContain("omega project import <archive>");
    const lines: string[] = [];
    expect(await projectArchiveCommand(["--help"], { print: (line) => lines.push(line) })).toBe(0);
    expect(lines[0]).toBe(projectArchiveHelp());
  });

  it("uses the captured regex helper for secret-value sanitization", async () => {
    const source = await readFile(new URL("./project-archive.ts", import.meta.url), "utf8");
    expect(source).toContain("regExpTest(SECRET_VALUE, remapped)");
    expect(source).not.toContain("SECRET_VALUE.test(");
  });
});
