import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  InMemoryLearningStore,
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  LocalSandbox,
  OMEGA_AGENT_CONTRACT_POLICIES,
  OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
  OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY,
  OMEGA_TOOL_EXECUTION_ORDER_SERIAL,
  OmegaFinalResponseRequiredError,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeCuriosity,
  RuntimeToolSkill,
  RuntimeToolForge,
  ToolRegistry,
  createContextRotDetector,
  createEmbodiedToolLoop,
  createOmega,
  defineTool,
  importOpenApiTools,
  isOmegaRunInProgressError,
  mediaPart,
  omegaDurableTaskStepIdempotencyKey,
  runAgent,
  type AgentSpec,
  type IterativeCodegenPort,
  type MemoryWriteConflictPolicy,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelRoutePolicyRecord,
  type ModelRoutePolicyStore,
  type OmegaSpeechProvider,
  type Sandbox,
  type TraceEvent,
  type TraceSink
} from "./index.js";
import type { DualProcessRuntimeOptions } from "./runtime.js";
import type { DualProcessSignal } from "./dual-process.js";
import { RuntimeToolJournalSequencer } from "./runtime-tool-journal.js";
import { runtimeToolJournalIdempotencyKey } from "./runtime-tool-journal-tenancy.js";
import {
  createEmbodimentProfile,
  type EmbodimentAgentProfile,
  type TurnOutcome
} from "./embodiment-profile.js";

const mockSpeechProvider: OmegaSpeechProvider = {
  id: "mock-speech",
  supports: ["audio", "text"],
  async transcribe() {
    return { text: "transcribed voice command" };
  },
  async synthesize() {
    return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
  }
};

class AudioCapturingProvider implements ModelProvider {
  readonly id = "audio-capture-model";
  readonly supports = ["text"] as const;
  capturedUserContent: string | undefined;
  capturedSignal: AbortSignal | undefined;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.capturedSignal = request.signal;
    const userMessage = request.messages.find((message) => message.role === "user");
    this.capturedUserContent =
      typeof userMessage?.content === "string" ? userMessage.content : JSON.stringify(userMessage?.content);
    return { content: "ok" };
  }
}

class HandoffingProvider implements ModelProvider {
  readonly id = "handoff-model";
  readonly supports = ["text"] as const;

  async generate(): Promise<ModelResponse> {
    return {
      content: "This needs the billing specialist.",
      handoff: { toAgentId: "billing_agent", reason: "Customer asked a billing question." }
    };
  }
}

class MessagesCapturingProvider implements ModelProvider {
  readonly id = "messages-capture-model";
  readonly supports = ["text"] as const;
  capturedRoles: string[] = [];
  capturedContents: string[] = [];
  capturedTemperature: number | undefined;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.capturedRoles = request.messages.map((message) => message.role);
    this.capturedContents = request.messages.map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content)
    );
    this.capturedTemperature = request.temperature;
    return { content: "ok" };
  }
}

// Emits a call to the reserved handoff tool (the way a real model would request a handoff).
class HandoffToolCallingProvider implements ModelProvider {
  readonly id = "handoff-tool-model";
  readonly supports = ["text"] as const;
  capturedToolNames: string[] = [];
  private calls = 0;

  constructor(
    private readonly target: string,
    private readonly reason = "Specialist needed."
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.capturedToolNames = request.tools.map((schema) => schema.name);
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "Handing off.",
        toolCalls: [{ id: "call_handoff", name: "omega_handoff", arguments: { agent: this.target, reason: this.reason } }]
      };
    }
    return { content: "done" };
  }
}

class ToolCallingProvider implements ModelProvider {
  readonly id = "tool-model";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Checking now.",
        toolCalls: [
          {
            id: "tool_1",
            name: "lookup",
            arguments: { query: "omega" }
          }
        ]
      };
    }

    const memory = request.messages.find((message) => message.role === "system")?.content;
    return {
      content: `Done with ${request.messages.at(-1)?.content}; memory=${String(memory).includes("Relevant memory")}`,
      learningSignals: [
        {
          kind: "fact",
          content: "Omega agents should reuse verified memory before tool calls.",
          confidence: 0.9,
          tags: ["omega", "memory"]
        }
      ]
    };
  }
}

class SingleToolProvider implements ModelProvider {
  readonly id = "single-tool";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Writing marker.",
        toolCalls: [{ id: "write_marker", name: "write_marker", arguments: {} }]
      };
    }

    return { content: "Done." };
  }
}

/** Emits a fixed batch of tool calls on turn 1 (to exercise fan-out), then finishes on turn 2. */
class FixedToolBatchProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  private turn = 0;
  constructor(
    readonly id: string,
    private readonly calls: ReadonlyArray<{ id: string; name: string; arguments?: Record<string, unknown> }>
  ) {}

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return { content: "Working.", toolCalls: this.calls.map((c) => ({ ...c, arguments: c.arguments ?? {} })) };
    }
    return { content: "Done." };
  }
}

class UsageReportingProvider implements ModelProvider {
  readonly id = "usage-model";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Looking up.",
        toolCalls: [{ id: "tool_1", name: "lookup", arguments: { query: "omega" } }],
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
      };
    }
    return { content: "Done.", usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } };
  }
}

// Greets in English UNTIL it has learned (and recalled) the French-greeting convention — so its
// run-2 behavior changes ONLY because run-1's correction was promoted to memory and recalled. The
// marker GREET_IN_FRENCH lives in the learned content, never in the run-1 request, so the branch is
// a faithful "did the lesson reach a later run?" probe (a broken promote/recall path fails it red).
class LearnsAcrossRunsProvider implements ModelProvider {
  readonly id = "learns-across-runs";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const recalledConvention = request.messages.some(
      (message) => typeof message.content === "string" && message.content.includes("GREET_IN_FRENCH")
    );
    if (recalledConvention) {
      return { content: "Bonjour" };
    }
    return {
      content: "Hello",
      learningSignals: [
        {
          kind: "fact",
          content: "Convention GREET_IN_FRENCH: when asked to greet, always greet in French with 'Bonjour'.",
          confidence: 0.9,
          tags: ["convention", "greeting"]
        }
      ]
    };
  }
}

class DisposableLocalSandbox extends LocalSandbox {
  disposed = false;

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

const agent: AgentSpec = {
  id: "agent_test",
  name: "Test Agent",
  instructions: "Use tools and memory.",
  model: "tool-model",
  tools: ["lookup"],
  memory: {
    enabled: true,
    scopes: ["agent", "session"],
    topK: 3,
    writeUserMessages: true,
    writeAssistantMessages: true
  },
  learning: {
    mode: "automatic",
    minConfidence: 0.7,
    scopes: ["agent"]
  },
  sandbox: {
    mode: "none"
  }
};

describe("OmegaRuntime", () => {
  it("routes to the provider named by the latest promoted route policy (self-improving routing)", async () => {
    class NamedProvider implements ModelProvider {
      readonly supports = ["text"] as const;
      constructor(readonly id: string) {}
      async generate(): Promise<ModelResponse> {
        return { content: `from:${this.id}` };
      }
    }
    class FailingProvider implements ModelProvider {
      readonly supports = ["text"] as const;
      constructor(readonly id: string) {}
      async generate(): Promise<ModelResponse> {
        throw new Error(`${this.id} is down`);
      }
    }
    const routedAgent: AgentSpec = { id: "route-agent", name: "Route Agent", instructions: "respond", model: "router-x", sandbox: { mode: "none" } };
    const makeProviders = (): ProviderRegistry =>
      new ProviderRegistry()
        .register(new NamedProvider("router-x"))
        .register(new FailingProvider("primary"))
        .register(new NamedProvider("backup"));

    // No policy store: static selection uses agent.model ("router-x").
    const baseline = await new OmegaRuntime({ providers: makeProviders() }).run(routedAgent, { input: "hi", sessionId: "route-baseline" });
    expect(typeof baseline.content === "string" ? baseline.content : "").toBe("from:router-x");

    // Promoted policy in the shape route-optimize emits (optimization.ts "promote-stable-provider"): the recovered
    // provider at priority 10 DEMOTES the failing one to 0. HIGHER priority wins, so the run is answered by backup —
    // a single-entry policy could not tell ascending from descending order (F-013).
    const promoted = {
      status: "promoted",
      routerId: "router-x",
      policyId: "p1",
      version: 1,
      routePriorities: [
        { providerId: "backup", priority: 10 },
        { providerId: "primary", priority: 0 }
      ]
    } as unknown as ModelRoutePolicyRecord;
    const routePolicyStore = { latest: async () => promoted } as unknown as ModelRoutePolicyStore;
    const routedTrace = new InMemoryTraceSink();
    const routed = await new OmegaRuntime({ providers: makeProviders(), routePolicyStore, trace: routedTrace }).run(routedAgent, { input: "hi", sessionId: "route-applied" });
    expect(typeof routed.content === "string" ? routed.content : "").toBe("from:backup");
    expect(routedTrace.events.find((e) => e.kind === "model.route.policy_applied")?.data.providerId).toBe("backup");

    // A non-promoted (candidate) policy is ignored — conservative fallback to static.
    const candidate = { ...promoted, status: "candidate" } as unknown as ModelRoutePolicyRecord;
    const candidateStore = { latest: async () => candidate } as unknown as ModelRoutePolicyStore;
    const unrouted = await new OmegaRuntime({ providers: makeProviders(), routePolicyStore: candidateStore }).run(routedAgent, { input: "hi", sessionId: "route-candidate" });
    expect(typeof unrouted.content === "string" ? unrouted.content : "").toBe("from:router-x");
  });

  it("runs tool loops, recalls memory, and captures continual learning", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({
      scope: "agent",
      agentId: "agent_test",
      content: "Omega has a native continual learning system.",
      tags: ["omega", "learning"],
      importance: 0.9
    });
    const learning = new InMemoryLearningStore();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new ToolCallingProvider()),
      tools: new ToolRegistry().register(
        defineTool({
          name: "lookup",
          description: "Looks up a test value.",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"]
          },
          async execute(input, context) {
            await context.remember({
              scope: "session",
              agentId: context.agent.id,
              sessionId: context.sessionId,
              content: `Looked up ${String(input.query)}`,
              tags: ["lookup"],
              importance: 0.5
            });
            return { value: 42 };
          }
        })
      ),
      memory,
      learning,
      trace
    });

    const output = await runtime.run(agent, {
      input: "What should omega reuse?",
      sessionId: "session_test",
      userId: "user_test"
    });

    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(output.learningItems.some((item) => item.status === "promoted")).toBe(true);
    expect(output.memoriesWritten.length).toBeGreaterThanOrEqual(3);
    expect(output.metadata?.contextPack).toMatchObject({
      totalEstimatedTokens: expect.any(Number),
      entries: [expect.objectContaining({ scope: "agent" })]
    });
    expect(trace.events.map((event) => event.kind)).toContain("memory.recalled");
    expect(trace.events.map((event) => event.kind)).toContain("agent.contract.evaluated");
    expect(trace.events.find((event) => event.kind === "agent.contract.evaluated")?.data.contract).toMatchObject({
      status: "degraded",
      tools: [expect.objectContaining({ id: "lookup", status: "resolved" })]
    });
    expect(trace.events.find((event) => event.kind === "memory.recalled")?.data.contextPack).toMatchObject({
      entries: [expect.objectContaining({ scope: "agent" })]
    });
  });

  it("keeps full tool evidence while returning a compact projection to the model", async () => {
    class ProjectionProvider implements ModelProvider {
      readonly id = "projection-model";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1
          ? {
              content: "Inspecting.",
              toolCalls: [{ id: "status-1", name: "large_status", arguments: {} }]
            }
          : { content: "Done." };
      }
    }

    const provider = new ProjectionProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "large_status",
        description: "Returns detailed status evidence.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        projectResultForModel: (output) => ({
          summary: (output as { summary: string }).summary
        }),
        execute: () => ({ summary: "ready", audit: "x".repeat(10_000) })
      }))
    });
    const output = await runtime.run({
      id: "projection-agent",
      name: "Projection agent",
      instructions: "Inspect and answer.",
      model: provider.id,
      tools: ["large_status"],
      sandbox: { mode: "none" }
    }, {
      input: "Report status.",
      sessionId: "projection-session"
    });

    expect(output.toolResults[0]?.content).toEqual({
      summary: "ready",
      audit: "x".repeat(10_000)
    });
    expect(provider.requests[1]?.messages.find((message) => message.role === "tool")).toMatchObject({
      role: "tool",
      content: JSON.stringify({ summary: "ready" })
    });
  });

  it("withholds and suppresses repeated status reads until a mutating tool runs", async () => {
    class RepeatingStatusProvider implements ModelProvider {
      readonly id = "repeating-status-model";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        if (this.requests.length <= 2) {
          return {
            content: "Inspecting.",
            toolCalls: [{ id: `status-${this.requests.length}`, name: "status_snapshot", arguments: {} }]
          };
        }
        if (this.requests.length === 3) {
          return {
            content: "Changing state.",
            toolCalls: [{ id: "mutate-1", name: "mutate_state", arguments: {} }]
          };
        }
        if (this.requests.length === 4) {
          return {
            content: "Inspecting the changed state.",
            toolCalls: [{ id: "status-3", name: "status_snapshot", arguments: {} }]
          };
        }
        return { content: "Done." };
      }
    }

    const provider = new RepeatingStatusProvider();
    let executions = 0;
    let mutations = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry()
        .register(defineTool({
          name: "status_snapshot",
          description: "Returns a passive snapshot.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          annotations: {
            readOnly: true,
            idempotent: true,
            repeatPolicy: "reuse-until-mutation"
          },
          execute: () => {
            executions += 1;
            return { state: mutations === 0 ? "ready" : "changed" };
          }
        }))
        .register(defineTool({
          name: "mutate_state",
          description: "Changes the inspected state.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          annotations: {
            readOnly: false,
            idempotent: false
          },
          execute: () => {
            mutations += 1;
            return { changed: true };
          }
        }))
    });
    const output = await runtime.run({
      id: "repeat-guard-agent",
      name: "Repeat guard agent",
      instructions: "Inspect and answer.",
      model: provider.id,
      tools: ["status_snapshot", "mutate_state"],
      sandbox: { mode: "none" }
    }, {
      input: "Report status.",
      sessionId: "repeat-guard-session"
    });

    expect(executions).toBe(2);
    expect(mutations).toBe(1);
    expect(output.toolResults).toHaveLength(4);
    expect(output.toolResults[1]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true },
      content: {
        protocol: "omega-runtime-tool-repeat-guard/v0",
        unchangedSincePriorCall: true,
      }
    });
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).toContain("status_snapshot");
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).toContain("status_snapshot");
    expect(provider.requests[2]?.tools.map((tool) => tool.name)).toContain("status_snapshot");
    expect(provider.requests[3]?.tools.map((tool) => tool.name)).toContain("status_snapshot");
    expect(provider.requests[2]?.messages.some((message) =>
      message.role === "tool" &&
      typeof message.content === "string" &&
      message.content.includes("Use the prior receipt")
    )).toBe(true);
  });

  it("suppresses only an exact parameterized snapshot repeat and allows different arguments", async () => {
    class ParameterizedStatusProvider implements ModelProvider {
      readonly id = "parameterized-status-model";
      readonly supports = ["text"] as const;
      private calls = 0;

      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        if (this.calls === 1) {
          return {
            content: "Checking database.",
            toolCalls: [{ id: "db-1", name: "component_status", arguments: { component: "db" } }]
          };
        }
        if (this.calls === 2) {
          return {
            content: "Checking web.",
            toolCalls: [{ id: "web-1", name: "component_status", arguments: { component: "web" } }]
          };
        }
        if (this.calls === 3) {
          return {
            content: "Checking database again.",
            toolCalls: [{ id: "db-2", name: "component_status", arguments: { component: "db" } }]
          };
        }
        return { content: "Database and web are ready." };
      }
    }

    const executions: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new ParameterizedStatusProvider()),
      tools: new ToolRegistry().register(defineTool({
        name: "component_status",
        description: "Return one component's passive status.",
        inputSchema: {
          type: "object",
          properties: { component: { type: "string" } },
          required: ["component"],
          additionalProperties: false
        },
        annotations: {
          readOnly: true,
          idempotent: true,
          repeatPolicy: "reuse-until-mutation"
        },
        execute: (args) => {
          executions.push(String(args.component));
          return { component: args.component, status: "ready" };
        }
      })),
      unboundedTurns: true
    });

    const output = await runtime.run({
      id: "parameterized-status-agent",
      name: "Parameterized status agent",
      instructions: "Inspect requested components, then answer.",
      model: "parameterized-status-model",
      tools: ["component_status"],
      sandbox: { mode: "none" }
    }, {
      input: "Check database and web.",
      sessionId: "parameterized-status-session"
    });

    expect(executions).toEqual(["db", "web"]);
    expect(output.toolResults[2]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true }
    });
    expect(output.content).toBe("Database and web are ready.");
  });

  it("serializes reuse-guarded calls so duplicate arguments in one batch execute once", async () => {
    class BatchedDuplicateProvider implements ModelProvider {
      readonly id = "batched-duplicate-model";
      readonly supports = ["text"] as const;
      private calls = 0;

      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        return this.calls === 1
          ? {
              content: "Checking twice.",
              toolCalls: [
                { id: "status-a", name: "component_status", arguments: { component: "db" } },
                { id: "status-b", name: "component_status", arguments: { component: "db" } }
              ]
            }
          : { content: "Database is ready." };
      }
    }

    let executions = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new BatchedDuplicateProvider()),
      tools: new ToolRegistry().register(defineTool({
        name: "component_status",
        description: "Return one component's passive status.",
        inputSchema: {
          type: "object",
          properties: { component: { type: "string" } },
          required: ["component"],
          additionalProperties: false
        },
        annotations: {
          readOnly: true,
          idempotent: true,
          repeatPolicy: "reuse-until-mutation"
        },
        execute: () => {
          executions += 1;
          return { status: "ready" };
        }
      })),
      toolConcurrency: 4
    });

    const output = await runtime.run({
      id: "batched-duplicate-agent",
      name: "Batched duplicate agent",
      instructions: "Inspect and answer.",
      model: "batched-duplicate-model",
      tools: ["component_status"],
      sandbox: { mode: "none" }
    }, {
      input: "Check database.",
      sessionId: "batched-duplicate-session"
    });

    expect(executions).toBe(1);
    expect(output.toolResults[1]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true }
    });
  });

  it("applies initial tool choice and reasoning effort only to the first provider request", async () => {
    class InitialRequiredToolProvider implements ModelProvider {
      readonly id = "initial-required-tool-model";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1
          ? {
              content: "Computing.",
              toolCalls: [{ id: "compute-1", name: "compute_once", arguments: {} }]
            }
          : { content: "FINAL ANSWER: 42" };
      }
    }

    const provider = new InitialRequiredToolProvider();
    let executions = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "compute_once",
        description: "Compute one deterministic result.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => {
          executions += 1;
          return { value: 42 };
        }
      }))
    });

    const output = await runtime.run({
      id: "initial-required-tool-agent",
      name: "Initial required tool agent",
      instructions: "Compute once, then answer.",
      model: provider.id,
      tools: ["compute_once"],
      sandbox: { mode: "none" }
    }, {
      input: "Compute the result.",
      sessionId: "initial-required-tool-session"
    }, {
      initialToolChoice: "required",
      initialReasoningEffort: ""
    });

    expect(executions).toBe(1);
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests.map((request) => request.toolChoice)).toEqual(["required", undefined]);
    expect(provider.requests.map((request) => request.reasoningEffort)).toEqual(["", undefined]);
    expect(output.content).toBe("FINAL ANSWER: 42");
  });

  it("uses one schema-preserving no-tool request to finalize after bounded tool exhaustion", async () => {
    class BoundedFinalizationProvider implements ModelProvider {
      readonly id = "bounded-finalization-model";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1
          ? {
              content: "Checking.",
              toolCalls: [{ id: "lookup-1", name: "lookup_once", arguments: {} }]
            }
          : { content: "The verified result is ready." };
      }
    }

    const provider = new BoundedFinalizationProvider();
    let executions = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "lookup_once",
        description: "Look up the result.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => {
          executions += 1;
          return { result: "ready" };
        }
      })),
      maxTurns: 1
    });

    const output = await runtime.run({
      id: "bounded-finalization-agent",
      name: "Bounded finalization agent",
      instructions: "Use the tool and answer.",
      model: provider.id,
      tools: ["lookup_once"],
      sandbox: { mode: "none" }
    }, {
      input: "What is the result?",
      sessionId: "bounded-finalization-session"
    });

    expect(executions).toBe(1);
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.toolChoice).toBe("none");
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).toEqual(["lookup_once"]);
    expect(provider.requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: "system",
      content: expect.stringContaining("FINAL RESPONSE REQUIRED")
    }));
    expect(output.content).toBe("The verified result is ready.");
  });

  it("finalizes an unbounded status-only run once every passive snapshot is consumed", async () => {
    class PassiveFinalizationProvider implements ModelProvider {
      readonly id = "passive-finalization-model";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1
          ? {
              content: "Inspecting.",
              toolCalls: [{ id: "status-1", name: "status_once", arguments: {} }]
            }
          : { content: "All inspected systems are ready." };
      }
    }

    const provider = new PassiveFinalizationProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "status_once",
        description: "Return the current passive status snapshot.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: {
          readOnly: true,
          idempotent: true,
          repeatPolicy: "reuse-until-mutation"
        },
        execute: () => ({ status: "ready" })
      })),
      unboundedTurns: true
    });

    const output = await runtime.run({
      id: "passive-finalization-agent",
      name: "Passive finalization agent",
      instructions: "Inspect every status once, then answer.",
      model: provider.id,
      tools: ["status_once"],
      sandbox: { mode: "none" }
    }, {
      input: "Report readiness.",
      sessionId: "passive-finalization-session"
    });

    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.toolChoice).toBe("none");
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).toEqual(["status_once"]);
    expect(output.content).toBe("All inspected systems are ready.");
  });

  it("keeps a reserved handoff callable after consuming the only passive snapshot", async () => {
    class StatusThenHandoffAwareProvider implements ModelProvider {
      readonly id = "status-handoff-aware-model";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1
          ? {
              content: "Inspecting.",
              toolCalls: [{ id: "status-1", name: "status_once", arguments: {} }]
            }
          : { content: "No handoff is needed." };
      }
    }

    const provider = new StatusThenHandoffAwareProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "status_once",
        description: "Return the current passive status snapshot.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: {
          readOnly: true,
          idempotent: true,
          repeatPolicy: "reuse-until-mutation"
        },
        execute: () => ({ status: "ready" })
      })),
      unboundedTurns: true
    });

    const output = await runtime.run({
      id: "status-handoff-aware-agent",
      name: "Status handoff aware agent",
      instructions: "Inspect, hand off only if needed, then answer.",
      model: provider.id,
      tools: ["status_once"],
      handoffs: ["specialist"],
      sandbox: { mode: "none" }
    }, {
      input: "Report readiness.",
      sessionId: "status-handoff-aware-session"
    });

    expect(provider.requests[1]?.toolChoice).toBeUndefined();
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).toContain("omega_handoff");
    expect(output.content).toBe("No handoff is needed.");
  });

  it("nudges one empty ordinary response into a required final answer", async () => {
    class EmptyThenFinalProvider implements ModelProvider {
      readonly id = "empty-then-final-model";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1 ? { content: "   " } : { content: "Final answer." };
      }
    }

    const provider = new EmptyThenFinalProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      maxTurns: 1
    });

    const output = await runtime.run({
      id: "empty-then-final-agent",
      name: "Empty then final agent",
      instructions: "Answer.",
      model: provider.id,
      tools: [],
      sandbox: { mode: "none" }
    }, {
      input: "Answer now.",
      sessionId: "empty-then-final-session"
    });

    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.toolChoice).toBe("none");
    expect(provider.requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: "system",
      content: expect.stringContaining("FINAL RESPONSE REQUIRED")
    }));
    expect(output.content).toBe("Final answer.");
  });

  it("denies one finalization tool call and recovers on one bounded no-tool retry", async () => {
    class RecoveringFinalizationProvider implements ModelProvider {
      readonly id = "recovering-finalization-model";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        if (this.requests.length === 1) {
          return {
            content: "Checking.",
            toolCalls: [{ id: "lookup-1", name: "lookup_once", arguments: {} }],
          };
        }
        if (this.requests.length === 2) {
          return {
            content: "One more lookup.",
            toolCalls: [{ id: "lookup-finalization", name: "lookup_once", arguments: {} }],
          };
        }
        return { content: "Final answer after the denied finalization call." };
      }
    }

    const provider = new RecoveringFinalizationProvider();
    let executions = 0;
    const planned: string[][] = [];
    const settled: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "lookup_once",
        description: "Look up the result.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => {
          executions += 1;
          return { result: "ready" };
        },
      })),
      maxTurns: 1,
    });

    const output = await runtime.run({
      id: "recovering-finalization-agent",
      name: "Recovering finalization agent",
      instructions: "Use the tool and answer.",
      model: provider.id,
      tools: ["lookup_once"],
      sandbox: { mode: "none" },
    }, {
      input: "What is the result?",
      sessionId: "recovering-finalization-session",
    }, {
      onToolPlan: (calls) => { planned.push(calls.map((call) => call.id)); },
      onToolResult: (result) => { settled.push(result.id); },
    });

    expect(executions).toBe(1);
    expect(provider.requests.map((request) => request.toolChoice)).toEqual([undefined, "none", "none"]);
    expect(provider.requests[2]?.messages).toContainEqual(expect.objectContaining({
      role: "tool",
      toolCallId: "lookup-finalization",
      content: expect.stringContaining("final-response turns do not execute tools"),
    }));
    expect(planned).toEqual([["lookup-1"], ["lookup-finalization"]]);
    expect(settled).toEqual(["lookup-1", "lookup-finalization"]);
    expect(output.toolResults.at(-1)).toMatchObject({
      id: "lookup-finalization",
      ok: false,
      metadata: { runtimeFinalizationToolCallDenied: true },
    });
    expect(output.content).toBe("Final answer after the denied finalization call.");
  });

  it("fails without executing repeated provider tool calls emitted during finalization", async () => {
    class ViolatingFinalizationProvider implements ModelProvider {
      readonly id = "violating-finalization-model";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return {
          content: "Calling.",
          toolCalls: [{
            id: `lookup-${this.requests.length}`,
            name: "lookup_once",
            arguments: {}
          }]
        };
      }
    }

    const provider = new ViolatingFinalizationProvider();
    const trace = new InMemoryTraceSink();
    let executions = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "lookup_once",
        description: "Look up the result.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => {
          executions += 1;
          return { result: "ready" };
        }
      })),
      trace,
      maxTurns: 1
    });

    await expect(runtime.run({
      id: "violating-finalization-agent",
      name: "Violating finalization agent",
      instructions: "Use the tool and answer.",
      model: provider.id,
      tools: ["lookup_once"],
      sandbox: { mode: "none" }
    }, {
      input: "What is the result?",
      sessionId: "violating-finalization-session"
    })).rejects.toBeInstanceOf(OmegaFinalResponseRequiredError);

    expect(executions).toBe(1);
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests.slice(1).map((request) => request.toolChoice)).toEqual(["none", "none"]);
    expect(trace.events.map((event) => event.kind)).toContain("run.failed");
    expect(trace.events.map((event) => event.kind)).toContain("model.finalization_tool_call.denied");
    expect(trace.events.map((event) => event.kind)).not.toContain("run.finished");
  });

  it("fails closed when the required finalization response is empty", async () => {
    class EmptyFinalizationProvider implements ModelProvider {
      readonly id = "empty-finalization-model";
      readonly supports = ["text"] as const;
      private calls = 0;

      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        return this.calls === 1
          ? {
              content: "Checking.",
              toolCalls: [{ id: "lookup-1", name: "lookup_once", arguments: {} }]
            }
          : { content: "   " };
      }
    }

    const provider = new EmptyFinalizationProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "lookup_once",
        description: "Look up the result.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => ({ result: "ready" })
      })),
      maxTurns: 1
    });

    await expect(runtime.run({
      id: "empty-finalization-agent",
      name: "Empty finalization agent",
      instructions: "Use the tool and answer.",
      model: provider.id,
      tools: ["lookup_once"],
      sandbox: { mode: "none" }
    }, {
      input: "What is the result?",
      sessionId: "empty-finalization-session"
    })).rejects.toMatchObject({
      code: "OMEGA_FINAL_RESPONSE_REQUIRED",
      reason: "empty_response"
    });
  });

  /**
   * WB-EE5-001. The empty-content retry above is the run's LAST chance to write an answer, and on a
   * reasoning model it was competing with native thinking for one `maxOutputTokens` allowance — the
   * measured failure was 980 of 1,024 output tokens spent thinking, zero visible content, twice, on a
   * provider whose reasoning effort defaults to "high". Repeating the turn under the same budget with
   * thinking still on reproduces the silence and then throws.
   *
   * So the retry asks for no thinking. `reasoningEffort: ""` is the runtime's vendor-neutral spelling
   * for that; the provider decides what it means on the wire (see `vertex-thinking-disable.test.ts`,
   * where an empty effort becomes `thinking_budget: 0` rather than a merely omitted field).
   *
   * The assertion is on the RECOVERY, not only the flag: the retry now produces the answer.
   */
  it("asks for no thinking on the retry after an empty turn, so the last chance can write", async () => {
    const requests: ModelRequest[] = [];
    class EmptyThenAnswerProvider implements ModelProvider {
      readonly id = "empty-then-answer-model";
      readonly supports = ["text"] as const;

      async generate(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request);
        // Turn 1 burns its whole output allowance thinking and returns nothing visible.
        return requests.length === 1 ? { content: "" } : { content: "Verify all systems are green." };
      }
    }

    const provider = new EmptyThenAnswerProvider();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const output = await runtime.run({
      id: "empty-then-answer-agent",
      name: "Empty then answer agent",
      instructions: "Answer.",
      model: provider.id,
      sandbox: { mode: "none" }
    }, {
      input: "name one launch check, in five words.",
      sessionId: "empty-then-answer-session"
    });

    expect(requests).toHaveLength(2);
    // The first turn is ordinary: the runtime does not pre-emptively disable anyone's thinking.
    expect(requests[0]!.reasoningEffort).toBeUndefined();
    // The retry is the forced final-response turn: no tools, and no thinking to compete with the answer.
    expect(requests[1]!.toolChoice).toBe("none");
    expect(requests[1]!.reasoningEffort).toBe("");
    // And it recovers, instead of throwing OMEGA_FINAL_RESPONSE_REQUIRED.
    expect(output.content).toBe("Verify all systems are green.");
  });

  it("applies a lesson learned in one run to a LATER run in a fresh session (continual learning over time)", async () => {
    // The user-named "agent learns directly over time" feature, proven END-TO-END through the runtime
    // (not just the engine in isolation): run 1 emits a correction → it is promoted to a durable
    // agent-scoped memory → run 2 (a DIFFERENT session, so no chat history bleeds) recalls that memory
    // into its context and changes behavior. The lesson travels run-1 → run-2 only via learned memory.
    const memory = new InMemoryMemoryStore();
    const learning = new InMemoryLearningStore();
    const trace = new InMemoryTraceSink();
    const learner: AgentSpec = {
      id: "greeter_learner",
      name: "Greeter",
      instructions: "Greet the customer.",
      model: "learns-across-runs",
      memory: { enabled: true, scopes: ["agent", "session"], topK: 5 },
      learning: { mode: "automatic" }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new LearnsAcrossRunsProvider()),
      tools: new ToolRegistry(),
      memory,
      learning,
      trace
    });

    // Run 1 (session A): convention unknown → greets in English AND emits the correction to learn it.
    const run1 = await runtime.run(learner, { input: "Greet the customer.", sessionId: "session_A", userId: "u" });
    expect(run1.content).toBe("Hello");
    expect(run1.learningItems.some((item) => item.status === "promoted")).toBe(true);

    // The lesson is now a durable, agent-scoped learned memory.
    const learned = await memory.search({ text: "greet customer", scopes: ["agent"], agentId: "greeter_learner", limit: 5 });
    expect(learned.map((result) => result.record.content).join(" ")).toContain("GREET_IN_FRENCH");

    // Run 2 (a DIFFERENT session — no run-1 session history carries over): the ONLY thing the model
    // can know is what was learned in run 1 and recalled into context. It now greets in French.
    const run2 = await runtime.run(learner, { input: "Greet the customer.", sessionId: "session_B", userId: "u" });
    expect(run2.content).toBe("Bonjour");
    expect(run2.memoriesRecalled?.some((record) => record.content.includes("GREET_IN_FRENCH"))).toBe(true);
  });

  it("recalls an ORG-scoped memory only when the run carries the matching orgId (end-to-end tenant isolation)", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({
      scope: "org",
      orgId: "org_acme",
      kind: "semantic",
      content: "ACME org convention: deploy only on Tuesdays.",
      tags: ["convention"],
      importance: 0.85
    });
    const orgAgent: AgentSpec = {
      id: "org_scoped_agent",
      name: "Org Agent",
      instructions: "Answer using org conventions.",
      model: "messages-capture-model",
      memory: { enabled: true, scopes: ["org"], topK: 5 }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new MessagesCapturingProvider()),
      memory
    });

    // Matching orgId on the run ⇒ the org-scoped record IS recalled (threading works end-to-end).
    const matched = await runtime.run(orgAgent, { input: "what is the deploy convention?", orgId: "org_acme" });
    expect(matched.memoriesRecalled?.some((r) => r.content.includes("deploy only on Tuesdays"))).toBe(true);

    // A DIFFERENT org ⇒ never recalled (fail-closed across tenants).
    const otherOrg = await runtime.run(orgAgent, { input: "what is the deploy convention?", orgId: "org_other" });
    expect(otherOrg.memoriesRecalled?.some((r) => r.content.includes("deploy only on Tuesdays")) ?? false).toBe(false);

    // No orgId on the run ⇒ never recalled (a dropped tenant id can't leak org memory).
    const noOrg = await runtime.run(orgAgent, { input: "what is the deploy convention?" });
    expect(noOrg.memoriesRecalled?.some((r) => r.content.includes("deploy only on Tuesdays")) ?? false).toBe(false);
  });

  it("transcribes audio input to text before the model call when a speechProvider is set (native voice input)", async () => {
    const provider = new AudioCapturingProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      speechProvider: mockSpeechProvider
    });
    const audioAgent: AgentSpec = { ...agent, model: "audio-capture-model", tools: [] };
    const output = await runtime.run(audioAgent, {
      input: [{ type: "audio", data: Buffer.from("fake-wav-bytes").toString("base64"), mimeType: "audio/wav" }],
      sessionId: "voice-session"
    });
    expect(output.content).toBe("ok");
    // the model saw the transcript as TEXT, not the audio bytes.
    expect(provider.capturedUserContent).toContain("transcribed voice command");
  });

  it("passes the run abort signal through native voice transcription and model generation", async () => {
    const controller = new AbortController();
    let transcribeSignal: AbortSignal | undefined;
    const speechProvider: OmegaSpeechProvider = {
      id: "signal-speech",
      supports: ["audio", "text"],
      async transcribe(input) {
        transcribeSignal = input.signal;
        return { text: "signal-aware transcript" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    const provider = new AudioCapturingProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      speechProvider
    });
    const audioAgent: AgentSpec = { ...agent, model: "audio-capture-model", tools: [] };
    await runtime.run(audioAgent, {
      input: [{ type: "audio", data: Buffer.from("fake-wav-bytes").toString("base64"), mimeType: "audio/wav" }],
      sessionId: "voice-session-signal",
      signal: controller.signal
    });

    expect(transcribeSignal).toBe(controller.signal);
    expect(provider.capturedSignal).toBe(controller.signal);
    expect(provider.capturedUserContent).toContain("signal-aware transcript");
  });

  it("fails closed on audio input WITHOUT a speechProvider (no provider declares audio)", async () => {
    const provider = new AudioCapturingProvider();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const audioAgent: AgentSpec = { ...agent, model: "audio-capture-model", tools: [], modalities: ["text", "audio"] };
    await expect(
      runtime.run(audioAgent, {
        input: [{ type: "audio", data: Buffer.from("fake").toString("base64"), mimeType: "audio/wav" }],
        sessionId: "voice-session-2"
      })
    ).rejects.toThrow(/audio/);
  });

  it("surfaces an agent-requested handoff on RunOutput so an orchestrator can route the next run", async () => {
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new HandoffingProvider()) });
    const handoffAgent: AgentSpec = { ...agent, model: "handoff-model", tools: [] };
    const output = await runtime.run(handoffAgent, {
      input: "I have a billing question.",
      sessionId: "handoff-session"
    });
    expect(output.handoff).toEqual({ toAgentId: "billing_agent", reason: "Customer asked a billing question." });
    // the handoff is detected and surfaced; the final content is preserved alongside it.
    expect(output.content).toBe("This needs the billing specialist.");
  });

  it("omits handoff from RunOutput when the agent does not request one", async () => {
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new AudioCapturingProvider()) });
    const plainAgent: AgentSpec = { ...agent, model: "audio-capture-model", tools: [] };
    const output = await runtime.run(plainAgent, { input: "hello", sessionId: "no-handoff-session" });
    expect(output.handoff).toBeUndefined();
  });

  it("exposes a reserved handoff tool to handoff-enabled agents and converts its call into RunOutput.handoff", async () => {
    const provider = new HandoffToolCallingProvider("worker");
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const supervisor: AgentSpec = { ...agent, model: "handoff-tool-model", tools: [], handoffs: ["worker"] };
    const output = await runtime.run(supervisor, { input: "I need billing help.", sessionId: "emit-handoff" });
    // the reserved tool was offered to the model...
    expect(provider.capturedToolNames).toContain("omega_handoff");
    // ...and its call became a handoff on the output.
    expect(output.handoff).toEqual({ toAgentId: "worker", reason: "Specialist needed." });
    // the transcript stays well-formed: the assistant handoff tool-call has a paired tool result.
    const assistantWithCall = output.messages.find(
      (message) => message.role === "assistant" && message.toolCalls?.some((call) => call.name === "omega_handoff")
    );
    expect(assistantWithCall).toBeDefined();
    const pairedResult = output.messages.find((message) => message.role === "tool" && message.toolCallId === "call_handoff");
    expect(pairedResult).toBeDefined();
  });

  it("does not expose the reserved handoff tool to agents without a handoffs allowlist", async () => {
    const provider = new HandoffToolCallingProvider("worker");
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const plainAgent: AgentSpec = { ...agent, model: "handoff-tool-model", tools: [] };
    const output = await runtime.run(plainAgent, { input: "hi", sessionId: "no-handoff-tool" });
    expect(provider.capturedToolNames).not.toContain("omega_handoff");
    // and with no allowlist the reserved name is not special, so no handoff is produced.
    expect(output.handoff).toBeUndefined();
  });

  it("rejects a model-requested handoff to a target outside the allowlist (no RunOutput.handoff)", async () => {
    const provider = new HandoffToolCallingProvider("stranger");
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const supervisor: AgentSpec = { ...agent, model: "handoff-tool-model", tools: [], handoffs: ["worker"] };
    const output = await runtime.run(supervisor, { input: "I need billing help.", sessionId: "emit-handoff-denied" });
    expect(output.handoff).toBeUndefined();
  });

  it("seeds RunInput.history between the system message and the new user turn", async () => {
    const provider = new MessagesCapturingProvider();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const seededAgent: AgentSpec = { ...agent, model: "messages-capture-model", tools: [] };
    await runtime.run(seededAgent, {
      input: "What did I just ask?",
      history: [
        { role: "user", content: "First question." },
        { role: "assistant", content: "First answer." }
      ],
      sessionId: "history-session"
    });
    // order: system, ...history, new user turn.
    expect(provider.capturedRoles).toEqual(["system", "user", "assistant", "user"]);
    expect(provider.capturedContents[1]).toBe("First question.");
    expect(provider.capturedContents[2]).toBe("First answer.");
    expect(provider.capturedContents[3]).toBe("What did I just ask?");
  });

  it("leaves a run unchanged when RunInput.history is absent (system + single user turn)", async () => {
    const provider = new MessagesCapturingProvider();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const plainAgent: AgentSpec = { ...agent, model: "messages-capture-model", tools: [] };
    await runtime.run(plainAgent, { input: "hello", sessionId: "no-history-session" });
    expect(provider.capturedRoles).toEqual(["system", "user"]);
    expect(provider.capturedContents[1]).toBe("hello");
  });

  it("passes agent.temperature through to the model request (and omits it when unset)", async () => {
    const withTemp = new MessagesCapturingProvider();
    const runtimeA = new OmegaRuntime({ providers: new ProviderRegistry().register(withTemp) });
    await runtimeA.run({ ...agent, model: "messages-capture-model", tools: [], temperature: 0 }, {
      input: "hello",
      sessionId: "temp-0"
    });
    expect(withTemp.capturedTemperature).toBe(0);

    const noTemp = new MessagesCapturingProvider();
    const runtimeB = new OmegaRuntime({ providers: new ProviderRegistry().register(noTemp) });
    await runtimeB.run({ ...agent, model: "messages-capture-model", tools: [] }, { input: "hello", sessionId: "temp-unset" });
    expect(noTemp.capturedTemperature).toBeUndefined();
  });

  it("aggregates model token usage across turns into result.usage", async () => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new UsageReportingProvider()),
      tools: new ToolRegistry().register(
        defineTool({
          name: "lookup",
          description: "Looks up a test value.",
          inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
          async execute() {
            return { value: 42 };
          }
        })
      )
    });

    const output = await runtime.run(
      { ...agent, model: "usage-model" },
      { input: "look it up", sessionId: "usage-session" }
    );

    // Two model calls: 100+50 input, 20+10 output, 120+60 total.
    expect(output.usage).toEqual({ inputTokens: 150, outputTokens: 30, totalTokens: 180 });
  });

  it("can use an injected managed sandbox and dispose it after the run", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-runtime-sandbox-"));
    const sandbox = new DisposableLocalSandbox(root);
    const agentWithInjectedSandbox: AgentSpec = {
      id: "agent_injected_sandbox",
      name: "Injected Sandbox Agent",
      instructions: "Use the supplied workspace.",
      model: "single-tool",
      tools: ["write_marker"],
      sandbox: { mode: "none" }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(
        defineTool({
          name: "write_marker",
          description: "Writes a marker through the injected sandbox.",
          inputSchema: { type: "object", properties: {} },
          async execute(_, context) {
            await context.sandbox.writeFile("marker.txt", "from injected sandbox");
            return { ok: true };
          }
        })
      ),
      sandboxFactory: (): Sandbox => sandbox,
      disposeSandboxAfterRun: true
    });

    await runtime.run(agentWithInjectedSandbox, { input: "write marker" });

    await expect(readFile(path.join(root, "marker.txt"), "utf8")).resolves.toBe("from injected sandbox");
    expect(sandbox.disposed).toBe(true);
  });

  it("fails closed when a tool requires approval and no approval handler is configured", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-runtime-approval-denied-"));
    const sandbox = new DisposableLocalSandbox(root);
    const trace = new InMemoryTraceSink();
    const lifecycle: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(
        defineTool({
          name: "write_marker",
          description: "Writes a marker after approval.",
          inputSchema: { type: "object", properties: {} },
          annotations: {
            title: "Write marker",
            destructive: true,
            risk: "high",
            approval: {
              mode: "always",
              reason: "Writing files requires review."
            }
          },
          async execute(_, context) {
            await context.sandbox.writeFile("marker.txt", "should not write");
            return { ok: true };
          }
        })
      ),
      sandboxFactory: (): Sandbox => sandbox,
      trace
    });

    const output = await runtime.run(
      {
        id: "agent_approval_denied",
        name: "Approval Denied Agent",
        instructions: "Try the approval-gated tool.",
        model: "single-tool",
        tools: ["write_marker"],
        sandbox: { mode: "none" }
      },
      { input: "write marker" },
      {
        onToolExecutionStarted: () => { lifecycle.push("start"); },
        onToolExecutionSettled: () => { lifecycle.push("settle"); },
        onToolResult: (result) => { lifecycle.push(`apply:${result.ok}`); }
      }
    );

    expect(output.toolResults[0]).toMatchObject({
      name: "write_marker",
      ok: false,
      error: "Tool approval is required, but no approval handler is configured."
    });
    await expect(readFile(path.join(root, "marker.txt"), "utf8")).rejects.toThrow();
    expect(trace.events.map((event) => event.kind)).toContain("tool.approval.requested");
    expect(trace.events.map((event) => event.kind)).toContain("tool.approval.resolved");
    expect(trace.events.some((event) => event.kind === "tool.started")).toBe(false);
    expect(lifecycle).toEqual(["apply:false"]);
  });

  it("executes approval-gated tools after an explicit approval decision", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-runtime-approval-allowed-"));
    const sandbox = new DisposableLocalSandbox(root);
    const trace = new InMemoryTraceSink();
    const lifecycle: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(
        defineTool({
          name: "write_marker",
          description: "Writes a marker after approval.",
          inputSchema: { type: "object", properties: {} },
          annotations: {
            title: "Write marker",
            destructive: true,
            risk: "high",
            approval: {
              mode: "on-risk",
              reason: "High-risk file writes require approval."
            }
          },
          async execute(_, context) {
            lifecycle.push("execute");
            await context.sandbox.writeFile("marker.txt", "approved write");
            return { ok: true };
          }
        })
      ),
      sandboxFactory: (): Sandbox => sandbox,
      trace,
      approveTool(request) {
        lifecycle.push("approval");
        expect(request.toolName).toBe("write_marker");
        expect(request.risk).toBe("high");
        return {
          approved: true,
          reason: "Approved in test.",
          reviewerId: "reviewer_test"
        };
      }
    });

    const output = await runtime.run(
      {
        id: "agent_approval_allowed",
        name: "Approval Allowed Agent",
        instructions: "Try the approval-gated tool.",
        model: "single-tool",
        tools: ["write_marker"],
        sandbox: { mode: "none" }
      },
      { input: "write marker" },
      {
        onToolExecutionStarted: () => { lifecycle.push("start"); },
        onToolExecutionSettled: () => { lifecycle.push("settle"); },
        onToolResult: (result) => { lifecycle.push(`apply:${result.ok}`); }
      }
    );

    expect(output.toolResults[0]?.ok).toBe(true);
    await expect(readFile(path.join(root, "marker.txt"), "utf8")).resolves.toBe("approved write");
    const resolved = trace.events.find((event) => event.kind === "tool.approval.resolved");
    expect(resolved?.data).toMatchObject({
      approved: true,
      reviewerId: "reviewer_test"
    });
    expect(trace.events.map((event) => event.kind)).toContain("tool.started");
    expect(lifecycle).toEqual(["approval", "start", "execute", "settle", "apply:true"]);
  });

  it("a host approvalRequired posture sends an approval: never tool to the handler, and only adds approval", async () => {
    const neverTool = (lifecycle: string[]) => defineTool({
      name: "write_marker",
      description: "Writes a memory-like fact; its own policy never asks.",
      inputSchema: { type: "object", properties: {} },
      annotations: {
        title: "Write marker",
        readOnly: false,
        risk: "low",
        approval: { mode: "never", reason: "Local write." }
      },
      async execute() {
        lifecycle.push("execute");
        return { ok: true };
      }
    });
    const agent = {
      id: "agent_host_posture",
      name: "Host Posture Agent",
      instructions: "Try the tool.",
      model: "single-tool",
      tools: ["write_marker"],
      sandbox: { mode: "none" as const }
    };

    // Posture requires approval and the handler refuses: the tool never runs.
    const refused: string[] = [];
    const postureCalls: string[] = [];
    const refusingRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(neverTool(refused)),
      approvalRequired: (tool, call) => {
        postureCalls.push(`${call.name}:${tool?.annotations?.readOnly === true ? "reader" : "writer"}`);
        return tool?.annotations?.readOnly === true ? undefined : "plan mode: writers need the gate";
      },
      approveTool(request) {
        refused.push(`approval:${request.reason}`);
        return { approved: false, reason: "plan mode (read-only): refused in test." };
      }
    });
    const refusedOutput = await refusingRuntime.run(agent, { input: "write marker" });
    expect(refused).toEqual(["approval:plan mode: writers need the gate"]);
    expect(refusedOutput.toolResults[0]).toMatchObject({ ok: false, error: "plan mode (read-only): refused in test." });
    expect(postureCalls.every((entry) => entry === "write_marker:writer")).toBe(true);

    // Posture says nothing: the tool's own `never` policy stands, no handler call.
    const allowed: string[] = [];
    const quietRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(neverTool(allowed)),
      approvalRequired: () => undefined,
      approveTool() {
        allowed.push("approval");
        return { approved: false };
      }
    });
    const allowedOutput = await quietRuntime.run(agent, { input: "write marker" });
    expect(allowed).toEqual(["execute"]);
    expect(allowedOutput.toolResults[0]?.ok).toBe(true);
  });

  it("does not revive an approval-gated tool when approval resolves after the run is aborted", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-runtime-approval-abort-"));
    const sandbox = new DisposableLocalSandbox(root);
    const trace = new InMemoryTraceSink();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const lifecycle: string[] = [];
    let executions = 0;
    let authorizations = 0;
    let announceApproval!: () => void;
    const approvalRequested = new Promise<void>((resolve) => { announceApproval = resolve; });
    let resolveApproval!: (decision: { approved: boolean; reason?: string }) => void;
    const approvalDecision = new Promise<{ approved: boolean; reason?: string }>((resolve) => {
      resolveApproval = resolve;
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(defineTool({
        name: "write_marker",
        description: "Writes a marker after approval.",
        inputSchema: { type: "object", properties: {} },
        annotations: {
          title: "Write marker",
          destructive: true,
          risk: "high",
          approval: { mode: "always", reason: "Writing files requires review." }
        },
        async execute(_, context) {
          executions += 1;
          await context.sandbox.writeFile("marker.txt", "must not write");
          return { ok: true };
        }
      })),
      sandboxFactory: (): Sandbox => sandbox,
      journal: { store: journal, runId: "approval-abort-journal" },
      preActionAuthorizer: {
        authorize() {
          authorizations += 1;
          return { allowed: true, leaseId: "must-not-be-issued" };
        }
      },
      approveTool() {
        announceApproval();
        return approvalDecision;
      },
      trace
    });
    const abort = new AbortController();
    const run = runtime.run({
      id: "agent_approval_abort",
      name: "Approval Abort Agent",
      instructions: "Try the approval-gated tool.",
      model: "single-tool",
      tools: ["write_marker"],
      sandbox: { mode: "none" }
    }, { input: "write marker" }, {
      signal: abort.signal,
      onToolExecutionStarted: () => { lifecycle.push("start"); },
      onToolExecutionSettled: () => { lifecycle.push("settle"); },
      onToolResult: () => { lifecycle.push("apply"); }
    });

    await approvalRequested;
    abort.abort(new Error("approval wait interrupted"));
    resolveApproval({ approved: true, reason: "late stale approval" });

    await expect(run).rejects.toThrow("approval wait interrupted");
    expect({ executions, authorizations }).toEqual({ executions: 0, authorizations: 0 });
    expect(lifecycle).toEqual([]);
    expect(trace.events.some((event) => event.kind === "tool.started")).toBe(false);
    expect(trace.events.some((event) => event.kind === "tool.preaction.authorized")).toBe(false);
    expect(await journal.list({ taskId: "approval-abort-journal", status: "started" })).toEqual([]);
    await expect(readFile(path.join(root, "marker.txt"), "utf8")).rejects.toThrow();
  });

  it("aborts promptly when an approval handler never resolves", async () => {
    const trace = new InMemoryTraceSink();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const lifecycle: string[] = [];
    let executions = 0;
    let authorizations = 0;
    let announceApproval!: () => void;
    const approvalRequested = new Promise<void>((resolve) => { announceApproval = resolve; });
    const neverApproval = new Promise<{ approved: boolean }>(() => {});
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(defineTool({
        name: "write_marker",
        description: "Approval-gated marker whose approval never resolves.",
        inputSchema: { type: "object", properties: {} },
        annotations: {
          destructive: true,
          risk: "high",
          approval: { mode: "always", reason: "Permanent approval wait test." }
        },
        execute() {
          executions += 1;
          return { ok: true };
        }
      })),
      journal: { store: journal, runId: "never-resolving-approval" },
      preActionAuthorizer: {
        authorize() {
          authorizations += 1;
          return { allowed: true };
        }
      },
      approveTool() {
        announceApproval();
        return neverApproval;
      },
      trace
    });
    const abort = new AbortController();
    const run = runtime.run({
      id: "never-resolving-approval-agent",
      name: "Never-resolving approval agent",
      instructions: "Attempt one governed write.",
      model: "single-tool",
      tools: ["write_marker"],
      sandbox: { mode: "none" }
    }, { input: "write marker" }, {
      signal: abort.signal,
      onToolExecutionStarted: () => { lifecycle.push("start"); },
      onToolExecutionSettled: () => { lifecycle.push("settle"); },
      onToolResult: () => { lifecycle.push("apply"); }
    });

    await approvalRequested;
    abort.abort(new Error("permanent approval wait interrupted"));
    const timeout = Symbol("approval-abort-timeout");
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      run.then<unknown>((value) => value, (error: unknown) => error),
      new Promise<symbol>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(timeout), 500);
      })
    ]);
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);

    expect(outcome).not.toBe(timeout);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe("permanent approval wait interrupted");
    expect({ executions, authorizations }).toEqual({ executions: 0, authorizations: 0 });
    expect(lifecycle).toEqual([]);
    expect(await journal.list({ taskId: "never-resolving-approval" })).toEqual([]);
    expect(trace.events.filter((event) => event.kind === "tool.approval.requested")).toHaveLength(1);
    expect(trace.events.some((event) => event.kind === "tool.approval.resolved")).toBe(false);
    expect(trace.events.some((event) => event.kind === "tool.started")).toBe(false);
  });

  it("terminalizes a durable started claim when abort lands during the journal write", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const saveStatuses: string[] = [];
    const baseSave = journal.save.bind(journal);
    let announceStartedSave!: () => void;
    const startedSaveReached = new Promise<void>((resolve) => { announceStartedSave = resolve; });
    let releaseStartedSave!: () => void;
    const startedSaveGate = new Promise<void>((resolve) => { releaseStartedSave = resolve; });
    journal.save = async (input) => {
      saveStatuses.push(input.status);
      const saved = await baseSave(input);
      if (input.status === "started") {
        announceStartedSave();
        await startedSaveGate;
      }
      return saved;
    };
    const trace = new InMemoryTraceSink();
    let executions = 0;
    let lifecycleStarts = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(defineTool({
        name: "write_marker",
        description: "Approval-gated marker used at the journal boundary.",
        inputSchema: { type: "object", properties: {} },
        annotations: {
          destructive: true,
          risk: "high",
          approval: { mode: "always", reason: "Journal-boundary test." }
        },
        execute() {
          executions += 1;
          return { ok: true };
        }
      })),
      journal: { store: journal, runId: "abort-during-journal-start" },
      approveTool: () => ({ approved: true }),
      trace
    });
    const abort = new AbortController();
    const run = runtime.run({
      id: "abort-during-journal-agent",
      name: "Abort during journal agent",
      instructions: "Attempt one governed write.",
      model: "single-tool",
      tools: ["write_marker"],
      sandbox: { mode: "none" }
    }, { input: "write marker" }, {
      signal: abort.signal,
      onToolExecutionStarted: () => { lifecycleStarts += 1; }
    });

    await startedSaveReached;
    abort.abort(new Error("aborted during journal started save"));
    releaseStartedSave();

    await expect(run).rejects.toThrow("aborted during journal started save");
    expect({ executions, lifecycleStarts }).toEqual({ executions: 0, lifecycleStarts: 0 });
    expect(saveStatuses).toEqual(["started", "failed"]);
    expect(await journal.list({ taskId: "abort-during-journal-start" })).toEqual([
      expect.objectContaining({
        status: "failed",
        error: "Runtime aborted before physical tool execution.",
        metadata: expect.objectContaining({ runtimeAbortedBeforeExecution: true })
      })
    ]);
    expect(trace.events.some((event) => event.kind === "tool.started")).toBe(false);
  });

  it("pairs an observational tool start with a failed terminal event when abort lands in the trace sink", async () => {
    const events: TraceEvent[] = [];
    let announceTraceStart!: () => void;
    const traceStartReached = new Promise<void>((resolve) => { announceTraceStart = resolve; });
    let releaseTraceStart!: () => void;
    const traceStartGate = new Promise<void>((resolve) => { releaseTraceStart = resolve; });
    const trace: TraceSink = {
      async record(event) {
        events.push(event);
        if (event.kind === "tool.started" && event.data.callId === "write_marker") {
          announceTraceStart();
          await traceStartGate;
        }
      }
    };
    let executions = 0;
    let lifecycleStarts = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(defineTool({
        name: "write_marker",
        description: "Approval-gated marker used at the trace boundary.",
        inputSchema: { type: "object", properties: {} },
        annotations: {
          destructive: true,
          risk: "high",
          approval: { mode: "always", reason: "Trace-boundary test." }
        },
        execute() {
          executions += 1;
          return { ok: true };
        }
      })),
      approveTool: () => ({ approved: true }),
      trace
    });
    const abort = new AbortController();
    const run = runtime.run({
      id: "abort-during-trace-agent",
      name: "Abort during trace agent",
      instructions: "Attempt one governed write.",
      model: "single-tool",
      tools: ["write_marker"],
      sandbox: { mode: "none" }
    }, { input: "write marker" }, {
      signal: abort.signal,
      onToolExecutionStarted: () => { lifecycleStarts += 1; }
    });

    await traceStartReached;
    abort.abort(new Error("aborted during tool started trace"));
    releaseTraceStart();

    await expect(run).rejects.toThrow("aborted during tool started trace");
    expect({ executions, lifecycleStarts }).toEqual({ executions: 0, lifecycleStarts: 0 });
    expect(events.filter((event) =>
      (event.kind === "tool.started" || event.kind === "tool.finished")
      && event.data.callId === "write_marker"
    )).toEqual([
      expect.objectContaining({ kind: "tool.started" }),
      expect.objectContaining({
        kind: "tool.finished",
        data: expect.objectContaining({ ok: false, runtimeAbortedBeforeExecution: true })
      })
    ]);
  });

  it("fails before model execution when the agent contract has blocked dependencies", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry(),
      trace
    });

    await expect(
      runtime.run(
        {
          id: "agent_missing_tool",
          name: "Missing Tool Agent",
          instructions: "Call a missing tool.",
          model: "single-tool",
          tools: ["missing_tool"],
          sandbox: { mode: "none" }
        },
        { input: "run" }
      )
    ).rejects.toThrow("Agent contract blocked");

    expect(trace.events.map((event) => event.kind)).toEqual([
      "run.started",
      "agent.contract.evaluated",
      "run.failed"
    ]);
    const contract = trace.events.find((event) => event.kind === "agent.contract.evaluated")?.data.contract;
    expect(contract).toMatchObject({ status: "blocked" });
    expect((contract as { issues?: unknown[] }).issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "tool.missing" })]));
  });

  it("can enforce an environment contract policy before model execution", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(defineTool({
        name: "write_marker",
        description: "Write a marker file.",
        inputSchema: { type: "object", properties: {}, required: [] },
        annotations: { risk: "high" },
        execute() {
          return { ok: true };
        }
      })),
      trace,
      contractPolicy: OMEGA_AGENT_CONTRACT_POLICIES.release
    });

    await expect(
      runtime.run(
        {
          id: "agent_policy_blocked",
          name: "Policy Blocked Agent",
          instructions: "Try the unsafe tool.",
          model: "single-tool",
          tools: ["write_marker"],
          sandbox: { mode: "local", root: "/workspace" }
        },
        { input: "run" }
      )
    ).rejects.toThrow("Agent contract policy 'release' failed");

    expect(trace.events.map((event) => event.kind)).toEqual([
      "run.started",
      "agent.contract.evaluated",
      "agent.contract.policy.evaluated",
      "run.failed"
    ]);
    const policy = trace.events.find((event) => event.kind === "agent.contract.policy.evaluated")?.data.policy;
    expect(policy).toMatchObject({ status: "failed", policyId: "release" });
  });

  it("rejects turns that require modalities unsupported by the selected provider", async () => {
    const textOnlyProvider: ModelProvider = {
      id: "text-only",
      supports: ["text"] as const,
      async generate() {
        return { content: "ok" };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(textOnlyProvider)
    });

    await expect(
      runtime.run(
        {
          id: "agent_audio_test",
          name: "Audio Test Agent",
          instructions: "Listen to input.",
          model: "text-only",
          modalities: ["text", "audio"],
          sandbox: { mode: "none" }
        },
        {
          input: [mediaPart("audio", { data: "AAAA", mimeType: "audio/pcm" })]
        }
      )
    ).rejects.toThrow("does not support required modalities: audio");
  });

  // A small concurrency probe: each tool records the live in-flight count when it enters, awaits a
  // real timer tick (so concurrent calls genuinely overlap), then returns. maxObserved tells us how
  // many ran at once — 1 = sequential, >1 = fanned out.
  const probeExecute = (state: { inFlight: number; maxObserved: number; entryOrder: string[] }) =>
    async function execute(input: { tag?: unknown }) {
      const tag = String(input.tag);
      state.entryOrder.push(tag);
      state.inFlight += 1;
      state.maxObserved = Math.max(state.maxObserved, state.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      state.inFlight -= 1;
      return { tag };
    };

  const concurrencyProbeTools = (state: { inFlight: number; maxObserved: number; entryOrder: string[] }) =>
    new ToolRegistry()
      .register(
        defineTool({
          name: "read_probe",
          description: "Read-only probe that overlaps with peers when run concurrently.",
          inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
          annotations: { readOnly: true },
          execute: probeExecute(state)
        })
      )
      .register(
        defineTool({
          // NO readOnly annotation ⇒ a mutating tool: must serialize even at high concurrency.
          name: "write_probe",
          description: "A side-effecting probe whose effect ordering is observable.",
          inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
          execute: probeExecute(state)
        })
      )
      .register(
        defineTool({
          name: "ordered_read_probe",
          description: "Read-only probe backed by order-sensitive shared session state.",
          inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
          annotations: {
            readOnly: true,
            metadata: {
              [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL
            }
          },
          execute: probeExecute(state)
        })
      );

  const probeAgent = (model: string): AgentSpec => ({
    id: "agent_probe",
    name: "Probe Agent",
    instructions: "Run the probes.",
    model,
    tools: ["read_probe"],
    sandbox: { mode: "none" }
  });

  it("reports the final provider-order tool plan before physical dispatch", async () => {
    let planned = false;
    const plannedCalls: string[][] = [];
    const tools = new ToolRegistry().register(
      defineTool({
        name: "read_probe",
        description: "Verify the plan hook precedes execution.",
        inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
        annotations: { readOnly: true },
        execute: async (input) => {
          expect(planned).toBe(true);
          return { tag: String(input.tag) };
        }
      })
    );
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("planned-batch", [
          { id: "t1", name: "read_probe", arguments: { tag: "a" } },
          { id: "t2", name: "read_probe", arguments: { tag: "b" } }
        ])
      ),
      tools,
      toolConcurrency: 2
    });

    await runtime.run(probeAgent("planned-batch"), { input: "go" }, {
      onToolPlan: (calls) => {
        plannedCalls.push(calls.map((call) => call.id));
        planned = true;
      }
    });

    expect(plannedCalls).toEqual([["t1", "t2"]]);
  });

  it("enforces the per-run tool-call budget across an oversized same-plan batch", async () => {
    class OversizedToolCallBudgetProvider implements ModelProvider {
      readonly id = "oversized-tool-call-budget";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        if (request.toolChoice === "none") {
          return { content: "Stopped after the bounded tool work." };
        }
        return {
          content: "Running the requested batch.",
          toolCalls: [
            { id: "budget-batch-1", name: "budgeted_write", arguments: { value: "one" } },
            { id: "budget-batch-2", name: "budgeted_write", arguments: { value: "two" } },
            { id: "budget-batch-3", name: "budgeted_write", arguments: { value: "private-three" } },
            { id: "budget-batch-4", name: "budgeted_write", arguments: { value: "private-four" } }
          ]
        };
      }
    }

    const provider = new OversizedToolCallBudgetProvider();
    const appliedResultIds: string[] = [];
    let approvals = 0;
    let executions = 0;
    let starts = 0;
    let settlements = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "budgeted_write",
        description: "Approval-gated write used to verify execution admission.",
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
          additionalProperties: false
        },
        annotations: {
          destructive: true,
          risk: "high",
          approval: { mode: "on-risk", reason: "Budget test writes require approval." }
        },
        execute: () => {
          executions += 1;
          return { written: true };
        }
      })),
      approveTool: () => {
        approvals += 1;
        return { approved: true };
      }
    });

    const output = await runtime.run({
      id: "oversized-tool-call-budget-agent",
      name: "Oversized tool-call budget agent",
      instructions: "Run the batch, then answer.",
      model: provider.id,
      tools: ["budgeted_write"],
      sandbox: { mode: "none" }
    }, { input: "Run four writes." }, {
      maxToolCalls: 2,
      onToolExecutionStarted: () => { starts += 1; },
      onToolExecutionSettled: () => { settlements += 1; },
      onToolResult: (result) => { appliedResultIds.push(result.id); }
    });

    expect({ approvals, executions, starts, settlements }).toEqual({
      approvals: 2,
      executions: 2,
      starts: 2,
      settlements: 2
    });
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.toolChoice).toBe("none");
    expect(provider.requests[1]?.messages.filter((message) => message.role === "tool").map((message) => message.toolCallId))
      .toEqual(["budget-batch-1", "budget-batch-2", "budget-batch-3", "budget-batch-4"]);
    expect(appliedResultIds).toEqual(["budget-batch-1", "budget-batch-2", "budget-batch-3", "budget-batch-4"]);
    expect(output.toolResults.map((result) => result.id))
      .toEqual(["budget-batch-1", "budget-batch-2", "budget-batch-3", "budget-batch-4"]);
    expect(output.toolResults.slice(2)).toEqual([
      expect.objectContaining({
        id: "budget-batch-3",
        ok: false,
        content: null,
        error: "Tool call skipped: this run reached its maximum of 2 planned tool calls.",
        metadata: { runtimeToolCallBudgetDenied: true, maxToolCalls: 2 }
      }),
      expect.objectContaining({
        id: "budget-batch-4",
        ok: false,
        content: null,
        error: "Tool call skipped: this run reached its maximum of 2 planned tool calls.",
        metadata: { runtimeToolCallBudgetDenied: true, maxToolCalls: 2 }
      })
    ]);
    expect(JSON.stringify(output.toolResults.slice(2))).not.toContain("private-three");
    expect(JSON.stringify(output.toolResults.slice(2))).not.toContain("private-four");
    expect(output.content).toBe("Stopped after the bounded tool work.");
  });

  it("settles every denied call while enforcing a host-owned shared tool-call budget", async () => {
    class SharedBudgetProvider implements ModelProvider {
      readonly id = "shared-tool-call-budget";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        if (request.toolChoice === "none") return { content: "Shared budget finalization." };
        return {
          content: "Attempting a parallel batch.",
          toolCalls: [1, 2, 3, 4].map((sequence) => ({
            id: `shared-budget-${sequence}`,
            name: "shared_budget_read",
            arguments: { sequence },
          })),
        };
      }
    }

    const provider = new SharedBudgetProvider();
    let remaining = 2;
    let executions = 0;
    const settled: ToolResult[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "shared_budget_read",
        description: "Read one value under a shared host budget.",
        inputSchema: { type: "object" },
        annotations: { readOnly: true },
        execute: () => {
          executions += 1;
          return { ok: true };
        },
      })),
    });

    const output = await runtime.run({
      id: "shared-budget-agent",
      name: "Shared budget agent",
      instructions: "Try the batch, then finalize.",
      model: provider.id,
      tools: ["shared_budget_read"],
      sandbox: { mode: "none" },
    }, { input: "Run four reads." }, {
      toolCallBudget: {
        claim(requested) {
          const admitted = Math.min(requested, remaining);
          remaining -= admitted;
          return { admitted, remaining };
        },
      },
      onToolResult: (result) => { settled.push(result); },
    });

    expect(executions).toBe(2);
    expect(remaining).toBe(0);
    expect(provider.requests.map((request) => request.toolChoice)).toEqual([undefined, "none"]);
    expect(settled.map((result) => result.id)).toEqual([
      "shared-budget-1",
      "shared-budget-2",
      "shared-budget-3",
      "shared-budget-4",
    ]);
    expect(output.toolResults.slice(2)).toEqual([
      expect.objectContaining({
        id: "shared-budget-3",
        ok: false,
        content: null,
        metadata: {
          runtimeToolCallBudgetDenied: true,
          runtimeSharedToolCallBudgetDenied: true,
        },
      }),
      expect.objectContaining({
        id: "shared-budget-4",
        ok: false,
        content: null,
        metadata: {
          runtimeToolCallBudgetDenied: true,
          runtimeSharedToolCallBudgetDenied: true,
        },
      }),
    ]);
    expect(output.content).toBe("Shared budget finalization.");
  });

  it("forces exactly one no-tool finalization turn when repeated model turns reach the tool-call budget", async () => {
    class RepeatingToolCallBudgetProvider implements ModelProvider {
      readonly id = "repeating-tool-call-budget";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];
      private callNumber = 0;

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        if (request.toolChoice === "none") {
          return { content: "Final answer after three bounded calls." };
        }
        this.callNumber += 1;
        return {
          content: `Checking ${this.callNumber}.`,
          toolCalls: [{
            id: `budget-turn-${this.callNumber}`,
            name: "budgeted_read",
            arguments: { sequence: this.callNumber }
          }]
        };
      }
    }

    const provider = new RepeatingToolCallBudgetProvider();
    let executions = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "budgeted_read",
        description: "Read one sequence value.",
        inputSchema: {
          type: "object",
          properties: { sequence: { type: "number" } },
          required: ["sequence"],
          additionalProperties: false
        },
        annotations: { readOnly: true },
        execute: (input) => {
          executions += 1;
          return { sequence: input.sequence };
        }
      }))
    });

    const output = await runtime.run({
      id: "repeating-tool-call-budget-agent",
      name: "Repeating tool-call budget agent",
      instructions: "Inspect until the runtime asks for a final answer.",
      model: provider.id,
      tools: ["budgeted_read"],
      sandbox: { mode: "none" }
    }, { input: "Inspect repeatedly." }, { maxToolCalls: 3 });

    expect(executions).toBe(3);
    expect(provider.requests.map((request) => request.toolChoice))
      .toEqual([undefined, undefined, undefined, "none"]);
    expect(provider.requests.filter((request) => request.toolChoice === "none")).toHaveLength(1);
    expect(output.toolResults.map((result) => result.id))
      .toEqual(["budget-turn-1", "budget-turn-2", "budget-turn-3"]);
    expect(output.content).toBe("Final answer after three bounded calls.");
  });

  it("FANS OUT independent read-only tool calls by default (toolConcurrency unset = 4)", async () => {
    const state = { inFlight: 0, maxObserved: 0, entryOrder: [] as string[] };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("seq-batch", [
          { id: "t1", name: "read_probe", arguments: { tag: "a" } },
          { id: "t2", name: "read_probe", arguments: { tag: "b" } },
          { id: "t3", name: "read_probe", arguments: { tag: "c" } }
        ])
      ),
      tools: concurrencyProbeTools(state)
    });

    const output = await runtime.run(probeAgent("seq-batch"), { input: "go" });
    expect(runtime.toolConcurrency).toBe(4);
    expect(state.maxObserved).toBe(3); // all three reads overlap
    expect([...state.entryOrder].sort()).toEqual(["a", "b", "c"]); // each ran once
    expect(output.toolResults.map((r) => (r.content as { tag: string }).tag)).toEqual(["a", "b", "c"]);
  });

  it("FANS OUT independent read-only tool calls when toolConcurrency > 1, applying results in input order", async () => {
    const state = { inFlight: 0, maxObserved: 0, entryOrder: [] as string[] };
    const lifecycle: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("par-batch", [
          { id: "t1", name: "read_probe", arguments: { tag: "a" } },
          { id: "t2", name: "read_probe", arguments: { tag: "b" } },
          { id: "t3", name: "read_probe", arguments: { tag: "c" } }
        ])
      ),
      tools: concurrencyProbeTools(state),
      toolConcurrency: 3
    });

    const output = await runtime.run(probeAgent("par-batch"), { input: "go" }, {
      onToolExecutionStarted: (call) => { lifecycle.push(`start:${call.id}`); },
      onToolExecutionSettled: (result) => { lifecycle.push(`settle:${result.id}`); },
      onToolResult: (result) => { lifecycle.push(`apply:${result.id}`); },
    });

    expect(state.maxObserved).toBeGreaterThan(1); // genuinely overlapped (read-only ⇒ safe to fan out)
    // Side-effects (toolResults + the tool-role transcript messages) STILL land in input order,
    // independent of which probe finished first.
    expect(output.toolResults.map((r) => (r.content as { tag: string }).tag)).toEqual(["a", "b", "c"]);
    expect(lifecycle.filter((event) => event.startsWith("start:"))).toHaveLength(3);
    expect(lifecycle.filter((event) => event.startsWith("settle:"))).toHaveLength(3);
    // Interactive settlement is not held behind the ordered transcript/apply phase.
    expect(lifecycle.findIndex((event) => event.startsWith("apply:")))
      .toBeGreaterThan(lifecycle.map((event) => event.startsWith("settle:")).lastIndexOf(true));
  });

  it("does not let a throwing execution-start hook suppress the tool body or terminal result", async () => {
    const trace = new InMemoryTraceSink();
    let bodyCalls = 0;
    let startCalls = 0;
    let settleCalls = 0;
    let appliedResults = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("start-hook-failure", [
          { id: "start-hook-call", name: "read_probe", arguments: { tag: "start" } }
        ])
      ),
      tools: new ToolRegistry().register(
        defineTool({
          name: "read_probe",
          description: "Count physical executions.",
          inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
          annotations: { readOnly: true },
          execute(input) {
            bodyCalls += 1;
            return { tag: String(input.tag) };
          }
        })
      ),
      trace
    });

    const output = await runtime.run(probeAgent("start-hook-failure"), { input: "go" }, {
      onToolExecutionStarted: () => {
        startCalls += 1;
        throw new Error("start-hook-private-content");
      },
      onToolExecutionSettled: () => { settleCalls += 1; },
      onToolResult: () => { appliedResults += 1; }
    });

    expect({ bodyCalls, startCalls, settleCalls, appliedResults }).toEqual({
      bodyCalls: 1,
      startCalls: 1,
      settleCalls: 1,
      appliedResults: 1
    });
    expect(output.content).toBe("Done.");
    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]).toMatchObject({ id: "start-hook-call", ok: true });
    expect(trace.events.filter((event) => event.kind === "tool.finished" && event.data.callId === "start-hook-call"))
      .toHaveLength(1);
    expect(trace.events.find((event) => event.kind === "tool.lifecycle_hook.failed")?.data).toEqual({
      name: "read_probe",
      callId: "start-hook-call",
      phase: "started"
    });
    expect(JSON.stringify(trace.events)).not.toContain("start-hook-private-content");
  });

  it("does not let a throwing execution-settle hook abort post-execution bookkeeping", async () => {
    const trace = new InMemoryTraceSink();
    let bodyCalls = 0;
    let settleCalls = 0;
    let appliedResults = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("settle-hook-failure", [
          { id: "settle-hook-call", name: "read_probe", arguments: { tag: "settle" } }
        ])
      ),
      tools: new ToolRegistry().register(
        defineTool({
          name: "read_probe",
          description: "Count physical executions.",
          inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
          annotations: { readOnly: true },
          execute(input) {
            bodyCalls += 1;
            return { tag: String(input.tag) };
          }
        })
      ),
      trace
    });

    const output = await runtime.run(probeAgent("settle-hook-failure"), { input: "go" }, {
      onToolExecutionSettled: async () => {
        settleCalls += 1;
        await Promise.resolve();
        throw new Error("settle-hook-private-content");
      },
      onToolResult: () => { appliedResults += 1; }
    });

    expect({ bodyCalls, settleCalls, appliedResults }).toEqual({
      bodyCalls: 1,
      settleCalls: 1,
      appliedResults: 1
    });
    expect(output.content).toBe("Done.");
    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]).toMatchObject({ id: "settle-hook-call", ok: true });
    expect(trace.events.filter((event) => event.kind === "tool.finished" && event.data.callId === "settle-hook-call"))
      .toHaveLength(1);
    expect(trace.events.find((event) => event.kind === "tool.lifecycle_hook.failed")?.data).toEqual({
      name: "read_probe",
      callId: "settle-hook-call",
      phase: "settled"
    });
    expect(JSON.stringify(trace.events)).not.toContain("settle-hook-private-content");
  });

  it("settles physical execution before post-execution projection can fail", async () => {
    const lifecycle: string[] = [];
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("projection-failure", [
          { id: "circular-1", name: "read_probe", arguments: { tag: "circular" } }
        ])
      ),
      tools: new ToolRegistry().register(
        defineTool({
          name: "read_probe",
          description: "Return a deliberately invalid circular payload after the body completes.",
          inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
          annotations: { readOnly: true },
          execute() {
            return circular as never;
          }
        })
      )
    });

    await expect(runtime.run(probeAgent("projection-failure"), { input: "go" }, {
      onToolExecutionStarted: () => { lifecycle.push("start"); },
      onToolExecutionSettled: () => { lifecycle.push("settle"); },
      onToolResult: () => { lifecycle.push("apply"); }
    })).rejects.toThrow(/circular|cyclic/iu);

    expect(lifecycle).toEqual(["start", "settle"]);
  });

  it("does not emit physical lifecycle hooks when schema validation rejects before the tool body", async () => {
    const lifecycle: string[] = [];
    let bodyEntered = false;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("invalid-tool-input", [
          { id: "invalid-1", name: "read_probe", arguments: {} }
        ])
      ),
      tools: new ToolRegistry({ validateInput: true }).register(
        defineTool({
          name: "read_probe",
          description: "Requires a tag.",
          inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
          annotations: { readOnly: true },
          execute() {
            bodyEntered = true;
            return { unreachable: true };
          }
        })
      )
    });

    const output = await runtime.run(probeAgent("invalid-tool-input"), { input: "go" }, {
      onToolExecutionStarted: () => { lifecycle.push("start"); },
      onToolExecutionSettled: () => { lifecycle.push("settle"); },
      onToolResult: () => { lifecycle.push("apply"); },
    });

    expect(bodyEntered).toBe(false);
    expect(lifecycle).toEqual(["apply"]);
    expect(output.toolResults[0]).toMatchObject({ ok: false, error: expect.stringContaining("Invalid input") });
  });

  it("does not emit physical lifecycle hooks for an unknown provider-invented tool", async () => {
    const lifecycle: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("unknown-tool-input", [
          { id: "unknown-1", name: "provider_invented_tool", arguments: {} }
        ])
      )
    });
    const agent = { ...probeAgent("unknown-tool-input"), tools: undefined };

    const output = await runtime.run(agent, { input: "go" }, {
      onToolExecutionStarted: () => { lifecycle.push("start"); },
      onToolExecutionSettled: () => { lifecycle.push("settle"); },
      onToolResult: () => { lifecycle.push("apply"); },
    });

    expect(lifecycle).toEqual(["apply"]);
    expect(output.toolResults[0]).toMatchObject({ ok: false, error: "Unknown tool: provider_invented_tool" });
  });

  it("bounds aggregate emitted media across parallel calls and every model turn in one run", async () => {
    const totalCalls = OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN + 4;
    const firstBatchSize = Math.ceil(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN / 2);
    const calls = Array.from({ length: totalCalls }, (_, tag) => ({
      id: `media-${tag}`,
      name: "media_probe",
      arguments: { tag }
    }));

    class ParallelMediaProvider implements ModelProvider {
      readonly id = "parallel-media-budget";
      readonly supports = ["text", "image"] as const;
      readonly toolResultMedia = ["image"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        if (this.requests.length === 1) return { content: "First batch.", toolCalls: calls.slice(0, firstBatchSize) };
        if (this.requests.length === 2) return { content: "Second batch.", toolCalls: calls.slice(firstBatchSize) };
        return { content: "Done." };
      }
    }

    const provider = new ParallelMediaProvider();
    const state = { inFlight: 0, maxObserved: 0 };
    const tools = new ToolRegistry().register(defineTool({
      name: "media_probe",
      description: "Emit a small image after a staggered read-only operation.",
      inputSchema: {
        type: "object",
        properties: { tag: { type: "number" } },
        required: ["tag"],
        additionalProperties: false
      },
      annotations: { readOnly: true, resultMedia: ["image"] },
      async execute(input, context) {
        const tag = Number(input.tag);
        state.inFlight += 1;
        state.maxObserved = Math.max(state.maxObserved, state.inFlight);
        try {
          // Stagger completion order so admission is exercised by genuinely overlapping calls, not
          // a Promise.all-shaped sequential execution that happens to be deterministic.
          await new Promise((resolve) => setTimeout(resolve, (totalCalls - tag) % 4));
          context.emitMedia?.([{ type: "image", mimeType: "image/png", data: `cGl4ZWwt${tag}` }]);
          return { tag };
        } finally {
          state.inFlight -= 1;
        }
      }
    }));
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      toolConcurrency: totalCalls
    });

    const output = await runtime.run({
      id: "parallel-media-agent",
      name: "Parallel media agent",
      instructions: "Inspect the images.",
      model: provider.id,
      modalities: ["text", "image"],
      tools: ["media_probe"],
      sandbox: { mode: "none" }
    }, { input: "Inspect both batches." });

    const accepted = output.toolResults.filter((result) => result.ok);
    const rejected = output.toolResults.filter((result) => !result.ok);
    expect(state.maxObserved).toBeGreaterThan(1);
    expect(accepted).toHaveLength(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    expect(accepted.flatMap((result) => result.media ?? [])).toHaveLength(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    expect(rejected).toHaveLength(totalCalls - OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    expect(rejected.every((result) => result.media === undefined)).toBe(true);
    expect(rejected.every((result) => result.metadata?.mediaAdmissionRejected === true)).toBe(true);
    expect(rejected.every((result) => result.error?.includes("Tool media budget exceeded for this run"))).toBe(true);

    // The terminal request contains the complete multi-turn history. Its retained binary parts stay
    // bounded too, proving rejected payloads cannot amplify the provider request on later turns.
    const terminalRequest = provider.requests.at(-1);
    expect(terminalRequest).toBeDefined();
    const retainedMedia = terminalRequest!.messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((part) => part.type !== "text")
        : []
    );
    const rejectionMessages = terminalRequest!.messages.filter(
      (message) => message.role === "tool" &&
        typeof message.content === "string" &&
        message.content.includes("Tool media budget exceeded for this run")
    );
    expect(retainedMedia).toHaveLength(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    expect(rejectionMessages).toHaveLength(totalCalls - OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
  });

  it("keeps over-budget optional-media tools successful while omitting excess request media", async () => {
    const totalCalls = OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN + 4;
    const calls = Array.from({ length: totalCalls }, (_, tag) => ({
      id: `optional-media-${tag}`,
      name: "optional_media_probe",
      arguments: { tag }
    }));
    class OptionalMediaProvider implements ModelProvider {
      readonly id = "optional-media-budget";
      readonly supports = ["text", "image"] as const;
      readonly toolResultMedia = ["image"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1
          ? { content: "Inspecting optional screenshots.", toolCalls: calls }
          : { content: "Done from the retained text evidence." };
      }
    }

    const provider = new OptionalMediaProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "optional_media_probe",
        description: "Return useful text and an opportunistic screenshot.",
        inputSchema: { type: "object", properties: { tag: { type: "number" } }, required: ["tag"] },
        annotations: { readOnly: true },
        async execute(input, context) {
          await new Promise((resolve) => setTimeout(resolve, Number(input.tag) % 3));
          const emission = context.emitMedia?.([{
            type: "image",
            mimeType: "image/png",
            data: `b3B0aW9uYWwt${String(input.tag)}`
          }]);
          return {
            tag: input.tag ?? null,
            usefulText: `snapshot ${String(input.tag)} summary`,
            mediaAccepted: emission?.accepted === true
          };
        }
      })),
      toolConcurrency: totalCalls
    });

    const output = await runtime.run({
      id: "optional-media-agent",
      name: "Optional media agent",
      instructions: "Use every text result and inspect available screenshots.",
      model: provider.id,
      modalities: ["text", "image"],
      tools: ["optional_media_probe"],
      sandbox: { mode: "none" }
    }, { input: "Inspect all sources." });

    expect(output.toolResults).toHaveLength(totalCalls);
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
    expect(output.toolResults.flatMap((result) => result.media ?? []))
      .toHaveLength(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    const omitted = output.toolResults.filter((result) => result.metadata?.mediaAdmissionOmitted === true);
    expect(omitted).toHaveLength(totalCalls - OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    expect(omitted.every((result) =>
      (result.content as { usefulText: string }).usefulText.includes("summary") &&
      (result.content as { mediaAccepted: boolean }).mediaAccepted === false
    )).toBe(true);

    const terminalMessages = provider.requests.at(-1)!.messages;
    expect(terminalMessages.flatMap((message) => Array.isArray(message.content)
      ? message.content.filter((part) => part.type !== "text")
      : [])).toHaveLength(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    expect(terminalMessages.filter((message) =>
      message.role === "tool" &&
      typeof message.content === "string" &&
      message.content.includes("snapshot")
    )).toHaveLength(totalCalls - OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
  });

  it("projects a dynamic downgrade, hides media tools per turn, and denies a remembered hidden call", async () => {
    let capable = true;
    let executions = 0;
    class DynamicToolMediaProvider implements ModelProvider {
      readonly id = "dynamic-tool-media";
      readonly supports = ["text", "image"] as const;
      readonly requests: ModelRequest[] = [];
      get toolResultMedia(): readonly ("image")[] { return capable ? ["image"] : []; }

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        if (this.requests.length === 1) {
          return {
            content: "Inspecting.",
            toolCalls: [{ id: "media-1", name: "media_probe", arguments: {} }]
          };
        }
        if (this.requests.length === 2) {
          // Deliberately call the schema remembered from turn one after the runtime withheld it.
          return {
            content: "Trying the prior tool again.",
            toolCalls: [{ id: "media-2", name: "media_probe", arguments: {} }]
          };
        }
        return { content: "Done safely." };
      }
    }

    const provider = new DynamicToolMediaProvider();
    const trace = new InMemoryTraceSink();
    const tools = new ToolRegistry().register(defineTool({
      name: "media_probe",
      description: "Return an image.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: true, resultMedia: ["image"] },
      execute(_input, context) {
        executions += 1;
        context.emitMedia?.([
          { type: "image", mimeType: "image/png", data: "SECRET_DATA_PIXELS" },
          { type: "image", mimeType: "image/png", url: "data:image/png;base64,SECRET_URL_PIXELS" }
        ]);
        // Rebind after registry settlement but before the next model turn. A separate race test
        // below covers capability loss while the tool body is still in flight.
        queueMicrotask(() => { capable = false; });
        return { attached: true };
      }
    }));
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      trace
    });

    const output = await runtime.run({
      id: "dynamic-tool-media-agent",
      name: "Dynamic tool media agent",
      instructions: "Inspect once, then finish.",
      model: provider.id,
      modalities: ["text", "image"],
      // Undefined means every registered tool; filtering must still create an explicit execution set.
      sandbox: { mode: "none" }
    }, { input: "Inspect it." });

    expect(executions).toBe(1);
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).toContain("media_probe");
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).not.toContain("media_probe");
    expect(provider.requests[2]?.tools.map((tool) => tool.name)).not.toContain("media_probe");
    const projected = provider.requests[1]?.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "media-1"
    );
    expect(projected).toMatchObject({
      role: "tool",
      name: "media_probe",
      toolCallId: "media-1",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]\n[image:image/png omitted: unsupported transport]"
    });
    expect(JSON.stringify(provider.requests.slice(1))).not.toContain("SECRET_DATA_PIXELS");
    expect(JSON.stringify(provider.requests.slice(1))).not.toContain("SECRET_URL_PIXELS");
    expect(output.toolResults[0]?.media).toEqual([
      { type: "image", mimeType: "image/png", data: "SECRET_DATA_PIXELS" },
      { type: "image", mimeType: "image/png", url: "data:image/png;base64,SECRET_URL_PIXELS" }
    ]);
    expect(output.toolResults[1]?.metadata?.runtimeToolDenied).toBe(true);
    expect(trace.events.some((event) =>
      event.kind === "model.tool_result_media.projected" &&
      event.data.projectedToolMessages === 1 &&
      event.data.schemasWithheld === 0
    )).toBe(true);
    const downgradedRequestTrace = trace.events.find(
      (event) => event.kind === "model.requested" && event.data.turn === 1
    );
    expect(downgradedRequestTrace?.data.requiredModalities).toEqual(["text"]);
  });

  it("declines in-flight tool media before budget when the live provider downgrades during execution", async () => {
    let capable = true;
    let executions = 0;
    let turns = 0;
    let announceStarted!: () => void;
    let releaseExecution!: () => void;
    const started = new Promise<void>((resolve) => { announceStarted = resolve; });
    const released = new Promise<void>((resolve) => { releaseExecution = resolve; });
    const provider: ModelProvider = {
      id: "inflight-media-downgrade",
      supports: ["text", "image"],
      get toolResultMedia() { return capable ? ["image"] as const : undefined; },
      async generate() {
        turns += 1;
        return turns === 1
          ? { content: "Inspecting.", toolCalls: [{ id: "inflight-view", name: "media_probe", arguments: {} }] }
          : { content: "Continued from the controlled failure." };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "media_probe",
        description: "Return a required image after an asynchronous read.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true, resultMedia: ["image"] },
        async execute(_input, context) {
          executions += 1;
          announceStarted();
          await released;
          const emission = context.emitMedia?.([{
            type: "image",
            mimeType: "image/png",
            data: "INFLIGHT_PROVIDER_PIXEL_SECRET"
          }]);
          return { attached: emission?.accepted === true };
        }
      }))
    });

    const run = runtime.run({
      id: "inflight-media-agent",
      name: "In-flight media agent",
      instructions: "Inspect once, then finish.",
      model: provider.id,
      tools: ["media_probe"],
      modalities: ["text", "image"],
      sandbox: { mode: "none" }
    }, { input: "Inspect." });
    await started;
    capable = false;
    releaseExecution();
    const output = await run;

    expect(executions).toBe(1);
    expect(output.toolResults[0]).toMatchObject({
      ok: false,
      metadata: {
        mediaAdmissionOmitted: true,
        mediaAdmissionRejectionReason: "provider_unsupported",
        providerToolResultMediaDenied: true
      }
    });
    expect(output.toolResults[0]?.media).toBeUndefined();
    expect(JSON.stringify(output.messages)).not.toContain("INFLIGHT_PROVIDER_PIXEL_SECRET");
  });

  it("rechecks a live capability after pre-action authorization without executing or starting a journal step", async () => {
    let capable = true;
    let executions = 0;
    let turns = 0;
    const provider: ModelProvider = {
      id: "preaction-media-downgrade",
      supports: ["text", "image"],
      get toolResultMedia() { return capable ? ["image"] as const : [] as const; },
      async generate() {
        turns += 1;
        return turns === 1
          ? { content: "Inspecting.", toolCalls: [{ id: "view-race", name: "media_probe", arguments: {} }] }
          : { content: "Stopped safely." };
      }
    };
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "media_probe",
        description: "Return an image.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true, resultMedia: ["image"] },
        execute(_input, context) {
          executions += 1;
          context.emitMedia?.([{ type: "image", mimeType: "image/png", data: "must-not-run" }]);
          return { attached: true };
        }
      })),
      preActionAuthorizer: {
        authorize() {
          capable = false;
          return { allowed: true, leaseId: "downgrade-race" };
        }
      },
      journal: { store: journal, runId: "media-downgrade-journal" },
      trace
    });

    const output = await runtime.run({
      id: "preaction-media-agent",
      name: "Preaction media agent",
      instructions: "Inspect once.",
      model: provider.id,
      tools: ["media_probe"],
      modalities: ["text", "image"],
      sandbox: { mode: "none" }
    }, { input: "Inspect." });

    expect(executions).toBe(0);
    expect(output.toolResults[0]).toMatchObject({
      ok: false,
      metadata: { providerToolResultMediaDenied: true }
    });
    expect(await journal.list({ taskId: "media-downgrade-journal" })).toEqual([]);
    expect(trace.events.filter((event) => event.kind === "tool.started" && event.data.callId === "view-race")).toHaveLength(0);
    expect(trace.events.filter((event) =>
      event.kind === "tool.finished" &&
      event.data.callId === "view-race" &&
      event.data.providerToolResultMediaDenied === true
    )).toHaveLength(1);
  });

  it("rechecks after tool.started without journaling required read-only media and resumes safely", async () => {
    let capable = true;
    let downgradeOnFirstStart = true;
    let executions = 0;
    const provider: ModelProvider = {
      id: "journal-media-downgrade",
      supports: ["text", "image"],
      get toolResultMedia() { return capable ? ["image"] as const : undefined; },
      async generate(request) {
        const alreadyCalled = request.messages.some(
          (message) => message.role === "assistant" && message.toolCalls?.some((call) => call.name === "media_probe")
        );
        return alreadyCalled
          ? { content: "Finished." }
          : { content: "Inspecting.", toolCalls: [{ id: "journal-race", name: "media_probe", arguments: {} }] };
      }
    };
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const trace = new InMemoryTraceSink();
    const raceTrace = {
      async record(event: TraceEvent) {
        await trace.record(event);
        if (event.kind === "tool.started" && downgradeOnFirstStart) {
          downgradeOnFirstStart = false;
          capable = false;
        }
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "media_probe",
        description: "Return an image.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true, resultMedia: ["image"] },
        execute(_input, context) {
          executions += 1;
          context.emitMedia?.([{ type: "image", mimeType: "image/png", data: "resumed-pixels" }]);
          return { attached: true };
        }
      })),
      journal: { store: journal, runId: "journal-media-race-run" },
      trace: raceTrace
    });
    const mediaAgent: AgentSpec = {
      id: "journal-media-agent",
      name: "Journal media agent",
      instructions: "Inspect once.",
      model: provider.id,
      tools: ["media_probe"],
      modalities: ["text", "image"],
      sandbox: { mode: "none" }
    };

    const denied = await runtime.run(mediaAgent, { input: "Inspect." });
    expect(executions).toBe(0);
    expect(denied.toolResults[0]?.metadata?.providerToolResultMediaDenied).toBe(true);
    expect(await journal.list({ taskId: "journal-media-race-run" })).toEqual([]);
    expect(trace.events.filter((event) =>
      event.kind === "tool.finished" && event.data.callId === "journal-race"
    )).toHaveLength(1);

    capable = true;
    const resumed = await runtime.run(mediaAgent, { input: "Inspect." });
    expect(executions).toBe(1);
    expect(resumed.toolResults[0]?.ok).toBe(true);
    expect(resumed.toolResults[0]?.media).toHaveLength(1);
    expect(await journal.list({ taskId: "journal-media-race-run" })).toEqual([]);
    expect(trace.events.filter((event) => event.kind === "tool.journal_media_bypassed")).toHaveLength(2);
  });

  it("buffers onToolResult messages until all sibling tool results are in history", async () => {
    const state = { inFlight: 0, maxObserved: 0, entryOrder: [] as string[] };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("callback-message-batch", [
          { id: "t1", name: "read_probe", arguments: { tag: "a" } },
          { id: "t2", name: "read_probe", arguments: { tag: "b" } }
        ])
      ),
      tools: concurrencyProbeTools(state),
      toolConcurrency: 2
    });
    const callbackOrder: string[] = [];

    const output = await runtime.run(
      probeAgent("callback-message-batch"),
      { input: "go" },
      {
        onToolResult: (result) => {
          callbackOrder.push(result.id);
          if (result.id === "t1") {
            return [
              { role: "user", content: "Steer after the first result." },
              { role: "developer", content: "Control after the first result." }
            ] as const;
          }
          return { role: "user", content: "Steer after the second result." } as const;
        }
      }
    );

    expect(callbackOrder).toEqual(["t1", "t2"]);
    const assistantIndex = output.messages.findIndex(
      (message) => message.role === "assistant" && message.toolCalls?.length === 2
    );
    expect(assistantIndex).toBeGreaterThanOrEqual(0);
    const roundMessages = output.messages.slice(assistantIndex, assistantIndex + 6);
    expect(roundMessages.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "tool",
      "user",
      "developer",
      "user"
    ]);
    expect(roundMessages.filter((message) => message.role === "tool").map((message) => message.toolCallId)).toEqual([
      "t1",
      "t2"
    ]);
    expect(roundMessages.slice(3).map((message) => message.content)).toEqual([
      "Steer after the first result.",
      "Control after the first result.",
      "Steer after the second result."
    ]);
  });

  it("finalizes from an ordered tool-result directive after every sibling result is committed", async () => {
    class HookFinalizationProvider implements ModelProvider {
      readonly id = "hook-finalization-batch";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1
          ? {
              content: "Inspecting both sources.",
              toolCalls: [
                { id: "t1", name: "read_probe", arguments: { tag: "a" } },
                { id: "t2", name: "read_probe", arguments: { tag: "b" } }
              ]
            }
          : { content: "Final answer from the committed evidence." };
      }
    }

    const provider = new HookFinalizationProvider();
    const state = { inFlight: 0, maxObserved: 0, entryOrder: [] as string[] };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: concurrencyProbeTools(state),
      toolConcurrency: 2,
      unboundedTurns: true
    });
    const observed: string[] = [];

    const output = await runtime.run(probeAgent(provider.id), { input: "go" }, {
      onToolResult: (result, context) => {
        observed.push(`${context.call.id}:${result.id}:${context.turn}`);
        return context.call.id === "t1"
          ? {
              action: "finalize" as const,
              reason: "evidence_ready",
              messages: { role: "user" as const, content: "Compose from the evidence now." }
            }
          : {
              action: "continue" as const,
              messages: { role: "developer" as const, content: "Second result is also committed." }
            };
      }
    });

    expect(observed).toEqual(["t1:t1:0", "t2:t2:0"]);
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.toolChoice).toBe("none");
    expect(provider.requests[1]?.messages.filter(
      (message) => message.role === "system" && String(message.content).includes("FINAL RESPONSE REQUIRED")
    )).toHaveLength(1);
    const assistantIndex = output.messages.findIndex(
      (message) => message.role === "assistant" && message.toolCalls?.length === 2
    );
    expect(output.messages.slice(assistantIndex, assistantIndex + 5).map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "tool",
      "user",
      "developer"
    ]);
    expect(output.content).toBe("Final answer from the committed evidence.");
  });

  it("serializes read-only tools marked with order-sensitive execution metadata", async () => {
    const state = { inFlight: 0, maxObserved: 0, entryOrder: [] as string[] };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("ordered-read-batch", [
          { id: "t1", name: "ordered_read_probe", arguments: { tag: "a" } },
          { id: "t2", name: "ordered_read_probe", arguments: { tag: "b" } },
          { id: "t3", name: "ordered_read_probe", arguments: { tag: "c" } }
        ])
      ),
      tools: concurrencyProbeTools(state),
      toolConcurrency: 8
    });

    const output = await runtime.run(
      { ...probeAgent("ordered-read-batch"), tools: ["ordered_read_probe"] },
      { input: "go" }
    );

    expect(state.maxObserved).toBe(1);
    expect(state.entryOrder).toEqual(["a", "b", "c"]);
    expect(output.toolResults.map((r) => (r.content as { tag: string }).tag)).toEqual(["a", "b", "c"]);
  });

  it("lets a per-agent toolConcurrency override the runtime default (the agent author opts into fan-out)", async () => {
    const state = { inFlight: 0, maxObserved: 0, entryOrder: [] as string[] };
    // Runtime default is 1 (unset) — the AGENT declares the fan-out, so authors need not own runtime
    // construction to use it.
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("agent-par-batch", [
          { id: "t1", name: "read_probe", arguments: { tag: "a" } },
          { id: "t2", name: "read_probe", arguments: { tag: "b" } }
        ])
      ),
      tools: concurrencyProbeTools(state)
    });

    const output = await runtime.run({ ...probeAgent("agent-par-batch"), toolConcurrency: 2 }, { input: "go" });

    expect(state.maxObserved).toBe(2); // the agent's override took effect despite the runtime default of 1
    expect(output.toolResults.map((r) => (r.content as { tag: string }).tag)).toEqual(["a", "b"]);
  });

  it("NEVER fans out non-read-only (mutating) tool calls, even at high toolConcurrency (safety barrier)", async () => {
    const state = { inFlight: 0, maxObserved: 0, entryOrder: [] as string[] };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new FixedToolBatchProvider("write-batch", [
          { id: "t1", name: "write_probe", arguments: { tag: "a" } },
          { id: "t2", name: "write_probe", arguments: { tag: "b" } },
          { id: "t3", name: "write_probe", arguments: { tag: "c" } }
        ])
      ),
      tools: concurrencyProbeTools(state),
      toolConcurrency: 8 // even with a generous ceiling, mutating tools must run one at a time
    });

    const output = await runtime.run(
      { ...probeAgent("write-batch"), tools: ["write_probe"], toolConcurrency: 8 },
      { input: "go" }
    );

    expect(state.maxObserved).toBe(1); // serialized — effect ordering preserved
    expect(state.entryOrder).toEqual(["a", "b", "c"]);
    expect(output.toolResults.map((r) => (r.content as { tag: string }).tag)).toEqual(["a", "b", "c"]);
  });

  const emptyToolRegistry = () =>
    new ToolRegistry().register(
      defineTool({
        name: "empty_probe",
        description: "A read-only lookup that returns nothing — a context-rot trigger.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true },
        execute: () => []
      })
    );
  const rotAgent: AgentSpec = {
    id: "agent_rot",
    name: "Rot Agent",
    instructions: "Look things up.",
    model: "rot-batch",
    tools: ["empty_probe"],
    sandbox: { mode: "none" }
  };

  it("HALTS the run and surfaces a signal when a context-rot detector flags an empty tool result", async () => {
    const provider = new FixedToolBatchProvider("rot-batch", [{ id: "t1", name: "empty_probe", arguments: {} }]);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: emptyToolRegistry(),
      trace,
      rotDetector: createContextRotDetector({ interactive: false })
    });

    const output = await runtime.run(rotAgent, { input: "go" });

    expect(output.contextRot?.length).toBe(1);
    expect(output.contextRot?.[0]?.kind).toBe("empty_result_consumed");
    expect(output.contextRot?.[0]?.disposition).toBe("halt_needs_review");
    expect(trace.events.map((e) => e.kind)).toContain("context.rot.detected");
    // The loop halted on turn 1 — the model's turn-2 "Done." was never produced.
    expect(output.content).toBe("Working.");
  });

  it("is byte-identical OFF: no detector ⇒ the run continues past the empty result with no contextRot", async () => {
    const provider = new FixedToolBatchProvider("rot-batch", [{ id: "t1", name: "empty_probe", arguments: {} }]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: emptyToolRegistry()
      // no rotDetector
    });

    const output = await runtime.run(rotAgent, { input: "go" });

    expect(output.contextRot).toBeUndefined();
    expect(output.content).toBe("Done."); // reached turn 2 normally
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Memory write-gate (omega-memory-write-gate/v0)
// ──────────────────────────────────────────────────────────────────────────────
describe("memory write-gate (omega-memory-write-gate/v0)", () => {
  // A provider that calls one tool (the "remember_fact" tool, which calls context.remember).
  class RememberingProvider implements ModelProvider {
    readonly id = "remembering-model";
    readonly supports = ["text"] as const;
    private turn = 0;

    async generate(): Promise<ModelResponse> {
      this.turn += 1;
      if (this.turn === 1) {
        return {
          content: "Saving fact.",
          toolCalls: [{ id: "c1", name: "remember_fact", arguments: {} }]
        };
      }
      return { content: "Done." };
    }
  }

  /**
   * Build a tool that calls `context.remember` with a fixed content string so the test
   * can assert on what was (or was not) persisted.
   */
  const makeRememberTool = (content: string) =>
    defineTool({
      name: "remember_fact",
      description: "Saves a fact to memory.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: false },
      async execute(_input, context) {
        await context.remember({
          scope: "agent",
          agentId: context.agent.id,
          content,
          tags: ["fact"],
          importance: 0.8
        });
        return { ok: true };
      }
    });

  /**
   * Seed the store with two records and a `contradicts` link between them so
   * `createMemoryConflictReview` finds at least one open contradiction.
   * Returns the IDs of the two seeded records.
   */
  async function seedContradiction(store: InMemoryMemoryStore): Promise<[string, string]> {
    // `agentId` is REQUIRED on an agent-scoped record: the write gate refuses one without it, because
    // a record the read path would drop is silent data loss. This fixture predates that rule and was
    // failing inside itself, before its first assertion. The binding is added rather than the rule
    // relaxed — an unbound agent record is not a thing the product can store.
    const a = await store.put({ scope: "agent", agentId: "gate-agent", content: "The sky is blue.", tags: ["sky"], importance: 0.5 });
    const b = await store.put({ scope: "agent", agentId: "gate-agent", content: "The sky is green.", tags: ["sky"], importance: 0.5 });
    await store.createLink({ sourceId: a.id, targetId: b.id, kind: "contradicts", weight: 1 });
    return [a.id, b.id];
  }

  const conflictAgent = (policy: MemoryWriteConflictPolicy): AgentSpec => ({
    id: "gate-agent",
    name: "Gate Agent",
    instructions: "Remember facts.",
    model: "remembering-model",
    tools: ["remember_fact"],
    sandbox: { mode: "none" },
    memoryConflictPolicy: policy
  });

  const noGateAgent: AgentSpec = {
    id: "no-gate-agent",
    name: "No Gate Agent",
    instructions: "Remember facts.",
    model: "remembering-model",
    tools: ["remember_fact"],
    sandbox: { mode: "none" }
    // no memoryConflictPolicy ← DEFAULT-OFF
  };

  it("REJECTS a write and emits memory.write.rejected when the store has unresolved contradictions (strict mode, zero budget)", async () => {
    const store = new InMemoryMemoryStore();
    await seedContradiction(store);

    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new RememberingProvider()),
      tools: new ToolRegistry().register(makeRememberTool("POISONED_FACT")),
      memory: store,
      trace
    });

    // The gate throws inside the tool's remember() call. The tool executor catches the exception
    // and converts it to a failed ToolResult (ok: false) — the run RESOLVES, not rejects.
    const output = await runtime.run(
      conflictAgent({ mode: "strict", maxOpenContradictions: 0 }),
      { input: "save it" }
    );

    // The tool result should be a failure (gate rejected the write).
    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(output.toolResults[0]?.error).toMatch(/Memory write blocked/);

    // The store must NOT contain the poisoned record (the write did not persist).
    const allRecords = await store.list();
    const persisted = allRecords.find((r) => r.content === "POISONED_FACT");
    expect(persisted).toBeUndefined();

    // The trace MUST have a memory.write.rejected event.
    const kinds = trace.events.map((e) => e.kind);
    expect(kinds).toContain("memory.write.rejected");

    // No memory.written for the poisoned content (gate prevented put).
    const writtenEvents = trace.events.filter((e) => e.kind === "memory.written");
    expect(writtenEvents).toHaveLength(0);

    // The rejected event includes the reason and reviewId.
    const rejectedEvent = trace.events.find((e) => e.kind === "memory.write.rejected");
    expect(typeof rejectedEvent?.data.reason).toBe("string");
    expect(typeof rejectedEvent?.data.reviewId).toBe("string");
  });

  it("ADMITS a write and emits memory.write.admitted when the gate passes (review mode — contradictions surface as pending, not blocked)", async () => {
    const store = new InMemoryMemoryStore();
    // Seed contradictions. In "review" mode, unreviewed contradictions produce "pending" gates
    // (status = "review_required"), which is NOT "blocked" — the write is admitted with a warning.
    await seedContradiction(store);

    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new RememberingProvider()),
      tools: new ToolRegistry().register(makeRememberTool("ALLOWED_FACT")),
      memory: store,
      trace
    });

    // mode: "review" ⇒ pending gates ≠ blocked; write is admitted.
    const output = await runtime.run(
      conflictAgent({ mode: "review" }),
      { input: "save it" }
    );

    // Tool result should be a success.
    expect(output.toolResults[0]?.ok).toBe(true);

    // The record MUST be persisted.
    const allRecords = await store.list();
    const persisted = allRecords.find((r) => r.content === "ALLOWED_FACT");
    expect(persisted).toBeDefined();

    // The trace must have memory.write.admitted + memory.written.
    const kinds = trace.events.map((e) => e.kind);
    expect(kinds).toContain("memory.write.admitted");
    expect(kinds).toContain("memory.written");

    // And NOT memory.write.rejected.
    expect(kinds).not.toContain("memory.write.rejected");
  });

  it("DEFAULT-OFF byte-identical: WITHOUT a conflict policy the SAME poisoned write persists exactly as before (no gate, no trace events)", async () => {
    const store = new InMemoryMemoryStore();
    await seedContradiction(store);

    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new RememberingProvider()),
      tools: new ToolRegistry().register(makeRememberTool("POISONED_FACT")),
      memory: store,
      trace
    });

    // No conflict policy ⇒ the gate never runs ⇒ the write SUCCEEDS as before.
    const output = await runtime.run(noGateAgent, { input: "save it" });

    // Record is persisted — same as pre-gate behavior.
    const allRecords = await store.list();
    const persisted = allRecords.find((r) => r.content === "POISONED_FACT");
    expect(persisted).toBeDefined();

    // Neither gate trace kind is emitted.
    const kinds = trace.events.map((e) => e.kind);
    expect(kinds).not.toContain("memory.write.rejected");
    expect(kinds).not.toContain("memory.write.admitted");

    // Normal memory.written IS emitted (byte-identical existing behavior preserved).
    expect(kinds).toContain("memory.written");

    // Run completes normally.
    expect(output.content).toBe("Done.");
    expect(output.memoriesWritten.some((r) => r.content === "POISONED_FACT")).toBe(true);
  });

  // F-070 (MEM-B19): the gate reviews only what the candidate's tenant can see. Before, it listed the WHOLE
  // store, so tenant A's open contradiction blocked tenant B's unrelated write.
  describe("write gate is tenant-scoped", () => {
    class ReplyProvider implements ModelProvider {
      readonly id = "reply-model";
      readonly supports = ["text"] as const;
      async generate(): Promise<ModelResponse> {
        return { content: "noted" };
      }
    }
    const tenantAgent: AgentSpec = {
      id: "tenant-agent",
      name: "Tenant Agent",
      instructions: "Take notes.",
      model: "reply-model",
      sandbox: { mode: "none" },
      memory: { enabled: true, scopes: ["session"], writeUserMessages: true },
      memoryConflictPolicy: { mode: "strict" }
    };

    /** Tenant A owns two user-scoped records linked `contradicts` (an open contradiction). */
    async function storeWithTenantAContradiction(): Promise<InMemoryMemoryStore> {
      const store = new InMemoryMemoryStore();
      const a1 = await store.put({ scope: "user", ownerId: "tenant-a", content: "Tenant A deploy window is Friday.", tags: [], importance: 0.5 });
      const a2 = await store.put({ scope: "user", ownerId: "tenant-a", content: "Tenant A deploy window is Monday.", tags: [], importance: 0.5 });
      await store.createLink({ sourceId: a1.id, targetId: a2.id, kind: "contradicts", weight: 1 });
      return store;
    }

    it("tenant B's write is admitted although tenant A has an open contradiction", async () => {
      const store = await storeWithTenantAContradiction();
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new ReplyProvider()), memory: store, trace });
      const output = await runtime.run(tenantAgent, { input: "Tenant B note: unrelated to A", sessionId: "session-b", userId: "tenant-b" });
      expect(output.memoriesWritten).toHaveLength(1);
      expect(output.memoriesWritten[0]?.ownerId).toBe("tenant-b");
      const kinds = trace.events.map((e) => e.kind);
      expect(kinds).toContain("memory.write.admitted");
      expect(kinds).not.toContain("memory.write.rejected");
    });

    it("tenant A's own write is still blocked by tenant A's open contradiction", async () => {
      const store = await storeWithTenantAContradiction();
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new ReplyProvider()), memory: store, trace });
      const output = await runtime.run(tenantAgent, { input: "Tenant A note", sessionId: "session-a", userId: "tenant-a" });
      expect(output.memoriesWritten).toHaveLength(0);
      expect(trace.events.map((e) => e.kind)).toContain("memory.write.rejected");
    });

    // cap:350: the gate's tenant filter is the tenant-scoped view's predicate, secondary bindings included.
    // Records the run could never recall (same user, bound to another agent) are not this write's conflicts.
    it("a contradiction bound to another agent of the same user does not block this agent's write", async () => {
      const store = new InMemoryMemoryStore();
      const bound = { scope: "user" as const, ownerId: "tenant-a", agentId: "other-agent", tags: [], importance: 0.5 };
      const a1 = await store.put({ ...bound, content: "Tenant A deploy window is Friday." });
      const a2 = await store.put({ ...bound, content: "Tenant A deploy window is Monday." });
      await store.createLink({ sourceId: a1.id, targetId: a2.id, kind: "contradicts", weight: 1 });
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new ReplyProvider()), memory: store, trace });
      const output = await runtime.run(tenantAgent, { input: "Tenant A note", sessionId: "session-a", userId: "tenant-a" });
      expect(output.memoriesWritten).toHaveLength(1);
      expect(trace.events.map((e) => e.kind)).toContain("memory.write.admitted");
    });
  });

  // W-025: per-run OpenAPI credentials travel in RunInput.metadata (`openApiCredentials`, or under
  // `omega`) so the OpenAPI importer can authenticate a call. The runtime copied that metadata
  // verbatim into every ModelRequest, handing the secret to the model provider. The model request now
  // carries a copy without those keys; the tool context keeps the full metadata.
  describe("run-scoped OpenAPI credentials stay out of the model request", () => {
    class RecordingToolProvider implements ModelProvider {
      readonly id = "recording-openapi-model";
      readonly supports = ["text"] as const;
      readonly seen: Array<ModelRequest["metadata"]> = [];
      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.seen.push(request.metadata);
        if (this.seen.length === 1) {
          return { content: "Checking.", toolCalls: [{ id: "call_status", name: "api_getStatus", arguments: {} }] };
        }
        return { content: "Status is ok." };
      }
    }
    const statusApi = {
      openapi: "3.1.0",
      info: { title: "Status API", version: "1" },
      servers: [{ url: "https://status.example.test" }],
      security: [{ bearerAuth: [] }],
      components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
      paths: { "/status": { get: { operationId: "getStatus", responses: { "200": { description: "ok" } } } } }
    };

    it.each([
      { where: "top level", metadata: { traceTag: "keep-me", openApiCredentials: { bearerAuth: { value: "run-secret-1" } } }, token: "run-secret-1" },
      { where: "under omega", metadata: { traceTag: "keep-me", omega: { lane: "keep-me-too", openApiCredentials: { bearerAuth: { value: "run-secret-2" } } } }, token: "run-secret-2" }
    ])("strips openApiCredentials ($where) from every ModelRequest while the tool still authenticates", async ({ metadata, token }) => {
      const authorizations: Array<string | null> = [];
      const fetchStub = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        authorizations.push(new Headers(init?.headers).get("authorization"));
        return new Response(JSON.stringify({ status: "ok" }), { status: 200, headers: { "content-type": "application/json" } });
      };
      const tools = new ToolRegistry();
      for (const tool of importOpenApiTools(statusApi, { namePrefix: "api_", fetch: fetchStub as typeof fetch })) {
        tools.register(tool);
      }
      const provider = new RecordingToolProvider();
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools });
      const agent: AgentSpec = {
        id: "openapi-agent",
        name: "OpenAPI Agent",
        instructions: "Check the status.",
        model: provider.id,
        sandbox: { mode: "none" },
        tools: ["api_getStatus"]
      };
      const output = await runtime.run(agent, { input: "Is the service up?", sessionId: "openapi-creds", metadata });

      expect(output.content).toBe("Status is ok.");
      // The tool resolved the run credential from the full metadata.
      expect(authorizations).toEqual([`Bearer ${token}`]);
      // No model request carried the secret, at either location; the other metadata survived.
      expect(provider.seen).toHaveLength(2);
      for (const seen of provider.seen) {
        expect(JSON.stringify(seen)).not.toContain(token);
        expect(seen).not.toHaveProperty("openApiCredentials");
        expect(seen?.traceTag).toBe("keep-me");
        if ("omega" in metadata) {
          expect(seen?.omega).toEqual({ lane: "keep-me-too" });
        }
      }
      // The caller's own metadata object was not mutated by the strip.
      expect(JSON.stringify(metadata)).toContain(token);
    });
  });

  // W-021: `memory.enabled: false` switched recall off but the automatic conversation writes followed
  // only writeUserMessages / writeAssistantMessages, so a policy that says memory is off still stored
  // both turns. `enabled` now gates the writes too.
  describe("memory.enabled gates the automatic conversation writes", () => {
    class NotedProvider implements ModelProvider {
      readonly id = "noted-model";
      readonly supports = ["text"] as const;
      async generate(): Promise<ModelResponse> {
        return { content: "Noted." };
      }
    }
    const withMemory = (enabled: boolean): AgentSpec => ({
      id: "memory-off-agent",
      name: "Memory Off Agent",
      instructions: "Take notes.",
      model: "noted-model",
      sandbox: { mode: "none" },
      memory: { enabled, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true }
    });

    it("enabled: false with both write flags stores nothing", async () => {
      const store = new InMemoryMemoryStore();
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new NotedProvider()), memory: store });
      const output = await runtime.run(withMemory(false), { input: "My seat is 14C.", sessionId: "trip-1" });
      expect(output.content).toBe("Noted.");
      expect(output.memoriesWritten).toEqual([]);
      expect(await store.list()).toEqual([]);
    });

    it("enabled: true with both write flags still stores both turns", async () => {
      const store = new InMemoryMemoryStore();
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new NotedProvider()), memory: store });
      const output = await runtime.run(withMemory(true), { input: "My seat is 14C.", sessionId: "trip-1" });
      expect(output.memoriesWritten.map((record) => record.content)).toEqual(["My seat is 14C.", "Noted."]);
      expect((await store.list()).map((record) => record.content).sort()).toEqual(["My seat is 14C.", "Noted."]);
    });
  });

  // ── Journal / crash-resume tests ───────────────────────────────────────────────────────────────

  it("journal: records a started+succeeded journal step for each tool call when a journal is configured", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const stableRunId = "stable-run-journal-test";

    // Tool that always succeeds and returns a known value.
    const toolBody = defineTool({
      name: "probe",
      description: "A probe tool.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ probed: true })
    });

    class SingleProbeProvider implements ModelProvider {
      readonly id = "single-probe";
      readonly supports = ["text"] as const;
      private turn = 0;
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Probing.", toolCalls: [{ id: "call-probe-1", name: "probe", arguments: {} }] };
        }
        return { content: "Probed." };
      }
    }

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleProbeProvider()),
      tools: new ToolRegistry().register(toolBody),
      journal: { store: journal, runId: stableRunId }
    });

    const probeAgent: AgentSpec = {
      id: "probe-agent",
      name: "Probe",
      instructions: "Probe.",
      model: "single-probe",
      tools: ["probe"]
    };

    await runtime.run(probeAgent, { input: "go" });

    // The journal key is derived from tool content and the run's ids (none here), not the provider-generated call id.
    const records = await journal.list({ taskId: stableRunId, epochId: "runtime" });
    expect(records).toHaveLength(1);
    expect(records[0]?.stepId).toMatch(/^tool-[a-f0-9]{64}-1$/);
    const expectedKey = runtimeToolJournalIdempotencyKey({
      taskId: stableRunId,
      epochId: "runtime",
      stepId: records[0]!.stepId
    }, {});
    const record = await journal.get(expectedKey);
    expect(record).toBeDefined();
    expect(record?.status).toBe("succeeded");
    expect(record?.stepKind).toBe("activity");
    expect(record?.input).toMatchObject({ name: "probe", arguments: {} });
  });

  it("journal RESUME: a second run with the SAME run id does NOT re-fire a tool whose step already succeeded (zero-refire, emits tool.replayed)", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const stableRunId = "stable-run-resume-test";

    let execCount = 0;
    const probeTool = defineTool({
      name: "probe",
      description: "A probe.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        execCount += 1;
        return { probed: true, seq: execCount };
      }
    });

    class DeterministicProvider implements ModelProvider {
      readonly id = "det-provider";
      readonly supports = ["text"] as const;
      private turn = 0;
      constructor(private readonly providerCallId: string) {}
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Probing.", toolCalls: [{ id: this.providerCallId, name: "probe", arguments: {} }] };
        }
        return { content: "Done." };
      }
    }

    const probeAgent: AgentSpec = {
      id: "probe-agent-resume",
      name: "ProbeResume",
      instructions: "Probe.",
      model: "det-provider",
      tools: ["probe"]
    };
    const trace = new InMemoryTraceSink();

    let runtimeAttempt = 0;
    const makeRuntime = (): OmegaRuntime => {
      runtimeAttempt += 1;
      return new OmegaRuntime({
        providers: new ProviderRegistry().register(new DeterministicProvider(`provider-call-attempt-${runtimeAttempt}`)),
        tools: new ToolRegistry().register(probeTool),
        journal: { store: journal, runId: stableRunId },
        trace
      });
    };

    // Run 1: tool executes once, journaled as succeeded.
    const run1 = await makeRuntime().run(probeAgent, { input: "go" });
    expect(execCount).toBe(1);
    expect(run1.toolResults[0]?.ok).toBe(true);
    const originalJournalStepId = run1.toolResults[0]?.metadata?.journalStepId;
    expect(originalJournalStepId).toMatch(/^tool-[a-f0-9]{64}-1$/);

    // Run 2: SAME journal store + SAME runId, but a DIFFERENT provider call id. Content identity
    // still finds the succeeded step, so the tool body MUST NOT run.
    const run2 = await makeRuntime().run(probeAgent, { input: "go" });

    // ZERO additional executions: the replayed result came from the journal, not the tool body.
    expect(execCount).toBe(1);

    // The replayed result is still surfaced as a succeeded tool result.
    expect(run2.toolResults[0]?.ok).toBe(true);
    expect(run2.toolResults[0]?.metadata?.replayed).toBe(true);
    expect(run2.toolResults[0]?.metadata?.journalStepId).toBe(originalJournalStepId);

    // A tool.replayed trace event was emitted on the second run.
    const replayEvents = trace.events.filter((e) => e.kind === "tool.replayed");
    expect(replayEvents.length).toBeGreaterThanOrEqual(1);
    expect(replayEvents[0]?.data.name).toBe("probe");
    expect(replayEvents[0]?.data.callId).toBe("provider-call-attempt-2");
  });

  it("journal media: re-executes required read-only tools so every resume receives real media", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const trace = new InMemoryTraceSink();
    let executions = 0;
    let attempt = 0;
    const mediaTool = defineTool({
      name: "journal_view_image",
      description: "Read and return image pixels.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, resultMedia: ["image"] },
      execute(_input, context) {
        executions += 1;
        context.emitMedia?.([{
          type: "image",
          mimeType: "image/png",
          data: `am91cm5hbC1waXhlbHMt${executions}`
        }]);
        return { attached: true, execution: executions };
      }
    });
    class RequiredMediaProvider implements ModelProvider {
      readonly id = "journal-required-media-provider";
      readonly supports = ["text", "image"] as const;
      readonly toolResultMedia = ["image"] as const;
      private turn = 0;
      constructor(private readonly callId: string) {}
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        return this.turn === 1
          ? { content: "Inspecting.", toolCalls: [{ id: this.callId, name: "journal_view_image", arguments: {} }] }
          : { content: "Pixels received." };
      }
    }
    const mediaAgent: AgentSpec = {
      id: "journal-required-media-agent",
      name: "Journal required media",
      instructions: "Inspect the image.",
      model: "journal-required-media-provider",
      tools: ["journal_view_image"],
      modalities: ["text", "image"]
    };
    const run = () => new OmegaRuntime({
      providers: new ProviderRegistry().register(new RequiredMediaProvider(`required-media-${++attempt}`)),
      tools: new ToolRegistry().register(mediaTool),
      journal: { store: journal, runId: "journal-required-media-run" },
      trace
    }).run(mediaAgent, { input: "Inspect." });

    const first = await run();
    expect(await journal.list({ taskId: "journal-required-media-run" })).toEqual([]);

    // Defensive legacy case: even an old indeterminate row cannot make a declared read-only media
    // tool replay JSON without pixels or block the safe physical read.
    const legacyIdentity = new RuntimeToolJournalSequencer().identify({
      id: "legacy-provider-call",
      name: "journal_view_image",
      arguments: {}
    });
    await journal.save({
      taskId: "journal-required-media-run",
      epochId: "runtime",
      stepId: legacyIdentity.stepId,
      idempotencyKey: omegaDurableTaskStepIdempotencyKey({
        taskId: "journal-required-media-run",
        epochId: "runtime",
        stepId: legacyIdentity.stepId
      }),
      stepKind: "activity",
      status: "started",
      input: legacyIdentity.input,
      metadata: legacyIdentity.metadata
    });
    const resumed = await run();

    expect(executions).toBe(2);
    expect(first.toolResults[0]?.media).toHaveLength(1);
    expect(resumed.toolResults[0]?.media).toHaveLength(1);
    expect(resumed.toolResults[0]?.metadata?.replayed).not.toBe(true);
    expect(await journal.list({ taskId: "journal-required-media-run" })).toEqual([
      expect.objectContaining({ status: "started", stepId: legacyIdentity.stepId })
    ]);
    expect(trace.events.filter((event) =>
      event.kind === "tool.journal_media_bypassed" && event.data.reason === "required_result_media"
    )).toHaveLength(2);
  });

  it("journal media: blocks required non-read-only tools before their first side effect", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let executions = 0;
    let turn = 0;
    const provider: ModelProvider = {
      id: "journal-mutating-media-provider",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      async generate() {
        turn += 1;
        return turn === 1
          ? { content: "Capturing.", toolCalls: [{ id: "mutating-media", name: "mutating_media", arguments: {} }] }
          : { content: "Stopped safely." };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "mutating_media",
        description: "Mutate state and return required media.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: false, resultMedia: ["image"] },
        execute(_input, context) {
          executions += 1;
          context.emitMedia?.([{ type: "image", mimeType: "image/png", data: "bmV2ZXItcnVu" }]);
          return { mutated: true };
        }
      })),
      journal: { store: journal, runId: "journal-mutating-media-run" }
    });

    const output = await runtime.run({
      id: "journal-mutating-media-agent",
      name: "Journal mutating media",
      instructions: "Capture once.",
      model: provider.id,
      tools: ["mutating_media"],
      modalities: ["text", "image"]
    }, { input: "Capture." });

    expect(executions).toBe(0);
    expect(output.toolResults[0]).toMatchObject({
      ok: false,
      metadata: {
        journalReplayBlocked: true,
        toolResultMediaNonReplayable: true,
        journalMediaSource: "required_result_media"
      }
    });
    expect(await journal.list({ taskId: "journal-mutating-media-run" })).toEqual([]);
  });

  it("journal media: marks optional media as unpersisted and truthfully re-executes a read after downgrade", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const trace = new InMemoryTraceSink();
    let capable = true;
    let executions = 0;
    let attempt = 0;
    const optionalMediaTool = defineTool({
      name: "journal_optional_screenshot",
      description: "Return useful text and an optional screenshot.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true },
      execute(_input, context) {
        executions += 1;
        const emission = context.emitMedia?.([{
          type: "image",
          mimeType: "image/png",
          data: `b3B0aW9uYWwtam91cm5hbC0=${executions}`
        }]);
        return {
          usefulText: "page remains readable",
          mediaAccepted: emission?.accepted === true,
          omissionReason: emission?.accepted === false ? emission.reason : null
        };
      }
    });
    class OptionalMediaProvider implements ModelProvider {
      readonly id = "journal-optional-media-provider";
      readonly supports = ["text", "image"] as const;
      get toolResultMedia() { return capable ? ["image"] as const : undefined; }
      private turn = 0;
      constructor(private readonly callId: string) {}
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        return this.turn === 1
          ? { content: "Reading.", toolCalls: [{ id: this.callId, name: "journal_optional_screenshot", arguments: {} }] }
          : { content: "Continued from text." };
      }
    }
    const optionalAgent: AgentSpec = {
      id: "journal-optional-media-agent",
      name: "Journal optional media",
      instructions: "Use the page text.",
      model: "journal-optional-media-provider",
      tools: ["journal_optional_screenshot"],
      modalities: ["text", "image"]
    };
    const run = () => new OmegaRuntime({
      providers: new ProviderRegistry().register(new OptionalMediaProvider(`optional-media-${++attempt}`)),
      tools: new ToolRegistry().register(optionalMediaTool),
      journal: { store: journal, runId: "journal-optional-media-run" },
      trace
    }).run(optionalAgent, { input: "Read." });

    const first = await run();
    expect(first.toolResults[0]).toMatchObject({
      ok: true,
      content: { mediaAccepted: true },
      metadata: { toolResultMediaNotPersisted: true }
    });
    expect(first.toolResults[0]?.media).toHaveLength(1);
    expect((await journal.list({ taskId: "journal-optional-media-run" }))[0]?.metadata)
      .toMatchObject({ toolResultMediaNotPersisted: true });

    capable = false;
    const resumed = await run();
    expect(executions).toBe(2);
    expect(resumed.toolResults[0]).toMatchObject({
      ok: true,
      content: {
        usefulText: "page remains readable",
        mediaAccepted: false,
        omissionReason: "provider_unsupported"
      },
      metadata: { mediaAdmissionOmissionReason: "provider_unsupported" }
    });
    expect(resumed.toolResults[0]?.media).toBeUndefined();
    expect(resumed.toolResults[0]?.metadata?.replayed).not.toBe(true);
    expect(trace.events.some((event) =>
      event.kind === "tool.journal_media_bypassed" && event.data.reason === "prior_media_not_persisted"
    )).toBe(true);
  });

  it("journal media: never replays or re-fires a non-read-only tool whose optional media was not persisted", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let executions = 0;
    let attempt = 0;
    const tool = defineTool({
      name: "journal_mutating_optional_media",
      description: "Mutate once and return an optional receipt image.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: false },
      execute(_input, context) {
        executions += 1;
        context.emitMedia?.([{
          type: "image",
          mimeType: "image/png",
          data: "bXV0YXRpbmctb3B0aW9uYWwtbWVkaWE="
        }]);
        return { mutated: true };
      }
    });
    const makeProvider = (): ModelProvider => {
      let turn = 0;
      const callId = `mutating-optional-${++attempt}`;
      return {
        id: "journal-mutating-optional-provider",
        supports: ["text", "image"],
        toolResultMedia: ["image"],
        async generate() {
          turn += 1;
          return turn === 1
            ? {
                content: "Mutating.",
                toolCalls: [{ id: callId, name: "journal_mutating_optional_media", arguments: {} }]
              }
            : { content: "Finished." };
        }
      };
    };
    const agent: AgentSpec = {
      id: "journal-mutating-optional-agent",
      name: "Journal mutating optional",
      instructions: "Apply once.",
      model: "journal-mutating-optional-provider",
      tools: ["journal_mutating_optional_media"],
      modalities: ["text", "image"]
    };
    const run = () => new OmegaRuntime({
      providers: new ProviderRegistry().register(makeProvider()),
      tools: new ToolRegistry().register(tool),
      journal: { store: journal, runId: "journal-mutating-optional-run" }
    }).run(agent, { input: "Apply." });

    const first = await run();
    expect(first.toolResults[0]).toMatchObject({
      ok: true,
      metadata: { toolResultMediaNotPersisted: true }
    });
    expect(executions).toBe(1);

    const resumed = await run();
    expect(executions).toBe(1);
    expect(resumed.toolResults[0]).toMatchObject({
      ok: false,
      metadata: {
        journalReplayBlocked: true,
        toolResultMediaNonReplayable: true,
        journalMediaSource: "prior_media_not_persisted"
      }
    });
    expect((await journal.list({ taskId: "journal-mutating-optional-run" }))[0]?.metadata)
      .toMatchObject({ toolResultMediaNotPersisted: true });
  });

  it("journal RESUME: an indeterminate started step fails closed instead of re-firing its effect", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const stableRunId = "stable-run-indeterminate-test";
    let releaseFirst!: () => void;
    const firstExecutionGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let execCount = 0;

    const probeTool = defineTool({
      name: "probe",
      description: "A probe with an externally visible effect.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        execCount += 1;
        if (execCount === 1) await firstExecutionGate;
        return { probed: true, seq: execCount };
      }
    });
    class DeterministicProvider implements ModelProvider {
      readonly id = "indeterminate-provider";
      readonly supports = ["text"] as const;
      private turn = 0;
      constructor(private readonly providerCallId: string) {}
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Probing.", toolCalls: [{ id: this.providerCallId, name: "probe", arguments: {} }] };
        }
        return { content: "Done." };
      }
    }
    const agent: AgentSpec = {
      id: "indeterminate-agent",
      name: "Indeterminate",
      instructions: "Probe once.",
      model: "indeterminate-provider",
      tools: ["probe"]
    };
    let attempt = 0;
    const makeRuntime = () => new OmegaRuntime({
      providers: new ProviderRegistry().register(new DeterministicProvider(`provider-call-${++attempt}`)),
      tools: new ToolRegistry().register(probeTool),
      journal: { store: journal, runId: stableRunId }
    });

    const firstRun = makeRuntime().run(agent, { input: "go" });
    let started = false;
    for (let poll = 0; poll < 100; poll += 1) {
      started = (await journal.list({ taskId: stableRunId, status: "started" })).length === 1;
      if (started) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(started).toBe(true);

    let retryError: unknown;
    try {
      await makeRuntime().run(agent, { input: "go" });
    } catch (error) {
      retryError = error;
    } finally {
      releaseFirst();
    }
    await firstRun;

    // The first run is still executing, so the duplicate delivery is refused as a run in progress
    // before it can reach the step; the effect still fires exactly once.
    expect(isOmegaRunInProgressError(retryError)).toBe(true);
    expect((retryError as Error).message).toContain("already in progress");
    expect(execCount).toBe(1);
  });

  it("journal RESUME: a started step whose owning run is gone fails closed as indeterminate", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const stableRunId = "stable-run-indeterminate-orphan-test";
    let releaseFirst!: () => void;
    const firstExecutionGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let execCount = 0;

    const probeTool = defineTool({
      name: "probe",
      description: "A probe with an externally visible effect.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        execCount += 1;
        if (execCount === 1) await firstExecutionGate;
        return { probed: true, seq: execCount };
      }
    });
    class DeterministicProvider implements ModelProvider {
      readonly id = "indeterminate-provider";
      readonly supports = ["text"] as const;
      private turn = 0;
      constructor(private readonly providerCallId: string) {}
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Probing.", toolCalls: [{ id: this.providerCallId, name: "probe", arguments: {} }] };
        }
        return { content: "Done." };
      }
    }
    const agent: AgentSpec = {
      id: "indeterminate-agent",
      name: "Indeterminate",
      instructions: "Probe once.",
      model: "indeterminate-provider",
      tools: ["probe"]
    };
    let attempt = 0;
    const makeRuntime = (store: InMemoryOmegaDurableTaskJournalStore) => new OmegaRuntime({
      providers: new ProviderRegistry().register(new DeterministicProvider(`provider-call-${++attempt}`)),
      tools: new ToolRegistry().register(probeTool),
      journal: { store, runId: stableRunId }
    });

    const firstRun = makeRuntime(journal).run(agent, { input: "go" });
    let started = false;
    for (let poll = 0; poll < 100; poll += 1) {
      started = (await journal.list({ taskId: stableRunId, status: "started" })).length === 1;
      if (started) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(started).toBe(true);

    // A second store handle over the same records stands in for a fresh process resuming after the
    // owner crashed: no active run is registered for it, so only the started record is visible.
    const resumedView = new Proxy(journal, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
    let retryError: unknown;
    try {
      await makeRuntime(resumedView).run(agent, { input: "go" });
    } catch (error) {
      retryError = error;
    } finally {
      releaseFirst();
    }
    await firstRun;

    expect(retryError).toBeInstanceOf(Error);
    expect(isOmegaRunInProgressError(retryError)).toBe(false);
    expect((retryError as Error).message).toContain("external effect is indeterminate");
    expect(execCount).toBe(1);
  });

  it("journal: positional call ids reused across tool rounds do not collide", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const observed: string[] = [];
    const probeTool = defineTool({
      name: "probe",
      description: "Record a value.",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
      execute: async (input) => {
        const value = String(input.value);
        observed.push(value);
        return { value };
      }
    });
    class ReusedCallIdProvider implements ModelProvider {
      readonly id = "reused-call-id-provider";
      readonly supports = ["text"] as const;
      private turn = 0;
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        if (this.turn === 1) return { content: "First.", toolCalls: [{ id: "call_0", name: "probe", arguments: { value: "first" } }] };
        if (this.turn === 2) return { content: "Second.", toolCalls: [{ id: "call_0", name: "probe", arguments: { value: "second" } }] };
        return { content: "Done." };
      }
    }
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new ReusedCallIdProvider()),
      tools: new ToolRegistry().register(probeTool),
      journal: { store: journal, runId: "reused-call-id-run" }
    });
    const probeAgent: AgentSpec = {
      id: "reused-call-id-agent",
      name: "ReusedCallId",
      instructions: "Run both probes.",
      model: "reused-call-id-provider",
      tools: ["probe"]
    };

    const output = await runtime.run(probeAgent, { input: "go" });

    expect(observed).toEqual(["first", "second"]);
    expect(output.toolResults.map((result) => result.content)).toEqual([{ value: "first" }, { value: "second" }]);
    expect(await journal.list({ taskId: "reused-call-id-run", status: "succeeded" })).toHaveLength(2);
  });

  it("journal: repeated identical calls receive separate checkpoints and both replay", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let executions = 0;
    const probeTool = defineTool({
      name: "probe",
      description: "Count execution.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ execution: ++executions })
    });
    class RepeatedProvider implements ModelProvider {
      readonly id = "repeated-provider";
      readonly supports = ["text"] as const;
      private turn = 0;
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        if (this.turn <= 2) return { content: "Again.", toolCalls: [{ id: "call_0", name: "probe", arguments: {} }] };
        return { content: "Done." };
      }
    }
    const probeAgent: AgentSpec = {
      id: "repeated-agent",
      name: "Repeated",
      instructions: "Probe twice.",
      model: "repeated-provider",
      tools: ["probe"]
    };
    const makeRuntime = () => new OmegaRuntime({
      providers: new ProviderRegistry().register(new RepeatedProvider()),
      tools: new ToolRegistry().register(probeTool)
    });

    await makeRuntime().run(probeAgent, { input: "go" }, {
      journal: { store: journal, runId: "repeated-run" }
    });
    expect(executions).toBe(2);
    expect(await journal.list({ taskId: "repeated-run", status: "succeeded" })).toHaveLength(2);

    const replay = await makeRuntime().run(probeAgent, { input: "go" }, {
      journal: { store: journal, runId: "repeated-run" }
    });
    expect(executions).toBe(2);
    expect(replay.toolResults).toHaveLength(2);
    expect(replay.toolResults.every((result) => result.metadata?.replayed === true)).toBe(true);
  });

  it("journal DEFAULT-OFF: without a journal the tool loop is byte-identical (existing behavior, no journal trace events)", async () => {
    let execCount = 0;
    const probeTool = defineTool({
      name: "probe",
      description: "A probe.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        execCount += 1;
        return { probed: true };
      }
    });

    class SingleCallProvider implements ModelProvider {
      readonly id = "no-journal-provider";
      readonly supports = ["text"] as const;
      private turn = 0;
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Probing.", toolCalls: [{ id: "call-nj-1", name: "probe", arguments: {} }] };
        }
        return { content: "Done." };
      }
    }

    const noJournalAgent: AgentSpec = {
      id: "no-journal-agent",
      name: "NoJournal",
      instructions: "Probe.",
      model: "no-journal-provider",
      tools: ["probe"]
    };
    const trace = new InMemoryTraceSink();

    // No journal option at all.
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleCallProvider()),
      tools: new ToolRegistry().register(probeTool),
      trace
    });

    const output = await runtime.run(noJournalAgent, { input: "go" });

    // Tool executed exactly once (normal path, no journaling).
    expect(execCount).toBe(1);
    expect(output.toolResults[0]?.ok).toBe(true);
    // No replayed metadata on the result.
    expect(output.toolResults[0]?.metadata?.replayed).toBeUndefined();
    // No tool.replayed trace event emitted.
    expect(trace.events.some((e) => e.kind === "tool.replayed")).toBe(false);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Dual-process thinking organ wiring (omega-dual-process/v0)
// ──────────────────────────────────────────────────────────────────────────────
describe("dual-process thinking organ wiring (omega-dual-process/v0)", () => {
  // A minimal provider whose generate() is never called in dual-process mode —
  // the fast/slow executors are the injected stubs that bypass it entirely.
  const noopProvider: ModelProvider = {
    id: "noop-provider",
    supports: ["text"] as const,
    generate(): Promise<ModelResponse> {
      return Promise.resolve({ content: "noop-raw" });
    }
  };

  const dpAgent: AgentSpec = {
    id: "dp-agent",
    name: "Dual Process Agent",
    instructions: "Think carefully.",
    model: "noop-provider",
    tools: [],
    sandbox: { mode: "none" }
  };

  it("routes a routine/low-risk turn through the FAST executor and records a fast trace event (no escalation)", async () => {
    const trace = new InMemoryTraceSink();

    let fastCalled = 0;
    let slowCalled = 0;
    const accountedResponses: ModelResponse[] = [];
    const fastUsage = { inputTokens: 11, outputTokens: 3, totalTokens: 14, costUsd: 1.25 };

    const dualProcess: DualProcessRuntimeOptions = {
      // Routine signal: low novelty, high confidence, low risk ⇒ FAST
      deriveSignal: (_messages, _turn): DualProcessSignal => ({
        novelty: 0.1,
        confidence: 0.95,
        risk: "low"
      }),
      fast: async (_sig): Promise<ModelResponse> => {
        fastCalled += 1;
        return { content: "fast-answer", usage: fastUsage };
      },
      slow: async (_sig): Promise<ModelResponse> => {
        slowCalled += 1;
        return { content: "slow-answer" };
      }
    };

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(noopProvider),
      dualProcess,
      trace
    });

    const output = await runtime.run(
      dpAgent,
      { input: "routine query", sessionId: "dp-fast-session" },
      {
        onModelResponse: (response) => {
          accountedResponses.push(response);
        }
      }
    );

    // The fast executor produced the response.
    expect(output.content).toBe("fast-answer");
    expect(fastCalled).toBe(1);
    expect(slowCalled).toBe(0);
    expect(accountedResponses.map((response) => response.content)).toEqual(["fast-answer"]);
    expect(accountedResponses.map((response) => response.usage)).toEqual([fastUsage]);
    expect(output.usage).toEqual(fastUsage);

    // A model.dual_process.routed trace event must be present.
    const routedEvent = trace.events.find((e) => e.kind === "model.dual_process.routed");
    expect(routedEvent).toBeDefined();
    expect(routedEvent?.data.path).toBe("fast");
    expect(routedEvent?.data.escalated).toBe(false);
  });

  it("routes a high-risk/novel turn through the SLOW executor and records escalation on the trace event", async () => {
    const trace = new InMemoryTraceSink();

    let fastCalled = 0;
    let slowCalled = 0;
    const accountedResponses: ModelResponse[] = [];
    const slowUsage = { inputTokens: 101, outputTokens: 17, totalTokens: 118, costUsd: 2.5 };

    const dualProcess: DualProcessRuntimeOptions = {
      // High-risk signal: router will choose SLOW directly (no fast attempt needed).
      deriveSignal: (_messages, _turn): DualProcessSignal => ({
        novelty: 0.9,      // >= 0.6 default threshold ⇒ SLOW (high_novelty)
        confidence: 0.8,
        risk: "high"
      }),
      fast: async (_sig): Promise<ModelResponse> => {
        fastCalled += 1;
        return { content: "fast-answer" };
      },
      slow: async (_sig): Promise<ModelResponse> => {
        slowCalled += 1;
        return { content: "slow-answer-deep", usage: slowUsage };
      }
    };

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(noopProvider),
      dualProcess,
      trace
    });

    const output = await runtime.run(
      dpAgent,
      { input: "complex dangerous query", sessionId: "dp-slow-session" },
      {
        onModelResponse: (response) => {
          accountedResponses.push(response);
        }
      }
    );

    // The slow executor produced the response.
    expect(output.content).toBe("slow-answer-deep");
    expect(fastCalled).toBe(0);  // router chose SLOW outright, fast never called
    expect(slowCalled).toBe(1);
    expect(accountedResponses.map((response) => response.content)).toEqual(["slow-answer-deep"]);
    expect(accountedResponses.map((response) => response.usage)).toEqual([slowUsage]);
    expect(output.usage).toEqual(slowUsage);

    // The trace must show a slow path was taken.
    const routedEvent = trace.events.find((e) => e.kind === "model.dual_process.routed");
    expect(routedEvent).toBeDefined();
    expect(routedEvent?.data.path).toBe("slow");
  });

  it("escalates to SLOW when verify fails on a fast result and records escalation on the trace event", async () => {
    const trace = new InMemoryTraceSink();

    let fastCalled = 0;
    let slowCalled = 0;
    let verifyCalled = 0;
    const accountedResponses: ModelResponse[] = [];
    const fastUsage = { inputTokens: 13, outputTokens: 5, totalTokens: 18, costUsd: 1.25 };
    const slowUsage = { inputTokens: 89, outputTokens: 21, totalTokens: 110, costUsd: 2.5 };

    const dualProcess: DualProcessRuntimeOptions = {
      // Fast-path signal with metacognitiveCheckAvailable ⇒ escalateOnLowConfidence=true in routing.
      deriveSignal: (_messages, _turn): DualProcessSignal => ({
        novelty: 0.1,
        confidence: 0.9,
        risk: "low",
        metacognitiveCheckAvailable: true  // causes escalateOnLowConfidence=true on fast decision
      }),
      fast: async (_sig): Promise<ModelResponse> => {
        fastCalled += 1;
        return { content: "fast-unverified", usage: fastUsage };
      },
      slow: async (_sig): Promise<ModelResponse> => {
        slowCalled += 1;
        return { content: "slow-after-verify-fail", usage: slowUsage };
      },
      verify: async (_fastResponse): Promise<boolean> => {
        verifyCalled += 1;
        return false;  // verify fails → escalate to slow
      }
    };

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(noopProvider),
      dualProcess,
      trace
    });

    const output = await runtime.run(
      dpAgent,
      { input: "borderline query", sessionId: "dp-escalate-session" },
      {
        onModelResponse: (response) => {
          accountedResponses.push(response);
        }
      }
    );

    // Escalation: fast ran first, verify failed, slow produced the final result.
    expect(output.content).toBe("slow-after-verify-fail");
    expect(fastCalled).toBe(1);
    expect(verifyCalled).toBe(1);
    expect(slowCalled).toBe(1);
    expect(accountedResponses.map((response) => response.content)).toEqual([
      "fast-unverified",
      "slow-after-verify-fail"
    ]);
    expect(accountedResponses.map((response) => response.usage)).toEqual([fastUsage, slowUsage]);
    expect(output.usage).toEqual({ inputTokens: 102, outputTokens: 26, totalTokens: 128, costUsd: 3.75 });

    // The trace must record the escalation.
    const routedEvent = trace.events.find((e) => e.kind === "model.dual_process.routed");
    expect(routedEvent).toBeDefined();
    expect(routedEvent?.data.path).toBe("slow");
    expect(routedEvent?.data.escalated).toBe(true);
    expect(routedEvent?.data.verifyRan).toBe(true);
    expect(routedEvent?.data.verifyPassed).toBe(false);
  });

  it("aborts before verification or escalation when physical-response accounting fails", async () => {
    const executionOrder: string[] = [];
    const dualProcess: DualProcessRuntimeOptions = {
      deriveSignal: (): DualProcessSignal => ({
        novelty: 0.1,
        confidence: 0.9,
        risk: "low",
        metacognitiveCheckAvailable: true
      }),
      fast: async (): Promise<ModelResponse> => {
        executionOrder.push("fast");
        return { content: "fast-unaccounted", usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 } };
      },
      verify: async (): Promise<boolean> => {
        executionOrder.push("verify");
        return false;
      },
      slow: async (): Promise<ModelResponse> => {
        executionOrder.push("slow");
        return { content: "slow-must-not-run" };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(noopProvider),
      dualProcess
    });

    await expect(
      runtime.run(
        dpAgent,
        { input: "account this first", sessionId: "dp-accounting-failure-session" },
        {
          onModelResponse: (response) => {
            executionOrder.push(`account:${String(response.content)}`);
            throw new Error("physical response accounting failed");
          }
        }
      )
    ).rejects.toThrow("physical response accounting failed");

    expect(executionOrder).toEqual(["fast", "account:fast-unaccounted"]);
  });

  it("DEFAULT-OFF: no dualProcess option ⇒ the existing single-model path runs byte-identically (original generate called)", async () => {
    let generateCalled = 0;
    const trackingProvider: ModelProvider = {
      id: "tracking-provider",
      supports: ["text"] as const,
      async generate(): Promise<ModelResponse> {
        generateCalled += 1;
        return { content: "single-model-answer" };
      }
    };

    // No dualProcess option at all.
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(trackingProvider)
    });

    const plainAgent: AgentSpec = {
      id: "plain-agent",
      name: "Plain",
      instructions: "Answer.",
      model: "tracking-provider",
      tools: [],
      sandbox: { mode: "none" }
    };

    const output = await runtime.run(plainAgent, { input: "hello", sessionId: "dp-off-session" });

    // The original provider.generate was called normally.
    expect(output.content).toBe("single-model-answer");
    expect(generateCalled).toBe(1);
  });
});

describe("per-run adaptive tool observation suppression", () => {
  class PrivateToolArgumentProvider implements ModelProvider {
    readonly id = "private-tool-argument-provider";
    readonly supports = ["text"] as const;
    private turn = 0;

    async generate(): Promise<ModelResponse> {
      this.turn += 1;
      if (this.turn === 1) {
        return {
          content: "Submitting an internal payload.",
          toolCalls: [{
            id: "private-call",
            name: "internal_submit",
            arguments: { generationToken: "PRIVATE-GENERATION", selectedCandidate: "PRIVATE-CANDIDATE" }
          }]
        };
      }
      return { content: "Done." };
    }
  }

  const privateTool = defineTool({
    name: "internal_submit",
    description: "Record an internal payload.",
    inputSchema: {
      type: "object",
      properties: {
        generationToken: { type: "string" },
        selectedCandidate: { type: "string" }
      },
      required: ["generationToken", "selectedCandidate"],
      additionalProperties: false
    },
    execute: async () => ({ recorded: true })
  });

  it.each([
    { suppressed: true, expectedObservations: 0 },
    { suppressed: false, expectedObservations: 1 }
  ])(
    "suppressed=$suppressed leaves ordinary adaptive behavior unchanged only when requested",
    async ({ suppressed, expectedObservations }) => {
      const curiosity = new RuntimeCuriosity({ baseSeed: 7 });
      const toolSkill = new RuntimeToolSkill({ minObservationsForHint: 1 });
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(new PrivateToolArgumentProvider()),
        tools: new ToolRegistry().register(privateTool),
        curiosity,
        toolSkill
      });
      const agent: AgentSpec = {
        id: "private-tool-agent",
        name: "Private Tool Agent",
        instructions: "Use the internal tool once.",
        model: "private-tool-argument-provider",
        tools: ["internal_submit"],
        sandbox: { mode: "none" }
      };

      const output = await runtime.run(
        agent,
        { input: "Run the private tool.", sessionId: `adaptive-${String(suppressed)}` },
        suppressed ? { suppressAdaptiveToolObservations: true } : {}
      );

      expect(output.content).toBe("Done.");
      expect(curiosity.ticks).toBe(expectedObservations);
      expect(toolSkill.observations).toBe(expectedObservations);
      expect(toolSkill.recall({ candidateTools: ["internal_submit"], turn: 99 }).recalledFor)
        .toHaveLength(expectedObservations);
    }
  );
});

// ──────────────────────────────────────────────────────────────────────────────
// In-session self-improvement via embodiment organ (omega-embodiment-profile/v0)
// ──────────────────────────────────────────────────────────────────────────────
describe("in-session self-improvement (omega-embodiment-profile/v0)", () => {
  /**
   * A two-turn provider:
   *   Turn 1 → emits a tool call that will FAIL.
   *   Turn 2 → records the system messages it received so the test can assert that the
   *             turn-1 failure lesson was recalled and injected as a transient system message.
   */
  class TwoTurnFailingProvider implements ModelProvider {
    readonly id = "two-turn-failing";
    readonly supports = ["text"] as const;
    private turn = 0;
    /** All `role:"system"` message contents seen on turn 2. Populated after generate() is called. */
    turn2SystemContents: string[] = [];

    async generate(request: ModelRequest): Promise<ModelResponse> {
      this.turn += 1;
      if (this.turn === 1) {
        // Turn 1: emit a tool call that will fail.
        return {
          content: "Let me try the failing tool.",
          toolCalls: [{ id: "call_fail_1", name: "failing_tool", arguments: {} }]
        };
      }
      // Turn 2: capture any system messages injected by the embodiment organ (recall addendum).
      this.turn2SystemContents = request.messages
        .filter((m) => m.role === "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      return { content: "Finished." };
    }
  }

  /** A tool that always returns ok:false (simulates a failure). */
  const failingTool = defineTool({
    name: "failing_tool",
    description: "A tool that always fails, for testing failure-lesson recall.",
    inputSchema: { type: "object", properties: {} },
    execute: async () => ({ ok: false, error: "deliberate_failure" })
  });

  const embodimentAgent: AgentSpec = {
    id: "embodiment-agent",
    name: "Embodiment Test Agent",
    instructions: "Test in-session self-improvement.",
    model: "two-turn-failing",
    tools: ["failing_tool"],
    sandbox: { mode: "none" }
  };

  it("in-session self-improvement: a turn-1 tool failure is recalled and surfaced on turn 2 of the same run", async () => {
    // Build a real embodiment profile with in-memory stores (fully deterministic).
    const profile = createEmbodimentProfile({ enabled: true });
    if (!profile) throw new Error("Profile must be non-undefined when enabled:true");

    const provider = new TwoTurnFailingProvider();
    const trace = new InMemoryTraceSink();

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(failingTool),
      trace,
      embodiment: profile
    });

    const output = await runtime.run(embodimentAgent, { input: "Run the two-turn test.", sessionId: "embodiment-session" });

    // The run completes normally — two turns, second turn produces "Finished.".
    expect(output.content).toBe("Finished.");

    // PROOF 1: `embodiment.remembered` was emitted after turn 1 (the failure turn).
    const rememberedEvents = trace.events.filter((e) => e.kind === "embodiment.remembered");
    expect(rememberedEvents.length).toBeGreaterThanOrEqual(1);
    // The first rememberedEvent is for turn 0 (zero-indexed).
    expect(rememberedEvents[0]?.data.turn).toBe(0);

    // PROOF 2: `embodiment.recalled` was emitted for BOTH turns.
    const recalledEvents = trace.events.filter((e) => e.kind === "embodiment.recalled");
    expect(recalledEvents.length).toBeGreaterThanOrEqual(2);
    // Turn 0 has no prior lessons → no recall addendum.
    expect(recalledEvents[0]?.data.turn).toBe(0);
    expect(recalledEvents[0]?.data.hadRecall).toBe(false);
    // Turn 1 ran AFTER the failure was stored — the profile's memory now contains the failure lesson.
    expect(recalledEvents[1]?.data.turn).toBe(1);
    // STRONG: turn-1 recall ACTUALLY surfaced the turn-0 failure lesson — the loop CLOSED, not just
    // fired. ACT-R recency ranks the just-stored episode top, so recall is non-empty on turn 1.
    expect(recalledEvents[1]?.data.hadRecall).toBe(true);

    // PROOF 3 (strongest — the loop closes end-to-end): the model on turn 2 literally RECEIVED the
    // recalled turn-0 failure lesson as a transient injected system message. THIS is in-session
    // self-improvement — the agent's later turn is informed by what failed earlier in the SAME run.
    expect(provider.turn2SystemContents.length).toBeGreaterThan(0);
    expect(
      provider.turn2SystemContents.some(
        (c) => c.includes("failing tool") || c.includes("Turn 0") || c.includes("MEMORY CONTEXT")
      )
    ).toBe(true);

    // PROOF 4: the turn-0 failure episode was persisted with a real id.
    expect(rememberedEvents[0]?.data.rememberId).not.toBeNull();
    expect(typeof rememberedEvents[0]?.data.rememberId).toBe("string");
  });

  it("per-run episode suppression preserves beforeTurn recall and afterTurn progress bookkeeping", async () => {
    const baseProfile = createEmbodimentProfile({ enabled: true });
    if (!baseProfile) throw new Error("Profile must be non-undefined when enabled:true");
    await baseProfile.memory.remember({
      content: "Run the two-turn suppression test with the failing tool.",
      tags: ["prior", "failure"],
      importance: 0.9
    });
    const entryCountBefore = baseProfile.memory.export().backendState.entries.length;
    let beforeTurnCalls = 0;
    const afterTurnOutcomes: TurnOutcome[] = [];
    const profile: EmbodimentAgentProfile = {
      ...baseProfile,
      beforeTurn: async (context) => {
        beforeTurnCalls += 1;
        return baseProfile.beforeTurn(context);
      },
      afterTurn: async (context, outcome) => {
        afterTurnOutcomes.push(outcome);
        return baseProfile.afterTurn(context, outcome);
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new TwoTurnFailingProvider()),
      tools: new ToolRegistry().register(failingTool),
      trace,
      embodiment: profile
    });

    const output = await runtime.run(
      embodimentAgent,
      { input: "Run the two-turn suppression test with the failing tool.", sessionId: "embodiment-suppressed" },
      { suppressEmbodimentEpisodeWrites: true }
    );

    expect(output.content).toBe("Finished.");
    expect(beforeTurnCalls).toBe(2);
    expect(afterTurnOutcomes).toHaveLength(2);
    expect(afterTurnOutcomes.every((outcome) => outcome.episode === undefined)).toBe(true);
    expect(afterTurnOutcomes.every((outcome) => outcome.progress !== undefined)).toBe(true);
    expect(baseProfile.memory.export().backendState.entries).toHaveLength(entryCountBefore);

    const recalledEvents = trace.events.filter((event) => event.kind === "embodiment.recalled");
    expect(recalledEvents).toHaveLength(2);
    expect(recalledEvents[0]?.data.hadRecall).toBe(true);
    const rememberedEvents = trace.events.filter((event) => event.kind === "embodiment.remembered");
    expect(rememberedEvents).toHaveLength(2);
    expect(rememberedEvents.every((event) => event.data.rememberId === null)).toBe(true);
    expect(rememberedEvents.every((event) => event.data.episodeWriteSuppressed === true)).toBe(true);
  });

  it("DEFAULT-OFF: with embodiment undefined, a run produces NO embodiment.* trace events (byte-identical parity)", async () => {
    // No embodiment option at all — the turn loop must be byte-identical.
    class SimpleTwoTurnProvider implements ModelProvider {
      readonly id = "simple-two-turn";
      readonly supports = ["text"] as const;
      private turn = 0;
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "First.", toolCalls: [{ id: "c1", name: "failing_tool", arguments: {} }] };
        }
        return { content: "Done." };
      }
    }

    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SimpleTwoTurnProvider()),
      tools: new ToolRegistry().register(failingTool),
      trace
      // NO embodiment option
    });

    const noEmbodimentAgent: AgentSpec = {
      id: "no-embodiment-agent",
      name: "No Embodiment Agent",
      instructions: "Run without embodiment.",
      model: "simple-two-turn",
      tools: ["failing_tool"],
      sandbox: { mode: "none" }
    };

    const output = await runtime.run(noEmbodimentAgent, { input: "go", sessionId: "no-embodiment-session" });

    expect(output.content).toBe("Done.");
    // Zero embodiment trace events — the organ never ran.
    const embodimentEvents = trace.events.filter((e) => e.kind.startsWith("embodiment."));
    expect(embodimentEvents).toHaveLength(0);
  });

  it("embodied-curiosity: a stalled run surfaces an earlier REDUCIBLE-FRONTIER topic as a [CREATIVITY] hint", async () => {
    // Realistic scenario: turn 0 tries `helper_tool` and fails; turn 1 retries the SAME topic and
    // SUCCEEDS (real learning progress on that topic — priorError 0.7 → error 0.3). The agent then
    // abandons it and grinds on a DIFFERENT, genuinely dead-end tool for 3 straight turns (no progress
    // on ITS topic — priorError stays flat). By turn 5, the trailing stall window is all dead-end
    // no-progress turns (detectStall fires), but the buffer still holds turn 1's real gain on
    // `helper_tool` — proving the mechanism recommends going BACK to what was working, not just
    // detecting the stall. (A single unvarying dead-end topic can never produce a recommendation:
    // learningProgress is 0 on every repeat of the SAME failure — that is the organ's own gate against
    // fabricating an alternative from nothing, not a bug in this wiring.)
    //
    // IMPORTANT tool-result semantics (audited): `ToolRegistry.execute` sets `ToolResult.ok:false`
    // ONLY when the tool THROWS — a non-throwing return of e.g. `{ok:false}` as its own payload is
    // still `ToolResult.ok:true` at the runtime level (the shared `failingTool` fixture above returns
    // rather than throws, so it does NOT exercise `anyToolFailed`). This test's tools throw for a
    // genuine failure, matching what `anyToolFailed` (and the existing pressure/curiosity organs'
    // identical `!o.toolResult.ok` idiom) actually observes.
    let helperCalls = 0;
    const helperTool = defineTool({
      name: "helper_tool",
      description: "Throws once (real failure), then succeeds — models genuine per-topic improvement.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        helperCalls += 1;
        if (helperCalls === 1) throw new Error("cold_start");
        return "helper succeeded";
      }
    });
    const deadEndTool = defineTool({
      name: "dead_end_tool",
      description: "Always throws — a genuine, unrecoverable dead end.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        throw new Error("dead_end");
      }
    });

    class StalledThenPromisingProvider implements ModelProvider {
      readonly id = "stalled-then-promising";
      readonly supports = ["text"] as const;
      private turn = 0;
      readonly capturedSystemsByTurn: Map<number, string[]> = new Map();

      async generate(request: ModelRequest): Promise<ModelResponse> {
        const currentTurn = this.turn;
        this.turn += 1;
        this.capturedSystemsByTurn.set(
          currentTurn,
          request.messages
            .filter((m) => m.role === "system")
            .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        );
        if (currentTurn <= 1) {
          return { content: "Trying the helper.", toolCalls: [{ id: `helper_${currentTurn}`, name: "helper_tool", arguments: {} }] };
        }
        if (currentTurn <= 4) {
          return { content: "Trying the dead end.", toolCalls: [{ id: `fail_${currentTurn}`, name: "dead_end_tool", arguments: {} }] };
        }
        return { content: "Giving up on the dead end, here is my best answer." };
      }
    }

    const profile = createEmbodimentProfile({
      enabled: true,
      curiosity: { stallWindowTurns: 3, noProgressThreshold: 0.1 }
    });
    if (!profile) throw new Error("Profile must be non-undefined when enabled:true");

    const provider = new StalledThenPromisingProvider();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(deadEndTool).register(helperTool),
      trace,
      embodiment: profile
    });

    const stalledAgent: AgentSpec = {
      id: "stalled-agent",
      name: "Stalled Agent",
      instructions: "Test embodied-curiosity stall detection.",
      model: "stalled-then-promising",
      tools: ["dead_end_tool", "helper_tool"],
      sandbox: { mode: "none" }
    };

    const output = await runtime.run(stalledAgent, { input: "Solve this.", sessionId: "stall-session" });

    expect(output.content).toBe("Giving up on the dead end, here is my best answer.");

    // PROOF 1: the runtime detected the stall (turns 2-4 on failing_tool) and proposed a REAL goal.
    const proposedEvents = trace.events.filter((e) => e.kind === "embodiment.exploration_proposed");
    expect(proposedEvents.length).toBeGreaterThanOrEqual(1);
    expect(proposedEvents[0]?.data.turn).toBe(5);
    expect((proposedEvents[0]?.data.goalCount as number) ?? 0).toBeGreaterThan(0);
    // The recommended topic is the one that showed REAL improvement, not the dead end it just tried.
    expect(proposedEvents[0]?.data.topTopic).toContain("helper_tool");

    // PROOF 2 (the loop closes end-to-end): turn 5's actual model request received the
    // [CREATIVITY]-tagged hint mentioning the promising topic — not just an internal trace event.
    const turn5Systems = provider.capturedSystemsByTurn.get(5) ?? [];
    expect(turn5Systems.some((c) => c.includes("[CREATIVITY]") && c.includes("helper_tool"))).toBe(true);

    // PROOF 3: earlier turns (buffer not yet stalled) never saw the hint — genuinely stall-gated.
    for (const t of [0, 1, 2, 3, 4]) {
      const systems = provider.capturedSystemsByTurn.get(t) ?? [];
      expect(systems.some((c) => c.includes("[CREATIVITY]"))).toBe(false);
    }
  });

  it("DEFAULT-OFF: embodiedCuriosity absent from profile options means no exploration is ever proposed, even under a real stall", async () => {
    // Same stall pattern as above, but the profile has NO `curiosity` config — proves the stall
    // detector is genuinely opt-in, not silently always-on whenever embodiment is enabled.
    class StalledFailingProvider implements ModelProvider {
      readonly id = "stalled-failing-no-curiosity";
      readonly supports = ["text"] as const;
      private turn = 0;
      async generate(): Promise<ModelResponse> {
        const currentTurn = this.turn;
        this.turn += 1;
        if (currentTurn < 3) {
          return { content: "Trying again.", toolCalls: [{ id: `call_${currentTurn}`, name: "failing_tool", arguments: {} }] };
        }
        return { content: "Done." };
      }
    }

    const profile = createEmbodimentProfile({ enabled: true }); // no `curiosity` option
    if (!profile) throw new Error("Profile must be non-undefined when enabled:true");

    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new StalledFailingProvider()),
      tools: new ToolRegistry().register(failingTool),
      trace,
      embodiment: profile
    });

    const agentSpec: AgentSpec = {
      id: "no-curiosity-agent",
      name: "No Curiosity Agent",
      instructions: "Test embodiedCuriosity opt-in.",
      model: "stalled-failing-no-curiosity",
      tools: ["failing_tool"],
      sandbox: { mode: "none" }
    };

    await runtime.run(agentSpec, { input: "Keep trying.", sessionId: "no-curiosity-session" });

    const proposedEvents = trace.events.filter((e) => e.kind === "embodiment.exploration_proposed");
    expect(proposedEvents).toHaveLength(0);
  });
});

// In-session tool-forging via EmbodiedToolLoop (omega-embodied-tool-loop/v0)
// ──────────────────────────────────────────────────────────────────────────────
describe("in-session tool-forging (omega-embodied-tool-loop/v0)", () => {
  /**
   * A provider that emits a failing tool call on EVERY tool turn (up to 3 turns) then finishes.
   * This lets the test assert that the second failure triggers a forge proposal and the THIRD
   * turn's model request receives the transient forge hint.
   */
  class RepeatedlyFailingProvider implements ModelProvider {
    readonly id = "repeatedly-failing";
    readonly supports = ["text"] as const;
    private turn = 0;
    /** System messages captured on each turn (indexed by turn number). */
    readonly capturedSystemsByTurn: Map<number, string[]> = new Map();

    async generate(request: ModelRequest): Promise<ModelResponse> {
      const currentTurn = this.turn;
      this.turn += 1;
      // Capture all system messages seen on this turn.
      const systemContents = request.messages
        .filter((m) => m.role === "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      this.capturedSystemsByTurn.set(currentTurn, systemContents);

      if (currentTurn < 2) {
        // Turns 0 and 1: emit the failing tool call.
        return {
          content: "Attempting the tool.",
          toolCalls: [{ id: `call_fail_${currentTurn}`, name: "capability_gap_tool", arguments: {} }]
        };
      }
      // Turn 2 (third turn): no more tool calls — finalize.
      return { content: "Finished after forge hint." };
    }
  }

  /** A tool that always fails by throwing (simulates an agent bumping into a capability gap).
   * Must THROW so that ToolRegistry.execute produces ok:false on the ToolResult. */
  const capabilityGapTool = defineTool({
    name: "capability_gap_tool",
    description: "A tool that always fails, simulating a missing capability.",
    inputSchema: { type: "object", properties: {} },
    execute: async (): Promise<never> => { throw new Error("capability_not_available"); }
  });

  const forgeAgent: AgentSpec = {
    id: "forge-agent",
    name: "Tool Forge Test Agent",
    instructions: "Use the capability_gap_tool.",
    model: "repeatedly-failing",
    tools: ["capability_gap_tool"],
    sandbox: { mode: "none" }
  };

  it("in-session tool-forging: repeated failure proposes a helper tool and surfaces it to the next turn", async () => {
    const toolForge = createEmbodiedToolLoop([]);
    const trace = new InMemoryTraceSink();
    const provider = new RepeatedlyFailingProvider();

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(capabilityGapTool),
      trace,
      toolForge
    });

    const output = await runtime.run(forgeAgent, { input: "Run the forge test.", sessionId: "forge-session" });

    // The run completes normally — three turns, third turn produces the final content.
    expect(output.content).toBe("Finished after forge hint.");

    // PROOF 1: `tool_forge.proposed` was emitted after the second failure (turn 1, zero-indexed).
    // The gap must name the failing tool's capability.
    const forgeEvents = trace.events.filter((e) => e.kind === "tool_forge.proposed");
    expect(forgeEvents.length).toBeGreaterThanOrEqual(1);
    const firstForgeEvent = forgeEvents[0]!;
    // The trace event must carry a gap with the tool's capability.
    expect((firstForgeEvent.data.gap as { capability: string }).capability).toBe("capability_gap_tool");
    // The proposal id (proposedName) and status must be present.
    expect(typeof firstForgeEvent.data.proposalId).toBe("string");
    expect(firstForgeEvent.data.status).toBe("proposed");

    // PROOF 2 (the falsifiable claim): the SUBSEQUENT turn's model request received the forge hint.
    // Turn 2 (index 2) is the turn AFTER the second failure — it must contain the forge hint
    // as a transient injected system message.
    const turn2Systems = provider.capturedSystemsByTurn.get(2) ?? [];
    expect(turn2Systems.length).toBeGreaterThan(0);
    // The hint must mention the capability and govern the proposal correctly.
    const hintContent = turn2Systems.find((c) => c.includes("TOOL-FORGE") || c.includes("capability_gap_tool"));
    expect(hintContent).toBeDefined();
    expect(hintContent).toContain("capability_gap_tool");
  });

  it("DEFAULT-OFF: no toolForge option => no tool_forge.* trace events (byte-identical parity)", async () => {
    class SimpleTwoTurnAgainProvider implements ModelProvider {
      readonly id = "simple-two-turn-again";
      readonly supports = ["text"] as const;
      private turn = 0;
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Trying.", toolCalls: [{ id: "c1", name: "capability_gap_tool", arguments: {} }] };
        }
        return { content: "Done." };
      }
    }

    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SimpleTwoTurnAgainProvider()),
      tools: new ToolRegistry().register(capabilityGapTool),
      trace
      // NO toolForge option
    });

    const noForgeAgent: AgentSpec = {
      id: "no-forge-agent",
      name: "No Forge Agent",
      instructions: "Run without tool forging.",
      model: "simple-two-turn-again",
      tools: ["capability_gap_tool"],
      sandbox: { mode: "none" }
    };

    const output = await runtime.run(noForgeAgent, { input: "go", sessionId: "no-forge-session" });

    expect(output.content).toBe("Done.");
    // Zero tool_forge trace events — the organ never ran.
    const forgeEvents = trace.events.filter((e) => e.kind.startsWith("tool_forge."));
    expect(forgeEvents).toHaveLength(0);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Default tool-input validation (omega-robustness-default/v0)
// ──────────────────────────────────────────────────────────────────────────────
describe("default tool-input validation (validateToolInput on by default in runAgent/createOmega)", () => {
  /**
   * Simulates the model-repairable error→retry cycle: first call uses the wrong type for `a`
   * ("oops" instead of a number), second call uses the correct value after seeing the repair hint.
   */
  class RepairAndRetryProvider implements ModelProvider {
    readonly id = "repair-and-retry";
    readonly supports = ["text"] as const;
    bodyCalledWith: unknown[] = [];
    private turn = 0;

    async generate(request: ModelRequest): Promise<ModelResponse> {
      this.turn += 1;
      if (this.turn === 1) {
        // Intentionally wrong type: `a` must be a number, but we send a string.
        return {
          content: "Calling add with wrong type first.",
          toolCalls: [{ id: "call_bad", name: "add", arguments: { a: "oops" } }]
        };
      }
      if (this.turn === 2) {
        // After receiving the repairable ToolResult{ok:false}, retry with the correct type.
        const lastToolMsg = [...request.messages].reverse().find((m) => m.role === "tool");
        const lastContent = typeof lastToolMsg?.content === "string" ? lastToolMsg.content : "";
        if (!lastContent.includes("Fix the arguments")) {
          throw new Error("Expected repair hint in tool message but did not find it.");
        }
        return {
          content: "Retrying with correct value.",
          toolCalls: [{ id: "call_good", name: "add", arguments: { a: 42 } }]
        };
      }
      return { content: "Sum computed." };
    }
  }

  const addTool = defineTool({
    name: "add",
    description: "Add a number to 0.",
    inputSchema: { type: "object", properties: { a: { type: "number" } }, required: ["a"], additionalProperties: false },
    execute(input) {
      return { result: (input as { a: number }).a + 0 };
    }
  });

  it("validateToolInput is ON by default: bad-typed arg is intercepted, tool body is never called with bad input, run succeeds after corrected call", async () => {
    const provider = new RepairAndRetryProvider();

    // Use createOmega (the framework-layer agent/run path) — this is the path that now defaults ON.
    const app = createOmega({
      providers: [provider],
      tools: [addTool],
      agents: [{ id: "add_agent", name: "Add Agent", instructions: "Use the add tool.", model: "repair-and-retry", tools: ["add"] }],
      defaultAgent: "add_agent"
    });

    const output = await app.run("add 42");

    // (a) Tool body must NOT have been invoked with the bad input — by checking that the first
    //     ToolResult in the run is the repairable failure (ok:false), not a success.
    const firstResult = output.toolResults[0];
    expect(firstResult?.ok).toBe(false);
    // (b) The bad-call result carries the schema error + the repair instruction.
    expect(firstResult?.error).toMatch(/a must be a number/i);
    expect(firstResult?.error).toContain("Fix the arguments and call the tool again.");
    // (c) The run completes successfully after the corrected call.
    expect(output.content).toBe("Sum computed.");
    // The second ToolResult (corrected call) succeeded.
    const secondResult = output.toolResults[1];
    expect(secondResult?.ok).toBe(true);
    expect(secondResult?.content).toMatchObject({ result: 42 });
  });

  it("validateToolInput:false opt-out restores byte-identical unvalidated behavior: bad input reaches the tool body", async () => {
    let bodyReceivedInput: unknown;
    const passthroughTool = defineTool({
      name: "add",
      description: "Add a number to 0.",
      inputSchema: { type: "object", properties: { a: { type: "number" } }, required: ["a"], additionalProperties: false },
      execute(input) {
        bodyReceivedInput = input;
        return { result: "ran" };
      }
    });

    // A model that always passes the wrong type on turn 1, then finishes.
    class BadArgProvider implements ModelProvider {
      readonly id = "bad-arg-provider";
      readonly supports = ["text"] as const;
      private turn = 0;
      async generate(): Promise<ModelResponse> {
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Calling.", toolCalls: [{ id: "c1", name: "add", arguments: { a: "oops" } }] };
        }
        return { content: "Done." };
      }
    }

    const app = createOmega({
      providers: [new BadArgProvider()],
      tools: [passthroughTool],
      agents: [{ id: "add_agent2", name: "Add Agent 2", instructions: "Use add.", model: "bad-arg-provider", tools: ["add"] }],
      defaultAgent: "add_agent2",
      validateToolInput: false  // opt-out: unvalidated path
    });

    const output = await app.run("add");

    // With opt-out, the tool body IS invoked even with the bad-typed input.
    expect(bodyReceivedInput).toBeDefined();
    expect((bodyReceivedInput as { a: unknown }).a).toBe("oops");
    // The run still completes (tool body ran, returned "ran").
    expect(output.content).toBe("Done.");
    expect(output.toolResults[0]?.ok).toBe(true);
  });
});

describe("LocalSandbox", () => {
  it("prevents file access outside its root", async () => {
    const sandbox = new LocalSandbox(process.cwd());
    await expect(sandbox.readFile("../package.json")).rejects.toThrow("escapes root");
  });
});

// ---------------------------------------------------------------------------
// Executable forge — the AUTONOMOUS identify→forge→USE loop, end-to-end
// ---------------------------------------------------------------------------

/** A codegen port that emits a real, test-passing adder (mirrors a model-backed forge). */
const e2eAdderCodegen: IterativeCodegenPort = {
  generate: () => ({
    code: `function add_numbers(input) { return { sum: input.a + input.b }; }`,
    description: "Adds input.a + input.b",
    tests: [{ name: "adds", input: { a: 1, b: 2 }, assertion: "equals", expected: { sum: 3 } }],
    inputSchema: { a: { type: "number" }, b: { type: "number" } }
  })
};

/**
 * Scripted model that, given a forge engine:
 *  TURN 1 — calls forge_tool to create an adder (the agent identifies its own gap),
 *  TURN 2 — calls the freshly-forged add_numbers tool with NEW inputs,
 *  TURN 3 — finishes.
 * It records the tool schemas offered each turn so the test can prove visibility.
 */
class ForgeThenUseProvider implements ModelProvider {
  readonly id = "forge-model";
  readonly supports = ["text"] as const;
  private turn = 0;
  readonly offeredToolNamesByTurn: string[][] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.turn += 1;
    this.offeredToolNamesByTurn.push((request.tools ?? []).map((t) => t.name));
    if (this.turn === 1) {
      return {
        content: "No adder exists — forging one.",
        toolCalls: [{ id: "f1", name: "forge_tool", arguments: { capability: "add_numbers", reason: "no adder tool exists" } }]
      };
    }
    if (this.turn === 2) {
      return {
        content: "Using the forged adder.",
        toolCalls: [{ id: "u1", name: "add_numbers", arguments: { a: 20, b: 22 } }]
      };
    }
    return { content: "Done." };
  }
}

describe("executable forge — agent forges a tool then USES it in the same run", () => {
  it("forges add_numbers on turn 1, the runtime makes it visible, and the model CALLS it on turn 2 for a real computed result", async () => {
    const provider = new ForgeThenUseProvider();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      maxTurns: 4,
      toolForgeEngine: new RuntimeToolForge({ codegen: e2eAdderCodegen })
    });
    // Explicit allowlist that does NOT name forge_tool or add_numbers — the visibility seam must add them.
    const forgingAgent: AgentSpec = {
      id: "forger",
      name: "Forger",
      instructions: "Forge tools you lack, then use them.",
      model: "forge-model",
      tools: [],
      sandbox: { mode: "none" }
    };

    const output = await runtime.run(forgingAgent, { input: "sum 20 and 22", sessionId: "forge-e2e" });

    // 1. forge_tool was OFFERED on turn 1 (visibility seam added it to the empty allowlist); improve_tool is not,
    //    since this forge cannot repair (no health ledger, store or selfHeal: canRepair() is false).
    expect(provider.offeredToolNamesByTurn[0]).toContain("forge_tool");
    expect(provider.offeredToolNamesByTurn[0]).not.toContain("improve_tool");
    // 2. the forged add_numbers became OFFERED on turn 2 (synced into the allowlist after adoption).
    expect(provider.offeredToolNamesByTurn[1]).toContain("add_numbers");
    // 3. a tool_forge.adopted trace fired for the forged tool.
    const adopted = trace.events.filter((e) => e.kind === "tool_forge.adopted");
    expect(adopted.some((e) => (e.data as { tool?: string }).tool === "add_numbers")).toBe(true);
    // 4. THE PAYOFF: the forged tool actually RAN its forged code on the model's turn-2 inputs.
    const addResult = output.toolResults.find((r) => r.name === "add_numbers");
    expect(addResult).toBeDefined();
    expect(addResult!.ok).toBe(true);
    expect(addResult!.content).toEqual({ sum: 42 });
  });

  it("DEFAULT-OFF: with no toolForgeEngine, forge controls are never offered (byte-identical)", async () => {
    const provider = new ForgeThenUseProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      maxTurns: 2
    });
    const agentNoForge: AgentSpec = {
      id: "plain",
      name: "Plain",
      instructions: "x",
      model: "forge-model",
      tools: [],
      sandbox: { mode: "none" }
    };
    await runtime.run(agentNoForge, { input: "hi", sessionId: "no-forge" });
    expect(provider.offeredToolNamesByTurn[0]).not.toContain("forge_tool");
    expect(provider.offeredToolNamesByTurn[0]).not.toContain("improve_tool");
  });

  it("strict tool allowlist neither offers nor executes runtime-injected forge controls", async () => {
    const provider = new ForgeThenUseProvider();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      maxTurns: 2,
      toolForgeEngine: new RuntimeToolForge({ codegen: e2eAdderCodegen })
    });
    const nestedAgent: AgentSpec = {
      id: "strict-nested-agent",
      name: "Strict nested agent",
      instructions: "Use only explicitly assigned tools.",
      model: "forge-model",
      tools: [],
      sandbox: { mode: "none" }
    };

    const output = await runtime.run(
      nestedAgent,
      { input: "sum 20 and 22", sessionId: "strict-forge-e2e" },
      { strictToolAllowlist: true }
    );

    expect(provider.offeredToolNamesByTurn[0]).not.toContain("forge_tool");
    expect(provider.offeredToolNamesByTurn[0]).not.toContain("improve_tool");
    expect(output.toolResults[0]).toMatchObject({
      name: "forge_tool",
      ok: false,
      metadata: { runtimeToolDenied: true }
    });
    expect(trace.events.some((event) => event.kind === "tool_forge.adopted")).toBe(false);
  });
});

describe("executable forge via createOmega/runAgent (the chat construction path)", () => {
  it("runAgent forwards toolForgeEngine so the agent forges + uses a tool through createOmega", async () => {
    const provider = new ForgeThenUseProvider();
    const output = await runAgent(
      {
        id: "forger-app",
        name: "ForgerApp",
        instructions: "Forge tools you lack, then use them.",
        model: "forge-model",
        tools: [],
        sandbox: { mode: "none" }
      },
      "sum 20 and 22",
      {
        providers: [provider],
        tools: new ToolRegistry(),
        toolForgeEngine: new RuntimeToolForge({ codegen: e2eAdderCodegen })
      }
    );
    // forge_tool was offered (createOmega/runAgent forwarded the engine → registered + visible); improve_tool only with canRepair()
    expect(provider.offeredToolNamesByTurn[0]).toContain("forge_tool");
    expect(provider.offeredToolNamesByTurn[0]).not.toContain("improve_tool");
    // and the forged tool ran for real through the createOmega path
    const addResult = output.toolResults.find((r) => r.name === "add_numbers");
    expect(addResult?.ok).toBe(true);
    expect(addResult?.content).toEqual({ sum: 42 });
  });
});
