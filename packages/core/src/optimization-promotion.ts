import {
  assertAgentReleaseReady,
  createAgentReleaseRecord,
  createPromotedAgentReleaseRecord,
  resolveAgentReleasePolicy,
  type AgentReleaseCreateInput,
  type AgentReleaseEnvironment,
  type AgentReleasePolicy,
  type AgentReleasePromotionGate,
  type AgentReleaseRecord,
  OMEGA_AGENT_RELEASE_POLICIES
} from "./releases.js";
import type { AgentOptimizationResult } from "./optimization.js";
import { ownField } from "./own-fields.js";
import type { JsonObject } from "./types.js";

/**
 * Default release policy used by {@link promoteOptimizerWinnerToRelease} when the
 * caller does not pass an explicit policy. It makes the optimization gate the
 * discriminating, required gate (so a proven winner is genuinely gated on its
 * optimization evidence) while leaving the rest of the release surface optional,
 * because the optimizer only produces eval/simulation/optimization evidence.
 */
export const OMEGA_OPTIMIZER_PROMOTION_RELEASE_POLICY: AgentReleasePolicy = resolveAgentReleasePolicy({
  id: "optimizer-promotion",
  name: "Optimizer Winner Promotion Policy",
  description:
    "Gate optimizer-promoted releases on accepted optimization evidence plus the winning candidate's eval and simulation results.",
  requireContract: false,
  requireEvalPass: true,
  requireSimulationPass: true,
  requireOptimizationEvidence: true,
  requireOptimizationAccepted: true,
  allowWarnings: true
});

export interface PromoteOptimizerWinnerOptions {
  /**
   * Release policy (object or known policy name) used to gate the candidate.
   * Defaults to {@link OMEGA_OPTIMIZER_PROMOTION_RELEASE_POLICY}, under which the
   * optimization gate is required and discriminating.
   */
  readonly policy?: AgentReleasePolicy | keyof typeof OMEGA_AGENT_RELEASE_POLICIES;
  readonly environment?: AgentReleaseEnvironment;
  readonly label?: string;
  readonly createdBy?: string;
  /** Actor recorded as the promoter on the promoted release record. */
  readonly promotedBy?: string;
  /** Human-readable reason stored on the promoted release record. */
  readonly reason?: string;
  /** Deterministic timestamp seam (mirrors createAgentReleaseRecord options). */
  readonly createdAt?: string;
  /** Promotion timestamp seam (mirrors createPromotedAgentReleaseRecord options). */
  readonly promotedAt?: string;
  /** Promote into a different environment than the candidate release was created in. */
  readonly promoteToEnvironment?: AgentReleaseEnvironment;
  /** Optional promotion kernel gate used to mint a receipt-backed `PromotionDecision`. */
  readonly promotionGate?: AgentReleasePromotionGate;
  readonly metadata?: JsonObject;
  /**
   * Additional fields merged into the underlying {@link AgentReleaseCreateInput}
   * (e.g. promptVersions, contract, deploymentTargets) when the caller wants the
   * gate to also check those surfaces. The winning candidate's agent,
   * optimization result, and eval/simulation evidence are always supplied.
   */
  readonly releaseInput?: Omit<
    AgentReleaseCreateInput,
    "agent" | "optimizationResult" | "evalResults" | "simulationResults" | "policy" | "environment"
  >;
}

export type OptimizerPromotionStatus = "promoted" | "blocked";

export interface OptimizerPromotionResult {
  readonly status: OptimizerPromotionStatus;
  readonly accepted: boolean;
  readonly optimizationId: string;
  readonly selectedCandidateId: string;
  readonly baselineCandidateId: string;
  readonly selectedScore: number;
  readonly baselineScore: number;
  /**
   * The gated (pre-promotion) release record. Present whenever a candidate was
   * accepted and a release was built, even if the readiness gate then blocked it.
   */
  readonly release?: AgentReleaseRecord;
  /**
   * The promoted release record. Present only when status === "promoted": the
   * candidate beat baseline under constraints AND passed the release readiness gate.
   */
  readonly promotedRelease?: AgentReleaseRecord;
  /** Decision id minted by `promotionGate`, when promoted through a promotion kernel gate. */
  readonly promotionDecisionId?: string;
  /** Why a candidate was not promoted (no proven winner, or the gate refused). */
  readonly reason?: string;
  readonly violations: readonly string[];
}

/**
 * Bridge that promotes a proven AgentOptimizer winner through the existing
 * release / online-eval readiness gate, closing the offline-optimization →
 * production loop.
 *
 * When the optimizer selected a candidate that PROVABLY beat baseline under its
 * constraints (`result.accepted === true`), this builds an {@link AgentReleaseRecord}
 * carrying the optimizer evidence (the winning agent + its eval/simulation
 * results + the optimization-run evidence) and runs it through the SAME gate the
 * control plane enforces (`assertAgentReleaseReady`, via
 * `createPromotedAgentReleaseRecord`). On success it returns the promoted record.
 *
 * When there is no proven winner (`accepted === false` — baseline retained, a
 * constraint failed, or no candidate beat baseline by `minImprovement`), or when
 * the readiness gate refuses, it returns a structured BLOCKED result and does NOT
 * promote.
 */
export function promoteOptimizerWinnerToRelease(
  result: AgentOptimizationResult,
  options: PromoteOptimizerWinnerOptions = {}
): OptimizerPromotionResult {
  const base = {
    accepted: result.accepted,
    optimizationId: result.id,
    selectedCandidateId: result.selected.candidate.id,
    baselineCandidateId: result.baseline.candidate.id,
    selectedScore: result.selected.score,
    baselineScore: result.baseline.score,
    violations: result.selected.violations
  } as const;

  if (!result.accepted) {
    return {
      ...base,
      status: "blocked",
      reason:
        result.selected.violations.length > 0
          ? `Optimizer retained baseline; selected candidate '${result.selected.candidate.id}' violated constraints: ${result.selected.violations.join("; ")}.`
          : `Optimizer retained baseline; no candidate provably beat baseline (score ${result.baseline.score}) under constraints.`
    };
  }

  const policy = options.policy ?? OMEGA_OPTIMIZER_PROMOTION_RELEASE_POLICY;
  const createInput: AgentReleaseCreateInput = {
    ...(options.releaseInput ?? {}),
    agent: result.selected.candidate.agent,
    optimizationResult: result,
    evalResults: result.selected.evalResults,
    simulationResults: result.selected.simulationResults,
    policy,
    ...(options.environment !== undefined ? { environment: options.environment } : {}),
    ...(options.label !== undefined ? { label: options.label } : {}),
    ...(options.createdBy !== undefined ? { createdBy: options.createdBy } : {}),
    metadata: mergeMetadata(options.releaseInput?.metadata, options.metadata, result)
  };

  const release = createAgentReleaseRecord(
    createInput,
    options.createdAt !== undefined ? { createdAt: options.createdAt } : {}
  );

  try {
    assertAgentReleaseReady(release, options.createdAt !== undefined ? { evaluatedAt: options.createdAt } : {});
  } catch (error) {
    return {
      ...base,
      status: "blocked",
      release,
      reason: error instanceof Error ? error.message : String(error)
    };
  }

  try {
    const promotedRelease = createPromotedAgentReleaseRecord(release, {
      ...(options.promoteToEnvironment !== undefined ? { environment: options.promoteToEnvironment } : {}),
      ...(options.promotedBy !== undefined ? { promotedBy: options.promotedBy } : {}),
      ...(options.promotedAt !== undefined ? { promotedAt: options.promotedAt } : {}),
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      ...(options.promotionGate !== undefined ? { promotionGate: options.promotionGate } : {})
    });
    const rawDecisionId = promotedRelease.metadata !== undefined ? ownField(promotedRelease.metadata, "promotionDecisionId") : undefined;
    const decisionId = typeof rawDecisionId === "string" ? rawDecisionId : undefined;
    return {
      ...base,
      status: "promoted",
      release,
      promotedRelease,
      ...(decisionId !== undefined ? { promotionDecisionId: decisionId } : {})
    };
  } catch (error) {
    return {
      ...base,
      status: "blocked",
      release,
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}

function mergeMetadata(
  inputMetadata: JsonObject | undefined,
  optionMetadata: JsonObject | undefined,
  result: AgentOptimizationResult
): JsonObject {
  return {
    ...(inputMetadata ?? {}),
    ...(optionMetadata ?? {}),
    promotedFromOptimizationId: result.id,
    promotedOptimizerCandidateId: result.selected.candidate.id,
    optimizerBaselineCandidateId: result.baseline.candidate.id
  };
}
