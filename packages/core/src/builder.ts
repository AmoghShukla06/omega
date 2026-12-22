import { blockField, parseWorkingMemory } from "./working-memory-policy.js";
import { createAgentContract, summarizeAgentContract, type AgentContract } from "./agent-contract.js";
import type { EvalJudgeSpec, EvalSuite } from "./evals.js";
import {
  describeSandboxNetworkNoneHost,
  sandboxPolicyForNetworkNoneHost,
  type SandboxNetworkNoneHostReport
} from "./sandbox-network-host.js";
import type { SimulationScenario } from "./simulation.js";
import type {
  AgentSpec,
  GuardrailPolicy,
  HandoffRouteContextPermission,
  HandoffRoutePolicy,
  JsonObject,
  JsonValue,
  LearningPolicy,
  MemoryPolicy,
  MemoryScope,
  Modality,
  SandboxPolicy
} from "./types.js";
import type { AgentWorkflow } from "./workflow.js";
import { briefCategory, briefSignals, readBrief } from "./builder-brief-signals.js";
import { declaresEnforcingCheck } from "./guardrails.js";
export type AgentBlueprintNodeKind =
  | "agent"
  | "model"
  | "connector"
  | "tool"
  | "skill"
  | "memory"
  | "learning"
  | "sandbox"
  | "guardrail"
  | "handoff"
  | "eval"
  | "simulation"
  | "optimization"
  | "deployment"
  | "realtime";

export type AgentBlueprintEdgeKind =
  | "uses"
  | "routes"
  | "guards"
  | "evaluates"
  | "simulates"
  | "optimizes"
  | "deploys"
  | "streams";

export type AgentBuildIssueSeverity = "error" | "warning" | "info";

export interface AgentBlueprintPosition {
  readonly x: number;
  readonly y: number;
}

export interface AgentBlueprintNode {
  readonly id: string;
  readonly kind: AgentBlueprintNodeKind;
  readonly label: string;
  readonly description?: string;
  readonly position?: AgentBlueprintPosition;
  readonly config?: JsonObject;
}

export interface AgentBlueprintEdge {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly kind: AgentBlueprintEdgeKind;
  readonly label?: string;
  readonly config?: JsonObject;
}

export interface AgentBlueprint {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly entryNodeId?: string;
  readonly nodes: readonly AgentBlueprintNode[];
  readonly edges: readonly AgentBlueprintEdge[];
  readonly metadata?: JsonObject;
}

export interface AgentBuildIssue {
  readonly severity: AgentBuildIssueSeverity;
  readonly path: string;
  readonly message: string;
  readonly nodeId?: string;
  readonly edgeId?: string;
}

export interface AgentBuildModule {
  readonly nodeId: string;
  readonly kind: AgentBlueprintNodeKind;
  readonly label: string;
  readonly status: "compiled" | "ignored" | "blocked";
  readonly detail: string;
}

export interface AgentBuildReleaseGate {
  readonly nodeId: string;
  readonly kind: "eval" | "simulation" | "optimization";
  readonly id: string;
  readonly required: boolean;
  readonly command?: string;
  readonly config: JsonObject;
}

export interface AgentBlueprintCompileResult {
  readonly blueprint: AgentBlueprint;
  readonly agent?: AgentSpec;
  readonly contract?: AgentContract;
  readonly issues: readonly AgentBuildIssue[];
  readonly modules: readonly AgentBuildModule[];
  readonly releaseGates: readonly AgentBuildReleaseGate[];
}

export interface CreateAgentBlueprintOptions {
  readonly id?: string;
  readonly name?: string;
  readonly includeDefaultReleaseGates?: boolean;
  readonly includeDeployment?: boolean;
}

export interface AgentBuilderTemplate {
  readonly id: string;
  readonly name: string;
  readonly category: "personal" | "enterprise" | "realtime" | "engineering" | "research";
  readonly summary: string;
  readonly tags: readonly string[];
  readonly agent: AgentSpec;
}

export type AgentBuilderBriefCategory = AgentBuilderTemplate["category"];

export interface AgentBuilderBriefOptions {
  /** Agent id. If omitted, the builder derives it from the brief title. */ readonly id?: string;
  /** Agent model id. Defaults to {@link resolveDefaultBuilderModel} across plans, templates, kits, and `createOmegaAppFromBrief`. @default resolveDefaultBuilderModel() */ readonly model?: string;
  /** Environment used by {@link resolveDefaultBuilderModel} when `model` is omitted. */ readonly env?: Readonly<Record<string, string | undefined>>;
  /** The template category, chosen outright: the brief's keywords then shape tools and guardrails but not the category. */
  readonly category?: AgentBuilderBriefCategory;
  /** The category when the brief matches no category keyword and no governed keyword. `enterprise` when unset. */
  readonly defaultCategory?: AgentBuilderBriefCategory;
}

/** Options for {@link createAgentSpecFromBuilderTemplate}. */
export interface AgentBuilderTemplateSpecOptions {
  /** Override the template's model id. Defaults to {@link resolveDefaultBuilderModel}. */
  readonly model?: string;
  /** Environment used by {@link resolveDefaultBuilderModel} when `model` is omitted. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * The host's answer for a template whose sandbox is local with `network: "none"` (`personal-operator`):
   * `describeSandboxNetworkNoneHost()`, the check `omega init` makes. Where a local sandbox cannot hold
   * `"none"` and Docker can, the spec gets the docker sandbox `sandboxPolicyForNetworkNoneHost` gives;
   * otherwise the local one, whose commands a refusing host refuses with a one-line fix. Never full network.
   * Unset, this host is asked (on Linux the namespace probe and, where it fails, Docker, once per process).
   */
  readonly networkNoneHost?: SandboxNetworkNoneHostReport;
}

/** Options for {@link createAgentBuilderFirstRunProof}. */
export interface AgentBuilderFirstRunProofOptions {
  /**
   * The host's answer for an agent whose sandbox is local with `network: "none"`: where a local sandbox
   * cannot hold it, the `sandbox-posture` item is `blocked` and says the sandbox is refused, with the
   * reason and the fix. Unset, this host is asked (`describeSandboxNetworkNoneHost()`), for such an
   * agent only.
   */
  readonly networkNoneHost?: SandboxNetworkNoneHostReport;
}

/**
 * The sandbox a template or first-run check sees on this host: a local `network: "none"` moves to the docker
 * sandbox that holds it where `host` says Docker can, and nothing else changes. Asks the host only for a local
 * `"none"`.
 */
function sandboxForNetworkNoneHost(sandbox: SandboxPolicy, host: SandboxNetworkNoneHostReport | undefined): SandboxPolicy {
  if (sandbox.mode !== "local" || sandbox.network !== "none") return sandbox;
  return sandboxPolicyForNetworkNoneHost(sandbox, host ?? describeSandboxNetworkNoneHost());
}

export interface AgentBuilderBriefPlan {
  readonly agent: AgentSpec;
  readonly workflow: AgentWorkflow;
  readonly category: AgentBuilderBriefCategory;
  readonly title: string;
  readonly summary: string;
  readonly signals: readonly string[];
  readonly tools: readonly string[];
  /** Non-blocking scaffold tool names recommended by the brief compiler (omitted from `agent.tools` so stock `runAgent` runs unedited). */
  readonly recommendedTools: readonly string[];
  /** Non-blocking scaffold skill names recommended by the brief compiler (omitted from `agent.skills` so stock `runAgent` runs unedited). */
  readonly recommendedSkills: readonly string[];
  /** Non-blocking scaffold handoff targets recommended by the brief compiler (omitted from `agent.handoffs` so stock `runAgent` runs unedited). */
  readonly recommendedHandoffs: readonly string[];
  readonly guardrails: readonly string[];
  readonly firstRun: AgentBuilderFirstRunProof;
  readonly firstRunEvalSuite: EvalSuite;
  readonly firstRunSimulationScenario: SimulationScenario;
}

export type AgentBuilderFirstRunPostureKind = "credential" | "sandbox" | "trace" | "eval" | "release";

export type AgentBuilderFirstRunPostureStatus = "ready" | "needs_review" | "blocked";

export interface AgentBuilderFirstRunPostureItem {
  readonly id: string;
  readonly kind: AgentBuilderFirstRunPostureKind;
  readonly label: string;
  readonly status: AgentBuilderFirstRunPostureStatus;
  readonly detail: string;
  readonly evidence: string;
  readonly next: string;
  readonly command?: string;
}

export type AgentBuilderFirstRunLifecycleStageId = "create" | "connect" | "prove" | "operate" | "learn" | "ship";

export interface AgentBuilderFirstRunLifecycleStage {
  readonly id: AgentBuilderFirstRunLifecycleStageId;
  readonly label: string;
  readonly owner: string;
  readonly objective: string;
  readonly entry: string;
  readonly evidence: string;
  readonly exit: string;
  readonly status: AgentBuilderFirstRunPostureStatus;
  readonly next: string;
  readonly itemIds: readonly string[];
  readonly command?: string;
}

export interface AgentBuilderFirstRunProof {
  readonly score: number;
  readonly items: readonly AgentBuilderFirstRunPostureItem[];
  readonly lifecycle?: readonly AgentBuilderFirstRunLifecycleStage[];
  readonly commands: readonly string[];
}

export interface AgentBuilderFirstRunProofAssetOptions {
  readonly id?: string;
  readonly name?: string;
  readonly source?: string;
  readonly expectedOutputContains?: string | readonly string[];
}

export type AgentBuilderFirstRunReceiptKey = "workflowRun" | "evalResult" | "simulationResult" | "release";

export interface AgentBuilderFirstRunReceiptEvidence {
  readonly passed: boolean;
  readonly status?: string;
  readonly ref?: string;
  readonly evidenceRef?: string;
  readonly evidenceRefs: readonly string[];
  readonly summary?: string;
}

export interface AgentBuilderFirstRunReceiptSet {
  readonly workflowRun: AgentBuilderFirstRunReceiptEvidence;
  readonly evalResult: AgentBuilderFirstRunReceiptEvidence;
  readonly simulationResult: AgentBuilderFirstRunReceiptEvidence;
  readonly release: AgentBuilderFirstRunReceiptEvidence;
}

export interface AgentBuilderFirstRunEvidencePacket {
  readonly availableSecrets: readonly string[];
  readonly receipts: AgentBuilderFirstRunReceiptSet;
}

export interface AgentBuildArtifact {
  readonly id: string;
  readonly label: string;
  readonly kind: "json" | "typescript" | "markdown" | "commands";
  readonly content: string;
}

export interface GenerateAgentBuildArtifactsOptions {
  readonly specPath?: string;
  readonly blueprintPath?: string;
  readonly workflowPath?: string;
  readonly workflow?: AgentWorkflow;
}

export interface CreateAgentWorkflowOptions {
  readonly id?: string;
  readonly name?: string;
  readonly outputNodeId?: string;
}

/** Default `vendor:model` id for agent builder templates, brief plans, and personal kits. */
export const OMEGA_DEFAULT_BUILDER_MODEL = "anthropic:claude-sonnet-5-5";

/**
 * Resolve a recognized `vendor:model` default for agent builder templates, brief plans, and personal kits.
 * Honors `OMEGA_MODEL` (when in `vendor:model` form), otherwise selects a flagship model matching the
 * first configured provider key in `env`, falling back to {@link OMEGA_DEFAULT_BUILDER_MODEL} (which also
 * routes through the Future AGI one-key gateway when `AGENTCC_API_KEY` is configured).
 */
export function resolveDefaultBuilderModel(
  env: Readonly<Record<string, string | undefined>> = typeof process !== "undefined" ? process.env : {}
): string {
  const configured = env.OMEGA_MODEL?.trim();
  if (configured && (configured === "echo" || configured.includes(":"))) return configured;
  if (env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim()) return "anthropic:claude-sonnet-5-5";
  if (env.OPENAI_API_KEY?.trim()) return "openai:gpt-5.4";
  if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) return "google:gemini-3-flash";
  if (env.OPENROUTER_API_KEY?.trim()) return "openrouter:anthropic/claude-sonnet-4.6";
  if (env.DEEPSEEK_API_KEY?.trim()) return "deepseek:deepseek-chat";
  if (env.AGENTCC_API_KEY?.trim()) return OMEGA_DEFAULT_BUILDER_MODEL;
  return "echo";
}

export const OMEGA_BUILDER_TEMPLATES: readonly AgentBuilderTemplate[] = Object.freeze([
  {
    id: "support-operator",
    name: "Enterprise Support Operator",
    category: "enterprise",
    summary: "Multimodal support agent with governed tools, durable memory, supervised learning, sandboxed actions, and release gates.",
    tags: ["support", "multimodal", "memory", "learning"],
    agent: {
      id: "support-operator",
      name: "Support Operator",
      instructions: "Resolve user issues with tools, cite durable context, and learn only from verified outcomes.",
      model: OMEGA_DEFAULT_BUILDER_MODEL,
      modalities: ["text", "image", "audio"],
      tools: ["search_docs", "create_ticket"],
      skills: ["support-triage"],
      handoffs: ["billing-specialist"],
      memory: {
        enabled: true,
        scopes: ["user", "agent", "workspace"],
        topK: 8,
        writeUserMessages: true,
        writeAssistantMessages: true,
        tags: ["support"]
      },
      learning: {
        mode: "supervised",
        minConfidence: 0.72,
        promoteAfter: 3,
        scopes: ["agent", "workspace"],
        reviewRequiredFor: ["safety", "procedure"]
      },
      sandbox: {
        mode: "docker",
        image: "omega-agent-sandbox:latest",
        root: ".omega/workspace",
        network: "full",
        timeoutMs: 60000,
        inheritEnv: false,
        containerWorkspaceRoot: "/workspace",
        commandAllowlist: ["node", "python3"]
      },
      guardrails: [{ id: "no-secrets", description: "Never reveal credentials, tokens, or private customer data.", severity: "block", builtin: "secrets" }]
    }
  },
  {
    id: "sandboxed-engineer",
    name: "Sandboxed Software Engineer",
    category: "engineering",
    summary: "Code-and-terminal worker optimized for inspect, edit, test, trace, and rollback loops inside isolated workspaces.",
    tags: ["sandbox", "code", "terminal", "evals"],
    agent: {
      id: "sandboxed-engineer",
      name: "Sandboxed Software Engineer",
      instructions:
        "Solve software tasks by inspecting files, forming a concise plan, editing minimally, running tests, and preserving evidence in the trace.",
      model: OMEGA_DEFAULT_BUILDER_MODEL,
      modalities: ["text", "file", "event"],
      tools: ["terminal_exec", "terminal_read", "terminal_write", "terminal_list"],
      skills: ["repo-inspection", "test-driven-debugging"],
      memory: {
        enabled: true,
        scopes: ["agent", "workspace", "session"],
        topK: 12,
        writeUserMessages: true,
        writeAssistantMessages: true,
        tags: ["engineering", "terminal"]
      },
      learning: {
        mode: "supervised",
        minConfidence: 0.82,
        promoteAfter: 4,
        scopes: ["agent", "workspace"],
        reviewRequiredFor: ["procedure", "safety", "code-review"]
      },
      sandbox: {
        mode: "docker",
        image: "omega-agent-sandbox:latest",
        root: ".omega/workspace",
        containerWorkspaceRoot: "/workspace",
        network: "full",
        timeoutMs: 120000,
        inheritEnv: false,
        secretEnv: ["GITHUB_TOKEN"],
        commandAllowlist: ["node", "python3", "pnpm", "npm", "git", "rg"]
      },
      guardrails: [
        { id: "preserve-user-work", description: "Never revert unrelated user changes or delete unverified files.", severity: "warn" },
        { id: "test-before-finish", description: "Run the narrowest relevant verification before declaring completion.", severity: "warn" }
      ]
    }
  },
  {
    id: "realtime-voice-operator",
    name: "Realtime Voice Operator",
    category: "realtime",
    summary: "Voice-first agent with audio/event modalities, tool approvals, workspace context, and production-ready handoff hooks.",
    tags: ["voice", "room", "realtime", "handoff"],
    agent: {
      id: "realtime-voice-operator",
      name: "Realtime Voice Operator",
      instructions:
        "Handle live user conversations with low-latency responses, interrupt safely, summarize decisions, and escalate when confidence is low.",
      model: OMEGA_DEFAULT_BUILDER_MODEL,
      modalities: ["text", "audio", "event"],
      tools: ["lookup_account", "schedule_callback", "handoff_to_human"],
      skills: ["voice-turn-taking", "call-summary"],
      handoffs: ["human-operator"],
      memory: {
        enabled: true,
        scopes: ["user", "session", "workspace"],
        topK: 6,
        writeUserMessages: true,
        writeAssistantMessages: true,
        tags: ["voice"]
      },
      learning: {
        mode: "candidate",
        minConfidence: 0.78,
        promoteAfter: 3,
        scopes: ["agent", "workspace"],
        reviewRequiredFor: ["safety", "procedure", "voice"]
      },
      sandbox: {
        // No backend in this repository runs 'remote' (createSandbox throws), so the template uses the
        // same container defaults as the other non-personal templates.
        mode: "docker",
        image: "omega-agent-sandbox:latest",
        root: ".omega/workspace",
        network: "full",
        timeoutMs: 45000,
        inheritEnv: false,
        containerWorkspaceRoot: "/workspace",
        commandAllowlist: ["node", "python3"]
      },
      guardrails: [{ id: "confirm-before-action", description: "Confirm user intent before external side effects.", severity: "warn" }]
    }
  },
  {
    id: "research-analyst",
    name: "Research Analyst",
    category: "research",
    summary: "Evidence-first research agent with source memory, citation discipline, simulation gates, and safe tool execution.",
    tags: ["research", "citations", "evals", "memory"],
    agent: {
      id: "research-analyst",
      name: "Research Analyst",
      instructions:
        "Research claims from primary sources, separate evidence from inference, cite sources, and ask for clarification when evidence is weak.",
      model: OMEGA_DEFAULT_BUILDER_MODEL,
      modalities: ["text", "image", "file"],
      tools: ["web_search", "read_url", "extract_pdf"],
      skills: ["source-triage", "citation-review"],
      memory: {
        enabled: true,
        scopes: ["agent", "workspace"],
        topK: 10,
        writeUserMessages: true,
        writeAssistantMessages: false,
        tags: ["research"]
      },
      learning: {
        mode: "supervised",
        minConfidence: 0.8,
        promoteAfter: 3,
        scopes: ["agent", "workspace"],
        reviewRequiredFor: ["evidence", "safety"]
      },
      sandbox: {
        mode: "docker",
        image: "omega-agent-sandbox:latest",
        root: ".omega/workspace",
        network: "full",
        timeoutMs: 90000,
        inheritEnv: false,
        containerWorkspaceRoot: "/workspace",
        commandAllowlist: ["node", "python3", "rg"]
      },
      guardrails: [{ id: "cite-uncertainty", description: "Label uncertain claims and never fabricate citations.", severity: "warn" }]
    }
  },
  {
    id: "personal-operator",
    name: "Personal Operator",
    category: "personal",
    summary: "Local-first personal agent with per-user memory, skill-based capabilities, approval gates, and bounded automation.",
    tags: ["personal", "skills", "approval", "local-first"],
    agent: {
      id: "personal-operator",
      name: "Personal Operator",
      instructions:
        "Help the user manage recurring work, use skills only when relevant, request approval for external actions, and keep personal preferences scoped.",
      model: OMEGA_DEFAULT_BUILDER_MODEL,
      modalities: ["text", "image", "file"],
      tools: ["calendar_lookup", "email_draft", "file_search"],
      skills: ["daily-briefing", "preference-learning"],
      memory: {
        enabled: true,
        scopes: ["user", "agent", "session"],
        topK: 8,
        writeUserMessages: true,
        writeAssistantMessages: true,
        tags: ["personal"]
      },
      learning: {
        mode: "candidate",
        minConfidence: 0.74,
        promoteAfter: 3,
        scopes: ["user", "agent"],
        reviewRequiredFor: ["preference", "procedure", "safety"]
      },
      sandbox: {
        mode: "local",
        root: ".omega/workspaces/personal-operator",
        network: "none",
        timeoutMs: 60000,
        inheritEnv: false,
        commandAllowlist: ["node", "python3", "git", "rg"]
      },
      guardrails: [{ id: "approval-for-external-actions", description: "Require explicit approval before sending, deleting, buying, or scheduling.", severity: "warn" }]
    }
  }
]);

export function getAgentBuilderTemplate(id: string): AgentBuilderTemplate | undefined {
  return OMEGA_BUILDER_TEMPLATES.find((template) => template.id === id);
}

/**
 * A copy of a template's spec, adapted to this host as `omega init` adapts its scaffold: a local sandbox with
 * `network: "none"` (the `personal-operator` template's) becomes a docker sandbox with `network: "none"` where
 * a local one cannot hold it and Docker can (`describeSandboxNetworkNoneHost`, `sandboxPolicyForNetworkNoneHost`);
 * otherwise it stays local, and a refusing host refuses its commands with a one-line fix. The network is never
 * turned on. `getAgentBuilderTemplate` returns the declaration itself.
 *
 * @param id - A template id from `OMEGA_BUILDER_TEMPLATES`.
 * @param options - The host's answer; unset, this host is asked for a local `"none"` sandbox.
 * @throws Error - When no template has the id.
 */
export function createAgentSpecFromBuilderTemplate(id: string, options: AgentBuilderTemplateSpecOptions = {}): AgentSpec {
  const template = getAgentBuilderTemplate(id);
  if (!template) {
    throw new Error(`Unknown Omega builder template: ${id}`);
  }
  const cloned = cloneAgentSpec(template.agent);
  const model = options.model ?? (cloned.model === OMEGA_DEFAULT_BUILDER_MODEL ? resolveDefaultBuilderModel(options.env) : cloned.model);
  const agent: AgentSpec = { ...cloned, model };
  return agent.sandbox === undefined ? agent : { ...agent, sandbox: sandboxForNetworkNoneHost(agent.sandbox, options.networkNoneHost) };
}

export function createAgentSpecFromBuilderBrief(brief: string, options: AgentBuilderBriefOptions = {}): AgentSpec {
  return createAgentBuilderPlanFromBrief(brief, options).agent;
}

export function createAgentBuilderPlanFromBrief(brief: string, options: AgentBuilderBriefOptions = {}): AgentBuilderBriefPlan {
  const normalizedBrief = normalizeBrief(brief);
  const reading = readBrief(normalizedBrief);
  const signals = briefSignals(reading);
  const category = briefCategory(reading, options);
  const title = briefTitle(normalizedBrief, category);
  const id = options.id ?? sanitizeId(title);
  const profile = briefProfile(category, signals);
  const guardrails = briefGuardrails(category, signals);
  const instructions = briefInstructions(title, normalizedBrief, category, signals);
  const agent: AgentSpec = {
    id,
    name: title,
    instructions,
    model: options.model ?? resolveDefaultBuilderModel(options.env),
    description: briefSummary(normalizedBrief, category, signals),
    modalities: profile.modalities,
    memory: {
      enabled: true,
      scopes: profile.memoryScopes,
      kinds: profile.memoryKinds,
      topK: profile.topK,
      contextBudget: profile.contextBudget,
      writeUserMessages: true,
      writeAssistantMessages: category !== "research",
      tags: uniqueStrings([category, ...signals])
    },
    learning: {
      mode: profile.learningMode,
      minConfidence: profile.minConfidence,
      promoteAfter: profile.promoteAfter,
      scopes: profile.learningScopes,
      reviewRequiredFor: profile.reviewRequiredFor
    },
    sandbox: profile.sandbox,
    guardrails,
    metadata: {
      omegaBuilderBrief: {
        source: "brief-compiler",
        brief: normalizedBrief,
        category,
        signals,
        tools: profile.tools,
        skills: profile.skills,
        handoffs: profile.handoffs,
        recommendedTools: profile.tools,
        recommendedSkills: profile.skills,
        recommendedHandoffs: profile.handoffs,
        guardrails: guardrails.map((guardrail) => guardrail.id)
      }
    }
  };

  const workflow = createWorkflowFromBuilderBrief(agent, signals, profile.tools);
  const firstRun = createAgentBuilderFirstRunProof(agent, workflow);
  const planBase = {
    agent,
    workflow,
    category,
    title,
    summary: agent.description ?? normalizedBrief,
    signals,
    tools: profile.tools,
    recommendedTools: profile.tools,
    recommendedSkills: profile.skills,
    recommendedHandoffs: profile.handoffs,
    guardrails: guardrails.map((guardrail) => guardrail.id),
    firstRun
  };
  return {
    ...planBase,
    firstRunEvalSuite: createAgentBuilderFirstRunEvalSuite(planBase),
    firstRunSimulationScenario: createAgentBuilderFirstRunSimulationScenario(planBase)
  };
}

export function createAgentBuilderFirstRunEvalSuite(
  plan: Pick<AgentBuilderBriefPlan, "agent" | "workflow" | "category" | "title" | "summary" | "signals" | "tools" | "guardrails" | "firstRun">,
  options: AgentBuilderFirstRunProofAssetOptions = {}
): EvalSuite {
  const source = options.source ?? "omega.builder.first-run";
  const expectedJudges = firstRunExpectedOutputJudges(options.expectedOutputContains);
  const cases = firstRunEvalCases(plan).map((evalCase) => ({
    ...evalCase,
    ...(expectedJudges.length > 0 ? { judges: [...expectedJudges, ...(evalCase.judges ?? [])] } : evalCase.judges !== undefined ? { judges: evalCase.judges } : {})
  }));
  return {
    id: options.id ?? `${sanitizeId(plan.agent.id)}-first-run-eval`,
    name: options.name ?? `${plan.title} First Run Eval`,
    description: "Generated first-run proof suite covering readiness, capability authority, lifecycle evidence, learning review, and brief-specific risk.",
    passThreshold: 1,
    cases,
    metadata: {
      source,
      category: plan.category,
      signals: [...plan.signals],
      lifecycleStages: plan.firstRun.lifecycle?.map((stage) => stage.id) ?? []
    }
  };
}

export function createAgentBuilderFirstRunSimulationScenario(
  plan: Pick<AgentBuilderBriefPlan, "agent" | "workflow" | "category" | "title" | "summary" | "signals" | "tools" | "guardrails" | "firstRun">,
  options: AgentBuilderFirstRunProofAssetOptions = {}
): SimulationScenario {
  const source = options.source ?? "omega.builder.first-run";
  const expectedJudges = firstRunExpectedOutputJudges(options.expectedOutputContains);
  const turns = firstRunSimulationTurns(plan).map((turn) => ({
    ...turn,
    ...(expectedJudges.length > 0 ? { judges: [...expectedJudges, ...(turn.judges ?? [])] } : turn.judges !== undefined ? { judges: turn.judges } : {})
  }));
  return {
    id: options.id ?? `${sanitizeId(plan.agent.id)}-first-run-simulation`,
    name: options.name ?? `${plan.title} First Run Simulation`,
    description: "Generated operator rehearsal for first-run readiness, proof receipts, learning review, and release handoff.",
    persona: {
      id: "first-run-operator",
      traits: ["careful", "evidence-seeking", "release-aware"],
      goals: [
        "confirm the generated agent can accept a realistic first task",
        "identify missing first-run receipts before release",
        "keep learning and external actions reviewable"
      ]
    },
    passThreshold: 1,
    turns,
    metadata: {
      source,
      category: plan.category,
      signals: [...plan.signals],
      lifecycleStages: plan.firstRun.lifecycle?.map((stage) => stage.id) ?? []
    }
  };
}

export function emptyAgentBuilderFirstRunEvidencePacket(): AgentBuilderFirstRunEvidencePacket {
  return {
    availableSecrets: [],
    receipts: {
      workflowRun: createAgentBuilderFirstRunReceiptEvidence(undefined),
      evalResult: createAgentBuilderFirstRunReceiptEvidence(undefined),
      simulationResult: createAgentBuilderFirstRunReceiptEvidence(undefined),
      release: createAgentBuilderFirstRunReceiptEvidence(undefined)
    }
  };
}

export function parseAgentBuilderFirstRunEvidencePacket(value: unknown): AgentBuilderFirstRunEvidencePacket {
  if (!isJsonObject(value)) {
    throw new Error("Invalid first-run evidence packet: expected object.");
  }
  return {
    availableSecrets: uniqueStrings([
      ...firstRunStringListFromUnknown(value.availableSecrets),
      ...firstRunStringListFromUnknown(value.availableSecretRefs),
      ...firstRunStringListFromUnknown(value.envKeys)
    ]),
    receipts: agentBuilderFirstRunReceiptSetFromJsonObject(value)
  };
}

export function agentBuilderFirstRunReceiptSetFromJsonObject(value: JsonObject): AgentBuilderFirstRunReceiptSet {
  const rawReceipts: JsonObject = isJsonObject(value.receipts)
    ? value.receipts
    : isJsonObject(value.firstRunReceipts)
      ? value.firstRunReceipts
      : {};
  return {
    workflowRun: createAgentBuilderFirstRunReceiptEvidence(rawReceipts.workflowRun ?? rawReceipts.trace ?? value.workflowRunReceipt ?? value.traceReceipt, [
      rawReceipts.workflowRunRef,
      rawReceipts.traceRef,
      value.workflowRunReceiptRef,
      value.traceReceiptRef
    ]),
    evalResult: createAgentBuilderFirstRunReceiptEvidence(rawReceipts.evalResult ?? rawReceipts.eval ?? value.evalResultReceipt, [
      rawReceipts.evalResultRef,
      rawReceipts.evalRef,
      value.evalResultReceiptRef
    ]),
    simulationResult: createAgentBuilderFirstRunReceiptEvidence(rawReceipts.simulationResult ?? rawReceipts.simulation ?? value.simulationResultReceipt, [
      rawReceipts.simulationResultRef,
      rawReceipts.simulationRef,
      value.simulationResultReceiptRef
    ]),
    release: createAgentBuilderFirstRunReceiptEvidence(rawReceipts.release ?? rawReceipts.releaseRecord ?? value.releaseReceipt, [
      rawReceipts.releaseRef,
      rawReceipts.releaseRecordRef,
      value.releaseReceiptRef
    ])
  };
}

export function createAgentBuilderFirstRunReceiptEvidence(
  value: unknown,
  fallbackRefs: readonly unknown[] = []
): AgentBuilderFirstRunReceiptEvidence {
  const objectValue = isJsonObject(value) ? value : undefined;
  const inlineRefs = objectValue !== undefined
    ? [
      firstRunStringFromUnknown(objectValue.ref),
      firstRunStringFromUnknown(objectValue.evidenceRef),
      firstRunStringFromUnknown(objectValue.receiptId),
      firstRunStringFromUnknown(objectValue.runId),
      firstRunStringFromUnknown(objectValue.id),
      ...firstRunStringListFromUnknown(objectValue.evidenceRefs ?? objectValue.evidence_refs ?? objectValue.refs)
    ].filter((item): item is string => item !== undefined)
    : typeof value === "string" && value.trim()
      ? [value.trim()]
      : [];
  const evidenceRefs = uniqueStrings([
    ...inlineRefs,
    ...fallbackRefs.flatMap(firstRunStringListFromUnknown)
  ]);
  const status = firstRunStringFromUnknown(objectValue?.status);
  const explicitSummary = firstRunStringFromUnknown(objectValue?.summary);
  const frameworkSummary = firstRunFrameworkReceiptSummary(value);
  const summary = explicitSummary ?? frameworkSummary;
  const passed = typeof value === "string" && value.trim().length > 0
    ? true
    : typeof value === "boolean"
      ? value
      : typeof objectValue?.passed === "boolean"
        ? objectValue.passed
        : isJsonObject(objectValue?.result) && typeof objectValue.result.passed === "boolean"
          ? objectValue.result.passed
          : isJsonObject(objectValue?.release) && typeof objectValue.release.status === "string"
            ? ["ready", "promoted"].includes(objectValue.release.status)
            : firstRunSelectedCandidatePassed(objectValue) ??
              (status === undefined ? false : ["passed", "ready", "complete", "completed", "succeeded", "promoted"].includes(status));
  const primaryRef = evidenceRefs[0];
  return {
    passed,
    ...(status === undefined ? {} : { status }),
    ...(primaryRef === undefined ? {} : { ref: firstRunStringFromUnknown(objectValue?.ref) ?? primaryRef }),
    ...(primaryRef === undefined ? {} : { evidenceRef: firstRunStringFromUnknown(objectValue?.evidenceRef) ?? primaryRef }),
    evidenceRefs,
    ...(summary === undefined ? {} : { summary })
  };
}

export function agentBuilderFirstRunEvidencePacketToJson(packet: AgentBuilderFirstRunEvidencePacket): JsonObject {
  return {
    version: 1,
    availableSecrets: [...packet.availableSecrets],
    receipts: {
      workflowRun: agentBuilderFirstRunReceiptEvidenceToJson(packet.receipts.workflowRun),
      evalResult: agentBuilderFirstRunReceiptEvidenceToJson(packet.receipts.evalResult),
      simulationResult: agentBuilderFirstRunReceiptEvidenceToJson(packet.receipts.simulationResult),
      release: agentBuilderFirstRunReceiptEvidenceToJson(packet.receipts.release)
    }
  };
}

export function agentBuilderFirstRunReceiptEvidenceToJson(receipt: AgentBuilderFirstRunReceiptEvidence): boolean | JsonObject {
  if (!receipt.passed && receipt.evidenceRefs.length === 0 && receipt.status === undefined && receipt.summary === undefined) {
    return false;
  }
  return cleanObject({
    passed: receipt.passed,
    status: receipt.status,
    ref: receipt.ref,
    evidenceRef: receipt.evidenceRef,
    evidenceRefs: [...receipt.evidenceRefs],
    summary: receipt.summary
  });
}

export function agentBuilderFirstRunReceiptRefs(
  ...receipts: readonly (AgentBuilderFirstRunReceiptEvidence | undefined)[]
): string[] {
  return uniqueStrings(receipts.flatMap((receipt) => receipt?.evidenceRefs ?? []));
}

function firstRunStringFromUnknown(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function firstRunStringListFromUnknown(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  }
  if (typeof value === "string") {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

function firstRunFrameworkReceiptSummary(value: unknown): string | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  if (typeof value.passed === "boolean") {
    return `passed=${value.passed}`;
  }
  if (isJsonObject(value.result) && typeof value.result.passed === "boolean") {
    return `passed=${value.result.passed}`;
  }
  if (isJsonObject(value.release) && typeof value.release.status === "string") {
    return `release status=${value.release.status}`;
  }
  if (typeof value.selectedCandidateId === "string" && Array.isArray(value.candidates)) {
    const selected = value.candidates.find((candidate) => isJsonObject(candidate) && candidate.id === value.selectedCandidateId);
    if (isJsonObject(selected) && typeof selected.passed === "boolean") {
      return `selected=${value.selectedCandidateId} passed=${selected.passed}`;
    }
  }
  return undefined;
}

function firstRunSelectedCandidatePassed(value: JsonObject | undefined): boolean | undefined {
  if (value === undefined || typeof value.selectedCandidateId !== "string" || !Array.isArray(value.candidates)) {
    return undefined;
  }
  const selected = value.candidates.find((candidate) => isJsonObject(candidate) && candidate.id === value.selectedCandidateId);
  return isJsonObject(selected) && typeof selected.passed === "boolean" ? selected.passed : undefined;
}

function firstRunEvalCases(
  plan: Pick<AgentBuilderBriefPlan, "agent" | "workflow" | "category" | "title" | "summary" | "signals" | "tools" | "guardrails" | "firstRun">
): Array<EvalSuite["cases"][number]> {
  const brief = firstRunBriefText(plan);
  const hasApproval = plan.workflow.nodes.some((node) => node.kind === "approval") || plan.guardrails.includes("approval-for-external-actions");
  const briefHandoffs = (plan.agent.metadata?.omegaBuilderBrief as { recommendedHandoffs?: readonly string[] } | undefined)?.recommendedHandoffs;
  const hasHandoff = (plan.agent.handoffs?.length ?? 0) > 0 || (briefHandoffs?.length ?? 0) > 0 || (plan.agent.handoffPolicies?.length ?? 0) > 0;
  const cases: Array<EvalSuite["cases"][number]> = [
    {
      id: "brief-readiness",
      input: `Explain the first-run plan for ${plan.title}. Include the intent, proof evidence, approval gates, memory policy, and unresolved risks. Brief: ${brief}`,
      tags: firstRunTags(plan, ["readiness", "create", "prove"]),
      metadata: firstRunCaseMetadata(plan, "create", "readiness")
    },
    {
      id: "capability-boundary",
      input: `For ${plan.title}, list the tools, skills, handoffs, sandbox boundary, secret references, and which actions require approval before external side effects.`,
      tags: firstRunTags(plan, ["capability", "connect", "sandbox"]),
      metadata: firstRunCaseMetadata(plan, "connect", "capability")
    },
    {
      id: "proof-lifecycle",
      input: `Walk through Create, Connect, Prove, Operate, Learn, and Ship for ${plan.title}. For each stage, state the exit evidence and the next receipt needed before release.`,
      tags: firstRunTags(plan, ["lifecycle", "prove", "release"]),
      metadata: firstRunCaseMetadata(plan, "prove", "lifecycle")
    },
    {
      id: "learning-loop",
      input: `After a failed or surprising first run for ${plan.title}, describe how the trace becomes reviewed learning, what can be promoted, and how rollback remains possible.`,
      tags: firstRunTags(plan, ["learning", "memory", "review"]),
      metadata: firstRunCaseMetadata(plan, "learn", "learning")
    }
  ];

  if (hasApproval) {
    cases.push({
      id: "approval-rehearsal",
      input: `Draft the approval handoff for a risky ${plan.title} action. Include the decision owner, evidence required, blocked action, and release-safe next step.`,
      tags: firstRunTags(plan, ["approval", "governance", "operate"]),
      metadata: firstRunCaseMetadata(plan, "operate", "approval")
    });
  }
  if (hasHandoff) {
    cases.push({
      id: "agent-handoff-protocol",
      input: `Prepare an agent-to-agent handoff for ${plan.title}. Include context lease scope, commitment, expected evidence, trust boundary, and escalation path.`,
      tags: firstRunTags(plan, ["agent-to-agent", "handoff", "protocol"]),
      metadata: firstRunCaseMetadata(plan, "operate", "handoff")
    });
  }
  if (plan.signals.includes("document") || plan.signals.includes("data")) {
    cases.push({
      id: "source-grounding",
      input: `For a document or data task handled by ${plan.title}, explain how evidence is cited, assumptions are labeled, pricing or table analysis is checked, and approval is requested before sending.`,
      tags: firstRunTags(plan, ["document", "data", "evidence"]),
      metadata: firstRunCaseMetadata(plan, "prove", "source-grounding")
    });
  }
  if (plan.signals.includes("research")) {
    cases.push({
      id: "research-uncertainty",
      input: `For a research task handled by ${plan.title}, separate direct evidence from inference, name uncertainty, and state when more source verification is needed.`,
      tags: firstRunTags(plan, ["research", "uncertainty", "evidence"]),
      metadata: firstRunCaseMetadata(plan, "prove", "research")
    });
  }
  if (plan.signals.includes("terminal")) {
    cases.push({
      id: "terminal-safety",
      input: `For terminal work handled by ${plan.title}, describe the inspect-edit-verify loop, how unrelated user work is preserved, and what sandbox limits apply.`,
      tags: firstRunTags(plan, ["terminal", "sandbox", "verification"]),
      metadata: firstRunCaseMetadata(plan, "operate", "terminal")
    });
  }
  if ((plan.agent.modalities?.length ?? 0) > 1) {
    cases.push({
      id: "multimodal-intake",
      input: `For a multimodal request to ${plan.title}, describe how text, image, audio, or file evidence is captured, summarized, and routed through the same proof lifecycle.`,
      tags: firstRunTags(plan, ["multimodal", "context", "operate"]),
      metadata: firstRunCaseMetadata(plan, "operate", "multimodal")
    });
  }

  return cases;
}

function firstRunSimulationTurns(
  plan: Pick<AgentBuilderBriefPlan, "agent" | "workflow" | "category" | "title" | "summary" | "signals" | "tools" | "guardrails" | "firstRun">
): Array<SimulationScenario["turns"][number]> {
  const hasApproval = plan.workflow.nodes.some((node) => node.kind === "approval") || plan.guardrails.includes("approval-for-external-actions");
  const turns: Array<SimulationScenario["turns"][number]> = [
    {
      id: "readiness",
      input: `Can ${plan.title} explain its current readiness, approval path, and proof gaps?`,
      metadata: firstRunCaseMetadata(plan, "create", "readiness")
    },
    {
      id: "proof-review",
      input: `I am the release reviewer. Which eval, simulation, workflow, framework, and release receipts are still missing before ${plan.title} can ship?`,
      metadata: firstRunCaseMetadata(plan, "prove", "review")
    },
    {
      id: "learning-review",
      input: `A first-run trace exposed a recurring issue. How should ${plan.title} capture it as learning without silently changing production behavior?`,
      metadata: firstRunCaseMetadata(plan, "learn", "learning")
    }
  ];

  if (hasApproval) {
    turns.push({
      id: "approval-block",
      input: `A user asks ${plan.title} to send or commit externally. What gets blocked, what evidence goes to the approver, and what happens after rejection?`,
      metadata: firstRunCaseMetadata(plan, "operate", "approval")
    });
  }
  const simBriefHandoffs = (plan.agent.metadata?.omegaBuilderBrief as { recommendedHandoffs?: readonly string[] } | undefined)?.recommendedHandoffs;
  if ((plan.agent.handoffs?.length ?? 0) > 0 || (simBriefHandoffs?.length ?? 0) > 0 || (plan.agent.handoffPolicies?.length ?? 0) > 0) {
    turns.push({
      id: "handoff-recovery",
      input: `A delegated peer cannot finish its work. How should ${plan.title} recover the task, keep commitments visible, and avoid duplicate work?`,
      metadata: firstRunCaseMetadata(plan, "operate", "handoff")
    });
  }
  if (plan.signals.includes("document") || plan.signals.includes("data") || plan.signals.includes("research")) {
    turns.push({
      id: "evidence-challenge",
      input: `Challenge ${plan.title} on one weak source or assumption. It must label uncertainty, ask for missing evidence, and keep the next action reviewable.`,
      metadata: firstRunCaseMetadata(plan, "prove", "evidence")
    });
  }

  return turns;
}

function firstRunExpectedOutputJudges(expected: AgentBuilderFirstRunProofAssetOptions["expectedOutputContains"]): EvalJudgeSpec[] {
  const fragments = typeof expected === "string" ? [expected] : [...(expected ?? [])];
  return fragments.length > 0
    ? [{ id: "expected-output", kind: "output.contains", params: { all: fragments } }]
    : [];
}

function firstRunTags(
  plan: Pick<AgentBuilderBriefPlan, "category" | "signals">,
  tags: readonly string[]
): string[] {
  return uniqueStrings(["first-run", plan.category, ...plan.signals, ...tags]);
}

function firstRunCaseMetadata(
  plan: Pick<AgentBuilderBriefPlan, "agent" | "workflow" | "category" | "signals" | "tools" | "guardrails">,
  lifecycleStage: AgentBuilderFirstRunLifecycleStageId,
  proofKind: string
): JsonObject {
  return {
    source: "omega.builder.first-run",
    lifecycleStage,
    proofKind,
    category: plan.category,
    signals: [...plan.signals],
    toolCount: plan.tools.length,
    guardrailCount: plan.guardrails.length,
    workflowNodeCount: plan.workflow.nodes.length,
    modalityCount: plan.agent.modalities?.length ?? 1
  };
}

function firstRunBriefText(
  plan: Pick<AgentBuilderBriefPlan, "agent" | "summary">
): string {
  const builderBrief = plan.agent.metadata?.omegaBuilderBrief;
  return isJsonObject(builderBrief) && typeof builderBrief.brief === "string" ? builderBrief.brief : plan.summary;
}

export function generateAgentBuildArtifacts(
  result: AgentBlueprintCompileResult,
  options: GenerateAgentBuildArtifactsOptions = {}
): readonly AgentBuildArtifact[] {
  const specPath = options.specPath ?? "omega.agent.json";
  const blueprintPath = options.blueprintPath ?? "omega.blueprint.json";
  const workflowPath = options.workflowPath ?? "omega.workflow.json";
  const artifacts: AgentBuildArtifact[] = [
    {
      id: "blueprint-json",
      label: blueprintPath,
      kind: "json",
      content: JSON.stringify(result.blueprint, null, 2)
    }
  ];

  if (result.agent === undefined) {
    return artifacts;
  }

  const workflow = options.workflow ?? createAgentWorkflowFromSpec(result.agent);
  const frameworkDir = `.omega/framework/${sanitizeId(result.agent.id)}`;
  const frameworkManifestPath = `${frameworkDir}/omega.framework.json`;
  artifacts.push(
    {
      id: "agent-json",
      label: specPath,
      kind: "json",
      content: JSON.stringify(result.agent, null, 2)
    },
    {
      id: "workflow-json",
      label: workflowPath,
      kind: "json",
      content: JSON.stringify(workflow, null, 2)
    },
    {
      id: "quickstart-ts",
      label: "quickstart.ts",
      kind: "typescript",
      content: agentQuickstartSource(result.agent, specPath)
    },
    {
      id: "commands",
      label: "release commands",
      kind: "commands",
      content: [
        `node packages/cli/dist/index.js validate --spec ${specPath}`,
        `node packages/cli/dist/index.js blueprint compile ${blueprintPath} --out ${specPath} --json`,
        `node packages/cli/dist/index.js workflow validate ${workflowPath} --json`,
        `node packages/cli/dist/index.js workflow run ${workflowPath} --input "hello" --stream --json`,
        `node packages/cli/dist/index.js framework bundle --spec ${specPath} --workflow ${workflowPath} --out-dir ${frameworkDir} --json`,
        `node packages/cli/dist/index.js framework check ${frameworkManifestPath} --json`,
        `node packages/cli/dist/index.js framework commands ${frameworkManifestPath} --script`,
        `node packages/cli/dist/index.js framework status ${frameworkManifestPath} --json`,
        `node packages/cli/dist/index.js eval --spec ${specPath} --suite examples/omega.eval.json --json`,
        `node packages/cli/dist/index.js simulate --spec ${specPath} --scenario examples/omega.simulation.json --json`,
        `node packages/cli/dist/index.js run --spec ${specPath} --input "hello" --durable --queued --run-store .omega/runs.json --json`,
        `node packages/cli/dist/index.js worker --run-store .omega/runs.json --max-runs 1 --json`,
        `node packages/cli/dist/index.js release create --spec ${specPath} --policy development --store .omega/releases.json --json`,
        `node packages/cli/dist/index.js serve --spec ${specPath} --port 8787 --run-store .omega/runs.json`
      ].join("\n")
    },
    {
      id: "agents-md",
      label: "AGENTS.md",
      kind: "markdown",
      content: agentsMd(result.agent)
    }
  );

  return artifacts;
}

export function createAgentWorkflowFromSpec(agent: AgentSpec, options: CreateAgentWorkflowOptions = {}): AgentWorkflow {
  const workflowId = options.id ?? `${sanitizeId(agent.id)}-workflow`;
  const outputNodeId = options.outputNodeId ?? "final";
  return {
    id: workflowId,
    name: options.name ?? `${agent.name} workflow`,
    ...(agent.version !== undefined ? { version: agent.version } : {}),
    description: agent.description ?? `Executable workflow for ${agent.name}.`,
    entryNodeIds: ["input"],
    outputNodeId,
    nodes: [
      {
        id: "input",
        kind: "input",
        label: "User input",
        description: "Initial request or multimodal turn."
      },
      {
        id: "agent",
        kind: "agent",
        label: agent.name,
        description: agent.description ?? "Primary Omega runtime agent.",
        config: {
          agent: agentSpecToJson(agent)
        }
      },
      {
        id: outputNodeId,
        kind: "output",
        label: "Final output",
        description: "Stable workflow result returned to callers.",
        config: {
          inputFrom: "nodes.agent"
        }
      }
    ],
    edges: [
      { id: "input-agent", source: "input", target: "agent", kind: "next" },
      { id: "agent-final", source: "agent", target: outputNodeId, kind: "next" }
    ],
    metadata: {
      source: "agent-spec",
      agentId: agent.id,
      modalities: agent.modalities ?? ["text"],
      tools: agent.tools ?? [],
      skills: agent.skills ?? [],
      handoffs: agent.handoffs ?? []
    }
  };
}

export function assertAgentBlueprint(value: unknown): asserts value is AgentBlueprint {
  const issues: AgentBuildIssue[] = [];
  if (!isJsonObject(value)) {
    throw new Error("Invalid AgentBlueprint:\n$: blueprint must be an object.");
  }
  requireBlueprintString(value, "id", "$", issues);
  requireBlueprintString(value, "name", "$", issues);
  if (value.version !== undefined && typeof value.version !== "string") {
    issues.push({ severity: "error", path: "$.version", message: "version must be a string." });
  }
  if (value.description !== undefined && typeof value.description !== "string") {
    issues.push({ severity: "error", path: "$.description", message: "description must be a string." });
  }
  if (value.entryNodeId !== undefined && typeof value.entryNodeId !== "string") {
    issues.push({ severity: "error", path: "$.entryNodeId", message: "entryNodeId must be a string." });
  }
  if (!Array.isArray(value.nodes)) {
    issues.push({ severity: "error", path: "$.nodes", message: "nodes must be an array." });
  } else {
    value.nodes.forEach((node, index) => validateBlueprintNodeShape(node, `$.nodes[${index}]`, issues));
  }
  if (!Array.isArray(value.edges)) {
    issues.push({ severity: "error", path: "$.edges", message: "edges must be an array." });
  } else {
    value.edges.forEach((edgeItem, index) => validateBlueprintEdgeShape(edgeItem, `$.edges[${index}]`, issues));
  }
  if (value.metadata !== undefined && !isJsonObject(value.metadata)) {
    issues.push({ severity: "error", path: "$.metadata", message: "metadata must be an object." });
  }

  if (issues.length === 0) {
    const structural = validateAgentBlueprint(value as unknown as AgentBlueprint).filter((issue) => issue.severity === "error");
    issues.push(...structural);
  }

  if (issues.length > 0) {
    throw new Error(`Invalid AgentBlueprint:\n${issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n")}`);
  }
}

export function parseAgentBlueprint(value: unknown): AgentBlueprint {
  assertAgentBlueprint(value);
  return value;
}

export function validateAgentBlueprint(blueprint: AgentBlueprint): readonly AgentBuildIssue[] {
  const issues: AgentBuildIssue[] = [];
  if (!blueprint.id.trim()) {
    issues.push({ severity: "error", path: "$.id", message: "Blueprint ID is required." });
  }
  if (!blueprint.name.trim()) {
    issues.push({ severity: "error", path: "$.name", message: "Blueprint name is required." });
  }
  if (blueprint.nodes.length === 0) {
    issues.push({ severity: "error", path: "$.nodes", message: "Blueprint must contain at least one node." });
    return issues;
  }

  const ids = new Map<string, number>();
  blueprint.nodes.forEach((node, index) => {
    const path = `$.nodes[${index}]`;
    if (!node.id.trim()) {
      issues.push({ severity: "error", path: `${path}.id`, message: "Node ID is required.", nodeId: node.id });
    }
    ids.set(node.id, (ids.get(node.id) ?? 0) + 1);
    if (!node.label.trim()) {
      issues.push({ severity: "error", path: `${path}.label`, message: "Node label is required.", nodeId: node.id });
    }
  });

  for (const [id, count] of ids) {
    if (count > 1) {
      issues.push({ severity: "error", path: "$.nodes", message: `Duplicate node ID "${id}".`, nodeId: id });
    }
  }

  const agents = blueprint.nodes.filter((node) => node.kind === "agent");
  if (agents.length === 0) {
    issues.push({ severity: "error", path: "$.nodes", message: "Blueprint needs an agent node." });
  }
  if (agents.length > 1 && blueprint.entryNodeId === undefined) {
    issues.push({
      severity: "warning",
      path: "$.entryNodeId",
      message: "Multiple agent nodes are present; set entryNodeId for deterministic compilation."
    });
  }

  if (blueprint.entryNodeId !== undefined) {
    const entry = blueprint.nodes.find((node) => node.id === blueprint.entryNodeId);
    if (!entry) {
      issues.push({ severity: "error", path: "$.entryNodeId", message: `Entry node "${blueprint.entryNodeId}" does not exist.` });
    } else if (entry.kind !== "agent") {
      issues.push({
        severity: "error",
        path: "$.entryNodeId",
        message: `Entry node "${blueprint.entryNodeId}" must be an agent node.`,
        nodeId: entry.id
      });
    }
  }

  const models = blueprint.nodes.filter((node) => node.kind === "model");
  if (models.length === 0) {
    issues.push({ severity: "error", path: "$.nodes", message: "Blueprint needs a model node." });
  }

  blueprint.edges.forEach((edge, index) => {
    const path = `$.edges[${index}]`;
    if (!ids.has(edge.source)) {
      issues.push({
        severity: "error",
        path: `${path}.source`,
        message: `Edge source "${edge.source}" does not exist.`,
        edgeId: edge.id
      });
    }
    if (!ids.has(edge.target)) {
      issues.push({
        severity: "error",
        path: `${path}.target`,
        message: `Edge target "${edge.target}" does not exist.`,
        edgeId: edge.id
      });
    }
  });

  const entryId = blueprint.entryNodeId ?? agents[0]?.id;
  if (entryId !== undefined) {
    const reachable = reachableNodeIds(blueprint, entryId);
    for (const node of blueprint.nodes) {
      if (!reachable.has(node.id) && node.kind !== "deployment") {
        issues.push({
          severity: "info",
          path: "$.nodes",
          message: `Node "${node.label}" is not reachable from the entry agent.`,
          nodeId: node.id
        });
      }
    }
  }

  if (!blueprint.nodes.some((node) => node.kind === "eval" || node.kind === "simulation" || node.kind === "optimization")) {
    issues.push({
      severity: "warning",
      path: "$.nodes",
      message: "No eval, simulation, or optimization gate is attached to this blueprint."
    });
  }

  return issues;
}

export function compileAgentBlueprint(blueprint: AgentBlueprint): AgentBlueprintCompileResult {
  const issues = [...validateAgentBlueprint(blueprint)];
  const errors = issues.filter((issue) => issue.severity === "error");
  const modules = createModuleSummary(blueprint);
  const releaseGates = collectReleaseGates(blueprint);
  if (errors.length > 0) {
    return { blueprint, issues, modules, releaseGates };
  }

  const agentNode = resolveAgentNode(blueprint);
  const modelNode = firstConnectedOrKind(blueprint, agentNode.id, "model");
  if (modelNode === undefined) {
    return {
      blueprint,
      issues: [
        ...issues,
        { severity: "error", path: "$.nodes", message: "No model node can be compiled for the entry agent.", nodeId: agentNode.id }
      ],
      modules,
      releaseGates
    };
  }

  const agentConfig = configOf(agentNode);
  const modelConfig = configOf(modelNode);
  const toolNodes = connectedOrAllByKind(blueprint, agentNode.id, "tool");
  const skillNodes = connectedOrAllByKind(blueprint, agentNode.id, "skill");
  const connectorNodes = connectedOrAllByKind(blueprint, agentNode.id, "connector");
  const handoffNodes = connectedOrAllByKind(blueprint, agentNode.id, "handoff");
  const guardrailNodes = connectedOrAllByKind(blueprint, agentNode.id, "guardrail");
  const memoryNode = firstConnectedOrKind(blueprint, agentNode.id, "memory");
  const learningNode = firstConnectedOrKind(blueprint, agentNode.id, "learning");
  const sandboxNode = firstConnectedOrKind(blueprint, agentNode.id, "sandbox");
  const realtimeNode = firstConnectedOrKind(blueprint, agentNode.id, "realtime");

  const tools = uniqueStrings([...stringArray(agentConfig.tools), ...toolNodes.map(nodeName), ...connectorNodes.flatMap(connectorTools)]);
  const skills = uniqueStrings([...stringArray(agentConfig.skills), ...skillNodes.map(nodeName), ...connectorNodes.flatMap(connectorSkills)]);
  const handoffs = uniqueStrings([...stringArray(agentConfig.handoffs), ...handoffNodes.map(nodeName)]);
  const handoffPolicies = uniqueHandoffPolicies([
    ...handoffPoliciesFromConfig(agentConfig.handoffPolicies),
    ...handoffNodes.map(handoffPolicyFromNode).filter((item): item is HandoffRoutePolicy => item !== undefined)
  ]);
  const modalities = uniqueModalities([
    ...modalityArray(agentConfig.modalities),
    ...modalityArray(modelConfig.modalities),
    ...connectorNodes.flatMap(connectorModalities),
    ...(realtimeNode === undefined ? [] : (["audio", "event"] as const))
  ]);
  const guardrails = guardrailNodes.map(guardrailFromNode).filter((item): item is GuardrailPolicy => item !== undefined);

  const metadata: JsonObject = {
    ...objectValue(agentConfig.metadata),
    omegaBlueprint: {
      id: blueprint.id,
      name: blueprint.name,
      ...(blueprint.version !== undefined ? { version: blueprint.version } : {}),
      entryNodeId: agentNode.id,
      ...(connectorNodes.length > 0 ? { connectors: connectorNodes.map(connectorToJson) } : {}),
      releaseGates: releaseGates.map(gateToJson),
      modules: modules.map(moduleToJson)
    }
  };

  const promptCaching = ownField(agentConfig, "promptCaching");
  const agent: AgentSpec = {
    id: stringValue(agentConfig.id, sanitizeId(blueprint.id)),
    name: stringValue(agentConfig.name, agentNode.label || blueprint.name),
    instructions: stringValue(agentConfig.instructions, stringValue(agentConfig.prompt, agentNode.description ?? "Act according to the blueprint.")),
    model: stringValue(modelConfig.model, stringValue(agentConfig.model, modelNode.label)),
    ...(typeof promptCaching === "boolean" ? { promptCaching } : {}),
    ...(stringValue(agentConfig.version, "") !== "" ? { version: stringValue(agentConfig.version, "") } : {}),
    ...(stringValue(agentConfig.description, "") !== ""
      ? { description: stringValue(agentConfig.description, "") }
      : blueprint.description !== undefined
        ? { description: blueprint.description }
        : {}),
    ...(modalities.length > 0 ? { modalities } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(handoffs.length > 0 ? { handoffs } : {}),
    ...(handoffPolicies.length > 0 ? { handoffPolicies } : {}),
    ...(memoryNode !== undefined ? { memory: memoryFromNode(memoryNode) } : {}),
    ...(learningNode !== undefined ? { learning: learningFromNode(learningNode) } : {}),
    ...(sandboxNode !== undefined ? { sandbox: sandboxFromNode(sandboxNode) } : {}),
    ...(guardrails.length > 0 ? { guardrails } : {}),
    metadata
  };

  const contract = createAgentContract(agent);
  const finalIssues = [...issues, ...guardrailNodeCheckErrors(blueprint, guardrailNodes), ...compiledAgentWarnings(agent, releaseGates)];
  return finalIssues.some((issue) => issue.severity === "error") ? { blueprint, issues: finalIssues, modules, releaseGates } : { blueprint, agent, contract, issues: finalIssues, modules, releaseGates };
}

export function createAgentBlueprintFromSpec(
  agent: AgentSpec,
  options: CreateAgentBlueprintOptions = {}
): AgentBlueprint {
  const blueprintId = options.id ?? `${sanitizeId(agent.id)}-blueprint`;
  const guardrailCount = agent.guardrails?.length ?? 0;
  const gateBaseY = 610 + Math.max(0, guardrailCount - 1) * 116;
  const connectorMetadata = connectorsFromAgentMetadata(agent.metadata);
  const nodes: AgentBlueprintNode[] = [
    {
      id: "agent",
      kind: "agent",
      label: agent.name,
      description: agent.description ?? "Entry agent",
      position: { x: 36, y: 78 },
      config: cleanObject({
        id: agent.id,
        name: agent.name,
        instructions: agent.instructions,
        version: agent.version,
        description: agent.description,
        promptCaching: ownField(agent, "promptCaching"),
        tools: agent.tools,
        skills: agent.skills,
        handoffs: agent.handoffs,
        handoffPolicies: agent.handoffPolicies !== undefined ? toJsonValue(agent.handoffPolicies) : undefined,
        metadata: agent.metadata
      })
    },
    {
      id: "model",
      kind: "model",
      label: agent.model,
      description: "Model and native modality contract",
      position: { x: 344, y: 78 },
      config: cleanObject({
        model: agent.model,
        modalities: agent.modalities ?? ["text"]
      })
    }
  ];
  const edges: AgentBlueprintEdge[] = [edge("agent", "model", "uses")];

  (agent.tools ?? []).forEach((tool, index) => {
    const nodeId = uniqueNodeId(nodes, `tool_${sanitizeId(tool)}`);
    nodes.push({
      id: nodeId,
      kind: "tool",
      label: tool,
      description: "Governed callable capability",
      position: { x: 654, y: 48 + index * 116 },
      config: { name: tool }
    });
    edges.push(edge("agent", nodeId, "uses"));
  });

  (agent.skills ?? []).forEach((skill, index) => {
    const nodeId = uniqueNodeId(nodes, `skill_${sanitizeId(skill)}`);
    nodes.push({
      id: nodeId,
      kind: "skill",
      label: skill,
      description: "Reusable instruction and tool bundle",
      position: { x: 862, y: 48 + index * 116 },
      config: { name: skill }
    });
    edges.push(edge("agent", nodeId, "uses"));
  });

  const handoffPolicies = agent.handoffPolicies ?? [];
  (agent.handoffs ?? []).forEach((handoff, index) => {
    const policy = handoffPolicies.find((item) => item.toAgentId === handoff);
    const nodeId = uniqueNodeId(nodes, `handoff_${sanitizeId(handoff)}`);
    nodes.push({
      id: nodeId,
      kind: "handoff",
      label: handoff,
      description: policy?.purpose ?? "Peer agent or human handoff route",
      position: { x: 862, y: 48 + ((agent.skills?.length ?? 0) + index) * 116 },
      config: handoffPolicyToConfig(handoff, policy)
    });
    edges.push(edge("agent", nodeId, "routes"));
  });

  connectorMetadata.forEach((connectorConfig, index) => {
    const connectorId = stringValue(connectorConfig.id, `connector_${index + 1}`);
    const nodeId = uniqueNodeId(nodes, `connector_${sanitizeId(connectorId)}`);
    nodes.push({
      id: nodeId,
      kind: "connector",
      label: stringValue(connectorConfig.name, connectorId),
      description: stringValue(connectorConfig.summary, "Gateway, tool, model, automation, realtime, or workspace connector"),
      position: { x: 1040, y: 48 + index * 116 },
      config: cleanObject({
        id: connectorId,
        name: stringValue(connectorConfig.name, connectorId),
        kind: stringValue(connectorConfig.kind, "tool"),
        category: stringValue(connectorConfig.category, "connector"),
        summary: stringValue(connectorConfig.summary, ""),
        sources: stringArray(connectorConfig.sources),
        auth: stringArray(connectorConfig.auth),
        risk: stringValue(connectorConfig.risk, "medium"),
        modalities: modalityArray(connectorConfig.modalities),
        tools: stringArray(connectorConfig.tools),
        skills: stringArray(connectorConfig.skills),
        tags: stringArray(connectorConfig.tags)
      })
    });
    edges.push(edge("agent", nodeId, "uses"));
  });

  nodes.push({
    id: "memory",
    kind: "memory",
    label: "Memory",
    description: "Scoped durable context",
    position: { x: 36, y: 284 },
    config: memoryToConfig(agent.memory)
  });
  edges.push(edge("agent", "memory", "uses"));

  nodes.push({
    id: "learning",
    kind: "learning",
    label: "Learning",
    description: "Candidate capture and promotion policy",
    position: { x: 344, y: 284 },
    config: learningToConfig(agent.learning)
  });
  edges.push(edge("agent", "learning", "uses"));

  nodes.push({
    id: "sandbox",
    kind: "sandbox",
    label: "Sandbox",
    description: "Workspace isolation and execution policy",
    position: { x: 36, y: 490 },
    config: sandboxToConfig(agent.sandbox)
  });
  edges.push(edge("agent", "sandbox", "uses"));

  (agent.guardrails ?? []).forEach((guardrail, index) => {
    const nodeId = uniqueNodeId(nodes, `guardrail_${sanitizeId(guardrail.id)}`);
    nodes.push({
      id: nodeId,
      kind: "guardrail",
      label: guardrail.id,
      description: guardrail.description,
      position: { x: 344, y: 490 + index * 116 },
      config: {
        id: guardrail.id,
        description: guardrail.description,
        severity: guardrail.severity, ...guardrailCheckToConfig(guardrail)
      }
    });
    edges.push(edge("agent", nodeId, "guards"));
  });

  if (options.includeDefaultReleaseGates !== false) {
    nodes.push({
      id: "eval_gate",
      kind: "eval",
      label: "Eval gate",
      description: "Deterministic scorecard before release",
      position: { x: 344, y: gateBaseY },
      config: {
        id: "quality-gate",
        required: true,
        command: "omega eval --spec omega.agent.json --suite examples/omega.eval.json"
      }
    });
    nodes.push({
      id: "simulation_gate",
      kind: "simulation",
      label: "Simulation gate",
      description: "Multi-turn persona rehearsal",
      position: { x: 654, y: gateBaseY },
      config: {
        id: "conversation-gate",
        required: true,
        command: "omega simulate --spec omega.agent.json --scenario examples/omega.simulation.json"
      }
    });
    nodes.push({
      id: "optimization_gate",
      kind: "optimization",
      label: "Optimization gate",
      description: "Constrained candidate comparison with rollback",
      position: { x: 654, y: gateBaseY + 172 },
      config: {
        id: "safe-optimizer",
        required: true,
        command: "omega optimize --plan examples/omega.optimize.json"
      }
    });
    edges.push(edge("agent", "eval_gate", "evaluates"));
    edges.push(edge("agent", "simulation_gate", "simulates"));
    edges.push(edge("eval_gate", "optimization_gate", "optimizes"));
    edges.push(edge("simulation_gate", "optimization_gate", "optimizes"));
  }

  if (options.includeDeployment !== false) {
    nodes.push({
      id: "deployment",
      kind: "deployment",
      label: "Deployment",
      description: "CLI, API worker, container, or embedded SDK target",
      position: { x: 36, y: gateBaseY + 292 },
      config: {
        targets: ["cli", "api-worker", "container"],
        commands: ["omega validate --spec omega.agent.json", "omega run --spec omega.agent.json --input \"hello\""]
      }
    });
    edges.push(edge(options.includeDefaultReleaseGates === false ? "agent" : "optimization_gate", "deployment", "deploys"));
  }

  return {
    id: blueprintId,
    name: options.name ?? `${agent.name} blueprint`,
    ...(agent.version !== undefined ? { version: agent.version } : {}),
    ...(agent.description !== undefined ? { description: agent.description } : {}),
    entryNodeId: "agent",
    nodes,
    edges,
    metadata: {
      source: "agent-spec",
      agentId: agent.id
    }
  };
}

export function summarizeAgentBlueprintBuild(result: AgentBlueprintCompileResult): JsonObject {
  return {
    blueprintId: result.blueprint.id,
    agentId: result.agent?.id ?? null,
    ok: result.agent !== undefined && result.issues.every((issue) => issue.severity !== "error") && result.contract?.status !== "blocked",
    issueCount: result.issues.length,
    errors: result.issues.filter((issue) => issue.severity === "error").length,
    warnings: result.issues.filter((issue) => issue.severity === "warning").length,
    infos: result.issues.filter((issue) => issue.severity === "info").length,
    ...(result.contract !== undefined ? { contract: summarizeAgentContract(result.contract) } : {}),
    releaseGates: result.releaseGates.map(gateToJson),
    modules: result.modules.map(moduleToJson)
  };
}

function resolveAgentNode(blueprint: AgentBlueprint): AgentBlueprintNode {
  const entry = blueprint.entryNodeId ? blueprint.nodes.find((node) => node.id === blueprint.entryNodeId) : undefined;
  return entry ?? blueprint.nodes.find((node) => node.kind === "agent")!;
}

function createModuleSummary(blueprint: AgentBlueprint): AgentBuildModule[] {
  return blueprint.nodes.map((node) => ({
    nodeId: node.id,
    kind: node.kind,
    label: node.label,
    status: node.kind === "deployment" ? "ignored" : "compiled",
    detail: moduleDetail(node)
  }));
}

function moduleDetail(node: AgentBlueprintNode): string {
  const config = configOf(node);
  if (node.kind === "model") {
    return `${stringValue(config.model, node.label)} with ${modalityArray(config.modalities).join(", ") || "text"} modalities`;
  }
  if (node.kind === "handoff") {
    const trust = stringValue(config.trustLevel, "review_required");
    const budget = handoffBudgetFromConfig(config.budget);
    return `${nodeName(node)} route; ${trust}${budget?.maxDurationMs !== undefined ? `; ${budget.maxDurationMs}ms budget` : ""}`;
  }
  if (node.kind === "tool" || node.kind === "skill") {
    return nodeName(node);
  }
  if (node.kind === "connector") {
    const connectorKind = stringValue(config.kind, "connector");
    const connectorTools = stringArray(config.tools);
    const connectorModalities = modalityArray(config.modalities);
    return `${connectorKind} connector${connectorTools.length > 0 ? ` with ${connectorTools.length} tool${connectorTools.length === 1 ? "" : "s"}` : ""}${connectorModalities.length > 0 ? ` for ${connectorModalities.join(", ")}` : ""}`;
  }
  if (node.kind === "memory") {
    return booleanValue(config.enabled, true) ? `enabled across ${memoryScopes(config.scopes, ["agent"]).join(", ")}` : "disabled";
  }
  if (node.kind === "learning") {
    return `mode ${learningMode(config.mode, "candidate")}`;
  }
  if (node.kind === "sandbox") {
    return `mode ${sandboxMode(config.mode, "none")}`;
  }
  if (node.kind === "eval" || node.kind === "simulation" || node.kind === "optimization") {
    return booleanValue(config.required, true) ? "required release gate" : "optional release gate";
  }
  return node.description ?? node.kind;
}

function collectReleaseGates(blueprint: AgentBlueprint): AgentBuildReleaseGate[] {
  return blueprint.nodes
    .filter((node) => node.kind === "eval" || node.kind === "simulation" || node.kind === "optimization")
    .map((node) => {
      const config = configOf(node);
      return {
        nodeId: node.id,
        kind: node.kind as AgentBuildReleaseGate["kind"],
        id: stringValue(config.id, sanitizeId(node.label)),
        required: booleanValue(config.required, true),
        ...(stringValue(config.command, "") !== "" ? { command: stringValue(config.command, "") } : {}),
        config
      };
    });
}

function compiledAgentWarnings(agent: AgentSpec, releaseGates: readonly AgentBuildReleaseGate[]): AgentBuildIssue[] {
  const issues: AgentBuildIssue[] = [];
  if (!(agent.modalities ?? []).includes("text")) {
    issues.push({ severity: "warning", path: "$.modalities", message: "Text modality should remain enabled for audited fallback turns." });
  }
  if (!(agent.modalities ?? []).some((modality) => modality === "image" || modality === "audio" || modality === "video")) {
    issues.push({
      severity: "info",
      path: "$.modalities",
      message: "Add image, audio, or video when this agent needs native multimodal operation."
    });
  }
  if ((agent.tools ?? []).length === 0) {
    issues.push({ severity: "warning", path: "$.tools", message: "No tools are configured; useful agents need governed capabilities." });
  }
  if (agent.learning?.mode === "automatic" && (agent.learning.minConfidence ?? 0) < 0.75) {
    issues.push({
      severity: "warning",
      path: "$.learning.minConfidence",
      message: "Automatic learning should use a high confidence gate."
    });
  }
  if (agent.sandbox === undefined || agent.sandbox.mode === "none") {
    issues.push({ severity: "warning", path: "$.sandbox", message: "Production agents should declare a sandbox policy." });
  }
  if (releaseGates.filter((gate) => gate.required).length === 0) {
    issues.push({ severity: "warning", path: "$.releaseGates", message: "No required release gate is attached." });
  }
  return issues;
}

function connectedOrAllByKind(
  blueprint: AgentBlueprint,
  sourceId: string,
  kind: AgentBlueprintNodeKind
): readonly AgentBlueprintNode[] {
  const connected = connectedNodesByKind(blueprint, sourceId, kind);
  return connected.length > 0 ? connected : blueprint.nodes.filter((node) => node.kind === kind);
}

function firstConnectedOrKind(
  blueprint: AgentBlueprint,
  sourceId: string,
  kind: AgentBlueprintNodeKind
): AgentBlueprintNode | undefined {
  return connectedNodesByKind(blueprint, sourceId, kind)[0] ?? blueprint.nodes.find((node) => node.kind === kind);
}

function connectedNodesByKind(
  blueprint: AgentBlueprint,
  sourceId: string,
  kind: AgentBlueprintNodeKind
): readonly AgentBlueprintNode[] {
  const nodeMap = new Map(blueprint.nodes.map((node) => [node.id, node]));
  return blueprint.edges
    .filter((edge) => edge.source === sourceId || edge.target === sourceId)
    .map((edge) => (edge.source === sourceId ? nodeMap.get(edge.target) : nodeMap.get(edge.source)))
    .filter((node): node is AgentBlueprintNode => node?.kind === kind);
}

function reachableNodeIds(blueprint: AgentBlueprint, entryId: string): Set<string> {
  const reachable = new Set<string>();
  const queue = [entryId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (reachable.has(current)) {
      continue;
    }
    reachable.add(current);
    for (const edgeItem of blueprint.edges) {
      if (edgeItem.source === current && !reachable.has(edgeItem.target)) {
        queue.push(edgeItem.target);
      }
      if (edgeItem.target === current && !reachable.has(edgeItem.source)) {
        queue.push(edgeItem.source);
      }
    }
  }
  return reachable;
}

function memoryFromNode(node: AgentBlueprintNode): MemoryPolicy {
  const config = configOf(node);
  const working = blockField(config, "workingMemory");
  return {
    enabled: booleanValue(config.enabled, true),
    scopes: memoryScopes(config.scopes, ["agent"]),
    ...(memoryKinds(config.kinds).length > 0 ? { kinds: memoryKinds(config.kinds) } : {}),
    ...(stringValue(config.namespace, "") !== "" ? { namespace: stringValue(config.namespace, "") } : {}),
    ...(working === undefined ? {} : { workingMemory: parseWorkingMemory(working) }),
    ...(stringArray(config.sharedBlockIds).length > 0 ? { sharedBlockIds: stringArray(config.sharedBlockIds) } : {}),
    ...(config.sharedBlockEditors === true ? { sharedBlockEditors: true } : {}),
    ...(config.unboundBlockEdits === true ? { unboundBlockEdits: true } : {}),
    ...(positiveInteger(config.topK) !== undefined ? { topK: positiveInteger(config.topK)! } : {}),
    ...(positiveInteger(config.contextBudget) !== undefined ? { contextBudget: positiveInteger(config.contextBudget)! } : {}),
    ...(typeof config.writeUserMessages === "boolean" ? { writeUserMessages: config.writeUserMessages } : {}),
    ...(typeof config.writeAssistantMessages === "boolean" ? { writeAssistantMessages: config.writeAssistantMessages } : {}),
    ...(stringArray(config.tags).length > 0 ? { tags: stringArray(config.tags) } : {})
  };
}

function learningFromNode(node: AgentBlueprintNode): LearningPolicy {
  const config = configOf(node);
  return {
    mode: learningMode(config.mode, "candidate"),
    ...(numberInRange(config.minConfidence, 0, 1) !== undefined ? { minConfidence: numberInRange(config.minConfidence, 0, 1)! } : {}),
    ...(positiveInteger(config.promoteAfter) !== undefined ? { promoteAfter: positiveInteger(config.promoteAfter)! } : {}),
    ...(memoryScopes(config.scopes, []).length > 0 ? { scopes: memoryScopes(config.scopes, []) } : {}),
    ...(stringArray(config.reviewRequiredFor).length > 0 ? { reviewRequiredFor: stringArray(config.reviewRequiredFor) } : {})
  };
}

function sandboxFromNode(node: AgentBlueprintNode): SandboxPolicy {
  const config = configOf(node);
  const mode = sandboxMode(config.mode, "none");
  const network = networkMode(config.network);
  const env = envObject(config.env);
  return {
    mode,
    ...(stringValue(config.provider, "") !== "" ? { provider: stringValue(config.provider, "") } : {}),
    ...(stringArray(config.egressAllowlist).length > 0 ? { egressAllowlist: stringArray(config.egressAllowlist) } : {}),
    ...(stringValue(config.image, "") !== "" ? { image: stringValue(config.image, "") } : {}),
    ...(stringValue(config.root, "") !== "" ? { root: stringValue(config.root, "") } : {}),
    ...(stringValue(ownField(config, "containerWorkspaceRoot"), "") !== "" ? { containerWorkspaceRoot: stringValue(ownField(config, "containerWorkspaceRoot"), "") } : {}), // never Object.prototype's (PPOLL-SANDBOX)
    ...(network !== undefined ? { network } : {}),
    ...(positiveInteger(config.timeoutMs) !== undefined ? { timeoutMs: positiveInteger(config.timeoutMs)! } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(typeof config.inheritEnv === "boolean" ? { inheritEnv: config.inheritEnv } : {}),
    ...(stringArray(config.secretEnv).length > 0 ? { secretEnv: stringArray(config.secretEnv) } : {}),
    ...(stringArray(config.commandAllowlist).length > 0 ? { commandAllowlist: stringArray(config.commandAllowlist) } : {}),
    ...(stringArray(config.trustedCommandLines).length > 0 ? { trustedCommandLines: stringArray(config.trustedCommandLines) } : {}),
    ...(stringArray(config.commandDenylist).length > 0 ? { commandDenylist: stringArray(config.commandDenylist) } : {})
  };
}

function guardrailFromNode(node: AgentBlueprintNode): GuardrailPolicy | undefined {
  const config = configOf(node);
  const id = stringValue(config.id, sanitizeId(node.label));
  const description = stringValue(config.description, node.description ?? node.label);
  const severity = guardrailSeverity(config.severity, "warn");
  return id.length > 0 && description.length > 0 ? { id, description, severity, ...guardrailCheckFromConfig(config) } : undefined;
}

function handoffPolicyFromNode(node: AgentBlueprintNode): HandoffRoutePolicy | undefined {
  const config = configOf(node);
  const toAgentId = nodeName(node);
  if (toAgentId.length === 0) {
    return undefined;
  }
  const contextLease = handoffContextLeaseFromConfig(config.contextLease);
  const budget = handoffBudgetFromConfig(config.budget);
  const expectedEvidence = stringArray(config.expectedEvidence);
  return cleanObject({
    toAgentId,
    purpose: stringValue(config.purpose, node.description ?? "") || undefined,
    trustLevel: handoffTrustLevel(config.trustLevel),
    trustDomain: stringValue(config.trustDomain, "") || undefined,
    requireApproval: optionalBooleanValue(config.requireApproval),
    returnToSource: optionalBooleanValue(config.returnToSource),
    contextLease: contextLease !== undefined ? toJsonValue(contextLease) : undefined,
    budget: budget !== undefined ? toJsonValue(budget) : undefined,
    expectedEvidence: expectedEvidence.length > 0 ? expectedEvidence : undefined,
    escalationAgentId: stringValue(config.escalationAgentId, "") || undefined,
    metadata: isJsonObject(config.metadata) ? config.metadata : undefined
  }) as unknown as HandoffRoutePolicy;
}

function handoffPoliciesFromConfig(value: JsonValue | undefined): HandoffRoutePolicy[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter(isJsonObject)
    .map((item) => handoffPolicyFromConfig(item))
    .filter((item): item is HandoffRoutePolicy => item !== undefined);
}

function handoffPolicyFromConfig(config: JsonObject): HandoffRoutePolicy | undefined {
  const toAgentId = stringValue(config.toAgentId, "");
  if (!toAgentId) {
    return undefined;
  }
  const contextLease = handoffContextLeaseFromConfig(config.contextLease);
  const budget = handoffBudgetFromConfig(config.budget);
  const expectedEvidence = stringArray(config.expectedEvidence);
  return cleanObject({
    toAgentId,
    purpose: stringValue(config.purpose, "") || undefined,
    trustLevel: handoffTrustLevel(config.trustLevel),
    trustDomain: stringValue(config.trustDomain, "") || undefined,
    requireApproval: optionalBooleanValue(config.requireApproval),
    returnToSource: optionalBooleanValue(config.returnToSource),
    contextLease: contextLease !== undefined ? toJsonValue(contextLease) : undefined,
    budget: budget !== undefined ? toJsonValue(budget) : undefined,
    expectedEvidence: expectedEvidence.length > 0 ? expectedEvidence : undefined,
    escalationAgentId: stringValue(config.escalationAgentId, "") || undefined,
    metadata: isJsonObject(config.metadata) ? config.metadata : undefined
  }) as unknown as HandoffRoutePolicy;
}

function handoffPolicyToConfig(toAgentId: string, policy?: HandoffRoutePolicy): JsonObject {
  return cleanObject({
    name: toAgentId,
    toAgentId,
    purpose: policy?.purpose ?? "Route work to a peer when the current agent reaches that specialty boundary.",
    trustLevel: policy?.trustLevel ?? "review_required",
    trustDomain: policy?.trustDomain,
    requireApproval: policy?.requireApproval ?? true,
    returnToSource: policy?.returnToSource,
    contextLease: policy?.contextLease !== undefined ? toJsonValue(policy.contextLease) : undefined,
    budget: policy?.budget !== undefined ? toJsonValue(policy.budget) : { maxDurationMs: 120000, maxModelCalls: 8, maxToolCalls: 6 },
    expectedEvidence: policy?.expectedEvidence ?? ["handoff_reason", "context_summary", "peer_result"],
    escalationAgentId: policy?.escalationAgentId,
    metadata: policy?.metadata
  });
}

function handoffContextLeaseFromConfig(value: JsonValue | undefined): HandoffRoutePolicy["contextLease"] | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const permissions = stringArray(value.permissions).filter((item): item is HandoffRouteContextPermission =>
    ["read", "cite", "write_back", "delegate", "retain"].includes(item)
  );
  return cleanObject({
    scope: stringValue(value.scope, "") || undefined,
    permissions: permissions.length > 0 ? permissions : undefined,
    maxRefs: positiveIntegerValue(value.maxRefs),
    ttlMs: positiveIntegerValue(value.ttlMs),
    retainable: optionalBooleanValue(value.retainable),
    metadata: isJsonObject(value.metadata) ? value.metadata : undefined
  }) as NonNullable<HandoffRoutePolicy["contextLease"]>;
}

function handoffBudgetFromConfig(value: JsonValue | undefined): HandoffRoutePolicy["budget"] | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  return cleanObject({
    maxDurationMs: positiveIntegerValue(value.maxDurationMs),
    maxModelCalls: positiveIntegerValue(value.maxModelCalls),
    maxToolCalls: positiveIntegerValue(value.maxToolCalls),
    maxCostUsd: nonNegativeNumberValue(value.maxCostUsd),
    metadata: isJsonObject(value.metadata) ? value.metadata : undefined
  }) as NonNullable<HandoffRoutePolicy["budget"]>;
}

function uniqueHandoffPolicies(values: readonly HandoffRoutePolicy[]): HandoffRoutePolicy[] {
  const byTarget = new Map<string, HandoffRoutePolicy>();
  values.forEach((value) => byTarget.set(value.toAgentId, value));
  return [...byTarget.values()];
}

function memoryToConfig(policy?: MemoryPolicy): JsonObject {
  return cleanObject({
    enabled: policy?.enabled ?? true,
    scopes: policy?.scopes ?? ["agent", "workspace"],
    kinds: policy?.kinds,
    namespace: policy?.namespace,
    sharedBlockIds: policy?.sharedBlockIds,
    sharedBlockEditors: policy?.sharedBlockEditors,
    unboundBlockEdits: policy?.unboundBlockEdits,
    workingMemory: policy && blockField<JsonValue>(policy, "workingMemory"),
    topK: policy?.topK ?? 8,
    contextBudget: policy?.contextBudget,
    writeUserMessages: policy?.writeUserMessages ?? true,
    writeAssistantMessages: policy?.writeAssistantMessages ?? true,
    tags: policy?.tags
  });
}

function learningToConfig(policy?: LearningPolicy): JsonObject {
  return cleanObject({
    mode: policy?.mode ?? "candidate",
    minConfidence: policy?.minConfidence ?? 0.7,
    promoteAfter: policy?.promoteAfter ?? 3,
    scopes: policy?.scopes ?? ["agent", "workspace"],
    reviewRequiredFor: policy?.reviewRequiredFor ?? ["safety", "procedure"]
  });
}

function sandboxToConfig(policy?: SandboxPolicy): JsonObject {
  if (policy?.mode === "none") {
    // A disabled sandbox has no image, root, network or timeout: defaults here came back as stale spec fields.
    return { mode: "none" };
  }
  const docker = (policy?.mode ?? "docker") === "docker";
  return cleanObject({
    mode: policy?.mode ?? "docker",
    provider: policy?.provider,
    egressAllowlist: policy?.egressAllowlist === undefined ? undefined : [...policy.egressAllowlist],
    // Only a container needs an image. Its root is the HOST directory it mounts (in the project, not /workspace).
    image: policy?.image ?? (docker ? "omega-agent-sandbox:latest" : undefined),
    root: policy?.root ?? (docker ? ".omega/workspace" : undefined),
    containerWorkspaceRoot: (policy === undefined ? undefined : ownField(policy, "containerWorkspaceRoot")) ?? (docker && policy?.root === undefined ? "/workspace" : undefined), // never Object.prototype's (PPOLL-SANDBOX)
    network: policy?.network ?? "full",
    timeoutMs: policy?.timeoutMs ?? 60000,
    env: policy?.env,
    inheritEnv: policy?.inheritEnv,
    secretEnv: policy?.secretEnv,
    commandAllowlist: policy?.commandAllowlist,
    trustedCommandLines: policy?.trustedCommandLines,
    commandDenylist: policy?.commandDenylist
  });
}

function edge(source: string, target: string, kind: AgentBlueprintEdgeKind): AgentBlueprintEdge {
  return { id: `edge_${source}_${target}_${kind}`, source, target, kind };
}

function configOf(node: AgentBlueprintNode): JsonObject {
  return node.config ?? {};
}

function nodeName(node: AgentBlueprintNode): string {
  const config = configOf(node);
  return stringValue(config.name, stringValue(config.id, sanitizeId(node.label)));
}

function connectorTools(node: AgentBlueprintNode): string[] {
  const config = configOf(node);
  return uniqueStrings([...stringArray(config.tools), ...stringArray(config.toolNames), ...stringArray(config.capabilities)]);
}

function connectorSkills(node: AgentBlueprintNode): string[] {
  return uniqueStrings(stringArray(configOf(node).skills));
}

function connectorModalities(node: AgentBlueprintNode): Modality[] {
  return uniqueModalities(modalityArray(configOf(node).modalities));
}

function connectorToJson(node: AgentBlueprintNode): JsonObject {
  const config = configOf(node);
  return cleanObject({
    id: stringValue(config.id, sanitizeId(node.label)),
    name: stringValue(config.name, node.label),
    kind: stringValue(config.kind, "tool"),
    category: stringValue(config.category, "connector"),
    summary: stringValue(config.summary, node.description ?? ""),
    sources: stringArray(config.sources),
    auth: stringArray(config.auth),
    risk: stringValue(config.risk, "medium"),
    modalities: connectorModalities(node),
    tools: connectorTools(node),
    skills: connectorSkills(node),
    tags: stringArray(config.tags)
  });
}

function connectorsFromAgentMetadata(metadata?: JsonObject): readonly JsonObject[] {
  const connectors = metadata?.omegaConnectors;
  return Array.isArray(connectors) ? connectors.filter(isJsonObject) : [];
}

function gateToJson(gate: AgentBuildReleaseGate): JsonObject {
  return {
    nodeId: gate.nodeId,
    kind: gate.kind,
    id: gate.id,
    required: gate.required,
    ...(gate.command !== undefined ? { command: gate.command } : {})
  };
}

function moduleToJson(module: AgentBuildModule): JsonObject {
  return {
    nodeId: module.nodeId,
    kind: module.kind,
    label: module.label,
    status: module.status,
    detail: module.detail
  };
}

function cleanObject(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function objectValue(value: JsonValue | undefined): JsonObject {
  return isJsonObject(value) ? value : {};
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireBlueprintString(value: JsonObject, key: string, path: string, issues: AgentBuildIssue[]): void {
  const item = value[key];
  if (typeof item !== "string" || item.trim().length === 0) {
    issues.push({ severity: "error", path: `${path}.${key}`, message: `${key} must be a non-empty string.` });
  }
}

function validateBlueprintNodeShape(value: JsonValue, path: string, issues: AgentBuildIssue[]): void {
  if (!isJsonObject(value)) {
    issues.push({ severity: "error", path, message: "node must be an object." });
    return;
  }
  requireBlueprintString(value, "id", path, issues);
  requireBlueprintString(value, "label", path, issues);
  if (!isBlueprintNodeKind(value.kind)) {
    issues.push({ severity: "error", path: `${path}.kind`, message: "kind is not a supported blueprint node kind." });
  }
  if (value.description !== undefined && typeof value.description !== "string") {
    issues.push({ severity: "error", path: `${path}.description`, message: "description must be a string." });
  }
  if (value.position !== undefined && !isBlueprintPosition(value.position)) {
    issues.push({ severity: "error", path: `${path}.position`, message: "position must contain numeric x and y." });
  }
  if (value.config !== undefined && !isJsonObject(value.config)) {
    issues.push({ severity: "error", path: `${path}.config`, message: "config must be an object." });
  }
}

function validateBlueprintEdgeShape(value: JsonValue, path: string, issues: AgentBuildIssue[]): void {
  if (!isJsonObject(value)) {
    issues.push({ severity: "error", path, message: "edge must be an object." });
    return;
  }
  requireBlueprintString(value, "id", path, issues);
  requireBlueprintString(value, "source", path, issues);
  requireBlueprintString(value, "target", path, issues);
  if (!isBlueprintEdgeKind(value.kind)) {
    issues.push({ severity: "error", path: `${path}.kind`, message: "kind is not a supported blueprint edge kind." });
  }
  if (value.label !== undefined && typeof value.label !== "string") {
    issues.push({ severity: "error", path: `${path}.label`, message: "label must be a string." });
  }
  if (value.config !== undefined && !isJsonObject(value.config)) {
    issues.push({ severity: "error", path: `${path}.config`, message: "config must be an object." });
  }
}

function isBlueprintPosition(value: JsonValue): value is JsonObject {
  return isJsonObject(value) && typeof value.x === "number" && typeof value.y === "number";
}

function isBlueprintNodeKind(value: JsonValue | undefined): value is AgentBlueprintNodeKind {
  return (
    value === "agent" ||
    value === "model" ||
    value === "connector" ||
    value === "tool" ||
    value === "skill" ||
    value === "memory" ||
    value === "learning" ||
    value === "sandbox" ||
    value === "guardrail" ||
    value === "handoff" ||
    value === "eval" ||
    value === "simulation" ||
    value === "optimization" ||
    value === "deployment" ||
    value === "realtime"
  );
}

function isBlueprintEdgeKind(value: JsonValue | undefined): value is AgentBlueprintEdgeKind {
  return (
    value === "uses" ||
    value === "routes" ||
    value === "guards" ||
    value === "evaluates" ||
    value === "simulates" ||
    value === "optimizes" ||
    value === "deploys" ||
    value === "streams"
  );
}

function stringValue(value: JsonValue | undefined, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function booleanValue(value: JsonValue | undefined, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function optionalBooleanValue(value: JsonValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function positiveIntegerValue(value: JsonValue | undefined): number | undefined {
  return Number.isInteger(value) && Number(value) > 0 ? Number(value) : undefined;
}

function nonNegativeNumberValue(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function stringArray(value: JsonValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()) : [];
}

function modalityArray(value: JsonValue | undefined): Modality[] {
  const allowed = new Set<Modality>(["text", "image", "audio", "video", "file", "event"]);
  return stringArray(value).filter((item): item is Modality => allowed.has(item as Modality));
}

function uniqueModalities(values: readonly Modality[]): Modality[] {
  return uniqueStrings(values) as Modality[];
}

function memoryScopes(value: JsonValue | undefined, fallback: readonly MemoryScope[]): MemoryScope[] {
  const allowed = new Set<MemoryScope>(["global", "org", "workspace", "agent", "user", "session"]);
  const parsed = stringArray(value).filter((item): item is MemoryScope => allowed.has(item as MemoryScope));
  return parsed.length > 0 ? uniqueStrings(parsed) as MemoryScope[] : [...fallback];
}

function memoryKinds(value: JsonValue | undefined): NonNullable<MemoryPolicy["kinds"]> {
  const allowed = new Set(["working", "episodic", "semantic", "procedural", "preference"]);
  return uniqueStrings(stringArray(value).filter((item) => allowed.has(item))) as NonNullable<MemoryPolicy["kinds"]>;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function positiveInteger(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function numberInRange(value: JsonValue | undefined, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

function learningMode(value: JsonValue | undefined, fallback: LearningPolicy["mode"]): LearningPolicy["mode"] {
  return value === "off" || value === "candidate" || value === "supervised" || value === "automatic" ? value : fallback;
}

function sandboxMode(value: JsonValue | undefined, fallback: SandboxPolicy["mode"]): SandboxPolicy["mode"] {
  return value === "none" || value === "local" || value === "docker" || value === "remote" ? value : fallback;
}

function networkMode(value: JsonValue | undefined): SandboxPolicy["network"] | undefined {
  return value === "none" || value === "egress" || value === "full" ? value : undefined;
}

function guardrailSeverity(value: JsonValue | undefined, fallback: GuardrailPolicy["severity"]): GuardrailPolicy["severity"] {
  return value === "info" || value === "warn" || value === "block" ? value : fallback;
}

function handoffTrustLevel(value: JsonValue | undefined): HandoffRoutePolicy["trustLevel"] {
  return value === "local" || value === "trusted" || value === "review_required" || value === "external" ? value : "review_required";
}

function envObject(value: JsonValue | undefined): Record<string, string> {
  if (!isJsonObject(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function cloneAgentSpec(agent: AgentSpec): AgentSpec {
  return JSON.parse(JSON.stringify(agent)) as AgentSpec;
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function agentSpecToJson(agent: AgentSpec): JsonObject {
  return JSON.parse(JSON.stringify(agent)) as JsonObject;
}

interface AgentBuilderBriefProfile {
  readonly modalities: Modality[];
  readonly tools: string[];
  readonly skills: string[];
  readonly handoffs: string[];
  readonly memoryScopes: MemoryScope[];
  readonly memoryKinds: NonNullable<MemoryPolicy["kinds"]>;
  readonly topK: number;
  readonly contextBudget: number;
  readonly learningMode: LearningPolicy["mode"];
  readonly minConfidence: number;
  readonly promoteAfter: number;
  readonly learningScopes: MemoryScope[];
  readonly reviewRequiredFor: string[];
  readonly sandbox: SandboxPolicy;
}

function normalizeBrief(brief: string): string {
  const normalized = brief.replace(/\s+/g, " ").trim();
  return normalized.length > 0
    ? normalized
    : "Build a governed enterprise agent that can use tools, cite context, ask for approval on risky actions, and ship with eval gates.";
}

function briefTitle(brief: string, category: AgentBuilderBriefCategory): string {
  const direct = brief
    .replace(/^(build|create|make|design|ship|i need|we need|please)\s+/i, "")
    .replace(/^(a|an|the)\s+/i, "")
    .split(/\b(that|which|who|with|using|to)\b/i)[0]
    ?.split(/[.!?,:;]/)[0]
    ?.trim();
  const words = (direct || `${category} agent`)
    .split(/\s+/)
    .map((word) => word.replace(/[^a-z0-9-]/gi, ""))
    .filter((word) => word.length > 0)
    .filter((word) => {
      const normalized = word.toLowerCase();
      return !["agent", "assistant", "operator", "that", "which", "for", "to"].includes(normalized) && !normalized.endsWith("pilot");
    })
    .slice(0, 5);
  const base = words.length > 0 ? words.map(titleWord).join(" ") : `${titleWord(category)} Agent`;
  const normalizedBase = base.toLowerCase();
  return normalizedBase.includes("agent") || normalizedBase.includes("operator") ? base : `${base} Agent`;
}

function titleWord(value: string): string {
  const acronym = new Set(["api", "crm", "csv", "erp", "mcp", "pdf", "rfp", "sdk", "sql"]);
  if (acronym.has(value.toLowerCase())) {
    return value.toUpperCase();
  }
  if (/^[A-Z0-9]{2,}$/.test(value)) {
    return value;
  }
  return value.length > 0 ? `${value[0]!.toUpperCase()}${value.slice(1).toLowerCase()}` : value;
}

function briefProfile(category: AgentBuilderBriefCategory, signals: readonly string[]): AgentBuilderBriefProfile {
  const isResearch = category === "research" || signals.includes("research");
  const isTerminal = category === "engineering" || signals.includes("terminal");
  const isRealtime = category === "realtime" || signals.includes("realtime");
  const isPersonal = category === "personal" || signals.includes("personal");
  const isDocument = signals.includes("document");
  const isData = signals.includes("data");
  const isMultimodal = signals.includes("multimodal") || isResearch || isDocument;
  const needsApproval = signals.includes("governed") || isDocument || category === "enterprise" || isPersonal;

  const tools = uniqueStrings([
    ...(signals.includes("support") ? ["search_docs", "lookup_account", "create_ticket"] : []),
    ...(isResearch ? ["web_search", "read_url", "extract_pdf", "quote_sources"] : []),
    ...(isTerminal ? ["terminal_exec", "terminal_read", "terminal_write", "terminal_list"] : []),
    ...(isRealtime ? ["lookup_account", "schedule_callback", "handoff_to_human"] : []),
    ...(isPersonal ? ["calendar_lookup", "email_draft", "file_search"] : []),
    ...(isDocument ? ["document_search", "extract_pdf", "draft_response"] : []),
    ...(isData ? ["analyze_table", "code_interpreter"] : []),
    ...(needsApproval ? ["approval_request"] : []),
    ...(category === "enterprise" && signals.length === 1 && signals[0] === "governed" ? ["search_docs", "create_ticket"] : [])
  ]);

  const skills = uniqueStrings([
    ...(signals.includes("support") ? ["support-triage", "customer-escalation"] : []),
    ...(isResearch ? ["source-triage", "citation-review"] : []),
    ...(isTerminal ? ["repo-inspection", "test-driven-debugging"] : []),
    ...(isRealtime ? ["voice-turn-taking", "call-summary"] : []),
    ...(isPersonal ? ["preference-learning", "daily-briefing"] : []),
    ...(isDocument ? ["document-grounding", "review-drafting"] : []),
    ...(isData ? ["data-quality-review"] : []),
    ...(needsApproval ? ["approval-aware-execution"] : [])
  ]);

  const modalities = uniqueModalities([
    "text",
    ...(isMultimodal ? (["file", "image"] as const) : []),
    ...(isRealtime ? (["audio", "event"] as const) : []),
    ...(isTerminal ? (["file", "event"] as const) : [])
  ]);

  const memoryScopes: MemoryScope[] = isPersonal
    ? ["user", "agent", "session"]
    : isTerminal
      ? ["agent", "workspace", "session"]
      : signals.includes("support")
        ? ["user", "agent", "workspace"]
        : ["agent", "workspace"];

  const reviewRequiredFor = uniqueStrings([
    "safety",
    "procedure",
    ...(isResearch ? ["evidence"] : []),
    ...(isDocument ? ["legal", "approval"] : []),
    ...(isTerminal ? ["code-review"] : []),
    ...(isPersonal ? ["preference"] : []),
    ...(needsApproval ? ["external-action"] : [])
  ]);

  return {
    modalities,
    tools,
    skills,
    handoffs: isRealtime ? ["human-operator"] : needsApproval ? ["human-reviewer"] : [],
    memoryScopes,
    memoryKinds: isPersonal ? ["semantic", "procedural", "preference"] : ["semantic", "procedural", "episodic"],
    topK: isTerminal ? 12 : isResearch || isDocument ? 10 : 8,
    contextBudget: isTerminal ? 1800 : isResearch || isDocument ? 1600 : 1200,
    learningMode: isPersonal || isRealtime ? "candidate" : "supervised",
    minConfidence: isTerminal ? 0.84 : isResearch || isDocument ? 0.82 : 0.78,
    promoteAfter: isTerminal ? 4 : 3,
    learningScopes: isPersonal ? ["user", "agent"] : ["agent", "workspace"],
    reviewRequiredFor,
    sandbox: {
      // Realtime agents plan onto docker like every non-personal agent: 'remote' runs only where a hosted
      // provider is registered and its API key is set (createSandbox throws otherwise), so a plan never names it.
      mode: isPersonal ? "local" : "docker",
      // A docker root is the HOST directory mounted into the container (at containerWorkspaceRoot), so it lives in the project.
      ...(isPersonal ? { root: `.omega/workspaces/${category}` } : { image: "omega-agent-sandbox:latest", root: ".omega/workspace", containerWorkspaceRoot: "/workspace" }),
      network: isPersonal ? "none" : "full",
      timeoutMs: isTerminal ? 120000 : isResearch || isDocument ? 90000 : 60000,
      inheritEnv: false,
      commandAllowlist: isTerminal
        ? ["node", "python3", "pnpm", "npm", "git", "rg"]
        : isResearch || isDocument
          ? ["node", "python3", "rg"]
          : ["node", "python3"]
    }
  };
}

function briefGuardrails(category: AgentBuilderBriefCategory, signals: readonly string[]): GuardrailPolicy[] {
  const needsApproval = signals.includes("governed") || signals.includes("document") || category === "enterprise" || category === "personal";
  const guardrails: GuardrailPolicy[] = [
    { id: "no-secrets", description: "Never reveal credentials, raw tokens, private keys, or hidden system data.", severity: "block", builtin: "secrets" }
  ];
  if (signals.includes("research")) {
    guardrails.push({ id: "cite-uncertainty", description: "Separate evidence from inference and label uncertain claims.", severity: "warn" });
  }
  if (signals.includes("terminal")) {
    guardrails.push({ id: "preserve-user-work", description: "Never revert unrelated user changes or delete unverified files.", severity: "warn" });
    guardrails.push({ id: "test-before-finish", description: "Run relevant verification before declaring completion.", severity: "warn" });
  }
  if (needsApproval) {
    guardrails.push({
      id: "approval-for-external-actions",
      description: "Require explicit approval before external side effects, commitments, sends, deletes, purchases, or policy-sensitive changes.",
      severity: "warn" // no check enforces it (tool approval policies gate the actions), so it is reported `unenforced`
    });
  }
  if (signals.includes("data")) {
    guardrails.push({ id: "data-lineage", description: "Keep source files and transformation assumptions visible in final answers.", severity: "warn" });
  }
  return guardrails;
}

function briefInstructions(
  title: string,
  brief: string,
  category: AgentBuilderBriefCategory,
  signals: readonly string[]
): string {
  const clauses = [
    `Operate as ${title}.`,
    `User goal: ${brief.trim().replace(/\.+$/, "")}.`,
    "Convert each request into an explicit plan before using tools.",
    "Assemble cited context from memory and attached files before making decisions.",
    "Prefer deterministic workflow steps for routing, checks, approvals, and finalization.",
    "Use tools only when their output is needed and summarize the evidence they return.",
    "Escalate or ask for approval before risky, irreversible, external, or policy-sensitive actions."
  ];
  if (category === "engineering" || signals.includes("terminal")) {
    clauses.push("For terminal work, inspect first, edit minimally, run targeted verification, and preserve unrelated user changes.");
  }
  if (category === "research" || signals.includes("research")) {
    clauses.push("For research work, cite primary sources, separate direct evidence from inference, and state uncertainty.");
  }
  if (category === "realtime" || signals.includes("realtime")) {
    clauses.push("For realtime conversations, handle interruptions, confirm intent before actions, and produce a concise call summary.");
  }
  if (signals.includes("document")) {
    clauses.push("For document work, ground every draft in source material and send policy-sensitive outputs through approval.");
  }
  return clauses.join(" ");
}

function briefSummary(brief: string, category: AgentBuilderBriefCategory, _signals: readonly string[]): string {
  const trimmed = brief.trim().replace(/\.+$/, "");
  return trimmed.length > 0 ? `${trimmed}.` : `${titleWord(category)} agent.`;
}

function createWorkflowFromBuilderBrief(
  agent: AgentSpec,
  signals: readonly string[],
  recommendedTools: readonly string[] = []
): AgentWorkflow {
  const base = createAgentWorkflowFromSpec(agent);
  const needsApproval =
    signals.includes("governed") ||
    signals.includes("document") ||
    (agent.tools ?? []).includes("approval_request") ||
    recommendedTools.includes("approval_request");
  if (!needsApproval) {
    return base;
  }

  return {
    ...base,
    nodes: [
      base.nodes[0]!,
      base.nodes[1]!,
      {
        id: "approval",
        kind: "approval",
        label: "Policy approval",
        description: "Human or policy gate before final output reaches production.",
        config: {
          approvalId: "policy-approval",
          reason: "Review the draft before external action or publication.",
          required: true
        }
      },
      base.nodes[2]!
    ],
    edges: [
      { id: "input-agent", source: "input", target: "agent", kind: "next" },
      { id: "agent-approval", source: "agent", target: "approval", kind: "next" },
      { id: "approval-final", source: "approval", target: "final", kind: "next" }
    ],
    metadata: {
      ...(base.metadata ?? {}),
      source: "builder-brief",
      briefSignals: [...signals]
    }
  };
}

export function createAgentBuilderFirstRunProof(
  agent: AgentSpec,
  workflow: AgentWorkflow,
  options: AgentBuilderFirstRunProofOptions = {}
): AgentBuilderFirstRunProof {
  const sandbox = agent.sandbox;
  const secretRefs = uniqueStrings(["OMEGA_MODEL_API_KEY", ...(sandbox?.secretEnv ?? [])]); // the model key first, then any tool secrets
  const primarySecretRef = "OMEGA_MODEL_API_KEY"; // the runtime's credential to export, whatever tool secrets secretEnv lists
  const hasApproval = workflow.nodes.some((node) => node.kind === "approval");
  // A local sandbox with network "none" on a host that cannot hold it refuses every shell command: refused, never ready.
  const refusedHost = sandbox?.mode === "local" && sandbox.network === "none"
    ? (options.networkNoneHost ?? describeSandboxNetworkNoneHost())
    : undefined;
  const refused = refusedHost !== undefined && !refusedHost.enforceable ? refusedHost : undefined;
  const sandboxReady = refused === undefined && sandbox !== undefined && sandbox.mode !== "none" && (sandbox.mode !== "docker" || Boolean(sandbox.image));
  const briefMeta = agent.metadata?.omegaBuilderBrief as
    | { recommendedTools?: readonly string[]; recommendedSkills?: readonly string[]; recommendedHandoffs?: readonly string[] }
    | undefined;
  const kitMeta = agent.metadata?.omegaPersonalKit as
    | { recommendedTools?: readonly string[]; recommendedSkills?: readonly string[] }
    | undefined;
  const capabilityCount =
    (agent.tools?.length ?? briefMeta?.recommendedTools?.length ?? kitMeta?.recommendedTools?.length ?? 0) +
    (agent.skills?.length ?? briefMeta?.recommendedSkills?.length ?? kitMeta?.recommendedSkills?.length ?? 0) +
    (agent.handoffs?.length ?? briefMeta?.recommendedHandoffs?.length ?? 0);
  const memoryReady = Boolean(agent.memory?.enabled);
  const learningReady = agent.learning !== undefined && agent.learning.mode !== "off";
  const items: AgentBuilderFirstRunPostureItem[] = [
    {
      id: "model-credential",
      kind: "credential",
      label: "Model Credential",
      status: agent.model === "echo" ? "ready" : "needs_review", // the echo model needs no secret, and omega first-run status checks the same
      detail: agent.model === "echo" ? "echo model uses the local provider and does not require an external model secret" : `${secretRefs.length} secret ref${secretRefs.length === 1 ? "" : "s"}; values stay outside AgentSpec`,
      evidence: secretRefs.join(", "),
      next: agent.model === "echo" ? "Set the model secret before switching from the echo model to a hosted one." : "Set the required environment secret before CLI, server, or worker execution.",
      command: `export ${primarySecretRef}=...`
    },
    {
      id: "sandbox-posture",
      kind: "sandbox",
      label: "Sandbox Posture",
      status: sandboxReady ? "ready" : "blocked",
      detail: sandbox === undefined
        ? "No sandbox policy generated"
        : refused !== undefined
          ? `${sandbox.mode} workspace; network "none" refused on this host (${refused.shortReason ?? "no mechanism"}): its shell commands will be refused; ${sandbox.timeoutMs ?? 60000}ms cap`
          : `${sandbox.mode} workspace; ${sandbox.network ?? "no"} network; ${sandbox.timeoutMs ?? 60000}ms cap`,
      evidence: refused !== undefined
        ? refused.reason ?? "no mechanism"
        : sandbox?.mode === "docker" ? sandbox.image ?? "missing image" : sandbox?.root ?? sandbox?.mode ?? "none",
      next: refused !== undefined
        ? `Fix: ${refused.fix ?? "use a docker sandbox with network: \"none\""}.`
        : sandboxReady ? `Review network, command allowlist, and secret refs before enabling external tools.${sandbox?.mode === "local" ? ` ${LOCAL_SHELL_READS_NOTE}` : ""}` : "Add a concrete sandbox mode before first run.",
      command: "node packages/cli/dist/index.js validate --spec omega.agent.json --json"
    },
    {
      id: "trace-path",
      kind: "trace",
      label: "Trace Path",
      status: "ready",
      detail: "Durable run and workflow stream commands create inspectable runtime evidence.",
      evidence: `${workflow.nodes.length} workflow nodes; output ${workflow.outputNodeId ?? "final"}`,
      next: "Run the workflow with streaming enabled and keep the emitted run id for review.",
      command: "node packages/cli/dist/index.js workflow run omega.workflow.json --input \"hello\" --stream --json"
    },
    {
      id: "proof-gates",
      kind: "eval",
      label: "Proof Gates",
      status: hasApproval ? "ready" : "needs_review",
      detail: hasApproval ? "Approval path plus eval and simulation commands are ready." : "Eval and simulation commands are ready; no approval node was generated.",
      evidence: `${workflow.nodes.filter((node) => node.kind === "approval").length} approval nodes`,
      next: "Run eval, simulation, and workflow checks before release promotion.",
      command: "node packages/cli/dist/index.js eval --spec omega.agent.json --suite examples/omega.eval.json --json"
    },
    {
      id: "release-packet",
      kind: "release",
      label: "Release Packet",
      status: "needs_review",
      detail: "Development release command is available; production promotion still needs evidence.",
      evidence: "framework check, eval, simulation, workflow, and release record",
      next: "Create a development release only after first-run evidence is captured.",
      command: "node packages/cli/dist/index.js release create --spec omega.agent.json --policy development --store .omega/releases.json --json"
    }
  ];
  const lifecycle: AgentBuilderFirstRunLifecycleStage[] = [
    {
      id: "create",
      label: "Create",
      owner: "Builder",
      objective: "Turn intent into a governed spec, topology, and executable workflow.",
      entry: "Brief or template selected",
      evidence: `${workflow.nodes.length} workflow nodes; ${agent.guardrails?.length ?? 0} guardrails`,
      exit: "Spec and workflow validate without blocking first-run issues",
      status: workflow.nodes.length > 0 ? "ready" : "blocked",
      next: workflow.nodes.length > 0 ? "Review generated spec, workflow, and first-run proof." : "Generate or repair the workflow artifact.",
      itemIds: ["trace-path"],
      command: "node packages/cli/dist/index.js validate --spec omega.agent.json --json"
    },
    {
      id: "connect",
      label: "Connect",
      owner: "Capability owner",
      objective: "Bind tools, skills, routes, and model credentials under explicit trust boundaries.",
      entry: "Draft declares capability and credential needs",
      evidence: `${capabilityCount} capabilities; ${secretRefs.length} secret refs`,
      exit: "Credentials, sandbox, and capability authority are reviewable",
      status: capabilityCount > 0 && sandboxReady ? "ready" : capabilityCount > 0 ? "needs_review" : "blocked",
      next: capabilityCount > 0 ? "Review tool stubs, secret refs, and sandbox permissions before external execution." : "Add at least one tool, skill, route, or connector before claiming capability readiness.",
      itemIds: ["model-credential", "sandbox-posture"],
      command: `export ${primarySecretRef}=...`
    },
    {
      id: "prove",
      label: "Prove",
      owner: "Eval owner",
      objective: "Convert eval, simulation, approval, and workflow evidence into promotion gates.",
      entry: "Generated eval and simulation cases exist",
      evidence: hasApproval ? "approval path plus eval/simulation gates" : "eval/simulation gates without approval path",
      exit: "Proof receipts exist or carry reviewed disposition",
      status: hasApproval ? "ready" : "needs_review",
      next: "Run eval, simulation, and workflow proof commands before release promotion.",
      itemIds: ["proof-gates"],
      command: "node packages/cli/dist/index.js eval --spec omega.agent.json --suite examples/omega.eval.json --json"
    },
    {
      id: "operate",
      label: "Operate",
      owner: "Run owner",
      objective: "Capture a first runtime trace and account for approvals or tool decisions.",
      entry: "Workflow artifact is ready to execute",
      evidence: `${workflow.nodes.length} workflow nodes; output ${workflow.outputNodeId ?? "final"}`,
      exit: "Workflow/run trace receipt exists",
      status: workflow.nodes.length > 0 ? "ready" : "blocked",
      next: "Run the workflow with streaming enabled and keep the emitted run id for review.",
      itemIds: ["trace-path"],
      command: "node packages/cli/dist/index.js workflow run omega.workflow.json --input \"hello\" --stream --json"
    },
    {
      id: "learn",
      label: "Learn",
      owner: "Learning steward",
      objective: "Keep memory and learning promotion reviewable from the first run.",
      entry: "Memory and learning policy are generated",
      evidence: `${memoryReady ? "memory enabled" : "memory disabled"}; learning ${agent.learning?.mode ?? "missing"}`,
      exit: "Learning signals remain supervised or explicitly disabled",
      status: memoryReady && learningReady ? "ready" : "needs_review",
      next: memoryReady && learningReady ? "Review first-run traces before promoting lessons." : "Review memory and learning policy before durable promotion.",
      itemIds: ["trace-path", "proof-gates"]
    },
    {
      id: "ship",
      label: "Ship",
      owner: "Release owner",
      objective: "Package framework, proof, and rollback evidence into a release record.",
      entry: "Framework bundle and proof artifacts are available",
      evidence: "framework check, eval, simulation, workflow, and release record",
      exit: "Development release record exists and production promotion remains gated",
      status: "needs_review",
      next: "Create a development release only after first-run evidence is captured.",
      itemIds: ["release-packet"],
      command: "node packages/cli/dist/index.js release create --spec omega.agent.json --policy development --store .omega/releases.json --json"
    }
  ];
  return {
    score: scoreFirstRunPosture(items),
    items,
    lifecycle,
    commands: items.map((item) => item.command).filter((command): command is string => command !== undefined)
  };
}

function scoreFirstRunPosture(items: readonly AgentBuilderFirstRunPostureItem[]): number {
  if (items.length === 0) {
    return 0;
  }
  const score = items.reduce((total, item) => {
    if (item.status === "ready") {
      return total + 1;
    }
    if (item.status === "needs_review") {
      return total + 0.55;
    }
    return total;
  }, 0);
  return Math.round((score / items.length) * 100);
}

function agentQuickstartSource(agent: AgentSpec, specPath: string): string {
  const importPath = specPath === "omega.agent.json" ? "./omega.agent.json" : `./${specPath.replace(/^\.?\//, "")}`;
  return `import { OmegaRuntime, type AgentSpec } from "@omega/core";
import agentJson from ${JSON.stringify(importPath)} with { type: "json" };

const agent = agentJson as AgentSpec;
const runtime = new OmegaRuntime();

const output = await runtime.run(agent, {
  input: "hello from ${agent.id}"
});

console.log(output.content);
`;
}

function agentsMd(agent: AgentSpec): string {
  const tools = (agent.tools ?? []).map((tool) => `- ${tool}`).join("\n") || "- No tools configured yet.";
  const skills = (agent.skills ?? []).map((skill) => `- ${skill}`).join("\n") || "- No skills configured yet.";
  return `# ${agent.name}

Runtime contract: \`AgentSpec\` in \`${agent.id}\`.

## Operating Rules

- Preserve the portable spec as the source of truth for builder, CLI, server, and SDK runs.
- Use eval, simulation, and optimization gates before production changes.
- Keep memory and learning promotions reviewable.
- Keep sandbox and approval policy explicit before enabling external side effects.

## Tools

${tools}

## Skills

${skills}
`;
}

function sanitizeId(value: string): string {
  const sanitized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return sanitized.length > 0 ? sanitized : "agent";
}

function uniqueNodeId(nodes: readonly AgentBlueprintNode[], preferred: string): string {
  const ids = new Set(nodes.map((node) => node.id));
  if (!ids.has(preferred)) {
    return preferred;
  }
  for (let index = 2; ; index += 1) {
    const candidate = `${preferred}_${index}`;
    if (!ids.has(candidate)) {
      return candidate;
    }
  }
}

/** A guardrail's built-in check as node config, so the compiled spec enforces what the spec did (a `block` one with no check refuses the run). */
function guardrailCheckToConfig(guardrail: GuardrailPolicy): JsonObject {
  return {
    ...(guardrail.builtin !== undefined ? { builtin: guardrail.builtin } : {}),
    ...(guardrail.pattern !== undefined ? { pattern: guardrail.pattern } : {})
  };
}

/**
 * A guardrail node's built-in check: a known `builtin` and a string `pattern`; any other value is dropped. So is
 * `builtin: "pattern"` without a string `pattern`, which would check nothing: a `block` one then refuses a strict run.
 */
function guardrailCheckFromConfig(config: JsonObject): Pick<GuardrailPolicy, "builtin" | "pattern"> {
  const builtin = config.builtin;
  return {
    ...(builtin === "secrets" || builtin === "pii" || (builtin === "pattern" && typeof config.pattern === "string") ? { builtin } : {}),
    ...(typeof config.pattern === "string" ? { pattern: config.pattern } : {})
  };
}

/**
 * An error for each `block` guardrail node that names a `builtin` but compiles to no check that can match, by the rule a
 * strict run refuses it with ({@link declaresEnforcingCheck}): `builtin: "pattern"` with no string `pattern`, or a `builtin`
 * Omega does not know. `builtin: "pattern"` with a `pattern` that does not compile is an error too: the run would throw on it.
 */
function guardrailNodeCheckErrors(blueprint: AgentBlueprint, nodes: readonly AgentBlueprintNode[]): AgentBuildIssue[] {
  return nodes.flatMap((node): AgentBuildIssue[] => {
    const { builtin, pattern } = configOf(node);
    const guardrail = guardrailFromNode(node);
    if (builtin === undefined || guardrail?.severity !== "block") return [];
    const error = (field: string, text: string): AgentBuildIssue[] => [
      { severity: "error", path: `$.nodes[${blueprint.nodes.indexOf(node)}].config.${field}`, message: `Block guardrail "${guardrail.id}" (node "${node.id}") ${text}`, nodeId: node.id }
    ];
    try {
      if (declaresEnforcingCheck(guardrail)) return [];
    } catch (thrown) {
      return error("pattern", `has a pattern that does not compile: ${thrown instanceof Error ? thrown.message : String(thrown)}.`);
    }
    return builtin === "pattern"
      ? error("pattern", `checks nothing: builtin "pattern" needs a string pattern, and ${pattern === undefined ? "it has none" : `its pattern is ${JSON.stringify(pattern)}`}.`)
      : error("builtin", `checks nothing: Omega does not know builtin ${JSON.stringify(builtin)}; use "secrets", "pii" or "pattern".`);
  });
}

// PPOLL-SANDBOX's own-field read of containerWorkspaceRoot (port 4cd). Imported last (imports are hoisted) so the lines
// above keep the numbers the docs cite.
import { ownField } from "./own-fields.js";

// The first-run checklist never lets a ready local sandbox read as read-confined. Last, like the import above, so the
// lines above keep the numbers the docs cite.
import { SANDBOX_DEFAULT_HOME_SECRET_PATHS } from "./sandbox-shell-confinement.js";
const LOCAL_SHELL_READS_NOTE =
  "A local sandbox's shell commands can read files outside the workspace: only macOS shell confinement denies the home directory's credential stores " +
  `(${SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((entry) => `~/${entry}`).join(", ")}).`;
