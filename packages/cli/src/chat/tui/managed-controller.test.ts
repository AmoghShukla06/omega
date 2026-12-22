import { describe, expect, it, vi } from "vitest";
import type { SocietyTreeStreamEvent } from "@omega/core";
import type { SocietyTree } from "../../society/contract.js";

import {
  createManagedTuiController,
  createManagedTuiUnavailableController,
  type ManagedTuiClient,
  type ManagedTuiResumeState,
  type ManagedTuiStateStore
} from "./managed-controller.js";
import type { ManagedStreamFrame } from "./managed-stream.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiStatus, TuiTool } from "./types.js";
import { approvalEnterDefault } from "./components/approval-default-tier.js";

const GOOGLE_OPENAI_COMPAT_BAD_KEY_BODY = '[{"error":{"code":400,"message":"Please pass a valid API key","status":"INVALID_ARGUMENT"}}]';
const GOOGLE_OPENAI_COMPAT_NO_KEY_BODY = '[{"error":{"code":400,"message":"Missing or invalid Authorization header.","status":"INVALID_ARGUMENT"}}]';

const CONVERSATION = { id: "conversation-1", status: "active" as const, phase: "thinking" };

function frame(sequence: number, type: string, extra: Record<string, unknown> = {}): ManagedStreamFrame {
  return {
    id: sequence,
    event: { seq: sequence, type, conversationId: CONVERSATION.id, ...extra }
  };
}

function ephemeral(type: string, extra: Record<string, unknown> = {}): ManagedStreamFrame {
  return {
    event: { seq: 0, type, conversationId: CONVERSATION.id, ...extra }
  } as ManagedStreamFrame;
}

function societyFrame(
  workspaceSequence: number,
  sequence: number,
  kind: SocietyTreeStreamEvent["kind"],
  metadata: Record<string, unknown> = {},
): ManagedStreamFrame {
  return frame(workspaceSequence, "activity", {
    step: {
      id: `society-step-${workspaceSequence}`,
      kind: "society",
      title: "Recorded society",
      status: "start",
      detail: {
        protocol: "omega-society-tree-event/v0",
        runId: "society-run-1",
        sequence,
        timestamp: `2026-07-15T00:00:0${sequence}.000Z`,
        kind,
        nodeId: "root-node",
        metadata,
      }
    }
  });
}

function frames(values: readonly ManagedStreamFrame[], failure?: Error): AsyncIterable<ManagedStreamFrame> {
  return {
    async *[Symbol.asyncIterator]() {
      yield* values;
      if (failure !== undefined) throw failure;
    }
  };
}

function pendingFrames(): {
  readonly stream: AsyncIterable<ManagedStreamFrame>;
  push(frame: ManagedStreamFrame): void;
  end(): void;
} {
  const queued: ManagedStreamFrame[] = [];
  let ended = false;
  let resume: (() => void) | undefined;
  return {
    stream: {
      async *[Symbol.asyncIterator]() {
        while (!ended || queued.length > 0) {
          const value = queued.shift();
          if (value !== undefined) {
            yield value;
            continue;
          }
          await new Promise<void>((resolve) => { resume = resolve; });
        }
      }
    },
    push(value) {
      queued.push(value);
      resume?.();
      resume = undefined;
    },
    end() {
      ended = true;
      resume?.();
      resume = undefined;
    }
  };
}

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

function memoryStore(initial?: ManagedTuiResumeState): ManagedTuiStateStore & { readonly saves: ManagedTuiResumeState[] } {
  let current = initial;
  const saves: ManagedTuiResumeState[] = [];
  return {
    saves,
    load: () => current,
    save: (value) => { current = value; saves.push(value); },
    clear: () => { current = undefined; }
  };
}

function client(overrides: Partial<ManagedTuiClient["runs"]> = {}, approval?: ManagedTuiClient["workspaceAdmin"]): ManagedTuiClient {
  const detail = {
    conversation: CONVERSATION,
    messages: [{ id: "user-1", role: "user" as const, text: "Recover this task" }],
    artifacts: [{ id: "artifact-1", name: "answer.txt", sha256: "a".repeat(64), downloadUrl: "/files/artifact-1" }]
  };
  return {
    runs: {
      streamEvents: () => frames([frame(1, "done")]),
      create: async () => ({ conversation: CONVERSATION, firstMessage: detail.messages[0]! }),
      get: async () => detail,
      list: async () => ({ conversations: [CONVERSATION] }),
      steer: async (_id, body) => ({
        message: { id: "follow-up-1", role: "user" as const, text: body.input },
        duplicate: false
      }),
      controlStatus: async () => ({ runStatus: "active" as const, phase: "thinking" }),
      cancel: async () => ({}),
      pause: async () => ({}),
      resume: async () => ({}),
      stop: async () => ({}),
      taskTree: async () => ({ integrity: "complete" }),
      evidence: async () => ({ verified: true, integrity: { hash: "evidence-hash" } }),
      browserSession: async () => ({}),
      ...overrides
    },
    workspaceAdmin: approval ?? { resolveApproval: async () => ({}) },
    apiBaseUrl: () => "http://127.0.0.1:8787"
  };
}

function handlers(): {
  readonly value: TuiEventHandlers;
  readonly messages: Array<{ text: string; role: string }>;
  readonly deltas: string[];
  readonly statuses: Partial<TuiStatus>[];
  readonly tools: string[];
  readonly toolEvents: TuiTool[];
  readonly approvals: string[];
  readonly approvalRequests: TuiApprovalRequest[];
} {
  const messages: Array<{ text: string; role: string }> = [];
  const deltas: string[] = [];
  const statuses: Partial<TuiStatus>[] = [];
  const tools: string[] = [];
  const toolEvents: TuiTool[] = [];
  const approvals: string[] = [];
  const approvalRequests: TuiApprovalRequest[] = [];
  return {
    messages,
    deltas,
    statuses,
    tools,
    toolEvents,
    approvals,
    approvalRequests,
    value: {
      onMessage: (message) => messages.push(message),
      onStreamDelta: (text) => deltas.push(text),
      onStreamEnd: () => undefined,
      onTool: (tool) => { tools.push(tool.id); toolEvents.push(tool); },
      onThinking: () => undefined,
      onStatus: (status) => statuses.push(status),
      onApproval: (approval) => { approvals.push(approval.id); approvalRequests.push(approval); },
      onModelOptions: () => undefined,
      onExit: () => undefined
    }
  };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

describe("managed TUI controller", () => {
  it("creates the Alpha-managed default without an explicit society mode", async () => {
    const create = vi.fn(async () => ({
      conversation: CONVERSATION,
      firstMessage: { id: "user-1", role: "user" as const, text: "Delegate this when appropriate" }
    }));
    const controller = createManagedTuiController({
      client: client({ create }),
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore()
    });

    await controller.start(handlers().value);
    controller.submit("Delegate this when appropriate");
    await flush();

    expect(create).toHaveBeenCalledWith(
      {
        input: "Delegate this when appropriate",
        metadata: { source: "tui" }
      },
      expect.objectContaining({ maxRetries: 0 })
    );
    expect(controller.setSocietyMode).toBeUndefined();
    expect(controller.societyMode).toBeUndefined();
    controller.stop();
  });

  it("shows a stalled managed stream while keeping cancel available", async () => {
    const pending = pendingFrames();
    const sink = handlers();
    const cancel = vi.fn(async () => ({}));
    const controller = createManagedTuiController({
      client: client({
        streamEvents: () => pending.stream,
        cancel,
        controlStatus: async () => ({ runStatus: "canceled" as const })
      }),
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore(),
      stream: { idleDeadlineMs: 10, sleep: async () => undefined }
    });

    await controller.start(sink.value);
    controller.submit("watch the remote run");
    await new Promise<void>((resolve) => setTimeout(resolve, 25));

    const stalled = sink.statuses.find((status) => status.statusLabel?.includes("stalled"));
    expect(stalled?.statusLabel).toContain("press esc to cancel");
    expect(stalled?.managed?.stalled).toBe(true);

    controller.interrupt();
    await flush();
    expect(cancel).toHaveBeenCalledTimes(1);
    controller.stop();
  });

  it("keeps a quiet managed run open past several idle deadlines with the default reconnect budget", async () => {
    const sink = handlers();
    const onExit = vi.fn();
    let connections = 0;
    const controller = createManagedTuiController({
      client: client({
        streamEvents: () => {
          connections += 1;
          return pendingFrames().stream;
        }
      }),
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore(),
      stream: { idleDeadlineMs: 5, sleep: async () => undefined }
    });

    await controller.start({ ...sink.value, onExit });
    controller.submit("wait on a long tool");
    await vi.waitFor(() => expect(connections).toBeGreaterThan(8));

    expect(onExit).not.toHaveBeenCalled();
    expect(sink.statuses.some((status) => status.statusLabel === "managed stream disconnected")).toBe(false);
    controller.stop();
  });

  it("rejects local image mentions before managed network egress", async () => {
    const create = vi.fn(async () => ({
      conversation: CONVERSATION,
      firstMessage: { id: "user-1", role: "user" as const, text: "must not send" }
    }));
    const sink = handlers();
    const controller = createManagedTuiController({
      client: client({ create }),
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore()
    });

    await controller.start(sink.value);
    controller.submit('inspect @"/tmp/My Image.png"');
    controller.submit("inspect @./screenshots/failure.webp");
    controller.submit("inspect /tmp/private.png");
    controller.submit("inspect ./screenshots/failure.webp");
    controller.submit("inspect C:\\shots\\failure.jpg");
    controller.submit("inspect \\\\server\\share\\failure.jpeg");
    await flush();

    expect(create).not.toHaveBeenCalled();
    expect(sink.messages.map((message) => message.text).join("\n"))
      .toContain("attach the image from the managed Library");
    controller.stop();
  });

  it("does not mistake image filenames in prose for managed attachments", async () => {
    const create = vi.fn(async () => ({
      conversation: CONVERSATION,
      firstMessage: { id: "user-1", role: "user" as const, text: "sent" }
    }));
    const controller = createManagedTuiController({
      client: client({ create }),
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore()
    });

    await controller.start(handlers().value);
    controller.submit("document the logo.png cache bug and rename it to icon.png");
    await flush();

    expect(create).toHaveBeenCalledWith(
      {
        input: "document the logo.png cache bug and rename it to icon.png",
        metadata: { source: "tui" }
      },
      expect.objectContaining({ maxRetries: 0 })
    );
    controller.stop();
  });

  it("does not attach a restored stream when teardown wins the delayed detail read", async () => {
    const detail = deferred<{
      readonly conversation: typeof CONVERSATION;
      readonly messages: readonly [];
      readonly artifacts: readonly [];
    }>();
    const streamEvents = vi.fn(() => frames([]));
    const controller = createManagedTuiController({
      client: client({ get: async () => detail.promise, streamEvents }),
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore({ conversationId: CONVERSATION.id, sequence: 0, updatedAt: "2026-07-15T00:00:00.000Z" })
    });

    const starting = controller.start(handlers().value);
    controller.stop();
    detail.resolve({ conversation: CONVERSATION, messages: [], artifacts: [] });
    await starting;
    await flush();

    expect(streamEvents).not.toHaveBeenCalled();
  });

  it("does not attach a new managed stream after teardown during a delayed create", async () => {
    const created = deferred<{ readonly conversation: typeof CONVERSATION; readonly firstMessage: { readonly id: string; readonly role: "user"; readonly text: string } }>();
    const streamEvents = vi.fn(() => frames([]));
    const sdk = client({
      create: async () => created.promise,
      streamEvents
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(sink.value);
    controller.submit("do not reconnect after exit");
    await flush();
    const messagesBeforeStop = sink.messages.length;
    const statusesBeforeStop = sink.statuses.length;

    controller.stop();
    created.resolve({
      conversation: CONVERSATION,
      firstMessage: { id: "user-late", role: "user", text: "do not reconnect after exit" }
    });
    await flush();

    expect(streamEvents).not.toHaveBeenCalled();
    expect(sink.messages).toHaveLength(messagesBeforeStop);
    expect(sink.statuses).toHaveLength(statusesBeforeStop);
  });

  it("restores an active conversation, accepts its first sequence-1 event, and reconnects through the controller", async () => {
    const store = memoryStore({ conversationId: CONVERSATION.id, sequence: 0, updatedAt: "2026-07-15T00:00:00.000Z" });
    const after: number[] = [];
    const sdk = client({
      streamEvents: (_id, options) => {
        after.push(options.after);
        return after.length === 1
          ? frames([frame(1, "activity", { step: { id: "step-1", kind: "tool", title: "first step", status: "start" } })], new Error("disconnect"))
          : frames([
              frame(1, "activity", { step: { id: "step-1", kind: "tool", title: "first step", status: "start" } }),
              frame(2, "message_complete", {
                message: {
                  id: "agent-1",
                  text: "Recovered answer",
                  attachments: [{ itemId: "library-stream", hash: "b".repeat(64), title: "Streamed brief", bytes: 42 }],
                  sources: [{ url: "https://example.test/streamed", title: "Streamed source", via: "browser" }]
                }
              }),
              frame(3, "done")
            ]);
      }
    });
    const sink = handlers();
    const controller = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: store,
      stream: { sleep: async () => undefined }
    });

    await controller.start(sink.value);
    await flush();

    expect(after).toEqual([0, 1]);
    expect(sink.messages).toContainEqual(expect.objectContaining({ role: "user", text: "Recover this task" }));
    expect(sink.messages).toContainEqual(expect.objectContaining({ role: "assistant", text: "Recovered answer" }));
    expect(sink.tools).toEqual(["managed-step-1"]);
    const managed = sink.statuses.at(-1)?.managed;
    expect(managed).toMatchObject({
      transport: "managed",
      conversationId: CONVERSATION.id,
      sequence: 3,
      taskTree: { href: "http://127.0.0.1:8787/workspace/conversations/conversation-1/tree", integrity: "complete" },
      evidence: { verified: true, integrity: "evidence-hash" },
      browser: { href: "http://127.0.0.1:8787/workspace/conversations/conversation-1/browser/session" },
      attachmentManifest: [{ itemId: "library-stream", title: "Streamed brief" }],
      sources: [{ url: "https://example.test/streamed", title: "Streamed source" }]
    });
    expect(managed?.artifacts[0]).toMatchObject({ href: "http://127.0.0.1:8787/files/artifact-1", sha256: "a".repeat(64) });
    controller.stop();
  });

  it("replays the canonical society stream into the same tree view as a local run", async () => {
    const canonical: SocietyTreeStreamEvent[] = [];
    const board: unknown[] = [];
    const trees: SocietyTree[] = [];
    const sdk = client({
      streamEvents: () => frames([
        societyFrame(1, 0, "agent.society.expanded", { goal: "Recorded society" }),
        societyFrame(2, 1, "agent.task.delegated", { memberId: "agent-1-researcher", objective: "research the question" }),
        societyFrame(3, 2, "agent.task.progress", { memberId: "agent-1-researcher", text: "checking sources" }),
        societyFrame(4, 3, "agent.control", { action: "paused", actor: "user", scope: "member", taskId: "agent-1-researcher", memberId: "agent-1-researcher", reason: "inspect this lane" }),
        societyFrame(5, 4, "agent.task.completed", { memberId: "agent-1-researcher", ok: true, summary: "research complete" }),
        frame(6, "done")
      ])
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });

    await controller.start({
      ...sink.value,
      onSocietyTree: (tree) => { if (tree !== undefined) trees.push(tree); },
      onSocietyEvent: (event) => canonical.push(event),
      onSocietyBoardEvent: (event) => board.push(event),
    });
    controller.submit("Recorded society");
    await flush();

    expect(canonical.map((event) => event.kind)).toEqual([
      "agent.society.expanded",
      "agent.task.delegated",
      "agent.task.progress",
      "agent.control",
      "agent.task.completed",
    ]);
    expect(canonical[3]).toMatchObject({ kind: "agent.control", metadata: { action: "paused" } });
    expect(board).toEqual(canonical);
    const final = trees.at(-1);
    expect(final).toMatchObject({ rootId: "root-node", totalAgents: 1 });
    expect(final?.nodes.get("root-node")?.agents[0]).toMatchObject({
      id: "agent-1-researcher",
      label: "researcher",
      status: "ok",
      activity: "research complete",
    });
    expect(trees.length).toBeGreaterThan(1);
    controller.stop();
  });

  it("restores an idle saved conversation without clearing its pointer or opening SSE", async () => {
    const saved = { conversationId: CONVERSATION.id, sequence: 7, updatedAt: "2026-07-15T00:00:00.000Z" };
    const store = memoryStore(saved);
    const streamEvents = vi.fn(() => frames([]));
    const sdk = client({
      streamEvents,
      get: async () => ({
        conversation: { id: CONVERSATION.id, status: "done" as const, title: "Finished run" },
        messages: [
          { id: "idle-user", role: "user" as const, text: "Keep this transcript" },
          { id: "idle-agent", role: "agent" as const, text: "Finished answer" }
        ],
        artifacts: []
      })
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: store });

    await controller.start(sink.value);
    await flush();

    expect(streamEvents).not.toHaveBeenCalled();
    expect(sink.messages).toContainEqual(expect.objectContaining({ role: "user", text: "Keep this transcript" }));
    expect(sink.messages).toContainEqual(expect.objectContaining({ role: "assistant", text: "Finished answer" }));
    expect(store.load()).toMatchObject({ conversationId: saved.conversationId, sequence: saved.sequence });
    expect(store.saves.at(-1)).toMatchObject({ conversationId: saved.conversationId, sequence: saved.sequence });
    controller.stop();
  });

  it("creates and attaches a new conversation from the initial durable cursor", async () => {
    const after: number[] = [];
    const store = memoryStore();
    const sdk = client({
      streamEvents: (_id, options) => {
        after.push(options.after);
        return frames([frame(1, "done")]);
      }
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: store });

    await controller.start(sink.value);
    controller.submit("Create a managed task");
    await flush();

    expect(after).toEqual([0]);
    expect(store.saves.at(-1)).toMatchObject({ conversationId: CONVERSATION.id, sequence: 1 });
    expect(sink.messages).toContainEqual(expect.objectContaining({ role: "user", text: "Recover this task" }));
    controller.stop();
  });

  it("preserves managed activity output through completion instead of replacing earlier chunks", async () => {
    const sdk = client({
      streamEvents: () => frames([
        frame(1, "activity", { step: { id: "step-1", kind: "shell", title: "Run verification", status: "start" } }),
        frame(2, "activity_output", { stepId: "step-1", chunk: "first line\n" }),
        frame(3, "activity_output", { stepId: "step-1", chunk: "second line" }),
        frame(4, "activity", { step: { id: "step-1", kind: "shell", title: "Run verification", status: "ok" } }),
        frame(5, "done")
      ])
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });

    await controller.start(sink.value);
    controller.submit("run the check");
    await flush();

    expect(sink.toolEvents).toContainEqual(expect.objectContaining({
      id: "managed-step-1",
      state: "ok",
      output: "first line\nsecond line"
    }));
    controller.stop();
  });

  // Tiered approval default: a managed agent's risk is the remote's own free-text word ("low" for whatever
  // it does) and its action is neither in this workspace nor undoable here — its card never opens on once.
  it("a managed 'low' approval card opens on deny: it is not this process's gate", async () => {
    const live = pendingFrames();
    const sdk = client({ streamEvents: () => live.stream });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });

    await controller.start(sink.value);
    controller.submit("ship it");
    await flush();
    live.push(frame(1, "approval_request", {
      approval: { id: "managed-low", conversationId: CONVERSATION.id, title: "Update the production config", risk: "low", detail: "writes config/prod.json" }
    }));
    live.end();
    await flush();

    const card = sink.approvalRequests.find((request) => request.id === "managed-low");
    expect(card).toBeDefined();
    expect(card).not.toHaveProperty("fromLocalGate");
    expect(approvalEnterDefault(card!)).toBe("deny");
    controller.stop();
  });

  it("preserves a browser login takeover and keeps it distinct from a reusable approval grant", async () => {
    const live = pendingFrames();
    const sdk = client({ streamEvents: () => live.stream });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });

    await controller.start(sink.value);
    controller.submit("continue in the browser");
    await flush();
    live.push(frame(1, "approval_request", {
      approval: {
        id: "browser-login",
        conversationId: CONVERSATION.id,
        title: "Sign in to continue — you're driving",
        risk: "high",
        takeover: {
          kind: "browser_login_takeover",
          sessionId: "task-browser-login",
          loginUrl: "https://accounts.example.test/sign-in?state=secret#callback"
        }
      }
    }));
    live.end();
    await flush();

    expect(sink.approvalRequests).toContainEqual(expect.objectContaining({
      id: "browser-login",
      allowPermanent: false,
      takeover: {
        kind: "browser_login_takeover",
        sessionId: "task-browser-login",
        loginUrl: "https://accounts.example.test/sign-in"
      }
    }));
    controller.stop();
  });

  it("does not render late model or tool events after a confirmed cancel", async () => {
    const live = pendingFrames();
    const sdk = client({
      streamEvents: () => live.stream,
      controlStatus: async () => ({ runStatus: "canceled" as const, phase: "canceled" })
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(sink.value);
    controller.submit("do the work");
    await flush();

    await controller.controlManagedTask!("cancel");
    live.push(frame(1, "message_delta", { messageId: "agent-1", delta: "late secret-like model output" }));
    live.push(frame(2, "message_complete", { message: { id: "agent-1", text: "late answer" } }));
    live.push(frame(3, "activity", { step: { id: "tool-1", kind: "tool", title: "late tool", status: "ok" } }));
    live.push(frame(4, "done"));
    live.end();
    await flush();

    expect(sink.deltas).toEqual([]);
    expect(sink.messages.some((message) => message.text.includes("late answer"))).toBe(false);
    expect(sink.statuses.some((status) => status.busy === false && status.managed?.runStatus === "canceled")).toBe(true);
    expect(sink.statuses.some((status) => status.statusLabel === "managed cancel confirmed from authoritative status")).toBe(true);
    controller.stop();
  });

  it("reconciles replayed ephemeral assistant snapshots after reconnect without duplicating text", async () => {
    const after: number[] = [];
    const sdk = client({
      streamEvents: (_id, options) => {
        after.push(options.after);
        return after.length === 1
          ? frames([ephemeral("message_delta", { messageId: "agent-1", delta: "Hello" })], new Error("disconnect"))
          : frames([
              ephemeral("message_delta", { messageId: "agent-1", delta: "Hello" }),
              ephemeral("message_delta", { messageId: "agent-1", delta: " world" }),
              frame(1, "message_complete", { message: { id: "agent-1", text: "Hello world" } }),
              frame(2, "done")
            ]);
      }
    });
    const sink = handlers();
    const controller = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore({ conversationId: CONVERSATION.id, sequence: 0, updatedAt: "2026-07-15T00:00:00.000Z" }),
      stream: { sleep: async () => undefined }
    });

    await controller.start(sink.value);
    await flush();

    expect(after).toEqual([0, 0]);
    expect(sink.deltas).toEqual(["Hello", " world"]);
    controller.stop();
  });

  it("rejects replayed active status and approvals after a confirmed cancel", async () => {
    const live = pendingFrames();
    const sdk = client({
      streamEvents: () => live.stream,
      controlStatus: async () => ({ runStatus: "canceled" as const, phase: "canceled" })
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(sink.value);
    controller.submit("do the work");
    await flush();

    await controller.controlManagedTask!("cancel");
    const statusCountAfterCancel = sink.statuses.length;
    live.push(frame(1, "status", { status: "active" }));
    live.push(frame(2, "approval_request", {
      approval: { id: "approval-replayed", conversationId: CONVERSATION.id, title: "stale approval", risk: "high" }
    }));
    live.push(frame(3, "done"));
    live.end();
    await flush();

    expect(sink.approvals).toEqual([]);
    expect(sink.statuses.slice(statusCountAfterCancel).some((status) => status.busy === true && status.managed?.runStatus === "active")).toBe(false);
    expect(sink.statuses.at(-1)?.managed?.runStatus).toBe("canceled");
    controller.stop();
  });

  it("reconciles authoritative pause and resume mutations from a managed conversation", async () => {
    let paused = false;
    const pauseSpy = vi.fn(async () => { paused = true; });
    const resumeSpy = vi.fn(async () => { paused = false; });
    const controller = createManagedTuiController({
      client: client({
        pause: pauseSpy,
        resume: resumeSpy,
        controlStatus: async () => ({ runStatus: "active" as const, phase: paused ? "paused" : "thinking" })
      }),
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore({ conversationId: CONVERSATION.id, sequence: 0, updatedAt: "2026-07-15T00:00:00.000Z" })
    });
    await controller.start(handlers().value);

    await expect(controller.controlManagedTask!("pause")).resolves.toMatchObject({ ok: true, action: "pause", reconciled: true });
    await expect(controller.controlManagedTask!("resume")).resolves.toMatchObject({ ok: true, action: "resume", reconciled: true });
    expect(pauseSpy).toHaveBeenCalledOnce();
    expect(resumeSpy).toHaveBeenCalledOnce();
    controller.stop();
  });

  it("reconciles an ambiguous pause response from authoritative managed status", async () => {
    let request: { idempotencyKey?: string; maxRetries?: number } | undefined;
    const controller = createManagedTuiController({
      client: client({
        pause: async (_id, _body, options) => {
          request = options;
          throw new Error("response lost after commit");
        },
        controlStatus: async () => ({ runStatus: "active" as const, phase: "paused" })
      }),
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore({ conversationId: CONVERSATION.id, sequence: 0, updatedAt: "2026-07-15T00:00:00.000Z" })
    });
    await controller.start(handlers().value);

    await expect(controller.controlManagedTask!("pause")).resolves.toMatchObject({ ok: true, action: "pause", reconciled: true });
    expect(request).toMatchObject({ maxRetries: 0, idempotencyKey: "managed-tui:pause:conversation-1:1" });
    controller.stop();
  });

  // TUI-B04 verify MEDIUM-3: a detail that failed to load used to report 0 turns, so the resume picker
  // dropped an untitled conversation as an empty launch.
  it("a session whose detail fails to load has no turn count, not 0 turns", async () => {
    const untitled = { id: "conversation-3", status: "active" as const, phase: "thinking", createdAt: "2026-07-15T03:00:00.000Z" };
    const sdk = client({
      list: async () => ({ conversations: [untitled] }),
      get: async () => {
        throw new Error("detail unavailable");
      }
    });
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(handlers().value);
    await expect(controller.listSessions!()).resolves.toEqual([
      { id: untitled.id, turns: 0, turnsUnknown: true, createdAt: untitled.createdAt, current: false }
    ]);
    controller.stop();
  });

  it("keeps managed turn and usage metadata in session rows", async () => {
    const managed = { id: "conversation-usage", status: "done" as const, phase: "done", createdAt: "2026-07-15T02:00:00.000Z", turns: 4, totalTokens: 2400, costUsd: 0.0245, costPriced: true };
    const sdk = client({
      list: async () => ({ conversations: [managed] }),
      get: async () => ({ conversation: managed, messages: [], artifacts: [] })
    });
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(handlers().value);
    await expect(controller.listSessions!()).resolves.toEqual([{
      id: managed.id,
      turns: 4,
      createdAt: managed.createdAt,
      current: false,
      usage: { totalTokens: 2400, costUsd: 0.0245, costPriced: true }
    }]);
    controller.stop();
  });

  it("lists and selects durable managed sessions, then restores the selection after restart", async () => {
    const selected = { id: "conversation-2", status: "active" as const, phase: "thinking", title: "Second run", createdAt: "2026-07-15T02:00:00.000Z" };
    const store = memoryStore();
    const sdk = client({
      list: async () => ({ conversations: [{ ...CONVERSATION, title: "First run", createdAt: "2026-07-15T01:00:00.000Z" }, selected] }),
      get: async (id) => ({
        conversation: id === selected.id ? selected : CONVERSATION,
        messages: [{ id: `user-${id}`, role: "user" as const, text: `recover ${id}` }],
        artifacts: []
      })
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: store });
    await controller.start(sink.value);

    await expect(controller.listSessions!()).resolves.toEqual([
      { id: selected.id, turns: 1, createdAt: selected.createdAt, current: false, title: "Second run" },
      { id: CONVERSATION.id, turns: 1, createdAt: "2026-07-15T01:00:00.000Z", current: false, title: "First run" }
    ]);
    await expect(controller.resumeManagedSession!(selected.id)).resolves.toContainEqual(expect.objectContaining({ text: `recover ${selected.id}` }));
    expect(store.saves.at(-1)).toMatchObject({ conversationId: selected.id, sequence: 1 });
    controller.stop();

    const restarted = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: store });
    const restartSink = handlers();
    await restarted.start(restartSink.value);
    await flush();
    expect(restartSink.messages).toContainEqual(expect.objectContaining({ text: `recover ${selected.id}` }));
    restarted.stop();
  });

  it("preserves attachment order, removes duplicates, sends follow-up attachments, and renders durable manifests", async () => {
    let createBody: { attachments?: readonly { itemId: string }[] } | undefined;
    let steerBody: { attachments?: readonly { itemId: string }[] } | undefined;
    const sdk = client({
      create: async (body) => {
        createBody = body;
        return { conversation: CONVERSATION, firstMessage: { id: "user-1", role: "user" as const, text: "Recover this task" } };
      },
      steer: async (_id, body) => {
        steerBody = body;
        return { message: { id: "follow-up-1", role: "user" as const, text: body.input }, duplicate: false };
      },
      get: async () => ({
        conversation: CONVERSATION,
        messages: [{
          id: "user-1",
          role: "user" as const,
          text: "Recover this task",
          attachments: [{ itemId: "library-a", hash: "a".repeat(64), title: "Brief", bytes: 12, mediaType: "text/plain" }],
          sources: [{ url: "https://example.test/source", title: "Source", via: "web_search" as const }]
        }],
        artifacts: []
      })
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(sink.value);

    expect(controller.setManagedAttachments!([{ itemId: "library-a" }, { itemId: "library-b" }, { itemId: "library-a" }, { itemId: " " }]))
      .toEqual([{ itemId: "library-a" }, { itemId: "library-b" }]);
    controller.submit("start with attachments");
    await flush();
    expect(createBody?.attachments).toEqual([{ itemId: "library-a" }, { itemId: "library-b" }]);

    expect(controller.setManagedAttachments!([{ itemId: "library-b" }, { itemId: "library-c" }, { itemId: "library-b" }]))
      .toEqual([{ itemId: "library-b" }, { itemId: "library-c" }]);
    controller.submit("follow up");
    await flush();
    expect(steerBody?.attachments).toEqual([{ itemId: "library-b" }, { itemId: "library-c" }]);
    expect(sink.statuses.at(-1)?.managed).toMatchObject({
      pendingAttachments: [],
      attachmentManifest: [{ itemId: "library-a", title: "Brief" }],
      sources: [{ url: "https://example.test/source", title: "Source" }]
    });
    controller.stop();
  });

  it("reuses one immutable follow-up key and attachment payload until an ambiguous steer is confirmed", async () => {
    const keys: string[] = [];
    const bodies: Array<{ readonly input: string; readonly attachments?: readonly { itemId: string }[] }> = [];
    let attempts = 0;
    const sdk = client({
      steer: async (_id, body, options) => {
        attempts += 1;
        keys.push(options?.idempotencyKey ?? "");
        bodies.push(body);
        if (attempts <= 2) throw new Error("response lost after follow-up commit");
        return {
          message: { id: "follow-up-durable", role: "user" as const, text: body.input },
          duplicate: true
        };
      }
    });
    const sink = handlers();
    const controller = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore({ conversationId: CONVERSATION.id, sequence: 0, updatedAt: "2026-07-15T00:00:00.000Z" })
    });
    await controller.start(sink.value);
    controller.setManagedAttachments!([{ itemId: "library-a" }, { itemId: "library-b" }]);

    controller.submit("follow up safely");
    await flush();
    expect(keys).toEqual([
      "managed-tui:steer:conversation-1:1",
      "managed-tui:steer:conversation-1:1"
    ]);
    expect(controller.setManagedAttachments!([{ itemId: "library-new" }]))
      .toEqual([{ itemId: "library-a" }, { itemId: "library-b" }]);
    controller.submit("different prompt");
    await flush();
    expect(keys).toHaveLength(2);

    controller.submit("follow up safely");
    await flush();
    expect(keys).toEqual([
      "managed-tui:steer:conversation-1:1",
      "managed-tui:steer:conversation-1:1",
      "managed-tui:steer:conversation-1:1"
    ]);
    expect(bodies).toEqual(Array.from({ length: 3 }, () => ({
      input: "follow up safely",
      attachments: [{ itemId: "library-a" }, { itemId: "library-b" }]
    })));
    expect(sink.messages.filter((message) => message.text === "follow up safely")).toHaveLength(1);
    expect(sink.statuses.at(-1)?.managed?.pendingAttachments).toEqual([]);
    controller.stop();
  });

  it("tombstones an SSE-confirmed cancel before replayed active status and approvals can resurrect it", async () => {
    const live = pendingFrames();
    const sdk = client({
      streamEvents: () => live.stream,
      cancel: async () => ({}),
      controlStatus: async () => ({ runStatus: "active" as const, phase: "canceling" })
    });
    const sink = handlers();
    const controller = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore({ conversationId: CONVERSATION.id, sequence: 0, updatedAt: "2026-07-15T00:00:00.000Z" })
    });
    await controller.start(sink.value);
    await expect(controller.controlManagedTask!("cancel")).resolves.toMatchObject({ ok: true, action: "cancel" });

    live.push(frame(1, "status", { status: "canceled" }));
    live.push(frame(2, "status", { status: "active" }));
    live.push(frame(3, "approval_request", {
      approval: { id: "approval-after-cancel", conversationId: CONVERSATION.id, title: "stale approval", risk: "high" }
    }));
    live.end();
    await flush();

    expect(sink.approvals).toEqual([]);
    expect(sink.statuses.at(-1)?.managed?.runStatus).toBe("canceled");
    controller.stop();
  });

  it("uses separate create keys for controller launches and reuses a key for an ambiguous retry", async () => {
    const keys: string[] = [];
    let attempts = 0;
    const sdk = client({
      create: async (_body, options) => {
        keys.push(options?.idempotencyKey ?? "");
        attempts += 1;
        if (attempts === 1) throw new Error("response lost after commit");
        return { conversation: CONVERSATION, firstMessage: { id: "user-1", role: "user" as const, text: "Recover this task" } };
      }
    });
    const firstController = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore(),
      newCreateIdempotencyKey: () => "managed-tui:create:launch-one"
    });
    const secondController = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore(),
      newCreateIdempotencyKey: () => "managed-tui:create:launch-two"
    });
    await firstController.start(handlers().value);
    firstController.submit("start safely");
    await flush();
    await secondController.start(handlers().value);
    secondController.submit("start safely");
    await flush();

    expect(keys).toEqual([
      "managed-tui:create:launch-one",
      "managed-tui:create:launch-one",
      "managed-tui:create:launch-two"
    ]);
    firstController.stop();
    secondController.stop();
  });

  it("keeps an unresolved create key for a same-prompt retry", async () => {
    const keys: string[] = [];
    let attempts = 0;
    const sdk = client({
      create: async (_body, options) => {
        keys.push(options?.idempotencyKey ?? "");
        attempts += 1;
        if (attempts < 3) throw new Error("connection unavailable");
        return { conversation: CONVERSATION, firstMessage: { id: "user-1", role: "user" as const, text: "Recover this task" } };
      }
    });
    const controller = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore(),
      newCreateIdempotencyKey: () => "managed-tui:create:retry"
    });
    await controller.start(handlers().value);
    controller.submit("start safely");
    await flush();
    controller.submit("start safely");
    await flush();

    expect(keys).toEqual([
      "managed-tui:create:retry",
      "managed-tui:create:retry",
      "managed-tui:create:retry"
    ]);
    controller.stop();
  });

  it("keeps the create key when the create receipt arrives but repeated detail reconciliation fails", async () => {
    const keys: string[] = [];
    let detailReads = 0;
    const sdk = client({
      create: async (_body, options) => {
        keys.push(options?.idempotencyKey ?? "");
        return { conversation: CONVERSATION, firstMessage: { id: "user-1", role: "user" as const, text: "Recover this task" } };
      },
      get: async () => {
        detailReads += 1;
        if (detailReads < 3) throw new Error("detail response unavailable");
        return {
          conversation: { ...CONVERSATION, status: "done" as const },
          messages: [{ id: "user-1", role: "user" as const, text: "Recover this task" }],
          artifacts: []
        };
      }
    });
    const controller = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore(),
      newCreateIdempotencyKey: () => "managed-tui:create:detail-retry"
    });
    await controller.start(handlers().value);
    controller.submit("start safely");
    await flush();
    controller.submit("start safely");
    await flush();

    expect(keys).toEqual([
      "managed-tui:create:detail-retry",
      "managed-tui:create:detail-retry",
      "managed-tui:create:detail-retry"
    ]);
    controller.stop();
  });

  it("discards a create key after a known create failure", async () => {
    const keys: string[] = [];
    let attempts = 0;
    const sdk = client({
      create: async (_body, options) => {
        keys.push(options?.idempotencyKey ?? "");
        attempts += 1;
        if (attempts === 1) throw { status: 400 };
        return { conversation: CONVERSATION, firstMessage: { id: "user-1", role: "user" as const, text: "Recover this task" } };
      }
    });
    const generatedKeys = ["managed-tui:create:first", "managed-tui:create:second"];
    const controller = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore(),
      newCreateIdempotencyKey: () => generatedKeys.shift()!
    });
    await controller.start(handlers().value);
    controller.submit("start safely");
    await flush();
    controller.submit("start safely");
    await flush();

    expect(keys).toEqual(["managed-tui:create:first", "managed-tui:create:second"]);
    controller.stop();
  });

  it("reports owner authorization refusal without changing the active run", async () => {
    const sdk = client({
      cancel: async () => { throw { status: 403, message: "owner bearer should never be rendered" }; }
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(sink.value);
    controller.submit("do the work");
    await flush();

    const result = await controller.controlManagedTask!("cancel");

    expect(result).toMatchObject({ ok: false, action: "cancel" });
    expect(sink.messages.at(-1)?.text).toBe("managed daemon refused cancel for this conversation owner");
    expect(sink.statuses.at(-1)?.managed?.runStatus).toBe("active");
    controller.stop();
  });

  it.each(["API_KEY_INVALID", "API_KEY_EXPIRED"] as const)(
    "shows the credential hint for Google's %s response",
    async (reason) => {
      const sdk = client({
        cancel: async () => {
          throw { status: 400, message: "INVALID_ARGUMENT", details: [{ reason }] };
        }
      });
      const sink = handlers();
      const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
      await controller.start(sink.value);
      controller.submit("do the work");
      await flush();

      await controller.controlManagedTask!("cancel");

      expect(sink.messages.at(-1)?.text).toBe("managed daemon rejected credentials while trying to cancel");
      controller.stop();
    },
  );

  it.each([
    ["a bad key", `400 ${GOOGLE_OPENAI_COMPAT_BAD_KEY_BODY}`],
    ["an empty key (raw body as the message)", GOOGLE_OPENAI_COMPAT_BAD_KEY_BODY],
    ["no key", `400 ${GOOGLE_OPENAI_COMPAT_NO_KEY_BODY}`],
  ])("shows the credential hint for Google's OpenAI-compatible 400 on %s", async (_label, message) => {
    const sdk = client({
      cancel: async () => { throw { status: 400, message }; }
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(sink.value);
    controller.submit("do the work");
    await flush();

    await controller.controlManagedTask!("cancel");

    expect(sink.messages.at(-1)?.text).toBe("managed daemon rejected credentials while trying to cancel");
    controller.stop();
  });

  it("does not show the credential hint for another provider's 400 without the key phrase", async () => {
    const sdk = client({
      cancel: async () => {
        throw { status: 400, message: '400 {"error":{"message":"Invalid value for model","type":"invalid_request_error"}}' };
      }
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(sink.value);
    controller.submit("do the work");
    await flush();

    await controller.controlManagedTask!("cancel");

    expect(sink.messages.at(-1)?.text).toBe("managed daemon could not cancel");
    controller.stop();
  });

  it("does not treat a plain managed 400 as an authentication failure", async () => {
    const sdk = client({
      cancel: async () => { throw { status: 400, message: "INVALID_ARGUMENT" }; }
    });
    const sink = handlers();
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(sink.value);
    controller.submit("do the work");
    await flush();

    await controller.controlManagedTask!("cancel");

    expect(sink.messages.at(-1)?.text).toBe("managed daemon could not cancel");
    controller.stop();
  });

  it("reconciles an ambiguous cancel response with the authoritative control state", async () => {
    let request: { idempotencyKey?: string; maxRetries?: number } | undefined;
    const sdk = client({
      cancel: async (_id, options) => {
        request = options;
        throw new Error("connection lost after request write");
      },
      controlStatus: async () => ({ runStatus: "canceled" as const, phase: "canceled" })
    });
    const controller = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore({ conversationId: CONVERSATION.id, sequence: 0, updatedAt: "2026-07-15T00:00:00.000Z" })
    });
    await controller.start(handlers().value);

    const result = await controller.controlManagedTask!("cancel");

    expect(request).toMatchObject({ maxRetries: 0, idempotencyKey: "managed-tui:cancel:conversation-1:1" });
    expect(result).toMatchObject({ ok: true, action: "cancel", reconciled: true });
    controller.stop();
  });

  it("keeps artifact links on the configured daemon origin", async () => {
    const sdk = client({
      get: async () => ({
        conversation: CONVERSATION,
        messages: [],
        artifacts: [{ id: "artifact-1", name: "answer.txt", sha256: "a".repeat(64), downloadUrl: "https://untrusted.example/artifact" }]
      })
    });
    const sink = handlers();
    const controller = createManagedTuiController({
      client: sdk,
      workspaceRoot: "/tmp/project",
      stateStore: memoryStore({ conversationId: CONVERSATION.id, sequence: 0, updatedAt: "2026-07-15T00:00:00.000Z" })
    });

    await controller.start(sink.value);
    await flush();

    expect(sink.statuses.at(-1)?.managed?.artifacts[0]?.href)
      .toBe("http://127.0.0.1:8787/workspace/artifacts/artifact-1");
    controller.stop();
  });

  it("fails closed when a configured managed daemon is unavailable", () => {
    const sink = handlers();
    const controller = createManagedTuiUnavailableController();

    controller.start(sink.value);
    controller.submit("this must not run locally");

    expect(sink.statuses.at(-1)).toMatchObject({ providerId: "managed", statusLabel: "managed daemon unavailable" });
    expect(sink.messages.map((message) => message.text).join("\n")).not.toContain("this must not run locally");
    expect(sink.messages.at(-1)?.text).toContain("--local");
    controller.stop();
  });

  it("never copies a secret-bearing daemon error into the transcript", async () => {
    const sink = handlers();
    const sdk = client({
      create: async () => { throw new Error("Bearer top-secret-token was rejected"); }
    });
    const controller = createManagedTuiController({ client: sdk, workspaceRoot: "/tmp/project", stateStore: memoryStore() });
    await controller.start(sink.value);
    controller.submit("start safely");
    await flush();

    expect(sink.messages.at(-1)?.text).toBe("managed daemon could not start the managed task");
    expect(sink.messages.map((message) => message.text).join("\n")).not.toContain("top-secret-token");
    controller.stop();
  });
});
