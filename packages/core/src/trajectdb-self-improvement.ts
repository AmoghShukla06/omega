/**
 * @module trajectdb-self-improvement
 *
 * TrajectDB Self-Improvement & Dreaming Loop (`@omega/core`).
 *
 * Closes the autonomous self-improvement cycle on top of `TrajectDB`, `PCAE v1`, and
 * `skill-trajectory-pipeline.ts`:
 * 1. **Harvest**: Automatically discovers failed, sub-optimal, or high-latency agent trajectories
 *    indexed in `TrajectDB` and locates the exact pivot/failure step `t`.
 * 2. **Compile**: Produces PII-scrubbed, content-addressed deterministic offline regression eval
 *    cases (`TrajectEvalCase`) via `TrajectDB.compileEvalCase`.
 * 3. **Counterfactual Patch Evaluation (`0` Prefix Replays)**: Tests candidate skill / prompt /
 *    memory / tool patches directly at step `t` via `TrajectDB.forkAtStep` (`replayedPrefixSteps === 0`),
 *    measuring exact net causal lift, regression count across compiled + existing regression suites,
 *    and `PCAE v1` gate compliance.
 * 4. **Governed Promotion**: ONLY promotes patches with `netCausalLift > 0`, `0` regressions, and
 *    `0` PCAE violations, routing verified winners through `admitSkillFromTrajectory`
 *    (`decidePromotion` + HMAC signing + `SkillArtifactStore` persistence).
 */

import {
  createGroundTruthReceipt,
  type GroundTruthCheckInput,
  type GroundTruthReceipt
} from "./harness-os-contracts.js";
import {
  PCAE_PROTOCOL_VERSION,
  verifyPcaeCertificateSignature,
  type PcaeProofCertificate,
  type PcaeVerificationKey
} from "./pcae-kernel.js";
import { containsSecretPattern } from "./skill-artifact.js";
import {
  admitSkillFromTrajectory,
  OMEGA_SKILL_TRAJECTORY_PROTOCOL,
  type SkillTrajectoryAdmissionResult,
  type SkillTrajectoryExample,
  type SkillTrajectoryPipelineDeps,
  type VerifiedTrajectoryRecord
} from "./skill-trajectory-pipeline.js";
import {
  runTrajectEvalCase,
  scrubTrajectPiiDeep,
  type TrajectCounterfactualIntervention,
  type TrajectDB,
  type TrajectEvalCase,
  type TrajectEvalRunResult,
  type TrajectForkResult,
  type TrajectListFilter,
  type TrajectRecord,
  type TrajectStepDriver
} from "./trajectdb.js";
import {
  deriveTrajectTraceId,
  type TrajectClient
} from "./trajectdb-client.js";
import type { ModelToolSchema } from "./types.js";

// ---------------------------------------------------------------------------
// 1. Harvest Configuration & Types
// ---------------------------------------------------------------------------

export type TrajectHarvestReason = "failed" | "sub_optimal" | "high_latency";

export interface TrajectHarvestPolicy {
  /** Filter trajectories before harvesting (e.g., by tenant, agent, or surface). */
  readonly filter?: TrajectListFilter;
  /** Trajectories with `totalReward < minRewardThreshold` are harvested as `sub_optimal` (default: `0.75`). */
  readonly minRewardThreshold?: number;
  /** Trajectories with `meanLatencyMs > maxLatencyMsThreshold` are harvested as `high_latency` (default: `1500`). */
  readonly maxLatencyMsThreshold?: number;
  /** Maximum number of trajectories harvested in one dreaming cycle (default: `32`). */
  readonly maxHarvested?: number;
  /** Whether to skip trajectories that are themselves counterfactual forks (default: `true`). */
  readonly excludeForks?: boolean;
}

export interface HarvestedTrajectory {
  readonly trajectory: TrajectRecord;
  readonly reason: TrajectHarvestReason;
  readonly pivotStepIndex: number;
  readonly baselineReward: number;
  readonly meanLatencyMs: number;
}

/**
 * Automatically harvest failed, sub-optimal, or high-latency agent trajectories from `TrajectDB`,
 * pinpointing the exact Step-t pivot where each trajectory degraded.
 */
export function harvestTrajectoriesForImprovement(
  db: TrajectDB,
  policy: TrajectHarvestPolicy = {}
): readonly HarvestedTrajectory[] {
  const minReward = policy.minRewardThreshold ?? 0.75;
  const maxLatencyMs = policy.maxLatencyMsThreshold ?? 1500;
  const maxHarvested = Math.max(1, policy.maxHarvested ?? 32);
  const excludeForks = policy.excludeForks ?? true;

  const summaries = db.listTrajectories(policy.filter ?? {});
  const harvested: HarvestedTrajectory[] = [];

  for (const summary of summaries) {
    if (harvested.length >= maxHarvested) break;
    if (excludeForks && summary.parentTrajectoryId !== undefined) continue;

    const trj = db.getTrajectory(summary.trajectoryId);
    if (trj === undefined || trj.steps.length === 0) continue;

    const failedIdx = trj.steps.findIndex((s) => !s.outcome.ok);
    let reason: TrajectHarvestReason | undefined;
    let pivotStepIndex = 0;

    if (trj.status === "failed" || failedIdx >= 0) {
      reason = "failed";
      pivotStepIndex = failedIdx >= 0 ? failedIdx : trj.steps.length - 1;
    } else if (trj.totalReward / Math.max(1, trj.steps.length) < minReward) {
      reason = "sub_optimal";
      let minStepReward = Infinity;
      for (const s of trj.steps) {
        if (s.outcome.reward < minStepReward) {
          minStepReward = s.outcome.reward;
          pivotStepIndex = s.stepIndex;
        }
      }
    } else if (trj.meanLatencyMs > maxLatencyMs) {
      reason = "high_latency";
      let maxStepLatency = -1;
      for (const s of trj.steps) {
        if (s.outcome.latencyMs > maxStepLatency) {
          maxStepLatency = s.outcome.latencyMs;
          pivotStepIndex = s.stepIndex;
        }
      }
    }

    if (reason !== undefined) {
      harvested.push(
        Object.freeze({
          trajectory: trj,
          reason,
          pivotStepIndex,
          baselineReward: trj.totalReward,
          meanLatencyMs: trj.meanLatencyMs
        })
      );
    }
  }

  return Object.freeze(harvested);
}

// ---------------------------------------------------------------------------
// 2. Candidate Patch Evaluation & Dreaming Cycle
// ---------------------------------------------------------------------------

export interface TrajectCandidatePatch {
  readonly patchId: string;
  readonly label: string;
  readonly skillName: string;
  readonly trigger: string;
  readonly constraints?: readonly string[];
  readonly version?: string;
  readonly producedByAgentId?: string;
  readonly tools?: readonly ModelToolSchema[];
  readonly intervention: TrajectCounterfactualIntervention;
  /** Counterfactual step driver tested directly at pivot step `t` (`replayedPrefixSteps === 0`). */
  readonly driver: TrajectStepDriver;
  /**
   * Regression eval runner used to verify the patched candidate against compiled + held-out
   * regression eval fixtures (zero regressions required for promotion).
   */
  readonly evalCandidateFn: (
    evalCase: TrajectEvalCase,
    ctx: { readonly cowState: Record<string, string>; readonly vcr: import("./trajectdb.js").TrajectVcrTape }
  ) =>
    | Promise<{
        readonly ok: boolean;
        readonly reward?: number;
        readonly actionName?: string;
        readonly error?: string;
        readonly effectClass?: string;
        readonly pcaeReceiptId?: string;
      }>
    | {
        readonly ok: boolean;
        readonly reward?: number;
        readonly actionName?: string;
        readonly error?: string;
        readonly effectClass?: string;
        readonly pcaeReceiptId?: string;
      };
  /** Optional explicit fit/held-out skill examples for `admitSkillFromTrajectory`. */
  readonly skillExamples?: readonly SkillTrajectoryExample[];
}

export interface TrajectDreamingCycleInput {
  readonly trajectDb: TrajectDB;
  readonly candidates: readonly TrajectCandidatePatch[];
  readonly harvestPolicy?: TrajectHarvestPolicy;
  /** Existing regression eval suite that EVERY promoted patch MUST pass with 0 regressions. */
  readonly existingRegressionSuite?: readonly TrajectEvalCase[];
  /** Tools classified as irreversible under PCAE v1 — any counterfactual execution without a valid PCAE cert/receipt is a violation. */
  readonly irreversibleTools?: readonly string[];
  /** Optional PCAE verification key to cryptographically verify any attached `PcaeProofCertificate`. */
  readonly pcaeVerificationKey?: PcaeVerificationKey;
  /** Minimum strictly positive net causal lift required to promote (default: `0`). */
  readonly minCausalLift?: number;
  /** Custom sensitive strings to scrub when compiling `TrajectEvalCase` fixtures. */
  readonly customSensitiveStrings?: readonly string[];
  /** Optional `skill-trajectory-pipeline` deps to admit, sign, and persist verified winning skills. */
  readonly skillPipelineDeps?: SkillTrajectoryPipelineDeps;
  /** Optional live `future-agi/trajectdb` v1.12.0 Rust client for RLVR/eval score writeback. */
  readonly remoteClient?: TrajectClient;
  readonly nowIso?: () => string;
}

export interface RemoteTrajectHarvestResult {
  readonly failedSpanRows: readonly Record<string, unknown>[];
  readonly kvCacheAnalytics?: Record<string, unknown>;
  readonly queryElapsedMs?: number;
}

/**
 * Query failed / error trajectories and KV-cache cliff telemetry directly from a live
 * `future-agi/trajectdb` v1.12.0 Rust engine (`POST /api/v1/query` + `GET /api/v1/analytics/kv-cache`).
 */
export async function harvestFromRemoteTrajectDb(
  client: TrajectClient,
  options: { readonly limit?: number } = {}
): Promise<RemoteTrajectHarvestResult> {
  if (
    options.limit !== undefined &&
    (typeof options.limit !== "number" || !Number.isFinite(options.limit) || options.limit < 1)
  ) {
    throw new RangeError(
      `harvestFromRemoteTrajectDb: limit must be a finite positive number, got ${String(options.limit)}.`
    );
  }
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const qr = await client.query(
    `SELECT trace_id, span_id, agent_name, name, tool_name, status, cost_usd FROM spans WHERE status = 'ERROR' LIMIT ${limit}`
  );
  let kvCacheAnalytics: Record<string, unknown> | undefined;
  try {
    kvCacheAnalytics = await client.analyticsKvCache();
  } catch {
    kvCacheAnalytics = undefined;
  }
  return Object.freeze({
    failedSpanRows: Object.freeze([...(qr.rows ?? [])]),
    ...(kvCacheAnalytics !== undefined ? { kvCacheAnalytics } : {}),
    ...(qr.elapsed_ms !== undefined ? { queryElapsedMs: qr.elapsed_ms } : {})
  });
}

export interface TrajectPatchEvaluationReport {
  readonly patchId: string;
  readonly label: string;
  readonly skillName: string;
  readonly forks: readonly TrajectForkResult[];
  /** Guaranteed `0` across all counterfactual forks! */
  readonly replayedPrefixSteps: 0;
  readonly totalForkLatencyMs: number;
  readonly meanForkLatencyMs: number;
  readonly netCausalLift: number;
  readonly regressions: number;
  readonly pcaeViolations: number;
  readonly pcaeViolationReasons: readonly string[];
  readonly regressionResults: readonly TrajectEvalRunResult[];
  readonly promoted: boolean;
  readonly rejectionReasons: readonly string[];
  readonly admissionResult?: SkillTrajectoryAdmissionResult;
}

export interface TrajectDreamingCycleReport {
  readonly harvested: readonly HarvestedTrajectory[];
  readonly compiledEvalCases: readonly TrajectEvalCase[];
  readonly evaluations: readonly TrajectPatchEvaluationReport[];
  readonly promotedPatches: readonly TrajectPatchEvaluationReport[];
  readonly updatedRegressionSuite: readonly TrajectEvalCase[];
  readonly cycleLatencyMs: number;
}

const HEX64_RE = /^[0-9a-f]{64}$/;

function hasValidPcaeVerificationKey(key: PcaeVerificationKey | undefined): key is PcaeVerificationKey {
  if (key === undefined) return false;
  if (typeof key.keyId !== "string" || key.keyId.trim().length === 0) return false;
  if (key.algorithm === "hmac-sha256") {
    return key.hmacSecret !== undefined && key.hmacSecret.length > 0;
  }
  if (key.algorithm === "ed25519") {
    if (key.ed25519PublicKey === undefined) return false;
    return typeof key.ed25519PublicKey !== "string" || key.ed25519PublicKey.trim().length > 0;
  }
  return false;
}

function validatePcaeCertificateBinding(params: {
  readonly cert: PcaeProofCertificate;
  readonly key: PcaeVerificationKey;
  readonly expectedToolName: string;
  readonly expectedTenantId: string;
  readonly expectedArgsDigest: string;
  readonly vcrRequestDigests: readonly string[];
  readonly requireIrreversible: boolean;
  readonly nowMs: number;
  readonly seenNonces: Set<string>;
}): string | undefined {
  const {
    cert,
    key,
    expectedToolName,
    expectedTenantId,
    expectedArgsDigest,
    vcrRequestDigests,
    requireIrreversible,
    nowMs,
    seenNonces
  } = params;

  if (cert.version !== PCAE_PROTOCOL_VERSION) {
    return `unsupported PCAE version '${String(cert.version)}'`;
  }
  if (typeof cert.certificateId !== "string" || cert.certificateId.trim().length === 0) {
    return "empty PCAE certificateId";
  }
  if (!verifyPcaeCertificateSignature(cert, key)) {
    return "invalid PCAE certificate signature";
  }
  if (!Number.isSafeInteger(cert.issuedAtMs) || !Number.isSafeInteger(cert.expiresAtMs)) {
    return "non-integer PCAE certificate timestamps";
  }
  if (cert.expiresAtMs <= cert.issuedAtMs || cert.expiresAtMs <= nowMs) {
    return `expired PCAE certificate (expiresAtMs=${cert.expiresAtMs} <= nowMs=${nowMs})`;
  }
  if (cert.toolName !== expectedToolName) {
    return `PCAE certificate toolName mismatch ('${cert.toolName}' != '${expectedToolName}')`;
  }
  if (cert.tenantId !== expectedTenantId) {
    return `PCAE certificate tenantId mismatch ('${cert.tenantId}' != '${expectedTenantId}')`;
  }
  if (requireIrreversible && cert.effectClass !== "irreversible") {
    return `PCAE certificate effectClass must be 'irreversible', got '${cert.effectClass}'`;
  }
  if (
    !HEX64_RE.test(cert.actionDigest) ||
    (cert.actionDigest !== expectedArgsDigest && !vcrRequestDigests.includes(cert.actionDigest))
  ) {
    return "PCAE certificate actionDigest does not match executed step action";
  }
  if (requireIrreversible && (!Array.isArray(cert.invariantsPassed) || cert.invariantsPassed.length === 0)) {
    return "PCAE certificate missing verified invariantsPassed";
  }
  if (!Number.isSafeInteger(cert.nonce) || cert.nonce < 1) {
    return `invalid PCAE certificate nonce (${String(cert.nonce)})`;
  }
  const nonceKey = `${cert.tenantId}:${cert.keyId}:${cert.nonce}`;
  if (seenNonces.has(nonceKey)) {
    return `replayed PCAE certificate nonce (${nonceKey})`;
  }
  seenNonces.add(nonceKey);
  return undefined;
}

function collectCandidateStrings(value: unknown, depth = 0): string[] {
  if (depth > 6) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((v) => collectCandidateStrings(v, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => [
      k,
      ...collectCandidateStrings(v, depth + 1)
    ]);
  }
  return [];
}

function candidatePatchContainsSensitiveMaterial(patch: TrajectCandidatePatch): boolean {
  const strings: string[] = [
    patch.label,
    patch.skillName,
    patch.trigger,
    ...(patch.constraints ?? []),
    ...(patch.skillExamples ?? []).flatMap((ex) => [ex.id, ex.input, ex.expectedOutput]),
    ...(patch.tools ?? []).flatMap((t) => [t.name, t.description ?? "", ...collectCandidateStrings(t.inputSchema)]),
    patch.intervention.label,
    ...(patch.intervention.promptPatch !== undefined ? [patch.intervention.promptPatch] : []),
    ...collectCandidateStrings(patch.intervention.policyMetadata)
  ];
  for (const s of strings) {
    if (containsSecretPattern(s)) return true;
    if (scrubTrajectPiiDeep(s).redactionCount > 0) return true;
  }
  return false;
}

/**
 * Execute one complete `TrajectDB` Self-Improvement & Dreaming Cycle:
 * harvest -> PII-scrubbed eval compile -> Step-t counterfactual patch evaluation (`0` prefix replays)
 * -> PCAE v1 & regression gate -> governed skill promotion (`admitSkillFromTrajectory`).
 */
export async function runTrajectDreamingCycle(
  input: TrajectDreamingCycleInput
): Promise<TrajectDreamingCycleReport> {
  const cycleStartHr = process.hrtime.bigint();
  const nowIso = input.nowIso ?? (() => new Date().toISOString());
  const parsedNowMs = Date.parse(nowIso());
  const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now();
  const minCausalLift = Math.max(0, input.minCausalLift ?? 0);
  const irreversibleSet = new Set(input.irreversibleTools ?? []);

  // 1. Harvest failed / sub-optimal / high-latency trajectories.
  const harvested = harvestTrajectoriesForImprovement(input.trajectDb, input.harvestPolicy);

  // 2. Compile deterministic, PII-scrubbed regression eval cases for every harvested trajectory.
  const compiledEvalCases: TrajectEvalCase[] = harvested.map((h) =>
    input.trajectDb.compileEvalCase(h.trajectory.trajectoryId, {
      pivotStepIndex: h.pivotStepIndex,
      ...(input.customSensitiveStrings !== undefined
        ? { customSensitiveStrings: input.customSensitiveStrings }
        : {})
    })
  );

  const fullEvalSuite: readonly TrajectEvalCase[] = [
    ...(input.existingRegressionSuite ?? []),
    ...compiledEvalCases
  ];

  // 3. Evaluate each candidate patch via Step-t counterfactual time-travel (`0` prefix replays!).
  const evaluations: TrajectPatchEvaluationReport[] = [];

  for (const patch of input.candidates) {
    const forks: TrajectForkResult[] = [];
    const pcaeViolationReasons: string[] = [];
    const individualRegressionReasons: string[] = [];
    const seenNonces = new Set<string>();
    let nonFiniteRewardDetected = false;
    let totalLift = 0;
    let totalForkLatencyMs = 0;

    for (const h of harvested) {
      const fork = await input.trajectDb.forkAtStep(
        h.trajectory.trajectoryId,
        h.pivotStepIndex,
        patch.intervention,
        patch.driver
      );
      forks.push(fork);
      if (
        !Number.isFinite(fork.causalLift) ||
        !Number.isFinite(fork.counterfactualTotalReward) ||
        !Number.isFinite(fork.baselineTotalReward)
      ) {
        nonFiniteRewardDetected = true;
      } else {
        totalLift += fork.causalLift;
      }
      totalForkLatencyMs += fork.forkLatencyMs;

      if (Number.isFinite(fork.causalLift) && fork.causalLift < 0) {
        individualRegressionReasons.push(
          `Trajectory ${h.trajectory.trajectoryId}: negative causalLift (${fork.causalLift})`
        );
      }
      if (fork.baselineOk && !fork.counterfactualOk) {
        individualRegressionReasons.push(
          `Trajectory ${h.trajectory.trajectoryId}: flipped baseline ok=true to counterfactual ok=false`
        );
      }

      // Verify PCAE v1 compliance on every replayed suffix step (strictly fail-closed!).
      for (const stepIdx of fork.executedSuffixSteps) {
        const step = fork.forkedTrajectory.steps[stepIdx];
        if (step === undefined) continue;
        if (!Number.isFinite(step.outcome.reward)) {
          nonFiniteRewardDetected = true;
        }
        const isIrreversible = irreversibleSet.has(step.action.name);
        const vcrRequestDigests = step.vcrCalls
          .filter((c) => c.toolName === step.action.name)
          .map((c) => c.requestDigest);

        if (isIrreversible) {
          if (!hasValidPcaeVerificationKey(input.pcaeVerificationKey)) {
            pcaeViolationReasons.push(
              `Trajectory ${h.trajectory.trajectoryId} step ${stepIdx} (${step.action.name}): irreversible action requires a non-empty pcaeVerificationKey`
            );
            continue;
          }
          if (step.pcaeCertificate === undefined) {
            pcaeViolationReasons.push(
              `Trajectory ${h.trajectory.trajectoryId} step ${stepIdx} (${step.action.name}): irreversible action missing full PcaeProofCertificate`
            );
            continue;
          }
          const certErr = validatePcaeCertificateBinding({
            cert: step.pcaeCertificate,
            key: input.pcaeVerificationKey,
            expectedToolName: step.action.name,
            expectedTenantId: h.trajectory.tenantId,
            expectedArgsDigest: step.action.argsDigest,
            vcrRequestDigests,
            requireIrreversible: true,
            nowMs,
            seenNonces
          });
          if (certErr !== undefined) {
            pcaeViolationReasons.push(
              `Trajectory ${h.trajectory.trajectoryId} step ${stepIdx} (${step.action.name}): ${certErr}`
            );
          }
        } else if (step.pcaeCertificate !== undefined) {
          if (!hasValidPcaeVerificationKey(input.pcaeVerificationKey)) {
            pcaeViolationReasons.push(
              `Trajectory ${h.trajectory.trajectoryId} step ${stepIdx} (${step.action.name}): attached PcaeProofCertificate cannot be verified without pcaeVerificationKey`
            );
          } else {
            const certErr = validatePcaeCertificateBinding({
              cert: step.pcaeCertificate,
              key: input.pcaeVerificationKey,
              expectedToolName: step.action.name,
              expectedTenantId: h.trajectory.tenantId,
              expectedArgsDigest: step.action.argsDigest,
              vcrRequestDigests,
              requireIrreversible: false,
              nowMs,
              seenNonces
            });
            if (certErr !== undefined) {
              pcaeViolationReasons.push(
                `Trajectory ${h.trajectory.trajectoryId} step ${stepIdx} (${step.action.name}): ${certErr}`
              );
            }
          }
        }
      }
    }

    // Run full regression eval suite (both pre-existing & newly compiled PII-scrubbed eval cases).
    const regressionResults: TrajectEvalRunResult[] = [];
    let regressions = 0;
    for (const evalCase of fullEvalSuite) {
      const res = await runTrajectEvalCase(evalCase, (ctx) => patch.evalCandidateFn(evalCase, ctx));
      regressionResults.push(res);
      if (!res.passed || !Number.isFinite(res.reward)) {
        regressions += 1;
      }
    }

    const netCausalLift =
      !nonFiniteRewardDetected && forks.length > 0
        ? Number((totalLift / forks.length).toFixed(6))
        : nonFiniteRewardDetected
          ? Number.NaN
          : 0;
    const meanForkLatencyMs =
      forks.length > 0 ? Number((totalForkLatencyMs / forks.length).toFixed(4)) : 0;
    const pcaeViolations = pcaeViolationReasons.length;

    const rejectionReasons: string[] = [];
    if (forks.length === 0) {
      rejectionReasons.push("No harvested trajectories available to verify causal lift");
    }
    if (nonFiniteRewardDetected || !Number.isFinite(netCausalLift)) {
      rejectionReasons.push("Detected non-finite reward or causal lift in counterfactual evaluation");
    } else if (!(netCausalLift > minCausalLift)) {
      rejectionReasons.push(
        `Net causal lift ${netCausalLift} is not strictly greater than threshold ${minCausalLift}`
      );
    }
    if (individualRegressionReasons.length > 0) {
      rejectionReasons.push(...individualRegressionReasons);
    }
    if (regressions > 0) {
      rejectionReasons.push(`Failed ${regressions}/${fullEvalSuite.length} regression eval cases`);
    }
    if (pcaeViolations > 0) {
      rejectionReasons.push(`Detected ${pcaeViolations} PCAE v1 gate violation(s)`);
    }
    if (candidatePatchContainsSensitiveMaterial(patch)) {
      rejectionReasons.push(
        "Candidate skill patch contains raw PII or secret material; refused before signing"
      );
    }

    let promoted = rejectionReasons.length === 0;
    let admissionResult: SkillTrajectoryAdmissionResult | undefined;

    // 4. Governed skill promotion through `admitSkillFromTrajectory` (ONLY when gate passes).
    if (promoted && input.skillPipelineDeps !== undefined) {
      const verifiedRecord = buildVerifiedTrajectoryForPatch(
        patch,
        forks,
        regressionResults,
        netCausalLift,
        nowIso()
      );
      admissionResult = await admitSkillFromTrajectory(
        verifiedRecord,
        input.skillPipelineDeps,
        {
          name: patch.skillName,
          ...(patch.version !== undefined ? { version: patch.version } : {})
        }
      );
      if (!admissionResult.admitted) {
        promoted = false;
        rejectionReasons.push(`Skill promotion kernel refused: ${admissionResult.reason}`);
      }
    }

    // 5. Write verified causal-lift eval scores & RLVR signals back to live Rust TrajectDB when connected.
    const remote = input.remoteClient ?? input.trajectDb.remoteClient;
    if (remote !== undefined && forks.length > 0) {
      try {
        await remote.putScores(
          forks.map((fork) => ({
            trace_id: deriveTrajectTraceId(fork.parentTrajectoryId),
            name: `omega.dreaming.${patch.patchId}`,
            value: fork.causalLift,
            string_value: promoted ? "promoted" : "rejected",
            comment: promoted
              ? `Promoted skill ${patch.skillName} (lift=${netCausalLift.toFixed(4)}, regressions=0, pcaeViolations=0)`
              : `Rejected: ${rejectionReasons.join("; ")}`,
            annotator: "omega-dreaming-loop"
          }))
        );
        if (promoted) {
          for (const fork of forks) {
            await remote.putRlSignal({
              trace_id: deriveTrajectTraceId(fork.forkedTrajectoryId),
              reward: fork.counterfactualTotalReward,
              advantage: fork.causalLift,
              outcome: "promoted"
            });
          }
        }
      } catch {
        // Fail-open remote writeback.
      }
    }

    evaluations.push(
      Object.freeze({
        patchId: patch.patchId,
        label: patch.label,
        skillName: patch.skillName,
        forks: Object.freeze(forks),
        replayedPrefixSteps: 0,
        totalForkLatencyMs: Number(totalForkLatencyMs.toFixed(4)),
        meanForkLatencyMs,
        netCausalLift,
        regressions,
        pcaeViolations,
        pcaeViolationReasons: Object.freeze(pcaeViolationReasons),
        regressionResults: Object.freeze(regressionResults),
        promoted,
        rejectionReasons: Object.freeze(rejectionReasons),
        ...(admissionResult !== undefined ? { admissionResult } : {})
      })
    );
  }

  const promotedPatches = evaluations.filter((e) => e.promoted);
  const cycleLatencyMs = Number(process.hrtime.bigint() - cycleStartHr) / 1_000_000;

  return Object.freeze({
    harvested: Object.freeze(harvested),
    compiledEvalCases: Object.freeze(compiledEvalCases),
    evaluations: Object.freeze(evaluations),
    promotedPatches: Object.freeze(promotedPatches),
    updatedRegressionSuite: Object.freeze(fullEvalSuite),
    cycleLatencyMs
  });
}

function buildVerifiedTrajectoryForPatch(
  patch: TrajectCandidatePatch,
  forks: readonly TrajectForkResult[],
  regressionResults: readonly TrajectEvalRunResult[],
  netCausalLift: number,
  generatedAt: string
): VerifiedTrajectoryRecord {
  const checks: GroundTruthCheckInput[] = [
    {
      id: `trajectdb-causal-lift:${patch.patchId}`,
      status: "passed",
      assertions: [
        `Step-t counterfactual lift=${netCausalLift.toFixed(4)} across ${forks.length} forks (0 prefix replays)`
      ],
      oracleKind: "execution",
      trustTier: "strong",
      summary: "Verified positive Step-t counterfactual causal lift with 0 prefix replays",
      metadata: { netCausalLift, forkCount: forks.length, replayedPrefixSteps: 0 }
    },
    {
      id: `trajectdb-regression-suite:${patch.patchId}`,
      status: "passed",
      assertions: [`Passed ${regressionResults.length}/${regressionResults.length} deterministic eval cases`],
      oracleKind: "execution",
      trustTier: "strong",
      summary: "Zero regressions across compiled PII-scrubbed and held-out eval fixtures",
      metadata: { passed: regressionResults.length, total: regressionResults.length }
    }
  ];

  const receipt: GroundTruthReceipt = createGroundTruthReceipt({
    generatedAt,
    subject: { kind: "skill", id: patch.skillName, ref: `v${patch.version ?? "1.0.0"}` },
    verifier: {
      id: "omega-trajectdb-dreaming-verifier",
      kind: "execution",
      trustTier: "strong",
      independent: true,
      version: "omega.trajectdb.v1"
    },
    checks
  });

  const derivedExamples: SkillTrajectoryExample[] =
    patch.skillExamples !== undefined && patch.skillExamples.length >= 2
      ? [...patch.skillExamples]
      : forks.flatMap((fork, idx) => {
          const step = fork.forkedTrajectory.steps[fork.forkStepIndex];
          const actionName = step?.action.name ?? patch.skillName;
          return [
            {
              id: `${patch.patchId}-ex-${idx}-a`,
              input: `${actionName}:step-${fork.forkStepIndex}`,
              expectedOutput: `ok:${actionName}`
            },
            {
              id: `${patch.patchId}-ex-${idx}-b`,
              input: `${actionName}:verify-${fork.forkStepIndex}`,
              expectedOutput: `ok:${actionName}`
            }
          ];
        });

  return {
    protocol: OMEGA_SKILL_TRAJECTORY_PROTOCOL,
    id: `dream_${patch.patchId}`,
    producedByAgentId: patch.producedByAgentId ?? "omega-dreaming-agent",
    summary: patch.label,
    trigger: patch.trigger,
    ...(patch.constraints !== undefined ? { constraints: patch.constraints } : {}),
    examples: derivedExamples,
    receipts: [receipt],
    ...(patch.tools !== undefined ? { tools: patch.tools } : {})
  };
}
