// packages/agent-server: the production `omega serve` (a Studio project behind a bearer token, health and
// graceful shutdown) and the pieces behind `omega deploy` (a deterministic project bundle, the local Docker
// deployer and the control-plane client with its wire contract).

export {
  DEFAULT_SERVE_GRACE_MS,
  DEFAULT_SERVE_HOST,
  DEFAULT_SERVE_PORT,
  startAgentServer,
  withoutServerToken,
  type AgentServerHandle,
  type AgentServerOptions,
  type DrainReport,
} from "./serve/agent-server.js";
export {
  createServeMemoryDreaming,
  type CreateServeMemoryDreamingInput,
  type ServeMemoryDreaming,
  type ServeMemoryDreamingOptions,
} from "./serve/memory-dreaming.js";
export {
  createServeOverloadGate,
  DEFAULT_SERVE_MAX_CONCURRENT_RUNS,
  DEFAULT_SERVE_OVERLOAD_RETRY_AFTER_SECONDS,
  resolveServeMaxConcurrentRuns,
  resolveServeOverloadRetryAfterSeconds,
  SERVE_MAX_CONCURRENT_RUNS_ENV,
  SERVE_OVERLOAD_RETRY_AFTER_ENV,
  type ServeOverloadGate,
  type ServeOverloadGateOptions,
  type ServeOverloadSnapshot,
} from "./serve/overload-gate.js";
export {
  prepareManagedRevisionServer,
  type ManagedRevisionOptions,
  type ManagedRevisionServer,
} from "./serve/managed-revision-server.js";
export type {
  RevisionActivationRequest,
  RevisionActivationReceipt,
  RevisionControlRuntime,
  RevisionControlState,
} from "./serve/revision-control.js";
export { startsRun } from "./serve/front-server.js";
export {
  createSwarmHub,
  type SwarmDispatchInput,
  type SwarmHeldLease,
  type SwarmHub,
  type SwarmHubOptions,
  type SwarmLease,
  type SwarmLeaseRequest,
  type SwarmMountOptions,
  type SwarmProgress,
  type SwarmResult,
  type SwarmWorkItem,
} from "./serve/mounts/swarm.js";
export { startLoopbackSwarmHub, type LoopbackSwarmHub } from "./serve/swarm-loopback.js";
export { DEV_RUN_EVENTS, startDevRunEvents } from "./serve/run-events/dev.js";
export {
  createSlackChannelHandler,
  type SlackChannelActor,
  type SlackChannelApproval,
  type SlackChannelHandler,
  type SlackChannelHandlerConfig,
  type SlackChannelHandlerOptions,
  type SlackChannelRunResult,
  type SlackChannelSecrets,
  type SlackChannelUpstream,
  type SlackChannelUpstreamRequest,
} from "./channels/slack-handler.js";
export {
  ChannelInbox,
  type ChannelInboxInput,
  type ChannelInboxItem,
  type ChannelInboxOptions,
  type InboxChannel,
} from "./serve/mounts/channel-inbox.js";
/** The Telegram update kinds omega serve's Telegram mount handles (messages and approval button presses): what a webhook must ask for. */
export { TELEGRAM_APPROVALS_ALLOWED_UPDATES } from "./serve/mounts/channels-telegram.js";
export {
  deploymentStamp,
  serveHealth,
  type ServeHealthBody,
  type ServeHealthStatus,
} from "./serve/health.js";
export { ServeOriginPolicy } from "./serve/origin-policy.js";
export {
  isServeTokenDigest,
  mintServeToken,
  resolveServeToken,
  SERVE_TOKEN_ENV,
  ServeTokenError,
  serveTokenDigest,
  writeServeTokenFile,
  type ServeToken,
  type ServeTokenOptions,
} from "./serve/token.js";

export {
  bundleProject,
  BundleError,
  DEFAULT_BUNDLE_MAX_BYTES,
  DEFAULT_BUNDLE_MAX_FILES,
  directoryExclusion,
  fileExclusion,
  isExcludedFromBundle,
  type BundleExclusion,
  type BundleExclusionReason,
  type BundleLimits,
  type ProjectBundle,
} from "./deploy/bundle.js";
export {
  bundleSecretFiles,
  withBundleSecretFiles,
  withBundleAllowedSecretFiles,
} from "./deploy/bundle-secret-files.js";
export { gzipDeterministic, readTar, TarError, writeTar, type TarEntry } from "./deploy/tar.js";
export {
  checkDeployProject,
  DeployProjectError,
  type DeployProjectCheckOptions,
  type DeployProject,
  type DeployProjectEntry,
} from "./deploy/project-check.js";
export {
  controlPlaneBase,
  deployEnvNameProblem,
  DEPLOYMENT_NAME_PATTERN,
  DEPLOYMENT_STATUSES,
  isDeploymentEnvironment,
  DEPLOYMENTS_PATH,
  DeployProtocolError,
  ENV_NAME_PATTERN,
  OMEGA_DEPLOY_PROTOCOL,
  parseDeploymentView,
  RESERVED_ENV_NAMES,
  type DeploymentBundle,
  type DeploymentCreateRequest,
  type DeploymentStatus,
  type DeploymentView,
} from "./deploy/protocol.js";
export {
  ControlPlaneError,
  deploymentIdempotencyKey,
  deploymentRequest,
  deploySizeRefusal,
  deployToControlPlane,
  type ControlPlaneDeployOptions,
  type DeploymentSizeRefusal,
  type DeployFetch,
} from "./deploy/control-plane.js";
export {
  BUNDLE_FILE_IN_CONTEXT,
  DEFAULT_BASE_IMAGE,
  DEFAULT_RUNTIME_IMAGE,
  PROJECT_DIR_IN_IMAGE,
  projectDockerfile,
  PUBLISHED_RUNTIME_DIGESTS,
  PUBLISHED_RUNTIME_REPOSITORY,
  publishedRuntimeImage,
  RUNTIME_CONTRACT,
  RUNTIME_CONTRACT_LABEL,
  RUNTIME_IMAGE_LABEL,
  RUNTIME_SOURCE_LABEL,
  runtimeDockerfile,
  SERVE_CONTAINER_PORT,
  STORE_IN_IMAGE,
  type ProjectDockerfileOptions,
} from "./deploy/dockerfile.js";
export {
  describeRuntimeSource,
  runtimeEntry,
  runtimeSource,
  type RuntimeSource,
} from "./deploy/runtime-source.js";
export {
  exportRuntimeImage,
  RUNTIME_IMAGE_ENV,
  type ExportRuntime,
  type ExportRuntimeOptions,
} from "./deploy/local-runtime.js";
export {
  DockerError,
  dockerOk,
  spawnDocker,
  type DockerCallOptions,
  type DockerResult,
  type DockerRunner,
} from "./deploy/docker-runner.js";
export {
  buildRuntimeImage,
  linkOmegaPackages,
  runtimeImageExists,
  runtimeImageState,
  stageRuntimeContext,
  type RuntimeContext,
  type RuntimeContextOptions,
  type RuntimeImageBuild,
  type RuntimeImageBuildReason,
  type RuntimeImageState,
} from "./deploy/runtime-image.js";
export {
  DEFAULT_RESOURCE_PREFIX,
  deploymentLabels,
  deploymentNameFrom,
  envSetSettingsMalformedMessage,
  LABELS,
  LocalDeployError,
  LocalEnvSetSettingsMalformed,
  localNames,
  readLocalRecord,
  recordDirectory,
  withLocalRecordLocked,
  tokenFileOf,
  readLocalTokenFile,
  LOCAL_TOKEN_FILE_MAX_BYTES,
  assertLocalDeploymentEnvironment,
  DEPLOY_ENVIRONMENT_ENV,
  localDeploymentEnvironmentKey,
  type LocalDeploymentEnvironment,
  type LocalDeploymentRecord,
  type LocalRevision,
  type LocalRevisionEnvironment,
  type LocalLimits,
  recordRelease,
  type LocalRecordRelease,
} from "./deploy/local-record.js";
export { type LocalRunStore, type LocalRunStoreKind } from "./deploy/local-run-store.js";
export {
  KEPT_REVISION_IMAGES,
  rollbackTargets,
  rollbackTargetsSentence,
} from "./deploy/local-image-history.js";
export { LocalLiveContainerForeign, LocalRetiredContainerForeign } from "./deploy/local-docker.js";
export { LiveRevisionUnproven, refuseUnprovenLiveEnvChange } from "./deploy/local-docker.js";
export {
  deployLocalDocker,
  rollbackLocalDocker,
  scaleLocalDocker,
  changeLocalDockerEnv,
  localDockerSizes,
  type LocalDockerSizes,
  stopLocalDocker,
  resumeLocalDocker,
  projectBuildArgs,
  runArgs,
  type LocalDeployment,
  type LocalRollback,
  type LocalLimitChange,
  type LocalImageDeployment,
  type LocalDockerDeployOptions,
  type RunPlan,
} from "./deploy/local-docker.js";
export {
  localDockerEvents,
  localDockerLogs,
  localDockerMetrics,
  localDockerRevisions,
  localDockerStatus,
  LOCAL_METRIC_NAMES,
  removeLabelledImages,
  teardownLocalDocker,
  previewTeardownLocalDocker,
  type TeardownPreview,
  type LocalDeploymentStatus,
  type LocalDrainingRevision,
  type LocalLogEvent,
  type LocalMetricName,
  type LocalMetrics,
  type LocalRevisionView,
  type TeardownReport,
} from "./deploy/local-docker-ops.js";
export {
  previewLocalResetSettings,
  type LocalResetSettingsPreview,
  type LocalResetSettingsPreviewOptions,
} from "./deploy/local-docker.js";
export { localDockerEnv, type LocalDockerEnv } from "./deploy/local-docker-env.js";
export {
  localDeploymentOwnedHere,
  recordedReleaseProvenHere,
  revisionNamesProvenHere,
} from "./deploy/local-docker-proof.js";
export {
  localDeploySecretsPath,
  readLocalDeploySecrets,
  writeLocalDeploySecrets,
  clearLocalDeploySecrets,
  LocalDeploySecretsRefused,
  type LocalDeploySecretsOptions,
} from "./deploy/local-deploy-secrets.js";
export {
  localDeployKeyFile,
  revisionSecretsProven,
  withReleaseBinding,
  withSecretsMac,
  LocalDeployKeyRefused,
} from "./deploy/local-revision-mac.js";
export {
  isEnvironmentName,
  isPrintableSecretName,
  isProcessControlName,
  isUncarriedSettingName,
} from "./deploy/environment-name.js";
export {
  localDockerList,
  localDockerEnvironmentRecords,
  type LocalDeploymentListing,
} from "./deploy/local-docker-list.js";
export { restartLocalDocker, type LocalRestart } from "./deploy/local-docker-restart.js";
export {
  rotateLocalDockerToken,
  type LocalRotateToken,
  type LocalRotateTokenOptions,
} from "./deploy/local-docker-rotate-token.js";
export { HealthWaitError, waitForHealth, type HealthWaitOptions } from "./deploy/health-wait.js";
// Packaging: the build key, the npm install plan, the image-stage registry and generator a control plane's
// builder shares with the local deployer, and the SBOM every project image carries.
export {
  ALLOWED_INSTRUCTIONS,
  DEFAULT_NODE_MAJOR,
  applyBuildOverrides,
  dockerfileLineProblem,
  parseBuildConfig,
  parseBuildOverrides,
  readBuildConfig,
  SUPPORTED_NODE_MAJORS,
  type BuildConfig,
  type BuildOverrides,
} from "./deploy/build-config.js";
export {
  defaultRuntimeProvidesPublishedCore,
  DependencyPlanError,
  INSTALL_FIX,
  LOCKFILES,
  planInstall,
  type InstallPlan,
  type PackageManagerName,
  type PlanInstallOptions,
} from "./deploy/deps/install-plan.js";
export { IMAGE_STAGES, planStages } from "./deploy/stages/index.js";
export { installCommand } from "./deploy/stages/node-dependencies.js";
export {
  DEPENDENCY_KEY_LABEL,
  dependencyImage,
  dependencyImageKey,
  dependencyImageTag,
  STAGE_GENERATOR_VERSION,
  type DependencyImageOptions,
  type DependencyImageSpec,
} from "./deploy/stages/generator.js";
export type { ImageStage, StageContext, StagePlan } from "./deploy/stages/types.js";
export {
  localDockerRunHistory,
  type LocalDockerRunHistoryOptions,
} from "./deploy/local-docker-runs.js";
export {
  LOCAL_BUILD_LOG_MAX_BYTES,
  maskRevisionOutput,
  readLastReleaseRunOf,
  readLocalBuildLog,
  readLocalReleaseLog,
  type LocalReleaseLog,
} from "./deploy/local-docker-buildlog.js";
export {
  escapeReleaseCommandForDisplay,
  ReleaseCommandFailed,
  ReleaseCommandUnproven,
  shortReleaseCommand,
} from "./deploy/local-docker-release.js";
export {
  localDockerVulnerabilities,
  OSV_URL,
  osvBaseUrl,
  type LocalDockerVulnerabilitiesOptions,
} from "./deploy/local-docker-vulns.js";
export {
  localDockerSbom,
  LOCAL_SBOM_MAX_BYTES,
  type LocalDockerSbom,
  type LocalDockerSbomOptions,
} from "./deploy/local-docker-sbom.js";
export {
  parseSbom,
  SBOM_COLLECTOR,
  SBOM_FILE_IN_IMAGE,
  SBOM_FORMAT,
  sbomInstructions,
  type Sbom,
  type SbomPackage,
  type SbomSummary,
} from "./deploy/sbom.js";
// The typed deployments client: every call a control plane that speaks omega-deploy/1 answers (create, list, get,
// health, logs, revisions, rollback, token rotation, delete and custom domains).
export {
  DEPLOYMENT_DOMAIN_CERTIFICATE_STATUSES,
  normalizeDeploymentHostname,
  type DeploymentDomain,
  type DeploymentDomainAdded,
  type DeploymentDomainRemoval,
  type DeploymentDomainVerification,
  DEPLOYMENT_HEALTH_STATUSES,
  DEPLOYMENT_REVISION_STATUSES,
  DeploymentClient,
  DeploymentClientError,
  type DeploymentChangeOptions,
  type DeploymentClientErrorCode,
  type DeploymentClientErrorDetails,
  type DeploymentClientOptions,
  type DeploymentControlPlane,
  type DeploymentCreateInput,
  type DeploymentDeleteReceipt,
  type DeploymentDetail,
  type DeploymentGithubSecretRotation,
  type DeploymentHealth,
  type DeploymentHealthReport,
  type DeploymentLogEnd,
  type DeploymentLogEvent,
  type DeploymentLogLine,
  type DeploymentLogOptions,
  type DeploymentLogSource,
  type DeploymentOperation,
  type DeploymentRevision,
  type DeploymentRevisionStatus,
  type DeploymentRevisions,
  type DeploymentRollbackOptions,
  type DeploymentRestartOptions,
  type DeploymentRedeployOptions,
  type DeploymentRotateTokenOptions,
  type DeploymentSummary,
  type DeploymentTokenRotation,
  type DeploymentEnvBudget,
  type DeploymentEnvChange,
  type DeploymentEnvChangeOptions,
  type DeploymentEnvNames,
  type DeploymentEnvSettings,
  DEFAULT_DEPLOYMENT_SIZE_OPTIONS,
  DEPLOYMENT_CPU_SIZES,
  DEPLOYMENT_GPU_SIZES,
  DEPLOYMENT_MAX_REPLICAS,
  DEPLOYMENT_SIZES,
  isGpuDeploymentSize,
  listDeploymentSizesWithFallback,
  type DeploymentCpuSizeName,
  type DeploymentGpuSizeName,
  type DeploymentScale,
  type DeploymentScaleChange,
  type DeploymentScaleOptions,
  type DeploymentSizeGpuSpec,
  type DeploymentSizesOptions,
  type DeploymentScalingEvent,
  type DeploymentScalingEvents,
  type DeploymentSizeChange,
  type DeploymentSizeName,
  type DeploymentSizeOption,
  type DeploymentSizeOptions,
} from "./deploy/client.js";
// Deployment alert rules and their notification targets (omega deploy alerts).
export {
  DEPLOYMENT_ALERT_METRICS,
  DEPLOYMENT_ALERT_STATES,
  DEPLOYMENT_ALERT_WINDOWS,
  type DeploymentAlert,
  type DeploymentAlertCreated,
  type DeploymentAlertMetric,
  type DeploymentAlertNotificationTarget,
  type DeploymentAlertRule,
  type DeploymentAlertRuleInput,
  type DeploymentAlertWindow,
} from "./deploy/client.js";
// A revision's SBOM and vulnerability report (omega deploy sbom, omega deploy vulnerabilities).
export {
  DEPLOYMENT_VULNERABILITY_SEVERITIES,
  type DeploymentOsVulnerabilityFinding,
  type DeploymentOsVulnerabilityMirror,
  type DeploymentRevisionSbom,
  type DeploymentRevisionVulnerabilities,
  type DeploymentSbomComponent,
  type DeploymentVulnerabilityFinding,
  type DeploymentVulnerabilitySeverity,
} from "./deploy/client.js";
// Deployment run-admission limits (omega deploy run-limits).
export { type DeploymentRunLimits, type DeploymentRunLimitsChange } from "./deploy/client.js";
export {
  type DeploymentAuditEvent,
  type DeploymentEventChanges,
  type DeploymentEvents,
  type DeploymentEventsDeletion,
  type DeploymentEventsIntegrity,
} from "./deploy/deployment-events.js";
// A deployment's indexed run history from its control plane (omega deploy run-history).
export {
  DEPLOYMENT_RUN_STATUSES,
  DEPLOYMENT_RUNS_CURSOR_MAX,
  DEPLOYMENT_RUNS_PAGE_MAX,
  type DeploymentRunRecord,
  type DeploymentRuns,
  type DeploymentRunsOptions,
  type DeploymentRunStatus,
} from "./deploy/deployment-runs.js";

// The project image of a local Docker deploy without the deploy: built under a tag (omega deploy build), or its
// Dockerfile and build context (omega deploy dockerfile).
export {
  BUILT_IMAGE_REVISION,
  buildLocalDockerImage,
  imageTagProblem,
  localDockerImageContext,
  type ImageBuild,
  type ImageBuildOptions,
  type ImageContext,
  type ProjectImageOptions,
} from "./deploy/image-build.js";
export type { ServeMemoryStoreOptions } from "./serve/memory-store.js";
export {
  serveDevRoutes,
  type ServeDevRoutes,
  type ServeDevRoutesOptions,
} from "./serve/dev-routes.js";
export {
  LocalSecretsNeededError,
  type SecretsNeededCommand,
  type SecretsNeededInvocation,
} from "./deploy/local-docker-secrets.js";
// The name status, start and the events page show for a recorded actor (one helper for every surface).
export { localActorKnownName, localActorName } from "./deploy/local-docker-events.js";
