import { mkdtempSync } from "node:fs";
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
import {
  createBackgroundLaneAbortRegistry,
  formatInterruptSalvageNote,
} from "./background-abort.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import {
  formatBackgroundCancelled,
  formatBackgroundStarted,
  type ChatBackgroundTask,
} from "./background-tasks.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

describe("background lane abort registry", () => {
  it("aborts a registered lane exactly once and reports what it actually did", () => {
    const registry = createBackgroundLaneAbortRegistry();
    const signal = registry.register("bg-1");
    expect(signal.aborted).toBe(false);
    expect(registry.inFlightCount()).toBe(1);

    expect(registry.abort("bg-1")).toBe(true);
    expect(signal.aborted).toBe(true);
    // The controller is gone — a second abort has nothing in flight to kill.
    expect(registry.abort("bg-1")).toBe(false);
    expect(registry.inFlightCount()).toBe(0);
  });

  it("reports false for unknown and released lanes (nothing was in flight)", () => {
    const registry = createBackgroundLaneAbortRegistry();
    expect(registry.abort("bg-404")).toBe(false);

    const signal = registry.register("bg-2");
    registry.release("bg-2"); // the run settled on its own
    expect(registry.abort("bg-2")).toBe(false);
    expect(signal.aborted).toBe(false);
  });

  it("re-registering a lane (resume) replaces the previous controller", () => {
    const registry = createBackgroundLaneAbortRegistry();
    const first = registry.register("bg-3");
    const second = registry.register("bg-3");
    expect(registry.inFlightCount()).toBe(1);

    expect(registry.abort("bg-3")).toBe(true);
    expect(second.aborted).toBe(true);
    expect(first.aborted).toBe(false); // the stale controller is inert, not re-aborted
  });
});

describe("interrupt salvage note", () => {
  it("reports kept results and discarded in-flight calls from tool state", () => {
    expect(formatInterruptSalvageNote({ keptToolResults: 2, discardedInFlightCalls: 1 })).toBe(
      "⊘ interrupted — kept 2 finished tool results · discarded 1 in-flight call · your next message steers from here."
    );
  });

  it("uses singular/plural forms that match the counts", () => {
    expect(formatInterruptSalvageNote({ keptToolResults: 1, discardedInFlightCalls: 2 })).toBe(
      "⊘ interrupted — kept 1 finished tool result · discarded 2 in-flight calls · your next message steers from here."
    );
  });

  it("omits zero-count segments instead of printing 'kept 0' noise", () => {
    expect(formatInterruptSalvageNote({ keptToolResults: 3, discardedInFlightCalls: 0 })).toBe(
      "⊘ interrupted — kept 3 finished tool results · your next message steers from here."
    );
    expect(formatInterruptSalvageNote({ keptToolResults: 0, discardedInFlightCalls: 1 })).toBe(
      "⊘ interrupted — discarded 1 in-flight call · your next message steers from here."
    );
    expect(formatInterruptSalvageNote({ keptToolResults: 0, discardedInFlightCalls: 0 })).toBe(
      "⊘ interrupted — your next message steers from here."
    );
    expect(formatInterruptSalvageNote({
      keptToolResults: 0,
      discardedInFlightCalls: 1,
      discardedCompletedCalls: 2,
    })).toBe(
      "⊘ interrupted — discarded 1 in-flight call · discarded 2 completed-but-uncommitted results · your next message steers from here."
    );
  });
});

describe("cancel receipts", () => {
  const cancelledTask = (): ChatBackgroundTask => ({
    id: "bg-2",
    target: "researcher",
    task: "audit release notes",
    status: "cancelled",
    startedAt: "2026-07-04T00:00:00.000Z",
    carriedTurns: 0,
    promise: Promise.resolve(),
    completedAt: "2026-07-04T00:00:05.000Z",
    error: "cancelled by operator",
  });

  it("states runtime abort + worktree release when the cancel really did both", () => {
    const text = formatBackgroundCancelled(cancelledTask(), "running", false, {
      abortedInFlight: true,
      worktreeReleased: true,
    });
    expect(text).toContain("✓ cancelled bg-2 — runtime aborted; the lane stopped spending. worktree released.");

    const json = JSON.parse(formatBackgroundCancelled(cancelledTask(), "running", true, {
      abortedInFlight: true,
      worktreeReleased: true,
    })) as { cancelTask: Record<string, unknown> };
    expect(json.cancelTask).toMatchObject({
      ok: true,
      id: "bg-2",
      runtimeAbortSupported: true,
      abortedInFlight: true,
      worktreeReleased: true,
    });
  });

  it("reports a bounded cancel that is still settling instead of claiming it stopped", () => {
    const text = formatBackgroundCancelled(cancelledTask(), "running", false, {
      abortedInFlight: true,
      settled: false,
      waitedMs: 1_500,
      worktreeReleased: false,
    });
    expect(text).toContain("still stopping after 2 s");
    const json = JSON.parse(formatBackgroundCancelled(cancelledTask(), "running", true, {
      abortedInFlight: true,
      settled: false,
      waitedMs: 1_500,
      worktreeReleased: false,
    })) as { cancelTask: Record<string, unknown> };
    expect(json.cancelTask).toMatchObject({ settled: false, waitedMs: 1_500 });
  });

  it("never claims an abort for a lane with no run in flight (stale cancel)", () => {
    const text = formatBackgroundCancelled(cancelledTask(), "stale", false, {
      abortedInFlight: false,
      worktreeReleased: false,
    });
    expect(text).toContain("✓ cancelled bg-2 — no run was in flight; the durable record is closed.");
    expect(text).not.toContain("runtime aborted");
    expect(text).not.toContain("worktree released");

    const json = JSON.parse(formatBackgroundCancelled(cancelledTask(), "stale", true, {
      abortedInFlight: false,
      worktreeReleased: false,
    })) as { cancelTask: Record<string, unknown> };
    expect(json.cancelTask).toMatchObject({
      runtimeAbortSupported: true,
      abortedInFlight: false,
      worktreeReleased: false,
    });
  });

  it("says the worktree was NOT released when the release failed and the checkout is still on the task (finding 18)", () => {
    const task: ChatBackgroundTask = {
      ...cancelledTask(),
      worktree: {
        path: "/tmp/omega-worktrees/bg-2",
        branch: "omega/chat/bg-2",
        baseRef: "main",
        createdAt: "2026-07-04T00:00:00.000Z",
      },
    };
    const text = formatBackgroundCancelled(task, "running", false, {
      abortedInFlight: true,
      worktreeReleased: false,
    });
    expect(text).toContain("worktree not released — checkout still on disk; the startup sweep retries.");
    expect(text).not.toContain("worktree released.");

    const json = JSON.parse(formatBackgroundCancelled(task, "running", true, {
      abortedInFlight: true,
      worktreeReleased: false,
    })) as { cancelTask: Record<string, unknown> };
    expect(json.cancelTask).toMatchObject({
      worktreeReleased: false,
      worktree: { path: "/tmp/omega-worktrees/bg-2" },
    });
  });
});

describe("start receipt artifactOnly honesty (worktree lanes)", () => {
  const descriptor = { id: "coder", name: "Coder", scope: "all" as const, instructions: "fixture" };

  it("no longer claims artifactOnly:true for a lane running in an isolated worktree", () => {
    const task: ChatBackgroundTask = {
      id: "bg-1",
      target: "coder",
      task: "implement the fix",
      status: "running",
      startedAt: "2026-07-04T00:00:00.000Z",
      carriedTurns: 0,
      promise: Promise.resolve(),
      worktree: {
        path: "/tmp/omega-worktrees/bg-1",
        branch: "omega/bg-1",
        baseRef: "main",
        createdAt: "2026-07-04T00:00:00.000Z",
      },
    };
    const json = JSON.parse(formatBackgroundStarted(task, descriptor, true)) as {
      background: Record<string, unknown>;
    };
    expect(json.background["artifactOnly"]).toBe(false);
    expect(json.background["worktree"]).toBeDefined();
  });

  it("still reports artifactOnly:true for a lane without a worktree", () => {
    const task: ChatBackgroundTask = {
      id: "bg-2",
      target: "coder",
      task: "propose the fix",
      status: "running",
      startedAt: "2026-07-04T00:00:00.000Z",
      carriedTurns: 0,
      promise: Promise.resolve(),
      artifactOnly: true,
    };
    const json = JSON.parse(formatBackgroundStarted(task, descriptor, true)) as {
      background: Record<string, unknown>;
    };
    expect(json.background["artifactOnly"]).toBe(true);
    expect(json.background["worktree"]).toBeUndefined();
  });
});

/**
 * A provider whose generate hangs until the run's AbortSignal fires: the only way its promise
 * settles is the abort actually reaching the in-flight model call. Proves /cancel-task kills the
 * run instead of letting it spend until settlement.
 */
class HangUntilAbortedProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly id = "hang-until-aborted";
  sawSignal = false;
  /** Resolves once generate is genuinely in flight, so the test cancels mid-call — not before it. */
  readonly started: Promise<void>;
  private markStarted: () => void = () => {};

  constructor() {
    this.started = new Promise<void>((resolve) => { this.markStarted = resolve; });
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const signal = request.signal;
    this.sawSignal = signal !== undefined;
    this.markStarted();
    if (signal === undefined) {
      return { content: "ran to completion without a signal" };
    }
    return await new Promise<ModelResponse>((_resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("aborted before start"));
        return;
      }
      signal.addEventListener("abort", () => reject(new Error("aborted in flight")), { once: true });
    });
  }
}

describe("cancelBackgroundTask aborts the in-flight lane run", () => {
  it("cancel settles a hanging lane via the abort signal and receipts abortedInFlight:true", async () => {
    const provider = new HangUntilAbortedProvider();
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
      input: { input: "", sessionId: "abort-session", workspaceId: "abort-project" },
      metadata: { chatSessionId: "abort-session", projectId: "abort-project" },
    });
    const written: string[] = [];
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [],
      io: {
        stdout: {
          write: (chunk: string) => {
            written.push(chunk);
            return true;
          },
        },
      },
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord,
      sessionId: "abort-session",
      projectId: "abort-project",
      workspaceRoot: mkdtempSync(path.join(tmpdir(), "omega-abort-ws-")),
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: async () => {},
      subagents: [{
        id: "researcher",
        name: "Researcher",
        scope: "read-only",
        instructions: "Research only.",
      }],
    });

    const started = await runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "hang until cancelled",
    });
    expect(started.ok).toBe(true);
    const task = runtime.tasks.find((candidate) => candidate.id === "bg-1");
    expect(task?.status).toBe("running");

    // Wait until the model call is genuinely IN FLIGHT — cancelling earlier would (correctly)
    // abort between runtime steps before generate ever runs, which is a different code path.
    await provider.started;
    // GATE-CT-003 — the receipt is RETURNED, not written: only the caller knows where a synchronous
    // command's output goes, and in the TUI the runtime's own io never reaches the screen.
    const receiptLine = await runtime.cancelBackgroundTask("bg-1", true);

    // The lane's promise can only settle because the abort reached the hanging model call.
    await task?.promise;
    expect(provider.sawSignal).toBe(true);
    expect(task?.status).toBe("cancelled");

    expect(receiptLine).toContain("cancelTask");
    // Nothing was written behind the caller's back.
    expect(written.find((chunk) => chunk.includes("cancelTask"))).toBeUndefined();
    const receipt = JSON.parse(receiptLine as string) as { cancelTask: Record<string, unknown> };
    expect(receipt.cancelTask).toMatchObject({
      ok: true,
      id: "bg-1",
      previousStatus: "running",
      status: "cancelled",
      runtimeAbortSupported: true,
      abortedInFlight: true,
      settled: true,
      worktreeReleased: false,
    });
  });

  it("computes worktreeReleased from the ACTUAL release result — a failed removal keeps the checkout on the record (finding 18)", async () => {
    const provider = new HangUntilAbortedProvider();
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
      input: { input: "", sessionId: "release-session", workspaceId: "release-project" },
      metadata: { chatSessionId: "release-session", projectId: "release-project" },
    });
    const written: string[] = [];
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [],
      io: {
        stdout: {
          write: (chunk: string) => {
            written.push(chunk);
            return true;
          },
        },
      },
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord,
      sessionId: "release-session",
      projectId: "release-project",
      // NOT a git repo: `git worktree remove` cannot succeed here, so the release attempt fails —
      // the same observable outcome as a just-aborted sandbox child still holding the checkout.
      workspaceRoot: mkdtempSync(path.join(tmpdir(), "omega-release-ws-")),
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: async () => {},
      subagents: [{
        id: "researcher",
        name: "Researcher",
        scope: "read-only",
        instructions: "Research only.",
      }],
    });

    const started = await runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "hang until cancelled",
    });
    expect(started.ok).toBe(true);
    const task = runtime.tasks.find((candidate) => candidate.id === "bg-1");
    expect(task).toBeDefined();
    // Give the running lane a worktree record, as a write-scoped lane would have.
    task!.worktree = {
      path: path.join(tmpdir(), "omega-release-wt-bg-1"),
      branch: "omega/chat/bg-1",
      baseRef: "main",
      createdAt: "2026-07-05T00:00:00.000Z",
    };

    await provider.started;
    const receiptLine = await runtime.cancelBackgroundTask("bg-1", true);
    await task!.promise;

    expect(receiptLine).toContain("cancelTask");
    const receipt = JSON.parse(receiptLine as string) as { cancelTask: Record<string, unknown> };
    // Pre-fix this claimed worktreeReleased:true purely because a worktree EXISTED — the honest
    // boolean from removeBackgroundWorktree was computed too early and discarded.
    expect(receipt.cancelTask).toMatchObject({
      ok: true,
      id: "bg-1",
      status: "cancelled",
      worktreeReleased: false,
    });
    // The un-released checkout stays visible on the task record for /tasks + the startup sweep.
    expect(task!.worktree).toBeDefined();
  });
});
