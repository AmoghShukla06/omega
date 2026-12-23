import { describe, expect, it, vi } from "vitest";
import type {
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
  ToolDefinition,
} from "@omega/core";
import {
  applyTuiProviderRebind,
  resolveTuiConnectProviderRebind,
  resolveTuiProviderRebind,
  resolveTuiVertexProviderRebind,
} from "./provider-rebind.js";

class FixtureProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  constructor(readonly id: string) {}
  async generate(): Promise<{ content: string }> {
    return { content: "ok" };
  }
  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

describe("TUI provider rebind", () => {
  it("rejects non-Connect providers before resolving credentials", async () => {
    const resolveBackend = vi.fn();

    await expect(resolveTuiConnectProviderRebind({
      vendor: "custom-local",
      model: "custom-model",
      resolveBackend,
    })).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/not a built-in Connect provider/i),
    });
    expect(resolveBackend).not.toHaveBeenCalled();
  });

  it("resolves a Connect provider through the injected backend resolver", async () => {
    const provider = new FixtureProvider("gpt-4o");
    const resolveBackend = vi.fn(async () => ({
      ok: true as const,
      provider,
      authMode: "apiKey" as const,
      source: "env" as const,
      model: "gpt-4o",
    }));

    await expect(resolveTuiConnectProviderRebind({
      vendor: "openai",
      model: "gpt-4o",
      env: { OPENAI_API_KEY: "sk-test" } as NodeJS.ProcessEnv,
      resolveBackend,
    })).resolves.toMatchObject({
      ok: true,
      rebind: {
        vendor: "openai",
        model: "gpt-4o",
        providerId: "gpt-4o",
        provider,
        source: "connect",
      },
    });
    expect(resolveBackend).toHaveBeenCalledWith(expect.objectContaining({
      vendor: "openai",
      model: "gpt-4o",
    }));
  });

  it("resolves a custom provider through the injected custom backend resolver", async () => {
    const provider = new FixtureProvider("local-model");
    const resolveCustomBackend = vi.fn(async () => ({
      ok: true as const,
      provider,
      model: "local-model",
      source: "env" as const,
      definition: {
        id: "local-llama",
        label: "Local Llama",
        kind: "openai-compatible" as const,
        baseUrl: "http://127.0.0.1:1234/v1",
        apiKeyEnv: "LOCAL_LLAMA_KEY",
        defaultModel: "local-model",
        models: ["local-model"],
      },
    }));

    await expect(resolveTuiProviderRebind({
      vendor: "local-llama",
      model: "local-model",
      env: { LOCAL_LLAMA_KEY: "sk-local" } as NodeJS.ProcessEnv,
      resolveCustomBackend,
    })).resolves.toMatchObject({
      ok: true,
      rebind: {
        vendor: "local-llama",
        model: "local-model",
        providerId: "local-model",
        provider,
        source: "custom",
      },
    });
    expect(resolveCustomBackend).toHaveBeenCalledWith(expect.objectContaining({
      vendor: "local-llama",
      model: "local-model",
    }));
  });


  it("mid-session switch to vertex no longer falls through to 'unknown custom provider: vertex' (BLOCKER 1 seam)", async () => {
    const provider = new FixtureProvider("vertex:gemini-3.5-flash");
    const resolveVertexBackend = vi.fn(async () => ({
      ok: true as const,
      provider,
      model: "gemini-3.5-flash",
    }));

    await expect(resolveTuiProviderRebind({
      vendor: "vertex",
      model: "gemini-3.5-flash",
      env: { GOOGLE_APPLICATION_CREDENTIALS: "/tmp/sa.json" } as NodeJS.ProcessEnv,
      resolveVertexBackend,
    })).resolves.toMatchObject({
      ok: true,
      rebind: {
        vendor: "vertex",
        model: "gemini-3.5-flash",
        providerId: "vertex:gemini-3.5-flash",
        provider,
        source: "vertex",
      },
    });
    expect(resolveVertexBackend).toHaveBeenCalledWith(expect.objectContaining({
      model: "gemini-3.5-flash",
    }));
  });

  it("resolveTuiVertexProviderRebind surfaces the actionable failure reason on no credential", async () => {
    const resolveVertexBackend = vi.fn(async () => ({
      ok: false as const,
      reason: "No Vertex service-account credential found. Set GOOGLE_APPLICATION_CREDENTIALS…",
    }));

    await expect(resolveTuiVertexProviderRebind({
      vendor: "vertex",
      model: "gemini-3.5-flash",
      env: {} as NodeJS.ProcessEnv,
      resolveVertexBackend,
    })).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining("GOOGLE_APPLICATION_CREDENTIALS"),
    });
  });

  it("resolves claude-code (and claude-sub alias) through resolveClaudeCodeBackend instead of custom providers", async () => {
    const provider = new FixtureProvider("claude-code:claude-opus-5-5");
    const resolveClaudeCodeBackend = vi.fn(async () => ({
      ok: true as const,
      provider,
      model: "claude-opus-5-5",
      binaryPath: "/usr/local/bin/claude",
    }));

    const resolved = await resolveTuiProviderRebind({
      vendor: "claude-sub",
      model: "claude-opus-5-5",
      env: {} as NodeJS.ProcessEnv,
      cwd: "/tmp/ws",
      resolveClaudeCodeBackend,
    });
    expect(resolved).toEqual({
      ok: true,
      rebind: {
        vendor: "claude-code",
        model: "claude-opus-5-5",
        providerId: "claude-code:claude-opus-5-5",
        provider,
        source: "claude-code",
      },
    });
    expect(resolveClaudeCodeBackend).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-opus-5-5", cwd: "/tmp/ws" })
    );
  });

  it("applies the provider and rebuilt agent through callbacks", () => {
    const provider = new FixtureProvider("claude-sonnet-4-6");
    const tool: ToolDefinition = {
      name: "read_context",
      description: "Read context.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        return "context";
      },
    };
    const setModel = vi.fn();
    const setActiveProviderId = vi.fn();
    const setAgent = vi.fn();
    const setLiveProvider = vi.fn();
    const registerProvider = vi.fn();
    const registerAgent = vi.fn();

    const applied = applyTuiProviderRebind({
      rebind: {
        vendor: "anthropic",
        model: "claude-sonnet-4-6",
        providerId: "claude-sonnet-4-6",
        provider,
        source: "connect",
      },
      tools: [tool],
      getProjectInstructionText: () => "Project instructions",
      setModel,
      setActiveProviderId,
      setAgent,
      setLiveProvider,
      registerProvider,
      registerAgent,
    });

    expect(applied).toMatchObject({
      model: "claude-sonnet-4-6",
      providerId: "claude-sonnet-4-6",
      liveRebound: true,
    });
    expect(registerProvider).toHaveBeenCalledWith(provider);
    expect(setModel).toHaveBeenCalledWith("claude-sonnet-4-6");
    expect(setActiveProviderId).toHaveBeenCalledWith("claude-sonnet-4-6");
    expect(setLiveProvider).toHaveBeenCalledWith(provider);
    expect(setAgent).toHaveBeenCalledWith(applied.agent);
    expect(registerAgent).toHaveBeenCalledWith(applied.agent);
    expect(applied.agent.spec.model).toBe("claude-sonnet-4-6");
    expect(applied.agent.spec.tools).toContain("read_context");
  });

  it("replaces provider-sensitive built-ins during a live model switch", () => {
    const provider = new FixtureProvider("alternate-model");
    const oldTool: ToolDefinition = {
      name: "shell",
      description: "old",
      inputSchema: { type: "object", properties: {} },
      async execute() { return "old"; },
    };
    const newTool: ToolDefinition = {
      name: "shell",
      description: "new",
      inputSchema: { type: "object", properties: {} },
      async execute() { return "new"; },
    };
    let reboundTools: readonly ToolDefinition[] = [];

    const applied = applyTuiProviderRebind({
      rebind: {
        vendor: "alternate",
        model: provider.id,
        providerId: provider.id,
        provider,
        source: "custom",
      },
      tools: [oldTool],
      rebuildToolsForProvider: () => [newTool],
      getProjectInstructionText: () => undefined,
      setModel: () => undefined,
      setActiveProviderId: () => undefined,
      setAgent: () => undefined,
      setLiveProvider: () => undefined,
      setTools: (tools) => { reboundTools = tools; },
    });

    expect(reboundTools).toEqual([newTool]);
    expect(applied.agent.spec.tools).toEqual(["shell"]);
  });

  it("does not mutate the visible binding when agent registration fails", () => {
    const provider = new FixtureProvider("alternate-model");
    const setTools = vi.fn();
    const setModel = vi.fn();
    const setActiveProviderId = vi.fn();
    const setAgent = vi.fn();
    const setLiveProvider = vi.fn();

    expect(() => applyTuiProviderRebind({
      rebind: {
        vendor: "alternate",
        model: "alternate-model",
        providerId: provider.id,
        provider,
        source: "custom",
      },
      tools: [],
      getProjectInstructionText: () => undefined,
      setTools,
      setModel,
      setActiveProviderId,
      setAgent,
      setLiveProvider,
      registerProvider: vi.fn(),
      registerAgent: () => { throw new Error("agent registry refused rebind"); },
    })).toThrow("agent registry refused rebind");

    expect(setTools).not.toHaveBeenCalled();
    expect(setModel).not.toHaveBeenCalled();
    expect(setActiveProviderId).not.toHaveBeenCalled();
    expect(setLiveProvider).not.toHaveBeenCalled();
    expect(setAgent).not.toHaveBeenCalled();
  });

  it("removes view_image when a live rebind downgrades to a transport without image tool results", () => {
    const provider = new FixtureProvider("chat-completions");
    const viewImage: ToolDefinition = {
      name: "view_image",
      description: "View image pixels.",
      inputSchema: { type: "object", properties: {} },
      async execute() { return { attached: true }; }
    };
    let reboundTools: readonly ToolDefinition[] = [];

    const applied = applyTuiProviderRebind({
      rebind: {
        vendor: "custom",
        model: "chat-model",
        providerId: provider.id,
        provider,
        source: "custom"
      },
      tools: [viewImage],
      viewImageTool: viewImage,
      getProjectInstructionText: () => undefined,
      setModel: () => undefined,
      setActiveProviderId: () => undefined,
      setAgent: () => undefined,
      setLiveProvider: () => undefined,
      setTools: (tools) => { reboundTools = tools; }
    });

    expect(applied.agent.spec.tools).not.toContain("view_image");
    expect(reboundTools.some((tool) => tool.name === "view_image")).toBe(false);
  });

  it("adds view_image when a live rebind upgrades to a fully media-capable transport", () => {
    const provider: ModelProvider = {
      id: "responses",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      generate: async () => ({ content: "ok" })
    };
    const viewImage: ToolDefinition = {
      name: "view_image",
      description: "View image pixels.",
      inputSchema: { type: "object", properties: {} },
      async execute() { return { attached: true }; }
    };
    let reboundTools: readonly ToolDefinition[] = [];

    const applied = applyTuiProviderRebind({
      rebind: {
        vendor: "openai",
        model: "responses-model",
        providerId: provider.id,
        provider,
        source: "connect"
      },
      tools: [],
      viewImageTool: viewImage,
      getProjectInstructionText: () => undefined,
      setModel: () => undefined,
      setActiveProviderId: () => undefined,
      setAgent: () => undefined,
      setLiveProvider: () => undefined,
      setTools: (tools) => { reboundTools = tools; }
    });

    expect(applied.agent.spec.tools).toContain("view_image");
    expect(reboundTools.find((tool) => tool.name === "view_image")).toBe(viewImage);
  });

  it("does not synthesize view_image for a capable rebind when policy admitted no candidate", () => {
    const provider: ModelProvider = {
      id: "isolated-responses",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      generate: async () => ({ content: "ok" })
    };
    let reboundTools: readonly ToolDefinition[] = [];

    const applied = applyTuiProviderRebind({
      rebind: {
        vendor: "openai",
        model: "isolated-model",
        providerId: provider.id,
        provider,
        source: "connect"
      },
      tools: [],
      // Deliberately omit viewImageTool: benchmark isolation did not admit its executor.
      getProjectInstructionText: () => undefined,
      setModel: () => undefined,
      setActiveProviderId: () => undefined,
      setAgent: () => undefined,
      setLiveProvider: () => undefined,
      setTools: (tools) => { reboundTools = tools; }
    });

    expect(applied.agent.spec.tools).not.toContain("view_image");
    expect(reboundTools).toEqual([]);
  });
});
