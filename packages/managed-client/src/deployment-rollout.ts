/**
 * Browser-safe managed-client facade for enterprise deployment rollout operations:
 * dry-run preflight, progressive canary (`0% -> 10% -> 50% -> 100%`), atomic promotion,
 * instant rollback, zero-downtime versioned secret rotation, budget-ceiling recovery,
 * and verified atomic teardown.
 *
 * Strictly fetch/transport-only: imports no Node runtime modules and scrubs credentials
 * from all thrown errors.
 */
import type {
  OmegaApiPromise,
  OmegaJsonValue,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";
import { seg } from "./path-segment.js";

export type DeploymentRolloutState =
  | "staged"
  | "verifying"
  | "canary"
  | "live"
  | "rolling_back"
  | "rolled_back"
  | "failed"
  | "torn_down";

export interface DeploymentSloPolicyInput {
  readonly minHealthyReplicas?: number;
  readonly maxErrorRate?: number;
  readonly maxP95LatencyMs?: number;
  readonly maxBudgetBurnRateUsdPerHour?: number;
  readonly budgetCeilingUsd?: number;
  readonly minSamples?: number;
}

export interface DeploymentRolloutStatusView {
  readonly deploymentId: string;
  readonly name: string;
  readonly state: DeploymentRolloutState;
  readonly generation: number;
  readonly stableRevision: number;
  readonly candidateRevision?: number | null;
  readonly stableWeightBps: number;
  readonly candidateWeightBps: number;
  readonly manifestDigest: string;
  readonly budgetState?: "active" | "budget_stopped";
  readonly budgetCeilingUsd?: number;
  readonly budgetSpentUsd?: number;
}

export interface DeploymentDryRunRequest {
  readonly bundleSha256: string;
  readonly entrypoint: string;
  readonly envKeys?: readonly string[];
  readonly secretNames?: readonly string[];
  readonly capabilityGrants?: readonly string[];
  readonly stagesBps?: readonly number[];
  readonly budgetCeilingUsd?: number;
}

export interface DeploymentDryRunResponse {
  readonly ok: boolean;
  readonly manifestDigest: string;
  readonly secretScanPassed: boolean;
  readonly capabilityPreflightPassed: boolean;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
}

export interface DeploymentCanaryStartRequest {
  readonly manifestDigest: string;
  readonly stagesBps?: readonly number[];
  readonly sloPolicy?: DeploymentSloPolicyInput;
}

export interface DeploymentPromoteRequest {
  readonly expectedGeneration: number;
  readonly reason?: string;
}

export interface DeploymentRollbackRequest {
  readonly targetRevision?: number;
  readonly reason: string;
  readonly expectedGeneration?: number;
}

export interface DeploymentSecretRotateRequest {
  readonly name: string;
  readonly valueRef: string;
  readonly graceWindowMs?: number;
}

export interface DeploymentSecretRotateResponse {
  readonly name: string;
  readonly previousVersion?: number;
  readonly currentVersion: number;
  readonly ciphertextSha256: string;
  readonly graceUntilMs?: number;
}

export interface DeploymentBudgetRecoverRequest {
  readonly newCeilingUsd: number;
  readonly reason: string;
}

export interface DeploymentBudgetRecoverResponse {
  readonly deploymentId: string;
  readonly state: "active";
  readonly budgetEpoch: number;
  readonly ceilingUsd: number;
  readonly spentUsd: number;
  readonly remainingUsd: number;
}

export interface DeploymentTeardownReceiptView {
  readonly deploymentId: string;
  readonly clean: boolean;
  readonly remainingRoutes: number;
  readonly remainingTriggers: number;
  readonly remainingLeases: number;
  readonly remainingSecrets: number;
  readonly receiptSha256: string;
}

export interface OmegaDeploymentRolloutResource {
  dryRun(
    deploymentName: string,
    input: DeploymentDryRunRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<DeploymentDryRunResponse>;
  status(
    deploymentName: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<DeploymentRolloutStatusView>;
  startCanary(
    deploymentName: string,
    input: DeploymentCanaryStartRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<DeploymentRolloutStatusView>;
  promote(
    deploymentName: string,
    input: DeploymentPromoteRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<DeploymentRolloutStatusView>;
  rollback(
    deploymentName: string,
    input: DeploymentRollbackRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<DeploymentRolloutStatusView>;
  rotateSecret(
    deploymentName: string,
    input: DeploymentSecretRotateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<DeploymentSecretRotateResponse>;
  recoverBudget(
    deploymentName: string,
    input: DeploymentBudgetRecoverRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<DeploymentBudgetRecoverResponse>;
  teardown(
    deploymentName: string,
    input: { readonly confirm: true; readonly reason?: string },
    options?: OmegaRequestOptions
  ): OmegaApiPromise<DeploymentTeardownReceiptView>;
}

const SAFE_DEPLOYMENT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SHA256_REF = /^sha256:[a-f0-9]{64}$/;
const CANONICAL_SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function assertDeploymentName(name: string): string {
  if (typeof name !== "string" || !SAFE_DEPLOYMENT_NAME.test(name) || name.includes("..")) {
    throw new RangeError(`Invalid deployment name: ${JSON.stringify(name)}`);
  }
  return seg(name);
}

function assertSha256(value: string, field: string): void {
  if (typeof value !== "string" || !SHA256_REF.test(value)) {
    throw new RangeError(`${field} must be sha256:<64 lowercase hex>.`);
  }
}

function assertStagesBps(stages: readonly number[] | undefined): void {
  if (stages === undefined) return;
  if (stages.length < 2 || stages[0] !== 0 || stages[stages.length - 1] !== 10_000) {
    throw new RangeError("stagesBps must start at 0 and end at 10000.");
  }
  for (let i = 1; i < stages.length; i += 1) {
    const prev = stages[i - 1]!;
    const curr = stages[i]!;
    if (!Number.isSafeInteger(curr) || curr <= prev || curr > 10_000) {
      throw new RangeError("stagesBps must be strictly increasing integers in [0, 10000].");
    }
  }
}

function assertSecretRefNotRaw(valueRef: string): void {
  if (typeof valueRef !== "string" || valueRef.trim().length === 0) {
    throw new RangeError("Secret rotation requires a non-empty vault/env valueRef.");
  }
  if (!/^(?:vault|env|kms):[A-Za-z0-9._:/#-]+$/.test(valueRef)) {
    throw new RangeError(
      "Secret rotation accepts only a vault:/env:/kms: reference, never a raw plaintext secret value."
    );
  }
}

/** Create the browser-safe deployment rollout resource over an {@link OmegaTransport}. */
export function createDeploymentRolloutResource(
  transport: OmegaTransport
): OmegaDeploymentRolloutResource {
  return {
    dryRun(deploymentName, input, options) {
      const encoded = assertDeploymentName(deploymentName);
      assertSha256(input.bundleSha256, "bundleSha256");
      assertStagesBps(input.stagesBps);
      return transport.request<DeploymentDryRunResponse>({
        method: "POST",
        path: `/workspace/deployments/${encoded}/dry-run`,
        body: input as unknown as OmegaJsonValue,
        ...(options !== undefined ? { options } : {})
      });
    },

    status(deploymentName, options) {
      const encoded = assertDeploymentName(deploymentName);
      return transport.request<DeploymentRolloutStatusView>({
        method: "GET",
        path: `/workspace/deployments/${encoded}/rollout`,
        ...(options !== undefined ? { options } : {})
      });
    },

    startCanary(deploymentName, input, options) {
      const encoded = assertDeploymentName(deploymentName);
      assertSha256(input.manifestDigest, "manifestDigest");
      assertStagesBps(input.stagesBps);
      return transport.request<DeploymentRolloutStatusView>({
        method: "POST",
        path: `/workspace/deployments/${encoded}/canary`,
        body: input as unknown as OmegaJsonValue,
        ...(options !== undefined ? { options } : {})
      });
    },

    promote(deploymentName, input, options) {
      const encoded = assertDeploymentName(deploymentName);
      if (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 1) {
        throw new RangeError("expectedGeneration must be a positive safe integer.");
      }
      return transport.request<DeploymentRolloutStatusView>({
        method: "POST",
        path: `/workspace/deployments/${encoded}/promote`,
        body: input as unknown as OmegaJsonValue,
        ...(options !== undefined ? { options } : {})
      });
    },

    rollback(deploymentName, input, options) {
      const encoded = assertDeploymentName(deploymentName);
      if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
        throw new RangeError("Rollback requires a non-empty reason.");
      }
      if (input.targetRevision !== undefined && (!Number.isSafeInteger(input.targetRevision) || input.targetRevision < 1)) {
        throw new RangeError("targetRevision must be a positive safe integer.");
      }
      return transport.request<DeploymentRolloutStatusView>({
        method: "POST",
        path: `/workspace/deployments/${encoded}/rollback`,
        body: input as unknown as OmegaJsonValue,
        ...(options !== undefined ? { options } : {})
      });
    },

    rotateSecret(deploymentName, input, options) {
      const encoded = assertDeploymentName(deploymentName);
      if (!CANONICAL_SECRET_NAME.test(input.name)) {
        throw new RangeError(`Invalid secret name: ${JSON.stringify(input.name)}`);
      }
      assertSecretRefNotRaw(input.valueRef);
      return transport.request<DeploymentSecretRotateResponse>({
        method: "POST",
        path: `/workspace/deployments/${encoded}/secrets/rotate`,
        body: input as unknown as OmegaJsonValue,
        ...(options !== undefined ? { options } : {})
      });
    },

    recoverBudget(deploymentName, input, options) {
      const encoded = assertDeploymentName(deploymentName);
      if (!Number.isFinite(input.newCeilingUsd) || input.newCeilingUsd <= 0) {
        throw new RangeError("newCeilingUsd must be a positive finite number.");
      }
      if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
        throw new RangeError("Budget ceiling recovery requires a non-empty reason.");
      }
      return transport.request<DeploymentBudgetRecoverResponse>({
        method: "POST",
        path: `/workspace/deployments/${encoded}/budget/recover`,
        body: input as unknown as OmegaJsonValue,
        ...(options !== undefined ? { options } : {})
      });
    },

    teardown(deploymentName, input, options) {
      const encoded = assertDeploymentName(deploymentName);
      if (input.confirm !== true) {
        throw new RangeError("Teardown requires explicit confirm: true.");
      }
      return transport.request<DeploymentTeardownReceiptView>({
        method: "DELETE",
        path: `/workspace/deployments/${encoded}`,
        body: input as unknown as OmegaJsonValue,
        ...(options !== undefined ? { options } : {})
      });
    }
  };
}
