import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { gitWorkspace, LaneMergeProvider, laneRuntime, runLane, writeFiles } from "./background-merge.test-helper.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

interface WorktreeRecord {
  readonly path: string;
  readonly branch?: string;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function worktreeRecords(workspaceRoot: string): readonly WorktreeRecord[] {
  return git(workspaceRoot, ["worktree", "list", "--porcelain"])
    .split("\n\n")
    .flatMap((record) => {
      const lines = record.split("\n");
      const worktree = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      if (worktree === undefined) {
        return [];
      }
      const branch = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
      return [{ path: worktree, ...(branch !== undefined ? { branch } : {}) }];
    });
}

function worktreeRecordKey(record: WorktreeRecord): string {
  return `${record.path}\u0000${record.branch ?? ""}`;
}

function removeNewWorktrees(workspaceRoot: string, baseline: readonly WorktreeRecord[]): void {
  const baselineKeys = new Set(baseline.map(worktreeRecordKey));
  for (const record of worktreeRecords(workspaceRoot)) {
    if (baselineKeys.has(worktreeRecordKey(record))) {
      continue;
    }
    try {
      git(workspaceRoot, ["worktree", "remove", "--force", record.path]);
    } catch {
      // The temporary repository is deleted below; this remains best-effort test cleanup only.
    }
    if (record.branch?.startsWith("refs/heads/omega/chat/") === true) {
      try {
        git(workspaceRoot, ["branch", "-D", record.branch.slice("refs/heads/".length)]);
      } catch {
        // A failed branch deletion is reported by the exact registration assertion in the test.
      }
    }
  }
  try {
    git(workspaceRoot, ["worktree", "prune"]);
  } catch {
    // The repository may already be gone after a failed fixture setup.
  }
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

describe("background runtime shutdown", () => {
  it("cancels registered lanes, removes their checkout/branch, checkpoints terminal state, and rejects late starts", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-runtime-shutdown-"));
    git(workspaceRoot, ["init", "--quiet"]);
    git(workspaceRoot, ["config", "user.email", "runtime-shutdown@example.invalid"]);
    git(workspaceRoot, ["config", "user.name", "Runtime shutdown test"]);
    git(workspaceRoot, ["commit", "--allow-empty", "--quiet", "-m", "fixture"]);
    const baseline = worktreeRecords(workspaceRoot);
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
      input: { input: "", sessionId: "shutdown-session", workspaceId: "shutdown-project" },
      metadata: { chatSessionId: "shutdown-session", projectId: "shutdown-project" },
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
      sessionId: "shutdown-session",
      projectId: "shutdown-project",
      workspaceRoot,
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      subagents: [{
        id: "coder",
        name: "Coder",
        scope: "all",
        instructions: "Make a focused fixture edit.",
      }],
    });

    try {
      const started = await runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "hold this lane until shutdown",
      });
      expect(started).toMatchObject({ ok: true, id: "bg-1" });
      await provider.started;
      const branch = started.worktree?.branch;
      expect(branch).toBeDefined();
      const lanePath = started.worktree?.path;
      expect(lanePath).toBeDefined();
      writeFileSync(path.join(lanePath!, "recovered.txt"), "keep this patch\\n");
      expect(worktreeRecords(workspaceRoot)).toHaveLength(baseline.length + 1);

      await runtime.shutdown();
      await runtime.shutdown();

      expect(provider.sawAbort).toBe(true);
      expect(runtime.tasks).toMatchObject([{ id: "bg-1", status: "cancelled" }]);
      expect(runtime.tasks[0]?.worktree).toBeUndefined();
      expect(worktreeRecords(workspaceRoot).map(worktreeRecordKey).sort())
        .toEqual(baseline.map(worktreeRecordKey).sort());
      expect(() => git(workspaceRoot, ["rev-parse", "--verify", branch!])).toThrow();

      const persisted = (await sessionStore.list()).find((record) => record.id === sessionRecord.id);
      const persistedTasks = persisted?.metadata?.backgroundTasks as readonly { status?: string; worktree?: unknown; recoveryPatch?: unknown }[] | undefined;
      expect(persistedTasks?.[0]).toMatchObject({ status: "cancelled" });
      expect(persistedTasks?.[0]?.worktree).toBeUndefined();
      expect(persistedTasks?.[0]?.recoveryPatch).toMatchObject({ files: 1 });

      // This call models a late tool completion trying to launch after the controller has already
      // shut down. Admission is closed before worktree preparation, so registration count stays exact.
      await expect(runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "must not create a checkout after shutdown",
      })).resolves.toEqual({ ok: false, reason: "background_runtime_shutdown" });
      expect(worktreeRecords(workspaceRoot).map(worktreeRecordKey).sort())
        .toEqual(baseline.map(worktreeRecordKey).sort());
    } finally {
      try {
        await runtime.shutdown();
      } finally {
        removeNewWorktrees(workspaceRoot, baseline);
        rmSync(workspaceRoot, { recursive: true, force: true });
      }
    }
  });

  it("a second window on the same session leaves the first window's checkouts alone when it closes", async () => {
    const workspaceRoot = gitWorkspace({ "a.txt": "base\n" });
    const provider = new HangingCoderProvider();
    const first = await laneRuntime(workspaceRoot, provider);
    try {
      const started = await first.runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "still working" });
      await provider.started;
      const { path: checkout, branch } = started.worktree!;

      const second = await laneRuntime(workspaceRoot, new LaneMergeProvider({ lane: (own) => writeFiles(own, { "a.txt": "second\n" }) }), first.store);
      expect(second.runtime.tasks.map((task) => task.id)).toEqual(["bg-1"]);
      const own = (await runLane(second.runtime)).worktree!;
      expect(existsSync(own.path)).toBe(true);
      await second.runtime.shutdown();

      expect(existsSync(own.path)).toBe(false);
      expect(existsSync(checkout)).toBe(true);
      expect(git(workspaceRoot, ["branch", "--list", branch])).toContain(branch);
      const persisted = (await first.store.list())[0]?.metadata?.backgroundTasks as unknown as readonly { id: string; worktree?: { path: string } }[];
      expect(persisted.find((task) => task.id === "bg-1")?.worktree?.path).toBe(checkout);

      await first.runtime.shutdown();
      expect(existsSync(checkout)).toBe(false);
    } finally {
      await first.runtime.shutdown();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
