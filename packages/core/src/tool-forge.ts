/**
 * `omega-tool-forge/v0` — Tool synthesis + improvement governance.
 *
 * Human tool-makers do two things static agent frameworks cannot: (1) they CREATE tools on the fly
 * when none exist for a task, and (2) they INCREMENTALLY IMPROVE tools over time. This module
 * provides the governed, deterministic orchestration layer for both.
 *
 * ## Governance invariants (fail-closed)
 *
 * - Every synthesized tool is a PROPOSAL (`status:"proposed"`, `applied:false`). A proposal is
 *   NEVER auto-trusted — it requires sandbox execution + skill-artifact verification before use.
 * - An unsigned / unscanned / unverified proposed tool is NOT usable. The module makes this
 *   explicit via `verified:false` on the proposal; the caller must pass it through the
 *   skill-artifact + sandbox supply chain before treating it as trusted.
 * - A well-performing tool produces NO improvement proposal (stability is not churned away).
 * - Codegen is an INJECTED port (a real model or codegen system injects; default = a deterministic
 *   stub). Core holds no model calls.
 * - Pure + deterministic: identical inputs → identical proposals (no Math.random, no Date.now,
 *   no I/O). Default-OFF: nothing in the existing runtime constructs this module.
 *
 * ## Wiring
 *
 * ```ts
 * // Default (deterministic stub) — suitable for testing + offline evaluation:
 * const proposal = proposeToolForGap({ capability: "parse_csv", reason: "no CSV parser exists" });
 *
 * // Real codegen injected:
 * const proposal = proposeToolForGap(gap, { codegenPort: myLlmCodegen });
 *
 * // Improvement:
 * const improvement = proposeToolImprovement(usageStats);
 * if (improvement !== null) { /* pass through supply chain *\/ }
 * ```
 */

import type { JsonObject } from "./types.js";

export const OMEGA_TOOL_FORGE_PROTOCOL = "omega-tool-forge/v0" as const;

// ---------------------------------------------------------------------------
// Capability-gap input
// ---------------------------------------------------------------------------

/**
 * A capability gap: the task requires `capability` but no existing tool provides it.
 * `reason` is the human/agent-readable explanation of WHY no existing tool covers it.
 * `taskContext` is optional structured context (task name, inputs, constraints) that
 * informs the codegen port.
 */
export interface ToolCapabilityGap {
  /** The capability name the agent tried to find a tool for and could not. */
  readonly capability: string;
  /** Why no existing tool covers this gap (for audit + codegen guidance). */
  readonly reason: string;
  /** Optional structured task context forwarded to the codegen port. */
  readonly taskContext?: JsonObject;
}

// ---------------------------------------------------------------------------
// Tool usage stats (for improvement proposals)
// ---------------------------------------------------------------------------

/**
 * Empirical usage statistics for an existing tool, derived from execution traces.
 * Used by `proposeToolImprovement` to decide whether to propose an improvement.
 */
export interface ToolUsageStats {
  /** The canonical tool name. */
  readonly toolName: string;
  /** The tool version the stats describe (e.g. "1.0.0", "2.1.0"). */
  readonly version: string;
  /**
   * Success rate in [0, 1]. A rate at or above `improvementThreshold` (default 0.85)
   * is considered "well-performing" — no improvement is proposed.
   */
  readonly successRate: number;
  /**
   * Error pattern frequency map: errorType → count. Used to characterize failure modes
   * and inform the improvement codegen port.
   */
  readonly errorPatterns: Readonly<Record<string, number>>;
  /** Median execution latency in milliseconds (optional; used for latency-regressed tools). */
  readonly medianLatencyMs?: number;
  /**
   * The rollback ref: the prior version this tool evolved from (used to wire genealogy).
   * Absent for tools that have no recorded prior version.
   */
  readonly rollbackRef?: string;
  /** Optional structured metadata forwarded to the codegen port. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Codegen port
// ---------------------------------------------------------------------------

/**
 * The injected codegen port. Omega core holds NO model calls; a real model or codegen system
 * injects this port. The default is a deterministic stub (stable for tests + offline evaluation).
 *
 * `generateImplementationRef` returns a stable, opaque reference to the synthesized
 * implementation (e.g. a function name, a module path, a content hash). Core treats this as
 * an opaque `string`; the actual code lives outside the proposal.
 */
export interface ToolForgeCodegenPort {
  /**
   * Given a capability gap, return a stable implementation reference for a new tool.
   * Must be deterministic for identical `gap` inputs (required for test + audit parity).
   */
  generateImplementationRef(gap: ToolCapabilityGap): string;
  /**
   * Given usage stats, return a stable implementation reference for an improved tool version.
   * Must be deterministic for identical `stats` inputs.
   */
  generateImprovementRef(stats: ToolUsageStats): string;
}

/**
 * Default deterministic stub — stable for tests + offline evaluation (no model calls).
 * Produces a human-readable, deterministic implementation reference.
 */
const DEFAULT_CODEGEN_PORT: ToolForgeCodegenPort = {
  generateImplementationRef(gap: ToolCapabilityGap): string {
    // Stable: derived purely from the capability name. No Math.random, no Date.now.
    const safeName = gap.capability.replace(/[^a-zA-Z0-9_]/g, "_");
    return `forge:stub:${safeName}:v1`;
  },
  generateImprovementRef(stats: ToolUsageStats): string {
    const safeName = stats.toolName.replace(/[^a-zA-Z0-9_]/g, "_");
    // Stable: incorporates the prior version for a deterministic next-version reference.
    const priorVersion = stats.version.replace(/[^a-zA-Z0-9_.]/g, "_");
    return `forge:stub:${safeName}:improved-from-${priorVersion}`;
  }
};

// ---------------------------------------------------------------------------
// Proposal types
// ---------------------------------------------------------------------------

/**
 * The governance status of a tool proposal. Always "proposed" on creation.
 * A tool moves to "verified" only after passing the supply chain (sandbox + skill-artifact);
 * that transition is NOT performed by this module — it is the caller's responsibility.
 */
export type ToolProposalStatus = "proposed";

/**
 * The proposed input schema for a synthesized tool.
 * Core generates a minimal schema from the capability gap; the codegen port can enrich it.
 * Uses `JsonValue` for index compatibility with `JsonObject`.
 */
export type ProposedToolInputSchema = JsonObject & {
  readonly type: "object";
  readonly properties: JsonObject;
};

/**
 * A governed tool synthesis proposal. `applied` is ALWAYS `false` — proposals are never
 * auto-applied. `verified` is ALWAYS `false` — a synthesized tool is NOT trusted until the
 * caller passes it through the skill-artifact + sandbox supply chain.
 *
 * The caller MUST:
 * 1. Run the `implementationRef` in a sandbox.
 * 2. Pass the proposal through `verifyOmegaSkillArtifact` (skill-artifact supply chain).
 * 3. Only after both pass is the tool safe to register in the ToolRegistry.
 */
export interface ToolSynthesisProposal {
  readonly protocol: typeof OMEGA_TOOL_FORGE_PROTOCOL;
  /** Always "proposed" — proposals are never auto-elevated. */
  readonly status: ToolProposalStatus;
  /** The capability gap this proposal addresses. */
  readonly gap: ToolCapabilityGap;
  /** The proposed tool name (derived deterministically from the capability). */
  readonly proposedName: string;
  /** The proposed tool description. */
  readonly proposedDescription: string;
  /**
   * The proposed input schema. A minimal schema generated from the gap; the codegen port
   * may produce a richer schema in a real deployment, but core generates a safe skeleton.
   */
  readonly proposedInputSchema: ProposedToolInputSchema;
  /**
   * Opaque reference to the synthesized implementation (e.g. a function name, a module path,
   * a content hash). The actual code lives outside the proposal. MUST be sandboxed + scanned
   * before use.
   */
  readonly implementationRef: string;
  /**
   * Always false. A synthesized tool is NOT trusted until it passes sandbox + skill-artifact
   * verification. This field exists to make the governance invariant explicit and machine-checkable.
   */
  readonly verified: false;
  /** Always false. A proposal is never applied without the caller explicitly choosing to do so. */
  readonly applied: false;
  /**
   * Governance requirement: both sandbox execution AND skill-artifact verification MUST pass
   * before the proposed tool is trusted. This is structural, not advisory — the field is
   * always `["sandbox_execution", "skill_artifact_verification"]`.
   */
  readonly requiredVerificationSteps: readonly ["sandbox_execution", "skill_artifact_verification"];
  /** Optional structured metadata (forwarded task context, codegen port metadata). */
  readonly metadata?: JsonObject;
}

/**
 * A governed tool improvement proposal. `applied` is ALWAYS `false`. `verified` is ALWAYS `false`.
 * Carries a rollback ref to the prior version + version lineage for audit.
 */
export interface ToolImprovementProposal {
  readonly protocol: typeof OMEGA_TOOL_FORGE_PROTOCOL;
  /** Always "proposed". */
  readonly status: ToolProposalStatus;
  /** The tool this proposal improves. */
  readonly toolName: string;
  /** The usage stats that triggered the proposal. */
  readonly usageStats: ToolUsageStats;
  /**
   * The proposed new version (deterministic: increments the patch segment of the prior version,
   * or appends ".improved" if the version is not semver-parseable).
   */
  readonly proposedVersion: string;
  /**
   * Rollback ref: the version this proposal was derived from. If the tool is ever reverted,
   * this is the version to roll back to.
   */
  readonly rollbackRef: string;
  /** Opaque reference to the improved implementation. MUST be sandboxed + scanned before use. */
  readonly implementationRef: string;
  /** Always false. */
  readonly verified: false;
  /** Always false. */
  readonly applied: false;
  /** Governance requirement: same as synthesis proposals. */
  readonly requiredVerificationSteps: readonly ["sandbox_execution", "skill_artifact_verification"];
  /** The dominant error pattern(s) this improvement targets (for audit). */
  readonly targetedErrorPatterns: readonly string[];
  /** Optional structured metadata. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface ProposeToolForGapOptions {
  /**
   * The codegen port to use. Default: the deterministic stub (no model calls). Inject a real
   * model or codegen system here for production use.
   */
  readonly codegenPort?: ToolForgeCodegenPort;
  /** Optional metadata to attach to the proposal. */
  readonly metadata?: JsonObject;
}

export interface ProposeToolImprovementOptions {
  /**
   * The minimum success rate below which a tool is considered underperforming. Default: 0.85.
   * A tool with `successRate >= improvementThreshold` is considered well-performing → returns null.
   */
  readonly improvementThreshold?: number;
  /**
   * The codegen port to use. Default: the deterministic stub.
   */
  readonly codegenPort?: ToolForgeCodegenPort;
  /** Optional metadata to attach to the proposal. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Core functions
// ---------------------------------------------------------------------------

/**
 * Given a capability gap (no existing tool provides X), produce a governed tool synthesis
 * proposal. The proposal is ALWAYS `status:"proposed"`, `verified:false`, `applied:false`.
 *
 * The codegen port is injected (default: deterministic stub). The proposal requires BOTH
 * sandbox execution AND skill-artifact verification before the proposed tool is trusted.
 *
 * Pure + deterministic for identical inputs with the default stub.
 *
 * @param gap - The capability gap to address.
 * @param options - Optional: codegen port override, metadata.
 * @returns A governed `ToolSynthesisProposal` (status "proposed", verified false, applied false).
 */
export function proposeToolForGap(
  gap: ToolCapabilityGap,
  options: ProposeToolForGapOptions = {}
): ToolSynthesisProposal {
  const codegen = options.codegenPort ?? DEFAULT_CODEGEN_PORT;

  // Derive a safe, deterministic tool name from the capability.
  // The forge's ONE name rule (forge-tool-name.ts): the name the forge reports, guards and registers under.
  const proposedName = normaliseForgedToolName(gap.capability) ?? "forged_tool";
  const proposedDescription = `Synthesized tool for capability: ${gap.capability}. Reason: ${gap.reason}`;

  // Generate a minimal input schema skeleton (the codegen port would enrich this in production).
  // `required` is a JsonValue-compatible string array (mutable satisfies JsonValue).
  const proposedInputSchema: ProposedToolInputSchema = {
    type: "object",
    properties: {
      input: { type: "string", description: `Primary input for ${gap.capability}` }
    },
    required: ["input"] as string[]
  };

  const implementationRef = codegen.generateImplementationRef(gap);

  const proposal: ToolSynthesisProposal = {
    protocol: OMEGA_TOOL_FORGE_PROTOCOL,
    status: "proposed",
    gap,
    proposedName,
    proposedDescription,
    proposedInputSchema,
    implementationRef,
    verified: false,
    applied: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"],
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };

  return proposal;
}

/**
 * Given a tool's usage statistics, propose an improvement if the tool underperforms.
 *
 * Returns `null` when the tool is well-performing (`successRate >= improvementThreshold`).
 * Returns a governed `ToolImprovementProposal` (status "proposed", verified false, applied false)
 * when the tool underperforms, carrying a rollback ref and the dominant error patterns.
 *
 * Pure + deterministic for identical inputs with the default stub.
 *
 * @param usageStats - Empirical usage statistics for the tool.
 * @param options - Optional: threshold override, codegen port, metadata.
 * @returns A governed `ToolImprovementProposal`, or `null` if the tool is well-performing.
 */
export function proposeToolImprovement(
  usageStats: ToolUsageStats,
  options: ProposeToolImprovementOptions = {}
): ToolImprovementProposal | null {
  const threshold = options.improvementThreshold ?? 0.85;
  const codegen = options.codegenPort ?? DEFAULT_CODEGEN_PORT;

  // Well-performing tool: no improvement proposed (don't churn stable tools).
  if (usageStats.successRate >= threshold) {
    return null;
  }

  // Derive the proposed new version (deterministic, semver-aware increment).
  const proposedVersion = bumpVersion(usageStats.version);

  // The rollback ref is the tool's current version (the version we're improving FROM).
  const rollbackRef = usageStats.rollbackRef ?? usageStats.version;

  // Identify the dominant error patterns (sorted for determinism, most frequent first).
  const targetedErrorPatterns = Object.entries(usageStats.errorPatterns)
    .sort(([, countA], [, countB]) => countB - countA)
    .map(([errorType]) => errorType);

  const implementationRef = codegen.generateImprovementRef(usageStats);

  const proposal: ToolImprovementProposal = {
    protocol: OMEGA_TOOL_FORGE_PROTOCOL,
    status: "proposed",
    toolName: usageStats.toolName,
    usageStats,
    proposedVersion,
    rollbackRef,
    implementationRef,
    verified: false,
    applied: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"],
    targetedErrorPatterns,
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };

  return proposal;
}

// ---------------------------------------------------------------------------
// Version bump utility (pure, deterministic)
// ---------------------------------------------------------------------------

/**
 * Increment a version string in a deterministic, fail-safe way.
 *
 * - For semver strings (`MAJOR.MINOR.PATCH`): increments the patch segment.
 * - For any other format: appends `.improved`.
 *
 * Pure: no I/O, no randomness. Used only for tool versioning.
 */
export function bumpVersion(version: string): string {
  const semverMatch = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (semverMatch !== null) {
    const major = semverMatch[1];
    const minor = semverMatch[2];
    const patch = parseInt(semverMatch[3] ?? "0", 10);
    return `${major}.${minor}.${patch + 1}`;
  }
  return `${version}.improved`;
}

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

/** Type guard: true iff `value` is a `ToolSynthesisProposal`. */
export function isToolSynthesisProposal(value: unknown): value is ToolSynthesisProposal {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)["protocol"] === OMEGA_TOOL_FORGE_PROTOCOL &&
    (value as Record<string, unknown>)["status"] === "proposed" &&
    "gap" in value &&
    (value as Record<string, unknown>)["verified"] === false &&
    (value as Record<string, unknown>)["applied"] === false
  );
}

/** Type guard: true iff `value` is a `ToolImprovementProposal`. */
export function isToolImprovementProposal(value: unknown): value is ToolImprovementProposal {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)["protocol"] === OMEGA_TOOL_FORGE_PROTOCOL &&
    (value as Record<string, unknown>)["status"] === "proposed" &&
    "toolName" in value &&
    "rollbackRef" in value &&
    (value as Record<string, unknown>)["verified"] === false &&
    (value as Record<string, unknown>)["applied"] === false
  );
}
// the forge's one tool-name rule. At the end so that no line above it moves (the docs cite this file by line number).
import { normaliseForgedToolName } from "./forge-tool-name.js";
