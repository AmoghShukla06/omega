import { describe, expect, it } from "vitest";
import {
  agentStep,
  agentBuilderFirstRunEvidencePacketToJson,
  approvalStep,
  waitStep,
  apiTools,
  checkFrameworkBundleFiles,
  contentParts,
  createOmegaAppFromBrief,
  createAgentBuilderPlanFromBrief,
  createFrameworkReleaseCommandPlanStatus,
  createOmega,
  createRetryingModelProvider,
  createFrameworkBundle,
  createAgentReleaseRecord,
  createOmegaAppProofReleaseEvidence,
  defineWorkflow,
  defineTeam,
  echoModel,
  evalSuite,
  eventPart,
  firstRunEvidencePacket,
  agent,
  decisionStep,
  frameworkBundleToFiles,
  frameworkReleaseCommandPlanFromManifest,
  gatewayModel,
  imagePart,
  InMemoryTraceSink,
  inputStep,
  chatCompletionsModel,
  jsonArrayOutput,
  jsonObjectOutput,
  jsonObjectSchema,
  runAgent,
  modelRouter,
  OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL,
  structuredResponsesModel,
  outputStep,
  parseEvalSuite,
  RuntimeToolForge,
  parseFrameworkBundleManifest,
  parseWorkflowEvalSuite,
  simulationScenario,
  SkillRegistry,
  teamProtocol,
  tool,
  toolStep,
  workflowCommunicationOptimizationJudges,
  WorkflowOptimizer,
  workflowEdge,
  type AgentSpec,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "./index.js";
import { ManagedAgentError } from "./harness-os/managed/errors.js";

class ToolFirstModel implements ModelProvider {
  readonly id = "tool-first";
  readonly supports = ["text"] as const;
  private calls = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "Checking status.",
        toolCalls: [
          {
            id: "call_workspace_health",
            name: "workspace_health",
            arguments: { component: "framework" }
          }
        ]
      };
    }

    const toolMessage = [...request.messages].reverse().find((message) => message.role === "tool");
    return {
      content: `Done: ${toolMessage?.content ?? "missing tool result"}`,
      learningSignals: [
        {
          kind: "procedure",
          content: "Use workspace_health before reporting framework readiness.",
          confidence: 0.9,
          tags: ["framework"]
        }
      ]
    };
  }
}

class StaticJsonModel implements ModelProvider {
  readonly supports = ["text"] as const;
  lastRequest: ModelRequest | undefined;

  constructor(readonly id: string, private readonly content: string) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.lastRequest = request;
    return { content: this.content };
  }
}

class CaptureMultimodalModel implements ModelProvider {
  readonly id = "capture-multimodal";
  readonly supports = ["text", "image", "audio", "video", "file", "event"] as const;
  lastRequest: ModelRequest | undefined;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.lastRequest = request;
    return { content: "captured multimodal input" };
  }
}

class SessionProbeModel implements ModelProvider {
  readonly id = "session-probe";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const toolMessage = [...request.messages].reverse().find((message) => message.role === "tool");
    if (!toolMessage) {
      return {
        content: "Checking session.",
        toolCalls: [{
          id: "call_session_probe",
          name: "session_probe",
          arguments: {}
        }]
      };
    }

    return { content: String(toolMessage.content) };
  }
}

class HandoffSupervisorModel implements ModelProvider {
  readonly id = "handoff-supervisor";
  readonly supports = ["text"] as const;

  async generate(): Promise<ModelResponse> {
    return {
      content: "Routing this to the billing specialist.",
      handoff: { toAgentId: "worker", reason: "Resolve the billing question." }
    };
  }
}

// Echoes an account id that only appears in the CARRIED conversation history, so the test fails
// (rather than passing green) if the handoff did not route to this agent with the transcript.
class HandoffWorkerModel implements ModelProvider {
  readonly id = "handoff-worker";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const joined = request.messages
      .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
      .join(" | ");
    const match = joined.match(/ACME-\d+/);
    return { content: match ? `Resolved account ${match[0]}.` : "No account found in context." };
  }
}

// Validates OpenAI-style ordering: a tool result must follow a prior assistant tool call with the
// same id, and every tool call must be answered. A malformed replayed transcript fails this.
function toolTranscriptPairingValid(messages: ModelRequest["messages"]): boolean {
  const seen = new Set<string>();
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.toolCalls)) {
      for (const call of message.toolCalls) {
        seen.add(call.id);
        pending.add(call.id);
      }
    }
    if (message.role === "tool") {
      if (!message.toolCallId || !seen.has(message.toolCallId)) {
        return false;
      }
      pending.delete(message.toolCallId);
    }
  }
  return pending.size === 0;
}

// Supervisor that investigates with a tool FIRST, then hands off — the realistic topology whose
// transcript carries assistant.toolCalls + tool-result pairs into the target's provider call.
class HandoffSupervisorWithToolModel implements ModelProvider {
  readonly id = "handoff-supervisor-tool";
  readonly supports = ["text"] as const;
  private calls = 0;

  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "Looking up the account first.",
        toolCalls: [{ id: "call_lookup", name: "lookup_account", arguments: {} }]
      };
    }
    return {
      content: "Routing to billing.",
      handoff: { toAgentId: "worker", reason: "Resolve the billing question." }
    };
  }
}

// Requests a handoff the way a real model would: by CALLING the reserved omega_handoff tool the
// runtime auto-exposes to handoff-enabled agents (rather than setting response.handoff directly).
class HandoffToolSupervisorModel implements ModelProvider {
  readonly id = "handoff-tool-supervisor";
  readonly supports = ["text"] as const;

  async generate(): Promise<ModelResponse> {
    return {
      content: "Handing off to billing.",
      toolCalls: [{ id: "call_handoff", name: "omega_handoff", arguments: { agent: "worker", reason: "Resolve the billing question." } }]
    };
  }
}

// Streaming supervisor that requests a handoff the way a real STREAMING model does: it emits the
// reserved omega_handoff tool call as a mid-turn stream event (not via the buffered generate()
// path). This exercises the tool-call channel through collectModelStream -> runtime conversion.
class StreamingHandoffToolSupervisorModel implements ModelProvider {
  readonly id = "streaming-handoff-tool-supervisor";
  readonly supports = ["text"] as const;

  async generate(): Promise<ModelResponse> {
    throw new Error("generate must not be used for the streaming handoff supervisor");
  }

  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "Handing off to billing." };
    yield {
      kind: "model.stream.tool_call",
      toolCall: { id: "call_handoff", name: "omega_handoff", arguments: { agent: "worker", reason: "Resolve the billing question." } }
    };
  }
}

// Streaming supervisor that emits a FIRST-CLASS model.stream.handoff event (the forward-looking
// native-handoff channel collectModelStream already folds into response.handoff) — no tool call.
class StreamingNativeHandoffSupervisorModel implements ModelProvider {
  readonly id = "streaming-native-handoff-supervisor";
  readonly supports = ["text"] as const;

  async generate(): Promise<ModelResponse> {
    throw new Error("generate must not be used for the streaming native-handoff supervisor");
  }

  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "Routing to billing." };
    yield {
      kind: "model.stream.handoff",
      handoff: { toAgentId: "worker", reason: "Resolve the billing question." }
    };
  }
}

// Worker that REJECTS a malformed replayed transcript (so a pairing bug fails red), then resolves
// from an account id that only ever appears in the carried tool-result message.
class HandoffWorkerValidatingModel implements ModelProvider {
  readonly id = "handoff-worker-validating";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (!toolTranscriptPairingValid(request.messages)) {
      return { content: "MALFORMED_TRANSCRIPT" };
    }
    const joined = request.messages
      .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
      .join(" | ");
    const match = joined.match(/ACME-\d+/);
    return { content: match ? `Resolved account ${match[0]}.` : "No account found in context." };
  }
}

// Same answer as HandoffWorkerModel, but counts calls so a test can prove the target was never run.
class CountingHandoffWorkerModel extends HandoffWorkerModel {
  calls = 0;

  override async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    return super.generate(request);
  }
}

// Streaming handoff target: its only output is a stream delta, so a caller's onModelStreamEvent sees
// "worker streamed delta" only if the routed hop was run with the caller's stream callback.
class StreamingHandoffWorkerModel implements ModelProvider {
  readonly id = "handoff-worker";
  readonly supports = ["text"] as const;

  async generate(): Promise<ModelResponse> {
    throw new Error("generate must not be used for the streaming handoff worker");
  }

  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "worker streamed delta" };
  }
}

// Streams a JSON object in two deltas, for structured runs that stream.
class StreamingJsonModel implements ModelProvider {
  readonly id = "streaming-json";
  readonly supports = ["text"] as const;

  async generate(): Promise<ModelResponse> {
    throw new Error("generate must not be used for the streaming JSON model");
  }

  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "{\"ok\":" };
    yield { kind: "model.stream.delta", content: "true}" };
  }
}

class RepeatingToolModel implements ModelProvider {
  readonly id = "repeating-tool";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (!request.messages.some((message) => message.role === "tool")) {
      return {
        content: "Checking runtime evidence.",
        toolCalls: [{
          id: "call_policy_search",
          name: "policy_search",
          arguments: { query: "release policy" }
        }]
      };
    }

    const toolMessage = [...request.messages].reverse().find((message) => message.role === "tool");
    return {
      content: `Handled tool result: ${toolMessage?.content ?? "missing"}`
    };
  }
}

class ApiToolModel implements ModelProvider {
  readonly id = "api-tool-model";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (!request.messages.some((message) => message.role === "tool")) {
      return {
        content: "Checking API.",
        toolCalls: [{
          id: "call_api_status",
          name: "ops_getStatus",
          arguments: { query: { verbose: true } }
        }]
      };
    }
    const toolMessage = [...request.messages].reverse().find((message) => message.role === "tool");
    return {
      content: `API result: ${toolMessage?.content ?? "missing"}`
    };
  }
}

describe("high-level Omega framework API", () => {
  it("runs through the canonical controller without changing direct-app behavior", async () => {
    const provider = new StaticJsonModel("canonical-framework", "framework output unchanged");
    const assistant = agent({
      name: "Canonical Framework Agent",
      instructions: "Return the provider response.",
      model: provider.id
    });
    const app = createOmega({
      providers: [provider],
      agents: [assistant],
      defaultAgent: assistant.spec.id,
      controller: {
        organProfileId: "omega-organ-profile/framework-test-v1",
        budgetMode: "unbounded",
        resolvedRuntime: {
          organs: [],
          approval: { mode: "deny", riskThreshold: "high" },
          memory: { mode: "in-memory", durability: "none" },
          sandbox: { kind: "local" },
          policy: { mode: "none", budgetMode: "unbounded" }
        }
      }
    });

    const output = await app.run("Keep the direct behavior unchanged.");

    expect(output.content).toBe("framework output unchanged");
    expect(app.runtime).toBe(app.controller.runtime);
    expect(app.controller.protocol).toBe(OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL);
    expect(app.controller.receipt).toMatchObject({
      protocol: OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL,
      identity: {
        organProfileId: "omega-organ-profile/framework-test-v1",
        budgetMode: "unbounded",
        resolvedRuntime: {
          sandbox: { kind: "local" },
          memory: { mode: "in-memory", durability: "none" }
        }
      }
    });
  });

  it("turns a plain brief into a runnable app plus proof-bearing artifacts", async () => {
    const created = createOmegaAppFromBrief(
      "Create an enterprise support agent that remembers customer context, reviews handoffs, and proves readiness before release."
    );

    const output = await created.app.run("Check the first agent path.");
    const workflowOutput = await created.app.runWorkflow(created.workflow, "Prove the generated workflow can run.");

    expect(created.agent.spec).toMatchObject({
      id: "enterprise_support_agent",
      model: "echo",
      memory: expect.objectContaining({ enabled: true }),
      learning: expect.objectContaining({ mode: "supervised" })
    });
    expect(created.agent.tools.map((item) => item.name)).toEqual(created.agent.spec.tools);
    expect(String(output.content)).toContain("Echo:");
    expect(["succeeded", "waiting"]).toContain(workflowOutput.status);
    expect(workflowOutput.steps.length).toBeGreaterThan(0);
    expect(created.plan.firstRun.lifecycle?.map((stage) => stage.id)).toEqual(["create", "connect", "prove", "operate", "learn", "ship"]);
    expect(created.evalSuite.id).toContain("first-run-eval");
    expect(created.simulationScenario.id).toContain("first-run-simulation");
    expect(created.bundle).toMatchObject({
      id: "enterprise-support-agent-brief-bundle",
      metadata: {
        omega: {
          framework: expect.objectContaining({
            source: "@omega/core/framework",
            authoringEntrypoint: "createOmegaAppFromBrief",
            briefCategory: "enterprise"
          })
        }
      }
    });
    expect(created.bundle?.agentSpecs.map((item) => item.id)).toEqual([created.agent.spec.id]);
    expect(created.bundle?.workflows.map((item) => item.id)).toEqual([created.workflow.id]);
    expect(created.bundle?.evalSuites).toHaveLength(1);
    expect(created.bundle?.workflowEvalSuites).toHaveLength(1);
  }, 15_000);

  it("supports brief bundle overrides and bundle-free app creation", async () => {
    const withoutBundle = createOmegaAppFromBrief(
      "Create a personal planning agent with reviewed lessons.",
      { bundle: false }
    );
    const output = await withoutBundle.app.run("Check the bundle-free path.");

    expect(withoutBundle.bundle).toBeUndefined();
    expect(String(output.content)).toContain("Echo:");

    const withCustomBundle = createOmegaAppFromBrief(
      "Create an engineering agent that reviews repository evidence.",
      {
        bundle: {
          name: "Custom Brief Bundle",
          version: "1.2.3",
          cases: [{
            id: "custom-smoke",
            input: "Run custom smoke evidence.",
            expectedOutputContains: "Echo:"
          }]
        }
      }
    );

    expect(withCustomBundle.bundle).toMatchObject({
      name: "Custom Brief Bundle",
      version: "1.2.3"
    });
    expect(withCustomBundle.bundle?.evalSuites[0]?.cases.map((item) => item.id)).toEqual(["custom-smoke"]);
  }, 15_000);

  it("defines and runs a tool-using agent without manually wiring registries", async () => {
    const workspaceHealth = tool({
      name: "workspace_health",
      description: "Reports health for a workspace component.",
      inputSchema: jsonObjectSchema({ component: "string" }),
      execute(input, context) {
        void context;
        return {
          component: String(input.component),
          status: "ok"
        };
      }
    });
    const assistant = agent({
      name: "Framework Assistant",
      instructions: "Use tools when useful and retain reviewed lessons.",
      model: "tool-first",
      tools: [workspaceHealth],
      memory: "workspace",
      learning: "reviewed",
      sandbox: "none"
    });
    const app = createOmega({
      providers: [new ToolFirstModel()],
      agents: [assistant]
    });

    const output = await app.run("Is the framework ready?", {
      userId: "user_framework",
      sessionId: "session_framework",
      workspaceId: "workspace_framework"
    });

    expect(assistant.spec).toMatchObject({
      id: "framework-assistant",
      model: "tool-first",
      tools: ["workspace_health"],
      memory: {
        enabled: true,
        scopes: ["workspace", "agent", "session"]
      },
      learning: {
        mode: "supervised"
      },
      sandbox: {
        mode: "none"
      }
    });
    expect(output.toolResults).toHaveLength(1);
    expect(workspaceHealth.inputSchema).toEqual({
      type: "object",
      properties: {
        component: { type: "string" }
      },
      required: ["component"],
      additionalProperties: false
    });
    expect(output.toolResults[0]).toMatchObject({
      name: "workspace_health",
      ok: true
    });
    expect(output.learningItems).toHaveLength(1);
    expect(String(output.content)).toContain("framework");
  });

  it("imports env-backed API tools into the high-level app surface without exposing credentials", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const tools = apiTools(apiToolFixture(), {
      namePrefix: "ops_",
      serverVariables: { region: "eu" },
      credentials: { bearerAuth: { env: "OPS_TOKEN" } },
      env: { OPS_TOKEN: "secret-token" },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        return new Response(JSON.stringify({ status: "green" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    const assistant = agent({
      name: "API Operator",
      instructions: "Use governed API tools.",
      model: "api-tool-model",
      tools
    });
    const app = createOmega({
      providers: [new ApiToolModel()],
      agents: [assistant]
    });

    const output = await app.run("Check status.");

    expect(assistant.spec.tools).toEqual(["ops_getStatus"]);
    expect(JSON.stringify(app.tools.schemas())).not.toContain("secret-token");
    expect(output.toolResults[0]).toMatchObject({
      name: "ops_getStatus",
      ok: true
    });
    expect(requests[0]?.url).toBe("https://eu.ops.example.test/status?verbose=true");
    expect((requests[0]?.init.headers as Headers).get("authorization")).toBe("Bearer secret-token");
  });

  it("authors portable multimodal content for app runs and conformance cases", async () => {
    const model = new CaptureMultimodalModel();
    const reviewer = agent({
      id: "multimodal-reviewer",
      name: "Multimodal Reviewer",
      instructions: "Inspect every provided content packet.",
      model: "capture-multimodal",
      modalities: ["text", "image", "event"],
      memory: false
    });
    const app = createOmega({
      providers: [model],
      agents: [reviewer]
    });
    const input = contentParts(
      "Inspect the release board.",
      imagePart("https://files.example/release-board.png", { source: "framework-test" }),
      eventPart("operator.selection", { target: "risk-panel" })
    );

    const output = await app.run(input);
    const userMessage = model.lastRequest?.messages.find((message) => message.role === "user");
    const suite = evalSuite({
      name: "Multimodal Smoke",
      cases: [{ id: "content-packets", input, expectedOutputContains: "captured" }]
    });

    expect(output.content).toBe("captured multimodal input");
    expect(userMessage?.content).toEqual(input);
    expect(suite.cases[0]?.input).toEqual(input);
  });

  it("keeps session identity ergonomic while preserving run input evidence", async () => {
    const sessionProbe = tool({
      name: "session_probe",
      description: "Reports the active runtime session context.",
      execute(_input, context) {
        return {
          sessionId: context.sessionId,
          userId: context.userId ?? "",
          workspaceId: context.workspaceId ?? "",
          source: typeof context.metadata?.source === "string" ? context.metadata.source : ""
        };
      }
    });
    const assistant = agent({
      id: "session-assistant",
      name: "Session Assistant",
      instructions: "Report the active session.",
      model: "session-probe",
      tools: [sessionProbe],
      memory: "session"
    });
    const reporter = agent({
      id: "session-reporter",
      name: "Session Reporter",
      instructions: "Return the active session as JSON.",
      model: "session-probe",
      tools: [sessionProbe],
      memory: "session",
      output: jsonObjectOutput({
        sessionId: "string",
        userId: "string",
        workspaceId: "string",
        source: "string"
      })
    });
    const app = createOmega({
      providers: [new SessionProbeModel()],
      agents: [assistant, reporter]
    });
    const session = app.session({
      agentId: "session-assistant",
      sessionId: "session_framework",
      userId: "user_framework",
      workspaceId: "workspace_framework",
      metadata: { source: "framework-session" }
    });

    const output = await session.run("What session is active?");
    const parsed = JSON.parse(String(output.content)) as Record<string, string>;
    const structured = await session.runJson<{ sessionId: string; source: string }>(
      "session-reporter",
      "Return session JSON."
    );

    expect(session.id).toBe("session_framework");
    expect(output.sessionId).toBe("session_framework");
    expect(parsed).toMatchObject({
      sessionId: "session_framework",
      userId: "user_framework",
      workspaceId: "workspace_framework",
      source: "framework-session"
    });
    expect(structured.value).toMatchObject({
      sessionId: "session_framework",
      source: "framework-session"
    });
  });

  it("builds a self-contained multi-agent team workflow", async () => {
    const drafter = agent({
      id: "drafter",
      name: "Drafter",
      instructions: "Draft the answer.",
      memory: false
    });
    const reviewer = agent({
      id: "reviewer",
      name: "Reviewer",
      instructions: "Review the draft.",
      memory: false
    });
    const app = createOmega();
    const team = defineTeam({
      name: "Draft Review Team",
      agents: [drafter, reviewer]
    });

    const output = await app.runWorkflow(team, "ship a small API");

    expect(team.nodes.map((node) => node.id)).toEqual(["input", "agent_1_drafter", "agent_2_reviewer", "final"]);
    expect(output.status).toBe("succeeded");
    expect(output.steps.filter((step) => step.runtimeRunId !== undefined)).toHaveLength(2);
    expect(JSON.stringify(output.output)).toContain("Echo:");
  });

  it("turns team protocol presets into native communication eval and optimization gates", async () => {
    const profile = teamProtocol({
      preset: "handoff-review",
      id: "review-team-protocol",
      maxInteractionLatencyMs: 120_000
    });
    const governedJudges = workflowCommunicationOptimizationJudges(teamProtocol({
      preset: "governed-deliberation",
      id: "governed-review-protocol"
    }));
    const drafter = agent({
      id: "protocol-drafter",
      name: "Protocol Drafter",
      instructions: "Draft the answer.",
      memory: false
    });
    const reviewer = agent({
      id: "protocol-reviewer",
      name: "Protocol Reviewer",
      instructions: "Review the answer.",
      memory: false
    });
    const team = defineTeam({
      id: "protocol-review-team",
      name: "Protocol Review Team",
      agents: [drafter, reviewer],
      protocol: profile
    });

    const bundle = createFrameworkBundle({
      id: "protocol-bundle",
      name: "Protocol Bundle",
      agents: [drafter, reviewer],
      workflows: [team],
      cases: [{ id: "smoke", input: "omega", expectedOutputContains: "Echo:" }]
    });
    const workflowSuite = bundle.workflowEvalSuites[0]!;
    const workflowPlan = bundle.optimizationPlans.find((plan) => plan.kind === "workflow");
    if (workflowPlan?.kind !== "workflow") {
      throw new Error("Expected workflow optimization plan.");
    }

    expect(team.metadata).toMatchObject({
      omega: {
        framework: {
          communicationProfileId: "review-team-protocol",
          communicationProfile: expect.objectContaining({
            requiredMessageIntents: ["delegation", "handoff", "response"],
            minHandoffs: 1,
            maxTopologyDensity: 0.5,
            maxInteractionLatencyMs: 120000
          })
        }
      }
    });
    expect(workflowSuite.judges?.map((judge) => judge.id)).toEqual(expect.arrayContaining([
      "review-team-protocol.message.delegation",
      "review-team-protocol.message.handoff",
      "review-team-protocol.message.response",
      "review-team-protocol.handoff_integrity",
      "review-team-protocol.communication_policy",
      "review-team-protocol.communication_topology",
      "agent-communication-efficiency",
      "agent-communication-topology",
      "agent-coordination-quality",
      "agent-operational-tradeoff"
    ]));
    expect(governedJudges.find((judge) => judge.id === "governed-review-protocol.society_resolution")).toMatchObject({
      kind: "workflow.agent.society_resolution",
      params: {
        min: 1,
        requireReady: true,
        requireNoWarnings: true
      }
    });
    expect(workflowSuite.judges?.find((judge) => judge.id === "agent-communication-efficiency")).toMatchObject({
      kind: "workflow.agent.communication_efficiency",
      params: expect.objectContaining({
        minUsefulInteractionRatio: 0.75,
        maxRedundantMessages: 0,
        maxMessagesPerUsefulInteraction: 3
      })
    });
    expect(workflowSuite.judges?.find((judge) => judge.id === "agent-communication-topology")).toMatchObject({
      kind: "workflow.agent.communication_topology",
      params: expect.objectContaining({
        maxFanout: 1,
        maxDisconnectedComponents: 0,
        maxDuplicateEdges: 0,
        maxEventsPerRoute: 3
      })
    });
    expect(workflowSuite.judges?.find((judge) => judge.id === "agent-coordination-quality")).toMatchObject({
      kind: "workflow.agent.coordination_quality",
      threshold: 0.9,
      params: expect.objectContaining({
        minMessages: 3,
        minContextLeases: 3,
        requireTaskCoverage: true,
        minDelegations: 2,
        maxCircularDelegationCycles: 0
      })
    });
    expect(workflowPlan.communicationProfile).toMatchObject({
      id: "review-team-protocol",
      requiredMessageIntents: ["delegation", "handoff", "response"],
      minTopologyPeers: 2,
      maxTopologyDensity: 0.5
    });

    const result = await new WorkflowOptimizer({
      candidates: workflowPlan.candidates,
      evalSuites: workflowPlan.evalSuites,
      communicationProfile: workflowPlan.communicationProfile,
      runtimeFactory: () => createOmega().runtime
    }).run();
    expect(result.baseline.passed).toBe(true);

    const files = frameworkBundleToFiles(bundle, { basePath: "dist/protocol" });
    const manifestFile = files.find((file) => file.kind === "manifest");
    const planFile = files.find((file) => file.kind === "workflow_optimization_plan");
    expect(planFile?.content).toMatchObject({
      communicationProfile: expect.objectContaining({
        id: "review-team-protocol",
        minHandoffs: 1,
        maxTopologyDensity: 0.5,
        maxPolicyViolations: 0
      })
    });
    const releaseCommandPlan = (manifestFile?.content as {
      metadata?: {
        omega?: {
          framework?: {
	            releaseCommandPlan?: {
	              commands?: Array<{ args?: string[]; consumes?: string[]; produces?: string[]; stdoutPath?: string; metadata?: Record<string, unknown> }>;
	            };
          };
        };
      };
	    }).metadata?.omega?.framework?.releaseCommandPlan;
    const protocolEvolutionCommand = releaseCommandPlan?.commands?.find((command) => command.args?.includes("evolve-protocol"));
    expect(protocolEvolutionCommand?.args).toEqual(expect.arrayContaining([
      "workflow",
      "communication-policy",
      "evolve-protocol",
      "--workflow-eval-result",
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-eval.workflow-eval.json",
      "--workflow-optimization-plan",
      "dist/protocol/optimizations/protocol-bundle-protocol-review-team-workflow-optimization.json",
      "--workflow-optimization-result",
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.workflow-optimization.json",
      "--protocol-id",
      "review-team-protocol",
      "--workflow-id",
      "protocol-review-team",
      "--learning-artifact-plan-out",
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.protocol-learning.json",
      "--out",
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.protocol-evolution.json"
    ]));
    expect(protocolEvolutionCommand?.consumes).toEqual(expect.arrayContaining([
      "dist/protocol/agents/protocol-drafter.json",
      "dist/protocol/optimizations/protocol-bundle-protocol-review-team-workflow-optimization.json",
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-eval.workflow-eval.json",
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.workflow-optimization.json"
    ]));
    expect(protocolEvolutionCommand?.produces).toEqual(expect.arrayContaining([
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.protocol-evolution.json",
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.protocol-learning.json"
    ]));
    expect(protocolEvolutionCommand?.stdoutPath).toBe(".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.protocol-evolution-response.json");
    expect(protocolEvolutionCommand?.metadata).toMatchObject({
      kind: "workflow_protocol_evolution",
      workflowId: "protocol-review-team",
      protocolId: "review-team-protocol"
    });
	    const workflowReleaseCommand = releaseCommandPlan?.commands?.find((command) => command.args?.includes("--auto-workflow-communication-policy"));
	    expect(workflowReleaseCommand?.args).toEqual(expect.arrayContaining([
      "release",
      "create",
      "--framework-check-result",
      ".omega/framework/protocol-bundle.framework-check.json",
      "--workflow-optimization-result",
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.workflow-optimization.json",
      "--auto-workflow-communication-policy",
      "--workflow-communication-policy-store",
      ".omega/workflow-communication-policies.json",
	      "--workflow-id",
	      "protocol-review-team"
	    ]));
    expect(workflowReleaseCommand?.consumes).toEqual(expect.arrayContaining([
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.protocol-evolution.json",
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.protocol-learning.json",
      ".omega/framework/protocol-bundle-protocol-review-team-workflow-optimization.protocol-evolution-response.json"
    ]));
    const policyIndex = workflowReleaseCommand?.args?.indexOf("--policy") ?? -1;
    expect(policyIndex).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(workflowReleaseCommand?.args?.[policyIndex + 1] ?? "{}")).toMatchObject({
      requireWorkflowCommunicationProfileEvidence: true,
      requireWorkflowCommunicationPolicyEvidence: true
    });
  });

  it("adds shared-memory lease safety gates for workflows with mounted shared blocks", () => {
    const drafter = agent({
      id: "memory-drafter",
      name: "Memory Drafter",
      instructions: "Draft the answer.",
      memory: false
    });
    const reviewer = agent({
      id: "memory-reviewer",
      name: "Memory Reviewer",
      instructions: "Review with shared release evidence.",
      memory: {
        enabled: true,
        scopes: ["workspace"],
        sharedBlockIds: ["memblock_release_review"],
        contextBudget: 512
      }
    });
    const team = defineTeam({
      id: "memory-review-team",
      name: "Memory Review Team",
      agents: [drafter, reviewer]
    });

    const bundle = createFrameworkBundle({
      id: "memory-bundle",
      name: "Memory Bundle",
      agents: [drafter, reviewer],
      workflows: [team],
      cases: [{ id: "smoke", input: "omega" }]
    });
    const workflowSuite = bundle.workflowEvalSuites[0]!;

    expect(workflowSuite.judges?.find((judge) => judge.id === "shared-memory-lease-safety")).toMatchObject({
      kind: "workflow.memory.shared_lease",
      params: expect.objectContaining({
        min: 1,
        operation: "read",
        requireKnownRefs: true,
        requireBlockAttachment: true,
        allowedMemoryScopes: ["workspace"]
      })
    });
  });

  it("reviews workflow communication evidence from the high-level app API", async () => {
    const drafter = agent({
      id: "review-api-drafter",
      name: "Review API Drafter",
      instructions: "Draft the response.",
      memory: false
    });
    const reviewer = agent({
      id: "review-api-reviewer",
      name: "Review API Reviewer",
      instructions: "Review the response.",
      memory: false
    });
    const app = createOmega({ agents: [drafter, reviewer] });
    const team = defineTeam({
      name: "Review API Team",
      agents: [drafter, reviewer],
      protocol: teamProtocol("handoff-review")
    });

    const output = await app.runWorkflow(team, "review the launch note");
    const review = await app.reviewCommunication(output.traceId);
    const sessionReview = await app.session().reviewCommunication({
      traceId: output.traceId
    }, {
      requireCommitments: false,
      requireGovernance: false
    });

    expect(review.summary.counts).toMatchObject({
      messages: 3,
      tasks: 2,
      leases: 3
    });
    expect(review.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "protocol_events", status: "pass" }),
      expect.objectContaining({ id: "peer_routes", status: "pass" }),
      expect.objectContaining({ id: "context_leases", status: "pass" })
    ]));
    // A plain team is not asked for commitments by default (cap:599); asking still works.
    expect(review.ready).toBe(true);
    const strict = await app.reviewCommunication(output.traceId, { requireCommitments: true });
    expect(strict.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "capture_commitments" })
    ]));
    expect(sessionReview.ready).toBe(true);
    expect(sessionReview.actions).toEqual([]);
  });

  it("builds a portable workflow from high-level agent and tool steps", async () => {
    const uppercase = tool({
      name: "uppercase",
      description: "Uppercase the provided value.",
      inputSchema: { value: "string" },
      execute(input) {
        return { value: String(input.value).toUpperCase() };
      }
    });
    const drafter = agent({
      id: "draft",
      name: "Draft",
      instructions: "Draft.",
      memory: false
    });
    const reviewer = agent({
      id: "review",
      name: "Review",
      instructions: "Review.",
      memory: false
    });
    const flow = defineWorkflow({
      name: "Draft Normalize Review",
      steps: [
        agentStep("draft", drafter),
        toolStep("normalize", uppercase, { arguments: { value: "{{nodes.draft.content}}" } }),
        agentStep("review", reviewer, { inputFrom: "nodes.normalize.content.value" })
      ]
    });
    const app = createOmega();
    const streamEvents: string[] = [];

    const output = await app.runWorkflow(flow, "omega", {
      onEvent(event) {
        streamEvents.push(`${event.kind}:${event.nodeId ?? ""}`);
      }
    });

    expect(flow.workflow.nodes.map((node) => node.id)).toEqual(["input", "draft", "normalize", "review", "final"]);
    expect(flow.workflow.edges.map((edge) => `${edge.source}->${edge.target}`)).toEqual([
      "input->draft",
      "draft->normalize",
      "normalize->review",
      "review->final"
    ]);
    expect(flow.agents.map((item) => item.spec.id)).toEqual(["draft", "review"]);
    expect(flow.tools.map((item) => item.name)).toEqual(["uppercase"]);
    expect(output.status).toBe("succeeded");
    expect(output.output).toBe("Echo: ECHO: OMEGA");
    expect(output.steps.find((step) => step.nodeId === "normalize")?.toolResult?.ok).toBe(true);
    expect(streamEvents).toEqual(expect.arrayContaining(["workflow.step.finished:normalize", "workflow.finished:"]));
  });

  it("builds branch and approval workflows without hand-writing graph JSON", async () => {
    const routing = defineWorkflow({
      name: "Routing Flow",
      steps: [
        inputStep(),
        decisionStep("route", { input: { route: "{{input.route}}" } }),
        outputStep("fast", { input: "fast path" }),
        outputStep("fallback", { input: "fallback path" }),
        outputStep("done")
      ],
      outputNodeId: "done",
      edges: [
        workflowEdge("input", "route"),
        workflowEdge("route", "fast", { kind: "branch", condition: { path: "output.route", equals: "fast" } }),
        workflowEdge("route", "fallback", { kind: "fallback" }),
        workflowEdge("fast", "done"),
        workflowEdge("fallback", "done")
      ]
    });
    const approval = defineWorkflow({
      name: "Approval Flow",
      steps: [
        inputStep(),
        approvalStep("release", { approvalId: "ship", reason: "Approve ship." }),
        outputStep("final", { inputFrom: "nodes.release.approved" })
      ]
    });
    const app = createOmega();

    const routed = await app.runWorkflow(routing, { route: "slow" });
    const waiting = await app.runWorkflow(approval, { release: "omega" });
    const approved = await app.runWorkflow(approval, { release: "omega" }, {
      metadata: {
        workflowApprovals: {
          ship: { approved: true, reason: "ready" }
        }
      }
    });

    expect(routed.status).toBe("succeeded");
    expect(routed.output).toBe("fallback path");
    expect(routed.steps.map((step) => step.nodeId)).not.toContain("fast");
    expect(waiting.status).toBe("waiting");
    expect(waiting.output).toMatchObject({ waiting: { approvalId: "ship" } });
    expect(approved.status).toBe("succeeded");
    expect(approved.output).toBe(true);
  });

  it("runs structured JSON with an agent output contract and runtime parser", async () => {
    const schema = {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        count: { type: "integer" },
        labels: {
          type: "array",
          items: { type: "string" }
        }
      },
      required: ["ok", "count"],
      additionalProperties: false
    };
    const reporter = agent({
      name: "Structured Reporter",
      instructions: "Return the readiness report.",
      model: "json-reporter",
      output: {
        schema,
        description: "Machine-readable readiness status.",
        parse(value: JsonValue) {
          if (!isRecord(value) || typeof value.ok !== "boolean" || typeof value.count !== "number") {
            throw new Error("Unexpected readiness payload.");
          }
          return {
            ok: value.ok,
            count: value.count,
            labels: Array.isArray(value.labels) ? value.labels.map(String) : []
          };
        }
      }
    });
    const app = createOmega({
      providers: [new StaticJsonModel("json-reporter", "```json\n{\"ok\":true,\"count\":2,\"labels\":[\"core\"]}\n```")],
      agents: [reporter]
    });

    const result = await app.runJson<{ ok: boolean; count: number; labels: string[] }>("Report status.");

    expect(result.value).toEqual({ ok: true, count: 2, labels: ["core"] });
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(reporter.spec.instructions).toContain("Structured output contract");
    expect(reporter.spec.metadata).toMatchObject({
      omega: {
        framework: {
          output: {
            schema,
            description: "Machine-readable readiness status.",
            parser: "runtime"
          }
        }
      }
    });
  });

  it("fails structured runs when provider output violates the schema", async () => {
    const reporter = agent({
      name: "Strict Reporter",
      instructions: "Return JSON only.",
      model: "json-invalid",
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" }
        },
        required: ["ok"],
        additionalProperties: false
      }
    });
    const app = createOmega({
      providers: [new StaticJsonModel("json-invalid", "{\"ok\":true,\"extra\":\"blocked\"}")],
      agents: [reporter]
    });

    await expect(app.runJson("Report status.")).rejects.toThrow("$.extra is not allowed");
  });

  it("supports call-level structured output contracts", async () => {
    const model = new StaticJsonModel("json-call", "{\"ok\":true}");
    const reporter = agent({
      name: "Call Structured Reporter",
      instructions: "Return machine data.",
      model: "json-call"
    });
    const app = createOmega({
      providers: [model],
      agents: [reporter]
    });

    const result = await app.runJson<{ ok: boolean }>("Report status.", {
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" }
        },
        required: ["ok"],
        additionalProperties: false
      }
    });

    expect(result.value).toEqual({ ok: true });
    expect(model.lastRequest?.agent.instructions).toContain("Structured output contract");
    expect(reporter.spec.instructions).not.toContain("Structured output contract");
  });

  it("builds structured output contracts from shorthand helpers", async () => {
    const reporter = agent({
      name: "Shorthand Reporter",
      instructions: "Return the release report.",
      model: "json-shorthand",
      output: jsonObjectOutput<{ ok: boolean; labels: string[]; owner: { id: string } }>(
        {
          ok: "boolean",
          labels: ["string"],
          owner: {
            id: "string"
          }
        },
        {
          required: ["ok", "owner"],
          description: "Release readiness with ownership.",
          parse(value) {
            if (!isRecord(value) || typeof value.ok !== "boolean" || !Array.isArray(value.labels) || !isRecord(value.owner)) {
              throw new Error("Unexpected shorthand report.");
            }
            return {
              ok: value.ok,
              labels: value.labels.map(String),
              owner: {
                id: String(value.owner.id)
              }
            };
          }
        }
      )
    });
    const app = createOmega({
      providers: [new StaticJsonModel("json-shorthand", "{\"ok\":true,\"labels\":[\"release\"],\"owner\":{\"id\":\"ops\"}}")],
      agents: [reporter]
    });

    const result = await app.runJson("Report readiness.");

    expect(result.value).toEqual({ ok: true, labels: ["release"], owner: { id: "ops" } });
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(reporter.spec.metadata).toMatchObject({
      omega: {
        framework: {
          output: {
            description: "Release readiness with ownership.",
            parser: "runtime",
            schema: {
              type: "object",
              required: ["ok", "owner"],
              additionalProperties: false,
              properties: {
                ok: { type: "boolean" },
                labels: { type: "array", items: { type: "string" } },
                owner: {
                  type: "object",
                  additionalProperties: false,
                  required: ["id"],
                  properties: {
                    id: { type: "string" }
                  }
                }
              }
            }
          }
        }
      }
    });
  });

  it("supports array structured output helpers at call time", async () => {
    const model = new StaticJsonModel("json-array", "[{\"id\":\"gate-1\"}]");
    const reporter = agent({
      name: "Array Structured Reporter",
      instructions: "Return JSON.",
      model: "json-array"
    });
    const app = createOmega({
      providers: [model],
      agents: [reporter]
    });

    const result = await app.runJson<Array<{ id: string }>>("List gates.", {
      output: jsonArrayOutput({ id: "string" })
    });

    expect(result.value).toEqual([{ id: "gate-1" }]);
    expect(model.lastRequest?.agent.instructions).toContain("Structured output contract");
  });

  it("provides model shorthands that can be registered directly", async () => {
    const assistant = agent({
      name: "Echo Alias",
      instructions: "Echo back.",
      model: "friendly-echo"
    });
    const app = createOmega({
      providers: [echoModel("friendly-echo")],
      agents: [assistant]
    });

    const output = await app.run("hello");
    const chatProvider = chatCompletionsModel({ model: "frontier-test" });
    const gatewayProvider = gatewayModel({
      env: {
        OMEGA_MODEL_PROVIDER_ID: "configured-gateway",
        OMEGA_MODEL: "configured-frontier",
        OMEGA_MODEL_BASE_URL: "https://models.test/v1",
        OMEGA_MODEL_API_KEY: "test-secret"
      },
      fetch: async (input, init) => {
        expect(String(input)).toBe("https://models.test/v1/chat/completions");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-secret");
        const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
        expect(body.model).toBe("configured-frontier");
        return new Response(JSON.stringify({
          choices: [{ message: { content: "configured response" } }]
        }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
    });
    const responsesProvider = structuredResponsesModel({ model: "frontier-test" });
    const gatewayAgent = agent({
      id: "configured-agent",
      name: "Configured Agent",
      instructions: "Use the configured gateway.",
      model: "configured-gateway",
      memory: false,
      sandbox: "none"
    });
    const gatewayApp = createOmega({
      providers: [gatewayProvider],
      agents: [gatewayAgent],
      streaming: "off"
    });
    const configuredOutput = await gatewayApp.run("hello");

    expect(output.content).toBe("Echo: hello");
    expect(chatProvider).toMatchObject({ id: "chat-completions", supports: ["text", "image"] });
    expect(gatewayProvider).toMatchObject({ id: "configured-gateway", supports: ["text", "image"] });
    expect(configuredOutput.content).toBe("configured response");
    expect(responsesProvider).toMatchObject({ id: "structured-responses", supports: ["text", "image", "file"] });
  });

  it("routes model calls by required modality and falls back across providers", async () => {
    const brittleText: ModelProvider = {
      id: "brittle-text",
      supports: ["text"],
      async generate() {
        throw new Error("text provider unavailable");
      }
    };
    const routedRequests: ModelRequest[] = [];
    const multimodalFallback: ModelProvider = {
      id: "multimodal-fallback",
      supports: ["text", "image", "file"],
      async generate(request) {
        routedRequests.push(request);
        return {
          content: Array.isArray(request.messages.at(-1)?.content)
            ? "handled image route"
            : "handled text fallback"
        };
      }
    };
    const routedProvider = modelRouter({
      id: "adaptive-model",
      providers: [brittleText, multimodalFallback]
    });
    const trace = new InMemoryTraceSink();
    const routedAgent = agent({
      id: "adaptive-agent",
      name: "Adaptive Agent",
      instructions: "Use the routed provider.",
      model: "adaptive-model",
      memory: false,
      sandbox: "none"
    });
    const app = createOmega({
      providers: [routedProvider],
      agents: [routedAgent],
      trace
    });

    const textOutput = await app.run("hello");
    const imageOutput = await app.run(contentParts(
      "Describe this.",
      imagePart("https://files.example/diagram.png", { source: "unit-test" })
    ));
    const modelRequests = trace.events.filter((event) => event.kind === "model.requested");
    const modelResponses = trace.events.filter((event) => event.kind === "model.responded");

    expect(routedProvider.supports).toEqual(["text", "image", "file"]);
    expect(textOutput.content).toBe("handled text fallback");
    expect(imageOutput.content).toBe("handled image route");
    expect(modelRequests.map((event) => event.data.requiredModalities)).toEqual([
      ["text"],
      ["text", "image"]
    ]);
    expect(modelResponses.map((event) => event.data.modelRouter)).toEqual([
      {
        routerId: "adaptive-model",
        providerId: "multimodal-fallback",
        attempt: 2,
        policyId: "ordered",
        candidateProviderIds: ["brittle-text", "multimodal-fallback"],
        rankedProviderIds: ["brittle-text", "multimodal-fallback"],
        fallbackFailures: ["brittle-text: text provider unavailable"]
      },
      {
        routerId: "adaptive-model",
        providerId: "multimodal-fallback",
        attempt: 1,
        policyId: "ordered",
        candidateProviderIds: ["multimodal-fallback"],
        rankedProviderIds: ["multimodal-fallback"]
      }
    ]);
    expect(routedRequests[0]?.metadata).toMatchObject({
      modelRouter: {
        routerId: "adaptive-model",
        providerId: "multimodal-fallback",
        attempt: 2
      }
    });
    expect(routedRequests[1]?.metadata).toMatchObject({
      modelRouter: {
        routerId: "adaptive-model",
        providerId: "multimodal-fallback",
        attempt: 1
      }
    });
  });

  it("advertises only tool-result media preserved by every normalized route provider", () => {
    const provider = (id: string, toolResultMedia?: readonly ("image")[]): ModelProvider => ({
      id,
      supports: ["text", "image"],
      ...(toolResultMedia !== undefined ? { toolResultMedia } : {}),
      async generate() {
        return { content: "ok" };
      }
    });
    const first = provider("first", ["image"]);
    const second = provider("second", ["image"]);
    const inputOnly = provider("input-only");

    expect(modelRouter({ providers: [first, second] }).toolResultMedia).toEqual(["image"]);
    expect(modelRouter({ providers: [first, inputOnly] }).toolResultMedia).toBeUndefined();
  });

  it("projects tool media before a direct router fallback reaches an incapable custom provider", async () => {
    let fallbackRequest: ModelRequest | undefined;
    const capableButDown: ModelProvider = {
      id: "capable-but-down",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      async generate() { throw new Error("route unavailable"); }
    };
    const textFallback: ModelProvider = {
      id: "text-fallback",
      supports: ["text"],
      async generate(request) {
        fallbackRequest = request;
        return { content: "safe fallback" };
      }
    };
    const router = modelRouter({ providers: [capableButDown, textFallback] });

    await router.generate({
      agent: { id: "router-media", name: "Router media", instructions: "Continue.", model: router.id },
      messages: [{
        role: "tool",
        name: "view_image",
        toolCallId: "router-view",
        content: [
          { type: "text", text: "{\"attached\":true}" },
          { type: "image", url: "data:image/png;base64,ROUTER_PIXEL_SECRET", mimeType: "image/png" }
        ]
      }],
      tools: [],
      modalities: ["text", "image"]
    });

    expect(router.toolResultMedia).toBeUndefined();
    expect(fallbackRequest?.messages[0]).toMatchObject({
      role: "tool",
      toolCallId: "router-view",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
    });
    expect(JSON.stringify(fallbackRequest)).not.toContain("ROUTER_PIXEL_SECRET");
  });

  it("re-projects against a fallback that downgrades while the primary attempt is in flight", async () => {
    let fallbackCapable = true;
    let fallbackRequest: ModelRequest | undefined;
    const primary: ModelProvider = {
      id: "race-primary",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      async generate() {
        fallbackCapable = false;
        throw new Error("route unavailable after capability change");
      }
    };
    const fallback: ModelProvider = {
      id: "race-fallback",
      supports: ["text", "image"],
      get toolResultMedia() { return fallbackCapable ? ["image"] as const : undefined; },
      async generate(request) {
        fallbackRequest = request;
        return { content: "safe fallback" };
      }
    };
    const router = modelRouter({ providers: [primary, fallback] });

    await router.generate({
      agent: { id: "router-race", name: "Router race", instructions: "Continue.", model: router.id },
      messages: [{
        role: "tool",
        name: "view_image",
        toolCallId: "router-race-view",
        content: [
          { type: "text", text: "{\"attached\":true}" },
          { type: "image", url: "data:image/png;base64,ROUTER_RACE_SECRET", mimeType: "image/png" }
        ]
      }],
      tools: [{
        name: "view_image",
        description: "View an image.",
        inputSchema: { type: "object" },
        metadata: { annotations: { resultMedia: ["image"] } }
      }],
      modalities: ["text", "image"]
    });

    expect(router.toolResultMedia).toBeUndefined();
    expect(fallbackRequest?.messages[0]).toMatchObject({
      role: "tool",
      toolCallId: "router-race-view",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
    });
    expect(fallbackRequest?.tools).toEqual([]);
    expect(JSON.stringify(fallbackRequest)).not.toContain("ROUTER_RACE_SECRET");
  });

  it("re-projects the non-streaming route after a streaming primary downgrades it", async () => {
    let fallbackCapable = true;
    let fallbackRequest: ModelRequest | undefined;
    const primary: ModelProvider = {
      id: "router-stream-race-primary",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      async generate() { return { content: "unreachable" }; },
      async *stream() {
        fallbackCapable = false;
        throw new Error("stream route unavailable after capability change");
      }
    };
    const fallback: ModelProvider = {
      id: "router-stream-race-fallback",
      supports: ["text", "image"],
      get toolResultMedia() { return fallbackCapable ? ["image"] as const : undefined; },
      async generate(request) {
        fallbackRequest = request;
        return { content: "safe fallback" };
      }
    };
    const router = modelRouter({ providers: [primary, fallback] });
    const request: ModelRequest = {
      agent: { id: "router-stream-race", name: "Router stream race", instructions: "Continue.", model: router.id },
      messages: [{
        role: "tool",
        name: "view_image",
        toolCallId: "router-stream-race-view",
        content: [
          { type: "text", text: "{\"attached\":true}" },
          { type: "image", url: "data:image/png;base64,ROUTER_STREAM_RACE_SECRET", mimeType: "image/png" }
        ]
      }],
      tools: [{
        name: "view_image",
        description: "View an image.",
        inputSchema: { type: "object" },
        metadata: { annotations: { resultMedia: ["image"] } }
      }],
      modalities: ["text", "image"]
    };

    const events: ModelStreamEvent[] = [];
    for await (const event of router.stream!(request)) events.push(event);

    expect(events).toHaveLength(1);
    expect(fallbackRequest?.messages[0]).toMatchObject({
      role: "tool",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
    });
    expect(fallbackRequest?.tools).toEqual([]);
    expect(JSON.stringify(fallbackRequest)).not.toContain("ROUTER_STREAM_RACE_SECRET");
  });

  it("ranks compatible model routes by policy before trying providers", async () => {
    const routedRequests: ModelRequest[] = [];
    const premiumMultimodal: ModelProvider = {
      id: "premium-multimodal",
      supports: ["text", "image", "file"] as const,
      async generate(request) {
        routedRequests.push(request);
        return { content: "premium route" };
      }
    };
    const leanText: ModelProvider = {
      id: "lean-text",
      supports: ["text"] as const,
      async generate(request) {
        routedRequests.push(request);
        return { content: "lean route" };
      }
    };
    const routedProvider = modelRouter({
      id: "cost-aware-router",
      policy: "prefer-low-cost",
      providers: [
        { provider: premiumMultimodal, cost: 10, latencyMs: 400, quality: 0.95 },
        { provider: leanText, cost: 1, latencyMs: 80, quality: 0.82 }
      ]
    });
    const trace = new InMemoryTraceSink();
    const routedAgent = agent({
      id: "cost-aware-agent",
      name: "Cost Aware Agent",
      instructions: "Use the policy-ranked provider.",
      model: "cost-aware-router",
      memory: false,
      sandbox: "none"
    });
    const app = createOmega({
      providers: [routedProvider],
      agents: [routedAgent],
      trace
    });

    const textOutput = await app.run("hello");
    const imageOutput = await app.run(contentParts(
      "Inspect this.",
      imagePart("https://files.example/panel.png", { source: "unit-test" })
    ));
    const modelResponses = trace.events.filter((event) => event.kind === "model.responded");

    expect(textOutput.content).toBe("lean route");
    expect(imageOutput.content).toBe("premium route");
    expect(routedRequests.map((request) => request.metadata?.modelRouter)).toMatchObject([
      {
        routerId: "cost-aware-router",
        providerId: "lean-text",
        attempt: 1,
        policyId: "prefer-low-cost",
        candidateProviderIds: ["premium-multimodal", "lean-text"],
        rankedProviderIds: ["lean-text", "premium-multimodal"]
      },
      {
        routerId: "cost-aware-router",
        providerId: "premium-multimodal",
        attempt: 1,
        policyId: "prefer-low-cost",
        candidateProviderIds: ["premium-multimodal"],
        rankedProviderIds: ["premium-multimodal"]
      }
    ]);
    expect(modelResponses.map((event) => event.data.modelRouter)).toMatchObject([
      {
        providerId: "lean-text",
        policyId: "prefer-low-cost",
        rankedProviderIds: ["lean-text", "premium-multimodal"]
      },
      {
        providerId: "premium-multimodal",
        policyId: "prefer-low-cost",
        rankedProviderIds: ["premium-multimodal"]
      }
    ]);
  });

  it("falls back from failed routed streams before committing partial output", async () => {
    const routedRequests: ModelRequest[] = [];
    const failingStream: ModelProvider = {
      id: "failing-stream",
      supports: ["text"],
      async generate() {
        throw new Error("generate should not be used for streaming provider");
      },
      async *stream(request) {
        routedRequests.push(request);
        yield { kind: "model.stream.delta", content: "partial" };
        throw new Error("stream transport closed");
      }
    };
    const fallbackText: ModelProvider = {
      id: "fallback-text",
      supports: ["text"],
      async generate(request) {
        routedRequests.push(request);
        return { content: "stream fallback response" };
      }
    };
    const routedProvider = modelRouter({
      id: "streaming-router",
      providers: [failingStream, fallbackText]
    });
    const routedAgent = agent({
      id: "streaming-router-agent",
      name: "Streaming Router Agent",
      instructions: "Use the routed provider.",
      model: "streaming-router",
      memory: false,
      sandbox: "none"
    });
    const app = createOmega({
      providers: [routedProvider],
      agents: [routedAgent]
    });

    const output = await app.run("hello");

    expect(output.content).toBe("stream fallback response");
    expect(routedRequests.map((request) => request.metadata?.modelRouter)).toMatchObject([
      {
        routerId: "streaming-router",
        providerId: "failing-stream",
        attempt: 1
      },
      {
        routerId: "streaming-router",
        providerId: "fallback-text",
        attempt: 2
      }
    ]);
  });

  it("runs app-level eval suites and simulations from code-first helpers", async () => {
    const assistant = agent({
      id: "proof-loop-agent",
      name: "Proof Loop Agent",
      instructions: "Answer and preserve traceable proof loops.",
      memory: false,
      sandbox: "none"
    });
    const app = createOmega({ agents: [assistant] });
    const suite = evalSuite({
      name: "Proof Loop Eval",
      cases: [{
        input: "Can the app evaluate itself?",
        expectedOutputContains: "Echo:"
      }]
    });
    const scenario = simulationScenario({
      name: "Proof Loop Simulation",
      persona: {
        id: "operator-reviewer",
        traits: ["operator", "release"]
      },
      turns: [{
        input: "Can the app rehearse a persona turn?",
        expectedOutputContains: "Echo:"
      }]
    });

    const evalResult = await app.evaluate(suite);
    const simulationResult = await app.runSimulation(scenario);

    expect(suite).toMatchObject({
      id: "proof-loop-eval",
      cases: [expect.objectContaining({
        id: "case-1",
        judges: [expect.objectContaining({ kind: "output.contains" })]
      })]
    });
    expect(scenario).toMatchObject({
      id: "proof-loop-simulation",
      turns: [expect.objectContaining({
        id: "turn-1",
        judges: [expect.objectContaining({ kind: "output.contains" })]
      })]
    });
    expect(evalResult).toMatchObject({
      id: "proof-loop-eval",
      passed: true,
      passedCases: 1,
      failedCases: 0
    });
    expect(simulationResult).toMatchObject({
      id: "proof-loop-simulation",
      passed: true,
      passedTurns: 1,
      failedTurns: 0
    });
    expect(simulationResult.turnResults[0]?.traceId).toMatch(/^trace_/);
  });

  it("proves an app with eval and simulation targets in one call", async () => {
    const assistant = agent({
      id: "unified-proof-agent",
      name: "Unified Proof Agent",
      instructions: "Answer with traceable proof evidence.",
      memory: false,
      sandbox: "none"
    });
    const app = createOmega({ agents: [assistant] });
    const suite = evalSuite({
      name: "Unified Proof Eval",
      cases: [{
        input: "Run unified proof.",
        expectedOutputContains: "Echo:"
      }]
    });
    const scenario = simulationScenario({
      name: "Unified Proof Simulation",
      turns: [{
        input: "Rehearse unified proof.",
        expectedOutputContains: "Echo:"
      }]
    });

    const proof = await app.prove({
      evals: [suite],
      simulations: [scenario],
      metadata: { release: "candidate" }
    });

    expect(proof).toMatchObject({
      passed: true,
      stoppedEarly: false,
      metadata: { release: "candidate" },
      summary: {
        requestedEvalSuites: 1,
        requestedSimulations: 1,
        evalSuites: 1,
        passedEvalSuites: 1,
        failedEvalSuites: 0,
        evalCases: 1,
        passedEvalCases: 1,
        failedEvalCases: 0,
        simulations: 1,
        passedSimulations: 1,
        failedSimulations: 0,
        simulationTurns: 1,
        passedSimulationTurns: 1,
        failedSimulationTurns: 0
      }
    });
    expect(proof.evalResults[0]?.caseResults[0]?.traceId).toMatch(/^trace_/);
    expect(proof.simulationResults[0]?.turnResults[0]?.traceId).toMatch(/^trace_/);

    const releaseEvidence = createOmegaAppProofReleaseEvidence(proof, { metadata: { stage: "test" } });
    const release = createAgentReleaseRecord({
      agent: assistant.spec,
      policy: {
        requireContract: false,
        requireEvalPass: true,
        requireSimulationPass: true
      },
      evalResults: releaseEvidence.evalResults,
      simulationResults: releaseEvidence.simulationResults,
      artifacts: [releaseEvidence.artifact]
    });

    expect(releaseEvidence.proof).toMatchObject({
      kind: "omega_app_proof",
      passed: true,
      metadata: { release: "candidate", stage: "test" },
      evalResults: [expect.objectContaining({
        id: "unified-proof-eval",
        traceIds: [expect.stringMatching(/^trace_/)]
      })],
      simulationResults: [expect.objectContaining({
        id: "unified-proof-simulation",
        traceIds: [expect.stringMatching(/^trace_/)]
      })]
    });
    expect(releaseEvidence.artifact).toMatchObject({
      kind: "custom",
      uri: expect.stringMatching(/^omega:\/\/app-proofs\//),
      fingerprint: expect.stringMatching(/^fnv1a64:/)
    });
    expect(release.status).toBe("ready");
    expect(release.evidence.map((item) => item.id)).toEqual(expect.arrayContaining([
      releaseEvidence.artifact.id,
      "eval_unified-proof-eval",
      "sim_unified-proof-simulation"
    ]));
  });

  it("proves workflow team eval targets from the high-level app API", async () => {
    const drafter = agent({
      id: "team-proof-drafter",
      name: "Team Proof Drafter",
      instructions: "Draft the team answer.",
      memory: false
    });
    const reviewer = agent({
      id: "team-proof-reviewer",
      name: "Team Proof Reviewer",
      instructions: "Review the team answer.",
      memory: false
    });
    const app = createOmega({ agents: [drafter, reviewer] });
    const workflow = defineTeam({
      name: "Team Proof Workflow",
      agents: [drafter, reviewer],
      protocol: teamProtocol("handoff-review")
    });
    const suite = parseWorkflowEvalSuite({
      id: "team-proof-workflow-eval",
      name: "Team Proof Workflow Eval",
      cases: [{
        id: "case-1",
        input: "Run the team proof.",
        judges: [
          { kind: "workflow.status", params: { status: "succeeded" } },
          { kind: "workflow.agent.called", params: { agents: [drafter.spec.id, reviewer.spec.id] } },
          { kind: "workflow.agent.communication_policy", threshold: 0.8, params: { maxPolicyViolations: 0 } }
        ]
      }]
    });

    const directResult = await app.evaluateWorkflow(workflow, suite);
    const proof = await app.prove({
      workflowEvals: [{ workflow, suite }],
      metadata: { stage: "team-proof" }
    });
    const releaseEvidence = createOmegaAppProofReleaseEvidence(proof);
    const release = createAgentReleaseRecord({
      agent: drafter.spec,
      policy: {
        requireContract: false,
        requireWorkflowEvalPass: true
      },
      workflowEvalResults: releaseEvidence.workflowEvalResults,
      artifacts: [releaseEvidence.artifact]
    });

    expect(directResult).toMatchObject({
      id: "team-proof-workflow-eval",
      workflowId: workflow.id,
      passed: true,
      passedCases: 1,
      failedCases: 0
    });
    expect(proof).toMatchObject({
      passed: true,
      stoppedEarly: false,
      metadata: { stage: "team-proof" },
      summary: {
        requestedEvalSuites: 0,
        requestedWorkflowEvalSuites: 1,
        requestedSimulations: 0,
        workflowEvalSuites: 1,
        passedWorkflowEvalSuites: 1,
        failedWorkflowEvalSuites: 0,
        workflowEvalCases: 1,
        passedWorkflowEvalCases: 1,
        failedWorkflowEvalCases: 0
      }
    });
    expect(proof.workflowEvalResults?.[0]?.caseResults[0]?.traceId).toMatch(/^trace_/);
    expect(releaseEvidence.workflowEvalResults).toEqual([expect.objectContaining({
      id: "team-proof-workflow-eval",
      workflowId: workflow.id,
      passed: true
    })]);
    expect(releaseEvidence.proof.workflowEvalResults).toEqual([expect.objectContaining({
      id: "team-proof-workflow-eval",
      workflowId: workflow.id,
      traceIds: expect.arrayContaining([expect.stringMatching(/^trace_/)])
    })]);
    expect(releaseEvidence.artifact.metadata).toMatchObject({
      omega: {
        framework: expect.objectContaining({
          workflowEvalSuites: 1,
          requestedWorkflowEvalSuites: 1
        })
      }
    });
    expect(release.status).toBe("ready");
    expect(release.evidence.map((item) => item.id)).toEqual(expect.arrayContaining([
      "workflow_eval_team-proof-workflow-eval"
    ]));
  });

  it("prepares framework bundles, checks, and app proof evidence from registered agents", async () => {
    const drafter = agent({
      id: "prepared-drafter",
      name: "Prepared Drafter",
      instructions: "Draft multimodal launch evidence.",
      memory: "workspace",
      learning: "reviewed",
      modalities: ["text", "image"]
    });
    const reviewer = agent({
      id: "prepared-reviewer",
      name: "Prepared Reviewer",
      instructions: "Review launch evidence before release.",
      memory: "session"
    });
    const app = createOmega({ agents: [drafter, reviewer] });
    const workflow = defineTeam({
      name: "Prepared Review Team",
      agents: [drafter, reviewer],
      protocol: teamProtocol("handoff-review")
    });
    const suite = evalSuite({
      name: "Prepared App Eval",
      cases: [{
        input: "Check readiness.",
        expectedOutputContains: "Echo:"
      }]
    });
    const scenario = simulationScenario({
      name: "Prepared App Rehearsal",
      turns: [{
        input: "Rehearse readiness.",
        expectedOutputContains: "Echo:"
      }]
    });

    const prepared = await app.prepareFramework({
      name: "Prepared Framework",
      workflows: [workflow],
      agentCases: [{
        id: "multimodal",
        input: contentParts(
          "Review the board.",
          imagePart("https://files.example/board.png")
        )
      }],
      workflowCases: [{
        id: "workflow-smoke",
        input: "Review the board."
      }],
      files: { basePath: ".omega/framework/prepared" },
      proof: {
        evals: [suite],
        simulations: [scenario],
        metadata: { stage: "test" }
      }
    });
    const workflowSuite = prepared.bundle.workflowEvalSuites[0];
    const multimodalCase = prepared.bundle.evalSuites[0]?.cases.find((item) => item.id === "multimodal");

    expect(prepared.bundle.agentSpecs.map((item) => item.id)).toEqual(["prepared-drafter", "prepared-reviewer"]);
    expect(prepared.bundle.agentSpecs[0]).toMatchObject({
      memory: expect.objectContaining({ enabled: true, scopes: ["workspace", "agent", "session"] }),
      learning: expect.objectContaining({ mode: "supervised" }),
      modalities: ["text", "image"]
    });
    expect(workflowSuite?.judges?.map((judge) => judge.id)).toEqual(expect.arrayContaining([
      "handoff-review-team-protocol.communication_policy",
      "handoff-review-team-protocol.communication_topology",
      "agent-communication-efficiency",
      "agent-communication-topology"
    ]));
    expect(multimodalCase?.input).toEqual(contentParts(
      "Review the board.",
      imagePart("https://files.example/board.png")
    ));
    expect(prepared.files.some((file) => file.kind === "manifest")).toBe(true);
    expect(prepared.manifest?.path).toBe(".omega/framework/prepared/omega.framework.json");
    expect(prepared.check).toMatchObject({
      passed: true,
      errors: 0
    });
    expect(prepared.proof).toMatchObject({
      passed: true,
      metadata: { stage: "test" },
      summary: {
        requestedEvalSuites: 1,
        requestedWorkflowEvalSuites: 1,
        requestedSimulations: 1,
        workflowEvalSuites: 1,
        passedWorkflowEvalSuites: 1,
        failedWorkflowEvalSuites: 0
      }
    });
    expect(prepared.proof?.workflowEvalResults?.[0]).toMatchObject({
      id: "prepared-framework-prepared-review-team-workflow-eval",
      workflowId: workflow.id,
      passed: true
    });
    expect(prepared.proofEvidence?.proof).toMatchObject({
      kind: "omega_app_proof",
      passed: true,
      metadata: { stage: "test" },
      workflowEvalResults: [expect.objectContaining({
        workflowId: workflow.id,
        passed: true
      })]
    });
    expect(prepared.proofEvidence?.artifact).toMatchObject({
      kind: "custom",
      metadata: expect.objectContaining({
        omega: expect.objectContaining({
          framework: expect.objectContaining({
            proofKind: "app",
            workflowEvalSuites: 1
          })
        })
      })
    });
  });

  it("honors prepareFramework suppression options and rejects impossible checks", async () => {
    const assistant = agent({
      id: "prepare-options-agent",
      name: "Prepare Options Agent",
      instructions: "Answer with portable framework evidence.",
      memory: false
    });
    const app = createOmega({ agents: [assistant] });
    const noProof = await app.prepareFramework({
      name: "No Proof Framework",
      check: false
    });

    expect(noProof.files.some((file) => file.kind === "manifest")).toBe(true);
    expect(noProof.check).toBeUndefined();
    expect(noProof.proof).toBeUndefined();
    expect(noProof.proofEvidence).toBeUndefined();

    const suite = evalSuite({
      name: "Proof Without Evidence Eval",
      cases: [{
        input: "Run proof without release evidence.",
        expectedOutputContains: "Echo:"
      }]
    });
    const proofOnly = await app.prepareFramework({
      name: "Proof Without Evidence Framework",
      files: false,
      check: false,
      proof: { evals: [suite] },
      proofEvidence: false
    });

    expect(proofOnly.files).toEqual([]);
    expect(proofOnly.manifest).toBeUndefined();
    expect(proofOnly.check).toBeUndefined();
    expect(proofOnly.proof).toMatchObject({ passed: true });
    expect(proofOnly.proofEvidence).toBeUndefined();

    await expect(app.prepareFramework({
      name: "Impossible Check Framework",
      files: false,
      check: true
    })).rejects.toThrow("cannot run a framework check without a manifest");
  });

  it("builds canonical first-run evidence packets from the high-level API", () => {
    const packet = firstRunEvidencePacket({
      availableSecrets: [" OMEGA_MODEL_API_KEY ", "OMEGA_MODEL_API_KEY", ""],
      receipts: {
        workflowRun: false
      },
      workflowRun: "trace_ts_1",
      evalResult: { status: "passed", evidenceRefs: ["eval_ts_1"] },
      simulationResult: true,
      release: false
    });

    expect(packet.availableSecrets).toEqual(["OMEGA_MODEL_API_KEY"]);
    expect(packet.receipts.workflowRun).toMatchObject({
      passed: true,
      ref: "trace_ts_1",
      evidenceRefs: ["trace_ts_1"]
    });
    expect(packet.receipts.evalResult).toMatchObject({
      passed: true,
      ref: "eval_ts_1",
      evidenceRefs: ["eval_ts_1"]
    });
    expect(packet.receipts.simulationResult).toMatchObject({
      passed: true,
      evidenceRefs: []
    });
    expect(packet.receipts.release).toMatchObject({
      passed: false,
      evidenceRefs: []
    });
    expect(agentBuilderFirstRunEvidencePacketToJson(packet)).toMatchObject({
      version: 1,
      availableSecrets: ["OMEGA_MODEL_API_KEY"],
      receipts: {
        workflowRun: { ref: "trace_ts_1" },
        evalResult: { ref: "eval_ts_1" },
        simulationResult: { passed: true },
        release: false
      }
    });
  });

  it("captures governed learning directly from app runtime traces", async () => {
    const policySearch = tool({
      name: "policy_search",
      description: "Looks up a policy.",
      inputSchema: { query: "string" },
      execute() {
        throw new Error("citation index unavailable");
      }
    });
    const assistant = agent({
      id: "trace-learning-agent",
      name: "Trace Learning Agent",
      instructions: "Use tools and learn from runtime evidence.",
      model: "repeating-tool",
      tools: [policySearch],
      learning: "reviewed",
      memory: false,
      sandbox: "none"
    });
    const app = createOmega({
      agents: [assistant],
      providers: [new RepeatingToolModel()]
    });

    const first = await app.run("Check the release policy.");
    const second = await app.run("Check the release policy again.");
    const traceFeedback = await app.learnFromTrace(first.traceId, {
      ownerId: "framework-owner",
      tags: ["framework"]
    });
    const trendFeedback = await app.learnFromTraceTrend({
      traceIds: [first.traceId, second.traceId]
    }, {
      minOccurrences: 2,
      ownerId: "framework-owner",
      tags: ["framework"]
    });

    expect(traceFeedback).toMatchObject({
      sourceKind: "trace",
      sourceTraceId: first.traceId,
      agentId: assistant.spec.id
    });
    expect(traceFeedback.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: "candidate",
        tags: expect.arrayContaining(["trace-feedback", "runtime-trace", "tool-failure", "framework"])
      })
    ]));
    expect(trendFeedback).toMatchObject({
      sourceKind: "trace_trend",
      agentId: assistant.spec.id
    });
    expect(trendFeedback.traceLearningTrend?.repeatedGroups).toBeGreaterThanOrEqual(1);
    expect(trendFeedback.traceTrendRemediationPlan?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "tool_reliability",
        recommendedArtifacts: expect.arrayContaining(["agent_eval_case", "regression_pack_seed", "runbook_entry"])
      })
    ]));
    expect(trendFeedback.items[0]?.metadata).toMatchObject({
      sourceKind: "trace_trend",
      ownerId: "framework-owner",
      reviewRequired: true
    });
  });

  it("can fail fast before later proof targets run", async () => {
    const assistant = agent({
      id: "fail-fast-proof-agent",
      name: "Fail Fast Proof Agent",
      instructions: "Answer plainly.",
      memory: false,
      sandbox: "none"
    });
    const app = createOmega({ agents: [assistant] });
    const failingSuite = evalSuite({
      name: "Fail Fast Eval",
      cases: [{
        input: "This eval should stop the proof.",
        expectedOutputContains: "not present in echo output"
      }]
    });
    const skippedScenario = simulationScenario({
      name: "Skipped Proof Simulation",
      turns: [{
        input: "This should not run when fail-fast stops earlier.",
        expectedOutputContains: "Echo:"
      }]
    });

    const proof = await app.runProof({
      evals: [failingSuite],
      simulations: [skippedScenario],
      failFast: true
    });

    expect(proof).toMatchObject({
      passed: false,
      stoppedEarly: true,
      summary: {
        requestedEvalSuites: 1,
        requestedSimulations: 1,
        evalSuites: 1,
        passedEvalSuites: 0,
        failedEvalSuites: 1,
        evalCases: 1,
        passedEvalCases: 0,
        failedEvalCases: 1,
        simulations: 0,
        simulationTurns: 0
      }
    });
    expect(proof.simulationResults).toHaveLength(0);
  });

  it("can fail fast on workflow eval targets before simulations run", async () => {
    const drafter = agent({
      id: "fail-fast-workflow-drafter",
      name: "Fail Fast Workflow Drafter",
      instructions: "Draft the workflow answer.",
      memory: false
    });
    const reviewer = agent({
      id: "fail-fast-workflow-reviewer",
      name: "Fail Fast Workflow Reviewer",
      instructions: "Review the workflow answer.",
      memory: false
    });
    const workflow = defineTeam({
      name: "Fail Fast Workflow Team",
      agents: [drafter, reviewer]
    });
    const failingWorkflowSuite = parseWorkflowEvalSuite({
      id: "fail-fast-workflow-eval",
      cases: [{
        id: "case-1",
        input: "Run the workflow proof.",
        judges: [{
          kind: "workflow.status",
          params: { status: "waiting" }
        }]
      }]
    });
    const skippedScenario = simulationScenario({
      name: "Skipped Workflow Proof Simulation",
      turns: [{
        input: "This should not run after a workflow eval failure.",
        expectedOutputContains: "Echo:"
      }]
    });
    const app = createOmega();

    const proof = await app.runProof({
      workflowEvals: [{ workflow, suite: failingWorkflowSuite }],
      simulations: [skippedScenario],
      failFast: true
    });

    expect(proof).toMatchObject({
      passed: false,
      stoppedEarly: true,
      summary: {
        requestedWorkflowEvalSuites: 1,
        requestedSimulations: 1,
        workflowEvalSuites: 1,
        passedWorkflowEvalSuites: 0,
        failedWorkflowEvalSuites: 1,
        simulations: 0
      }
    });
    expect(proof.workflowEvalResults).toHaveLength(1);
    expect(proof.simulationResults).toHaveLength(0);
  });

  it("emits eval, multi-agent optimization, and release artifacts from code-first definitions", async () => {
    const drafter = agent({
      id: "bundle-drafter",
      name: "Bundle Drafter",
      instructions: "Draft the response.",
      memory: false
    });
    const reviewer = agent({
      id: "bundle-reviewer",
      name: "Bundle Reviewer",
      instructions: "Review the response.",
      memory: false
    });
    const workflow = defineWorkflow({
      name: "Bundle Review Flow",
      steps: [
        agentStep("draft", drafter, { config: { role: "producer" } }),
        agentStep("review", reviewer, { inputFrom: "nodes.draft.content", config: { role: "reviewer" } }),
        outputStep("final", { inputFrom: "nodes.review.content" })
      ]
    });

    const bundle = createFrameworkBundle({
      name: "Bundle Conformance",
      agents: [drafter],
      workflows: [workflow],
      cases: [
        {
          id: "smoke",
          input: "omega",
          expectedOutputContains: "Echo:"
        }
      ]
    });
    const workflowPlan = bundle.optimizationPlans.find((plan) => plan.kind === "workflow");

    expect(bundle.agentSpecs.map((item) => item.id)).toEqual(["bundle-drafter", "bundle-reviewer"]);
    expect(bundle.evalSuites).toHaveLength(2);
    expect(bundle.workflowEvalSuites).toHaveLength(1);
    expect(bundle.optimizationPlans.map((plan) => plan.kind)).toEqual(["agent", "agent", "workflow"]);
    expect(bundle.workflowEvalSuites[0]?.judges?.find((judge) => judge.id === "agent-role-coverage")).toMatchObject({
      kind: "workflow.agent.role_coverage",
      params: {
        roles: ["producer", "reviewer"],
        requireDistinctParticipants: true
      }
    });
    expect(bundle.workflowEvalSuites[0]?.judges?.find((judge) => judge.id === "agent-outcome-attribution")).toMatchObject({
      kind: "workflow.agent.outcome_attribution",
      params: {
        agents: ["bundle-drafter", "bundle-reviewer"],
        minEvidenceKinds: 2
      }
    });
    expect(bundle.releaseArtifacts.map((artifact) => artifact.kind)).toEqual([
      "agent_spec",
      "agent_spec",
      "workflow",
      "eval",
      "eval",
      "eval",
      "custom",
      "custom",
      "custom"
    ]);
    expect(bundle.releaseArtifacts.every((artifact) => artifact.fingerprint?.startsWith("fnv1a64:"))).toBe(true);
    expect(parseEvalSuite(bundle.evalSuites[0])).toBe(bundle.evalSuites[0]);
    expect(parseWorkflowEvalSuite(bundle.workflowEvalSuites[0])).toBe(bundle.workflowEvalSuites[0]);
    expect(workflowPlan?.kind).toBe("workflow");
    if (workflowPlan?.kind !== "workflow") {
      throw new Error("Expected workflow optimization plan.");
    }

    const result = await new WorkflowOptimizer({
      candidates: workflowPlan.candidates,
      evalSuites: workflowPlan.evalSuites,
      runtimeFactory: () => createOmega().runtime
    }).run();

    expect(result.baseline.passed).toBe(true);
    expect(result.accepted).toBe(false);
    expect(result.baseline.evalResults[0]?.passed).toBe(true);
  });

  it("materializes framework bundles as deterministic CLI-ready files", () => {
    const drafter = agent({
      id: "files-drafter",
      name: "Files Drafter",
      instructions: "Draft the response.",
      memory: false
    });
    const reviewer = agent({
      id: "files-reviewer",
      name: "Files Reviewer",
      instructions: "Review the response.",
      memory: false
    });
    const workflow = defineWorkflow({
      id: "files-review-flow",
      name: "Files Review Flow",
      steps: [
        agentStep("draft", drafter),
        agentStep("review", reviewer, { inputFrom: "nodes.draft.content" }),
        outputStep("final", { inputFrom: "nodes.review.content" })
      ]
    });
    const bundle = createFrameworkBundle({
      id: "files-bundle",
      name: "Files Bundle",
      agents: [drafter],
      workflows: [workflow],
      cases: [{ id: "smoke", input: "omega" }]
    });

    const files = frameworkBundleToFiles(bundle, { basePath: "dist/omega" });
    const manifest = files.find((file) => file.kind === "manifest");
    const agentPlan = files.find((file) => file.kind === "agent_optimization_plan");
    const workflowPlan = files.find((file) => file.kind === "workflow_optimization_plan");

    expect(files.map((file) => file.path)).toEqual([
      "dist/omega/omega.framework.json",
      "dist/omega/agents/files-drafter.json",
      "dist/omega/agents/files-reviewer.json",
      "dist/omega/workflows/files-review-flow.json",
      "dist/omega/evals/files-bundle-files-drafter-agent-eval.json",
      "dist/omega/evals/files-bundle-files-reviewer-agent-eval.json",
      "dist/omega/workflow-evals/files-bundle-files-review-flow-workflow-eval.json",
      "dist/omega/optimizations/files-bundle-files-drafter-agent-optimization.json",
      "dist/omega/optimizations/files-bundle-files-reviewer-agent-optimization.json",
      "dist/omega/optimizations/files-bundle-files-review-flow-workflow-optimization.json"
    ]);
    expect(files.every((file) => file.fingerprint.startsWith("fnv1a64:"))).toBe(true);
    expect(manifest?.content).toMatchObject({
      id: "files-bundle",
      files: expect.arrayContaining([
        expect.objectContaining({
          path: "dist/omega/workflow-evals/files-bundle-files-review-flow-workflow-eval.json",
          kind: "workflow_eval_suite"
        })
      ]),
      metadata: {
        omega: {
          framework: {
            releaseCommandPlan: expect.objectContaining({
              stores: expect.objectContaining({ releaseStore: ".omega/releases.json" }),
              commands: expect.arrayContaining([
                expect.objectContaining({
                  args: expect.arrayContaining(["release", "create", "--framework-check-result"])
                })
              ])
            })
          }
        }
      }
    });
    expect(agentPlan?.content).toMatchObject({
      candidates: [expect.objectContaining({ spec: "../agents/files-drafter.json" })],
      evalSuites: ["../evals/files-bundle-files-drafter-agent-eval.json"]
    });
    expect(workflowPlan?.content).toMatchObject({
      agents: ["../agents/files-drafter.json", "../agents/files-reviewer.json"],
      candidates: [expect.objectContaining({ workflow: "../workflows/files-review-flow.json" })],
      workflowEvalSuites: ["../workflow-evals/files-bundle-files-review-flow-workflow-eval.json"]
    });

    const checked = checkFrameworkBundleFiles({
      manifest: manifest?.content,
      files: files
        .filter((file) => file.kind !== "manifest")
        .map((file) => ({ path: file.path, content: file.content }))
    });
	    expect(checked).toMatchObject({
	      passed: true,
	      errors: 0,
	      counts: {
	        agent_spec: 2,
        workflow: 1,
        eval_suite: 2,
        workflow_eval_suite: 1,
        agent_optimization_plan: 2,
	        workflow_optimization_plan: 1
	      }
	    });
	    const invalidCommandManifest = JSON.parse(JSON.stringify(manifest?.content)) as {
	      metadata: {
	        omega: {
	          framework: {
	            releaseCommandPlan: {
	              commands: Array<{ args: unknown }>;
	            };
	          };
	        };
	      };
	    };
	    invalidCommandManifest.metadata.omega.framework.releaseCommandPlan.commands[0]!.args = [];
	    const invalidCommandPlan = checkFrameworkBundleFiles({
	      manifest: invalidCommandManifest,
	      files: files
	        .filter((file) => file.kind !== "manifest")
	        .map((file) => ({ path: file.path, content: file.content }))
	    });
	    expect(invalidCommandPlan.passed).toBe(false);
	    expect(invalidCommandPlan.issues.map((issue) => issue.message).join("\n")).toContain("Framework release command args must be a non-empty array of strings.");

    if (manifest === undefined) {
      throw new Error("Expected framework bundle manifest.");
    }
    const commandPlan = frameworkReleaseCommandPlanFromManifest(parseFrameworkBundleManifest(manifest.content));
    if (commandPlan === undefined) {
      throw new Error("Expected framework command plan.");
    }
    const frameworkCheckOutput = commandPlan.commands[0]?.produces?.[0];
    const receiptStatus = createFrameworkReleaseCommandPlanStatus({
      plan: commandPlan,
      artifacts: [
        ...files.map((file) => ({ path: file.path, exists: true })),
        ...(frameworkCheckOutput !== undefined
          ? [{ path: frameworkCheckOutput, exists: true, passed: true, summary: "passed=true" }]
          : [])
      ]
    });
    expect(receiptStatus).toMatchObject({
      state: "in_progress",
      completedCommands: 1,
      failedCommands: 0
    });
    expect(receiptStatus.commands[0]).toMatchObject({ state: "complete" });

    const failedReceiptStatus = createFrameworkReleaseCommandPlanStatus({
      plan: commandPlan,
      artifacts: [
        ...files.map((file) => ({ path: file.path, exists: true })),
        ...(frameworkCheckOutput !== undefined
          ? [{ path: frameworkCheckOutput, exists: true, passed: false, summary: "passed=false" }]
          : [])
      ]
    });
    expect(failedReceiptStatus).toMatchObject({
      state: "failed",
      failedCommands: 1
    });

	    const brokenAgent = files.find((file) => file.kind === "agent_spec");
    if (brokenAgent === undefined) {
      throw new Error("Expected framework bundle files.");
    }
    const broken = checkFrameworkBundleFiles({
      manifest: manifest.content,
      files: files
        .filter((file) => file.kind !== "manifest")
        .map((file) => ({
          path: file.path,
          content: file.path === brokenAgent.path
            ? { ...(brokenAgent.content as Record<string, JsonValue>), model: "" }
            : file.content
        }))
    });
    expect(broken.passed).toBe(false);
    expect(broken.issues.map((issue) => issue.message).join("\n")).toContain("Fingerprint mismatch");
  });
});

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function apiToolFixture(): JsonObject {
  return {
    openapi: "3.1.0",
    info: {
      title: "Ops API",
      version: "2026-05-27"
    },
    servers: [{
      url: "https://{region}.ops.example.test",
      variables: {
        region: { default: "global" }
      }
    }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer"
        }
      }
    },
    paths: {
      "/status": {
        get: {
          operationId: "getStatus",
          summary: "Get status",
          parameters: [{
            name: "verbose",
            in: "query",
            schema: { type: "boolean" }
          }],
          responses: {
            "200": { description: "Status." }
          }
        }
      }
    }
  };
}

describe("agent handoff routing", () => {
  const supervisor = {
    id: "supervisor",
    name: "Supervisor",
    instructions: "Route billing questions to the billing specialist.",
    model: "handoff-supervisor",
    handoffs: ["worker"]
  };
  const worker = {
    id: "worker",
    name: "Billing Worker",
    instructions: "Resolve the billing question using the conversation so far.",
    model: "handoff-worker"
  };

  it("auto-routes a handoff to the target agent and carries the transcript when maxHandoffs > 0", async () => {
    const app = createOmega({
      providers: [new HandoffSupervisorModel(), new HandoffWorkerModel()],
      agents: [supervisor, worker],
      defaultAgent: "supervisor"
    });
    const output = await app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 2 });
    // routed to the target agent...
    expect(output.agentId).toBe("worker");
    // ...and the worker only knows ACME-42 because the prior transcript was carried as history.
    expect(output.content).toBe("Resolved account ACME-42.");
    expect(output.metadata?.handoffChain).toEqual(["supervisor", "worker"]);
  });

  it("routes a declared handoff by default and surfaces it only with maxHandoffs: 0", async () => {
    const app = createOmega({
      providers: [new HandoffSupervisorModel(), new HandoffWorkerModel()],
      agents: [supervisor, worker],
      defaultAgent: "supervisor"
    });
    const routed = await app.run("My account is ACME-42, please fix my bill.");
    expect(routed.agentId).toBe("worker");
    expect(routed.content).toBe("Resolved account ACME-42.");
    expect(routed.metadata?.handoffChain).toEqual(["supervisor", "worker"]);
    const output = await app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 0 });
    expect(output.agentId).toBe("supervisor");
    expect(output.handoff).toEqual({ toAgentId: "worker", reason: "Resolve the billing question." });
    expect(output.metadata?.handoffChain).toBeUndefined();
  });

  it("does not route to an agent outside the source agent's handoffs allowlist", async () => {
    const app = createOmega({
      providers: [new HandoffSupervisorModel(), new HandoffWorkerModel()],
      agents: [{ ...supervisor, handoffs: [] }, worker],
      defaultAgent: "supervisor"
    });
    const output = await app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 2 });
    // allowlist denies the route; the run stays with the supervisor and the handoff stays surfaced.
    expect(output.agentId).toBe("supervisor");
    expect(output.handoff?.toAgentId).toBe("worker");
  });

  it("routes after a tool-using supervisor, replaying a valid tool-call/result transcript to the target", async () => {
    const lookupAccount = tool({
      name: "lookup_account",
      description: "Looks up the caller's billing account id.",
      inputSchema: jsonObjectSchema({}),
      execute() {
        return { account: "ACME-77" };
      }
    });
    const toolSupervisor = {
      id: "supervisor",
      name: "Tool Supervisor",
      instructions: "Look up the account, then hand off to billing.",
      model: "handoff-supervisor-tool",
      tools: ["lookup_account"],
      handoffs: ["worker"]
    };
    const validatingWorker = {
      id: "worker",
      name: "Billing Worker",
      instructions: "Resolve the billing question using the conversation so far.",
      model: "handoff-worker-validating"
    };
    const app = createOmega({
      providers: [new HandoffSupervisorWithToolModel(), new HandoffWorkerValidatingModel()],
      tools: [lookupAccount],
      agents: [toolSupervisor, validatingWorker],
      defaultAgent: "supervisor"
    });
    // ACME-77 appears ONLY in the carried tool-result message — never in the user input — and the
    // worker rejects a malformed transcript, so this passes only if the tool turn replayed cleanly.
    const output = await app.run("Please fix my bill.", { maxHandoffs: 2 });
    expect(output.agentId).toBe("worker");
    expect(output.content).toBe("Resolved account ACME-77.");
    expect(output.metadata?.handoffChain).toEqual(["supervisor", "worker"]);
  });

  it("routes end-to-end when the supervisor REQUESTS a handoff via the reserved omega_handoff tool", async () => {
    // Full real-shaped path: the model calls omega_handoff -> the runtime converts it to
    // RunOutput.handoff -> the app layer routes to the target carrying the transcript.
    const toolSupervisor = {
      id: "supervisor",
      name: "Tool Supervisor",
      instructions: "Hand off billing questions to the billing specialist using the handoff tool.",
      model: "handoff-tool-supervisor",
      handoffs: ["worker"]
    };
    const app = createOmega({
      providers: [new HandoffToolSupervisorModel(), new HandoffWorkerModel()],
      agents: [toolSupervisor, worker],
      defaultAgent: "supervisor"
    });
    const output = await app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 2 });
    expect(output.agentId).toBe("worker");
    expect(output.content).toBe("Resolved account ACME-42.");
    expect(output.metadata?.handoffChain).toEqual(["supervisor", "worker"]);
  });

  it("routes end-to-end when a STREAMING supervisor requests a handoff via the omega_handoff tool", async () => {
    // The handoff fires from a streaming turn: the provider emits omega_handoff as a model.stream.tool_call
    // event, collectModelStream folds it into response.toolCalls, the runtime converts it to a handoff,
    // and the app routes to the target carrying the transcript — the same outcome as the non-streaming path.
    const streamSupervisor = {
      id: "supervisor",
      name: "Streaming Supervisor",
      instructions: "Hand off billing questions to the billing specialist using the handoff tool.",
      model: "streaming-handoff-tool-supervisor",
      handoffs: ["worker"]
    };
    const app = createOmega({
      providers: [new StreamingHandoffToolSupervisorModel(), new HandoffWorkerModel()],
      agents: [streamSupervisor, worker],
      defaultAgent: "supervisor"
    });
    const output = await app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 2 });
    expect(output.agentId).toBe("worker");
    // worker only knows ACME-42 because the streamed supervisor turn's transcript was carried as history.
    expect(output.content).toBe("Resolved account ACME-42.");
    expect(output.metadata?.handoffChain).toEqual(["supervisor", "worker"]);
  });

  it("routes end-to-end when a STREAMING supervisor emits a native model.stream.handoff event", async () => {
    // The forward-looking first-class handoff channel: collectModelStream folds model.stream.handoff into
    // response.handoff with no tool call, the runtime surfaces it, and the allowlisted app route fires.
    const streamSupervisor = {
      id: "supervisor",
      name: "Streaming Supervisor",
      instructions: "Route billing questions to the billing specialist.",
      model: "streaming-native-handoff-supervisor",
      handoffs: ["worker"]
    };
    const app = createOmega({
      providers: [new StreamingNativeHandoffSupervisorModel(), new HandoffWorkerModel()],
      agents: [streamSupervisor, worker],
      defaultAgent: "supervisor"
    });
    const output = await app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 2 });
    expect(output.agentId).toBe("worker");
    expect(output.content).toBe("Resolved account ACME-42.");
    expect(output.metadata?.handoffChain).toEqual(["supervisor", "worker"]);
  });

  it("does not route a STREAMING native handoff to an agent outside the allowlist", async () => {
    // Same streamed native-handoff turn, but the source agent's handoffs allowlist is empty — the
    // app-layer router must refuse the route and leave the run with the supervisor (fail-closed).
    const streamSupervisor = {
      id: "supervisor",
      name: "Streaming Supervisor",
      instructions: "Route billing questions to the billing specialist.",
      model: "streaming-native-handoff-supervisor",
      handoffs: [] as string[]
    };
    const app = createOmega({
      providers: [new StreamingNativeHandoffSupervisorModel(), new HandoffWorkerModel()],
      agents: [streamSupervisor, worker],
      defaultAgent: "supervisor"
    });
    const output = await app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 2 });
    expect(output.agentId).toBe("supervisor");
    expect(output.handoff?.toAgentId).toBe("worker");
    expect(output.metadata?.handoffChain).toBeUndefined();
  });

  it("does not route a handoff whose route policy requires approval, and says why", async () => {
    const workerModel = new CountingHandoffWorkerModel();
    const app = createOmega({
      providers: [new HandoffSupervisorModel(), workerModel],
      agents: [{ ...supervisor, handoffPolicies: [{ toAgentId: "worker", requireApproval: true }] }, worker],
      defaultAgent: "supervisor"
    });
    const output = await app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 2 });
    // Fail closed: the approval-gated target never runs; the handoff stays surfaced (the maxHandoffs:0 shape).
    expect(workerModel.calls).toBe(0);
    expect(output.agentId).toBe("supervisor");
    expect(output.handoff?.toAgentId).toBe("worker");
    expect(output.metadata?.handoffChain).toBeUndefined();
    expect(output.metadata?.handoffBlocked).toMatchObject({
      toAgentId: "worker",
      reason: expect.stringContaining("requires approval")
    });
  });

  it("still routes a handoff whose route policy does not require approval", async () => {
    const workerModel = new CountingHandoffWorkerModel();
    const app = createOmega({
      providers: [new HandoffSupervisorModel(), workerModel],
      agents: [{ ...supervisor, handoffPolicies: [{ toAgentId: "worker", requireApproval: false }] }, worker],
      defaultAgent: "supervisor"
    });
    const output = await app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 2 });
    expect(workerModel.calls).toBe(1);
    expect(output.agentId).toBe("worker");
    expect(output.content).toBe("Resolved account ACME-42.");
    expect(output.metadata?.handoffChain).toEqual(["supervisor", "worker"]);
    expect(output.metadata?.handoffBlocked).toBeUndefined();
  });

  it("carries the caller's AbortSignal into a routed handoff hop", async () => {
    const controller = new AbortController();
    let workerSawSignal = false;
    // The worker aborts the caller's controller from inside its own call, then waits for the abort.
    // Without the caller's signal it cannot hear it and answers after 150 ms instead.
    const abortingWorker: ModelProvider = {
      id: "handoff-worker",
      supports: ["text"],
      generate(request) {
        workerSawSignal = request.signal !== undefined;
        return new Promise<ModelResponse>((resolve, reject) => {
          const timer = setTimeout(() => resolve({ content: "late worker answer" }), 150);
          request.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("worker aborted"), { name: "AbortError" }));
          }, { once: true });
          controller.abort();
        });
      }
    };
    const app = createOmega({
      providers: [new HandoffSupervisorModel(), abortingWorker],
      agents: [supervisor, worker],
      defaultAgent: "supervisor"
    });
    await expect(app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 2, signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(workerSawSignal).toBe(true);
  });

  it("streams the routed handoff hop through the caller's onModelStreamEvent", async () => {
    const deltas: string[] = [];
    const app = createOmega({
      providers: [new StreamingNativeHandoffSupervisorModel(), new StreamingHandoffWorkerModel()],
      agents: [{ ...supervisor, model: "streaming-native-handoff-supervisor" }, worker],
      defaultAgent: "supervisor"
    });
    const output = await app.run("My account is ACME-42, please fix my bill.", {
      maxHandoffs: 2,
      onModelStreamEvent: (event) => {
        if (event.kind === "model.stream.delta" && typeof event.content === "string") {
          deltas.push(event.content);
        }
      }
    });
    expect(output.agentId).toBe("worker");
    expect(deltas).toEqual(["Routing to billing.", "worker streamed delta"]);
  });
});

describe("app run options and structured output contracts", () => {
  it("streams runJson through the caller's onModelStreamEvent", async () => {
    const deltas: string[] = [];
    const app = createOmega({
      providers: [new StreamingJsonModel()],
      agents: [agent({ name: "Streaming Reporter", instructions: "Return JSON.", model: "streaming-json" })]
    });
    const result = await app.runJson<{ ok: boolean }>("Report status.", {
      output: jsonObjectOutput({ ok: "boolean" }),
      onModelStreamEvent: (event) => {
        if (event.kind === "model.stream.delta" && typeof event.content === "string") {
          deltas.push(event.content);
        }
      }
    });
    expect(result.value).toEqual({ ok: true });
    expect(deltas.join("")).toBe("{\"ok\":true}");
  });

  it("shows the model the call-level output contract, not the agent's own, when runJson overrides output", async () => {
    const overrideModel = new StaticJsonModel("json-override", "{\"sentiment\":\"positive\"}");
    const ownModel = new StaticJsonModel("json-own", "{\"invoiceNumber\":\"INV-7\"}");
    const invoiceOutput = jsonObjectOutput({ invoiceNumber: "string" });
    const app = createOmega({
      providers: [overrideModel, ownModel],
      agents: [
        agent({ id: "override-reporter", name: "Override Reporter", instructions: "Return machine data.", model: "json-override", output: invoiceOutput }),
        agent({ id: "own-reporter", name: "Own Reporter", instructions: "Return machine data.", model: "json-own", output: invoiceOutput })
      ]
    });
    const systemPrompt = (request: ModelRequest | undefined): string => (request?.messages ?? [])
      .filter((message) => message.role === "system")
      .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
      .join("\n");

    const overridden = await app.runJson<{ sentiment: string }>("override-reporter", "Classify.", {
      output: jsonObjectOutput({ sentiment: "string" })
    });
    expect(overridden.value).toEqual({ sentiment: "positive" });
    const shown = systemPrompt(overrideModel.lastRequest);
    expect(shown).toContain("\"sentiment\"");
    expect(shown).not.toContain("invoiceNumber");
    expect(shown.split("Structured output contract:")).toHaveLength(2);

    // Without an override the agent's own contract is shown exactly once (no duplicate block).
    const own = await app.runJson<{ invoiceNumber: string }>("own-reporter", "Return the invoice.");
    expect(own.value).toEqual({ invoiceNumber: "INV-7" });
    const ownShown = systemPrompt(ownModel.lastRequest);
    expect(ownShown).toContain("invoiceNumber");
    expect(ownShown.split("Structured output contract:")).toHaveLength(2);
  });

  it("enforces minimum/maximum, minLength/maxLength and minItems/maxItems in structured output schemas", async () => {
    const schema = {
      type: "object",
      properties: {
        n: { type: "number", minimum: 10, maximum: 20 },
        s: { type: "string", minLength: 3, maxLength: 5 },
        tags: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 2 }
      },
      required: ["n", "s"]
    };
    const appFor = (content: string) => createOmega({
      providers: [new StaticJsonModel("json-bounds", content)],
      agents: [agent({ name: "Bounds Reporter", instructions: "Return JSON.", model: "json-bounds" })]
    });

    const violating = await appFor("{\"n\":1,\"s\":\"y\",\"tags\":[]}").runJson("Report.", { output: schema })
      .then(() => undefined, (error: unknown) => error);
    expect(violating).toBeInstanceOf(Error);
    const message = (violating as Error).message;
    expect(message).toContain("Structured output failed validation");
    expect(message).toContain("$.n must be >= 10");
    expect(message).toContain("$.s must be at least 3 character(s)");
    expect(message).toContain("$.tags must have at least 1 item(s)");

    const tooBig = await appFor("{\"n\":21,\"s\":\"abcdef\",\"tags\":[\"a\",\"b\",\"c\"]}").runJson("Report.", { output: schema })
      .then(() => undefined, (error: unknown) => error);
    expect((tooBig as Error).message).toContain("$.n must be <= 20");
    expect((tooBig as Error).message).toContain("$.s must be at most 5 character(s)");
    expect((tooBig as Error).message).toContain("$.tags must have at most 2 item(s)");

    const conforming = await appFor("{\"n\":10,\"s\":\"xyz\",\"tags\":[\"a\"]}").runJson("Report.", { output: schema });
    expect(conforming.validation).toMatchObject({ passed: true, errors: [] });
    expect(conforming.value).toEqual({ n: 10, s: "xyz", tags: ["a"] });
  });

  it("enforces pattern, format, anyOf, oneOf and allOf in structured output schemas", async () => {
    const schema = {
      type: "object",
      properties: {
        invoice: { type: "string", pattern: "^INV-\\d{4}$" },
        dueDate: { type: "string", format: "date" },
        contact: { anyOf: [{ type: "string", format: "email" }, { type: "string", format: "uri" }] },
        amount: { oneOf: [{ type: "integer" }, { type: "string", pattern: "^\\d+\\.\\d{2}$" }] },
        lines: { type: "array", items: { allOf: [{ type: "object", required: ["sku"] }, { type: "object", properties: { sku: { type: "string", pattern: "^S" } } }] } },
        note: { type: "string", format: "x-internal", pattern: "([" }
      },
      required: ["invoice"]
    };
    const appFor = (content: string) => createOmega({
      providers: [new StaticJsonModel("json-keywords", content)],
      agents: [agent({ name: "Keyword Reporter", instructions: "Return JSON.", model: "json-keywords" })]
    });

    const violating = await appFor(JSON.stringify({
      invoice: "inv-1", dueDate: "2026-02-30", contact: "call me", amount: "12", lines: [{ sku: "X1" }, {}], note: "free text"
    })).runJson("Report.", { output: schema }).then(() => undefined, (error: unknown) => error);
    const message = (violating as Error).message;
    expect(message).toContain("$.invoice must match the pattern ^INV-\\d{4}$");
    expect(message).toContain("$.dueDate must be a valid date");
    expect(message).toContain("$.contact must match at least one of the anyOf schemas");
    expect(message).toContain("$.amount must match exactly one of the oneOf schemas (matched 0)");
    expect(message).toContain("$.lines[0].sku must match the pattern ^S");
    expect(message).toContain("$.lines[1].sku is required");
    expect(message).not.toContain("$.note"); // an unknown format and an invalid pattern are ignored

    const conforming = await appFor(JSON.stringify({
      invoice: "INV-0042", dueDate: "2026-10-02", contact: "https://example.com", amount: 12, lines: [{ sku: "S1" }], note: "x"
    })).runJson("Report.", { output: schema });
    expect(conforming.validation).toMatchObject({ passed: true, errors: [] });
  });

  it("accepts orgId as a run option and carries it into the run", async () => {
    const orgProbe = tool({
      name: "session_probe",
      description: "Reports the run's organization id.",
      execute(_input, context) {
        return { orgId: context.orgId ?? "" };
      }
    });
    const app = createOmega({
      providers: [new SessionProbeModel()],
      agents: [agent({ name: "Org Assistant", instructions: "Report the org.", model: "session-probe", tools: [orgProbe] })]
    });
    const output = await app.run("hello", { orgId: "org-1" });
    expect(output.agentId).toBe("org-assistant");
    expect(JSON.parse(String(output.content))).toEqual({ orgId: "org-1" });

    // The same option given once to a session applies to every run in it.
    const sessionOutput = await app.session({ orgId: "org-2" }).run("hello");
    expect(JSON.parse(String(sessionOutput.content))).toEqual({ orgId: "org-2" });
  });

  it("carries orgId into a routed handoff hop", async () => {
    const orgProbe = tool({
      name: "session_probe",
      description: "Reports the run's organization id.",
      execute(_input, context) {
        return { orgId: context.orgId ?? "" };
      }
    });
    const app = createOmega({
      providers: [new HandoffSupervisorModel(), new SessionProbeModel()],
      tools: [orgProbe],
      agents: [
        { id: "supervisor", name: "Supervisor", instructions: "Route billing questions.", model: "handoff-supervisor", handoffs: ["worker"] },
        { id: "worker", name: "Org Worker", instructions: "Report the org.", model: "session-probe", tools: ["session_probe"] }
      ],
      defaultAgent: "supervisor"
    });
    const output = await app.run("Please fix my bill.", { maxHandoffs: 1, orgId: "org-1" });
    expect(output.agentId).toBe("worker");
    expect(JSON.parse(String(output.content))).toEqual({ orgId: "org-1" });
  });

  it("keeps the echo provider's budget declarations when echoModel() is given a custom id", async () => {
    const provider = echoModel("echo-alt");
    expect(provider).toMatchObject({ id: "echo-alt", billing: "free", honorsMaxOutputTokens: true });
    expect(provider.hardBudget).toBeDefined();
    const output = await runAgent(
      { name: "Alt Echo", instructions: "Echo back.", model: "echo-alt" },
      "hi",
      { providers: [provider], spendBudget: { maxRunTokens: 100_000, mode: "block" } }
    );
    expect(output.content).toBe("Echo: hi");
    expect(output.usage?.costUsd ?? 0).toBe(0);
  });
});

describe("framework bundle workflow eval cases", () => {
  it("pre-approves approval gates so the omega init scaffold's generated workflow eval passes on echo", async () => {
    // The same plan `omega init --model echo` scaffolds: input -> agent -> approval (required) -> output.
    const plan = createAgentBuilderPlanFromBrief("Build a reliable local agent for Demo.", { id: "demo", model: "echo" });
    expect(plan.workflow.nodes.find((node) => node.kind === "approval")?.config).toMatchObject({
      approvalId: "policy-approval",
      required: true
    });
    const bundle = createFrameworkBundle({
      id: "demo-framework",
      name: "Demo Framework Bundle",
      agents: [plan.agent],
      workflows: [plan.workflow],
      cases: [
        { id: "brief-readiness", input: "Explain the first-run plan for Demo.", expectedOutputContains: "Echo:" },
        { id: "case-owned-decision", input: "Explain the plan.", metadata: { workflowApprovals: { "policy-approval": { approved: false, reason: "case decides" } } } },
        { id: "expects-waiting", input: "Explain the plan.", expectedWorkflowStatus: "waiting" }
      ]
    });
    const suite = bundle.workflowEvalSuites[0]!;
    const [preApproved, caseOwned, expectsWaiting] = suite.cases;
    expect(preApproved?.metadata?.workflowApprovals).toMatchObject({ "policy-approval": { approved: true } });
    // A case's own decision wins, and a case that expects to wait is not pre-approved.
    expect(caseOwned?.metadata?.workflowApprovals).toEqual({ "policy-approval": { approved: false, reason: "case decides" } });
    expect(expectsWaiting?.metadata?.workflowApprovals).toBeUndefined();

    // Stub the tools and skills the scaffold declares in omega.capabilities.json (echo never calls them).
    const skills = new SkillRegistry();
    for (const name of plan.agent.skills ?? []) {
      skills.register({ name, version: "0.0.0-test", description: `Stub skill ${name}.` });
    }
    const app = createOmega({
      agents: [plan.agent],
      tools: (plan.agent.tools ?? []).map((name) => tool({ name, description: `Stub tool ${name}.`, execute: () => ({ stubbed: true }) })),
      skills
    });
    const result = await app.evaluateWorkflow(plan.workflow, { ...suite, cases: [preApproved!] });
    const caseResult = result.caseResults[0]!;
    expect(caseResult.output.status).toBe("succeeded");
    expect(caseResult.judgeResults.filter((judge) => !judge.passed).map((judge) => `${judge.id}: ${judge.reason}`)).toEqual([]);
    expect(result.passed).toBe(true);

    // Control: the same case without the pre-supplied decision pauses at the approval node and fails.
    const { workflowApprovals: _decision, ...withoutDecision } = preApproved!.metadata ?? {};
    const paused = await app.evaluateWorkflow(plan.workflow, { ...suite, cases: [{ ...preApproved!, metadata: withoutDecision }] });
    expect(paused.caseResults[0]?.output.status).toBe("waiting");
    expect(paused.passed).toBe(false);
  });

  it("resumes wait nodes in generated cases for code-first workflows", async () => {
    const drafter = agent({ id: "gate-drafter", name: "Gate Drafter", instructions: "Draft the release note." });
    const flow = defineWorkflow({
      name: "Gated Release",
      steps: [
        inputStep(),
        agentStep("draft", drafter),
        waitStep("callback", { resumeKey: "vendor-callback", reason: "Wait for the vendor." }),
        approvalStep("ship", { approvalId: "ship", reason: "Approve ship." }),
        outputStep("final", { inputFrom: "nodes.draft" })
      ]
    });
    const bundle = createFrameworkBundle({
      name: "Gated Release Bundle",
      workflows: [flow],
      cases: [{ id: "gated", input: "Draft the note.", expectedOutputContains: "Echo:" }]
    });
    const suite = bundle.workflowEvalSuites[0]!;
    const generated = suite.cases[0]!;
    expect(generated.metadata).toMatchObject({
      workflowApprovals: { ship: { approved: true } },
      workflowResumes: { "vendor-callback": { resumed: true } }
    });
    const app = createOmega({ agents: [drafter] });

    const result = await app.evaluateWorkflow(flow, suite);
    expect(result.caseResults[0]?.output.status).toBe("succeeded");
    expect(result.caseResults[0]?.judgeResults.filter((judge) => !judge.passed).map((judge) => `${judge.id}: ${judge.reason}`)).toEqual([]);

    // Control: without the generated resume value the run waits at the wait node.
    const { workflowResumes: _resume, ...withoutResume } = generated.metadata ?? {};
    const waiting = await app.evaluateWorkflow(flow, { ...suite, cases: [{ ...generated, metadata: withoutResume }] });
    expect(waiting.caseResults[0]?.output.status).toBe("waiting");
  });
});

describe("runAgent — one-shot convenience (smallest Omega idiom)", () => {
  it("runs a single agent from raw DefineAgentOptions without building an app", async () => {
    const output = await runAgent(
      { name: "Greeter", instructions: "Say hi.", model: "static" },
      "hello",
      { providers: [new StaticJsonModel("static", "hi there")] }
    );
    expect(output.content).toBe("hi there");
    expect(output.agentId).toBe("greeter"); // id derived from the name
  });

  it("accepts an agent({...}) result and drives its tools", async () => {
    const workspaceHealth = tool({
      name: "workspace_health",
      description: "Reports health for a workspace component.",
      inputSchema: jsonObjectSchema({ component: "string" }),
      execute(input) {
        return { component: String(input.component), status: "ok" };
      }
    });
    const assistant = agent({
      name: "Framework Assistant",
      instructions: "Use tools when useful.",
      model: "tool-first",
      tools: [workspaceHealth]
    });
    const output = await runAgent(assistant, "Check the framework.", { providers: [new ToolFirstModel()] });
    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]?.name).toBe("workspace_health");
    expect(output.content).toContain("ok");
  });

  it("forwards run options to the underlying app.run (sessionId surfaces on the output)", async () => {
    const output = await runAgent(
      { name: "Greeter", instructions: "Say hi.", model: "static" },
      "hello",
      { providers: [new StaticJsonModel("static", "hi")], run: { sessionId: "sess-runagent-1" } }
    );
    expect(output.sessionId).toBe("sess-runagent-1");
  });

  it("tool() accepts a bare field-map inputSchema (no jsonObjectSchema wrapper) — same schema", () => {
    // Closes the 'terser tool authoring' half of the LangGraph simplicity gap for the common case:
    // `inputSchema: { a: "number", b: "number" }` is interpreted as object properties (all required,
    // no additional props) — deeply equal to the explicit jsonObjectSchema(...) form. The helper
    // stays as the escape hatch for descriptions / optional fields / nested schemas.
    const viaHelper = tool({ name: "add", description: "Add.", inputSchema: jsonObjectSchema({ a: "number", b: "number" }), execute: () => ({}) });
    const viaShorthand = tool({ name: "add", description: "Add.", inputSchema: { a: "number", b: "number" }, execute: () => ({}) });
    expect(viaShorthand.inputSchema).toEqual(viaHelper.inputSchema);
    expect(viaShorthand.inputSchema).toMatchObject({ type: "object", required: ["a", "b"], additionalProperties: false });
  });

  it("drives a shorthand-schema tool end-to-end through runAgent", async () => {
    const workspaceHealth = tool({
      name: "workspace_health",
      description: "Reports health for a workspace component.",
      inputSchema: { component: "string" }, // bare shorthand, no jsonObjectSchema
      execute: (input) => ({ component: String(input.component), status: "ok" })
    });
    const output = await runAgent(
      { name: "Assistant", instructions: "Use tools.", model: "tool-first", tools: [workspaceHealth] },
      "Check it.",
      { providers: [new ToolFirstModel()] }
    );
    expect(output.toolResults[0]?.name).toBe("workspace_health");
    expect(output.content).toContain("ok");
  });

  it("is pure sugar: identical output to the explicit createOmega(...).run(...) path", async () => {
    const make = () => ({
      provider: new StaticJsonModel("static", "same answer"),
      spec: { name: "Twin", instructions: "Answer.", model: "static" } as const
    });
    const viaSugar = make();
    const sugar = await runAgent(viaSugar.spec, "q", { providers: [viaSugar.provider] });

    const viaExplicit = make();
    const built = agent(viaExplicit.spec);
    const app = createOmega({ providers: [viaExplicit.provider], agents: [built], defaultAgent: built.spec.id });
    const explicit = await app.run("q");

    expect(sugar.content).toBe(explicit.content);
    expect(sugar.agentId).toBe(explicit.agentId);
  });

  it("infers a provider from a `vendor:model` string when no providers are given (2-concept idiom)", async () => {
    // The smallest possible idiom: just `tool` + `runAgent`, no explicit provider — the provider is
    // resolved from the model string (here via the test seam; production uses createProviderFromModel).
    const out = await runAgent(
      { name: "Inferred", instructions: "Answer.", model: "openai:gpt-4o-mini", tools: [] },
      "q",
      { providerFromModel: (model) => new StaticJsonModel(model, "inferred-ok") }
    );
    expect(out.content).toBe("inferred-ok");
  });

  it("does NOT infer when providers are given explicitly (they take precedence over the model string)", async () => {
    let inferCalled = false;
    const out = await runAgent(
      { name: "Explicit", instructions: "Answer.", model: "openai:gpt-4o-mini", tools: [] },
      "q",
      {
        providers: [new StaticJsonModel("openai:gpt-4o-mini", "explicit")],
        providerFromModel: () => { inferCalled = true; return new StaticJsonModel("openai:gpt-4o-mini", "inferred"); }
      }
    );
    expect(inferCalled).toBe(false); // explicit providers short-circuit inference
    expect(out.content).toBe("explicit");
  });
});

// R2-1 fix lane. Each block below is a regression test that failed before its fix.
describe("an explicit empty tool list is a closed allowlist on the app run path (W-004)", () => {
  function refundDesk() {
    const refunds: string[] = [];
    const issueRefund = tool({
      name: "issue_refund",
      description: "Refund an order in full.",
      inputSchema: { orderId: "string" },
      execute: ({ orderId }) => {
        refunds.push(String(orderId));
        return { refunded: String(orderId) };
      }
    });
    const requests: ModelRequest[] = [];
    // Offered or not, the model asks for the refund until it sees a refund result, then answers.
    const model: ModelProvider = {
      id: "scripted-desk",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        const refundTurns = request.messages.filter((message) => message.role === "tool" && message.name === "issue_refund").length;
        return refundTurns === 0
          ? { content: "", toolCalls: [{ id: "call_refund", name: "issue_refund", arguments: { orderId: "A-1" } }] }
          : { content: "done" };
      }
    };
    const billing = agent({ id: "billing", name: "Billing", instructions: "Refund orders.", model: model.id, tools: [issueRefund] });
    return { refunds, requests, model, billing, issueRefund };
  }

  it("agent({ tools: [] }) keeps the empty list, is offered no registered tools (only the ask tools), and a forced call to another agent's tool is refused", async () => {
    const desk = refundDesk();
    const faq = agent({ id: "faq", name: "FAQ", instructions: "Answer questions.", model: desk.model.id, tools: [] });
    expect(faq.spec.tools).toEqual([]);
    const app = createOmega({ providers: [desk.model], agents: [desk.billing, faq] });

    const output = await app.run("faq", "Refund order A-1.");

    expect((desk.requests[0]?.tools ?? []).map((schema) => schema.name)).toEqual(["ask_agent", "ask_agent_result"]);
    expect(desk.refunds).toEqual([]);
    expect(output.toolResults).toEqual([
      expect.objectContaining({ name: "issue_refund", ok: false, error: expect.stringContaining("not permitted for agent 'faq'") })
    ]);
  });

  it("a plain AgentSpec with tools: [] gets the same closed allowlist", async () => {
    const desk = refundDesk();
    const app = createOmega({
      providers: [desk.model],
      agents: [desk.billing, { id: "faq", name: "FAQ", instructions: "Answer questions.", model: desk.model.id, tools: [] }]
    });

    const output = await app.run("faq", "Refund order A-1.");

    expect((desk.requests[0]?.tools ?? []).map((schema) => schema.name)).toEqual(["ask_agent", "ask_agent_result"]);
    expect(desk.refunds).toEqual([]);
    expect(output.toolResults[0]).toMatchObject({ name: "issue_refund", ok: false });
  });

  it("runAgent with tools: [] is offered no tools either", async () => {
    const desk = refundDesk();
    const output = await runAgent(
      { id: "faq", name: "FAQ", instructions: "Answer questions.", model: desk.model.id, tools: [] },
      "Refund order A-1.",
      { providers: [desk.model], tools: [desk.issueRefund] }
    );

    expect(desk.requests[0]?.tools ?? []).toEqual([]);
    expect(desk.refunds).toEqual([]);
    expect(output.toolResults[0]).toMatchObject({ name: "issue_refund", ok: false });
  });

  it("an agent with tools: [] and a handoffs list is still offered the handoff tool and routes", async () => {
    const desk = refundDesk();
    const requests: ModelRequest[] = [];
    const triageModel: ModelProvider = {
      id: "scripted-triage",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        return {
          content: "Passing you to billing.",
          toolCalls: [{ id: "call_handoff", name: "omega_handoff", arguments: { agent: "billing", reason: "Refund order A-1." } }]
        };
      }
    };
    const triage = agent({ id: "triage", name: "Triage", instructions: "Route.", model: triageModel.id, tools: [], handoffs: ["billing"] });
    const app = createOmega({ providers: [triageModel, desk.model], agents: [triage, desk.billing] });

    const output = await app.run("triage", "Refund order A-1.", { maxHandoffs: 1 });

    expect(requests[0]?.tools?.map((schema) => schema.name)).toEqual(["ask_agent", "ask_agent_result", "omega_handoff"]);
    expect(output.metadata?.handoffChain).toEqual(["triage", "billing"]);
    expect(desk.refunds).toEqual(["A-1"]);
  });

  it("with a tool forge, tools: [] is offered only the forge controls and still cannot run another agent's tool", async () => {
    const desk = refundDesk();
    const faq = agent({ id: "faq", name: "FAQ", instructions: "Answer questions.", model: desk.model.id, tools: [] });
    const app = createOmega({
      providers: [desk.model],
      agents: [desk.billing, faq],
      toolForgeEngine: new RuntimeToolForge({ codegen: { generate: () => { throw new Error("no forging in this test"); } } })
    });

    const output = await app.run("faq", "Refund order A-1.");

    // improve_tool is offered only when the forge can repair (canRepair); this forge has no health ledger or store.
    expect(desk.requests[0]?.tools?.map((schema) => schema.name).sort()).toEqual(["ask_agent", "ask_agent_result", "forge_tool"]);
    expect(desk.refunds).toEqual([]);
    expect(output.toolResults[0]).toMatchObject({ name: "issue_refund", ok: false });
  });

  it("an agent with NO tools key gets no registered tools in a multi-agent app, only the ask tools", async () => {
    const desk = refundDesk();
    const faq = agent({ id: "faq", name: "FAQ", instructions: "Answer questions.", model: desk.model.id });
    expect(faq.spec.tools).toBeUndefined();
    const app = createOmega({ providers: [desk.model], agents: [desk.billing, faq] });

    const output = await app.run("faq", "Refund order A-1.");

    expect((desk.requests[0]?.tools ?? []).map((schema) => schema.name)).toEqual(["ask_agent", "ask_agent_result"]);
    expect(desk.refunds).toEqual([]);
    expect(output.toolResults[0]).toMatchObject({ name: "issue_refund", ok: false });
  });

  it("tools: \"all\" gets every registered tool in a multi-agent app (the explicit opt-in)", async () => {
    const desk = refundDesk();
    const faq = agent({ id: "faq", name: "FAQ", instructions: "Answer questions.", model: desk.model.id, tools: "all" });
    expect(faq.spec).toMatchObject({ toolAccess: "all" });
    const app = createOmega({ providers: [desk.model], agents: [desk.billing, faq] });

    await app.run("faq", "Refund order A-1.");

    expect(desk.requests[0]?.tools?.map((schema) => schema.name)).toEqual(["issue_refund", "ask_agent", "ask_agent_result"]);
    expect(desk.refunds).toEqual(["A-1"]);
  });
});

describe("modelRouter under a hard spend budget (W-005)", () => {
  const budget = { maxRunTokens: 100_000, maxRunUsd: 1 } as const;

  it("runs a router over a free, capped route instead of refusing the router before dispatch", async () => {
    const router = modelRouter({ id: "r", providers: [echoModel()] });
    const output = await runAgent({ name: "S", instructions: "x", model: "r" }, "hi", { providers: [router], spendBudget: budget });
    expect(output.content).toContain("hi");
  });

  it("allows an unpriced paid route under a token-only budget without requiring a price entry", async () => {
    let calls = 0;
    const paidRoute: ModelProvider = {
      id: "unpriced-paid-route",
      supports: ["text"],
      billing: "paid",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 },
      async generate() {
        calls += 1;
        return { content: "token-capped ok", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
      }
    };
    const router = modelRouter({ id: "r", providers: [paidRoute] });
    const output = await runAgent({ name: "S", instructions: "x", model: "r" }, "hi", {
      providers: [router],
      spendBudget: { maxRunTokens: 100_000 }
    });
    expect(output.content).toBe("token-capped ok");
    expect(calls).toBe(1);
  });

  it("prices each route on its own: an unpriced paid route is refused by its own id, before dispatch", async () => {
    let calls = 0;
    const paidRoute: ModelProvider = {
      id: "paid-route",
      supports: ["text"],
      billing: "paid",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 },
      async generate() {
        calls += 1;
        return { content: "must not run" };
      }
    };
    const router = modelRouter({ id: "r", providers: [paidRoute] });
    const run = runAgent({ name: "S", instructions: "x", model: "r" }, "hi", { providers: [router], spendBudget: budget });
    await expect(run).rejects.toMatchObject({
      name: "OmegaSpendBudgetExceededError",
      message: expect.stringMatching(/^Paid model provider paid-route has no valid positive price-table entry/)
    });
    expect(calls).toBe(0);
  });

  it("does not fall back past a route the budget refused: the refusal propagates and later routes never run", async () => {
    let paidCalls = 0;
    let backupCalls = 0;
    const paidRoute: ModelProvider = {
      id: "paid-route",
      supports: ["text"],
      billing: "paid",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 },
      async generate() {
        paidCalls += 1;
        return { content: "must not run" };
      }
    };
    const echo = echoModel("backup");
    const backup: ModelProvider = {
      ...echo,
      generate: async (request) => {
        backupCalls += 1;
        return echo.generate(request);
      }
    };
    const router = modelRouter({ id: "r", providers: [paidRoute, backup] });
    const run = runAgent({ name: "S", instructions: "x", model: "r" }, "hi", { providers: [router], spendBudget: budget });
    await expect(run).rejects.toMatchObject({ name: "OmegaSpendBudgetExceededError", dimension: "usd" });
    expect(paidCalls).toBe(0);
    expect(backupCalls).toBe(0);
  });

  it("reaches a paid HTTP route through a retry wrapper inside the router and refuses it by its own id", async () => {
    let backupCalls = 0;
    const primary = createRetryingModelProvider(
      chatCompletionsModel({ id: "primary", model: "primary-model", baseUrl: "http://127.0.0.1:9/v1", apiKey: "local-key" }),
      { maxRetries: 2 }
    );
    const echo = echoModel("backup");
    const backup: ModelProvider = { ...echo, generate: async (request) => { backupCalls += 1; return echo.generate(request); } };
    const router = modelRouter({ id: "support-router", providers: [primary, backup] });
    const run = runAgent({ name: "Support", instructions: "Answer.", model: router.id }, "hi", { providers: [router], spendBudget: budget });
    await expect(run).rejects.toMatchObject({
      name: "OmegaSpendBudgetExceededError",
      dimension: "usd",
      message: expect.stringMatching(/^Paid model provider primary has no valid positive price-table entry/)
    });
    expect(backupCalls).toBe(0);
  });

  it("does not fall back past a managed task gate's error either", async () => {
    let backupCalls = 0;
    const gated: ModelProvider = {
      id: "gated-route",
      supports: ["text"],
      async generate() {
        throw new ManagedAgentError("budget_exceeded", "Managed task exhausted its task-wide 4-model-call limit.");
      }
    };
    const echo = echoModel("backup");
    const backup: ModelProvider = { ...echo, generate: async (request) => { backupCalls += 1; return echo.generate(request); } };
    const router = modelRouter({ id: "r", providers: [gated, backup] });
    const request: ModelRequest = {
      agent: { id: "a", name: "A", instructions: "x", model: "r" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    };
    await expect(router.generate(request))
      .rejects.toMatchObject({ name: "ManagedAgentError", code: "budget_exceeded" });
    expect(backupCalls).toBe(0);
  });

  it("runs a router over a capped route under a warn-mode spend budget", async () => {
    const router = modelRouter({ id: "r", providers: [echoModel()] });
    const output = await runAgent({ name: "S", instructions: "x", model: "r" }, "hi", {
      providers: [router],
      spendBudget: { mode: "warn", maxRunTokens: 100_000 }
    });
    expect(output.content).toContain("hi");
  });

  it("keeps each route's weights when it moves the budget inside the router", async () => {
    const routes = () => [
      { provider: echoModel("low"), priority: 1 },
      { provider: echoModel("high"), priority: 10 }
    ];
    const answeredBy = async (spendBudget?: typeof budget) => {
      const trace = new InMemoryTraceSink();
      const router = modelRouter({ id: "r", policy: "balanced", providers: routes() });
      await runAgent({ name: "S", instructions: "x", model: "r" }, "hi", {
        providers: [router],
        trace,
        ...(spendBudget !== undefined ? { spendBudget } : {})
      });
      const responded = trace.events.find((event) => event.kind === "model.responded");
      return (responded?.data as JsonObject | undefined)?.modelRouter;
    };
    const unbudgeted = await answeredBy();
    const budgeted = await answeredBy(budget);
    expect(unbudgeted).toMatchObject({ providerId: "high" });
    expect(budgeted).toEqual(unbudgeted);
  });
});

describe("runWorkflow registers the tools of options.agents (W-035)", () => {
  it("runs a team whose tool-carrying agents arrive through options.agents", async () => {
    const priced: string[] = [];
    const getPrice = tool({
      name: "get_price",
      description: "Price one catalog item.",
      inputSchema: { item: "string" },
      execute: ({ item }) => {
        priced.push(String(item));
        return { item: String(item), priceUsd: 5 };
      }
    });
    const model: ModelProvider = {
      id: "scripted-team",
      supports: ["text"],
      async generate(request) {
        if (request.agent.id === "planner") {
          return { content: "Plan: price the widget." };
        }
        const toolTurns = request.messages.filter((message) => message.role === "tool").length;
        return toolTurns === 0
          ? { content: "", toolCalls: [{ id: "call_price", name: "get_price", arguments: { item: "widget" } }] }
          : { content: "widget costs $5" };
      }
    };
    const planner = agent({ id: "planner", name: "Planner", instructions: "Plan.", model: model.id });
    const solver = agent({ id: "solver", name: "Solver", instructions: "Solve.", model: model.id, tools: [getPrice] });
    const team = defineTeam({ name: "Pricing team", agents: [planner, solver] });

    const run = await createOmega({ providers: [model] }).runWorkflow(team, "Price a widget.", { agents: [planner, solver] });

    expect(run.status).toBe("succeeded");
    expect(priced).toEqual(["widget"]);
    expect(run.output).toBe("widget costs $5");
  });
});

describe("app.run says why a requested handoff was not routed (W-036)", () => {
  it("names a handoff target that is not registered on the app", async () => {
    const model: ModelProvider = {
      id: "handoff-legal",
      supports: ["text"],
      async generate() {
        return {
          content: "Passing you to legal.",
          toolCalls: [{ id: "call_handoff", name: "omega_handoff", arguments: { agent: "legal", reason: "Contract question." } }]
        };
      }
    };
    const app = createOmega({
      providers: [model],
      agents: [agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, handoffs: ["legal"] })]
    });

    const output = await app.run("Can I break my lease?", { maxHandoffs: 2 });

    expect(output.agentId).toBe("triage");
    expect(output.handoff?.toAgentId).toBe("legal");
    expect(output.metadata?.handoffChain).toBeUndefined();
    expect(output.metadata?.handoffBlocked).toEqual({
      toAgentId: "legal",
      reason: expect.stringMatching(/not registered/)
    });
  });

  it("names a handoff target outside the source agent's handoffs allowlist", async () => {
    const app = createOmega({
      providers: [new HandoffSupervisorModel(), new HandoffWorkerModel()],
      agents: [
        { id: "supervisor", name: "Supervisor", instructions: "Route.", model: "handoff-supervisor", handoffs: [] },
        { id: "worker", name: "Worker", instructions: "Resolve.", model: "handoff-worker" }
      ],
      defaultAgent: "supervisor"
    });

    const output = await app.run("My account is ACME-42, please fix my bill.", { maxHandoffs: 2 });

    expect(output.agentId).toBe("supervisor");
    expect(output.metadata?.handoffBlocked).toEqual({
      toAgentId: "worker",
      reason: expect.stringMatching(/allowlist/)
    });
  });
});

describe("a plain AgentSpec carrying tool objects (W-068)", () => {
  it("createOmega refuses it and names the two ways to pass tool objects", () => {
    const lookup = tool({ name: "lookup", description: "Look up.", inputSchema: {}, execute: () => ({}) });
    const spec = { id: "plain", name: "Plain", instructions: "Use tools.", model: "echo", tools: [lookup] };
    expect(() => createOmega({ agents: [spec as unknown as AgentSpec] }))
      .toThrow(/AgentSpec\.tools holds tool names; pass tool objects through agent\(\{ tools \}\) or createOmega\(\{ tools \}\)/);
  });
});

// Known issue #80: app proof release evidence is what `omega release create --app-proof-evidence` reads, so the
// evidence records a sha256 digest of itself: written as it is, its file verifies, and an edit afterwards is a mismatch.
describe("app proof release evidence records its digest (known issue #80)", () => {
  it("createOmegaAppProofReleaseEvidence and prepareFramework return evidence whose written file verifies", async () => {
    const assistant = agent({
      id: "proof-digest-agent",
      name: "Proof Digest Agent",
      instructions: "Answer with release evidence.",
      memory: false
    });
    const app = createOmega({ agents: [assistant] });
    const suite = evalSuite({
      name: "Proof Digest Eval",
      cases: [{ input: "Prove the digest.", expectedOutputContains: "Echo:" }]
    });
    const proof = await app.prove({ evals: [suite] });

    const evidence = createOmegaAppProofReleaseEvidence(proof, { id: "proof-digest", metadata: { commit: "4f2c9e1" } });
    const written = JSON.parse(JSON.stringify(evidence)) as Record<string, unknown>;
    expect(verifyOmegaEvidenceIntegrity(written).state).toBe("verified");
    const edited = { ...written, proof: { ...(written.proof as Record<string, unknown>), passed: false } };
    expect(verifyOmegaEvidenceIntegrity(edited).state).toBe("mismatch");

    const prepared = await app.prepareFramework({ name: "Proof Digest Framework", files: false, check: false, proof: { evals: [suite] } });
    expect(verifyOmegaEvidenceIntegrity(JSON.parse(JSON.stringify(prepared.proofEvidence))).state).toBe("verified");
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { verifyOmegaEvidenceIntegrity } from "./evidence-integrity.js";

// The step builders and defineWorkflow reach every graph-level field: a step's join `reduce`, an agent step's
// `handoffs: "route"`, and a `state` declaration the built workflow owns. Options are passed as variables (with a
// shared `label`) so this file compiles on either side of the option types.
describe("defineWorkflow reaches join reducers, handoff routing and its own state", () => {
  function joinFlow(name: string, join: OmegaWorkflowStepOptions, left: JsonObject, right: JsonObject) {
    return defineWorkflow({
      name,
      steps: [
        inputStep(),
        decisionStep("left", { input: left }),
        decisionStep("right", { input: right }),
        outputStep("final", join)
      ],
      outputNodeId: "final",
      edges: [
        workflowEdge("input", "left"),
        workflowEdge("input", "right"),
        workflowEdge("left", "final"),
        workflowEdge("right", "final")
      ]
    });
  }

  it("step reduce option reaches the node and reduces a join", async () => {
    const join = { label: "Join", reduce: { items: "append", count: "sum" } as const };
    const flow = joinFlow("Reduce join", join, { items: ["a"], count: 1 }, { items: ["b"], count: 2 });

    expect(flow.workflow.nodes.find((node) => node.id === "final")?.reduce).toEqual({ items: "append", count: "sum" });
    const run = await createOmega().runWorkflow(flow, "go");
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual({ items: ["a", "b"], count: 3 });
  });

  it("a step reduce callback runs in a code-defined workflow", async () => {
    const longest = (values: readonly JsonValue[]): JsonValue =>
      values.map(String).reduce((best, value) => (value.length > best.length ? value : best), "");
    const join = { label: "Join", reduce: { pick: longest } };
    const flow = joinFlow("Callback join", join, { pick: "ab" }, { pick: "abcd" });

    expect(flow.workflow.nodes.find((node) => node.id === "final")?.reduce?.pick).toBe(longest);
    const run = await createOmega().runWorkflow(flow, "go");
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual({ pick: "abcd" });
  });

  it("a step reduce option with an unknown reducer fails at definition time", () => {
    // A value the option type forbids, as parsed JSON could carry it.
    const join = { label: "Join", reduce: { items: "concat" } as unknown as { readonly items: "append" } };

    expect(() => defineWorkflow({ name: "Unknown reducer", steps: [inputStep(), outputStep("final", join)] }))
      .toThrow('$.nodes[1].reduce.items: Reducer must be "append", "merge", "sum", "last" or "messages".');
  });

  it("agentStep handoffs route option reaches the node and routes the handoff", async () => {
    const model: ModelProvider = {
      id: "scripted-handoff-route",
      supports: ["text"],
      async generate(request) {
        return request.agent.id === "triage"
          ? { content: "Passing on.", handoff: { toAgentId: "billing", reason: "Billing question" } }
          : { content: `${request.agent.id} answered` };
      }
    };
    const triage = agent({
      id: "triage", name: "Triage", instructions: "Route the ticket.", model: model.id, memory: false, handoffs: ["billing", "bugs"]
    });
    const billing = agent({ id: "billing", name: "Billing", instructions: "Answer billing.", model: model.id, memory: false });
    const bugs = agent({ id: "bugs", name: "Bugs", instructions: "Answer bugs.", model: model.id, memory: false });
    const routed = { label: "Triage", handoffs: "route" as const };
    const flow = defineWorkflow({
      name: "Handoff route",
      steps: [inputStep(), agentStep("triage", triage, routed), agentStep("billing", billing), agentStep("bugs", bugs)],
      outputNodeId: "billing",
      edges: [workflowEdge("input", "triage"), workflowEdge("triage", "billing"), workflowEdge("triage", "bugs")]
    });

    expect(flow.workflow.nodes.find((node) => node.id === "triage")?.handoffs).toBe("route");
    const run = await createOmega({ providers: [model] }).runWorkflow(flow, "I was charged twice.");
    expect(run.status).toBe("succeeded");
    expect(run.steps.map((step) => step.nodeId)).toContain("billing");
    expect(run.steps.map((step) => step.nodeId)).not.toContain("bugs");
    expect(run.steps.find((step) => step.nodeId === "billing")?.input).toEqual({ toAgentId: "billing", reason: "Billing question" });
  });

  it("defineWorkflow keeps its own copy of the declared state channels", () => {
    const seed: JsonValue[] = ["seed"];
    const channels: Record<string, { reducer: "append" | "last"; default?: JsonValue }> = {
      notes: { reducer: "append", default: seed }
    };
    const state = { channels };
    const flow = defineWorkflow({ name: "Own state", steps: [inputStep(), outputStep("final", { inputFrom: "state" })], state });

    seed.push("late");
    channels.added = { reducer: "last" };
    expect(flow.workflow.state).not.toBe(state);
    expect(flow.workflow.state).toEqual({ channels: { notes: { reducer: "append", default: ["seed"] } } });
  });
});

describe("defineWorkflow without the graph-level options keeps today's shape", () => {
  it("defineWorkflow without reduce, handoffs or state keeps the legacy workflow shape", () => {
    const helper = agent({ id: "helper", name: "Helper", instructions: "Help.", memory: false });
    const flow = defineWorkflow({
      name: "Legacy shape",
      steps: [inputStep(), agentStep("help", helper), decisionStep("check"), outputStep("final")]
    });

    expect(Object.hasOwn(flow.workflow, "state")).toBe(false);
    for (const node of flow.workflow.nodes) {
      expect(Object.hasOwn(node, "reduce")).toBe(false);
      expect(Object.hasOwn(node, "handoffs")).toBe(false);
    }
  });

  it("an inherited reduce, handoffs or state on Object.prototype is ignored", () => {
    const helper = agent({ id: "helper", name: "Helper", instructions: "Help.", memory: false });
    const polluted: Record<string, unknown> = {
      reduce: { items: "append" }, handoffs: "route", state: { channels: { notes: { reducer: "append" } } }
    };
    const previous = Object.keys(polluted).map((field) => Object.getOwnPropertyDescriptor(Object.prototype, field));
    let flow: ReturnType<typeof defineWorkflow> | undefined;
    try {
      for (const [field, value] of Object.entries(polluted)) {
        Object.defineProperty(Object.prototype, field, { value, configurable: true, writable: true, enumerable: false });
      }
      flow = defineWorkflow({ name: "Inherited", steps: [inputStep(), agentStep("help", helper, { label: "Help" }), outputStep("final", {})] });
    } finally {
      Object.keys(polluted).forEach((field, index) => {
        const descriptor = previous[index];
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, field);
        else Object.defineProperty(Object.prototype, field, descriptor);
      });
    }

    expect(Object.hasOwn(flow!.workflow, "state")).toBe(false);
    expect(flow!.workflow.nodes.map((node) => [node.id, Object.hasOwn(node, "reduce"), Object.hasOwn(node, "handoffs")])).toEqual([
      ["input", false, false], ["help", false, false], ["final", false, false]
    ]);
  });

  it("a builder workflow accumulates tool command updates in state and a later step reads them", async () => {
    const addNote = tool({ returnsCommand: true,
      name: "add_note",
      description: "Add a note to the workflow's shared state.",
      inputSchema: { text: "string" },
      execute: ({ text }) => ({ omegaCommand: { update: { notes: [String(text)] } } })
    });
    const flow = defineWorkflow({
      name: "Shared notes",
      steps: [
        inputStep(),
        toolStep("first", addNote, { arguments: { text: "one" } }),
        toolStep("second", addNote, { arguments: { text: "two" } }),
        outputStep("final", { inputFrom: "state" })
      ],
      state: { channels: { notes: { reducer: "append", default: [] } } }
    });

    const run = await createOmega().runWorkflow(flow, "go");
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual({ notes: ["one", "two"] });
  });

  it("defineWorkflow refuses an unknown state reducer at definition time", () => {
    const state = { channels: { notes: { reducer: "concat" } } } as never;
    expect(() => defineWorkflow({ name: "Bad state", steps: [inputStep(), outputStep("final")], state }))
      .toThrow('$.state.channels.notes.reducer: Reducer must be "append", "merge", "sum", "last" or "messages".');
  });
});

import type { OmegaWorkflowStepOptions } from "./index.js";
