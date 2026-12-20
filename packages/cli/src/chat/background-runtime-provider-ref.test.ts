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
import type { ChatBackgroundTaskSettlementEvent } from "./background-task-events.js";
import { createDynamicChatModelProvider } from "./provider-ref.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

class RecordingProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];

  constructor(readonly id: string) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: `reply from ${this.id}` };
  }
}

describe("chat background runtime provider ref", () => {
  it("tracks tool-result media support across provider rebinds", () => {
    const capable: ModelProvider = {
      id: "capable",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      generate: async () => ({ content: "ok" })
    };
    const inputOnly: ModelProvider = {
      id: "input-only",
      supports: ["text", "image"],
      generate: async () => ({ content: "ok" })
    };
    let current = capable;
    const dynamic = createDynamicChatModelProvider(() => current);

    expect(dynamic.toolResultMedia).toBe(capable.toolResultMedia);
    current = inputOnly;
    expect(dynamic.toolResultMedia).toBeUndefined();
  });

  it("projects retained media against the current provider on direct generate and stream calls", async () => {
    const requests: ModelRequest[] = [];
    const inputOnly: ModelProvider = {
      id: "input-only",
      supports: ["text", "image"],
      async generate(request) {
        requests.push(request);
        return { content: "safe" };
      }
    };
    const dynamic = createDynamicChatModelProvider(() => inputOnly);
    const request: ModelRequest = {
      agent: { id: "dynamic-media", name: "Dynamic media", instructions: "", model: dynamic.id },
      messages: [{
        role: "tool",
        name: "view_image",
        toolCallId: "dynamic-view",
        content: [
          { type: "text", text: "{\"attached\":true}" },
          { type: "image", url: "data:image/png;base64,DYNAMIC_PIXEL_SECRET", mimeType: "image/png" }
        ]
      }],
      tools: [{
        name: "view_image",
        description: "View image.",
        inputSchema: { type: "object" },
        metadata: { annotations: { resultMedia: ["image"] } }
      }],
      modalities: ["text", "image"]
    };

    await dynamic.generate(request);
    for await (const _event of dynamic.stream!(request)) { /* drain fallback */ }

    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests)).not.toContain("DYNAMIC_PIXEL_SECRET");
    expect(requests.every((seen) => seen.tools.length === 0)).toBe(true);
    expect(requests.every((seen) => seen.messages[0]?.content === "{\"attached\":true}\n[image:image/png omitted: unsupported transport]")).toBe(true);
  });

  it("launches new background lanes with the current provider", async () => {
    const firstProvider = new RecordingProvider("provider-a");
    const secondProvider = new RecordingProvider("provider-b");
    let currentProvider: ModelProvider = firstProvider;
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [firstProvider, secondProvider], memory });
    const sessionStore = new InMemoryDurableRunStore();
    const baseAgent = (): AgentSpec => ({
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "fixture",
      model: currentProvider.id,
      tools: [],
    });
    const sessionRecord = await sessionStore.create({
      agent: baseAgent(),
      input: { input: "", sessionId: "provider-ref-session", workspaceId: "provider-ref-project" },
      metadata: { chatSessionId: "provider-ref-session", projectId: "provider-ref-project" },
    });
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider: firstProvider,
      getProvider: () => currentProvider,
      memory,
      tools: [],
      io: {},
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord,
      sessionId: "provider-ref-session",
      projectId: "provider-ref-project",
      workspaceRoot: process.cwd(),
      getAgentSpec: baseAgent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: async () => {},
      subagents: [{
        id: "researcher",
        name: "Researcher",
        scope: "read-only",
        instructions: "Inspect only.",
      }],
    });

    currentProvider = secondProvider;
    await expect(runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "inspect current provider",
    })).resolves.toMatchObject({
      ok: true,
      id: "bg-1",
    });
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));

    expect(firstProvider.requests).toHaveLength(0);
    expect(secondProvider.requests).toHaveLength(1);
    expect(runtime.tasks[0]?.artifact?.provenance).toMatchObject({
      producer: {
        providerId: "provider-b",
        model: "provider-b",
      },
    });
  });

  it("runs a workspace lane on its configured provider instead of the chat provider", async () => {
    const chatProvider = new RecordingProvider("provider-a");
    const laneProvider = new RecordingProvider("provider-b");
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [chatProvider, laneProvider], memory });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "fixture",
      model: chatProvider.id,
      tools: [],
    };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "workspace-model-session", workspaceId: "workspace-model-project" },
      metadata: { chatSessionId: "workspace-model-session", projectId: "workspace-model-project" },
    });
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider: chatProvider,
      memory,
      tools: [],
      io: {},
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord,
      sessionId: "workspace-model-session",
      projectId: "workspace-model-project",
      workspaceRoot: process.cwd(),
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: async () => {},
      subagents: [{
        id: "reviewer",
        name: "Reviewer",
        scope: "read-only",
        instructions: "Inspect only.",
        model: laneProvider.id,
      }],
    });

    await expect(runtime.startBackgroundTaskFromTool({
      agentId: "reviewer",
      task: "inspect with the configured lane model",
    })).resolves.toMatchObject({ ok: true, id: "bg-1" });
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));

    expect(chatProvider.requests).toHaveLength(0);
    expect(laneProvider.requests).toHaveLength(1);
    expect(runtime.tasks[0]?.artifact?.provenance).toMatchObject({
      producer: { providerId: "provider-b", model: "provider-b" },
    });
  });

  it("emits settlement events when a background lane finishes", async () => {
    const provider = new RecordingProvider("provider-a");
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
      input: { input: "", sessionId: "settlement-session", workspaceId: "settlement-project" },
      metadata: { chatSessionId: "settlement-session", projectId: "settlement-project" },
    });
    const settled: ChatBackgroundTaskSettlementEvent[] = [];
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
      sessionId: "settlement-session",
      projectId: "settlement-project",
      workspaceRoot: process.cwd(),
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: async () => {},
      onTaskSettled: (event) => settled.push(event),
      subagents: [{
        id: "researcher",
        name: "Researcher",
        scope: "read-only",
        instructions: "Inspect only.",
      }],
    });

    await expect(runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "inspect settlement events",
    })).resolves.toMatchObject({ ok: true, id: "bg-1" });
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));

    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      status: "done",
      task: { id: "bg-1", status: "done", settlementDelivery: "delivered" },
      eventNames: ["background:done", "background:bg-1:done"],
    });

    const restoredRecord = await sessionStore.get(sessionRecord.id);
    expect(restoredRecord?.metadata).toBeDefined();
    const replayed: ChatBackgroundTaskSettlementEvent[] = [];
    await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [],
      io: {},
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord: restoredRecord!,
      sessionId: "settlement-session",
      projectId: "settlement-project",
      workspaceRoot: process.cwd(),
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: async () => {},
      onTaskSettled: (event) => replayed.push(event),
      subagents: [{ id: "researcher", name: "Researcher", scope: "read-only", instructions: "Inspect only." }],
    });
    expect(replayed).toHaveLength(0);
  });
});
