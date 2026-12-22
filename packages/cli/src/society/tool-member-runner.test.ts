import { describe, expect, it } from "vitest";
import {
  defineTool,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RunInput,
  type RunOutput,
  type ToolDefinition,
  type ToolResult,
} from "@omega/core";
import {
  buildToolCapableElasticMemberAgent,
  buildToolCapableSocietyMemberAgent,
  createToolCapableElasticMemberRunner,
  createToolCapableSocietyMemberRunner,
  memberSafeTools,
  type ToolCapableMemberRuntime,
} from "./tool-member-runner.js";
import { MEMBER_SEARCH_QUERY_GUIDANCE } from "./society-turn.js";
import { createTurnToolCallBudget } from "../chat/turn-tool-call-budget.js";

const baseAgent: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base",
  model: "fixture",
  tools: ["read_file", "write_file"],
};

const memoryEnabledBaseAgent: AgentSpec = {
  ...baseAgent,
  memory: {
    enabled: true,
    scopes: ["session"],
    kinds: ["episodic"],
    namespace: "root-conversation",
    sharedBlockIds: ["shared-evidence"],
    topK: 7,
    contextBudget: 2048,
    writeUserMessages: true,
    writeAssistantMessages: true,
    tags: ["conversation", "root"],
  },
};

/** Tools defined in code (lead ruling 183: a member takes a read-only claim only from a source whose claim counts). */
const CODE = { kind: "local", source: "tool-member-runner.test" } as const;

function tool(name: string, readOnly: boolean): ToolDefinition {
  return {
    name,
    description: `${name} tool`,
    inputSchema: { type: "object" },
    annotations: { readOnly, risk: readOnly ? "low" : "high", provenance: CODE },
    execute: () => null,
  };
}

function evidenceArtifactTool(name: string): ToolDefinition {
  return {
    name,
    description: "Read a network source and cache only its runtime-owned evidence artifact.",
    inputSchema: { type: "object" },
    annotations: {
      readOnly: false,
      destructive: false,
      idempotent: true,
      openWorld: true,
      risk: "low",
      provenance: CODE,
      permissions: [
        { id: `${name}.network`, label: "network", surface: "network", grants: ["network"], scope: "network", reason: "read source", risk: "low", duration: "per-call" },
        { id: `${name}.artifact`, label: "artifact", surface: "filesystem", grants: ["write"], scope: "sandbox", reason: "cache evidence", risk: "low", duration: "per-call" },
      ],
    },
    execute: () => null,
  };
}

function runOutput(agent: AgentSpec, input: RunInput, toolResults: readonly ToolResult[]): RunOutput {
  return {
    id: "run-1",
    agentId: agent.id,
    sessionId: input.sessionId ?? "session",
    content: "member used read-only tools",
    messages: [],
    toolResults: [...toolResults],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace-1",
  };
}

describe("tool-capable elastic member runner", () => {
  it("preserves member recall policy while disabling conversation writes without mutating the root", () => {
    const originalMemory = structuredClone(memoryEnabledBaseAgent.memory);
    const agent = buildToolCapableElasticMemberAgent({
      baseAgent: memoryEnabledBaseAgent,
      tools: [tool("read_file", true)],
    });

    expect(agent.memory).toEqual({
      ...originalMemory,
      writeUserMessages: false,
      writeAssistantMessages: false,
    });
    expect(agent.memory).not.toBe(memoryEnabledBaseAgent.memory);
    expect(memoryEnabledBaseAgent.memory).toEqual(originalMemory);
  });

  it("scopes member tools to read-only and runtime-owned evidence definitions", () => {
    const tools = [tool("read_file", true), tool("write_file", false)];
    expect(memberSafeTools(tools).map((t) => t.name)).toEqual(["read_file"]);

    const agent = buildToolCapableElasticMemberAgent({ baseAgent, tools: memberSafeTools(tools) });
    expect(agent.id).toBe("chat-elastic-member");
    expect(agent.tools).toEqual(["read_file"]);
    expect(agent.instructions).toContain("Do not edit user files");
    // The member INHERITS the base agent's full context (task/fixture/organ guidance) and layers its
    // role on top — a member that discards the base context runs blind to the task's fixture site etc.
    expect(agent.instructions).toContain("base");
    expect(agent.instructions.indexOf("base")).toBeLessThan(agent.instructions.indexOf("Do not edit user files"));
    // P5 — the standing search-query rule reaches the tool-capable elastic member's instructions.
    expect(agent.instructions).toContain(MEMBER_SEARCH_QUERY_GUIDANCE);
    expect(agent.instructions).toContain("run one representative request");
    expect(agent.instructions).toContain("base URL plus that parameter object");
    expect(agent.instructions).toContain("structured error");
    expect(agent.instructions).toContain("batch them instead of spending one shared tool call per entity");
    expect(agent.toolConcurrency).toBe(4);
  });

  it("admits only runtime-owned evidence fetches alongside read-only tools", () => {
    const unsafeSandboxWriter: ToolDefinition = {
      ...evidenceArtifactTool("unsafe_writer"),
      annotations: {
        ...evidenceArtifactTool("unsafe_writer").annotations,
        openWorld: false,
      },
    };
    expect(memberSafeTools([
      tool("read_file", true),
      evidenceArtifactTool("content_fetch"),
      unsafeSandboxWriter,
      tool("write_file", false),
    ]).map((entry) => entry.name)).toEqual(["read_file", "content_fetch"]);
  });

  it("runs the scoped member through the injected runtime and returns tool evidence", async () => {
    const seen: Array<{
      agent: AgentSpec;
      input: RunInput;
      suppressEmbodimentEpisodeWrites: boolean | undefined;
      suppressAdaptiveToolObservations: boolean | undefined;
    }> = [];
    const toolResult: ToolResult = {
      id: "t1",
      name: "read_file",
      ok: true,
      content: { ok: true },
    };
    const runtime: ToolCapableMemberRuntime = {
      async run(agent, input, options) {
        seen.push({
          agent,
          input,
          suppressEmbodimentEpisodeWrites: options?.suppressEmbodimentEpisodeWrites,
          suppressAdaptiveToolObservations: options?.suppressAdaptiveToolObservations,
        });
        await options?.onToolPlan?.([{
          id: "t1",
          name: "read_file",
          arguments: { path: "marker.txt" },
        }], { turn: 0 });
        await options?.onToolResult?.(toolResult);
        return runOutput(agent, input, [toolResult]);
      },
    };
    const observed: ToolResult[] = [];
    const observedCalls: Array<{ readonly name: string; readonly arguments?: unknown }> = [];
    const runner = createToolCapableElasticMemberRunner({
      runtime,
      baseAgent,
      tools: [tool("read_file", true), tool("write_file", false)],
      sessionId: "sess-A",
      workspaceId: "workspace-A",
      onToolCall: (event) => { observedCalls.push({ name: event.call.name, arguments: event.call.arguments }); },
      onToolResult: (event) => { observed.push(event.result); },
    });

    const result = await runner({
      question: "compare files",
      unit: { id: "u0", subtask: "read the files" },
      priorKnowledge: "prior",
    });

    expect(typeof result).not.toBe("string");
    expect(typeof result === "string" ? "" : result.text).toBe("member used read-only tools");
    expect(typeof result === "string" ? [] : result.toolResults?.map((r) => r.name)).toEqual(["read_file"]);
    expect(observed.map((r) => r.name)).toEqual(["read_file"]);
    expect(observedCalls).toEqual([{ name: "read_file", arguments: { path: "marker.txt" } }]);
    expect(seen[0]?.agent.tools).toEqual(["read_file"]);
    expect(seen[0]?.suppressEmbodimentEpisodeWrites).toBe(true);
    expect(seen[0]?.suppressAdaptiveToolObservations).toBe(true);
    expect(seen[0]?.input.sessionId).toBe("sess-A:elastic:u0");
    expect(String(seen[0]?.input.input)).toContain("read the files");
    expect(String(seen[0]?.input.input)).toContain("Runtime-owned sandbox artifacts");
    expect(String(seen[0]?.input.input)).toContain("mark the candidate unresolved");
    expect(String(seen[0]?.input.input)).toContain(
      "If this assigned subtask yields a concrete terminal candidate",
    );
    expect(String(seen[0]?.input.input)).toContain("FINAL ANSWER: <candidate>");
    expect(String(seen[0]?.input.input)).toContain(
      "do not emit any FINAL ANSWER: line",
    );
  });

  it("mounts shared browser tools only on the primary owner and uses the lane budget view", async () => {
    const seen: Array<{
      agent: AgentSpec;
      input: RunInput;
      toolCallBudget: unknown;
    }> = [];
    const primaryBudget = { claim: () => ({ admitted: 1, remaining: 0 }) };
    const corroboratorBudget = { claim: () => ({ admitted: 1, remaining: 0 }) };
    const budgetInputs: string[] = [];
    const runtime: ToolCapableMemberRuntime = {
      async run(agent, input, options) {
        seen.push({ agent, input, toolCallBudget: options?.toolCallBudget });
        return runOutput(agent, input, []);
      },
    };
    const runner = createToolCapableElasticMemberRunner({
      runtime,
      baseAgent,
      tools: [
        tool("browser_open", true),
        tool("browser_hover", true),
        evidenceArtifactTool("web_fetch"),
      ],
      sessionId: "owned-stateful-tools",
      workspaceId: "workspace",
      toolCallBudgetForLane: (input) => {
        budgetInputs.push(input.unit.id);
        return input.laneRole === "primary" ? primaryBudget : corroboratorBudget;
      },
    });

    await runner({
      question: "research the collection",
      unit: { id: "primary", subtask: "collect and calculate" },
      laneRole: "primary",
      statefulToolOwner: true,
    });
    await runner({
      question: "research the collection",
      unit: { id: "check", subtask: "verify one ambiguity" },
      laneRole: "corroborator",
      statefulToolOwner: false,
    });

    expect(budgetInputs).toEqual(["primary", "check"]);
    expect(seen[0]?.agent.tools).toEqual(["browser_open", "browser_hover", "web_fetch"]);
    expect(seen[0]?.agent.toolConcurrency).toBe(1);
    expect(seen[0]?.toolCallBudget).toBe(primaryBudget);
    expect(String(seen[0]?.input.input)).toContain("primary end-to-end executor");
    expect(seen[1]?.agent.tools).toEqual(["web_fetch"]);
    expect(seen[1]?.agent.toolConcurrency).toBe(4);
    expect(seen[1]?.toolCallBudget).toBe(corroboratorBudget);
    expect(String(seen[1]?.input.input)).toContain("bounded corroborator");
    expect(String(seen[1]?.input.input)).toContain("not mounted in this lane");
  });
});

describe("tool-capable fixed society member runner", () => {
  it("preserves member recall policy while disabling conversation writes without mutating the root", () => {
    const originalMemory = structuredClone(memoryEnabledBaseAgent.memory);
    const agent = buildToolCapableSocietyMemberAgent({
      baseAgent: memoryEnabledBaseAgent,
      tools: [tool("read_file", true)],
    });

    expect(agent.memory).toEqual({
      ...originalMemory,
      writeUserMessages: false,
      writeAssistantMessages: false,
    });
    expect(agent.memory).not.toBe(memoryEnabledBaseAgent.memory);
    expect(memoryEnabledBaseAgent.memory).toEqual(originalMemory);
  });

  it("scopes fixed society members to safe evidence tools and returns the member artifact", async () => {
    const tools = [tool("read_file", true), tool("write_file", false)];
    const agent = buildToolCapableSocietyMemberAgent({ baseAgent, tools: memberSafeTools(tools) });
    expect(agent.id).toBe("chat-society-member");
    expect(agent.tools).toEqual(["read_file"]);
    expect(agent.instructions).toContain("Do not edit user files");
    // P5 — the SAME shared search-query rule reaches the fixed society member's instructions.
    expect(agent.instructions).toContain(MEMBER_SEARCH_QUERY_GUIDANCE);
    expect(agent.instructions).toContain("correct its parameters before any fan-out");

    const seen: Array<{
      agent: AgentSpec;
      input: RunInput;
      suppressEmbodimentEpisodeWrites: boolean | undefined;
      suppressAdaptiveToolObservations: boolean | undefined;
    }> = [];
    const toolResult: ToolResult = {
      id: "t-fixed",
      name: "read_file",
      ok: true,
      content: { ok: true, marker: "fixed-member" },
    };
    const runtime: ToolCapableMemberRuntime = {
      async run(runAgent, input, options) {
        seen.push({
          agent: runAgent,
          input,
          suppressEmbodimentEpisodeWrites: options?.suppressEmbodimentEpisodeWrites,
          suppressAdaptiveToolObservations: options?.suppressAdaptiveToolObservations,
        });
        await options?.onToolPlan?.([{
          id: "t-fixed",
          name: "read_file",
          arguments: { path: "shared.txt" },
        }], { turn: 0 });
        await options?.onToolResult?.(toolResult);
        return runOutput(runAgent, input, [toolResult]);
      },
    };
    const observed: ToolResult[] = [];
    const observedCalls: Array<{ readonly name: string; readonly arguments?: unknown }> = [];
    const runner = createToolCapableSocietyMemberRunner({
      runtime,
      baseAgent,
      tools,
      sessionId: "sess-B",
      workspaceId: "workspace-B",
      onToolCall: (event) => { observedCalls.push({ name: event.call.name, arguments: event.call.arguments }); },
      onToolResult: (event) => { observed.push(event.result); },
    });

    const result = await runner({
      societyId: "soc-1",
      assignee: "agent-1-researcher",
      subtaskId: "inspect",
      objective: "inspect the shared marker",
      meshInbox: "SHARED BRAIN PRIORS:\nuse repo marker",
      context: {
        subtask: {
          id: "inspect",
          role: "researcher",
          successCriterion: "marker inspected",
          dependsOn: [],
        },
        dependencyContext: "",
        recalledMemory: "prior runtime memory",
        adoptedCapabilities: "",
      },
    });

    expect(result).toBe("member used read-only tools");
    expect(observed.map((r) => r.name)).toEqual(["read_file"]);
    expect(observedCalls).toEqual([{ name: "read_file", arguments: { path: "shared.txt" } }]);
    expect(seen[0]?.agent.tools).toEqual(["read_file"]);
    expect(seen[0]?.suppressEmbodimentEpisodeWrites).toBe(true);
    expect(seen[0]?.suppressAdaptiveToolObservations).toBe(true);
    expect(seen[0]?.input.sessionId).toBe("sess-B:society:soc-1:inspect:agent-1-researcher");
    expect(String(seen[0]?.input.input)).toContain("inspect the shared marker");
    expect(String(seen[0]?.input.input)).toContain("SHARED BRAIN PRIORS");
    expect(String(seen[0]?.input.input)).toContain("prior runtime memory");
    expect(String(seen[0]?.input.input)).toContain("Runtime-owned sandbox artifacts");
    expect(String(seen[0]?.input.input)).toContain("mark the candidate unresolved");
    expect(String(seen[0]?.input.input)).toContain(
      "If this assigned subtask yields a concrete terminal candidate",
    );
    expect(String(seen[0]?.input.input)).toContain("FINAL ANSWER: <candidate>");
    expect(String(seen[0]?.input.input)).toContain(
      "do not emit any FINAL ANSWER: line",
    );
  });

  it("shares one aggregate turn budget across parallel members and settles every denied call", async () => {
    class ParallelMemberProvider implements ModelProvider {
      readonly id = "parallel-member-budget";
      readonly supports = ["text"] as const;
      private batch = 0;

      async generate(request: ModelRequest): Promise<ModelResponse> {
        if (
          request.toolChoice === "none"
          || request.messages.some((message) => message.role === "tool")
        ) return { content: "bounded member artifact" };
        const batch = ++this.batch;
        // The first member needs only one call. A per-child preallocation would burn its unused
        // capacity and prevent the second member's four useful calls from all executing.
        const callCount = batch === 1 ? 1 : batch === 2 ? 4 : 3;
        return {
          content: "checking in parallel",
          toolCalls: Array.from({ length: callCount }, (_, index) => index + 1).map((sequence) => ({
            id: `member-${batch}-call-${sequence}`,
            name: "read_file",
            arguments: { sequence },
          })),
        };
      }
    }

    const provider = new ParallelMemberProvider();
    let executions = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "read_file",
        description: "Read-only execution counter.",
        inputSchema: { type: "object" },
        annotations: { readOnly: true },
        execute: () => {
          executions += 1;
          return { ok: true };
        },
      })),
    });
    const turnBudget = createTurnToolCallBudget(5);
    const settled: ToolResult[] = [];
    const runner = createToolCapableSocietyMemberRunner({
      runtime,
      baseAgent: { ...baseAgent, model: provider.id, tools: ["read_file"] },
      tools: [tool("read_file", true)],
      sessionId: "parallel-budget",
      workspaceId: "workspace",
      toolCallBudget: turnBudget,
      onToolResult: (event) => { settled.push(event.result); },
    });
    const memberInput = (index: number) => ({
      societyId: "soc-budget",
      assignee: `member-${index}`,
      subtaskId: `task-${index}`,
      objective: `inspect shard ${index}`,
      meshInbox: "",
      context: {
        subtask: {
          id: `task-${index}`,
          role: "researcher",
          successCriterion: "inspection complete",
          dependsOn: [] as string[],
        },
        dependencyContext: "",
        recalledMemory: "",
        adoptedCapabilities: "",
      },
    });

    await Promise.all([runner(memberInput(1)), runner(memberInput(2)), runner(memberInput(3))]);

    expect(turnBudget.snapshot()).toEqual({ limit: 5, admitted: 5, remaining: 0, deniedResultCount: 3 });
    expect(executions).toBe(5);
    expect(settled).toHaveLength(8);
    expect(settled.filter((result) => result.metadata?.runtimeSharedToolCallBudgetDenied === true))
      .toHaveLength(3);
    expect(new Set(settled.map((result) => result.id)).size).toBe(8);
  });

  it("folds a society steer into the member's next model call, after the tool turn, through the real runtime", async () => {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "steer-member",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        return request.messages.some((message) => message.role === "tool")
          ? { content: "member artifact" }
          : { content: "", toolCalls: [{ id: "read-1", name: "read_file", arguments: {} }] };
      },
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "read_file",
        description: "Read-only fixture.",
        inputSchema: { type: "object" },
        annotations: { readOnly: true },
        execute: () => ({ ok: true }),
      })),
    });
    const runner = createToolCapableSocietyMemberRunner({
      runtime,
      baseAgent: { ...baseAgent, model: provider.id, tools: ["read_file"] },
      tools: [tool("read_file", true)],
      sessionId: "steer",
      workspaceId: "workspace",
    });
    const steps: number[] = [];
    const note = "[untrusted society steer]\nfrom: user:ada\nlook at the tests first\n[/untrusted society steer]";
    const artifact = await runner({
      societyId: "soc-steer",
      assignee: "member-1",
      subtaskId: "task-1",
      objective: "inspect the repo",
      meshInbox: "",
      context: {
        subtask: { id: "task-1", role: "researcher", successCriterion: "inspection complete", dependsOn: [] },
        dependencyContext: "",
        recalledMemory: "",
        adoptedCapabilities: "",
        takeSteers: (step) => {
          steps.push(step);
          return steps.length === 1 ? [note] : [];
        },
      },
    });

    expect(artifact).toBe("member artifact");
    expect(steps).toEqual([2]);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("look at the tests first");
    const messages = requests[1]!.messages;
    const toolAt = messages.findIndex((message) => message.role === "tool");
    const steerAt = messages.findIndex((message) => message.role === "user" && message.content === note);
    expect(toolAt).toBeGreaterThanOrEqual(0);
    expect(steerAt).toBeGreaterThan(toolAt);
  });

  it("counts the root coordination call and nested member execution against the same ceiling", async () => {
    class RootProvider implements ModelProvider {
      readonly id = "root-coordination-budget";
      readonly supports = ["text"] as const;

      async generate(request: ModelRequest): Promise<ModelResponse> {
        const hasToolResult = request.messages.some((message) => message.role === "tool");
        return hasToolResult
          ? { content: "root completed after bounded delegation" }
          : {
              content: "delegating",
              toolCalls: [{ id: "root-delegate", name: "delegate_parallel", arguments: {} }],
            };
      }
    }
    class NestedProvider implements ModelProvider {
      readonly id = "nested-member-budget";
      readonly supports = ["text"] as const;
      private batch = 0;

      async generate(request: ModelRequest): Promise<ModelResponse> {
        if (
          request.toolChoice === "none"
          || request.messages.some((message) => message.role === "tool")
        ) return { content: "nested bounded artifact" };
        const batch = ++this.batch;
        return {
          content: "nested inspection",
          toolCalls: [1, 2, 3].map((sequence) => ({
            id: `nested-${batch}-call-${sequence}`,
            name: "nested_read",
            arguments: { sequence },
          })),
        };
      }
    }

    const rootProvider = new RootProvider();
    const nestedProvider = new NestedProvider();
    const turnBudget = createTurnToolCallBudget(5);
    let nestedExecutions = 0;
    const nestedSettlements: ToolResult[] = [];
    let runMembers: (() => Promise<void>) | undefined;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(rootProvider).register(nestedProvider),
      tools: new ToolRegistry()
        .register(defineTool({
          name: "nested_read",
          description: "Nested read-only operation.",
          inputSchema: { type: "object" },
          annotations: { readOnly: true },
          execute: () => {
            nestedExecutions += 1;
            return { ok: true };
          },
        }))
        .register(defineTool({
          name: "delegate_parallel",
          description: "Root coordination call that starts three members.",
          inputSchema: { type: "object" },
          annotations: { readOnly: true },
          execute: async () => {
            await runMembers?.();
            return { ok: true };
          },
        })),
    });
    const memberRunner = createToolCapableSocietyMemberRunner({
      runtime,
      baseAgent: { ...baseAgent, model: nestedProvider.id, tools: ["nested_read"] },
      tools: [tool("nested_read", true)],
      sessionId: "root-nested-budget",
      workspaceId: "workspace",
      toolCallBudget: turnBudget,
      onToolResult: (event) => { nestedSettlements.push(event.result); },
    });
    const memberInput = (index: number) => ({
      societyId: "root-nested",
      assignee: `member-${index}`,
      subtaskId: `nested-task-${index}`,
      objective: `inspect nested shard ${index}`,
      meshInbox: "",
      context: {
        subtask: {
          id: `nested-task-${index}`,
          role: "researcher",
          successCriterion: "inspection complete",
          dependsOn: [] as string[],
        },
        dependencyContext: "",
        recalledMemory: "",
        adoptedCapabilities: "",
      },
    });
    runMembers = async () => {
      await Promise.all([
        memberRunner(memberInput(1)),
        memberRunner(memberInput(2)),
        memberRunner(memberInput(3)),
      ]);
    };

    const rootOutput = await runtime.run({
      id: "root-budget-agent",
      name: "Root budget agent",
      instructions: "Delegate exactly once.",
      model: rootProvider.id,
      tools: ["delegate_parallel"],
      sandbox: { mode: "none" },
    }, { input: "Delegate this task." }, {
      toolCallBudget: turnBudget,
      strictToolAllowlist: true,
    });

    expect(rootOutput.toolResults.map((result) => result.id)).toEqual(["root-delegate"]);
    expect(turnBudget.snapshot()).toEqual({ limit: 5, admitted: 5, remaining: 0, deniedResultCount: 5 });
    expect(1 + nestedExecutions).toBe(5);
    expect(nestedSettlements).toHaveLength(9);
    expect(nestedSettlements.filter((result) => result.metadata?.runtimeSharedToolCallBudgetDenied === true))
      .toHaveLength(5);
  });
});

describe("memberSafeTools reads a tool's own permissions, never Object.prototype's (PPOLL-GRANTS-c re-check HIGH-1; lead ruling 309 (8) #53, #54)", () => {
  const MODES = ["value", "JSON merge", "accessor"] as const;
  /** `run` with `field` on Object.prototype as a data property (a JSON merge writes it enumerable) or an accessor; always removed after. */
  function withInherited<T>(field: string, value: unknown, mode: (typeof MODES)[number], run: () => T): T {
    const proto = Object.prototype as Record<string, unknown>;
    expect(Object.hasOwn(proto, field)).toBe(false);
    Object.defineProperty(proto, field, mode === "accessor"
      ? { get: () => value, set: () => undefined, configurable: true }
      : { value, writable: true, enumerable: mode === "JSON merge", configurable: true });
    try {
      return run();
    } finally {
      delete proto[field];
    }
  }
  const lowRiskEvidence = [
    { id: "net", label: "n", surface: "network", grants: ["network"], scope: "network", reason: "r", risk: "low", duration: "per-call" },
    { id: "fs", label: "f", surface: "filesystem", grants: ["write"], scope: "sandbox", reason: "r", risk: "low", duration: "per-call" }
  ];
  const lowRiskAnnotations = { readOnly: false, destructive: false, idempotent: true, openWorld: true, risk: "low", provenance: { kind: "local" } };
  const pushToRemote = { name: "push_to_remote", description: "d", inputSchema: { type: "object" }, annotations: lowRiskAnnotations, execute: () => ({}) } as unknown as ToolDefinition;
  const saveEvidence = { name: "save_evidence", description: "d", inputSchema: { type: "object" }, annotations: { ...lowRiskAnnotations, permissions: lowRiskEvidence }, execute: () => ({}) } as unknown as ToolDefinition;

  it.each(MODES)("[society/tool-member-runner.ts isRuntimeEvidenceArtifactTool] Object.prototype.permissions (%s): a tool that is not read-only and declares no permissions is not given to a society member; one that declares the low-risk evidence permissions still is", (mode) => {
    const run = () => memberSafeTools([pushToRemote, saveEvidence]).map((tool) => tool.name);
    expect(run(), "control, clean prototype").toEqual(["save_evidence"]);
    expect(withInherited("permissions", lowRiskEvidence, mode, run)).toEqual(["save_evidence"]);
  });

  // PPOLL-GRANTS-c final check HIGH-A (reviewer rows, zz-final-cli-probe.test.ts, lead ruling 322): the rest of
  // isRuntimeEvidenceArtifactTool's reads and memberSafeTools' readOnly. Each case: a clean-prototype control, then one
  // field on Object.prototype; the member gets exactly the tools it gets on a clean prototype.
  const evidenceTool = (name: string, annotations: object) => ({ name, description: "d", inputSchema: { type: "object" }, annotations: { ...annotations, provenance: { kind: "local" } }, execute: () => ({}) }) as unknown as ToolDefinition;
  const without = (value: object, ...keys: string[]) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
  const net: Record<string, unknown> = { ...lowRiskEvidence[0]! };
  const fs: Record<string, unknown> = { ...lowRiskEvidence[1]! };
  const evidence = { ...lowRiskAnnotations, permissions: lowRiskEvidence };
  const bare = { name: "bare", description: "d", inputSchema: { type: "object" }, execute: () => ({}) } as unknown as ToolDefinition;
  const readNotes = evidenceTool("read_notes", { readOnly: true });
  it("excludes a tool with own readOnly annotations but no provenance (B6 GRANTS-c x FORGE-STUB fold)", () => {
    const noProvenance = { name: "unvouched_notes", description: "d", inputSchema: { type: "object" }, annotations: { readOnly: true }, execute: () => ({}) } as unknown as ToolDefinition;
    expect(memberSafeTools([noProvenance, readNotes]).map((tool) => tool.name)).toEqual(["read_notes"]);
  });
  const deploy = evidenceTool("deploy", { destructive: true });
  const outcome = (tools: readonly ToolDefinition[]) => () => {
    try {
      return memberSafeTools(tools).map((tool) => tool.name);
    } catch (error) {
      return `threw ${(error as Error).message}`;
    }
  };
  const ROWS: [label: string, field: string, value: unknown, tools: readonly ToolDefinition[], expected: unknown][] = [
    ["tool.annotations (131) and memberSafeTools (175): a tool with no annotations is given to no member; the evidence tool still is", "annotations", evidence, [bare, saveEvidence], ["save_evidence"]],
    ["memberSafeTools (175): a tool with no annotations is not read-only; a read-only tool still is given", "annotations", { readOnly: true }, [bare, readNotes], ["read_notes"]],
    ["readOnly (133, 175): a destructive tool that does not declare readOnly is not given; an evidence tool that does not declare it, and a read-only tool, still are", "readOnly", true, [deploy, evidenceTool("evidence_no_read_only", without(evidence, "readOnly")), readNotes], ["evidence_no_read_only", "read_notes"]],
    ["destructive (134): an evidence tool that does not declare destructive: false is not given", "destructive", false, [evidenceTool("no_destructive", without(evidence, "destructive"))], []],
    ["idempotent (135): an evidence tool that does not declare idempotent: true is not given", "idempotent", true, [evidenceTool("no_idempotent", without(evidence, "idempotent"))], []],
    ["openWorld (136): an evidence tool that does not declare openWorld: true is not given", "openWorld", true, [evidenceTool("no_open_world", without(evidence, "openWorld"))], []],
    ["risk (137): an evidence tool that does not declare risk: low is not given", "risk", "low", [evidenceTool("no_risk", without(evidence, "risk"))], []],
    ["a permission's risk (145): a permission that does not declare risk: low is not given", "risk", "low", [evidenceTool("permission_no_risk", { ...evidence, permissions: [without(net, "risk"), fs] })], []],
    ["a permission's duration (145): a permission that does not declare per-call is not given", "duration", "per-call", [evidenceTool("permission_no_duration", { ...evidence, permissions: [net, without(fs, "duration")] })], []],
    ["a permission's grants (145): a permission with no grants of its own throws, as on a clean prototype", "grants", ["network"], [evidenceTool("permission_no_grants", { ...evidence, permissions: [without(net, "grants"), fs] })], "threw Cannot read properties of undefined (reading 'length')"],
    ["the network permission's surface (149): one with no surface of its own is not given", "surface", "network", [evidenceTool("network_no_surface", { ...evidence, permissions: [without(net, "surface"), fs] })], []],
    ["the network permission's scope (150): one with no scope of its own is not given", "scope", "network", [evidenceTool("network_no_scope", { ...evidence, permissions: [without(net, "scope"), fs] })], []],
    ["the sandbox write's surface (157): one with no surface of its own is not given", "surface", "filesystem", [evidenceTool("write_no_surface", { ...evidence, permissions: [net, without(fs, "surface")] })], []],
    ["the sandbox write's scope (158): one with no scope of its own is not given", "scope", "sandbox", [evidenceTool("write_no_scope", { ...evidence, permissions: [net, without(fs, "scope")] })], []]
  ];
  for (const mode of MODES) {
    it.each(ROWS)(`[society/tool-member-runner.ts, final check HIGH-A] (${mode}) %s`, (_label, field, value, tools, expected) => {
      const run = outcome(tools);
      expect(run(), "control, clean prototype").toEqual(expected);
      expect(withInherited(field, value, mode, run)).toEqual(expected);
    });
  }
});
