import { describe, expect, it } from "vitest";
import {
  OMEGA_BUILDER_TEMPLATES,
  OMEGA_DEFAULT_BUILDER_MODEL,
  agentBuilderFirstRunEvidencePacketToJson,
  agentBuilderFirstRunReceiptRefs,
  createAgentBuilderPlanFromBrief,
  createPersonalAgentKit,
  createProviderFromModel,
  compileAgentBlueprint,
  emptyAgentBuilderFirstRunEvidencePacket,
  createAgentSpecFromBuilderTemplate,
  createAgentSpecFromBuilderBrief,
  createAgentBlueprintFromSpec,
  createAgentWorkflowFromSpec,
  createAgentBuilderFirstRunProof,
  generateAgentBuildArtifacts,
  parseAgentBlueprint,
  parseAgentBuilderFirstRunEvidencePacket,
  resolveDefaultBuilderModel,
  summarizeAgentBlueprintBuild,
  validateAgentBlueprint,
  createSandbox,
  type AgentBlueprint,
  type AgentSpec
} from "./index.js";

const agent: AgentSpec = {
  id: "support-operator",
  name: "Support Operator",
  instructions: "Resolve support issues with verified context and governed tools.",
  model: "futureagi-gateway/frontier-5.3",
  modalities: ["text", "image", "audio"],
  tools: ["search_docs", "create_ticket"],
  skills: ["support-triage"],
  handoffs: ["billing-specialist"],
  handoffPolicies: [{
    toAgentId: "billing-specialist",
    purpose: "Transfer billing disputes with context and approval evidence.",
    trustLevel: "review_required",
    trustDomain: "support",
    requireApproval: true,
    contextLease: { scope: "case", permissions: ["read", "cite"], maxRefs: 6, ttlMs: 600000 },
    budget: { maxDurationMs: 120000, maxModelCalls: 6, maxToolCalls: 4 },
    expectedEvidence: ["handoff_reason", "case_summary", "billing_decision"]
  }],
  memory: {
    enabled: true,
    scopes: ["user", "agent", "workspace"],
    topK: 8,
    writeUserMessages: true,
    writeAssistantMessages: true
  },
  learning: {
    mode: "supervised",
    minConfidence: 0.78,
    promoteAfter: 3,
    scopes: ["agent", "workspace"],
    reviewRequiredFor: ["safety", "procedure"]
  },
  sandbox: {
    mode: "docker",
    image: "omega-agent-sandbox:latest",
    root: "/workspace",
    network: "egress",
    timeoutMs: 60000,
    inheritEnv: false,
    secretEnv: ["OMEGA_MODEL_API_KEY"],
    commandAllowlist: ["node", "python3"],
    commandDenylist: ["rm"]
  },
  guardrails: [{ id: "no-secrets", description: "Never reveal credentials.", severity: "block" }]
};

describe("AgentBlueprint", () => {
  it("round-trips an AgentSpec through a visual blueprint with release gates", () => {
    const blueprint = createAgentBlueprintFromSpec(agent);
    const result = compileAgentBlueprint(blueprint);
    const summary = summarizeAgentBlueprintBuild(result);

    expect(result.agent).toMatchObject({
      id: agent.id,
      name: agent.name,
      instructions: agent.instructions,
      model: agent.model,
      tools: agent.tools,
      skills: agent.skills,
      handoffs: agent.handoffs,
      handoffPolicies: agent.handoffPolicies,
      memory: agent.memory,
      learning: agent.learning,
      sandbox: agent.sandbox,
      guardrails: agent.guardrails
    });
    expect(blueprint.nodes).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "handoff", label: "billing-specialist" })]));
    expect(blueprint.edges).toEqual(expect.arrayContaining([expect.objectContaining({ source: "agent", target: "handoff_billing_specialist", kind: "routes" })]));
    expect(result.releaseGates.map((gate) => gate.kind)).toEqual(["eval", "simulation", "optimization"]);
    expect(summary.ok).toBe(true);
    expect(result.contract).toMatchObject({
      agentId: agent.id,
      status: "ready",
      permissions: { maxRisk: "none" }
    });
    expect(summary.contract).toMatchObject({ agentId: agent.id, status: "ready" });
    expect(result.agent?.metadata?.omegaBlueprint).toBeTruthy();
  });

  it("compiles a graph-first blueprint into the portable AgentSpec contract", () => {
    const blueprint: AgentBlueprint = {
      id: "research-agent-blueprint",
      name: "Research Agent Blueprint",
      entryNodeId: "agent",
      nodes: [
        {
          id: "agent",
          kind: "agent",
          label: "Research Agent",
          config: {
            id: "research-agent",
            name: "Research Agent",
            instructions: "Research deeply, cite evidence, and ask for approval before high-risk tools."
          }
        },
        {
          id: "model",
          kind: "model",
          label: "futureagi-gateway/frontier-5.3",
          config: {
            model: "futureagi-gateway/frontier-5.3",
            modalities: ["text", "image", "file"]
          }
        },
        { id: "search", kind: "tool", label: "web_search", config: { name: "web_search" } },
        { id: "memory", kind: "memory", label: "Memory", config: { enabled: true, scopes: ["workspace"], topK: 5 } },
        { id: "eval", kind: "eval", label: "Evidence gate", config: { id: "evidence-gate", required: true } },
        { id: "sim", kind: "simulation", label: "Persona gate", config: { id: "persona-gate", required: true } }
      ],
      edges: [
        { id: "a-m", source: "agent", target: "model", kind: "uses" },
        { id: "a-t", source: "agent", target: "search", kind: "uses" },
        { id: "a-memory", source: "agent", target: "memory", kind: "uses" },
        { id: "a-eval", source: "agent", target: "eval", kind: "evaluates" },
        { id: "a-sim", source: "agent", target: "sim", kind: "simulates" }
      ]
    };

    const result = compileAgentBlueprint(blueprint);

    expect(result.agent?.id).toBe("research-agent");
    expect(result.agent?.tools).toEqual(["web_search"]);
    expect(result.agent?.modalities).toEqual(["text", "image", "file"]);
    expect(result.agent?.memory?.scopes).toEqual(["workspace"]);
    expect(result.releaseGates).toHaveLength(2);
    expect(result.issues.some((issue) => issue.severity === "error")).toBe(false);
  });

  it("blocks compilation when the visual graph is structurally invalid", () => {
    const blueprint: AgentBlueprint = {
      id: "broken",
      name: "Broken",
      entryNodeId: "agent",
      nodes: [{ id: "agent", kind: "agent", label: "Agent", config: { instructions: "Do the work." } }],
      edges: [{ id: "missing-edge", source: "agent", target: "missing", kind: "uses" }]
    };

    const validation = validateAgentBlueprint(blueprint);
    const result = compileAgentBlueprint(blueprint);

    expect(validation.map((issue) => issue.message)).toContain("Blueprint needs a model node.");
    expect(validation.map((issue) => issue.message)).toContain('Edge target "missing" does not exist.');
    expect(result.agent).toBeUndefined();
  });

  it("can create a deployment-only blueprint without default release gates", () => {
    const blueprint = createAgentBlueprintFromSpec(agent, { includeDefaultReleaseGates: false });
    const result = compileAgentBlueprint(blueprint);

    expect(result.agent?.id).toBe(agent.id);
    expect(result.issues.some((issue) => issue.message.includes("does not exist"))).toBe(false);
    expect(result.releaseGates).toEqual([]);
    expect(blueprint.edges.some((edge) => edge.source === "agent" && edge.target === "deployment")).toBe(true);
  });

  it("parses only structurally valid blueprints", () => {
    const blueprint = createAgentBlueprintFromSpec(agent);

    expect(parseAgentBlueprint(JSON.parse(JSON.stringify(blueprint))).id).toBe(blueprint.id);
    expect(() => parseAgentBlueprint({ id: "broken", name: "Broken", nodes: [], edges: [] })).toThrow("Blueprint must contain");
    expect(() =>
      parseAgentBlueprint({
        id: "broken",
        name: "Broken",
        nodes: [{ id: "agent", kind: "imaginary", label: "Agent" }],
        edges: []
      })
    ).toThrow("supported blueprint node kind");
  });

  it("ships research-backed builder templates as portable specs", () => {
    expect(OMEGA_BUILDER_TEMPLATES.map((template) => template.id)).toContain("sandboxed-engineer");

    const templateAgent = createAgentSpecFromBuilderTemplate("sandboxed-engineer");
    const blueprint = createAgentBlueprintFromSpec(templateAgent);
    const result = compileAgentBlueprint(blueprint);

    expect(result.agent?.tools).toContain("terminal_exec");
    expect(result.agent?.sandbox?.mode).toBe("docker");
    expect(result.agent?.learning?.reviewRequiredFor).toContain("code-review");
    expect(result.issues.some((issue) => issue.severity === "error")).toBe(false);
  });

  it("never plans a realtime agent onto sandbox mode 'remote', which needs a hosted provider (W-017)", () => {
    // `omega init --sandbox auto --category realtime` writes the plan's sandbox verbatim; 'remote' runs only
    // where a hosted provider is registered and its API key is set, so a realtime plan stays on docker.
    const plan = createAgentBuilderPlanFromBrief("A realtime voice agent that answers calls", {
      model: "echo",
      defaultCategory: "realtime"
    });
    const template = createAgentSpecFromBuilderTemplate("realtime-voice-operator");

    expect(plan.category).toBe("realtime");
    for (const sandbox of [plan.agent.sandbox, template.sandbox]) {
      expect(sandbox).toMatchObject({ mode: "docker", image: "omega-agent-sandbox:latest", root: ".omega/workspace", containerWorkspaceRoot: "/workspace" });
      // Whatever the host (Docker may be absent), the mode itself is one createSandbox implements.
      expect(() => createSandbox(sandbox)).not.toThrow(/Unsupported sandbox mode/);
    }
    expect(plan.firstRun.items.find((item) => item.id === "sandbox-posture")).toMatchObject({
      status: "ready",
      evidence: "omega-agent-sandbox:latest"
    });
    for (const builderTemplate of OMEGA_BUILDER_TEMPLATES) {
      expect(builderTemplate.agent.sandbox?.mode, builderTemplate.id).not.toBe("remote");
    }
  });

  it("no template or brief plan hands the model key to sandboxed commands", () => {
    const modelKey = /^(?:OMEGA_MODEL_API_KEY|[A-Z_]*(?:OPENAI|ANTHROPIC|GEMINI|MISTRAL|GROQ|OPENROUTER)_API_KEY)$/u;
    const plans = ["Build a coding agent for our repo.", "Answer phone calls.", "Research papers with citations.", "Manage my calendar.", "Handle refund tickets."]
      .map((brief) => createAgentBuilderPlanFromBrief(brief, { model: "echo" }).agent);
    for (const spec of [...OMEGA_BUILDER_TEMPLATES.map((template) => template.agent), ...plans]) {
      expect((spec.sandbox?.secretEnv ?? []).filter((name) => modelKey.test(name)), spec.id).toEqual([]);
    }
    // The model credential is still named as the one to set, for the runtime rather than for commands.
    expect(createAgentBuilderPlanFromBrief("Handle refund tickets.").firstRun.items.find((item) => item.id === "model-credential")?.evidence)
      .toContain("OMEGA_MODEL_API_KEY");
  });

  it("the first-run proof has every template export the model key, listing tool secrets after it", () => {
    const credential = (spec: AgentSpec) =>
      createAgentBuilderFirstRunProof(spec, createAgentWorkflowFromSpec(spec)).items.find((item) => item.id === "model-credential");
    for (const template of OMEGA_BUILDER_TEMPLATES) {
      expect(credential(createAgentSpecFromBuilderTemplate(template.id))?.command, template.id).toBe("export OMEGA_MODEL_API_KEY=...");
    }
    // The engineering template's sandbox names only its tool credential; the item still leads with the model key.
    expect(credential(createAgentSpecFromBuilderTemplate("sandboxed-engineer"))?.evidence).toBe("OMEGA_MODEL_API_KEY, GITHUB_TOKEN");
  });

  it("a docker template mounts a host directory in the project, not the container path /workspace", () => {
    const dockerSpecs = [
      ...OMEGA_BUILDER_TEMPLATES.map((template) => template.agent),
      createAgentBuilderPlanFromBrief("Handle refund tickets.").agent
    ].filter((spec) => spec.sandbox?.mode === "docker");
    expect(dockerSpecs.length).toBeGreaterThanOrEqual(5);
    for (const spec of dockerSpecs) {
      expect(spec.sandbox, spec.id).toMatchObject({ root: ".omega/workspace", containerWorkspaceRoot: "/workspace" });
    }
  });

  it("a blueprint carries a sandbox through compile exactly: none stays bare, docker keeps its container root", () => {
    const base = { id: "b", name: "B", instructions: "Do it.", model: "echo" };
    const none = compileAgentBlueprint(createAgentBlueprintFromSpec({ ...base, sandbox: { mode: "none" } }));
    expect(none.agent?.sandbox).toEqual({ mode: "none" });
    const local = compileAgentBlueprint(createAgentBlueprintFromSpec({ ...base, sandbox: { mode: "local", root: ".omega/workspace", network: "none" } }));
    expect(local.agent?.sandbox).not.toHaveProperty("image");
    const docker = { mode: "docker", image: "img:1", root: ".omega/workspace", containerWorkspaceRoot: "/app", network: "none" } as const;
    expect(compileAgentBlueprint(createAgentBlueprintFromSpec({ ...base, sandbox: docker })).agent?.sandbox).toMatchObject(docker);
  });

  it("compiles a builder brief into a governed agent and workflow", () => {
    const plan = createAgentBuilderPlanFromBrief(
      "Build an RFP response agent that reads PDFs, cites evidence, drafts proposal answers, analyzes pricing tables, and requires approval before sending."
    );
    const agentFromBrief = createAgentSpecFromBuilderBrief("Build an RFP response agent that reads PDFs and requires approval.");

    expect(plan.category).toBe("enterprise");
    expect(plan.title).toBe("RFP Response Agent");
    expect(plan.agent.tools ?? []).toEqual([]);
    expect(plan.recommendedTools).toEqual(
      expect.arrayContaining(["document_search", "extract_pdf", "draft_response", "analyze_table", "approval_request"])
    );
    expect(plan.agent.memory?.kinds).toEqual(expect.arrayContaining(["semantic", "procedural"]));
    expect(plan.agent.memory?.contextBudget).toBeGreaterThanOrEqual(1600);
    expect(plan.agent.learning?.reviewRequiredFor).toEqual(expect.arrayContaining(["legal", "approval", "external-action"]));
    expect(plan.agent.guardrails?.map((guardrail) => guardrail.id)).toContain("approval-for-external-actions");
    expect(plan.workflow.nodes.map((node) => node.kind)).toEqual(["input", "agent", "approval", "output"]);
    expect(plan.workflow.edges.map((edge) => edge.id)).toEqual(["input-agent", "agent-approval", "approval-final"]);
    expect(plan.firstRun.items.map((item) => item.id)).toEqual([
      "model-credential",
      "sandbox-posture",
      "trace-path",
      "proof-gates",
      "release-packet"
    ]);
    expect(plan.firstRun.items.find((item) => item.id === "sandbox-posture")?.status).toBe("ready");
    expect(plan.firstRun.items.find((item) => item.id === "model-credential")?.evidence).toContain("OMEGA_MODEL_API_KEY");
    expect(plan.firstRun.lifecycle?.map((stage) => stage.id)).toEqual([
      "create",
      "connect",
      "prove",
      "operate",
      "learn",
      "ship"
    ]);
    expect(plan.firstRun.lifecycle?.find((stage) => stage.id === "prove")).toMatchObject({
      owner: "Eval owner",
      itemIds: ["proof-gates"]
    });
    expect(plan.firstRun.commands).toEqual(expect.arrayContaining([
      expect.stringContaining("workflow run"),
      expect.stringContaining("release create")
    ]));
    expect(plan.firstRun.score).toBeGreaterThan(65);
    expect(plan.firstRunEvalSuite.cases.map((evalCase) => evalCase.id)).toEqual(expect.arrayContaining([
      "brief-readiness",
      "capability-boundary",
      "proof-lifecycle",
      "learning-loop",
      "approval-rehearsal",
      "source-grounding",
      "multimodal-intake"
    ]));
    expect(plan.firstRunEvalSuite.metadata).toMatchObject({
      source: "omega.builder.first-run",
      category: "enterprise"
    });
    expect(plan.firstRunEvalSuite.cases.find((evalCase) => evalCase.id === "proof-lifecycle")?.input).toContain("Create, Connect, Prove, Operate, Learn, and Ship");
    expect(plan.firstRunSimulationScenario.turns.map((turn) => turn.id)).toEqual(expect.arrayContaining([
      "readiness",
      "proof-review",
      "learning-review",
      "approval-block",
      "evidence-challenge"
    ]));
    expect(plan.firstRunSimulationScenario.metadata).toMatchObject({
      source: "omega.builder.first-run",
      category: "enterprise"
    });
    expect(agentFromBrief.metadata?.omegaBuilderBrief).toBeTruthy();
  });

  it("normalizes first-run evidence packets as a shared proof protocol", () => {
    const emptyJson = agentBuilderFirstRunEvidencePacketToJson(emptyAgentBuilderFirstRunEvidencePacket());
    expect(emptyJson).toMatchObject({
      availableSecrets: [],
      receipts: {
        workflowRun: false,
        evalResult: false,
        simulationResult: false,
        release: false
      }
    });

    const packet = parseAgentBuilderFirstRunEvidencePacket({
      availableSecrets: "OMEGA_MODEL_API_KEY, OMEGA_SEARCH_KEY",
      receipts: {
        workflowRun: { status: "complete", ref: "trace_1" },
        eval: { result: { passed: true }, evidence_refs: ["eval_1"] },
        simulationResult: "simulation_1",
        releaseRecord: { release: { status: "promoted" }, evidenceRef: "release_1" }
      }
    });

    expect(packet.availableSecrets).toEqual(["OMEGA_MODEL_API_KEY", "OMEGA_SEARCH_KEY"]);
    expect(packet.receipts.workflowRun).toMatchObject({
      passed: true,
      status: "complete",
      ref: "trace_1",
      evidenceRefs: ["trace_1"]
    });
    expect(packet.receipts.evalResult).toMatchObject({
      passed: true,
      ref: "eval_1",
      evidenceRefs: ["eval_1"],
      summary: "passed=true"
    });
    expect(packet.receipts.simulationResult).toMatchObject({
      passed: true,
      ref: "simulation_1",
      evidenceRefs: ["simulation_1"]
    });
    expect(packet.receipts.release).toMatchObject({
      passed: true,
      ref: "release_1",
      evidenceRefs: ["release_1"],
      summary: "release status=promoted"
    });
    expect(agentBuilderFirstRunReceiptRefs(packet.receipts.workflowRun, packet.receipts.evalResult, packet.receipts.release)).toEqual([
      "trace_1",
      "eval_1",
      "release_1"
    ]);
    expect(agentBuilderFirstRunEvidencePacketToJson(packet)).toMatchObject({
      availableSecrets: ["OMEGA_MODEL_API_KEY", "OMEGA_SEARCH_KEY"],
      receipts: {
        workflowRun: { passed: true, ref: "trace_1", evidenceRefs: ["trace_1"] },
        evalResult: { passed: true, ref: "eval_1", evidenceRefs: ["eval_1"] },
        simulationResult: { passed: true, ref: "simulation_1", evidenceRefs: ["simulation_1"] },
        release: { passed: true, ref: "release_1", evidenceRefs: ["release_1"] }
      }
    });
  });

  it("generates pathway-to-code artifacts from compiled blueprints", () => {
    const result = compileAgentBlueprint(createAgentBlueprintFromSpec(agent));
    const artifacts = generateAgentBuildArtifacts(result);

    expect(artifacts.map((artifact) => artifact.label)).toEqual([
      "omega.blueprint.json",
      "omega.agent.json",
      "omega.workflow.json",
      "quickstart.ts",
      "release commands",
      "AGENTS.md"
    ]);
    expect(artifacts.find((artifact) => artifact.id === "quickstart-ts")?.content).toContain("OmegaRuntime");
    const commands = artifacts.find((artifact) => artifact.id === "commands")?.content;
    expect(artifacts.find((artifact) => artifact.id === "workflow-json")?.content).toContain('"kind": "agent"');
    expect(commands).toContain("workflow run");
    expect(commands).toContain("framework bundle");
    expect(commands).toContain("framework check");
    expect(commands).toContain("framework commands");
    expect(commands).toContain("framework status");
    expect(commands).toContain("release create");
    expect(commands).toContain("serve --spec");
  });

  it("creates an executable workflow scaffold from an AgentSpec", () => {
    const workflow = createAgentWorkflowFromSpec(agent);

    expect(workflow.id).toBe("support_operator-workflow");
    expect(workflow.entryNodeIds).toEqual(["input"]);
    expect(workflow.outputNodeId).toBe("final");
    expect(workflow.nodes.map((node) => node.kind)).toEqual(["input", "agent", "output"]);
    expect(workflow.edges.map((edge) => edge.id)).toEqual(["input-agent", "agent-final"]);
    expect(workflow.nodes.find((node) => node.id === "agent")?.config?.agent).toMatchObject({ id: agent.id });
  });

  it("can ship a caller-provided workflow artifact", () => {
    const workflow = createAgentWorkflowFromSpec(agent, { id: "custom-review-workflow" });
    const result = compileAgentBlueprint(createAgentBlueprintFromSpec(agent));
    const artifacts = generateAgentBuildArtifacts(result, { workflow });

    expect(artifacts.find((artifact) => artifact.id === "workflow-json")?.content).toContain("custom-review-workflow");
  });
});

describe("blueprint sandbox round trip for remote sandboxes", () => {
  it("keeps provider, egress allow-list and network through blueprint -> spec, without inventing a Docker image or root", () => {
    const agent = {
      id: "remote-rt",
      name: "Remote RT",
      instructions: "x",
      model: "echo",
      tools: [],
      sandbox: { mode: "remote", provider: "e2b", network: "egress", egressAllowlist: ["example.com"], timeoutMs: 5000 }
    } as const;
    const blueprint = createAgentBlueprintFromSpec(agent as never);
    const node = blueprint.nodes.find((item) => item.kind === "sandbox")!;
    expect(node.config).toMatchObject({ mode: "remote", provider: "e2b", egressAllowlist: ["example.com"], network: "egress" });
    expect(node.config).not.toHaveProperty("image");
    expect(node.config).not.toHaveProperty("root");
    expect(compileAgentBlueprint(blueprint).agent?.sandbox).toEqual(agent.sandbox);
  });
});

describe("default builder model resolution", () => {
  it("never emits the unrecognized 'futureagi-gateway' default across templates, briefs, or personal kits", () => {
    for (const template of OMEGA_BUILDER_TEMPLATES) {
      expect(template.agent.model).not.toBe("futureagi-gateway");
      expect(template.agent.model).toContain(":");
      expect(() => createProviderFromModel(template.agent.model, { apiKey: "test-key", env: {} })).not.toThrow();
    }
    const plan = createAgentBuilderPlanFromBrief("Triage inbound billing tickets", { env: {} });
    expect(plan.agent.model).toBe("echo");

    const kit = createPersonalAgentKit({ env: { OPENAI_API_KEY: "test-openai" } });
    expect(kit.agent.model).toBe("openai:gpt-5.4");
    expect(() => createProviderFromModel(kit.agent.model, { apiKey: "test-key", env: {} })).not.toThrow();

    expect(resolveDefaultBuilderModel({ OMEGA_MODEL: "google:gemini-4" })).toBe("google:gemini-4");
    expect(resolveDefaultBuilderModel({ OMEGA_MODEL: "echo" })).toBe("echo");
    expect(resolveDefaultBuilderModel({ ANTHROPIC_API_KEY: "k" })).toBe("anthropic:claude-sonnet-5-5");
    expect(resolveDefaultBuilderModel({ OPENAI_API_KEY: "k" })).toBe("openai:gpt-5.4");
    expect(resolveDefaultBuilderModel({ GEMINI_API_KEY: "k" })).toBe("google:gemini-3.5-flash-lite");
    expect(resolveDefaultBuilderModel({ AGENTCC_API_KEY: "sk-agentcc-test-0001" })).toBe(OMEGA_DEFAULT_BUILDER_MODEL);
    expect(resolveDefaultBuilderModel({})).toBe("echo");
  });
});
