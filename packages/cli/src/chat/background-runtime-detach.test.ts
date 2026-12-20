import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

class HangingCoderProvider implements ModelProvider {
  readonly id = "hanging-coder";
  readonly supports = ["text"] as const;
  sawAbort = false;
  readonly started: Promise<void>;
  private markStarted: () => void = () => {};

  constructor() {
    this.started = new Promise<void>((resolve) => {
      this.markStarted = resolve;
    });
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.markStarted();
    const signal = request.signal;
    return await new Promise<ModelResponse>((_resolve, reject) => {
      if (signal === undefined) {
        reject(new Error("background runtime did not provide an abort signal"));
        return;
      }
      if (signal.aborted) {
        this.sawAbort = true;
        reject(new Error("aborted before provider start"));
        return;
      }
      signal.addEventListener("abort", () => {
        this.sawAbort = true;
        reject(new Error("aborted during provider run"));
      }, { once: true });
    });
  }
}

describe("background runtime detach-for-exit", () => {
  // DEFECT 1 (2026-08-05 live audit case 2f): a settled society turn left member lanes streaming;
  // the headless line-mode exit never touched the runtime, so the lanes' sockets pinned the event
  // loop 5.5+ minutes. detachForExit aborts the lane TRANSPORT (synchronous, nothing awaited)
  // while leaving the durable record "running" — resumable as "stale" next session.
  it("aborts in-flight lanes without cancelling their durable record, and rejects late starts", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-runtime-detach-"));
    const provider = new HangingCoderProvider();
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "fixture",
      model: provider.id,
      tools: [],
    };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "detach-session", workspaceId: "detach-project" },
      metadata: { chatSessionId: "detach-session", projectId: "detach-project" },
    });
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [],
      io: {},
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord,
      sessionId: "detach-session",
      projectId: "detach-project",
      workspaceRoot,
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      subagents: [{
        id: "coder",
        name: "Coder",
        scope: "read-only",
        instructions: "Hold the lane until exit.",
      }],
    });

    try {
      const started = await runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "hold this lane until exit",
      });
      expect(started).toMatchObject({ ok: true, id: "bg-1" });
      await provider.started;

      runtime.detachForExit();
      // Give the aborted lane's rejection handler a turn to (not) mutate the record.
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(provider.sawAbort).toBe(true);
      // Unlike shutdown(): the record is NOT marked cancelled — "running" restores as resumable
      // "stale" on the next session, the same contract a crashed process leaves behind.
      expect(runtime.tasks).toMatchObject([{ id: "bg-1", status: "running" }]);
      const persisted = (await sessionStore.list()).find((record) => record.id === sessionRecord.id);
      const persistedTasks = persisted?.metadata?.backgroundTasks as readonly { status?: string }[] | undefined;
      expect(persistedTasks?.[0]).toMatchObject({ status: "running" });

      // Admission closed: a late tool completion cannot launch behind the exiting process.
      await expect(runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "must not launch after detach",
      })).resolves.toEqual({ ok: false, reason: "background_runtime_shutdown" });
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("keeps detached lanes resumable through shutdown and preserves their worktree", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-runtime-detach-worktree-"));
    git(workspaceRoot, ["init", "--quiet"]);
    git(workspaceRoot, ["config", "user.email", "runtime-detach@example.invalid"]);
    git(workspaceRoot, ["config", "user.name", "Runtime detach test"]);
    git(workspaceRoot, ["commit", "--allow-empty", "--quiet", "-m", "fixture"]);

    const provider = new HangingCoderProvider();
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "fixture",
      model: provider.id,
      tools: [],
    };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "detach-worktree-session", workspaceId: "detach-worktree-project" },
      metadata: { chatSessionId: "detach-worktree-session", projectId: "detach-worktree-project" },
    });
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [],
      io: {},
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord,
      sessionId: "detach-worktree-session",
      projectId: "detach-worktree-project",
      workspaceRoot,
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      subagents: [{
        id: "coder",
        name: "Coder",
        scope: "all",
        instructions: "Hold the lane until exit.",
      }],
    });

    let worktreePath: string | undefined;
    let branch: string | undefined;
    try {
      const started = await runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "hold this lane until exit",
      });
      expect(started).toMatchObject({ ok: true, id: "bg-1" });
      if (!started.ok || started.worktree === undefined) {
        throw new Error("expected a write-scoped lane worktree");
      }
      worktreePath = started.worktree.path;
      branch = started.worktree.branch;
      await provider.started;

      runtime.detachForExit();
      await runtime.shutdown();

      expect(provider.sawAbort).toBe(true);
      expect(runtime.tasks).toMatchObject([{ id: "bg-1", status: "running", worktree: { path: worktreePath } }]);
      expect(git(workspaceRoot, ["worktree", "list", "--porcelain"])).toContain(worktreePath);
      const persisted = (await sessionStore.list()).find((record) => record.id === sessionRecord.id);
      expect(persisted).toBeDefined();
      if (persisted === undefined) {
        throw new Error("expected the detached task checkpoint");
      }
      const persistedTasks = persisted.metadata?.backgroundTasks as readonly { status?: string; worktree?: { path?: string } }[] | undefined;
      expect(persistedTasks?.[0]).toMatchObject({ status: "running", worktree: { path: worktreePath } });
    } finally {
      await runtime.shutdown();
      if (worktreePath !== undefined) {
        try {
          git(workspaceRoot, ["worktree", "remove", "--force", worktreePath]);
        } catch {
          // The runtime may already have removed the checkout after a failed setup.
        }
      }
      if (branch !== undefined) {
        try {
          git(workspaceRoot, ["branch", "-D", branch]);
        } catch {
          // The branch may not have been created if checkout setup failed.
        }
      }
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
