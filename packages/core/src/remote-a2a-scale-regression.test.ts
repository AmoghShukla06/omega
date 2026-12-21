import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RemoteA2aConversationLimitError,
  remoteA2aAgent,
  type RemoteA2aAgentClient,
  type RemoteA2aConversationSlot,
  type RemoteA2aConversationStore,
} from "./index.js";

function makeEchoPeer(options: { readonly inputRequiredSessions?: ReadonlySet<string> } = {}) {
  const seenRequests: Array<{ contextId?: string; taskId?: string; text: string }> = [];
  let seq = 0;
  const client: RemoteA2aAgentClient = {
    async requestV1(method, params) {
      if (method !== "SendMessage")
        return { task: { id: "t", status: { state: "TASK_STATE_COMPLETED" } } };
      seq += 1;
      const msg = (params.message ?? {}) as Record<string, unknown>;
      const contextId = typeof msg.contextId === "string" ? msg.contextId : undefined;
      const taskId = typeof msg.taskId === "string" ? msg.taskId : undefined;
      const parts = Array.isArray(msg.parts) ? msg.parts : [];
      const text = String((parts[0] as Record<string, unknown> | undefined)?.text ?? "");
      seenRequests.push({
        ...(contextId ? { contextId } : {}),
        ...(taskId ? { taskId } : {}),
        text,
      });
      const nextContextId = contextId ?? `ctx-${seq}`;
      const wantsInput = options.inputRequiredSessions?.has(text) === true && taskId === undefined;
      const nextTaskId = taskId ?? `task-${seq}`;
      return {
        task: {
          id: nextTaskId,
          contextId: nextContextId,
          status: {
            state: wantsInput ? "TASK_STATE_INPUT_REQUIRED" : "TASK_STATE_COMPLETED",
            message: {
              role: "ROLE_AGENT",
              parts: [{ text: `reply:${nextContextId}:${nextTaskId}` }],
            },
          },
        },
      };
    },
  };
  return { client, seenRequests };
}

describe("remoteA2aAgent conversation slot scale & durability", () => {
  it("preserves contextId across 2,000 interleaved sessions (above old 1,024 cap)", async () => {
    const peer = makeEchoPeer();
    const spec = remoteA2aAgent({ id: "peer-scale", client: peer.client });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry() });
    const N = 2_000;
    const expectedContext = new Map<string, string>();

    for (let i = 0; i < N; i += 1) {
      const sid = `sess-${i}`;
      await runtime.run(spec, { input: `turn1-${i}`, sessionId: sid });
      expectedContext.set(sid, peer.seenRequests.at(-1)!.contextId ?? `ctx-${i + 1}`);
    }
    peer.seenRequests.length = 0;
    for (let i = 0; i < N; i += 1) {
      const sid = `sess-${i}`;
      await runtime.run(spec, { input: `turn2-${i}`, sessionId: sid });
      expect(peer.seenRequests.at(-1)?.contextId).toBe(expectedContext.get(sid));
    }
  });

  it("never evicts an INPUT_REQUIRED taskId regardless of subsequent turns and throws when all slots are protected", async () => {
    const peer = makeEchoPeer({ inputRequiredSessions: new Set(["need-input", "need-input-2"]) });
    const trace = new InMemoryTraceSink();
    const spec = remoteA2aAgent({ id: "peer-cap", client: peer.client, maxConversations: 3 });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), trace });

    await runtime.run(spec, { input: "need-input", sessionId: "pinned" });
    for (let i = 0; i < 20; i += 1) {
      await runtime.run(spec, { input: `other-${i}`, sessionId: `other-${i}` });
    }
    const evictions = trace.events.filter((e) => e.kind === "remote_a2a.conversation_evicted");
    expect(evictions.length).toBeGreaterThan(0);

    peer.seenRequests.length = 0;
    await runtime.run(spec, { input: "my-answer", sessionId: "pinned" });
    expect(peer.seenRequests[0]?.contextId).toBe("ctx-1");
    expect(peer.seenRequests[0]?.taskId).toBe("task-1");

    // Fill all slots with protected INPUT_REQUIRED tasks, then verify RemoteA2aConversationLimitError.
    const capPeer = makeEchoPeer({ inputRequiredSessions: new Set(["p1", "p2"]) });
    const capSpec = remoteA2aAgent({
      id: "peer-full",
      client: capPeer.client,
      maxConversations: 2,
    });
    await runtime.run(capSpec, { input: "p1", sessionId: "s1" });
    await runtime.run(capSpec, { input: "p2", sessionId: "s2" });
    await expect(runtime.run(capSpec, { input: "p3", sessionId: "s3" })).rejects.toBeInstanceOf(
      RemoteA2aConversationLimitError,
    );
  });

  it("retains contextId across process restart when an external conversationStore is provided", async () => {
    const backing = new Map<string, RemoteA2aConversationSlot>();
    const conversationStore: RemoteA2aConversationStore = {
      get: (key) => backing.get(key),
      set: (key, slot) => {
        backing.set(key, slot);
      },
      delete: (key) => {
        backing.delete(key);
      },
    };
    const peer = makeEchoPeer();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry() });

    const specBeforeRestart = remoteA2aAgent({
      id: "peer-durable",
      client: peer.client,
      conversationStore,
    });
    await runtime.run(specBeforeRestart, { input: "hello", sessionId: "durable-sess" });

    // Simulate process restart with a brand new remoteA2aAgent instance sharing the same durable store.
    const specAfterRestart = remoteA2aAgent({
      id: "peer-durable",
      client: peer.client,
      conversationStore,
    });
    await runtime.run(specAfterRestart, { input: "follow-up", sessionId: "durable-sess" });
    expect(peer.seenRequests[1]?.contextId).toBe("ctx-1");
  });
});
