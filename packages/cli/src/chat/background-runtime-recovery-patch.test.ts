import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

// The diff export is the only git call that fails here: as a `git diff` past its deadline or over the
// output cap would. Every other git call (worktree add/remove, status) runs for real.
const gitFailures = vi.hoisted(() => ({ diff: false }));
vi.mock("./git-exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./git-exec.js")>();
  return {
    ...actual,
    execGit: (args: readonly string[], options: Parameters<typeof actual.execGit>[1]) =>
      gitFailures.diff && args.includes("--binary")
        ? Promise.reject(new Error("git diff timed out"))
        : actual.execGit(args, options),
  };
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

class HangingCoderProvider implements ModelProvider {
  readonly id = "hanging-coder";
  readonly supports = ["text"] as const;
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
      if (signal === undefined || signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      signal.addEventListener("abort", () => reject(new Error("aborted during provider run")), {
        once: true,
      });
    });
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  gitFailures.diff = false;
  for (const cleanup of cleanups.splice(0)) {
    try {
      cleanup();
    } catch {
      // Best-effort fixture cleanup.
    }
  }
});

async function startLaneWithUncommittedWork() {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-recovery-patch-"));
  git(workspaceRoot, ["init", "--quiet"]);
  git(workspaceRoot, ["config", "user.email", "recovery-patch@example.invalid"]);
  git(workspaceRoot, ["config", "user.name", "Recovery patch test"]);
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
    input: { input: "", sessionId: "recovery-session", workspaceId: "recovery-project" },
    metadata: { chatSessionId: "recovery-session", projectId: "recovery-project" },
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
    sessionId: "recovery-session",
    projectId: "recovery-project",
    workspaceRoot,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
    subagents: [
      { id: "coder", name: "Coder", scope: "all", instructions: "Make a focused fixture edit." },
    ],
  });
  const started = await runtime.startBackgroundTaskFromTool({
    agentId: "coder",
    task: "hold this lane",
  });
  expect(started).toMatchObject({ ok: true, id: "bg-1" });
  await provider.started;
  const lanePath = started.worktree?.path;
  expect(lanePath).toBeDefined();
  writeFileSync(
    path.join(lanePath!, "unsaved-work.txt"),
    "work that exists only in this checkout\n",
  );
  cleanups.push(() => {
    try {
      git(workspaceRoot, ["worktree", "remove", "--force", lanePath!]);
    } catch {
      // Already gone.
    }
    rmSync(lanePath!, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  });
  return { runtime, lanePath: lanePath!, sessionStore, sessionRecord };
}

describe("background lane checkout without a recovery patch", () => {
  it("shutdown keeps the checkout when the lane's diff cannot be exported", async () => {
    const { runtime, lanePath, sessionStore, sessionRecord } = await startLaneWithUncommittedWork();
    gitFailures.diff = true;

    await runtime.shutdown();

    expect(runtime.tasks).toMatchObject([{ id: "bg-1", status: "cancelled" }]);
    expect(runtime.tasks[0]?.recoveryPatch).toBeUndefined();
    expect(runtime.tasks[0]?.worktree?.path).toBe(lanePath);
    expect(existsSync(path.join(lanePath, "unsaved-work.txt"))).toBe(true);
    const persisted = (await sessionStore.list()).find((record) => record.id === sessionRecord.id);
    const persistedTasks = persisted?.metadata?.backgroundTasks as
      | readonly { worktree?: { path?: string }; recoveryPatch?: unknown }[]
      | undefined;
    expect(persistedTasks?.[0]?.worktree?.path).toBe(lanePath);
    expect(persistedTasks?.[0]?.recoveryPatch).toBeUndefined();
  });

  it("cancel keeps the checkout and says why when the lane's diff cannot be exported", async () => {
    const { runtime, lanePath } = await startLaneWithUncommittedWork();
    gitFailures.diff = true;

    const receiptLine = await runtime.cancelBackgroundTask("bg-1", true);
    const receipt = JSON.parse(receiptLine) as { cancelTask: Record<string, unknown> };
    expect(receipt.cancelTask).toMatchObject({
      ok: true,
      status: "cancelled",
      worktreeReleased: false,
      worktreeKept: "recovery_patch_unavailable",
    });
    expect(runtime.tasks[0]?.recoveryPatch).toBeUndefined();
    expect(runtime.tasks[0]?.worktree?.path).toBe(lanePath);
    expect(existsSync(path.join(lanePath, "unsaved-work.txt"))).toBe(true);

    await runtime.shutdown();
    expect(existsSync(path.join(lanePath, "unsaved-work.txt"))).toBe(true);
  });

  it("cancel still releases the checkout once its recovery patch is written", async () => {
    const { runtime, lanePath } = await startLaneWithUncommittedWork();

    const receiptLine = await runtime.cancelBackgroundTask("bg-1", true);
    const receipt = JSON.parse(receiptLine) as { cancelTask: Record<string, unknown> };
    expect(receipt.cancelTask).toMatchObject({ ok: true, worktreeReleased: true });
    expect(receipt.cancelTask.worktreeKept).toBeUndefined();
    expect(runtime.tasks[0]?.recoveryPatch).toMatchObject({ files: 1 });
    expect(existsSync(lanePath)).toBe(false);
    await runtime.shutdown();
  });
});
