/**
 * Hosted sandbox providers for Omega. Each one implements the same `SandboxProvider` contract as the
 * local and container providers, so `runSandboxConformance` measures them with the same kit.
 *
 * - {@link createDaytonaSandboxProvider}: Daytona over its REST API (`DAYTONA_API_KEY`).
 * - {@link createE2BSandboxProvider}: E2B over its REST and Connect APIs (`E2B_API_KEY`).
 * - {@link createHostedSandbox}: the same providers as an agent-tool `Sandbox`.
 */
export type {
  HostedAuthProxyResponse,
  HostedAuthProxyRule,
  HostedBackend,
  HostedCodeArtifact,
  HostedCodeResult,
  HostedFileEntry,
  HostedGrepMatch,
  HostedImageLayer,
  HostedImageRecord,
  HostedPortInfo,
  HostedPreviewUrl,
  HostedProcessInfo,
  HostedRunOutputChunk,
  HostedRunRequest,
  HostedRunResult,
  HostedSandboxInfo,
  HostedSandboxMetrics,
  HostedSandboxResizeInput,
  HostedSandboxResizeResult,
  HostedSandboxResourceProfile,
  HostedSnapshotInfo,
  HostedStreamingRunRequest,
  HostedWarmPoolAutoscalerPolicy,
  HostedWarmPoolBucket,
  HostedWarmPoolStatus
} from "./backend.js";
export { HostedSandboxError, type HostedSandboxFailureReason } from "./errors.js";
export { assertSafeBaseUrl, type FetchLike } from "./http.js";
export { HostedSandboxProvider, createHostedSandboxProvider, type HostedSandboxProviderOptions } from "./provider.js";
export {
  DAYTONA_API_KEY_VARIABLE,
  DAYTONA_OWNER_LABEL,
  DAYTONA_OWNER_VALUE,
  createDaytonaBackend,
  createDaytonaSandboxProvider,
  type DaytonaOptions
} from "./daytona.js";
export {
  E2B_API_KEY_VARIABLE,
  E2B_OWNER_METADATA_KEY,
  E2B_OWNER_METADATA_VALUE,
  createE2BBackend,
  createE2BSandboxProvider,
  type E2BOptions
} from "./e2b.js";
export {
  OMEGA_FI_API_KEY_VARIABLE,
  OMEGA_FI_SECRET_KEY_VARIABLE,
  OMEGA_SANDBOX_API_KEY_VARIABLE,
  OMEGA_SANDBOX_BASE_URL_VARIABLE,
  createOmegaHostedBackend,
  createOmegaHostedSandbox,
  createOmegaHostedSandboxProvider,
  omegaOptionsFromPolicy,
  type OmegaHostedOptions
} from "./omega.js";
export {
  MODAL_OWNER_LABEL,
  MODAL_OWNER_VALUE,
  MODAL_TOKEN_ID_VARIABLE,
  MODAL_TOKEN_SECRET_VARIABLE,
  createModalBackend,
  createModalSandbox,
  createModalSandboxProvider,
  modalOptionsFromPolicy,
  type ModalOptions
} from "./modal.js";
export {
  ManagedHostedSandbox,
  SandboxImage,
  SandboxImageBuilder,
  SandboxImageManager,
  connectManagedHostedSandbox,
  createManagedHostedSandbox,
  type BuiltSandboxImage,
  type ManagedFileDownloadResult,
  type ManagedFileEditResult,
  type ManagedFileUploadResult,
  type ManagedHostedExecOptions,
  type ManagedHostedExecResult,
  type ManagedHostedSandboxAuthProxy,
  type ManagedHostedSandboxCode,
  type ManagedHostedSandboxFiles,
  type ManagedHostedSandboxGit,
  type ManagedHostedSandboxPorts,
  type ManagedHostedSandboxProcesses,
  type SandboxImageStep
} from "./client.js";
export {
  FRONTIER_SANDBOX_TEMPLATES,
  getFrontierTemplate,
  parseDockerfileSpec,
  type FrontierSandboxTemplate,
  type FrontierTemplateId,
  type ParsedDockerfileSpec
} from "./frontier-templates.js";
export {
  toLangChainSandboxBackend,
  type LangChainEditResult,
  type LangChainExecuteResponse,
  type LangChainFileDownloadResponse,
  type LangChainFileInfo,
  type LangChainFileUploadResponse,
  type LangChainGrepMatch,
  type LangChainSandboxBackendProtocol,
  type LangChainWriteResult
} from "./langchain-adapter.js";
export { buildDockerCliEnv, createDockerBackend, type DockerBackendOptions } from "./docker-backend.js";
export { createSandbox, type UnifiedSandboxOptions, type UnifiedSandboxProviderName } from "./unified-factory.js";
export { createDaytonaSandbox, createE2BSandbox, createHostedSandbox, type HostedSandboxOptions } from "./sandbox.js";
export {
  daytonaOptionsFromPolicy,
  e2bOptionsFromPolicy,
  registerHostedSandboxProviders,
  type HostedRegistrationOptions
} from "./register.js";
export {
  registerExtendedHostedSandboxProviders,
  registerModalSandboxProvider,
  registerOmegaHostedSandboxProvider,
  type ExtendedHostedRegistrationOptions
} from "./register-extended.js";
export {
  HOSTED_CLOUD_METADATA_HOSTNAMES,
  assertSafeHostedEgressAllowlist,
  isForbiddenMetadataAllowlistEntry,
  swarmWorkerEgressAllowlist
} from "./egress-guard.js";
export {
  DEFAULT_TRANSFER_CHUNK_BYTES,
  downloadFileVerified,
  uploadFileVerified,
  type VerifiedDownloadOptions,
  type VerifiedDownloadResult,
  type VerifiedUploadOptions,
  type VerifiedUploadReceipt
} from "./chunked-transfer.js";
export {
  HostedWarmPool,
  SEALED_SANDBOX_PRICING,
  SandboxMeteringLedger,
  SandboxSnapshotStateMachine,
  hourlyComputeRateUsd,
  type CheckedOutSandbox,
  type SandboxBillingState,
  type SandboxMeteringProfile,
  type SandboxMeteringSegment,
  type SandboxMeteringSummary,
  type SnapshotLifecycleState,
  type SnapshotStateMachineOptions,
  type VerifiedSnapshotRecord,
  type WarmPoolMetrics,
  type WarmPoolOptions
} from "./warm-pool.js";
export { isDangerousEnvKey, isSensitiveHostCredentialEnvName, truncateUtf8Bytes } from "./shell.js";
export {
  CoWBranchView,
  CoWWorkspaceOverlay,
  SpeculativeCoWForkRunner,
  type SpeculativeCoWForkRunnerOptions,
  type SpeculativeForkMetrics,
  type SpeculativeToolExecutor
} from "./speculative-fork.js";
