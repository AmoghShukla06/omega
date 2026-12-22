import { nowIso } from "./id.js";
import { markCoreRefusal } from "./refusal-provenance.js";
import type { ProviderRegistry } from "./models.js";
import type { SkillRegistry } from "./skills.js";
import type { ToolRegistry } from "./tools.js";
import type {
  AgentId,
  AgentSpec,
  JsonObject,
  JsonValue,
  LearningPolicy,
  MemoryPolicy,
  Modality,
  SandboxPolicy,
  SkillName,
  ToolAnnotations,
  ToolAuthRequirement,
  ToolDefinition,
  ToolName,
  ToolPermissionRequirement,
  ToolRiskLevel
} from "./types.js";

export type AgentContractStatus = "ready" | "degraded" | "blocked";
export type AgentContractIssueSeverity = "info" | "warning" | "error";
export type AgentContractCapabilityKind = "tool" | "skill" | "handoff";
export type AgentContractCapabilityStatus = "declared" | "resolved" | "missing";

export interface AgentContractIssue {
  readonly severity: AgentContractIssueSeverity;
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface AgentContractCapability {
  readonly kind: AgentContractCapabilityKind;
  readonly id: string;
  readonly status: AgentContractCapabilityStatus;
  readonly risk?: ToolRiskLevel | undefined;
  readonly requiresApproval?: boolean | undefined;
  readonly permissions?: readonly ToolPermissionRequirement[] | undefined;
  readonly auth?: readonly ToolAuthRequirement[] | undefined;
  readonly evidenceRequired?: boolean | undefined;
  readonly dataClasses?: readonly string[] | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentContractModel {
  readonly id: string;
  readonly status: "declared" | "resolved" | "missing";
  readonly supportedModalities?: readonly Modality[] | undefined;
  readonly declaredUnsupportedModalities?: readonly Modality[] | undefined;
}

export interface AgentContractMemory {
  readonly enabled: boolean;
  readonly scopes: readonly string[];
  readonly kinds: readonly string[];
  readonly sharedBlockIds: readonly string[];
  readonly topK?: number | undefined;
  readonly contextBudget?: number | undefined;
  readonly writesUserMessages: boolean;
  readonly writesAssistantMessages: boolean;
}

export interface AgentContractLearning {
  readonly mode: LearningPolicy["mode"];
  readonly minConfidence?: number | undefined;
  readonly promoteAfter?: number | undefined;
  readonly scopes: readonly string[];
  readonly reviewRequiredFor: readonly string[];
}

export interface AgentContractSandbox {
  readonly mode: SandboxPolicy["mode"] | "unspecified";
  readonly network?: SandboxPolicy["network"] | undefined;
  readonly root?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly inheritEnv?: boolean | undefined;
  readonly envKeys?: readonly string[] | undefined;
  readonly secretEnv?: readonly string[] | undefined;
  readonly commandAllowlist?: readonly string[] | undefined;
  readonly trustedCommandLines?: readonly string[] | undefined;
  readonly commandDenylist?: readonly string[] | undefined;
}

export interface AgentContractPermissions {
  readonly maxRisk: ToolRiskLevel | "none";
  readonly approvalRequiredTools: readonly ToolName[];
  readonly permissionRequirements: readonly ToolPermissionRequirement[];
  readonly authRequirements: readonly ToolAuthRequirement[];
  readonly evidenceRequiredTools: readonly ToolName[];
  readonly dataClasses: readonly string[];
}

export interface AgentContract {
  readonly id: string;
  readonly agentId: AgentId;
  readonly agentName: string;
  readonly version?: string | undefined;
  readonly fingerprint: string;
  readonly status: AgentContractStatus;
  readonly generatedAt: string;
  readonly model: AgentContractModel;
  readonly modalities: readonly Modality[];
  readonly tools: readonly AgentContractCapability[];
  readonly skills: readonly AgentContractCapability[];
  readonly handoffs: readonly AgentContractCapability[];
  readonly memory: AgentContractMemory;
  readonly learning: AgentContractLearning;
  readonly sandbox: AgentContractSandbox;
  readonly permissions: AgentContractPermissions;
  readonly issues: readonly AgentContractIssue[];
}

export interface AgentContractOptions {
  readonly providers?: ProviderRegistry | undefined;
  readonly tools?: ToolRegistry | undefined;
  readonly skills?: SkillRegistry | undefined;
  readonly agents?: readonly AgentSpec[] | undefined;
  readonly generatedAt?: string | undefined;
}

export type AgentContractPolicyStatus = "passed" | "warned" | "failed";

/** Accepts one contract-policy issue on purpose, with the reason recorded. */
export interface AgentContractPolicyWaiver {
  /** Issue code to waive. When absent, the waiver matches any code. */
  readonly code?: string | undefined;
  /**
   * JSON path of the issue to waive, for example `$.tools[0]`. When absent, the waiver matches any
   * path.
   */
  readonly path?: string | undefined;
  /** Why the issue is accepted. Recorded on the waived issue. */
  readonly reason: string;
  /** Who approved the waiver. Recorded, not checked. */
  readonly approvedBy?: string | undefined;
  /** ISO timestamp at which the waiver expires. */
  readonly expiresAt?: string | undefined;
}

/**
 * A release policy checked against an agent's contract: what the agent must have resolved, which risks
 * and sandbox modes it may use, and which issues are waived. `OmegaRuntimeOptions.contractPolicy`
 * checks it before every run, and `omega contract --policy` checks it from the CLI.
 *
 * Every contract error fails the policy. A field left unset adds no check.
 */
export interface AgentContractPolicy {
  /**
   * Policy id recorded on the result and in traces.
   *
   * @default "custom"
   */
  readonly id?: string | undefined;
  /** Human-readable policy name used in issue messages. When absent, the `id` is used. */
  readonly name?: string | undefined;
  /** Free-text description of the policy. Not interpreted. */
  readonly description?: string | undefined;
  /**
   * When `false`, every contract warning counts as an error and fails the policy. When unset or `true`,
   * warnings only mark the result `warned`.
   */
  readonly allowContractWarnings?: boolean | undefined;
  /** Fail unless the agent's model resolves to a registered provider. */
  readonly requireResolvedModel?: boolean | undefined;
  /** Fail unless every tool the agent names is registered, and none is a preview stub. */
  readonly requireResolvedTools?: boolean | undefined;
  /** Fail unless every skill the agent names is registered. */
  readonly requireResolvedSkills?: boolean | undefined;
  /** Fail unless every handoff target the agent names is a known agent. */
  readonly requireResolvedHandoffs?: boolean | undefined;
  /**
   * When `false`, fail if the agent declares a modality its model does not support. Unset allows it.
   */
  readonly allowUnsupportedModalities?: boolean | undefined;
  /** Sandbox modes the agent may use. Any other mode fails the policy. */
  readonly allowedSandboxModes?: readonly AgentContractSandbox["mode"][] | undefined;
  /**
   * Highest tool risk the agent may carry. A tool above it fails the policy; `none` allows no risky
   * tool at all.
   */
  readonly maxRisk?: ToolRiskLevel | "none" | undefined;
  /** Every tool at or above this risk must require approval, or the policy fails. */
  readonly requireApprovalAtOrAbove?: ToolRiskLevel | undefined;
  /** Every tool at or above this risk must capture evidence, or the policy fails. */
  readonly requireEvidenceAtOrAbove?: ToolRiskLevel | undefined;
  /** Contract issue codes that count as errors whatever their own severity. */
  readonly deniedIssueCodes?: readonly string[] | undefined;
  /** Data classes no tool of the agent may declare. Any match fails the policy. */
  readonly deniedDataClasses?: readonly string[] | undefined;
  /** Memory scopes the agent's memory policy must include. */
  readonly requiredMemoryScopes?: readonly string[] | undefined;
  /** Signal classes the agent's learning policy must list in `reviewRequiredFor`. */
  readonly requiredLearningReviewClasses?: readonly string[] | undefined;
  /**
   * Fail when the agent's sandbox runs commands (any mode other than `none`) without a non-empty
   * `commandAllowlist`.
   */
  readonly requireSandboxCommandAllowlist?: boolean | undefined;
  /**
   * Waivers for specific issues. A waiver matches by `code` and `path` (an omitted one matches any).
   * If set, `expiresAt` is the cutoff; an expired waiver does not match. A waived issue does not fail the policy
   * and appears in the result as `waived`. Missing models, tools, skills and handoff targets cannot be waived.
   */
  readonly waivers?: readonly AgentContractPolicyWaiver[] | undefined;
}

export interface AgentContractPolicyIssue {
  readonly severity: AgentContractIssueSeverity;
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly waived?: boolean | undefined;
  readonly waiverReason?: string | undefined;
  readonly waiverApprovedBy?: string | undefined;
}

export interface AgentContractPolicyResult {
  readonly id: string;
  readonly policyId: string;
  readonly policyName: string;
  readonly contractId: string;
  readonly contractFingerprint: string;
  readonly status: AgentContractPolicyStatus;
  readonly checkedAt: string;
  readonly policyFingerprint: string;
  readonly issues: readonly AgentContractPolicyIssue[];
  readonly effectiveIssues: readonly AgentContractPolicyIssue[];
}

export interface AgentContractVersion {
  readonly id: string;
  readonly agentId: AgentId;
  readonly contractId: string;
  readonly fingerprint: string;
  readonly capturedAt: string;
  readonly label?: string | undefined;
  readonly contract: AgentContract;
}

export type AgentContractChangeKind = "added" | "removed" | "changed";

export interface AgentContractChange {
  readonly kind: AgentContractChangeKind;
  readonly path: string;
  readonly previous?: JsonValue | undefined;
  readonly next?: JsonValue | undefined;
}

export interface AgentContractDiff {
  readonly fromContractId: string;
  readonly toContractId: string;
  readonly fromFingerprint: string;
  readonly toFingerprint: string;
  readonly changed: boolean;
  readonly changes: readonly AgentContractChange[];
}

export const OMEGA_AGENT_CONTRACT_POLICIES = {
  development: {
    id: "development",
    name: "Development Contract Policy",
    description: "Allow degraded authoring contracts while still surfacing blocked dependencies.",
    allowContractWarnings: true,
    allowUnsupportedModalities: true
  },
  release: {
    id: "release",
    name: "Release Contract Policy",
    description: "Require deployable dependencies, explicit isolation, and approval/evidence for risky tools.",
    allowContractWarnings: true,
    requireResolvedModel: true,
    requireResolvedTools: true,
    requireResolvedSkills: true,
    requireResolvedHandoffs: true,
    allowUnsupportedModalities: false,
    // 'remote' now runs (E2B, Daytona), but it needs a vendor key and a provider the host registered,
    // so this built-in policy still does not certify it: that is a release-policy decision for the owner.
    // A custom policy (parseAgentContractPolicy) may list 'remote' to allow it.
    allowedSandboxModes: ["local", "docker"],
    requireApprovalAtOrAbove: "high",
    requireEvidenceAtOrAbove: "high"
  },
  enterprise: {
    id: "enterprise",
    name: "Enterprise Contract Policy",
    description: "Hardened release policy for production agents with sandbox isolation and reviewable high-impact actions.",
    allowContractWarnings: false,
    requireResolvedModel: true,
    requireResolvedTools: true,
    requireResolvedSkills: true,
    requireResolvedHandoffs: true,
    allowUnsupportedModalities: false,
    allowedSandboxModes: ["docker"],
    maxRisk: "high",
    requireApprovalAtOrAbove: "medium",
    requireEvidenceAtOrAbove: "medium",
    requireSandboxCommandAllowlist: true,
    requiredLearningReviewClasses: ["safety", "procedure"]
  }
} as const satisfies Record<string, AgentContractPolicy>;

const KNOWN_AGENT_CONTRACT_POLICY_NAMES = Object.keys(OMEGA_AGENT_CONTRACT_POLICIES);
const AGENT_CONTRACT_POLICY_STRING_FIELDS = ["id", "name", "description"] as const;
const AGENT_CONTRACT_POLICY_BOOLEAN_FIELDS = [
  "allowContractWarnings",
  "requireResolvedModel",
  "requireResolvedTools",
  "requireResolvedSkills",
  "requireResolvedHandoffs",
  "allowUnsupportedModalities",
  "requireSandboxCommandAllowlist"
] as const;
const AGENT_CONTRACT_POLICY_STRING_ARRAY_FIELDS = [
  "deniedIssueCodes",
  "deniedDataClasses",
  "requiredMemoryScopes",
  "requiredLearningReviewClasses"
] as const;
const AGENT_CONTRACT_POLICY_FIELDS = new Set<string>([
  ...AGENT_CONTRACT_POLICY_STRING_FIELDS,
  ...AGENT_CONTRACT_POLICY_BOOLEAN_FIELDS,
  ...AGENT_CONTRACT_POLICY_STRING_ARRAY_FIELDS,
  "allowedSandboxModes",
  "maxRisk",
  "requireApprovalAtOrAbove",
  "requireEvidenceAtOrAbove",
  "waivers"
]);
const AGENT_CONTRACT_RISK_LEVELS = ["low", "medium", "high", "critical"] as const satisfies readonly ToolRiskLevel[];
const AGENT_CONTRACT_RISK_OR_NONE = ["none", ...AGENT_CONTRACT_RISK_LEVELS] as const satisfies readonly (ToolRiskLevel | "none")[];
const AGENT_CONTRACT_SANDBOX_MODES = ["unspecified", "none", "local", "docker", "remote"] as const satisfies readonly AgentContractSandbox["mode"][];

export function resolveAgentContractPolicy(name: string): AgentContractPolicy {
  const normalized = name.trim().toLowerCase();
  if (normalized === "strict") {
    return OMEGA_AGENT_CONTRACT_POLICIES.enterprise;
  }
  if (normalized in OMEGA_AGENT_CONTRACT_POLICIES) {
    return OMEGA_AGENT_CONTRACT_POLICIES[normalized as keyof typeof OMEGA_AGENT_CONTRACT_POLICIES];
  }
  throw new Error(`Unknown contract policy '${name}'. Use ${KNOWN_AGENT_CONTRACT_POLICY_NAMES.join(", ")} or strict.`);
}

export function parseAgentContractPolicy(value: unknown): AgentContractPolicy {
  if (typeof value === "string") {
    return resolveAgentContractPolicy(value);
  }
  if (!isPlainObject(value)) {
    throw new Error("Contract policy must be a known policy name or JSON object.");
  }

  for (const field of Object.keys(value)) {
    if (!AGENT_CONTRACT_POLICY_FIELDS.has(field)) {
      throw new Error(`Unknown contract policy field '${field}'.`);
    }
  }

  const policy: Record<string, unknown> = {};
  for (const field of AGENT_CONTRACT_POLICY_STRING_FIELDS) {
    if (value[field] === undefined) {
      continue;
    }
    if (typeof value[field] !== "string" || !value[field].trim()) {
      throw new Error(`Contract policy field '${field}' must be a non-empty string.`);
    }
    policy[field] = value[field];
  }
  for (const field of AGENT_CONTRACT_POLICY_BOOLEAN_FIELDS) {
    if (value[field] === undefined) {
      continue;
    }
    if (typeof value[field] !== "boolean") {
      throw new Error(`Contract policy field '${field}' must be a boolean.`);
    }
    policy[field] = value[field];
  }
  for (const field of AGENT_CONTRACT_POLICY_STRING_ARRAY_FIELDS) {
    if (value[field] === undefined) {
      continue;
    }
    policy[field] = parseStringArrayField(value[field], field);
  }
  if (value.allowedSandboxModes !== undefined) {
    policy.allowedSandboxModes = parseEnumArrayField(value.allowedSandboxModes, "allowedSandboxModes", AGENT_CONTRACT_SANDBOX_MODES);
  }
  if (value.maxRisk !== undefined) {
    policy.maxRisk = parseEnumField(value.maxRisk, "maxRisk", AGENT_CONTRACT_RISK_OR_NONE);
  }
  for (const field of ["requireApprovalAtOrAbove", "requireEvidenceAtOrAbove"] as const) {
    if (value[field] !== undefined) {
      policy[field] = parseEnumField(value[field], field, AGENT_CONTRACT_RISK_LEVELS);
    }
  }
  if (value.waivers !== undefined) {
    if (!Array.isArray(value.waivers)) {
      throw new Error("Contract policy field 'waivers' must be an array.");
    }
    policy.waivers = value.waivers.map((waiver, index) => parseAgentContractPolicyWaiver(waiver, index));
  }

  return policy as unknown as AgentContractPolicy;
}

export function createAgentContract(agent: AgentSpec, options: AgentContractOptions = {}): AgentContract {
  const issues: AgentContractIssue[] = [];
  const generatedAt = options.generatedAt ?? nowIso();
  const modalities = uniqueStrings(agent.modalities ?? ["text"]) as Modality[];
  const model = resolveModel(agent, modalities, options.providers, issues);
  const tools = resolveTools(agent.tools ?? [], options.tools, issues);
  const skills = resolveSkills(agent.skills ?? [], options.skills, issues);
  const handoffs = resolveHandoffs(agent.handoffs ?? [], options.agents, issues);
  const memory = normalizeMemory(agent.memory);
  const learning = normalizeLearning(agent.learning);
  const sandbox = normalizeSandbox(agent.sandbox, issues);
  const permissions = summarizePermissions(tools);

  if (!agent.tools?.length) {
    issues.push({
      severity: "warning",
      code: "tools.empty",
      path: "$.tools",
      message: "Agent declares no tools; serious agents should expose governed capabilities even if narrow."
    });
  }
  if (learning.mode === "automatic" && learning.reviewRequiredFor.length === 0) {
    issues.push({
      severity: "warning",
      code: "learning.automatic_without_review_classes",
      path: "$.learning.reviewRequiredFor",
      message: "Automatic learning should still declare review classes for safety-sensitive lessons."
    });
  }

  const status = contractStatus(issues);
  const contractWithoutFingerprint = {
    agentId: agent.id,
    agentName: agent.name,
    ...(agent.version !== undefined ? { version: agent.version } : {}),
    status,
    model,
    modalities,
    tools,
    skills,
    handoffs,
    memory,
    learning,
    sandbox,
    permissions,
    issues
  };
  const fingerprint = hashStable(contractWithoutFingerprint);

  return {
    id: `contract_${fingerprint.slice(0, 12)}`,
    agentId: agent.id,
    agentName: agent.name,
    ...(agent.version !== undefined ? { version: agent.version } : {}),
    fingerprint,
    status,
    generatedAt,
    model,
    modalities,
    tools,
    skills,
    handoffs,
    memory,
    learning,
    sandbox,
    permissions,
    issues
  };
}

export function assertAgentContractReady(contract: AgentContract): void {
  if (contract.status !== "blocked") {
    return;
  }
  const errors = contract.issues.filter((issue) => issue.severity === "error");
  throw markCoreRefusal(new Error(`Agent contract blocked:\n${errors.map((issue) => `${issue.path}: ${issue.message}`).join("\n")}`), "setup");
}

export function evaluateAgentContractPolicy(
  contract: AgentContract,
  policy: AgentContractPolicy = OMEGA_AGENT_CONTRACT_POLICIES.development,
  options: { readonly checkedAt?: string | undefined } = {}
): AgentContractPolicyResult {
  const checkedAt = options.checkedAt ?? nowIso();
  const policyId = policy.id ?? "custom";
  const policyName = policy.name ?? policyId;
  const issues: AgentContractPolicyIssue[] = [];

  for (const issue of contract.issues) {
    const severity =
      issue.severity === "error" ||
      policy.deniedIssueCodes?.includes(issue.code) ||
      (issue.severity === "warning" && policy.allowContractWarnings === false)
        ? "error"
        : issue.severity;
    issues.push(policyIssue(severity, issue.code, issue.path, issue.message));
  }

  if (contract.status === "blocked" && !issues.some((issue) => issue.severity === "error")) {
    issues.push(policyIssue("error", "contract.blocked", "$", "Contract is blocked by one or more dependency or configuration errors."));
  }
  if (policy.requireResolvedModel && contract.model.status !== "resolved") {
    issues.push(policyIssue("error", "policy.model_unresolved", "$.model", `Model '${contract.model.id}' must be resolved before this policy passes.`));
  }
  if (policy.requireResolvedTools) {
    for (const [index, tool] of contract.tools.entries()) {
      if (tool.status !== "resolved") {
        issues.push(policyIssue("error", "policy.tool_unresolved", `$.tools[${index}]`, `Tool '${tool.id}' must be resolved before this policy passes.`));
      }
      if (tool.metadata?.preview === true) {
        issues.push(policyIssue("error", "policy.tool_preview_stub", `$.tools[${index}]`, `Tool '${tool.id}' is a preview stub and must be replaced by a real registered tool before this policy passes.`));
      }
    }
  }
  if (policy.requireResolvedSkills) {
    for (const [index, skill] of contract.skills.entries()) {
      if (skill.status !== "resolved") {
        issues.push(policyIssue("error", "policy.skill_unresolved", `$.skills[${index}]`, `Skill '${skill.id}' must be resolved before this policy passes.`));
      }
    }
  }
  if (policy.requireResolvedHandoffs) {
    for (const [index, handoff] of contract.handoffs.entries()) {
      if (handoff.status !== "resolved") {
        issues.push(policyIssue("error", "policy.handoff_unresolved", `$.handoffs[${index}]`, `Handoff '${handoff.id}' must be resolved before this policy passes.`));
      }
    }
  }
  if (policy.allowUnsupportedModalities === false && contract.model.declaredUnsupportedModalities?.length) {
    issues.push(
      policyIssue(
        "error",
        "policy.unsupported_modalities",
        "$.modalities",
        `Declared modalities must be supported by the selected model: ${contract.model.declaredUnsupportedModalities.join(", ")}.`
      )
    );
  }
  if (policy.allowedSandboxModes && !policy.allowedSandboxModes.includes(contract.sandbox.mode)) {
    issues.push(
      policyIssue(
        "error",
        "policy.sandbox_mode_denied",
        "$.sandbox.mode",
        `Sandbox mode '${contract.sandbox.mode}' is not allowed by policy '${policyName}'.`
      )
    );
  }
  if (
    policy.requireSandboxCommandAllowlist &&
    contract.sandbox.mode !== "none" &&
    contract.sandbox.mode !== "unspecified" &&
    !(contract.sandbox.commandAllowlist?.length)
  ) {
    issues.push(
      policyIssue(
        "error",
        "policy.sandbox_command_allowlist_missing",
        "$.sandbox.commandAllowlist",
        `Sandbox mode '${contract.sandbox.mode}' must declare commandAllowlist before policy '${policyName}' passes.`
      )
    );
  }
  if (policy.maxRisk !== undefined && riskExceeds(contract.permissions.maxRisk, policy.maxRisk)) {
    issues.push(
      policyIssue(
        "error",
        "policy.risk_exceeds_max",
        "$.permissions.maxRisk",
        `Maximum tool risk '${contract.permissions.maxRisk}' exceeds policy maximum '${policy.maxRisk}'.`
      )
    );
  }
  if (policy.requireApprovalAtOrAbove !== undefined) {
    for (const tool of contract.tools.filter((capability) => capability.risk !== undefined && riskAtLeast(capability.risk, policy.requireApprovalAtOrAbove!) && !capability.requiresApproval)) {
      issues.push(
        policyIssue(
          "error",
          "policy.approval_missing",
          "$.tools",
          `Tool '${tool.id}' has ${tool.risk} risk and must require approval at or above ${policy.requireApprovalAtOrAbove}.`
        )
      );
    }
  }
  if (policy.requireEvidenceAtOrAbove !== undefined) {
    for (const tool of contract.tools.filter((capability) => capability.risk !== undefined && riskAtLeast(capability.risk, policy.requireEvidenceAtOrAbove!) && !capability.evidenceRequired)) {
      issues.push(
        policyIssue(
          "error",
          "policy.evidence_missing",
          "$.tools",
          `Tool '${tool.id}' has ${tool.risk} risk and must capture evidence at or above ${policy.requireEvidenceAtOrAbove}.`
        )
      );
    }
  }
  if (policy.deniedDataClasses?.length) {
    const denied = contract.permissions.dataClasses.filter((dataClass) => policy.deniedDataClasses?.includes(dataClass));
    if (denied.length) {
      issues.push(policyIssue("error", "policy.data_class_denied", "$.permissions.dataClasses", `Denied data classes are present: ${denied.join(", ")}.`));
    }
  }
  for (const scope of policy.requiredMemoryScopes ?? []) {
    if (!contract.memory.scopes.includes(scope)) {
      issues.push(policyIssue("error", "policy.memory_scope_missing", "$.memory.scopes", `Required memory scope '${scope}' is missing.`));
    }
  }
  for (const reviewClass of policy.requiredLearningReviewClasses ?? []) {
    if (!contract.learning.reviewRequiredFor.includes(reviewClass)) {
      issues.push(policyIssue("error", "policy.learning_review_missing", "$.learning.reviewRequiredFor", `Required learning review class '${reviewClass}' is missing.`));
    }
  }

  const waived = issues.map((issue) => applyPolicyWaiver(issue, policy.waivers ?? [], checkedAt));
  const effectiveIssues = waived.filter((issue) => !issue.waived);
  const status: AgentContractPolicyStatus = effectiveIssues.some((issue) => issue.severity === "error")
    ? "failed"
    : effectiveIssues.some((issue) => issue.severity === "warning")
      ? "warned"
      : "passed";
  const policyFingerprint = hashStable({
    ...policy,
    waivers: policy.waivers?.map((waiver) => ({
      code: waiver.code,
      path: waiver.path,
      reason: waiver.reason,
      approvedBy: waiver.approvedBy,
      expiresAt: waiver.expiresAt
    }))
  });

  return {
    id: `contract_policy_${hashStable({ contract: contract.fingerprint, policy: policyFingerprint, status, issues: waived }).slice(0, 12)}`,
    policyId,
    policyName,
    contractId: contract.id,
    contractFingerprint: contract.fingerprint,
    status,
    checkedAt,
    policyFingerprint,
    issues: waived,
    effectiveIssues
  };
}

export function assertAgentContractPolicy(result: AgentContractPolicyResult): void {
  if (result.status !== "failed") {
    return;
  }
  const errors = result.effectiveIssues.filter((issue) => issue.severity === "error");
  throw markCoreRefusal(new Error(
    `Agent contract policy '${result.policyId}' failed:\n${errors.map((issue) => `${issue.code} ${issue.path}: ${issue.message}`).join("\n")}`
  ), "policy");
}

export function createAgentContractVersion(
  contract: AgentContract,
  options: { readonly capturedAt?: string | undefined; readonly label?: string | undefined } = {}
): AgentContractVersion {
  const capturedAt = options.capturedAt ?? nowIso();
  const label = options.label ?? contract.version;
  return {
    id: `acv_${hashStable({ agentId: contract.agentId, fingerprint: contract.fingerprint, capturedAt, label }).slice(0, 12)}`,
    agentId: contract.agentId,
    contractId: contract.id,
    fingerprint: contract.fingerprint,
    capturedAt,
    ...(label !== undefined ? { label } : {}),
    contract: cloneContract(contract)
  };
}

export function diffAgentContracts(
  previous: AgentContract | AgentContractVersion,
  next: AgentContract | AgentContractVersion
): AgentContractDiff {
  const left = contractFromVersion(previous);
  const right = contractFromVersion(next);
  const changes = diffStableJson(contractComparable(left), contractComparable(right), "$");
  return {
    fromContractId: left.id,
    toContractId: right.id,
    fromFingerprint: left.fingerprint,
    toFingerprint: right.fingerprint,
    changed: changes.length > 0,
    changes
  };
}

export function summarizeAgentContract(contract: AgentContract): JsonObject {
  return JSON.parse(JSON.stringify(contract)) as JsonObject;
}

export function summarizeAgentContractPolicyResult(result: AgentContractPolicyResult): JsonObject {
  return JSON.parse(JSON.stringify(result)) as JsonObject;
}

export function summarizeAgentContractVersion(version: AgentContractVersion): JsonObject {
  return JSON.parse(JSON.stringify(version)) as JsonObject;
}

export function summarizeAgentContractDiff(diff: AgentContractDiff): JsonObject {
  return JSON.parse(JSON.stringify(diff)) as JsonObject;
}

export function formatAgentContract(contract: AgentContract): string {
  return [
    `Omega agent contract: ${contract.status}`,
    `Agent: ${contract.agentId} (${contract.agentName})`,
    `Contract: ${contract.id}`,
    `Fingerprint: ${contract.fingerprint}`,
    `Model: ${contract.model.id} (${contract.model.status})`,
    `Modalities: ${contract.modalities.join(", ")}`,
    `Tools: ${contract.tools.length ? contract.tools.map((tool) => `${tool.id}:${tool.status}`).join(", ") : "none"}`,
    `Skills: ${contract.skills.length ? contract.skills.map((skill) => `${skill.id}:${skill.status}`).join(", ") : "none"}`,
    `Handoffs: ${contract.handoffs.length ? contract.handoffs.map((handoff) => `${handoff.id}:${handoff.status}`).join(", ") : "none"}`,
    `Memory: ${contract.memory.enabled ? `on (${contract.memory.scopes.join(", ")})` : "off"}`,
    `Learning: ${contract.learning.mode}`,
    `Sandbox: ${contract.sandbox.mode}${contract.sandbox.network ? `/${contract.sandbox.network}` : ""}`,
    contract.sandbox.commandAllowlist?.length ? `Sandbox commands: ${contract.sandbox.commandAllowlist.join(", ")}` : undefined,
    contract.sandbox.secretEnv?.length ? `Sandbox secret env: ${contract.sandbox.secretEnv.join(", ")}` : undefined,
    `Risk: ${contract.permissions.maxRisk}`,
    contract.permissions.approvalRequiredTools.length
      ? `Approval tools: ${contract.permissions.approvalRequiredTools.join(", ")}`
      : undefined,
    ...contract.issues.map((issue) => `- ${issue.severity.toUpperCase()} ${issue.code} ${issue.path}: ${issue.message}`)
  ].filter((line): line is string => line !== undefined).join("\n");
}

export function formatAgentContractPolicyResult(result: AgentContractPolicyResult): string {
  return [
    `Omega contract policy: ${result.status}`,
    `Policy: ${result.policyId} (${result.policyName})`,
    `Contract: ${result.contractId}`,
    `Policy fingerprint: ${result.policyFingerprint}`,
    ...result.issues.map((issue) => {
      const prefix = issue.waived ? "WAIVED" : issue.severity.toUpperCase();
      return `- ${prefix} ${issue.code} ${issue.path}: ${issue.message}${issue.waiverReason ? ` (${issue.waiverReason})` : ""}`;
    })
  ].join("\n");
}

function parseStringArrayField(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim())) {
    throw new Error(`Contract policy field '${field}' must be an array of non-empty strings.`);
  }
  return uniqueStrings(value);
}

function parseEnumField<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error(`Contract policy field '${field}' must be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

function parseEnumArrayField<T extends string>(value: unknown, field: string, allowed: readonly T[]): readonly T[] {
  if (!Array.isArray(value)) {
    throw new Error(`Contract policy field '${field}' must be an array.`);
  }
  return uniqueBy(value.map((item) => parseEnumField(item, field, allowed)), (item) => item);
}

function parseAgentContractPolicyWaiver(value: unknown, index: number): AgentContractPolicyWaiver {
  if (!isPlainObject(value)) {
    throw new Error(`Contract policy waiver at index ${index} must be an object.`);
  }
  for (const field of Object.keys(value)) {
    if (!["code", "path", "reason", "approvedBy", "expiresAt"].includes(field)) {
      throw new Error(`Unknown contract policy waiver field '${field}' at index ${index}.`);
    }
  }
  if (typeof value.reason !== "string" || !value.reason.trim()) {
    throw new Error(`Contract policy waiver at index ${index} must include a non-empty reason.`);
  }
  if (value.code === undefined && value.path === undefined) {
    throw new Error(`Contract policy waiver at index ${index} must include code or path so the waiver cannot silence unrelated findings.`);
  }

  const waiver: Record<string, unknown> = { reason: value.reason };
  for (const field of ["code", "path", "approvedBy", "expiresAt"] as const) {
    if (value[field] === undefined) {
      continue;
    }
    if (typeof value[field] !== "string" || !value[field].trim()) {
      throw new Error(`Contract policy waiver field '${field}' at index ${index} must be a non-empty string.`);
    }
    waiver[field] = value[field];
  }
  if (typeof waiver.expiresAt === "string" && Number.isNaN(Date.parse(waiver.expiresAt))) {
    throw new Error(`Contract policy waiver field 'expiresAt' at index ${index} must be a valid date-time string.`);
  }
  return waiver as unknown as AgentContractPolicyWaiver;
}

function policyIssue(
  severity: AgentContractIssueSeverity,
  code: string,
  path: string,
  message: string
): AgentContractPolicyIssue {
  return { severity, code, path, message };
}

function applyPolicyWaiver(
  issue: AgentContractPolicyIssue,
  waivers: readonly AgentContractPolicyWaiver[],
  checkedAt: string
): AgentContractPolicyIssue {
  const dependencyError =
    issue.severity === "error" &&
    (issue.code.startsWith("model.") ||
      issue.code.startsWith("tool.missing") ||
      issue.code.startsWith("skill.missing") ||
      issue.code.startsWith("handoff.missing") ||
      issue.code === "policy.model_unresolved" ||
      issue.code === "policy.tool_unresolved" ||
      issue.code === "policy.skill_unresolved" ||
      issue.code === "policy.handoff_unresolved");
  if (dependencyError) {
    return issue;
  }
  const waiver = waivers.find((candidate) => waiverMatchesIssue(candidate, issue, checkedAt));
  if (!waiver) {
    return issue;
  }
  return {
    ...issue,
    waived: true,
    waiverReason: waiver.reason,
    ...(waiver.approvedBy !== undefined ? { waiverApprovedBy: waiver.approvedBy } : {})
  };
}

function waiverMatchesIssue(waiver: AgentContractPolicyWaiver, issue: AgentContractPolicyIssue, checkedAt: string): boolean {
  if (waiver.expiresAt !== undefined && policyWaiverExpired(waiver.expiresAt, checkedAt)) {
    return false;
  }
  const codeMatches = waiver.code === undefined || waiver.code === issue.code;
  const pathMatches = waiver.path === undefined || waiver.path === issue.path;
  return codeMatches && pathMatches;
}

function policyWaiverExpired(expiresAt: string, checkedAt: string): boolean {
  const expires = Date.parse(expiresAt);
  const checked = Date.parse(checkedAt);
  if (Number.isFinite(expires) && Number.isFinite(checked)) {
    return expires <= checked;
  }
  return expiresAt <= checkedAt;
}

function riskAtLeast(risk: ToolRiskLevel, threshold: ToolRiskLevel): boolean {
  return riskRank(risk) >= riskRank(threshold);
}

function riskExceeds(risk: ToolRiskLevel | "none", maxAllowed: ToolRiskLevel | "none"): boolean {
  return riskRankWithNone(risk) > riskRankWithNone(maxAllowed);
}

function riskRankWithNone(risk: ToolRiskLevel | "none"): number {
  return risk === "none" ? 0 : riskRank(risk);
}

function cloneContract(contract: AgentContract): AgentContract {
  return JSON.parse(JSON.stringify(contract)) as AgentContract;
}

function contractFromVersion(value: AgentContract | AgentContractVersion): AgentContract {
  return "contract" in value ? value.contract : value;
}

function contractComparable(contract: AgentContract): JsonObject {
  const { generatedAt: _generatedAt, ...rest } = contract;
  return summarizeAgentContract(rest as AgentContract);
}

function diffStableJson(previous: JsonValue, next: JsonValue, path: string): AgentContractChange[] {
  if (stableStringify(previous) === stableStringify(next)) {
    return [];
  }
  if (Array.isArray(previous) && Array.isArray(next)) {
    return diffStableArrays(previous, next, path);
  }
  if (Array.isArray(previous) || Array.isArray(next) || !isPlainObject(previous) || !isPlainObject(next)) {
    if (previous === undefined) {
      return [{ kind: "added", path, next }];
    }
    if (next === undefined) {
      return [{ kind: "removed", path, previous }];
    }
    return [{ kind: "changed", path, previous, next }];
  }

  const previousObject = previous as Record<string, JsonValue>;
  const nextObject = next as Record<string, JsonValue>;
  const keys = Array.from(new Set([...Object.keys(previousObject), ...Object.keys(nextObject)])).sort();
  return keys.flatMap((key) => {
    const childPath = `${path}.${key}`;
    if (!(key in previousObject)) {
      return [{ kind: "added" as const, path: childPath, next: nextObject[key] }];
    }
    if (!(key in nextObject)) {
      return [{ kind: "removed" as const, path: childPath, previous: previousObject[key] }];
    }
    return diffStableJson(previousObject[key]!, nextObject[key]!, childPath);
  });
}

function diffStableArrays(previous: readonly JsonValue[], next: readonly JsonValue[], path: string): AgentContractChange[] {
  if (canDiffArrayByIdentity(previous) && canDiffArrayByIdentity(next)) {
    const previousMap = identityMap(previous);
    const nextMap = identityMap(next);
    const keys = Array.from(new Set([...previousMap.keys(), ...nextMap.keys()])).sort();
    return keys.flatMap((key) => {
      const previousValue = previousMap.get(key);
      const nextValue = nextMap.get(key);
      const childPath = `${path}[${JSON.stringify(key)}]`;
      if (previousValue === undefined) {
        return [{ kind: "added" as const, path: childPath, next: nextValue }];
      }
      if (nextValue === undefined) {
        return [{ kind: "removed" as const, path: childPath, previous: previousValue }];
      }
      return diffStableJson(previousValue, nextValue, childPath);
    });
  }

  const length = Math.max(previous.length, next.length);
  const changes: AgentContractChange[] = [];
  for (let index = 0; index < length; index += 1) {
    if (index >= previous.length) {
      changes.push({ kind: "added", path: `${path}[${index}]`, next: next[index] });
      continue;
    }
    if (index >= next.length) {
      changes.push({ kind: "removed", path: `${path}[${index}]`, previous: previous[index] });
      continue;
    }
    changes.push(...diffStableJson(previous[index]!, next[index]!, `${path}[${index}]`));
  }
  return changes;
}

function canDiffArrayByIdentity(values: readonly JsonValue[]): boolean {
  return values.every((value) => isPlainObject(value) && typeof identityKey(value) === "string");
}

function identityMap(values: readonly JsonValue[]): Map<string, JsonValue> {
  return new Map(values.map((value) => [identityKey(value as JsonObject)!, value]));
}

function identityKey(value: JsonObject): string | undefined {
  const id = value.id;
  if (typeof id === "string") {
    return id;
  }
  const code = value.code;
  const issuePath = value.path;
  const message = value.message;
  if (typeof code === "string" && typeof issuePath === "string") {
    return `${code}:${issuePath}:${typeof message === "string" ? message : ""}`;
  }
  return undefined;
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveModel(
  agent: AgentSpec,
  modalities: readonly Modality[],
  providers: ProviderRegistry | undefined,
  issues: AgentContractIssue[]
): AgentContractModel {
  if (!providers) {
    return { id: agent.model, status: "declared" };
  }

  try {
    const provider = providers.get(agent.model);
    const supported = [...provider.supports];
    const unsupported = modalities.filter((modality) => !supported.includes(modality));
    if (unsupported.length) {
      issues.push({
        severity: "warning",
        code: "model.declared_modalities_unsupported",
        path: "$.modalities",
        message: `Model provider ${provider.id} does not advertise declared modalities: ${unsupported.join(", ")}. Runtime input may still be valid if it only uses supported parts.`
      });
    }
    return {
      id: agent.model,
      status: "resolved",
      supportedModalities: supported,
      ...(unsupported.length ? { declaredUnsupportedModalities: unsupported } : {})
    };
  } catch {
    issues.push({
      severity: "error",
      code: "model.missing_provider",
      path: "$.model",
      message: `No provider is registered for model '${agent.model}'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.`
    });
    return { id: agent.model, status: "missing" };
  }
}

function resolveTools(
  names: readonly ToolName[],
  registry: ToolRegistry | undefined,
  issues: AgentContractIssue[]
): AgentContractCapability[] {
  return uniqueStrings(names).map((name, index) => {
    const tool = registry?.get(name);
    if (registry && !tool) {
      issues.push({
        severity: "error",
        code: "tool.missing",
        path: `$.tools[${index}]`,
        message: `No tool is registered for '${name}'.`
      });
    }
    return toolCapability(name, tool, registry !== undefined);
  });
}

function resolveSkills(
  names: readonly SkillName[],
  registry: SkillRegistry | undefined,
  issues: AgentContractIssue[]
): AgentContractCapability[] {
  return uniqueStrings(names).map((name, index) => {
    const skill = registry?.get(name);
    if (registry && !skill) {
      issues.push({
        severity: "error",
        code: "skill.missing",
        path: `$.skills[${index}]`,
        message: `No skill is registered for '${name}'.`
      });
    }
    return {
      kind: "skill",
      id: name,
      status: registry ? (skill ? "resolved" : "missing") : "declared"
    };
  });
}

function resolveHandoffs(
  ids: readonly AgentId[],
  agents: readonly AgentSpec[] | undefined,
  issues: AgentContractIssue[]
): AgentContractCapability[] {
  const available = agents ? new Set(agents.map((agent) => agent.id)) : undefined;
  return uniqueStrings(ids).map((id, index) => {
    if (available && !available.has(id)) {
      issues.push({
        severity: "error",
        code: "handoff.missing_agent",
        path: `$.handoffs[${index}]`,
        message: `No handoff target agent is available for '${id}'.`
      });
    }
    return {
      kind: "handoff",
      id,
      status: available ? (available.has(id) ? "resolved" : "missing") : "declared"
    };
  });
}

function toolCapability(name: ToolName, tool: ToolDefinition | undefined, verified: boolean): AgentContractCapability {
  const annotations = tool?.annotations;
  return {
    kind: "tool",
    id: name,
    status: verified ? (tool ? "resolved" : "missing") : "declared",
    ...(annotations?.risk !== undefined ? { risk: annotations.risk } : {}),
    ...(annotations !== undefined ? { requiresApproval: toolRequiresApproval(annotations) } : {}),
    ...(annotations?.permissions !== undefined ? { permissions: annotations.permissions } : {}),
    ...(annotations?.auth !== undefined ? { auth: annotations.auth } : {}),
    ...(annotations?.evidence?.required !== undefined ? { evidenceRequired: annotations.evidence.required } : {}),
    ...(annotations?.dataClasses !== undefined ? { dataClasses: annotations.dataClasses } : {}),
    ...(annotations?.metadata !== undefined ? { metadata: annotations.metadata } : {})
  };
}

function summarizePermissions(tools: readonly AgentContractCapability[]): AgentContractPermissions {
  const approvalRequiredTools = tools.filter((tool) => tool.requiresApproval).map((tool) => tool.id);
  const permissionRequirements = uniqueBy(
    tools.flatMap((tool) => tool.permissions ?? []),
    (permission) => permission.id
  );
  const authRequirements = uniqueBy(
    tools.flatMap((tool) => tool.auth ?? []),
    (auth) => stableStringify(auth)
  );
  const evidenceRequiredTools = tools.filter((tool) => tool.evidenceRequired).map((tool) => tool.id);
  const dataClasses = uniqueStrings(tools.flatMap((tool) => tool.dataClasses ?? []));
  const risks = tools.map((tool) => tool.risk).filter((risk): risk is ToolRiskLevel => risk !== undefined);

  return {
    maxRisk: maxRisk(risks) ?? "none",
    approvalRequiredTools,
    permissionRequirements,
    authRequirements,
    evidenceRequiredTools,
    dataClasses
  };
}

function normalizeMemory(policy: MemoryPolicy | undefined): AgentContractMemory {
  return {
    enabled: policy?.enabled ?? false,
    scopes: uniqueStrings(policy?.scopes ?? []),
    kinds: uniqueStrings(policy?.kinds ?? []),
    sharedBlockIds: uniqueStrings(policy?.sharedBlockIds ?? []),
    ...(policy?.topK !== undefined ? { topK: policy.topK } : {}),
    ...(policy?.contextBudget !== undefined ? { contextBudget: policy.contextBudget } : {}),
    writesUserMessages: policy?.writeUserMessages ?? false,
    writesAssistantMessages: policy?.writeAssistantMessages ?? false
  };
}

function normalizeLearning(policy: LearningPolicy | undefined): AgentContractLearning {
  return {
    mode: policy?.mode ?? "candidate",
    ...(policy?.minConfidence !== undefined ? { minConfidence: policy.minConfidence } : {}),
    ...(policy?.promoteAfter !== undefined ? { promoteAfter: policy.promoteAfter } : {}),
    scopes: uniqueStrings(policy?.scopes ?? ["agent"]),
    reviewRequiredFor: uniqueStrings(policy?.reviewRequiredFor ?? ["safety", "procedure"])
  };
}

function normalizeSandbox(policy: SandboxPolicy | undefined, issues: AgentContractIssue[]): AgentContractSandbox {
  if (!policy) {
    issues.push({
      severity: "warning",
      code: "sandbox.unspecified",
      path: "$.sandbox",
      message: "Agent has no sandbox policy; portable runtimes should declare isolation explicitly."
    });
    return { mode: "unspecified" };
  }
  if (policy.mode === "none") {
    issues.push({
      severity: "warning",
      code: "sandbox.none",
      path: "$.sandbox.mode",
      message: "Agent runs without sandbox isolation."
    });
  }
  if (policy.mode === "docker" && !policy.image) {
    issues.push({
      severity: "error",
      code: "sandbox.docker_missing_image",
      path: "$.sandbox.image",
      message: "Docker sandbox mode requires an image."
    });
  }
  if ((policy.mode === "docker" || policy.mode === "local") && !policy.root) {
    issues.push({
      severity: "warning",
      code: "sandbox.missing_root",
      path: "$.sandbox.root",
      message: `${policy.mode} sandbox should declare a root for reproducible execution.`
    });
  }
  return {
    mode: policy.mode,
    ...(policy.network !== undefined ? { network: policy.network } : {}),
    ...(policy.root !== undefined ? { root: policy.root } : {}),
    ...(policy.timeoutMs !== undefined ? { timeoutMs: policy.timeoutMs } : {}),
    ...(policy.inheritEnv !== undefined ? { inheritEnv: policy.inheritEnv } : {}),
    ...(policy.env !== undefined ? { envKeys: uniqueStrings(Object.keys(policy.env)) } : {}),
    ...(policy.secretEnv !== undefined ? { secretEnv: uniqueStrings(policy.secretEnv) } : {}),
    ...(policy.commandAllowlist !== undefined ? { commandAllowlist: uniqueStrings(policy.commandAllowlist) } : {}),
    ...(policy.trustedCommandLines !== undefined ? { trustedCommandLines: uniqueStrings(policy.trustedCommandLines) } : {}),
    ...(policy.commandDenylist !== undefined ? { commandDenylist: uniqueStrings(policy.commandDenylist) } : {})
  };
}

function toolRequiresApproval(annotations: ToolAnnotations): boolean {
  if (annotations.approval?.mode === "never") {
    return false;
  }
  return annotations.approval?.mode === "always" || annotations.approval?.mode === "on-risk" || Boolean(annotations.destructive);
}

function contractStatus(issues: readonly AgentContractIssue[]): AgentContractStatus {
  if (issues.some((issue) => issue.severity === "error")) {
    return "blocked";
  }
  if (issues.some((issue) => issue.severity === "warning")) {
    return "degraded";
  }
  return "ready";
}

function maxRisk(risks: readonly ToolRiskLevel[]): ToolRiskLevel | undefined {
  return [...risks].sort((a, b) => riskRank(b) - riskRank(a))[0];
}

function riskRank(risk: ToolRiskLevel): number {
  switch (risk) {
    case "low":
      return 1;
    case "medium":
      return 2;
    case "high":
      return 3;
    case "critical":
      return 4;
  }
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

function uniqueBy<T>(values: readonly T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const value of values) {
    const itemKey = key(value);
    if (seen.has(itemKey)) {
      continue;
    }
    seen.add(itemKey);
    result.push(value);
  }
  return result;
}

function hashStable(value: unknown): string {
  return stableHash(stableStringify(value));
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stableJson(value));
}

function stableJson(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(stableJson);
  }
  if (typeof value === "object") {
    const input = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(input)
        .filter((key) => input[key] !== undefined)
        .sort()
        .map((key) => [key, stableJson(input[key])])
    );
  }
  return String(value);
}

function stableHash(value: string): string {
  let h0 = 0x811c9dc5;
  let h1 = 0x9e3779b1;
  let h2 = 0x85ebca77;
  let h3 = 0xc2b2ae3d;
  let h4 = 0x27d4eb2f;
  let h5 = 0x165667b1;
  let h6 = 0xd3a2646c;
  let h7 = 0xfd7046c5;
  // Preserve the eight seeded FNV-1a hashes, sharing only the UTF-16 character read.
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    h0 = Math.imul(h0 ^ code, 0x01000193) >>> 0;
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x01000193) >>> 0;
    h3 = Math.imul(h3 ^ code, 0x01000193) >>> 0;
    h4 = Math.imul(h4 ^ code, 0x01000193) >>> 0;
    h5 = Math.imul(h5 ^ code, 0x01000193) >>> 0;
    h6 = Math.imul(h6 ^ code, 0x01000193) >>> 0;
    h7 = Math.imul(h7 ^ code, 0x01000193) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((hash) => hash.toString(16).padStart(8, "0")).join("");
}
