import { describe, expect, it, vi } from "vitest";
import {
  createOmega,
  InMemoryContextRepairPolicyStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ContextRepairPolicyRecord,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { createBackgroundLaneGate } from "./background-lane-gate.js";
import { createChatBackgroundRuntime, type ChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { bindLiveChatSession, switchLiveChatSession } from "./session-switch.js";

// Ruling 313: two lanes of one chat session reach the provider one at a time, whatever awaits sit
// before the provider call, and a policy store that throws still fails a lane before its first call.

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const realPause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Holds every call until the test releases it, and records which lane each call came from. */
class GatedProvider implements ModelProvider {
  readonly id = "session-gate-provider";
  readonly supports = ["text"] as const;
  readonly calls: { readonly task: string; readonly gate: Deferred }[] = [];
  private releaseFutureCalls = false;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = request.messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
    const task = /Task: (.+)/.exec(text)?.[1] ?? "unknown";
    const gate = deferred();
    this.calls.push({ task, gate });
    if (this.releaseFutureCalls) gate.resolve();
    await gate.promise;
    return { content: `artifact for ${task}`, usage: { inputTokens: 7, outputTokens: 3 } };
  }

  releaseAll(): void {
    this.releaseFutureCalls = true;
    for (const call of this.calls) call.gate.resolve();
  }
}

/** A real store whose `list` takes real time (and may throw once), counting each lookup. */
class SlowPolicyStore extends InMemoryContextRepairPolicyStore {
  lists = 0;
  constructor(private readonly delayMs: number, private failFirst: boolean) {
    super();
  }

  override async list(...args: Parameters<InMemoryContextRepairPolicyStore["list"]>): Promise<ContextRepairPolicyRecord[]> {
    this.lists += 1;
    await realPause(this.delayMs);
    if (this.failFirst) {
      this.failFirst = false;
      throw new Error("context repair policy records could not be read");
    }
    return super.list(...args);
  }
}

async function sessionWithLanes(store: SlowPolicyStore, onLaneUsage?: (usage: ModelResponse["usage"]) => void): Promise<{ provider: GatedProvider; runtime: ChatBackgroundRuntime; sessionStore: InMemoryDurableRunStore; sessionRecord: Awaited<ReturnType<InMemoryDurableRunStore["create"]>>; agent: AgentSpec }> {
  const provider = new GatedProvider();
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, contextRepairPolicies: store });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [] };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "session-gate", workspaceId: "project" },
    metadata: { chatSessionId: "session-gate", projectId: "project" },
  });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    ...(onLaneUsage === undefined ? {} : { onLaneUsage }),
    provider,
    memory,
    tools: [],
    io: { stdout: { write: () => true } },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord,
    sessionId: "session-gate",
    projectId: "project",
    workspaceRoot: process.cwd(),
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: () => new Promise<void>(() => {}),
    subagents: [{ id: "researcher", name: "Researcher", scope: "read-only", instructions: "Inspect only." }],
    worktreeSweepFs: { listCandidates: () => [], directorySizeBytes: () => 0, removeDirectory: () => {} },
  });
  return { provider, runtime, sessionStore, sessionRecord, agent };
}

async function startLane(runtime: ChatBackgroundRuntime, task: string): Promise<string> {
  const started = await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task });
  if (!started.ok || started.id === undefined) throw new Error(`fixture failed to launch ${task}`);
  return started.id;
}

const statusOf = (runtime: ChatBackgroundRuntime, id: string): string | undefined =>
  runtime.tasks.find((task) => task.id === id)?.status;

describe("background lanes of one chat session reach the provider one at a time", () => {
  it("a second lane waits through a slow policy store's real await, and resolves its policy only after the first lane's call has left the provider", async () => {
    const store = new SlowPolicyStore(25, false);
    const usage = vi.fn();
    const { provider, runtime } = await sessionWithLanes(store, usage);
    try {
      const first = await startLane(runtime, "lane-a");
      const second = await startLane(runtime, "lane-b");
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      expect(usage).not.toHaveBeenCalled();
      // Four times the store's delay: without the gate, lane-b's lookup and call would land here.
      await realPause(100);
      expect(provider.calls.map((call) => call.task)).toEqual(["lane-a"]);
      expect(store.lists).toBe(1); // lane-b's context and policy resolution run inside the gate too

      provider.calls[0]!.gate.resolve();
      await vi.waitFor(() => expect(statusOf(runtime, first)).toBe("done"));
      await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
      expect(provider.calls[1]!.task).toBe("lane-b");
      expect(store.lists).toBe(2);
      expect(statusOf(runtime, second)).toBe("running");
      expect(usage).toHaveBeenCalledTimes(1);
      expect(usage).toHaveBeenLastCalledWith({ inputTokens: 7, outputTokens: 3 });
      provider.calls[1]!.gate.resolve();
      await vi.waitFor(() => expect(statusOf(runtime, second)).toBe("done"));
      expect(usage).toHaveBeenCalledTimes(2);
    } finally {
      provider.releaseAll();
      await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    }
  });

  it("a lane whose policy store throws fails before its first model call, and the session's next lane then gets its turn", async () => {
    const store = new SlowPolicyStore(10, true);
    const { provider, runtime } = await sessionWithLanes(store);
    try {
      const first = await startLane(runtime, "lane-a");
      const second = await startLane(runtime, "lane-b");
      await vi.waitFor(() => expect(statusOf(runtime, first)).toBe("failed"));
      expect(runtime.tasks.find((task) => task.id === first)?.error).toContain("context repair policy records could not be read");
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      // The only call that reached the provider is lane-b's: lane-a failed closed before any.
      expect(provider.calls.map((call) => call.task)).toEqual(["lane-b"]);
      provider.calls[0]!.gate.resolve();
      await vi.waitFor(() => expect(statusOf(runtime, second)).toBe("done"));
    } finally {
      provider.releaseAll();
      await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    }
  });

  it("a lane cancelled while it waits for the session's turn never reaches the provider", async () => {
    const store = new SlowPolicyStore(5, false);
    const { provider, runtime } = await sessionWithLanes(store);
    try {
      const first = await startLane(runtime, "lane-a");
      const second = await startLane(runtime, "lane-b");
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      await runtime.cancelBackgroundTask(second, true);
      expect(statusOf(runtime, second)).toBe("cancelled");

      provider.calls[0]!.gate.resolve();
      await vi.waitFor(() => expect(statusOf(runtime, first)).toBe("done"));
      await realPause(50);
      expect(provider.calls.map((call) => call.task)).toEqual(["lane-a"]);
      expect(store.lists).toBe(1);
    } finally {
      provider.releaseAll();
      await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    }
  });
});

describe("background lane session ownership", () => {
  it("keeps a lane started in A in A after the live chat switches to B", async () => {
    const store = new SlowPolicyStore(0, false);
    const { provider, runtime, sessionStore, sessionRecord, agent } = await sessionWithLanes(store);
    const secondRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "session-b", workspaceId: "project" },
      metadata: { chatSessionId: "session-b", projectId: "project" },
    });
    bindLiveChatSession(sessionStore, { sessionId: "session-a", recordId: sessionRecord.id });
    try {
      const laneA = await startLane(runtime, "lane-a");
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      switchLiveChatSession(sessionStore, { sessionId: "session-b", recordId: secondRecord.id });
      const laneB = await startLane(runtime, "lane-b");

      provider.calls[0]!.gate.resolve();
      await vi.waitFor(() => expect(statusOf(runtime, laneA)).toBe("done"));
      await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
      provider.calls[1]!.gate.resolve();
      await vi.waitFor(() => expect(statusOf(runtime, laneB)).toBe("done"));

      const savedA = await sessionStore.get(sessionRecord.id);
      const savedB = await sessionStore.get(secondRecord.id);
      expect((savedA?.metadata?.backgroundTasks as { id: string }[]).map((task) => task.id)).toContain(laneA);
      expect((savedA?.metadata?.backgroundTasks as { id: string }[]).map((task) => task.id)).not.toContain(laneB);
      expect((savedB?.metadata?.backgroundTasks as { id: string }[]).map((task) => task.id)).toContain(laneB);
      expect((savedB?.metadata?.backgroundTasks as { id: string }[]).map((task) => task.id)).not.toContain(laneA);
    } finally {
      provider.releaseAll();
      await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    }
  });
});

describe("createBackgroundLaneGate", () => {
  it("serves lanes first come, first served, and hands on at leftProvider before the attempt settles", async () => {
    const gate = createBackgroundLaneGate();
    const signal = new AbortController().signal;
    const order: string[] = [];
    const holdA = deferred();
    const a = gate.throughFirstModelCall(signal, async (leftProvider) => {
      order.push("a:start");
      leftProvider();
      leftProvider(); // idempotent: a second call never hands on twice
      await holdA.promise;
      order.push("a:end");
    });
    const b = gate.throughFirstModelCall(signal, async () => {
      order.push("b:start");
      await realPause(20);
      order.push("b:end");
    });
    const c = gate.throughFirstModelCall(signal, async () => {
      order.push("c:start");
    });
    await b;
    await c;
    expect(order).toEqual(["a:start", "b:start", "b:end", "c:start"]);
    holdA.resolve();
    await a;
    expect(gate.waiting()).toBe(0);
  });

  it("hands on when the attempt throws, and an aborted waiter leaves the queue without running", async () => {
    const gate = createBackgroundLaneGate();
    const open = new AbortController().signal;
    const holdA = deferred();
    const a = gate.throughFirstModelCall(open, async () => {
      await holdA.promise;
      throw new Error("store unreadable");
    });
    const cancel = new AbortController();
    let bRan = false;
    const b = gate.throughFirstModelCall(cancel.signal, async () => {
      bRan = true;
    });
    let cRan = false;
    const c = gate.throughFirstModelCall(open, async () => {
      cRan = true;
    });
    expect(gate.waiting()).toBe(2);
    cancel.abort(new Error("cancelled at the gate"));
    await expect(b).rejects.toThrow("cancelled at the gate");
    expect(gate.waiting()).toBe(1);
    holdA.resolve();
    await expect(a).rejects.toThrow("store unreadable");
    await c;
    expect(bRan).toBe(false);
    expect(cRan).toBe(true);
    await expect(gate.throughFirstModelCall(cancel.signal, async () => "never")).rejects.toThrow("cancelled at the gate");
  });
});
