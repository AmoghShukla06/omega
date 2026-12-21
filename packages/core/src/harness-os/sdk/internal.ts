// Omega Agent Harness OS - SDK internal helpers (Phase 8).
//
// Shared governed primitives the define-* surfaces compose: config validation,
// sandbox-provider selection, budget/policy normalization, and the two
// receipt-backed steps (verify a command against reality, decide + record a
// promotion). Keeping these in one place is what lets `runGovernedCommand` and
// the agent-process `ctx.verify` share ONE governed path (no drift).

import path from "node:path";
import type { GroundTruthReceipt, GroundTruthTrustTier, PromotionDecision } from "../../harness-os-contracts.js";
import type { JsonObject } from "../../types.js";
import type { ArtifactFS } from "../../harness-os-artifact-fs.js";
import type { AgentProcessBudget, AgentProcessPolicy } from "../../harness-os-process-kernel.js";
import type { PromotionAntiTheaterPolicy, PromotionEvidenceHygiene } from "../../harness-os-promotion-kernel.js";
import { createContainerSandboxProvider } from "../../harness-os-sandbox-docker.js";
import type { SandboxProvider } from "../../harness-os-sandbox.js";
import type { HarnessOs } from "../../harness-os-runtime.js";
import { HarnessSdkError } from "./errors.js";
import { openSandboxRoute, type VerifySandbox } from "./sandbox-command-exec.js";
import type { HarnessBudgetDefaults, HarnessConfig, HarnessPromotionPolicy } from "./types.js";

/** Validate a harness config early (fail-closed). Throws `invalid_config`. */
export function validateConfig(config: HarnessConfig): void {
  if (typeof config !== "object" || config === null) {
    throw new HarnessSdkError("invalid_config", "Harness config must be an object.");
  }
  if (typeof config.name !== "string" || config.name.trim().length === 0) {
    throw new HarnessSdkError("invalid_config", "Harness config.name must be a non-empty string.");
  }
  if (config.rootDir !== undefined && (typeof config.rootDir !== "string" || config.rootDir.trim().length === 0)) {
    throw new HarnessSdkError("invalid_config", "Harness config.rootDir, when provided, must be a non-empty path.", {
      name: config.name
    });
  }
  if (config.rootLock !== undefined && config.rootLock !== false) {
    const lock = config.rootLock as unknown;
    const takeOver = (lock as { takeOver?: unknown } | null)?.takeOver;
    if (lock === null || typeof lock !== "object" || Array.isArray(lock) || (takeOver !== undefined && typeof takeOver !== "boolean")) {
      throw new HarnessSdkError("invalid_config", "Harness config.rootLock must be false or { takeOver?: boolean }.", {
        name: config.name
      });
    }
  }
  if (config.sandbox === undefined) {
    throw new HarnessSdkError(
      "invalid_config",
      'Harness config.sandbox is required (no silent local host execution). Add `sandbox: "container"` for isolated Docker execution, `sandbox: "local"` to explicitly allow running commands on this host, or pass a SandboxProvider.',
      { name: config.name }
    );
  }
  if (
    config.sandbox !== "local" &&
    config.sandbox !== "container" &&
    !isSandboxProvider(config.sandbox)
  ) {
    throw new HarnessSdkError("invalid_config", 'Harness config.sandbox must be "local", "container", or a SandboxProvider.', {
      name: config.name
    });
  }
  if (config.sandbox === "container") {
    if (process.platform === "win32") {
      throw new HarnessSdkError(
        "invalid_config",
        "Harness container sandbox workspace lifecycle is unsupported on Windows.",
        { name: config.name }
      );
    }
    const deletion = config.container?.workspaceDeletion;
    if (deletion !== undefined && deletion.mode !== "portable" && deletion.mode !== "dedicated-uid") {
      throw new HarnessSdkError(
        "invalid_config",
        "Harness container workspaceDeletion must use portable or dedicated-uid mode.",
        { name: config.name }
      );
    }
    if (deletion?.mode === "dedicated-uid") {
      if (
        process.platform !== "linux" ||
        !Number.isSafeInteger(deletion.expectedUid) || deletion.expectedUid <= 0 || deletion.expectedUid > 0x7fffffff ||
        typeof deletion.deploymentMarkerPath !== "string" ||
        deletion.deploymentMarkerPath.trim().length === 0 || deletion.deploymentMarkerPath.includes("\0") ||
        !isCanonicalAbsolutePath(deletion.deploymentMarkerPath)
      ) {
        throw new HarnessSdkError(
          "invalid_config",
          "Harness dedicated-uid container mode requires Linux plus a canonical root-marker capability.",
          { name: config.name }
        );
      }
    }
  }
  if (config.oracles !== undefined) {
    if (!Array.isArray(config.oracles)) {
      throw new HarnessSdkError("invalid_config", "Harness config.oracles must be an array.", { name: config.name });
    }
    for (const oracle of config.oracles) {
      if (typeof oracle?.id !== "string" || oracle.id.trim().length === 0 || typeof oracle.run !== "function") {
        throw new HarnessSdkError("invalid_config", "Each oracle needs a non-empty id and a run function.", {
          name: config.name
        });
      }
    }
  }
}

function isCanonicalAbsolutePath(value: string): boolean {
  return path.isAbsolute(value) && path.resolve(value) === value;
}

/** A value is a {@link SandboxProvider} when it has the two core async methods + a kind. */
export function isSandboxProvider(value: unknown): value is SandboxProvider {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as SandboxProvider).createWorkspace === "function" &&
    typeof (value as SandboxProvider).exec === "function" &&
    typeof (value as SandboxProvider).kind === "string"
  );
}

/**
 * Resolve the sandbox provider governed exec should use. `"local"` (default) reuses the runtime's
 * provider so a workspace's whole lifecycle (create/exec/collect/destroy) stays on ONE instance.
 * `"container"` constructs an OS-isolated provider (throws `sandbox_unavailable` if the runtime
 * config is malformed). A custom provider is used as-is.
 */
export function resolveSandboxProvider(config: HarnessConfig, os: HarnessOs): SandboxProvider {
  const selection = config.sandbox ?? "local";
  if (selection === "local") {
    return os.sandbox;
  }
  if (isSandboxProvider(selection)) {
    return selection;
  }
  // "container"
  try {
    const { runtime, ...container } = config.container ?? {};
    return createContainerSandboxProvider({
      ...container,
      ...(runtime !== undefined ? { binaryPath: runtime } : {})
    });
  } catch (error) {
    throw new HarnessSdkError("sandbox_unavailable", `Container sandbox unavailable: ${errorMessageOf(error)}`, {
      name: config.name
    });
  }
}

/** Map the SDK promotion policy to the runtime's evidence-gate policy (drops the release-only tier). */
export function toAntiTheaterPolicy(policy: HarnessPromotionPolicy | undefined): PromotionAntiTheaterPolicy | undefined {
  if (policy === undefined) {
    return undefined;
  }
  const mapped: Record<string, unknown> = {};
  if (policy.minTrustTier !== undefined) mapped.minTrustTier = policy.minTrustTier;
  if (policy.maxReceiptAgeMs !== undefined) mapped.maxReceiptAgeMs = policy.maxReceiptAgeMs;
  if (policy.allowBenchmarkGold !== undefined) mapped.allowBenchmarkGold = policy.allowBenchmarkGold;
  if (policy.allowPrivateData !== undefined) mapped.allowPrivateData = policy.allowPrivateData;
  if (policy.allowSelfAuthoredGrader !== undefined) mapped.allowSelfAuthoredGrader = policy.allowSelfAuthoredGrader;
  return Object.keys(mapped).length > 0 ? (mapped as PromotionAntiTheaterPolicy) : undefined;
}

/** Merge harness budget defaults under a per-process override into the kernel's budget + policy shapes. */
export function resolveBudget(
  defaults: HarnessBudgetDefaults | undefined,
  override: HarnessBudgetDefaults | undefined
): { readonly budget?: AgentProcessBudget; readonly policy: AgentProcessPolicy } {
  const merged: HarnessBudgetDefaults = { ...(defaults ?? {}), ...(override ?? {}) };
  const budget: Record<string, number> = {};
  if (merged.maxCostUsd !== undefined) budget.maxCostUsd = merged.maxCostUsd;
  if (merged.maxTokens !== undefined) budget.maxTokens = merged.maxTokens;
  if (merged.maxWallMs !== undefined) budget.maxWallMs = merged.maxWallMs;
  const hasBudget = Object.keys(budget).length > 0;
  // Fail-closed default: a budgeted process is KILLED on breach unless explicitly told otherwise.
  const killOnBudgetExceeded = merged.killOnExceeded ?? true;
  return {
    ...(hasBudget ? { budget: budget as AgentProcessBudget } : {}),
    policy: { killOnBudgetExceeded }
  };
}

/** Throw `artifacts_unavailable` (with the fix) when no artifact FS exists (no rootDir / plane disabled). */
export function requireArtifacts(os: HarnessOs): ArtifactFS {
  if (os.artifacts === undefined) {
    throw new HarnessSdkError(
      "artifacts_unavailable",
      "Artifact storage requires a rootDir (and the artifacts plane enabled). Configure `rootDir` on the harness.",
      { durable: os.durable }
    );
  }
  return os.artifacts;
}

/** Arguments for {@link verifyCommand}. */
export interface VerifyCommandArgs {
  readonly os: HarnessOs;
  /** Resolved argv whose exit code is the ground truth. */
  readonly command: readonly string[];
  /** Working dir the oracle runs the command in. */
  readonly cwd?: string;
  readonly subjectId: string;
  readonly subjectKind: string;
  readonly requiredTrustTier: GroundTruthTrustTier;
  /** Extra subject metadata (merged after command/cwd). */
  readonly subjectMetadata?: JsonObject;
  /** Run the command through this sandbox workspace instead of on the host. */
  readonly sandbox?: VerifySandbox;
}

/**
 * Verify a command against reality via the runtime's pre-registered strong command oracle. Returns
 * the receipt (its `status` is the truth). Never fabricates a pass: a non-zero exit yields `failed`.
 */
export async function verifyCommand(args: VerifyCommandArgs): Promise<GroundTruthReceipt> {
  const contract = args.os.contracts.createGroundTruthContract({
    subjectKind: args.subjectKind,
    requiredTrustTier: args.requiredTrustTier,
    allowedOracleKinds: ["execution"]
  });
  const route = args.sandbox !== undefined ? openSandboxRoute(args.os, args.sandbox) : undefined;
  const metadata: JsonObject = {
    command: [...args.command],
    ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
    ...(args.subjectMetadata ?? {}),
    ...(route?.metadata ?? {})
  };
  try {
    return await args.os.reality.verify({
      subject: { kind: args.subjectKind, id: args.subjectId, metadata },
      contract
    });
  } finally {
    route?.close();
  }
}

/** Arguments for {@link promoteReceipt}. */
export interface PromoteReceiptArgs {
  readonly os: HarnessOs;
  readonly subjectId: string;
  readonly subjectKind: string;
  readonly receipt: GroundTruthReceipt;
  readonly requiredTrustTier: GroundTruthTrustTier;
  readonly producer?: string;
  readonly policy?: PromotionAntiTheaterPolicy;
  /** Declared evidence hygiene, judged by the policy's allowBenchmarkGold / allowPrivateData. */
  readonly evidenceHygiene?: PromotionEvidenceHygiene;
}

/**
 * Decide + record a promotion for a receipt through the runtime's single promotion path (durable
 * ledger). Fail-closed: a failed/insufficient receipt yields a `reject`/`needs_human` DECISION, never
 * a throw. This is what makes "the harness promotes it" a governed, receipt-backed act.
 */
export function promoteReceipt(args: PromoteReceiptArgs): PromotionDecision {
  return args.os.promotion.decide({
    subject: { kind: args.subjectKind, id: args.subjectId },
    ...(args.producer !== undefined ? { producer: { id: args.producer, kind: "agent" as const } } : {}),
    receipts: [args.receipt],
    contract: args.os.contracts.createGroundTruthContract({
      subjectKind: args.subjectKind,
      requiredTrustTier: args.requiredTrustTier,
      allowedOracleKinds: ["execution"]
    }),
    ...(args.policy !== undefined ? { policy: args.policy } : {}),
    ...(args.evidenceHygiene !== undefined ? { evidenceHygiene: args.evidenceHygiene } : {})
  });
}

/** Best-effort message from an unknown throw. */
export function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
