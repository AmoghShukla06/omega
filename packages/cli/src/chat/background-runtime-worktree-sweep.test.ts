import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync } from "node:fs";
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
  type ModelResponse
} from "@omega/core";
import { createChatBackgroundRuntime, type ChatBackgroundRuntimeInput } from "./background-runtime.js";
import { prepareBackgroundWorktree, sweepStaleBackgroundWorktrees } from "./background-worktrees.js";
import type { WorktreeSweepCandidate, WorktreeSweepFsIo } from "./worktree-sweep.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

const HOUR = 60 * 60 * 1000;

class FixtureProvider implements ModelProvider {
  readonly supports = ["text"] as const;

  constructor(readonly id: string) {}

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    return { content: `reply from ${this.id}` };
  }
}

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  let buffer = "";
  return {
    stdout: {
      write(value: string): boolean {
        buffer += value;
        return true;
      }
    },
    text: () => buffer
  };
}

interface Fixture {
  readonly runtime: Awaited<ReturnType<typeof createChatBackgroundRuntime>>;
  readonly out: ReturnType<typeof capture>;
  readonly removed: string[];
  readonly listCalls: () => number;
}

async function buildFixture(options: {
  /** The checkouts an injected file system lists; left out, the sweep runs on the real one. */
  readonly candidates?: () => readonly WorktreeSweepCandidate[];
  readonly workspaceRoot?: string;
  readonly heldWorktreePath?: string;
  readonly listCandidatesThrows?: boolean;
  readonly json?: boolean;
}): Promise<Fixture> {
  const provider = new FixtureProvider("provider-a");
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: provider.id,
    tools: []
  };
  // Another live session (e.g. a second terminal) whose durable record still holds a lane.
  if (options.heldWorktreePath !== undefined) {
    await sessionStore.create({
      agent,
      input: { input: "", sessionId: "other-session", workspaceId: "sweep-project" },
      metadata: {
        chatSessionId: "other-session",
        projectId: "sweep-project",
        backgroundTasks: [{
          id: "bg-77",
          target: "researcher",
          task: "long-running lane from another session",
          status: "running",
          startedAt: new Date(Date.now() - 60 * HOUR).toISOString(),
          carriedTurns: 0,
          worktree: {
            path: options.heldWorktreePath,
            branch: "omega/chat/other-session/bg-77-x",
            baseRef: "abc1234",
            createdAt: new Date(Date.now() - 60 * HOUR).toISOString()
          }
        }]
      }
    });
  }
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "sweep-session", workspaceId: "sweep-project" },
    metadata: { chatSessionId: "sweep-session", projectId: "sweep-project" }
  });
  const out = capture();
  const removed: string[] = [];
  let listCalls = 0;
  const worktreeSweepFs: WorktreeSweepFsIo = {
    listCandidates: () => {
      listCalls += 1;
      if (options.listCandidatesThrows === true) {
        throw new Error("sweep boom");
      }
      return options.candidates?.() ?? [];
    },
    directorySizeBytes: () => 700_000_000,
    removeDirectory: (dirPath) => {
      removed.push(dirPath);
    }
  };
  const input: ChatBackgroundRuntimeInput = {
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider,
    memory,
    tools: [],
    io: { stdout: out.stdout },
    isTty: false,
    json: options.json === true,
    sessionStore,
    sessionRecord,
    sessionId: "sweep-session",
    projectId: "sweep-project",
    workspaceRoot: options.workspaceRoot ?? process.cwd(),
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: async () => {},
    subagents: [{
      id: "researcher",
      name: "Researcher",
      scope: "read-only",
      instructions: "Inspect only."
    }],
    ...(options.candidates !== undefined ? { worktreeSweepFs } : {})
  };
  const runtime = await createChatBackgroundRuntime(input);
  return { runtime, out, removed, listCalls: () => listCalls };
}

describe("background runtime — orphaned worktree sweep wiring (W2-00)", () => {
  it("startup sweep deletes only unreferenced old checkouts and prints the receipt line", async () => {
    const held = "/tmp/omega-chat-worktrees/bucket/other-session/bg-77";
    const orphan = "/tmp/omega-chat-worktrees/bucket/dead-session/bg-1";
    const fresh = "/tmp/omega-chat-worktrees/bucket/live-session/bg-2";
    const now = Date.now();
    const fixture = await buildFixture({
      heldWorktreePath: held,
      candidates: () => [
        { path: held, mtimeMs: now - 60 * HOUR },
        { path: orphan, mtimeMs: now - 60 * HOUR },
        { path: fresh, mtimeMs: now - 1 * HOUR }
      ]
    });
    // Only the old, unreferenced checkout goes; the other session's running lane and the fresh
    // checkout are both untouched.
    expect(fixture.removed).toEqual([orphan]);
    expect(fixture.out.text()).toContain("swept 1 orphaned worktree (0.7 GB)");
  });

  it("stays silent when the sweep finds nothing to reclaim", async () => {
    const now = Date.now();
    const fixture = await buildFixture({
      candidates: () => [{ path: "/tmp/omega-chat-worktrees/b/s/bg-9", mtimeMs: now - 1 * HOUR }]
    });
    expect(fixture.removed).toEqual([]);
    expect(fixture.out.text()).not.toContain("swept");
  });

  it("sweeps again when a background lane settles", async () => {
    const fixture = await buildFixture({ candidates: () => [] });
    expect(fixture.listCalls()).toBe(1); // startup sweep
    await expect(fixture.runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "inspect something"
    })).resolves.toMatchObject({ ok: true, id: "bg-1" });
    await Promise.allSettled(fixture.runtime.tasks.map((task) => task.promise));
    await vi.waitFor(() => {
      expect(fixture.listCalls()).toBe(2); // settle-time sweep ran
    });
  });

  it("under --json the sweep record goes to stderr, so stdout carries only turn records (punch R11)", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const now = Date.now();
      const orphan = "/tmp/omega-chat-worktrees/bucket/dead-session/bg-3";
      const fixture = await buildFixture({ json: true, candidates: () => [{ path: orphan, mtimeMs: now - 60 * HOUR }] });
      expect(fixture.removed).toEqual([orphan]);
      expect(fixture.out.text()).not.toContain("worktreeSweep");
      const written = stderr.mock.calls.map((call) => String(call[0])).join("");
      expect(JSON.parse(written.trim()).worktreeSweep).toMatchObject({ ok: true, removed: 1 });
    } finally {
      stderr.mockRestore();
    }
  });

  it("a failing sweep is non-fatal: startup completes and a dim note is written", async () => {
    const fixture = await buildFixture({ candidates: () => [], listCandidatesThrows: true });
    expect(fixture.runtime.tasks).toEqual([]);
    expect(fixture.out.text()).toContain("worktree sweep skipped: sweep boom");
  });
});

describe("background runtime — the sweep stays inside this chat's own checkouts", () => {
  const repos: string[] = [];

  afterEach(async () => {
    for (const repo of repos.splice(0)) {
      await sweepStaleBackgroundWorktrees({ workspaceRoot: repo, maxAgeMs: -1 });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  function repository(): string {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-sweep-scope-")));
    repos.push(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
    return repo;
  }

  async function agedCheckout(workspaceRoot: string, sessionId: string): Promise<string> {
    const prepared = await prepareBackgroundWorktree({ workspaceRoot, sessionId, taskId: "bg-1" });
    if (!prepared.ok) throw new Error(prepared.reason);
    const old = new Date(Date.now() - 60 * HOUR);
    utimesSync(prepared.worktree.path, old, old);
    return prepared.worktree.path;
  }

  it("leaves another repository's checkouts and those of a chat with another session store alone", async () => {
    const mine = repository();
    const other = repository();
    const subfolder = path.join(mine, "packages", "app");
    mkdirSync(subfolder, { recursive: true });
    const ownOrphan = await agedCheckout(mine, "sweep-session");
    const otherRepository = await agedCheckout(other, "sweep-session");
    const otherStore = await agedCheckout(subfolder, "chat-in-the-subfolder");

    const fixture = await buildFixture({ workspaceRoot: mine });

    expect(existsSync(otherRepository)).toBe(true);
    expect(existsSync(otherStore)).toBe(true);
    expect(existsSync(ownOrphan)).toBe(false);
    expect(fixture.out.text()).toContain("swept 1 orphaned worktree");
  });

  it("sweeps nothing from a folder that is not a git repository", async () => {
    const other = repository();
    const plain = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-sweep-plain-")));
    try {
      const checkout = await agedCheckout(other, "sweep-session");
      const fixture = await buildFixture({ workspaceRoot: plain });
      expect(existsSync(checkout)).toBe(true);
      expect(fixture.out.text()).not.toContain("swept");
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});
