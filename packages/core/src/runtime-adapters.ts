import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  agentReference,
  createAgentEndpoint,
  createAgentInteractionEvent,
  createAgentMessage,
  createAgentTask,
  type AgentEndpoint,
  type AgentInteractionEvent,
  type AgentMessage,
  type AgentReference,
  type AgentTask,
  type AgentTaskStatus,
  type InteractionTrace
} from "./agent-communication.js";
import {
  createAgentDeploymentAdapterReadiness,
  type AgentDeploymentAdapterCapability,
  type AgentDeploymentAdapterReadiness
} from "./deployments.js";
import { assertAllowedEnumValue, assertAllowedEnumValues } from "./enum-admission.js";
import { withFileLock } from "./file-lock.js";
import { nowIso } from "./id.js";
import { callRuntimeAdapterEndpoint, runtimeAdapterFailureStatus } from "./runtime-adapter-call.js";
import { assertRuntimeAdapterDispatchAllowed } from "./runtime-adapter-dispatch-guard.js";
import { redactSecretsInJsonObject, redactSecretsInJsonValue } from "./secret-redaction.js";
import {
  resolveOmegaSecretReference,
  type OmegaSecretProvider,
  type OmegaSecretReference,
  type OmegaSecretResolutionEvidence
} from "./secrets.js";
import type { OmegaConnectorAuth, OmegaConnectorDefinition, OmegaConnectorRisk } from "./connectors.js";
import type { AgentDeploymentTarget } from "./releases.js";
import type { ContentPart, JsonObject, JsonValue, Modality } from "./types.js";

export const OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL = "omega-runtime-adapter-bridge/v0" as const;

export type OmegaRuntimeAdapterKind = "agent_runtime" | "workflow_runtime" | "realtime_runtime" | "tool_runtime" | "hybrid_runtime";
export type OmegaRuntimeAdapterProtocol = "omega" | "a2a" | "mcp" | "ag_ui" | "realtime" | "openapi" | "webhook" | "custom";
export type OmegaRuntimeAdapterStatus = "ready" | "review_required" | "blocked";
export type OmegaRuntimeAdapterFindingSeverity = "info" | "warning" | "critical";
export type OmegaRuntimeAdapterFindingKind =
  | "missing_capability"
  | "missing_modality"
  | "missing_protocol"
  | "missing_credential"
  | "missing_secret"
  | "missing_evidence"
  | "missing_rollback";
export type OmegaRuntimeAdapterCapability =
  | "agent_run"
  | "workflow_run"
  | "workflow_resume"
  | "tool_call"
  | "streaming"
  | "checkpoint"
  | "human_handoff"
  | "multimodal_input"
  | "multimodal_output"
  | "memory_read"
  | "memory_write"
  | "context_lease"
  | "trace_export"
  | "metric_export"
  | "eval_export"
  | "secret_binding"
  | "sandbox"
  | "rollback"
  | "drift_monitor";
export type OmegaRuntimeAdapterInvocationStatus = "proposed" | "accepted" | "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "timed_out";
export type OmegaRuntimeAdapterCredentialKind = "bearer" | "header" | "api_key";
export type OmegaRuntimeAdapterCredentialStatus = "resolved" | "missing" | "invalid" | "not_required";
export type OmegaRuntimeAdapterLifecycleStatus = "proposed" | "accepted" | "rejected" | "promoted" | "retired";

export interface OmegaRuntimeAdapterCredentialBinding {
  readonly id?: string;
  readonly ref: string;
  readonly kind?: OmegaRuntimeAdapterCredentialKind;
  readonly secretRef?: OmegaSecretReference;
  readonly headerName?: string;
  readonly required?: boolean;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterCredentialEvidence {
  readonly id: string;
  readonly ref: string;
  readonly kind: OmegaRuntimeAdapterCredentialKind;
  readonly status: OmegaRuntimeAdapterCredentialStatus;
  readonly secretRef?: OmegaSecretReference;
  readonly secretResolution?: OmegaSecretResolutionEvidence;
  readonly headerName?: string;
  readonly resolvedAt?: string;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterManifest {
  readonly protocol: typeof OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL;
  readonly id: string;
  readonly name: string;
  readonly kind: OmegaRuntimeAdapterKind;
  readonly summary?: string;
  readonly adapterFamily?: string;
  readonly version?: string;
  readonly runtimeProtocols: readonly OmegaRuntimeAdapterProtocol[];
  readonly modalities: readonly Modality[];
  readonly capabilities: readonly OmegaRuntimeAdapterCapability[];
  readonly auth: readonly OmegaConnectorAuth[];
  readonly risk: OmegaConnectorRisk;
  readonly endpoint?: string;
  readonly statusEndpoint?: string;
  readonly credentialBindings?: readonly OmegaRuntimeAdapterCredentialBinding[];
  readonly requiredCredentialRefs: readonly string[];
  readonly requiredSecretRefs: readonly string[];
  readonly policyRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly tags: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaRuntimeAdapterManifestInput {
  readonly id: string;
  readonly name?: string;
  readonly kind?: OmegaRuntimeAdapterKind;
  readonly summary?: string;
  readonly adapterFamily?: string;
  readonly version?: string;
  readonly runtimeProtocols?: readonly OmegaRuntimeAdapterProtocol[];
  readonly modalities?: readonly Modality[];
  readonly capabilities?: readonly OmegaRuntimeAdapterCapability[];
  readonly auth?: readonly OmegaConnectorAuth[];
  readonly risk?: OmegaConnectorRisk;
  readonly endpoint?: string;
  readonly statusEndpoint?: string;
  readonly credentialBindings?: readonly OmegaRuntimeAdapterCredentialBinding[];
  readonly requiredCredentialRefs?: readonly string[];
  readonly requiredSecretRefs?: readonly string[];
  readonly policyRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterFinding {
  readonly id: string;
  readonly kind: OmegaRuntimeAdapterFindingKind;
  readonly severity: OmegaRuntimeAdapterFindingSeverity;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterReadiness {
  readonly protocol: typeof OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL;
  readonly id: string;
  readonly adapterId: string;
  readonly status: OmegaRuntimeAdapterStatus;
  readonly ready: boolean;
  readonly checkedAt: string;
  readonly fingerprint: string;
  readonly requiredCapabilities: readonly OmegaRuntimeAdapterCapability[];
  readonly observedCapabilities: readonly OmegaRuntimeAdapterCapability[];
  readonly missingCapabilities: readonly OmegaRuntimeAdapterCapability[];
  readonly requiredModalities: readonly Modality[];
  readonly observedModalities: readonly Modality[];
  readonly missingModalities: readonly Modality[];
  readonly requiredProtocols: readonly OmegaRuntimeAdapterProtocol[];
  readonly observedProtocols: readonly OmegaRuntimeAdapterProtocol[];
  readonly missingProtocols: readonly OmegaRuntimeAdapterProtocol[];
  readonly requiredCredentialRefs: readonly string[];
  readonly resolvedCredentialRefs: readonly string[];
  readonly missingCredentialRefs: readonly string[];
  readonly requiredSecretRefs: readonly string[];
  readonly resolvedSecretRefs: readonly string[];
  readonly missingSecretRefs: readonly string[];
  readonly requiredEvidenceRefs: readonly string[];
  readonly resolvedEvidenceRefs: readonly string[];
  readonly missingEvidenceRefs: readonly string[];
  readonly rollbackRef?: string;
  readonly findings: readonly OmegaRuntimeAdapterFinding[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterReadinessOptions {
  readonly checkedAt?: string;
  readonly requiredCapabilities?: readonly OmegaRuntimeAdapterCapability[];
  readonly requiredModalities?: readonly Modality[];
  readonly requiredProtocols?: readonly OmegaRuntimeAdapterProtocol[];
  readonly resolvedCredentialRefs?: readonly string[];
  readonly resolvedSecretRefs?: readonly string[];
  readonly requiredEvidenceRefs?: readonly string[];
  readonly resolvedEvidenceRefs?: readonly string[];
  readonly rollbackRef?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterManifestRecordCreateInput {
  readonly manifest: CreateOmegaRuntimeAdapterManifestInput | OmegaRuntimeAdapterManifest;
  readonly id?: string;
  readonly source?: string;
  readonly tags?: readonly string[];
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterManifestRecord {
  readonly id: string;
  readonly protocol: typeof OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL;
  readonly adapterId: string;
  readonly adapterKind: OmegaRuntimeAdapterKind;
  readonly createdAt: string;
  readonly fingerprint: string;
  readonly source?: string;
  readonly manifest: OmegaRuntimeAdapterManifest;
  readonly tags: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterManifestRecordFilter {
  readonly adapterId?: string;
  readonly kind?: OmegaRuntimeAdapterKind;
  readonly runtimeProtocol?: OmegaRuntimeAdapterProtocol;
  readonly capability?: OmegaRuntimeAdapterCapability;
  readonly source?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface OmegaRuntimeAdapterReadinessRecordCreateInput {
  readonly readiness: OmegaRuntimeAdapterReadiness;
  readonly id?: string;
  readonly source?: string;
  readonly tags?: readonly string[];
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterReadinessRecord {
  readonly id: string;
  readonly protocol: typeof OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL;
  readonly adapterId: string;
  readonly status: OmegaRuntimeAdapterStatus;
  readonly ready: boolean;
  readonly checkedAt: string;
  readonly createdAt: string;
  readonly fingerprint: string;
  readonly source?: string;
  readonly readiness: OmegaRuntimeAdapterReadiness;
  readonly tags: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterReadinessRecordFilter {
  readonly adapterId?: string;
  readonly status?: OmegaRuntimeAdapterStatus;
  readonly ready?: boolean;
  readonly source?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface OmegaRuntimeAdapterLifecycle {
  readonly protocol: typeof OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL;
  readonly id: string;
  readonly adapterId: string;
  readonly status: OmegaRuntimeAdapterLifecycleStatus;
  readonly reviewedAt: string;
  readonly reviewerId?: string;
  readonly reason?: string;
  readonly readinessRef?: string;
  readonly invocationRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly policyRefs: readonly string[];
  readonly rollbackRef?: string;
  readonly expiresAt?: string;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaRuntimeAdapterLifecycleInput {
  readonly adapterId: string;
  readonly status: OmegaRuntimeAdapterLifecycleStatus;
  readonly reviewedAt?: string;
  readonly reviewerId?: string;
  readonly reason?: string;
  readonly readinessRef?: string;
  readonly invocationRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly policyRefs?: readonly string[];
  readonly rollbackRef?: string;
  readonly expiresAt?: string;
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterLifecycleRecordCreateInput {
  readonly lifecycle: CreateOmegaRuntimeAdapterLifecycleInput | OmegaRuntimeAdapterLifecycle;
  readonly id?: string;
  readonly source?: string;
  readonly tags?: readonly string[];
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterLifecycleRecord {
  readonly id: string;
  readonly protocol: typeof OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL;
  readonly adapterId: string;
  readonly status: OmegaRuntimeAdapterLifecycleStatus;
  readonly reviewedAt: string;
  readonly createdAt: string;
  readonly fingerprint: string;
  readonly source?: string;
  readonly lifecycle: OmegaRuntimeAdapterLifecycle;
  readonly tags: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterLifecycleRecordFilter {
  readonly adapterId?: string;
  readonly status?: OmegaRuntimeAdapterLifecycleStatus;
  readonly source?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface OmegaRuntimeAdapterInvocation {
  readonly id: string;
  readonly adapterId: string;
  readonly operation: OmegaRuntimeAdapterCapability;
  readonly objective: string;
  readonly status: OmegaRuntimeAdapterInvocationStatus;
  readonly parentInvocationId?: string;
  readonly rootInvocationId?: string;
  readonly childInvocationRefs?: readonly string[];
  readonly conversationId?: string;
  readonly input?: string | readonly ContentPart[];
  readonly output?: string | readonly ContentPart[];
  readonly artifactRefs?: readonly string[];
  readonly traceRefs?: readonly string[];
  readonly expectedEvidence?: readonly string[];
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaRuntimeAdapterInvocationInput {
  readonly id?: string;
  readonly adapterId: string;
  readonly operation: OmegaRuntimeAdapterCapability;
  readonly objective: string;
  readonly status?: OmegaRuntimeAdapterInvocationStatus;
  readonly parentInvocationId?: string;
  readonly rootInvocationId?: string;
  readonly childInvocationRefs?: readonly string[];
  readonly conversationId?: string;
  readonly input?: string | readonly ContentPart[];
  readonly output?: string | readonly ContentPart[];
  readonly artifactRefs?: readonly string[];
  readonly traceRefs?: readonly string[];
  readonly expectedEvidence?: readonly string[];
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly metadata?: JsonObject;
}

export interface UpdateOmegaRuntimeAdapterInvocationInput {
  readonly status?: OmegaRuntimeAdapterInvocationStatus;
  readonly parentInvocationId?: string;
  readonly rootInvocationId?: string;
  readonly childInvocationRefs?: readonly string[];
  readonly output?: string | readonly ContentPart[];
  readonly artifactRefs?: readonly string[];
  readonly traceRefs?: readonly string[];
  readonly expectedEvidence?: readonly string[];
  readonly completedAt?: string;
  readonly metadata?: JsonObject;
  readonly updatedAt?: string;
}

export interface OmegaRuntimeAdapterInvocationRecordCreateInput {
  readonly invocation: CreateOmegaRuntimeAdapterInvocationInput | OmegaRuntimeAdapterInvocation;
  readonly id?: string;
  readonly source?: string;
  readonly tags?: readonly string[];
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterInvocationRecord {
  readonly id: string;
  readonly protocol: typeof OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL;
  readonly adapterId: string;
  readonly operation: OmegaRuntimeAdapterCapability;
  readonly status: OmegaRuntimeAdapterInvocationStatus;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly createdAt: string;
  readonly fingerprint: string;
  readonly source?: string;
  readonly invocation: OmegaRuntimeAdapterInvocation;
  readonly tags: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterInvocationRecordFilter {
  readonly invocationId?: string;
  readonly parentInvocationId?: string;
  readonly rootInvocationId?: string;
  readonly childInvocationRef?: string;
  readonly adapterId?: string;
  readonly operation?: OmegaRuntimeAdapterCapability;
  readonly status?: OmegaRuntimeAdapterInvocationStatus;
  readonly source?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface OmegaRuntimeAdapterBridgeDispatchInput {
  readonly id?: string;
  readonly operation: OmegaRuntimeAdapterCapability;
  readonly objective: string;
  readonly parentInvocationId?: string;
  readonly rootInvocationId?: string;
  readonly childInvocationRefs?: readonly string[];
  readonly conversationId?: string;
  readonly input?: string | readonly ContentPart[];
  readonly expectedEvidence?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterBridgeDispatchOptions {
  readonly endpoint?: string;
  readonly fetch?: typeof fetch;
  readonly headers?: Record<string, string>;
  readonly credentialProvider?: OmegaSecretProvider;
  readonly credentialBindings?: readonly OmegaRuntimeAdapterCredentialBinding[];
  /** Per call, covering the reply body. Default 120000 ms; a call that passes it is recorded `timed_out`. */
  readonly timeoutMs?: number;
  /** The caller's abort: the call ends `cancelled` and the peer's connection is closed. */
  readonly signal?: AbortSignal;
  /** The most bytes the reply may carry. Default 8 MiB; a larger reply fails the call. */
  readonly maxResponseBytes?: number;
  readonly now?: () => string;
  /**
   * The adapter's latest lifecycle record. When it is given, a `retired` or `rejected` adapter is
   * refused with `RuntimeAdapterDispatchRefusedError` before anything is resolved or sent, as the CLI
   * does. When it is absent, no lifecycle check runs.
   */
  readonly lifecycle?: {
    readonly id?: string;
    readonly status: OmegaRuntimeAdapterLifecycleStatus;
    readonly reason?: string;
    readonly reviewedAt?: string;
  };
}

export interface OmegaRuntimeAdapterBridgeDispatchResult {
  readonly invocation: OmegaRuntimeAdapterInvocation;
  readonly request: JsonObject;
  readonly response: JsonObject;
}

export interface OmegaRuntimeAdapterBridgeStatusPollOptions {
  readonly endpoint?: string;
  readonly fetch?: typeof fetch;
  readonly headers?: Record<string, string>;
  readonly credentialProvider?: OmegaSecretProvider;
  readonly credentialBindings?: readonly OmegaRuntimeAdapterCredentialBinding[];
  readonly method?: "GET" | "POST";
  /** Per poll, covering the reply body. Default 120000 ms. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxResponseBytes?: number;
  readonly now?: () => string;
}

export interface OmegaRuntimeAdapterBridgeStatusPollResult {
  /** The updated invocation, or the invocation unchanged when the poll was `blocked`. */
  readonly invocation: OmegaRuntimeAdapterInvocation;
  readonly request: JsonObject;
  readonly response: JsonObject;
  /**
   * `true` when the poll never reached the runtime because a required credential did not resolve.
   * The invocation is then returned unchanged, so storing the result keeps the last real status.
   */
  readonly blocked?: true;
}

export interface OmegaRuntimeAdapterRegistry {
  saveManifest(input: OmegaRuntimeAdapterManifestRecordCreateInput | OmegaRuntimeAdapterManifestRecord): Promise<OmegaRuntimeAdapterManifestRecord>;
  getManifest(idOrAdapterId: string): Promise<OmegaRuntimeAdapterManifestRecord | undefined>;
  listManifests(filter?: OmegaRuntimeAdapterManifestRecordFilter): Promise<OmegaRuntimeAdapterManifestRecord[]>;
  saveReadiness(input: OmegaRuntimeAdapterReadinessRecordCreateInput | OmegaRuntimeAdapterReadinessRecord): Promise<OmegaRuntimeAdapterReadinessRecord>;
  getReadiness(id: string): Promise<OmegaRuntimeAdapterReadinessRecord | undefined>;
  listReadiness(filter?: OmegaRuntimeAdapterReadinessRecordFilter): Promise<OmegaRuntimeAdapterReadinessRecord[]>;
  latestReadiness(adapterId: string): Promise<OmegaRuntimeAdapterReadinessRecord | undefined>;
  saveInvocation(input: OmegaRuntimeAdapterInvocationRecordCreateInput | OmegaRuntimeAdapterInvocationRecord): Promise<OmegaRuntimeAdapterInvocationRecord>;
  getInvocation(id: string): Promise<OmegaRuntimeAdapterInvocationRecord | undefined>;
  listInvocations(filter?: OmegaRuntimeAdapterInvocationRecordFilter): Promise<OmegaRuntimeAdapterInvocationRecord[]>;
  latestInvocation(adapterId: string): Promise<OmegaRuntimeAdapterInvocationRecord | undefined>;
  saveLifecycle(input: OmegaRuntimeAdapterLifecycleRecordCreateInput | OmegaRuntimeAdapterLifecycleRecord): Promise<OmegaRuntimeAdapterLifecycleRecord>;
  getLifecycle(id: string): Promise<OmegaRuntimeAdapterLifecycleRecord | undefined>;
  listLifecycle(filter?: OmegaRuntimeAdapterLifecycleRecordFilter): Promise<OmegaRuntimeAdapterLifecycleRecord[]>;
  latestLifecycle(adapterId: string): Promise<OmegaRuntimeAdapterLifecycleRecord | undefined>;
}

interface OmegaRuntimeAdapterRegistryPayload {
  readonly version: 1;
  readonly manifests: readonly OmegaRuntimeAdapterManifestRecord[];
  readonly readiness: readonly OmegaRuntimeAdapterReadinessRecord[];
  readonly invocations?: readonly OmegaRuntimeAdapterInvocationRecord[];
  readonly lifecycle?: readonly OmegaRuntimeAdapterLifecycleRecord[];
}

interface ResolvedRuntimeAdapterCredentials {
  readonly evidence: readonly OmegaRuntimeAdapterCredentialEvidence[];
  readonly headers: Record<string, string>;
  readonly blocked: boolean;
}

export interface OmegaRuntimeAdapterInvocationMappingOptions {
  readonly local: AgentReference | AgentEndpoint;
  readonly remote: AgentReference | AgentEndpoint;
  readonly traceId?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterEndpointOptions {
  readonly id?: string;
  readonly agentId?: string;
  readonly trustDomain?: string;
  readonly policyRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaRuntimeAdapterConnectorOptions {
  readonly category?: string;
  /**
   * The bridge's tool names, each one you register. Without them the connector is `planned`, with
   * `runtime_bridge_invoke`, `runtime_bridge_trace` and `runtime_bridge_checkpoint` as `plannedTools`: no
   * executor ships for those.
   */
  readonly tools?: readonly string[];
  readonly skills?: readonly string[];
  readonly sourceTags?: readonly string[];
}

/**
 * Validates every enum-valued field of a manifest against the canonical lists.
 * Save and load share these lists, so a manifest that saves is a manifest that loads.
 */
export function assertOmegaRuntimeAdapterManifestEnums(input: {
  readonly kind?: unknown;
  readonly runtimeProtocols?: readonly unknown[];
  readonly modalities?: readonly unknown[];
  readonly capabilities?: readonly unknown[];
}): void {
  const subject = "Runtime adapter manifest";
  if (input.kind !== undefined) {
    assertAllowedEnumValue({ subject, field: "kind", value: input.kind, allowed: RUNTIME_ADAPTER_KINDS });
  }
  if (input.runtimeProtocols !== undefined) {
    assertAllowedEnumValues({ subject, field: "runtimeProtocols", values: input.runtimeProtocols, allowed: RUNTIME_ADAPTER_PROTOCOLS });
  }
  if (input.modalities !== undefined) {
    assertAllowedEnumValues({ subject, field: "modalities", values: input.modalities, allowed: MODALITIES });
  }
  if (input.capabilities !== undefined) {
    assertAllowedEnumValues({ subject, field: "capabilities", values: input.capabilities, allowed: RUNTIME_ADAPTER_CAPABILITIES });
  }
}

export function createOmegaRuntimeAdapterManifest(input: CreateOmegaRuntimeAdapterManifestInput): OmegaRuntimeAdapterManifest {
  // Reject unsupported enum values HERE, against the same lists the loader's type
  // guards use. Without this the write succeeds, the record reaches the store, and
  // every later list/get silently drops it because the loader refuses to parse it.
  assertOmegaRuntimeAdapterManifestEnums(input);
  const capabilities = uniqueRuntimeCapabilities(input.capabilities ?? defaultRuntimeAdapterCapabilities(input.kind ?? "hybrid_runtime"));
  const runtimeProtocols = uniqueRuntimeProtocols(input.runtimeProtocols ?? ["custom"]);
  const modalities = uniqueModalities(input.modalities ?? modalitiesFromRuntimeCapabilities(capabilities));
  const credentialBindings = normalizeRuntimeAdapterCredentialBindings(input.credentialBindings ?? []);
  const tags = uniqueStrings(["runtime", "adapter", "bridge", ...(input.tags ?? [])]);
  const requiredCredentialRefs = uniqueStrings([
    ...(input.requiredCredentialRefs ?? []),
    ...credentialBindings.filter((binding) => binding.required !== false).map((binding) => binding.ref)
  ]);
  return cleanObject({
    protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
    id: sanitizeId(input.id),
    name: input.name ?? titleFromId(input.id),
    kind: input.kind ?? "hybrid_runtime",
    summary: input.summary,
    adapterFamily: input.adapterFamily,
    version: input.version,
    runtimeProtocols,
    modalities,
    capabilities,
    auth: uniqueConnectorAuth(input.auth ?? ["api_key"]),
    risk: input.risk ?? "high",
    endpoint: input.endpoint,
    statusEndpoint: input.statusEndpoint,
    credentialBindings: credentialBindings.length > 0 ? credentialBindings : undefined,
    requiredCredentialRefs,
    requiredSecretRefs: uniqueStrings(input.requiredSecretRefs ?? []),
    policyRefs: uniqueStrings(input.policyRefs ?? []),
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    tags,
    metadata: input.metadata
  }) as unknown as OmegaRuntimeAdapterManifest;
}

export function createOmegaRuntimeAdapterReadiness(
  manifest: OmegaRuntimeAdapterManifest,
  options: OmegaRuntimeAdapterReadinessOptions = {}
): OmegaRuntimeAdapterReadiness {
  const checkedAt = options.checkedAt ?? nowIso();
  const requiredCapabilities = uniqueRuntimeCapabilities(options.requiredCapabilities ?? requiredRuntimeCapabilitiesForKind(manifest.kind));
  const observedCapabilities = uniqueRuntimeCapabilities(manifest.capabilities);
  const missingCapabilities = requiredCapabilities.filter((item) => !observedCapabilities.includes(item));
  const requiredModalities = uniqueModalities(options.requiredModalities ?? requiredModalitiesForKind(manifest.kind));
  const observedModalities = uniqueModalities(manifest.modalities);
  const missingModalities = requiredModalities.filter((item) => !observedModalities.includes(item));
  const requiredProtocols = uniqueRuntimeProtocols(options.requiredProtocols ?? requiredProtocolsForCapabilities(requiredCapabilities));
  const observedProtocols = uniqueRuntimeProtocols(manifest.runtimeProtocols);
  const missingProtocols = requiredProtocols.filter((item) => !observedProtocols.includes(item));
  const requiredCredentialRefs = uniqueStrings(manifest.requiredCredentialRefs);
  const resolvedCredentialRefs = uniqueStrings(options.resolvedCredentialRefs ?? []);
  const missingCredentialRefs = requiredCredentialRefs.filter((item) => !resolvedCredentialRefs.includes(item));
  const requiredSecretRefs = uniqueStrings(manifest.requiredSecretRefs);
  const resolvedSecretRefs = uniqueStrings(options.resolvedSecretRefs ?? []);
  const missingSecretRefs = requiredSecretRefs.filter((item) => !resolvedSecretRefs.includes(item));
  const requiredEvidenceRefs = uniqueStrings(options.requiredEvidenceRefs ?? []);
  const resolvedEvidenceRefs = uniqueStrings([...manifest.evidenceRefs, ...(options.resolvedEvidenceRefs ?? [])]);
  const missingEvidenceRefs = requiredEvidenceRefs.filter((item) => !resolvedEvidenceRefs.includes(item));
  const findings: OmegaRuntimeAdapterFinding[] = [
    ...missingCapabilities.map((capability) => runtimeAdapterFinding(manifest, "missing_capability", "critical", `Runtime adapter ${manifest.id} is missing required capability ${capability}.`, { capability })),
    ...missingModalities.map((modality) => runtimeAdapterFinding(manifest, "missing_modality", "critical", `Runtime adapter ${manifest.id} is missing required modality ${modality}.`, { modality })),
    ...missingProtocols.map((runtimeProtocol) => runtimeAdapterFinding(manifest, "missing_protocol", "critical", `Runtime adapter ${manifest.id} is missing required protocol ${runtimeProtocol}.`, { runtimeProtocol })),
    ...missingCredentialRefs.map((credentialRef) => runtimeAdapterFinding(manifest, "missing_credential", "critical", `Runtime adapter ${manifest.id} is missing credential ref ${credentialRef}.`, { credentialRef })),
    ...missingSecretRefs.map((secretRef) => runtimeAdapterFinding(manifest, "missing_secret", "critical", `Runtime adapter ${manifest.id} is missing secret ref ${secretRef}.`, { secretRef })),
    ...missingEvidenceRefs.map((evidenceRef) => runtimeAdapterFinding(manifest, "missing_evidence", "warning", `Runtime adapter ${manifest.id} is missing evidence ref ${evidenceRef}.`, { evidenceRef }))
  ];
  if (requiredCapabilities.includes("rollback") && options.rollbackRef === undefined) {
    findings.push(runtimeAdapterFinding(manifest, "missing_rollback", "critical", `Runtime adapter ${manifest.id} requires rollback evidence before promotion.`));
  }
  const status = runtimeAdapterStatus(findings);
  const ready = status === "ready";
  const fingerprintPayload = cleanObject({
    adapterId: manifest.id,
    checkedAt,
    requiredCapabilities,
    observedCapabilities,
    missingCapabilities,
    requiredModalities,
    observedModalities,
    missingModalities,
    requiredProtocols,
    observedProtocols,
    missingProtocols,
    requiredCredentialRefs,
    resolvedCredentialRefs,
    missingCredentialRefs,
    requiredSecretRefs,
    resolvedSecretRefs,
    missingSecretRefs,
    requiredEvidenceRefs,
    resolvedEvidenceRefs,
    missingEvidenceRefs,
    rollbackRef: options.rollbackRef,
    findings: findings.map((finding) => cleanObject({ kind: finding.kind, severity: finding.severity, summary: finding.summary }))
  });
  const fingerprint = stableFingerprint(fingerprintPayload);
  return cleanObject({
    protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
    id: `runtime_adapter_${manifest.id}_${fingerprint.slice(0, 12)}`,
    adapterId: manifest.id,
    status,
    ready,
    checkedAt,
    fingerprint,
    requiredCapabilities,
    observedCapabilities,
    missingCapabilities,
    requiredModalities,
    observedModalities,
    missingModalities,
    requiredProtocols,
    observedProtocols,
    missingProtocols,
    requiredCredentialRefs,
    resolvedCredentialRefs,
    missingCredentialRefs,
    requiredSecretRefs,
    resolvedSecretRefs,
    missingSecretRefs,
    requiredEvidenceRefs,
    resolvedEvidenceRefs,
    missingEvidenceRefs,
    rollbackRef: options.rollbackRef,
    findings,
    summary: ready
      ? `Runtime adapter ${manifest.id} is ready.`
      : `Runtime adapter ${manifest.id} has ${findings.length} readiness finding${findings.length === 1 ? "" : "s"}.`,
    metadata: options.metadata
  }) as unknown as OmegaRuntimeAdapterReadiness;
}

export function createOmegaRuntimeAdapterLifecycle(
  input: CreateOmegaRuntimeAdapterLifecycleInput
): OmegaRuntimeAdapterLifecycle {
  const adapterId = sanitizeId(input.adapterId);
  const reviewedAt = input.reviewedAt ?? nowIso();
  const invocationRefs = uniqueStrings(input.invocationRefs ?? []);
  const evidenceRefs = uniqueStrings(input.evidenceRefs ?? []);
  const policyRefs = uniqueStrings(input.policyRefs ?? []);
  const fingerprintPayload = cleanObject({
    adapterId,
    status: input.status,
    reviewedAt,
    reviewerId: input.reviewerId,
    reason: input.reason,
    readinessRef: input.readinessRef,
    invocationRefs,
    evidenceRefs,
    policyRefs,
    rollbackRef: input.rollbackRef,
    expiresAt: input.expiresAt
  });
  const fingerprint = stableFingerprint(fingerprintPayload);
  return cleanObject({
    protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
    id: `runtime_adapter_lifecycle_${adapterId}_${input.status}_${fingerprint.slice(0, 12)}`,
    adapterId,
    status: input.status,
    reviewedAt,
    reviewerId: input.reviewerId,
    reason: input.reason,
    readinessRef: input.readinessRef,
    invocationRefs,
    evidenceRefs,
    policyRefs,
    rollbackRef: input.rollbackRef,
    expiresAt: input.expiresAt,
    summary: input.summary ?? runtimeAdapterLifecycleSummary(adapterId, input.status, input.reason),
    metadata: redactSensitiveJsonObject(input.metadata)
  }) as unknown as OmegaRuntimeAdapterLifecycle;
}

export function omegaRuntimeAdapterReadinessToJson(readiness: OmegaRuntimeAdapterReadiness): JsonObject {
  return cleanObject({
    protocol: readiness.protocol,
    id: readiness.id,
    adapterId: readiness.adapterId,
    status: readiness.status,
    ready: readiness.ready,
    checkedAt: readiness.checkedAt,
    fingerprint: readiness.fingerprint,
    requiredCapabilities: [...readiness.requiredCapabilities],
    observedCapabilities: [...readiness.observedCapabilities],
    missingCapabilities: [...readiness.missingCapabilities],
    requiredModalities: [...readiness.requiredModalities],
    observedModalities: [...readiness.observedModalities],
    missingModalities: [...readiness.missingModalities],
    requiredProtocols: [...readiness.requiredProtocols],
    observedProtocols: [...readiness.observedProtocols],
    missingProtocols: [...readiness.missingProtocols],
    requiredCredentialRefs: [...readiness.requiredCredentialRefs],
    resolvedCredentialRefs: [...readiness.resolvedCredentialRefs],
    missingCredentialRefs: [...readiness.missingCredentialRefs],
    requiredSecretRefs: [...readiness.requiredSecretRefs],
    resolvedSecretRefs: [...readiness.resolvedSecretRefs],
    missingSecretRefs: [...readiness.missingSecretRefs],
    requiredEvidenceRefs: [...readiness.requiredEvidenceRefs],
    resolvedEvidenceRefs: [...readiness.resolvedEvidenceRefs],
    missingEvidenceRefs: [...readiness.missingEvidenceRefs],
    rollbackRef: readiness.rollbackRef,
    findings: readiness.findings.map(runtimeAdapterFindingToJson),
    summary: readiness.summary,
    metadata: readiness.metadata
  });
}

export function omegaRuntimeAdapterLifecycleToJson(lifecycle: OmegaRuntimeAdapterLifecycle): JsonObject {
  return cleanObject({
    protocol: lifecycle.protocol,
    id: lifecycle.id,
    adapterId: lifecycle.adapterId,
    status: lifecycle.status,
    reviewedAt: lifecycle.reviewedAt,
    reviewerId: lifecycle.reviewerId,
    reason: lifecycle.reason,
    readinessRef: lifecycle.readinessRef,
    invocationRefs: [...lifecycle.invocationRefs],
    evidenceRefs: [...lifecycle.evidenceRefs],
    policyRefs: [...lifecycle.policyRefs],
    rollbackRef: lifecycle.rollbackRef,
    expiresAt: lifecycle.expiresAt,
    summary: lifecycle.summary,
    metadata: redactSensitiveJsonObject(lifecycle.metadata)
  });
}

export function omegaRuntimeAdapterManifestToJson(manifest: OmegaRuntimeAdapterManifest): JsonObject {
  return cleanObject({
    protocol: manifest.protocol,
    id: manifest.id,
    name: manifest.name,
    kind: manifest.kind,
    summary: manifest.summary,
    adapterFamily: manifest.adapterFamily,
    version: manifest.version,
    runtimeProtocols: [...manifest.runtimeProtocols],
    modalities: [...manifest.modalities],
    capabilities: [...manifest.capabilities],
    auth: [...manifest.auth],
    risk: manifest.risk,
    endpoint: manifest.endpoint,
    statusEndpoint: manifest.statusEndpoint,
    credentialBindings: manifest.credentialBindings !== undefined ? manifest.credentialBindings.map(runtimeAdapterCredentialBindingToJson) : undefined,
    requiredCredentialRefs: [...manifest.requiredCredentialRefs],
    requiredSecretRefs: [...manifest.requiredSecretRefs],
    policyRefs: [...manifest.policyRefs],
    evidenceRefs: [...manifest.evidenceRefs],
    tags: [...manifest.tags],
    metadata: manifest.metadata
  });
}

export function createOmegaRuntimeAdapterInvocation(input: CreateOmegaRuntimeAdapterInvocationInput): OmegaRuntimeAdapterInvocation {
  const startedAt = input.startedAt ?? nowIso();
  const status = input.status ?? "proposed";
  const fingerprintPayload = cleanObject({
    adapterId: sanitizeId(input.adapterId),
    operation: input.operation,
    objective: input.objective,
    status,
    parentInvocationId: input.parentInvocationId,
    rootInvocationId: input.rootInvocationId,
    childInvocationRefs: input.childInvocationRefs !== undefined ? [...input.childInvocationRefs] : undefined,
    conversationId: input.conversationId,
    input: input.input,
    output: input.output,
    artifactRefs: input.artifactRefs !== undefined ? [...input.artifactRefs] : undefined,
    traceRefs: input.traceRefs !== undefined ? [...input.traceRefs] : undefined,
    expectedEvidence: input.expectedEvidence !== undefined ? [...input.expectedEvidence] : undefined,
    startedAt,
    completedAt: input.completedAt
  });
  const id = input.id ?? `runtime_adapter_invocation_${sanitizeId(input.adapterId)}_${stableFingerprint(fingerprintPayload).slice(0, 12)}`;
  return cleanObject({
    id: sanitizeId(id),
    adapterId: sanitizeId(input.adapterId),
    operation: input.operation,
    objective: input.objective,
    status,
    parentInvocationId: input.parentInvocationId !== undefined ? sanitizeId(input.parentInvocationId) : undefined,
    rootInvocationId: input.rootInvocationId !== undefined ? sanitizeId(input.rootInvocationId) : undefined,
    childInvocationRefs: input.childInvocationRefs !== undefined ? uniqueStrings(input.childInvocationRefs) : undefined,
    conversationId: input.conversationId,
    input: input.input,
    output: input.output,
    artifactRefs: input.artifactRefs !== undefined ? uniqueStrings(input.artifactRefs) : undefined,
    traceRefs: input.traceRefs !== undefined ? uniqueStrings(input.traceRefs) : undefined,
    expectedEvidence: input.expectedEvidence !== undefined ? uniqueStrings(input.expectedEvidence) : undefined,
    startedAt,
    completedAt: input.completedAt,
    metadata: input.metadata
  }) as unknown as OmegaRuntimeAdapterInvocation;
}

export function omegaRuntimeAdapterInvocationToJson(invocation: OmegaRuntimeAdapterInvocation): JsonObject {
  return cleanObject({
    id: invocation.id,
    adapterId: invocation.adapterId,
    operation: invocation.operation,
    objective: invocation.objective,
    status: invocation.status,
    parentInvocationId: invocation.parentInvocationId,
    rootInvocationId: invocation.rootInvocationId,
    childInvocationRefs: invocation.childInvocationRefs !== undefined ? [...invocation.childInvocationRefs] : undefined,
    conversationId: invocation.conversationId,
    input: invocation.input,
    output: invocation.output,
    artifactRefs: invocation.artifactRefs !== undefined ? [...invocation.artifactRefs] : undefined,
    traceRefs: invocation.traceRefs !== undefined ? [...invocation.traceRefs] : undefined,
    expectedEvidence: invocation.expectedEvidence !== undefined ? [...invocation.expectedEvidence] : undefined,
    startedAt: invocation.startedAt,
    completedAt: invocation.completedAt,
    metadata: invocation.metadata
  });
}

export function createOmegaRuntimeAdapterInvocationStatusUpdate(
  invocation: OmegaRuntimeAdapterInvocation,
  input: UpdateOmegaRuntimeAdapterInvocationInput
): OmegaRuntimeAdapterInvocation {
  const status = input.status ?? invocation.status;
  const updatedAt = input.updatedAt ?? nowIso();
  const terminal = isTerminalRuntimeAdapterInvocationStatus(status);
  const childInvocationRefs = uniqueStrings([...(invocation.childInvocationRefs ?? []), ...(input.childInvocationRefs ?? [])]);
  return createOmegaRuntimeAdapterInvocation(cleanObject({
    id: invocation.id,
    adapterId: invocation.adapterId,
    operation: invocation.operation,
    objective: invocation.objective,
    status,
    parentInvocationId: input.parentInvocationId ?? invocation.parentInvocationId,
    rootInvocationId: input.rootInvocationId ?? invocation.rootInvocationId,
    childInvocationRefs: childInvocationRefs.length > 0 ? childInvocationRefs : undefined,
    conversationId: invocation.conversationId,
    input: invocation.input,
    output: input.output ?? invocation.output,
    artifactRefs: uniqueStrings([...(invocation.artifactRefs ?? []), ...(input.artifactRefs ?? [])]),
    traceRefs: uniqueStrings([...(invocation.traceRefs ?? []), ...(input.traceRefs ?? [])]),
    expectedEvidence: uniqueStrings([...(invocation.expectedEvidence ?? []), ...(input.expectedEvidence ?? [])]),
    startedAt: invocation.startedAt,
    completedAt: input.completedAt ?? (terminal ? invocation.completedAt ?? updatedAt : undefined),
    metadata: cleanObject({
      ...(invocation.metadata ?? {}),
      ...(input.metadata ?? {}),
      statusUpdate: cleanObject({
        previousStatus: invocation.status,
        status,
        updatedAt
      })
    })
  }) as unknown as CreateOmegaRuntimeAdapterInvocationInput);
}

export async function dispatchOmegaRuntimeAdapterBridge(
  manifest: OmegaRuntimeAdapterManifest,
  input: OmegaRuntimeAdapterBridgeDispatchInput,
  options: OmegaRuntimeAdapterBridgeDispatchOptions = {}
): Promise<OmegaRuntimeAdapterBridgeDispatchResult> {
  if (options.lifecycle !== undefined) {
    assertRuntimeAdapterDispatchAllowed({ adapterId: manifest.id, lifecycle: options.lifecycle });
  }
  const endpoint = options.endpoint ?? manifest.endpoint;
  if (endpoint === undefined) {
    throw new Error(`Runtime adapter ${manifest.id} does not declare an invocation endpoint.`);
  }
  const fetcher = options.fetch ?? globalThis.fetch;
  if (typeof fetcher !== "function") {
    throw new Error("No fetch implementation is available for runtime adapter invocation.");
  }
  const startedAt = options.now?.() ?? nowIso();
  const invocationId = input.id ?? `runtime_adapter_invocation_${manifest.id}_${stableFingerprint(cleanObject({
    operation: input.operation,
    objective: input.objective,
    conversationId: input.conversationId,
    parentInvocationId: input.parentInvocationId,
    rootInvocationId: input.rootInvocationId,
    childInvocationRefs: input.childInvocationRefs !== undefined ? [...input.childInvocationRefs] : undefined,
    input: input.input,
    startedAt
  })).slice(0, 12)}`;
  const credentials = await resolveRuntimeAdapterCredentialHeaders(manifest, options, startedAt);
  const request = cleanObject({
    protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
    adapterId: manifest.id,
    invocation: cleanObject({
      id: invocationId,
      adapterId: manifest.id,
      operation: input.operation,
      objective: input.objective,
      parentInvocationId: input.parentInvocationId,
      rootInvocationId: input.rootInvocationId,
      childInvocationRefs: input.childInvocationRefs !== undefined ? [...input.childInvocationRefs] : undefined,
      conversationId: input.conversationId,
      input: input.input,
      expectedEvidence: input.expectedEvidence !== undefined ? [...input.expectedEvidence] : undefined,
      startedAt,
      metadata: input.metadata
    }),
    adapter: cleanObject({
      id: manifest.id,
      kind: manifest.kind,
      runtimeProtocols: [...manifest.runtimeProtocols],
      modalities: [...manifest.modalities],
      capabilities: [...manifest.capabilities],
      policyRefs: [...manifest.policyRefs],
      evidenceRefs: [...manifest.evidenceRefs]
    }),
    credentials: credentials.evidence.length > 0 ? credentials.evidence : undefined
  });
  if (credentials.blocked) {
    const completedAt = options.now?.() ?? nowIso();
    const error = "Runtime adapter dispatch was blocked because a required credential could not be resolved.";
    const invocation = createOmegaRuntimeAdapterInvocation(cleanObject({
      id: invocationId,
      adapterId: manifest.id,
      operation: input.operation,
      objective: input.objective,
      status: "failed",
      parentInvocationId: input.parentInvocationId,
      rootInvocationId: input.rootInvocationId,
      childInvocationRefs: input.childInvocationRefs,
      conversationId: input.conversationId,
      input: input.input,
      output: error,
      expectedEvidence: input.expectedEvidence,
      startedAt,
      completedAt,
      metadata: cleanObject({
        ...(input.metadata ?? {}),
        dispatch: {
          endpoint,
          ok: false,
          blocked: true,
          reason: "required_credential_unresolved",
          observedAt: completedAt,
          durationMs: 0
        },
        credentialResolution: credentials.evidence.length > 0 ? credentials.evidence : undefined
      })
    }) as unknown as CreateOmegaRuntimeAdapterInvocationInput);
    return {
      invocation,
      request: recordedRuntimeAdapterRequest(request),
      response: redactSensitiveJsonObject({
        ok: false,
        blocked: true,
        error
      })!
    };
  }
  const begun = Date.now();
  try {
    const { response, text: responseText } = await callRuntimeAdapterEndpoint(fetcher, endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-omega-runtime-adapter": manifest.id,
        ...credentials.headers,
        ...(options.headers ?? {})
      },
      body: JSON.stringify(request)
    }, options);
    const responseBody = parseRuntimeAdapterBridgeResponseBody(responseText);
    const responseObject = isJsonObject(responseBody) ? responseBody : undefined;
    const observedAt = options.now?.() ?? nowIso();
    const verdict = runtimeAdapterReplyVerdict(response.ok, responseBody, responseObject, "succeeded");
    const status = verdict.status;
    const terminal = isTerminalRuntimeAdapterInvocationStatus(status);
    const output = verdict.problem ?? runtimeAdapterInvocationOutputFromResponseBody(responseBody);
    const artifactRefs = runtimeAdapterStringRefsFromValue(responseObject?.artifactRefs ?? responseObject?.artifacts);
    const traceRefs = runtimeAdapterStringRefsFromValue(responseObject?.traceRefs ?? responseObject?.traces);
    const parentInvocationId = runtimeAdapterStringFromValue(responseObject?.parentInvocationId ?? responseObject?.parent_invocation_id) ?? input.parentInvocationId;
    const rootInvocationId = runtimeAdapterStringFromValue(responseObject?.rootInvocationId ?? responseObject?.root_invocation_id) ?? input.rootInvocationId;
    const responseChildInvocationRefs = runtimeAdapterStringRefsFromValue(
      responseObject?.childInvocationRefs ?? responseObject?.child_invocation_refs ?? responseObject?.childInvocations ?? responseObject?.child_invocations
    );
    const mergedChildInvocationRefs = uniqueStrings([...(input.childInvocationRefs ?? []), ...(responseChildInvocationRefs ?? [])]);
    const childInvocationRefs = mergedChildInvocationRefs.length > 0 ? mergedChildInvocationRefs : undefined;
    const invocation = createOmegaRuntimeAdapterInvocation(cleanObject({
      id: invocationId,
      adapterId: manifest.id,
      operation: input.operation,
      objective: input.objective,
      status,
      parentInvocationId,
      rootInvocationId,
      childInvocationRefs,
      conversationId: input.conversationId,
      input: input.input,
      output,
      artifactRefs,
      traceRefs,
      expectedEvidence: input.expectedEvidence,
      startedAt,
      completedAt: terminal ? observedAt : undefined,
      metadata: cleanObject({
        ...(input.metadata ?? {}),
        dispatch: cleanObject({
          endpoint,
          ok: response.ok,
          statusCode: response.status,
          contentType: response.headers.get("content-type") ?? undefined,
          observedAt,
          durationMs: Date.now() - begun
        }),
        credentialResolution: credentials.evidence.length > 0 ? credentials.evidence : undefined,
        responseMetadata: isJsonObject(responseObject?.metadata) ? responseObject.metadata : undefined
      })
    }) as unknown as CreateOmegaRuntimeAdapterInvocationInput);
    const responsePacket = cleanObject({
      ok: response.ok,
      statusCode: response.status,
      contentType: response.headers.get("content-type") ?? undefined,
      durationMs: Date.now() - begun,
      body: responseBody
    });
    return {
      invocation,
      request: recordedRuntimeAdapterRequest(request),
      response: redactSensitiveJsonObject(responsePacket)!
    };
  } catch (error) {
    const completedAt = options.now?.() ?? nowIso();
    const invocation = createOmegaRuntimeAdapterInvocation(cleanObject({
      id: invocationId,
      adapterId: manifest.id,
      operation: input.operation,
      objective: input.objective,
      status: runtimeAdapterFailureStatus(error),
      parentInvocationId: input.parentInvocationId,
      rootInvocationId: input.rootInvocationId,
      childInvocationRefs: input.childInvocationRefs,
      conversationId: input.conversationId,
      input: input.input,
      output: runtimeAdapterErrorMessage(error),
      expectedEvidence: input.expectedEvidence,
      startedAt,
      completedAt,
      metadata: cleanObject({
        ...(input.metadata ?? {}),
        dispatch: cleanObject({
          endpoint,
          ok: false,
          durationMs: Date.now() - begun,
          error: runtimeAdapterErrorMessage(error)
        }),
        credentialResolution: credentials.evidence.length > 0 ? credentials.evidence : undefined
      })
    }) as unknown as CreateOmegaRuntimeAdapterInvocationInput);
    return {
      invocation,
      request: recordedRuntimeAdapterRequest(request),
      response: redactSensitiveJsonObject(cleanObject({
        ok: false,
        durationMs: Date.now() - begun,
        error: runtimeAdapterErrorMessage(error)
      }))!
    };
  }
}

export async function pollOmegaRuntimeAdapterInvocationStatus(
  manifest: OmegaRuntimeAdapterManifest,
  invocation: OmegaRuntimeAdapterInvocation,
  options: OmegaRuntimeAdapterBridgeStatusPollOptions = {}
): Promise<OmegaRuntimeAdapterBridgeStatusPollResult> {
  const endpoint = runtimeAdapterStatusEndpoint(manifest, invocation, options.endpoint);
  if (endpoint === undefined) {
    throw new Error(`Runtime adapter ${manifest.id} does not declare a status endpoint.`);
  }
  const fetcher = options.fetch ?? globalThis.fetch;
  if (typeof fetcher !== "function") {
    throw new Error("No fetch implementation is available for runtime adapter status polling.");
  }
  const method = options.method ?? "GET";
  const credentialResolvedAt = options.now?.() ?? nowIso();
  const credentials = await resolveRuntimeAdapterCredentialHeaders(manifest, options, credentialResolvedAt);
  const request = cleanObject({
    protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
    adapterId: manifest.id,
    invocationId: invocation.id,
    method,
    endpoint,
    invocation: omegaRuntimeAdapterInvocationToJson(invocation),
    credentials: credentials.evidence.length > 0 ? credentials.evidence : undefined
  });
  if (credentials.blocked) {
    const observedAt = options.now?.() ?? nowIso();
    const error = "Runtime adapter status polling was blocked because a required credential could not be resolved.";
    // The runtime was never asked, so its status is unknown: keep the invocation as it was rather than
    // inventing a `failed` update that would overwrite the last real status when stored.
    return {
      invocation,
      blocked: true,
      request: recordedRuntimeAdapterRequest(request),
      response: redactSensitiveJsonObject(cleanObject({
        ok: false,
        blocked: true,
        reason: "required_credential_unresolved",
        error,
        observedAt,
        credentialResolution: credentials.evidence.length > 0 ? credentials.evidence : undefined
      }))!
    };
  }
  const begun = Date.now();
  try {
    const { response, text: responseText } = await callRuntimeAdapterEndpoint(fetcher, endpoint, {
      method,
      headers: {
        "content-type": "application/json",
        "x-omega-runtime-adapter": manifest.id,
        "x-omega-runtime-adapter-invocation": invocation.id,
        ...credentials.headers,
        ...(options.headers ?? {})
      },
      ...(method === "POST" ? { body: JSON.stringify(request) } : {})
    }, options);
    const responseBody = parseRuntimeAdapterBridgeResponseBody(responseText);
    const responseObject = isJsonObject(responseBody) ? responseBody : undefined;
    const observedAt = options.now?.() ?? nowIso();
    const verdict = runtimeAdapterReplyVerdict(response.ok, responseBody, responseObject, invocation.status);
    const status = verdict.status;
    const terminal = isTerminalRuntimeAdapterInvocationStatus(status);
    const completedAt = typeof responseObject?.completedAt === "string"
      ? responseObject.completedAt
      : typeof responseObject?.completed_at === "string"
        ? responseObject.completed_at
        : terminal
          ? observedAt
          : undefined;
    const output = runtimeAdapterInvocationOutputFromResponseBody(responseBody);
    const artifactRefs = runtimeAdapterStringRefsFromValue(responseObject?.artifactRefs ?? responseObject?.artifact_refs ?? responseObject?.artifacts);
    const traceRefs = runtimeAdapterStringRefsFromValue(responseObject?.traceRefs ?? responseObject?.trace_refs ?? responseObject?.traces);
    const expectedEvidence = runtimeAdapterStringRefsFromValue(
      responseObject?.expectedEvidence ?? responseObject?.expectedEvidenceRefs ?? responseObject?.expected_evidence_refs
    );
    const childInvocationRefs = runtimeAdapterStringRefsFromValue(
      responseObject?.childInvocationRefs ?? responseObject?.child_invocation_refs ?? responseObject?.childInvocations ?? responseObject?.child_invocations
    );
    const updatedInvocation = createOmegaRuntimeAdapterInvocationStatusUpdate(invocation, cleanObject({
      status,
      parentInvocationId: runtimeAdapterStringFromValue(responseObject?.parentInvocationId ?? responseObject?.parent_invocation_id),
      rootInvocationId: runtimeAdapterStringFromValue(responseObject?.rootInvocationId ?? responseObject?.root_invocation_id),
      childInvocationRefs,
      output,
      artifactRefs,
      traceRefs,
      expectedEvidence,
      completedAt,
      updatedAt: observedAt,
      metadata: cleanObject({
        statusPoll: cleanObject({
          endpoint,
          method,
          ok: response.ok,
          statusCode: response.status,
          contentType: response.headers.get("content-type") ?? undefined,
          observedAt,
          durationMs: Date.now() - begun
        }),
        credentialResolution: credentials.evidence.length > 0 ? credentials.evidence : undefined,
        responseMetadata: isJsonObject(responseObject?.metadata) ? responseObject.metadata : undefined
      })
    }) as unknown as UpdateOmegaRuntimeAdapterInvocationInput);
    const responsePacket = cleanObject({
      ok: response.ok,
      statusCode: response.status,
      contentType: response.headers.get("content-type") ?? undefined,
      durationMs: Date.now() - begun,
      body: responseBody
    });
    return {
      invocation: updatedInvocation,
      request: recordedRuntimeAdapterRequest(request),
      response: redactSensitiveJsonObject(responsePacket)!
    };
  } catch (error) {
    const observedAt = options.now?.() ?? nowIso();
    const updatedInvocation = createOmegaRuntimeAdapterInvocationStatusUpdate(invocation, {
      status: runtimeAdapterFailureStatus(error),
      output: runtimeAdapterErrorMessage(error),
      completedAt: observedAt,
      updatedAt: observedAt,
      metadata: cleanObject({
        statusPoll: cleanObject({
          endpoint,
          method,
          ok: false,
          durationMs: Date.now() - begun,
          error: runtimeAdapterErrorMessage(error)
        }),
        credentialResolution: credentials.evidence.length > 0 ? credentials.evidence : undefined
      })
    });
    return {
      invocation: updatedInvocation,
      request: recordedRuntimeAdapterRequest(request),
      response: redactSensitiveJsonObject(cleanObject({
        ok: false,
        durationMs: Date.now() - begun,
        error: runtimeAdapterErrorMessage(error)
      }))!
    };
  }
}

async function resolveRuntimeAdapterCredentialHeaders(
  manifest: OmegaRuntimeAdapterManifest,
  options: {
    readonly credentialProvider?: OmegaSecretProvider;
    readonly credentialBindings?: readonly OmegaRuntimeAdapterCredentialBinding[];
  },
  resolvedAt: string
): Promise<ResolvedRuntimeAdapterCredentials> {
  const explicitBindings = options.credentialBindings ?? manifest.credentialBindings;
  if (options.credentialProvider === undefined && explicitBindings === undefined && manifest.requiredCredentialRefs.length === 0) {
    return { evidence: [], headers: {}, blocked: false };
  }
  const bindings = normalizeRuntimeAdapterCredentialBindings(
    explicitBindings ?? defaultRuntimeAdapterCredentialBindings(manifest)
  );
  const evidence: OmegaRuntimeAdapterCredentialEvidence[] = [];
  const headers: Record<string, string> = {};
  let blocked = false;
  for (const binding of bindings) {
    const headerName = runtimeAdapterCredentialHeaderName(binding);
    if (headerName === undefined) {
      evidence.push(runtimeAdapterCredentialEvidence(binding, {
        status: "invalid",
        summary: `Runtime adapter credential ${binding.ref} is invalid because no header name can be derived.`
      }));
      blocked ||= binding.required !== false;
      continue;
    }
    if (options.credentialProvider === undefined) {
      evidence.push(runtimeAdapterCredentialEvidence(binding, {
        status: binding.required === false ? "not_required" : "missing",
        headerName,
        summary: `Runtime adapter credential ${binding.ref} references a credential provider, but none was configured.`
      }));
      blocked ||= binding.required !== false;
      continue;
    }
    const secretRef = binding.secretRef ?? runtimeAdapterCredentialSecretReference(binding.ref);
    const resolution = await resolveOmegaSecretReference(options.credentialProvider, secretRef, { resolvedAt });
    const status = runtimeAdapterCredentialStatusFromSecretStatus(resolution.evidence.status, binding.required === false);
    const expired = binding.required !== false && runtimeAdapterSecretResolutionIsExpired(resolution.evidence, resolvedAt);
    if (expired || status !== "resolved" || resolution.value === undefined || resolution.value.length === 0) {
      evidence.push(runtimeAdapterCredentialEvidence(binding, {
        status: expired ? "invalid" : status,
        secretRef,
        secretResolution: runtimeAdapterCredentialSecretResolutionEvidence(resolution.evidence),
        headerName,
        summary: expired
          ? `Required runtime adapter credential ${binding.ref} has expired.`
          : status === "not_required"
          ? `Optional runtime adapter credential ${binding.ref} was not resolved.`
          : `Required runtime adapter credential ${binding.ref} could not be resolved.`
      }));
      blocked ||= binding.required !== false && (expired || status !== "not_required");
      continue;
    }
    evidence.push(runtimeAdapterCredentialEvidence(binding, {
      status: "resolved",
      secretRef,
      secretResolution: resolution.evidence,
      headerName,
      resolvedAt,
      summary: `Runtime adapter credential ${binding.ref} resolved through secret provider ${resolution.evidence.providerId}.`
    }));
    headers[headerName] = runtimeAdapterCredentialHeaderValue(binding, resolution.value);
  }
  return { evidence, headers, blocked };
}

export class InMemoryOmegaRuntimeAdapterRegistry implements OmegaRuntimeAdapterRegistry {
  private readonly manifests = new Map<string, OmegaRuntimeAdapterManifestRecord>();
  private readonly readiness = new Map<string, OmegaRuntimeAdapterReadinessRecord>();
  private readonly invocations = new Map<string, OmegaRuntimeAdapterInvocationRecord>();
  private readonly lifecycle = new Map<string, OmegaRuntimeAdapterLifecycleRecord>();

  async saveManifest(input: OmegaRuntimeAdapterManifestRecordCreateInput | OmegaRuntimeAdapterManifestRecord): Promise<OmegaRuntimeAdapterManifestRecord> {
    const record = normalizeOmegaRuntimeAdapterManifestRecord(input);
    const current = this.manifests.get(record.id);
    if (current !== undefined) {
      assertRuntimeAdapterRecordIdentity("manifest", current.id, current.fingerprint, record.fingerprint);
      return current;
    }
    this.manifests.set(record.id, record);
    return record;
  }

  async getManifest(idOrAdapterId: string): Promise<OmegaRuntimeAdapterManifestRecord | undefined> {
    return this.manifests.get(idOrAdapterId) ?? latestRuntimeAdapterManifestRecord(Array.from(this.manifests.values()), idOrAdapterId);
  }

  async listManifests(filter?: OmegaRuntimeAdapterManifestRecordFilter): Promise<OmegaRuntimeAdapterManifestRecord[]> {
    return filterOmegaRuntimeAdapterManifestRecords(Array.from(this.manifests.values()), filter);
  }

  async saveReadiness(input: OmegaRuntimeAdapterReadinessRecordCreateInput | OmegaRuntimeAdapterReadinessRecord): Promise<OmegaRuntimeAdapterReadinessRecord> {
    const record = normalizeOmegaRuntimeAdapterReadinessRecord(input);
    const current = this.readiness.get(record.id);
    if (current !== undefined) {
      assertRuntimeAdapterRecordIdentity("readiness", current.id, current.fingerprint, record.fingerprint);
      return current;
    }
    this.readiness.set(record.id, record);
    return record;
  }

  async getReadiness(id: string): Promise<OmegaRuntimeAdapterReadinessRecord | undefined> {
    return this.readiness.get(id);
  }

  async listReadiness(filter?: OmegaRuntimeAdapterReadinessRecordFilter): Promise<OmegaRuntimeAdapterReadinessRecord[]> {
    return filterOmegaRuntimeAdapterReadinessRecords(Array.from(this.readiness.values()), filter);
  }

  async latestReadiness(adapterId: string): Promise<OmegaRuntimeAdapterReadinessRecord | undefined> {
    return latestRuntimeAdapterReadinessRecord(Array.from(this.readiness.values()), adapterId);
  }

  async saveInvocation(input: OmegaRuntimeAdapterInvocationRecordCreateInput | OmegaRuntimeAdapterInvocationRecord): Promise<OmegaRuntimeAdapterInvocationRecord> {
    const record = normalizeOmegaRuntimeAdapterInvocationRecord(input);
    const current = this.invocations.get(record.id);
    if (current !== undefined) {
      assertRuntimeAdapterRecordIdentity("invocation", current.id, current.fingerprint, record.fingerprint);
      return current;
    }
    this.invocations.set(record.id, record);
    return record;
  }

  async getInvocation(id: string): Promise<OmegaRuntimeAdapterInvocationRecord | undefined> {
    return this.invocations.get(id) ?? latestRuntimeAdapterInvocationRecordByInvocationId(Array.from(this.invocations.values()), id);
  }

  async listInvocations(filter?: OmegaRuntimeAdapterInvocationRecordFilter): Promise<OmegaRuntimeAdapterInvocationRecord[]> {
    return filterOmegaRuntimeAdapterInvocationRecords(Array.from(this.invocations.values()), filter);
  }

  async latestInvocation(adapterId: string): Promise<OmegaRuntimeAdapterInvocationRecord | undefined> {
    return latestRuntimeAdapterInvocationRecord(Array.from(this.invocations.values()), adapterId);
  }

  async saveLifecycle(input: OmegaRuntimeAdapterLifecycleRecordCreateInput | OmegaRuntimeAdapterLifecycleRecord): Promise<OmegaRuntimeAdapterLifecycleRecord> {
    const record = normalizeOmegaRuntimeAdapterLifecycleRecord(input);
    const current = this.lifecycle.get(record.id);
    if (current !== undefined) {
      assertRuntimeAdapterRecordIdentity("lifecycle", current.id, current.fingerprint, record.fingerprint);
      return current;
    }
    this.lifecycle.set(record.id, record);
    return record;
  }

  async getLifecycle(id: string): Promise<OmegaRuntimeAdapterLifecycleRecord | undefined> {
    return this.lifecycle.get(id);
  }

  async listLifecycle(filter?: OmegaRuntimeAdapterLifecycleRecordFilter): Promise<OmegaRuntimeAdapterLifecycleRecord[]> {
    return filterOmegaRuntimeAdapterLifecycleRecords(Array.from(this.lifecycle.values()), filter);
  }

  async latestLifecycle(adapterId: string): Promise<OmegaRuntimeAdapterLifecycleRecord | undefined> {
    return latestRuntimeAdapterLifecycleRecord(Array.from(this.lifecycle.values()), adapterId);
  }
}

export class FileOmegaRuntimeAdapterRegistry implements OmegaRuntimeAdapterRegistry {
  // What this instance holds. Every read of the file merges into it; no read replaces it (see load).
  private manifests = new Map<string, OmegaRuntimeAdapterManifestRecord>();
  private readiness = new Map<string, OmegaRuntimeAdapterReadinessRecord>();
  private invocations = new Map<string, OmegaRuntimeAdapterInvocationRecord>();
  private lifecycle = new Map<string, OmegaRuntimeAdapterLifecycleRecord>();

  constructor(private readonly filePath: string) {}

  async saveManifest(input: OmegaRuntimeAdapterManifestRecordCreateInput | OmegaRuntimeAdapterManifestRecord): Promise<OmegaRuntimeAdapterManifestRecord> {
    await this.load();
    const record = normalizeOmegaRuntimeAdapterManifestRecord(input);
    const current = this.manifests.get(record.id);
    if (current !== undefined) {
      assertRuntimeAdapterRecordIdentity("manifest", current.id, current.fingerprint, record.fingerprint);
      return current;
    }
    this.manifests.set(record.id, record);
    await this.flush();
    return record;
  }

  async getManifest(idOrAdapterId: string): Promise<OmegaRuntimeAdapterManifestRecord | undefined> {
    await this.load();
    return this.manifests.get(idOrAdapterId) ?? latestRuntimeAdapterManifestRecord(Array.from(this.manifests.values()), idOrAdapterId);
  }

  async listManifests(filter?: OmegaRuntimeAdapterManifestRecordFilter): Promise<OmegaRuntimeAdapterManifestRecord[]> {
    await this.load();
    return filterOmegaRuntimeAdapterManifestRecords(Array.from(this.manifests.values()), filter);
  }

  async saveReadiness(input: OmegaRuntimeAdapterReadinessRecordCreateInput | OmegaRuntimeAdapterReadinessRecord): Promise<OmegaRuntimeAdapterReadinessRecord> {
    await this.load();
    const record = normalizeOmegaRuntimeAdapterReadinessRecord(input);
    const current = this.readiness.get(record.id);
    if (current !== undefined) {
      assertRuntimeAdapterRecordIdentity("readiness", current.id, current.fingerprint, record.fingerprint);
      return current;
    }
    this.readiness.set(record.id, record);
    await this.flush();
    return record;
  }

  async getReadiness(id: string): Promise<OmegaRuntimeAdapterReadinessRecord | undefined> {
    await this.load();
    return this.readiness.get(id);
  }

  async listReadiness(filter?: OmegaRuntimeAdapterReadinessRecordFilter): Promise<OmegaRuntimeAdapterReadinessRecord[]> {
    await this.load();
    return filterOmegaRuntimeAdapterReadinessRecords(Array.from(this.readiness.values()), filter);
  }

  async latestReadiness(adapterId: string): Promise<OmegaRuntimeAdapterReadinessRecord | undefined> {
    await this.load();
    return latestRuntimeAdapterReadinessRecord(Array.from(this.readiness.values()), adapterId);
  }

  async saveInvocation(input: OmegaRuntimeAdapterInvocationRecordCreateInput | OmegaRuntimeAdapterInvocationRecord): Promise<OmegaRuntimeAdapterInvocationRecord> {
    await this.load();
    const record = normalizeOmegaRuntimeAdapterInvocationRecord(input);
    const current = this.invocations.get(record.id);
    if (current !== undefined) {
      assertRuntimeAdapterRecordIdentity("invocation", current.id, current.fingerprint, record.fingerprint);
      return current;
    }
    this.invocations.set(record.id, record);
    await this.flush();
    return record;
  }

  async getInvocation(id: string): Promise<OmegaRuntimeAdapterInvocationRecord | undefined> {
    await this.load();
    return this.invocations.get(id) ?? latestRuntimeAdapterInvocationRecordByInvocationId(Array.from(this.invocations.values()), id);
  }

  async listInvocations(filter?: OmegaRuntimeAdapterInvocationRecordFilter): Promise<OmegaRuntimeAdapterInvocationRecord[]> {
    await this.load();
    return filterOmegaRuntimeAdapterInvocationRecords(Array.from(this.invocations.values()), filter);
  }

  async latestInvocation(adapterId: string): Promise<OmegaRuntimeAdapterInvocationRecord | undefined> {
    await this.load();
    return latestRuntimeAdapterInvocationRecord(Array.from(this.invocations.values()), adapterId);
  }

  async saveLifecycle(input: OmegaRuntimeAdapterLifecycleRecordCreateInput | OmegaRuntimeAdapterLifecycleRecord): Promise<OmegaRuntimeAdapterLifecycleRecord> {
    await this.load();
    const record = normalizeOmegaRuntimeAdapterLifecycleRecord(input);
    const current = this.lifecycle.get(record.id);
    if (current !== undefined) {
      assertRuntimeAdapterRecordIdentity("lifecycle", current.id, current.fingerprint, record.fingerprint);
      return current;
    }
    this.lifecycle.set(record.id, record);
    await this.flush();
    return record;
  }

  async getLifecycle(id: string): Promise<OmegaRuntimeAdapterLifecycleRecord | undefined> {
    await this.load();
    return this.lifecycle.get(id);
  }

  async listLifecycle(filter?: OmegaRuntimeAdapterLifecycleRecordFilter): Promise<OmegaRuntimeAdapterLifecycleRecord[]> {
    await this.load();
    return filterOmegaRuntimeAdapterLifecycleRecords(Array.from(this.lifecycle.values()), filter);
  }

  async latestLifecycle(adapterId: string): Promise<OmegaRuntimeAdapterLifecycleRecord | undefined> {
    await this.load();
    return latestRuntimeAdapterLifecycleRecord(Array.from(this.lifecycle.values()), adapterId);
  }

  private async load(): Promise<void> {
    // Every read folds in what another instance or process saved since: a retirement written elsewhere
    // is a dispatch boundary, so a long-lived holder must not keep serving its first snapshot. The first
    // reads merge too: concurrent first saves each read the file, and one must not drop another's record.
    await this.readDisk(true);
  }

  /**
   * Reads the file. `merge` keeps what this instance already holds and adds the records another writer
   * put on disk since; records are immutable by id, so a same-id record must carry the same fingerprint.
   */
  private async readDisk(merge: boolean): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      const section = (name: string): unknown[] => (isJsonObject(raw) && Array.isArray(raw[name]) ? raw[name] as unknown[] : []);
      const fold = <T extends { readonly id: string; readonly fingerprint: string }>(
        kind: string,
        into: Map<string, T>,
        records: readonly T[]
      ): Map<string, T> => {
        const next = merge ? new Map(into) : new Map<string, T>();
        for (const record of records) {
          const current = next.get(record.id);
          if (current !== undefined) {
            assertRuntimeAdapterRecordIdentity(kind, current.id, current.fingerprint, record.fingerprint);
            continue;
          }
          next.set(record.id, record);
        }
        return next;
      };
      this.manifests = fold("manifest", this.manifests, section("manifests").filter(isOmegaRuntimeAdapterManifestRecord).map(normalizeOmegaRuntimeAdapterManifestRecord));
      this.readiness = fold("readiness", this.readiness, section("readiness").filter(isOmegaRuntimeAdapterReadinessRecord).map(normalizeOmegaRuntimeAdapterReadinessRecord));
      this.invocations = fold("invocation", this.invocations, section("invocations").filter(isOmegaRuntimeAdapterInvocationRecord).map(normalizeOmegaRuntimeAdapterInvocationRecord));
      this.lifecycle = fold("lifecycle", this.lifecycle, section("lifecycle").filter(isOmegaRuntimeAdapterLifecycleRecord).map(normalizeOmegaRuntimeAdapterLifecycleRecord));
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
  }

  // Saves on one instance share writes, one write at a time: a save made while a write runs joins `queuedWrite`
  // (not started yet), which starts after `lastWrite` (never rejects) and takes the lock once for all it carries.
  private queuedWrite: Promise<void> | undefined;
  private lastWrite: Promise<void> = Promise.resolve();
  /** Writes the registry under its lock file, after folding in what other writers saved, through a temp file. */
  private flush(): Promise<void> {
    if (this.queuedWrite !== undefined) return this.queuedWrite;
    const write = this.lastWrite.then(async () => {
      this.queuedWrite = undefined; // a save made from here on is written by the next write
      await mkdir(path.dirname(this.filePath), { recursive: true });
      await withFileLock(`${this.filePath}.lock`, async () => {
        await this.readDisk(true);
        const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
        const payload = runtimeAdapterRegistryPayload(this.manifests, this.readiness, this.invocations, this.lifecycle);
        await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
        await rename(tmpPath, this.filePath);
      });
    });
    this.lastWrite = write.catch(() => undefined); // a failed write rejects only the saves it carried
    return (this.queuedWrite = write);
  }
}

export function createOmegaRuntimeAdapterManifestRecord(
  input: OmegaRuntimeAdapterManifestRecordCreateInput
): OmegaRuntimeAdapterManifestRecord {
  const manifest = sanitizeRuntimeAdapterManifestForStore(
    isOmegaRuntimeAdapterManifest(input.manifest) ? input.manifest : createOmegaRuntimeAdapterManifest(input.manifest)
  );
  const fingerprint = stableFingerprint(omegaRuntimeAdapterManifestToJson(manifest));
  return cleanObject({
    id: input.id ?? `runtime_adapter_manifest_${manifest.id}_${fingerprint.slice(0, 12)}`,
    protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
    adapterId: manifest.id,
    adapterKind: manifest.kind,
    createdAt: input.createdAt ?? nowIso(),
    fingerprint,
    source: input.source,
    manifest,
    tags: uniqueStrings([
      "runtime-adapter",
      "manifest",
      manifest.id,
      manifest.kind,
      ...manifest.runtimeProtocols,
      ...manifest.tags,
      ...(input.tags ?? [])
    ]),
    metadata: redactSensitiveJsonObject(input.metadata)
  }) as unknown as OmegaRuntimeAdapterManifestRecord;
}

export function createOmegaRuntimeAdapterReadinessRecord(
  input: OmegaRuntimeAdapterReadinessRecordCreateInput
): OmegaRuntimeAdapterReadinessRecord {
  const readiness = sanitizeRuntimeAdapterReadinessForStore(input.readiness);
  const fingerprint = stableFingerprint(omegaRuntimeAdapterReadinessToJson(readiness));
  return cleanObject({
    id: input.id ?? readiness.id,
    protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
    adapterId: readiness.adapterId,
    status: readiness.status,
    ready: readiness.ready,
    checkedAt: readiness.checkedAt,
    createdAt: input.createdAt ?? nowIso(),
    fingerprint,
    source: input.source,
    readiness,
    tags: uniqueStrings([
      "runtime-adapter",
      "readiness",
      readiness.adapterId,
      readiness.status,
      ...(input.tags ?? [])
    ]),
    metadata: redactSensitiveJsonObject(input.metadata)
  }) as unknown as OmegaRuntimeAdapterReadinessRecord;
}

export function createOmegaRuntimeAdapterInvocationRecord(
  input: OmegaRuntimeAdapterInvocationRecordCreateInput
): OmegaRuntimeAdapterInvocationRecord {
  const invocation = sanitizeRuntimeAdapterInvocationForStore(
    isOmegaRuntimeAdapterInvocation(input.invocation) ? input.invocation : createOmegaRuntimeAdapterInvocation(input.invocation)
  );
  const fingerprint = stableFingerprint(omegaRuntimeAdapterInvocationToJson(invocation));
  return cleanObject({
    id: input.id ?? `runtime_adapter_invocation_record_${sanitizeId(invocation.id)}_${fingerprint.slice(0, 12)}`,
    protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
    adapterId: invocation.adapterId,
    operation: invocation.operation,
    status: invocation.status,
    startedAt: invocation.startedAt,
    completedAt: invocation.completedAt,
    createdAt: input.createdAt ?? nowIso(),
    fingerprint,
    source: input.source,
    invocation,
    tags: uniqueStrings([
      "runtime-adapter",
      "invocation",
      invocation.adapterId,
      invocation.operation,
      invocation.status,
      ...(input.tags ?? [])
    ]),
    metadata: redactSensitiveJsonObject(input.metadata)
  }) as unknown as OmegaRuntimeAdapterInvocationRecord;
}

export function createOmegaRuntimeAdapterLifecycleRecord(
  input: OmegaRuntimeAdapterLifecycleRecordCreateInput
): OmegaRuntimeAdapterLifecycleRecord {
  const lifecycle = sanitizeRuntimeAdapterLifecycleForStore(
    isOmegaRuntimeAdapterLifecycle(input.lifecycle) ? input.lifecycle : createOmegaRuntimeAdapterLifecycle(input.lifecycle)
  );
  const fingerprint = stableFingerprint(omegaRuntimeAdapterLifecycleToJson(lifecycle));
  return cleanObject({
    id: input.id ?? lifecycle.id,
    protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
    adapterId: lifecycle.adapterId,
    status: lifecycle.status,
    reviewedAt: lifecycle.reviewedAt,
    createdAt: input.createdAt ?? nowIso(),
    fingerprint,
    source: input.source,
    lifecycle,
    tags: uniqueStrings([
      "runtime-adapter",
      "lifecycle",
      lifecycle.adapterId,
      lifecycle.status,
      ...(input.tags ?? [])
    ]),
    metadata: redactSensitiveJsonObject(input.metadata)
  }) as unknown as OmegaRuntimeAdapterLifecycleRecord;
}

export function omegaRuntimeAdapterManifestRecordToJson(record: OmegaRuntimeAdapterManifestRecord): OmegaRuntimeAdapterManifestRecord {
  return cleanObject({
    id: record.id,
    protocol: record.protocol,
    adapterId: record.adapterId,
    adapterKind: record.adapterKind,
    createdAt: record.createdAt,
    fingerprint: record.fingerprint,
    source: record.source,
    manifest: sanitizeRuntimeAdapterManifestForStore(record.manifest),
    tags: [...record.tags],
    metadata: redactSensitiveJsonObject(record.metadata)
  }) as unknown as OmegaRuntimeAdapterManifestRecord;
}

export function omegaRuntimeAdapterReadinessRecordToJson(record: OmegaRuntimeAdapterReadinessRecord): OmegaRuntimeAdapterReadinessRecord {
  return cleanObject({
    id: record.id,
    protocol: record.protocol,
    adapterId: record.adapterId,
    status: record.status,
    ready: record.ready,
    checkedAt: record.checkedAt,
    createdAt: record.createdAt,
    fingerprint: record.fingerprint,
    source: record.source,
    readiness: sanitizeRuntimeAdapterReadinessForStore(record.readiness),
    tags: [...record.tags],
    metadata: redactSensitiveJsonObject(record.metadata)
  }) as unknown as OmegaRuntimeAdapterReadinessRecord;
}

export function omegaRuntimeAdapterInvocationRecordToJson(record: OmegaRuntimeAdapterInvocationRecord): OmegaRuntimeAdapterInvocationRecord {
  return cleanObject({
    id: record.id,
    protocol: record.protocol,
    adapterId: record.adapterId,
    operation: record.operation,
    status: record.status,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    createdAt: record.createdAt,
    fingerprint: record.fingerprint,
    source: record.source,
    invocation: sanitizeRuntimeAdapterInvocationForStore(record.invocation),
    tags: [...record.tags],
    metadata: redactSensitiveJsonObject(record.metadata)
  }) as unknown as OmegaRuntimeAdapterInvocationRecord;
}

export function omegaRuntimeAdapterLifecycleRecordToJson(record: OmegaRuntimeAdapterLifecycleRecord): OmegaRuntimeAdapterLifecycleRecord {
  return cleanObject({
    id: record.id,
    protocol: record.protocol,
    adapterId: record.adapterId,
    status: record.status,
    reviewedAt: record.reviewedAt,
    createdAt: record.createdAt,
    fingerprint: record.fingerprint,
    source: record.source,
    lifecycle: sanitizeRuntimeAdapterLifecycleForStore(record.lifecycle),
    tags: [...record.tags],
    metadata: redactSensitiveJsonObject(record.metadata)
  }) as unknown as OmegaRuntimeAdapterLifecycleRecord;
}

export function filterOmegaRuntimeAdapterManifestRecords(
  records: readonly OmegaRuntimeAdapterManifestRecord[],
  filter: OmegaRuntimeAdapterManifestRecordFilter = {}
): OmegaRuntimeAdapterManifestRecord[] {
  const tags = uniqueStrings([...(filter.tags ?? []), ...(filter.tag !== undefined ? [filter.tag] : [])]);
  const filtered = sortedRuntimeAdapterManifestRecords(records).filter((record) => {
    if (filter.adapterId !== undefined && record.adapterId !== filter.adapterId) return false;
    if (filter.kind !== undefined && record.adapterKind !== filter.kind) return false;
    if (filter.runtimeProtocol !== undefined && !record.manifest.runtimeProtocols.includes(filter.runtimeProtocol)) return false;
    if (filter.capability !== undefined && !record.manifest.capabilities.includes(filter.capability)) return false;
    if (filter.source !== undefined && record.source !== filter.source) return false;
    return tags.every((tag) => record.tags.includes(tag));
  });
  return applyLimit(filtered, filter.limit);
}

export function filterOmegaRuntimeAdapterReadinessRecords(
  records: readonly OmegaRuntimeAdapterReadinessRecord[],
  filter: OmegaRuntimeAdapterReadinessRecordFilter = {}
): OmegaRuntimeAdapterReadinessRecord[] {
  const tags = uniqueStrings([...(filter.tags ?? []), ...(filter.tag !== undefined ? [filter.tag] : [])]);
  const filtered = sortedRuntimeAdapterReadinessRecords(records).filter((record) => {
    if (filter.adapterId !== undefined && record.adapterId !== filter.adapterId) return false;
    if (filter.status !== undefined && record.status !== filter.status) return false;
    if (filter.ready !== undefined && record.ready !== filter.ready) return false;
    if (filter.source !== undefined && record.source !== filter.source) return false;
    return tags.every((tag) => record.tags.includes(tag));
  });
  return applyLimit(filtered, filter.limit);
}

export function filterOmegaRuntimeAdapterInvocationRecords(
  records: readonly OmegaRuntimeAdapterInvocationRecord[],
  filter: OmegaRuntimeAdapterInvocationRecordFilter = {}
): OmegaRuntimeAdapterInvocationRecord[] {
  const tags = uniqueStrings([...(filter.tags ?? []), ...(filter.tag !== undefined ? [filter.tag] : [])]);
  const filtered = sortedRuntimeAdapterInvocationRecords(records).filter((record) => {
    if (filter.invocationId !== undefined && record.invocation.id !== filter.invocationId) return false;
    if (filter.parentInvocationId !== undefined && record.invocation.parentInvocationId !== filter.parentInvocationId) return false;
    if (filter.rootInvocationId !== undefined && record.invocation.rootInvocationId !== filter.rootInvocationId) return false;
    if (filter.childInvocationRef !== undefined && !(record.invocation.childInvocationRefs ?? []).includes(filter.childInvocationRef)) return false;
    if (filter.adapterId !== undefined && record.adapterId !== filter.adapterId) return false;
    if (filter.operation !== undefined && record.operation !== filter.operation) return false;
    if (filter.status !== undefined && record.status !== filter.status) return false;
    if (filter.source !== undefined && record.source !== filter.source) return false;
    return tags.every((tag) => record.tags.includes(tag));
  });
  return applyLimit(filtered, filter.limit);
}

export function filterOmegaRuntimeAdapterLifecycleRecords(
  records: readonly OmegaRuntimeAdapterLifecycleRecord[],
  filter: OmegaRuntimeAdapterLifecycleRecordFilter = {}
): OmegaRuntimeAdapterLifecycleRecord[] {
  const tags = uniqueStrings([...(filter.tags ?? []), ...(filter.tag !== undefined ? [filter.tag] : [])]);
  const filtered = sortedRuntimeAdapterLifecycleRecords(records).filter((record) => {
    if (filter.adapterId !== undefined && record.adapterId !== filter.adapterId) return false;
    if (filter.status !== undefined && record.status !== filter.status) return false;
    if (filter.source !== undefined && record.source !== filter.source) return false;
    return tags.every((tag) => record.tags.includes(tag));
  });
  return applyLimit(filtered, filter.limit);
}

export function isOmegaRuntimeAdapterManifestRecord(value: unknown): value is OmegaRuntimeAdapterManifestRecord {
  return isJsonObject(value)
    && typeof value.id === "string"
    && value.protocol === OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL
    && typeof value.adapterId === "string"
    && isRuntimeAdapterKind(value.adapterKind)
    && typeof value.createdAt === "string"
    && typeof value.fingerprint === "string"
    && (value.source === undefined || typeof value.source === "string")
    && isOmegaRuntimeAdapterManifest(value.manifest)
    && Array.isArray(value.tags)
    && value.tags.every((tag) => typeof tag === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

export function isOmegaRuntimeAdapterReadinessRecord(value: unknown): value is OmegaRuntimeAdapterReadinessRecord {
  return isJsonObject(value)
    && typeof value.id === "string"
    && value.protocol === OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL
    && typeof value.adapterId === "string"
    && isRuntimeAdapterStatus(value.status)
    && typeof value.ready === "boolean"
    && typeof value.checkedAt === "string"
    && typeof value.createdAt === "string"
    && typeof value.fingerprint === "string"
    && (value.source === undefined || typeof value.source === "string")
    && isOmegaRuntimeAdapterReadiness(value.readiness)
    && Array.isArray(value.tags)
    && value.tags.every((tag) => typeof tag === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

export function isOmegaRuntimeAdapterInvocationRecord(value: unknown): value is OmegaRuntimeAdapterInvocationRecord {
  return isJsonObject(value)
    && typeof value.id === "string"
    && value.protocol === OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL
    && typeof value.adapterId === "string"
    && isRuntimeAdapterCapability(value.operation)
    && isRuntimeAdapterInvocationStatus(value.status)
    && typeof value.startedAt === "string"
    && (value.completedAt === undefined || typeof value.completedAt === "string")
    && typeof value.createdAt === "string"
    && typeof value.fingerprint === "string"
    && (value.source === undefined || typeof value.source === "string")
    && isOmegaRuntimeAdapterInvocation(value.invocation)
    && Array.isArray(value.tags)
    && value.tags.every((tag) => typeof tag === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

export function isOmegaRuntimeAdapterLifecycleRecord(value: unknown): value is OmegaRuntimeAdapterLifecycleRecord {
  return isJsonObject(value)
    && typeof value.id === "string"
    && value.protocol === OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL
    && typeof value.adapterId === "string"
    && isRuntimeAdapterLifecycleStatus(value.status)
    && typeof value.reviewedAt === "string"
    && typeof value.createdAt === "string"
    && typeof value.fingerprint === "string"
    && (value.source === undefined || typeof value.source === "string")
    && isOmegaRuntimeAdapterLifecycle(value.lifecycle)
    && Array.isArray(value.tags)
    && value.tags.every((tag) => typeof tag === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

export function createAgentEndpointFromRuntimeAdapter(
  manifest: OmegaRuntimeAdapterManifest,
  options: OmegaRuntimeAdapterEndpointOptions = {}
): AgentEndpoint {
  return createAgentEndpoint({
    id: options.id ?? `runtime:${manifest.id}`,
    kind: "remote_agent",
    agentId: options.agentId ?? manifest.id,
    name: manifest.name,
    ...((options.trustDomain ?? manifest.adapterFamily) !== undefined ? { trustDomain: (options.trustDomain ?? manifest.adapterFamily)! } : {}),
    modalities: manifest.modalities,
    capabilities: manifest.capabilities,
    transports: manifest.runtimeProtocols,
    authScopes: manifest.auth,
    policyRefs: uniqueStrings([...(manifest.policyRefs ?? []), ...(options.policyRefs ?? [])]),
    metadata: cleanObject({
      protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
      adapterId: manifest.id,
      adapterKind: manifest.kind,
      adapterFamily: manifest.adapterFamily,
      endpoint: manifest.endpoint,
      version: manifest.version,
      ...(manifest.metadata ?? {}),
      ...(options.metadata ?? {})
    })
  });
}

export function runtimeAdapterToConnectorDefinition(
  manifest: OmegaRuntimeAdapterManifest,
  options: OmegaRuntimeAdapterConnectorOptions = {}
): OmegaConnectorDefinition {
  return {
    id: `automation.runtime.${manifest.id}`,
    name: `${manifest.name} Runtime Bridge`,
    kind: "automation",
    category: options.category ?? "runtime-bridge",
    summary: manifest.summary ?? "Neutral external runtime bridge normalized into Omega capability, trace, eval, and release evidence.",
    sources: ["runtime-adapter-reference", "verification-reference", "omega"],
    auth: manifest.auth,
    risk: manifest.risk,
    modalities: manifest.modalities,
    // No `runtime_bridge_*` executor ships: without the caller's own tools, the bridge is a planned declaration.
    ...(options.tools !== undefined
      ? { status: "available" as const, tools: [...options.tools] }
      : { status: "planned" as const, plannedTools: ["runtime_bridge_invoke", "runtime_bridge_trace", "runtime_bridge_checkpoint"] }),
    skills: [...(options.skills ?? ["adapter-bridge-governance", "protocol-normalization", "runtime-evidence-review"])],
    requiredEnv: [...manifest.requiredSecretRefs],
    tags: uniqueStrings(["runtime", "adapter", "bridge", ...manifest.tags, ...(options.sourceTags ?? [])])
  };
}

export function createDeploymentAdapterReadinessFromRuntimeAdapter(
  target: AgentDeploymentTarget,
  manifest: OmegaRuntimeAdapterManifest,
  readiness: OmegaRuntimeAdapterReadiness = createOmegaRuntimeAdapterReadiness(manifest)
): AgentDeploymentAdapterReadiness {
  const requiredRuntimeCapabilities = uniqueRuntimeCapabilities([
    ...readiness.requiredCapabilities,
    ...(readiness.requiredSecretRefs.length > 0 ? ["secret_binding" as const] : [])
  ]);
  return createAgentDeploymentAdapterReadiness(target, {
    adapter: manifest.id,
    checkedAt: readiness.checkedAt,
    requiredCapabilities: deploymentCapabilitiesFromRuntimeCapabilities(requiredRuntimeCapabilities),
    observedCapabilities: deploymentCapabilitiesFromRuntimeCapabilities(readiness.observedCapabilities),
    requiredCredentialRefs: readiness.requiredCredentialRefs,
    resolvedCredentialRefs: readiness.resolvedCredentialRefs,
    requiredSecretRefs: readiness.requiredSecretRefs,
    resolvedSecretRefs: readiness.resolvedSecretRefs,
    ...(readiness.rollbackRef !== undefined ? { rollbackRef: readiness.rollbackRef } : {}),
    metadata: {
      runtimeAdapterBridge: omegaRuntimeAdapterReadinessToJson(readiness)
    }
  });
}

export function createAgentTaskFromRuntimeAdapterInvocation(
  invocation: OmegaRuntimeAdapterInvocation,
  options: OmegaRuntimeAdapterInvocationMappingOptions
): AgentTask {
  const timestamp = invocation.startedAt ?? options.startedAt ?? nowIso();
  const updatedAt = invocation.completedAt ?? options.completedAt ?? timestamp;
  return createAgentTask({
    id: invocation.id,
    from: options.local,
    to: options.remote,
    objective: invocation.objective,
    status: runtimeInvocationTaskStatus(invocation.status),
    expectedEvidence: uniqueStrings([
      "runtime.adapter.invocation",
      ...runtimeCapabilityEvidence(invocation.operation),
      ...(invocation.expectedEvidence ?? [])
    ]),
    createdAt: timestamp,
    updatedAt,
    metadata: redactSensitiveJsonObject(cleanObject({
      protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
      adapterId: invocation.adapterId,
      operation: invocation.operation,
      ...(invocation.metadata ?? {}),
      ...(options.metadata ?? {})
    }))!
  });
}

export function createAgentMessagesFromRuntimeAdapterInvocation(
  invocation: OmegaRuntimeAdapterInvocation,
  options: OmegaRuntimeAdapterInvocationMappingOptions
): readonly AgentMessage[] {
  const messages: AgentMessage[] = [];
  const traceRefs = uniqueStrings([...(invocation.traceRefs ?? []), ...(options.traceId !== undefined ? [options.traceId] : [])]);
  if (invocation.input !== undefined) {
    messages.push(createAgentMessage({
      id: `${invocation.id}:request`,
      ...(invocation.conversationId !== undefined ? { conversationId: invocation.conversationId } : {}),
      taskId: invocation.id,
      from: options.local,
      to: options.remote,
      intent: "delegation",
      content: invocation.input,
      ...(traceRefs.length > 0 ? { traceRefs } : {}),
      timestamp: invocation.startedAt ?? options.startedAt ?? nowIso(),
      metadata: cleanObject({
        protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
        adapterId: invocation.adapterId,
        operation: invocation.operation,
        phase: "request"
      })
    }));
  }
  if (invocation.output !== undefined) {
    messages.push(createAgentMessage({
      id: `${invocation.id}:response`,
      ...(invocation.conversationId !== undefined ? { conversationId: invocation.conversationId } : {}),
      taskId: invocation.id,
      from: options.remote,
      to: options.local,
      intent: runtimeInvocationTaskStatus(invocation.status) === "failed" ? "status" : "response",
      content: invocation.output,
      ...(invocation.artifactRefs !== undefined ? { artifactRefs: [...invocation.artifactRefs] } : {}),
      ...(traceRefs.length > 0 ? { traceRefs } : {}),
      timestamp: invocation.completedAt ?? options.completedAt ?? invocation.startedAt ?? options.startedAt ?? nowIso(),
      metadata: cleanObject({
        protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
        adapterId: invocation.adapterId,
        operation: invocation.operation,
        phase: "response"
      })
    }));
  }
  if (messages.length === 0) {
    messages.push(createAgentMessage({
      id: `${invocation.id}:status`,
      ...(invocation.conversationId !== undefined ? { conversationId: invocation.conversationId } : {}),
      taskId: invocation.id,
      from: options.remote,
      to: options.local,
      intent: "status",
      content: `${invocation.operation} is ${invocation.status}.`,
      ...(traceRefs.length > 0 ? { traceRefs } : {}),
      timestamp: invocation.completedAt ?? options.completedAt ?? invocation.startedAt ?? options.startedAt ?? nowIso(),
      metadata: cleanObject({
        protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
        adapterId: invocation.adapterId,
        operation: invocation.operation,
        phase: "status"
      })
    }));
  }
  return messages;
}

export function createInteractionTraceFromRuntimeAdapterInvocation(
  invocation: OmegaRuntimeAdapterInvocation,
  options: OmegaRuntimeAdapterInvocationMappingOptions
): InteractionTrace {
  const task = createAgentTaskFromRuntimeAdapterInvocation(invocation, options);
  const messages = createAgentMessagesFromRuntimeAdapterInvocation(invocation, options);
  const events: AgentInteractionEvent[] = [
    createAgentInteractionEvent("agent.task.delegated", {
      id: `${invocation.id}:delegated`,
      task,
      metadata: { protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL, adapterId: invocation.adapterId }
    }),
    ...messages.map((message) => createAgentInteractionEvent("agent.message.sent", {
      message,
      metadata: { protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL, adapterId: invocation.adapterId }
    }))
  ];
  if (["succeeded", "failed", "cancelled", "timed_out"].includes(runtimeInvocationTaskStatus(invocation.status))) {
    events.push(createAgentInteractionEvent("agent.task.completed", {
      id: `${invocation.id}:completed`,
      task,
      metadata: { protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL, adapterId: invocation.adapterId }
    }));
  }
  return {
    id: options.traceId ?? `runtime_trace_${invocation.id}`,
    ...(invocation.conversationId !== undefined ? { conversationId: invocation.conversationId } : {}),
    taskId: invocation.id,
    endpoints: [referenceEndpoint(options.local), referenceEndpoint(options.remote)],
    events,
    startedAt: invocation.startedAt ?? options.startedAt ?? events[0]?.timestamp ?? nowIso(),
    ...(["succeeded", "failed", "cancelled", "timed_out"].includes(runtimeInvocationTaskStatus(invocation.status))
      ? { endedAt: invocation.completedAt ?? options.completedAt ?? nowIso() }
      : {}),
    metadata: redactSensitiveJsonObject(cleanObject({
      protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
      adapterId: invocation.adapterId,
      operation: invocation.operation,
      status: invocation.status,
      ...(invocation.metadata ?? {}),
      ...(options.metadata ?? {})
    }))!
  };
}

function normalizeOmegaRuntimeAdapterManifestRecord(
  input: OmegaRuntimeAdapterManifestRecordCreateInput | OmegaRuntimeAdapterManifestRecord
): OmegaRuntimeAdapterManifestRecord {
  if (isOmegaRuntimeAdapterManifestRecord(input)) {
    const record = createOmegaRuntimeAdapterManifestRecord(cleanObject({
      id: input.id,
      manifest: input.manifest,
      source: input.source,
      tags: input.tags,
      createdAt: input.createdAt,
      metadata: input.metadata
    }) as unknown as OmegaRuntimeAdapterManifestRecordCreateInput);
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Runtime adapter manifest record fingerprint mismatch for ${input.id}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
    return omegaRuntimeAdapterManifestRecordToJson(record);
  }
  return omegaRuntimeAdapterManifestRecordToJson(createOmegaRuntimeAdapterManifestRecord(input));
}

function normalizeOmegaRuntimeAdapterReadinessRecord(
  input: OmegaRuntimeAdapterReadinessRecordCreateInput | OmegaRuntimeAdapterReadinessRecord
): OmegaRuntimeAdapterReadinessRecord {
  if (isOmegaRuntimeAdapterReadinessRecord(input)) {
    const record = createOmegaRuntimeAdapterReadinessRecord(cleanObject({
      id: input.id,
      readiness: input.readiness,
      source: input.source,
      tags: input.tags,
      createdAt: input.createdAt,
      metadata: input.metadata
    }) as unknown as OmegaRuntimeAdapterReadinessRecordCreateInput);
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Runtime adapter readiness record fingerprint mismatch for ${input.id}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
    return omegaRuntimeAdapterReadinessRecordToJson(record);
  }
  return omegaRuntimeAdapterReadinessRecordToJson(createOmegaRuntimeAdapterReadinessRecord(input));
}

function normalizeOmegaRuntimeAdapterInvocationRecord(
  input: OmegaRuntimeAdapterInvocationRecordCreateInput | OmegaRuntimeAdapterInvocationRecord
): OmegaRuntimeAdapterInvocationRecord {
  if (isOmegaRuntimeAdapterInvocationRecord(input)) {
    const record = createOmegaRuntimeAdapterInvocationRecord(cleanObject({
      id: input.id,
      invocation: input.invocation,
      source: input.source,
      tags: input.tags,
      createdAt: input.createdAt,
      metadata: input.metadata
    }) as unknown as OmegaRuntimeAdapterInvocationRecordCreateInput);
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Runtime adapter invocation record fingerprint mismatch for ${input.id}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
    return omegaRuntimeAdapterInvocationRecordToJson(record);
  }
  return omegaRuntimeAdapterInvocationRecordToJson(createOmegaRuntimeAdapterInvocationRecord(input));
}

function normalizeOmegaRuntimeAdapterLifecycleRecord(
  input: OmegaRuntimeAdapterLifecycleRecordCreateInput | OmegaRuntimeAdapterLifecycleRecord
): OmegaRuntimeAdapterLifecycleRecord {
  if (isOmegaRuntimeAdapterLifecycleRecord(input)) {
    const record = createOmegaRuntimeAdapterLifecycleRecord(cleanObject({
      id: input.id,
      lifecycle: input.lifecycle,
      source: input.source,
      tags: input.tags,
      createdAt: input.createdAt,
      metadata: input.metadata
    }) as unknown as OmegaRuntimeAdapterLifecycleRecordCreateInput);
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Runtime adapter lifecycle record fingerprint mismatch for ${input.id}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
    return omegaRuntimeAdapterLifecycleRecordToJson(record);
  }
  return omegaRuntimeAdapterLifecycleRecordToJson(createOmegaRuntimeAdapterLifecycleRecord(input));
}

function assertRuntimeAdapterRecordIdentity(kind: string, id: string, currentFingerprint: string, nextFingerprint: string): void {
  if (currentFingerprint !== nextFingerprint) {
    throw new Error(
      `Runtime adapter ${kind} record identity conflict for ${id}: existing fingerprint ${currentFingerprint} differs from ${nextFingerprint}.`
    );
  }
}

function latestRuntimeAdapterManifestRecord(
  records: readonly OmegaRuntimeAdapterManifestRecord[],
  adapterId: string
): OmegaRuntimeAdapterManifestRecord | undefined {
  return sortedRuntimeAdapterManifestRecords(records.filter((record) => record.adapterId === adapterId)).at(-1);
}

function latestRuntimeAdapterReadinessRecord(
  records: readonly OmegaRuntimeAdapterReadinessRecord[],
  adapterId: string
): OmegaRuntimeAdapterReadinessRecord | undefined {
  return sortedRuntimeAdapterReadinessRecords(records.filter((record) => record.adapterId === adapterId)).at(-1);
}

function latestRuntimeAdapterInvocationRecord(
  records: readonly OmegaRuntimeAdapterInvocationRecord[],
  adapterId: string
): OmegaRuntimeAdapterInvocationRecord | undefined {
  return sortedRuntimeAdapterInvocationRecords(records.filter((record) => record.adapterId === adapterId)).at(-1);
}

function latestRuntimeAdapterInvocationRecordByInvocationId(
  records: readonly OmegaRuntimeAdapterInvocationRecord[],
  invocationId: string
): OmegaRuntimeAdapterInvocationRecord | undefined {
  return sortedRuntimeAdapterInvocationRecords(records.filter((record) => record.invocation.id === invocationId)).at(-1);
}

function latestRuntimeAdapterLifecycleRecord(
  records: readonly OmegaRuntimeAdapterLifecycleRecord[],
  adapterId: string
): OmegaRuntimeAdapterLifecycleRecord | undefined {
  return sortedRuntimeAdapterLifecycleRecords(records.filter((record) => record.adapterId === adapterId)).at(-1);
}

function sortedRuntimeAdapterManifestRecords<T extends OmegaRuntimeAdapterManifestRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt);
    return left.id.localeCompare(right.id);
  });
}

function sortedRuntimeAdapterReadinessRecords<T extends OmegaRuntimeAdapterReadinessRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.checkedAt !== right.checkedAt) return left.checkedAt.localeCompare(right.checkedAt);
    if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt);
    return left.id.localeCompare(right.id);
  });
}

function sortedRuntimeAdapterInvocationRecords<T extends OmegaRuntimeAdapterInvocationRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.invocation.id === right.invocation.id) {
      const leftStatusUpdatedAt = runtimeAdapterInvocationStatusUpdatedAt(left.invocation.metadata);
      const rightStatusUpdatedAt = runtimeAdapterInvocationStatusUpdatedAt(right.invocation.metadata);
      if ((leftStatusUpdatedAt === undefined) !== (rightStatusUpdatedAt === undefined)) {
        return leftStatusUpdatedAt === undefined ? -1 : 1;
      }
      if (leftStatusUpdatedAt !== undefined && rightStatusUpdatedAt !== undefined && leftStatusUpdatedAt !== rightStatusUpdatedAt) {
        return leftStatusUpdatedAt.localeCompare(rightStatusUpdatedAt);
      }
    }
    const leftObservedAt = runtimeAdapterInvocationRecordObservedAt(left);
    const rightObservedAt = runtimeAdapterInvocationRecordObservedAt(right);
    if (leftObservedAt !== rightObservedAt) return leftObservedAt.localeCompare(rightObservedAt);
    if (left.startedAt !== right.startedAt) return left.startedAt.localeCompare(right.startedAt);
    if ((left.completedAt ?? "") !== (right.completedAt ?? "")) return (left.completedAt ?? "").localeCompare(right.completedAt ?? "");
    if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt);
    return left.id.localeCompare(right.id);
  });
}

function runtimeAdapterInvocationRecordObservedAt(record: OmegaRuntimeAdapterInvocationRecord): string {
  return runtimeAdapterInvocationStatusUpdatedAt(record.invocation.metadata)
    ?? record.completedAt
    ?? record.createdAt
    ?? record.startedAt;
}

function runtimeAdapterInvocationStatusUpdatedAt(metadata?: JsonObject): string | undefined {
  const statusUpdate = metadata?.statusUpdate;
  if (!isJsonObject(statusUpdate)) {
    return undefined;
  }
  return typeof statusUpdate.updatedAt === "string" ? statusUpdate.updatedAt : undefined;
}

function sortedRuntimeAdapterLifecycleRecords<T extends OmegaRuntimeAdapterLifecycleRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.reviewedAt !== right.reviewedAt) return left.reviewedAt.localeCompare(right.reviewedAt);
    if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt);
    return left.id.localeCompare(right.id);
  });
}

function applyLimit<T>(records: readonly T[], limit?: number): T[] {
  if (limit === undefined) {
    return [...records];
  }
  const normalized = Math.max(0, Math.floor(limit));
  return normalized === 0 ? [] : [...records].slice(-normalized);
}

function sanitizeRuntimeAdapterManifestForStore(manifest: OmegaRuntimeAdapterManifest): OmegaRuntimeAdapterManifest {
  return cleanObject({
    ...omegaRuntimeAdapterManifestToJson(manifest),
    metadata: redactSensitiveJsonObject(manifest.metadata)
  }) as unknown as OmegaRuntimeAdapterManifest;
}

function sanitizeRuntimeAdapterReadinessForStore(readiness: OmegaRuntimeAdapterReadiness): OmegaRuntimeAdapterReadiness {
  return cleanObject({
    ...omegaRuntimeAdapterReadinessToJson(readiness),
    findings: readiness.findings.map((finding) => cleanObject({
      ...runtimeAdapterFindingToJson(finding),
      metadata: redactSensitiveJsonObject(finding.metadata)
    })),
    metadata: redactSensitiveJsonObject(readiness.metadata)
  }) as unknown as OmegaRuntimeAdapterReadiness;
}

function sanitizeRuntimeAdapterInvocationForStore(invocation: OmegaRuntimeAdapterInvocation): OmegaRuntimeAdapterInvocation {
  return cleanObject({
    ...omegaRuntimeAdapterInvocationToJson(invocation),
    metadata: redactSensitiveJsonObject(invocation.metadata)
  }) as unknown as OmegaRuntimeAdapterInvocation;
}

function sanitizeRuntimeAdapterLifecycleForStore(lifecycle: OmegaRuntimeAdapterLifecycle): OmegaRuntimeAdapterLifecycle {
  return cleanObject({
    ...omegaRuntimeAdapterLifecycleToJson(lifecycle),
    metadata: redactSensitiveJsonObject(lifecycle.metadata)
  }) as unknown as OmegaRuntimeAdapterLifecycle;
}

function isOmegaRuntimeAdapterManifest(value: unknown): value is OmegaRuntimeAdapterManifest {
  return isJsonObject(value)
    && value.protocol === OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL
    && typeof value.id === "string"
    && typeof value.name === "string"
    && isRuntimeAdapterKind(value.kind)
    && Array.isArray(value.runtimeProtocols)
    && value.runtimeProtocols.every(isRuntimeAdapterProtocol)
    && Array.isArray(value.modalities)
    && value.modalities.every(isModality)
    && Array.isArray(value.capabilities)
    && value.capabilities.every(isRuntimeAdapterCapability)
    && Array.isArray(value.auth)
    && value.auth.every((auth) => typeof auth === "string")
    && typeof value.risk === "string"
    && (value.endpoint === undefined || typeof value.endpoint === "string")
    && (value.statusEndpoint === undefined || typeof value.statusEndpoint === "string")
    && (value.credentialBindings === undefined || (Array.isArray(value.credentialBindings) && value.credentialBindings.every(isRuntimeAdapterCredentialBinding)))
    && Array.isArray(value.requiredCredentialRefs)
    && value.requiredCredentialRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.requiredSecretRefs)
    && value.requiredSecretRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.policyRefs)
    && value.policyRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.evidenceRefs)
    && value.evidenceRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.tags)
    && value.tags.every((tag) => typeof tag === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function isOmegaRuntimeAdapterReadiness(value: unknown): value is OmegaRuntimeAdapterReadiness {
  return isJsonObject(value)
    && value.protocol === OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL
    && typeof value.id === "string"
    && typeof value.adapterId === "string"
    && isRuntimeAdapterStatus(value.status)
    && typeof value.ready === "boolean"
    && typeof value.checkedAt === "string"
    && typeof value.fingerprint === "string"
    && Array.isArray(value.requiredCapabilities)
    && value.requiredCapabilities.every(isRuntimeAdapterCapability)
    && Array.isArray(value.observedCapabilities)
    && value.observedCapabilities.every(isRuntimeAdapterCapability)
    && Array.isArray(value.missingCapabilities)
    && value.missingCapabilities.every(isRuntimeAdapterCapability)
    && Array.isArray(value.requiredModalities)
    && value.requiredModalities.every(isModality)
    && Array.isArray(value.observedModalities)
    && value.observedModalities.every(isModality)
    && Array.isArray(value.missingModalities)
    && value.missingModalities.every(isModality)
    && Array.isArray(value.requiredProtocols)
    && value.requiredProtocols.every(isRuntimeAdapterProtocol)
    && Array.isArray(value.observedProtocols)
    && value.observedProtocols.every(isRuntimeAdapterProtocol)
    && Array.isArray(value.missingProtocols)
    && value.missingProtocols.every(isRuntimeAdapterProtocol)
    && Array.isArray(value.requiredCredentialRefs)
    && value.requiredCredentialRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.resolvedCredentialRefs)
    && value.resolvedCredentialRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.missingCredentialRefs)
    && value.missingCredentialRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.requiredSecretRefs)
    && value.requiredSecretRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.resolvedSecretRefs)
    && value.resolvedSecretRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.missingSecretRefs)
    && value.missingSecretRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.requiredEvidenceRefs)
    && value.requiredEvidenceRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.resolvedEvidenceRefs)
    && value.resolvedEvidenceRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.missingEvidenceRefs)
    && value.missingEvidenceRefs.every((ref) => typeof ref === "string")
    && (value.rollbackRef === undefined || typeof value.rollbackRef === "string")
    && Array.isArray(value.findings)
    && value.findings.every(isRuntimeAdapterFinding)
    && typeof value.summary === "string"
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function isOmegaRuntimeAdapterLifecycle(value: unknown): value is OmegaRuntimeAdapterLifecycle {
  return isJsonObject(value)
    && value.protocol === OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL
    && typeof value.id === "string"
    && typeof value.adapterId === "string"
    && isRuntimeAdapterLifecycleStatus(value.status)
    && typeof value.reviewedAt === "string"
    && (value.reviewerId === undefined || typeof value.reviewerId === "string")
    && (value.reason === undefined || typeof value.reason === "string")
    && (value.readinessRef === undefined || typeof value.readinessRef === "string")
    && Array.isArray(value.invocationRefs)
    && value.invocationRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.evidenceRefs)
    && value.evidenceRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.policyRefs)
    && value.policyRefs.every((ref) => typeof ref === "string")
    && (value.rollbackRef === undefined || typeof value.rollbackRef === "string")
    && (value.expiresAt === undefined || typeof value.expiresAt === "string")
    && typeof value.summary === "string"
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function isOmegaRuntimeAdapterInvocation(value: unknown): value is OmegaRuntimeAdapterInvocation {
  return isJsonObject(value)
    && typeof value.id === "string"
    && typeof value.adapterId === "string"
    && isRuntimeAdapterCapability(value.operation)
    && typeof value.objective === "string"
    && isRuntimeAdapterInvocationStatus(value.status)
    && (value.parentInvocationId === undefined || typeof value.parentInvocationId === "string")
    && (value.rootInvocationId === undefined || typeof value.rootInvocationId === "string")
    && (value.childInvocationRefs === undefined || (Array.isArray(value.childInvocationRefs) && value.childInvocationRefs.every((ref) => typeof ref === "string")))
    && (value.conversationId === undefined || typeof value.conversationId === "string")
    && isRuntimeAdapterInvocationContent(value.input)
    && isRuntimeAdapterInvocationContent(value.output)
    && (value.artifactRefs === undefined || (Array.isArray(value.artifactRefs) && value.artifactRefs.every((ref) => typeof ref === "string")))
    && (value.traceRefs === undefined || (Array.isArray(value.traceRefs) && value.traceRefs.every((ref) => typeof ref === "string")))
    && (value.expectedEvidence === undefined || (Array.isArray(value.expectedEvidence) && value.expectedEvidence.every((ref) => typeof ref === "string")))
    && (value.startedAt === undefined || typeof value.startedAt === "string")
    && (value.completedAt === undefined || typeof value.completedAt === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function isRuntimeAdapterInvocationContent(value: unknown): value is OmegaRuntimeAdapterInvocation["input"] {
  return value === undefined
    || typeof value === "string"
    || Array.isArray(value);
}

function isRuntimeAdapterFinding(value: unknown): value is OmegaRuntimeAdapterFinding {
  return isJsonObject(value)
    && typeof value.id === "string"
    && isRuntimeAdapterFindingKind(value.kind)
    && isRuntimeAdapterFindingSeverity(value.severity)
    && typeof value.summary === "string"
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function runtimeAdapterFinding(
  manifest: OmegaRuntimeAdapterManifest,
  kind: OmegaRuntimeAdapterFindingKind,
  severity: OmegaRuntimeAdapterFindingSeverity,
  summary: string,
  metadata?: JsonObject
): OmegaRuntimeAdapterFinding {
  return cleanObject({
    id: `${manifest.id}:${kind}:${stableFingerprint(cleanObject({ summary, metadata })).slice(0, 8)}`,
    kind,
    severity,
    summary,
    metadata
  }) as unknown as OmegaRuntimeAdapterFinding;
}

function runtimeAdapterInvocationStatusFromValue(value: JsonValue | undefined): OmegaRuntimeAdapterInvocationStatus | undefined {
  return isRuntimeAdapterInvocationStatus(value) ? value : undefined;
}

/**
 * What a peer reply means. A reply that cannot be read as a bridge reply must never record success for a job
 * that may not have run: an unknown `status` value, or a 2xx body that is not a JSON object (an HTML page from
 * a proxy, plain text), is a failure whose output names the problem. An empty 2xx body keeps the fallback.
 */
function runtimeAdapterReplyVerdict(
  ok: boolean,
  body: JsonValue | undefined,
  object: JsonObject | undefined,
  fallback: OmegaRuntimeAdapterInvocationStatus
): { readonly status: OmegaRuntimeAdapterInvocationStatus; readonly problem?: string } {
  if (!ok) return { status: runtimeAdapterInvocationStatusFromValue(object?.status) ?? "failed" };
  if (object !== undefined && object.status !== undefined) {
    const known = runtimeAdapterInvocationStatusFromValue(object.status);
    if (known !== undefined) return { status: known };
    return { status: "failed", problem: `Runtime adapter peer replied with an unknown status ${JSON.stringify(object.status)}.` };
  }
  if (body !== undefined && object === undefined) {
    return { status: "failed", problem: "Runtime adapter peer replied 2xx with a body that is not a JSON object, so the job cannot be confirmed." };
  }
  return { status: fallback };
}

function isTerminalRuntimeAdapterInvocationStatus(status: OmegaRuntimeAdapterInvocationStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled" || status === "timed_out";
}

function parseRuntimeAdapterBridgeResponseBody(value: string): JsonValue | undefined {
  if (!value.trim()) {
    return undefined;
  }
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return value;
  }
}

function runtimeAdapterStatusEndpoint(
  manifest: OmegaRuntimeAdapterManifest,
  invocation: OmegaRuntimeAdapterInvocation,
  endpoint?: string
): string | undefined {
  const template = endpoint ?? manifest.statusEndpoint;
  if (template === undefined) {
    return undefined;
  }
  return template
    .replaceAll("{adapterId}", () => pathSegment(manifest.id, "Runtime adapter id"))
    .replaceAll("{invocationId}", () => pathSegment(invocation.id, "Runtime adapter invocation id"))
    .replaceAll(":adapterId", () => pathSegment(manifest.id, "Runtime adapter id"))
    .replaceAll(":invocationId", () => pathSegment(invocation.id, "Runtime adapter invocation id"));
}

function runtimeAdapterInvocationOutputFromResponseBody(value: JsonValue | undefined): OmegaRuntimeAdapterInvocation["output"] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  if (isJsonObject(value)) {
    const output = value.output ?? value.result ?? value.text;
    if (typeof output === "string" || Array.isArray(output)) {
      return output as OmegaRuntimeAdapterInvocation["output"];
    }
  }
  return JSON.stringify(value);
}

function runtimeAdapterStringRefsFromValue(value: JsonValue | undefined): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value.map((item) => item.trim()).filter(Boolean);
  }
  return undefined;
}

function runtimeAdapterStringFromValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function runtimeAdapterErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runtimeInvocationTaskStatus(status: OmegaRuntimeAdapterInvocationStatus): AgentTaskStatus {
  return status;
}

function runtimeCapabilityEvidence(capability: OmegaRuntimeAdapterCapability): string[] {
  switch (capability) {
    case "agent_run": return ["agent.run.receipt"];
    case "workflow_run": return ["workflow.run.receipt"];
    case "workflow_resume": return ["workflow.resume.receipt", "checkpoint.receipt"];
    case "tool_call": return ["tool.call.receipt"];
    case "trace_export": return ["trace.export.receipt"];
    case "eval_export": return ["eval.result.receipt"];
    case "checkpoint": return ["checkpoint.receipt"];
    case "rollback": return ["rollback.receipt"];
    default: return [`runtime.${capability}.receipt`];
  }
}

function referenceEndpoint(input: AgentReference | AgentEndpoint): AgentEndpoint {
  if ("modalities" in input || "capabilities" in input || "transports" in input || "authScopes" in input) {
    return input as AgentEndpoint;
  }
  if ("kind" in input && input.kind !== undefined && "id" in input) {
    const reference = agentReference(input);
    return createAgentEndpoint({
      id: reference.id,
      kind: reference.kind ?? "remote_agent",
      ...(reference.name !== undefined ? { name: reference.name } : {}),
      ...(reference.agentId !== undefined ? { agentId: reference.agentId } : {})
    });
  }
  return input as AgentEndpoint;
}

function runtimeAdapterFindingToJson(finding: OmegaRuntimeAdapterFinding): JsonObject {
  return cleanObject({
    id: finding.id,
    kind: finding.kind,
    severity: finding.severity,
    summary: finding.summary,
    metadata: finding.metadata
  });
}

function runtimeAdapterLifecycleSummary(
  adapterId: string,
  status: OmegaRuntimeAdapterLifecycleStatus,
  reason?: string
): string {
  const base =
    status === "promoted" ? `Runtime adapter ${adapterId} is promoted for governed use.` :
    status === "accepted" ? `Runtime adapter ${adapterId} is accepted for controlled use.` :
    status === "rejected" ? `Runtime adapter ${adapterId} was rejected during review.` :
    status === "retired" ? `Runtime adapter ${adapterId} was retired from governed use.` :
    `Runtime adapter ${adapterId} is proposed for review.`;
  return reason !== undefined && reason.trim().length > 0 ? `${base} ${reason}` : base;
}

function runtimeAdapterCredentialBindingToJson(binding: OmegaRuntimeAdapterCredentialBinding): JsonObject {
  return cleanObject({
    id: binding.id,
    ref: binding.ref,
    kind: binding.kind,
    secretRef: binding.secretRef,
    headerName: binding.headerName,
    required: binding.required,
    metadata: redactSensitiveJsonObject(binding.metadata)
  });
}

function runtimeAdapterCredentialEvidence(
  binding: OmegaRuntimeAdapterCredentialBinding,
  options: {
    readonly status: OmegaRuntimeAdapterCredentialStatus;
    readonly summary: string;
    readonly secretRef?: OmegaSecretReference;
    readonly secretResolution?: OmegaSecretResolutionEvidence;
    readonly headerName?: string;
    readonly resolvedAt?: string;
  }
): OmegaRuntimeAdapterCredentialEvidence {
  return cleanObject({
    id: binding.id ?? `runtime_credential_${sanitizeId(binding.ref)}`,
    ref: binding.ref,
    kind: binding.kind ?? "bearer",
    status: options.status,
    secretRef: options.secretRef ?? binding.secretRef,
    secretResolution: options.secretResolution,
    headerName: options.headerName ?? binding.headerName,
    resolvedAt: options.resolvedAt,
    summary: options.summary,
    metadata: redactSensitiveJsonObject(binding.metadata)
  }) as unknown as OmegaRuntimeAdapterCredentialEvidence;
}

function normalizeRuntimeAdapterCredentialBindings(
  bindings: readonly OmegaRuntimeAdapterCredentialBinding[]
): OmegaRuntimeAdapterCredentialBinding[] {
  return bindings.map((binding, index) => normalizeRuntimeAdapterCredentialBinding(binding, index));
}

function normalizeRuntimeAdapterCredentialBinding(
  binding: OmegaRuntimeAdapterCredentialBinding,
  index: number
): OmegaRuntimeAdapterCredentialBinding {
  return cleanObject({
    id: binding.id ?? `runtime_credential_${index + 1}_${sanitizeId(binding.ref)}`,
    ref: binding.ref,
    kind: binding.kind ?? "bearer",
    secretRef: binding.secretRef,
    headerName: binding.headerName !== undefined ? binding.headerName.trim().toLowerCase() : undefined,
    required: binding.required,
    metadata: redactSensitiveJsonObject(binding.metadata)
  }) as unknown as OmegaRuntimeAdapterCredentialBinding;
}

function defaultRuntimeAdapterCredentialBindings(manifest: OmegaRuntimeAdapterManifest): OmegaRuntimeAdapterCredentialBinding[] {
  return uniqueStrings(manifest.requiredCredentialRefs).map((ref, index) => normalizeRuntimeAdapterCredentialBinding(cleanObject({
    ref,
    kind: index === 0 ? "bearer" : "header",
    headerName: index === 0 ? undefined : `x-omega-runtime-credential-${sanitizeId(ref).slice(0, 48)}`,
    required: true
  }) as unknown as OmegaRuntimeAdapterCredentialBinding, index));
}

function runtimeAdapterCredentialHeaderName(binding: OmegaRuntimeAdapterCredentialBinding): string | undefined {
  const kind = binding.kind ?? "bearer";
  if (kind === "bearer") {
    return "authorization";
  }
  if (kind === "api_key") {
    return binding.headerName !== undefined && binding.headerName.trim().length > 0
      ? binding.headerName.trim().toLowerCase()
      : "x-omega-runtime-api-key";
  }
  return binding.headerName !== undefined && binding.headerName.trim().length > 0
    ? binding.headerName.trim().toLowerCase()
    : undefined;
}

function runtimeAdapterCredentialHeaderValue(binding: OmegaRuntimeAdapterCredentialBinding, value: string): string {
  return (binding.kind ?? "bearer") === "bearer" ? `Bearer ${value}` : value;
}

function runtimeAdapterCredentialSecretReference(ref: string): OmegaSecretReference {
  const separator = ref.indexOf(":");
  const namespace = separator > 0 ? ref.slice(0, separator) : undefined;
  const rawName = separator > 0 ? ref.slice(separator + 1) : ref;
  const envName = rawName.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase();
  return cleanObject({
    name: envName || sanitizeId(ref).replace(/[^a-z0-9]+/g, "_").toUpperCase(),
    namespace,
    path: ref,
    metadata: { ref }
  }) as unknown as OmegaSecretReference;
}

function runtimeAdapterSecretResolutionIsExpired(
  evidence: OmegaSecretResolutionEvidence,
  resolvedAt: string
): boolean {
  if (evidence.status !== "resolved" || evidence.expiresAt === undefined) {
    return false;
  }
  const expiresAt = Date.parse(evidence.expiresAt);
  const resolvedAtMs = Date.parse(resolvedAt);
  return Number.isFinite(expiresAt) && Number.isFinite(resolvedAtMs) && expiresAt <= resolvedAtMs;
}

function runtimeAdapterCredentialSecretResolutionEvidence(
  evidence: OmegaSecretResolutionEvidence
): OmegaSecretResolutionEvidence {
  return cleanObject({
    providerId: evidence.providerId,
    providerKind: evidence.providerKind,
    name: evidence.name,
    namespace: evidence.namespace,
    version: evidence.version,
    path: evidence.path,
    status: evidence.status,
    resolvedAt: evidence.resolvedAt,
    expiresAt: evidence.expiresAt,
    latencyMs: evidence.latencyMs,
    summary: `Secret resolution status: ${evidence.status}.`
  }) as unknown as OmegaSecretResolutionEvidence;
}

function runtimeAdapterCredentialStatusFromSecretStatus(
  status: OmegaSecretResolutionEvidence["status"],
  optional: boolean
): OmegaRuntimeAdapterCredentialStatus {
  if (status === "resolved") {
    return "resolved";
  }
  if (optional && status === "missing") {
    return "not_required";
  }
  if (status === "missing") {
    return "missing";
  }
  return "invalid";
}

function runtimeAdapterStatus(findings: readonly OmegaRuntimeAdapterFinding[]): OmegaRuntimeAdapterStatus {
  if (findings.some((finding) => finding.severity === "critical")) {
    return "blocked";
  }
  if (findings.some((finding) => finding.severity === "warning")) {
    return "review_required";
  }
  return "ready";
}

function deploymentCapabilitiesFromRuntimeCapabilities(
  capabilities: readonly OmegaRuntimeAdapterCapability[]
): AgentDeploymentAdapterCapability[] {
  return uniqueDeploymentCapabilities(capabilities.flatMap((capability): AgentDeploymentAdapterCapability[] => {
    switch (capability) {
      case "agent_run": return ["release_invocation"];
      case "workflow_run": return ["workflow_invocation"];
      case "workflow_resume": return ["workflow_invocation"];
      case "streaming": return ["streaming"];
      case "trace_export": return ["logs"];
      case "metric_export": return ["metrics"];
      case "eval_export": return ["online_eval"];
      case "secret_binding": return ["secrets"];
      case "drift_monitor": return ["drift_worker"];
      case "rollback": return ["rollback"];
      default: return [];
    }
  }));
}

function defaultRuntimeAdapterCapabilities(kind: OmegaRuntimeAdapterKind): OmegaRuntimeAdapterCapability[] {
  switch (kind) {
    case "agent_runtime": return ["agent_run", "tool_call", "streaming", "trace_export", "secret_binding"];
    case "workflow_runtime": return ["agent_run", "workflow_run", "workflow_resume", "tool_call", "checkpoint", "trace_export", "eval_export", "secret_binding"];
    case "realtime_runtime": return ["agent_run", "streaming", "human_handoff", "multimodal_input", "multimodal_output", "trace_export", "secret_binding"];
    case "tool_runtime": return ["tool_call", "trace_export", "secret_binding", "sandbox"];
    case "hybrid_runtime": return ["agent_run", "workflow_run", "workflow_resume", "tool_call", "streaming", "checkpoint", "multimodal_input", "multimodal_output", "trace_export", "eval_export", "secret_binding"];
  }
}

function requiredRuntimeCapabilitiesForKind(kind: OmegaRuntimeAdapterKind): OmegaRuntimeAdapterCapability[] {
  switch (kind) {
    case "agent_runtime": return ["agent_run", "trace_export"];
    case "workflow_runtime": return ["workflow_run", "checkpoint", "trace_export", "eval_export"];
    case "realtime_runtime": return ["agent_run", "streaming", "multimodal_input", "multimodal_output", "trace_export"];
    case "tool_runtime": return ["tool_call", "trace_export", "sandbox"];
    case "hybrid_runtime": return ["agent_run", "workflow_run", "streaming", "trace_export", "eval_export"];
  }
}

function requiredModalitiesForKind(kind: OmegaRuntimeAdapterKind): Modality[] {
  switch (kind) {
    case "realtime_runtime": return ["text", "audio", "event"];
    case "tool_runtime": return ["text", "file", "event"];
    default: return ["text", "event"];
  }
}

function requiredProtocolsForCapabilities(capabilities: readonly OmegaRuntimeAdapterCapability[]): OmegaRuntimeAdapterProtocol[] {
  const protocols: OmegaRuntimeAdapterProtocol[] = [];
  if (capabilities.some((capability) => capability === "agent_run" || capability === "workflow_run" || capability === "workflow_resume" || capability === "streaming")) {
    protocols.push("a2a");
  }
  if (capabilities.includes("tool_call")) {
    protocols.push("mcp");
  }
  if (capabilities.some((capability) => capability === "multimodal_input" || capability === "multimodal_output" || capability === "human_handoff")) {
    protocols.push("ag_ui");
  }
  return protocols.length > 0 ? protocols : ["custom"];
}

function modalitiesFromRuntimeCapabilities(capabilities: readonly OmegaRuntimeAdapterCapability[]): Modality[] {
  const modalities: Modality[] = ["text", "event"];
  if (capabilities.includes("multimodal_input") || capabilities.includes("multimodal_output")) {
    modalities.push("image", "audio", "video", "file");
  }
  if (capabilities.includes("tool_call") || capabilities.includes("sandbox")) {
    modalities.push("file");
  }
  return uniqueModalities(modalities);
}

function titleFromId(id: string): string {
  return id
    .split(/[-_.:\s]+/g)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ") || "Runtime Adapter";
}

function sanitizeId(value: string): string {
  const sanitized = value.trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized || "runtime-adapter";
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(sortJson(value))).digest("hex");
}

function sortJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, sortJson(item)]));
  }
  return value;
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

const RUNTIME_ADAPTER_KINDS: readonly OmegaRuntimeAdapterKind[] = ["agent_runtime", "workflow_runtime", "realtime_runtime", "tool_runtime", "hybrid_runtime"];
const RUNTIME_ADAPTER_PROTOCOLS: readonly OmegaRuntimeAdapterProtocol[] = ["omega", "a2a", "mcp", "ag_ui", "realtime", "openapi", "webhook", "custom"];
const RUNTIME_ADAPTER_STATUSES: readonly OmegaRuntimeAdapterStatus[] = ["ready", "review_required", "blocked"];
const RUNTIME_ADAPTER_INVOCATION_STATUSES: readonly OmegaRuntimeAdapterInvocationStatus[] = ["proposed", "accepted", "running", "waiting", "succeeded", "failed", "cancelled", "timed_out"];
const RUNTIME_ADAPTER_CREDENTIAL_KINDS: readonly OmegaRuntimeAdapterCredentialKind[] = ["bearer", "header", "api_key"];
const RUNTIME_ADAPTER_LIFECYCLE_STATUSES: readonly OmegaRuntimeAdapterLifecycleStatus[] = ["proposed", "accepted", "rejected", "promoted", "retired"];
const RUNTIME_ADAPTER_FINDING_SEVERITIES: readonly OmegaRuntimeAdapterFindingSeverity[] = ["info", "warning", "critical"];
const RUNTIME_ADAPTER_FINDING_KINDS: readonly OmegaRuntimeAdapterFindingKind[] = [
  "missing_capability",
  "missing_modality",
  "missing_protocol",
  "missing_credential",
  "missing_secret",
  "missing_evidence",
  "missing_rollback"
];
const RUNTIME_ADAPTER_CAPABILITIES: readonly OmegaRuntimeAdapterCapability[] = [
  "agent_run",
  "workflow_run",
  "workflow_resume",
  "tool_call",
  "streaming",
  "checkpoint",
  "human_handoff",
  "multimodal_input",
  "multimodal_output",
  "memory_read",
  "memory_write",
  "context_lease",
  "trace_export",
  "metric_export",
  "eval_export",
  "secret_binding",
  "sandbox",
  "rollback",
  "drift_monitor"
];
const MODALITIES: readonly Modality[] = ["text", "image", "audio", "video", "file", "event"];

function isRuntimeAdapterKind(value: unknown): value is OmegaRuntimeAdapterKind {
  return typeof value === "string" && RUNTIME_ADAPTER_KINDS.includes(value as OmegaRuntimeAdapterKind);
}

function isRuntimeAdapterProtocol(value: unknown): value is OmegaRuntimeAdapterProtocol {
  return typeof value === "string" && RUNTIME_ADAPTER_PROTOCOLS.includes(value as OmegaRuntimeAdapterProtocol);
}

function isRuntimeAdapterStatus(value: unknown): value is OmegaRuntimeAdapterStatus {
  return typeof value === "string" && RUNTIME_ADAPTER_STATUSES.includes(value as OmegaRuntimeAdapterStatus);
}

function isRuntimeAdapterInvocationStatus(value: unknown): value is OmegaRuntimeAdapterInvocationStatus {
  return typeof value === "string" && RUNTIME_ADAPTER_INVOCATION_STATUSES.includes(value as OmegaRuntimeAdapterInvocationStatus);
}

function isRuntimeAdapterCredentialKind(value: unknown): value is OmegaRuntimeAdapterCredentialKind {
  return typeof value === "string" && RUNTIME_ADAPTER_CREDENTIAL_KINDS.includes(value as OmegaRuntimeAdapterCredentialKind);
}

function isRuntimeAdapterLifecycleStatus(value: unknown): value is OmegaRuntimeAdapterLifecycleStatus {
  return typeof value === "string" && RUNTIME_ADAPTER_LIFECYCLE_STATUSES.includes(value as OmegaRuntimeAdapterLifecycleStatus);
}

function isRuntimeAdapterCredentialBinding(value: unknown): value is OmegaRuntimeAdapterCredentialBinding {
  return isJsonObject(value)
    && (value.id === undefined || typeof value.id === "string")
    && typeof value.ref === "string"
    && (value.kind === undefined || isRuntimeAdapterCredentialKind(value.kind))
    && (value.secretRef === undefined || isOmegaSecretReference(value.secretRef))
    && (value.headerName === undefined || typeof value.headerName === "string")
    && (value.required === undefined || typeof value.required === "boolean")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function isOmegaSecretReference(value: unknown): value is OmegaSecretReference {
  return isJsonObject(value)
    && typeof value.name === "string"
    && (value.providerId === undefined || typeof value.providerId === "string")
    && (value.namespace === undefined || typeof value.namespace === "string")
    && (value.version === undefined || typeof value.version === "string")
    && (value.path === undefined || typeof value.path === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function isRuntimeAdapterFindingSeverity(value: unknown): value is OmegaRuntimeAdapterFindingSeverity {
  return typeof value === "string" && RUNTIME_ADAPTER_FINDING_SEVERITIES.includes(value as OmegaRuntimeAdapterFindingSeverity);
}

function isRuntimeAdapterFindingKind(value: unknown): value is OmegaRuntimeAdapterFindingKind {
  return typeof value === "string" && RUNTIME_ADAPTER_FINDING_KINDS.includes(value as OmegaRuntimeAdapterFindingKind);
}

function isRuntimeAdapterCapability(value: unknown): value is OmegaRuntimeAdapterCapability {
  return typeof value === "string" && RUNTIME_ADAPTER_CAPABILITIES.includes(value as OmegaRuntimeAdapterCapability);
}

function isModality(value: unknown): value is Modality {
  return typeof value === "string" && MODALITIES.includes(value as Modality);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// One redaction implementation for the whole product: see ./secret-redaction.ts.
function redactSensitiveJsonObject(value?: JsonObject): JsonObject | undefined {
  return redactSecretsInJsonObject(value);
}

function uniqueRuntimeCapabilities(values: readonly OmegaRuntimeAdapterCapability[]): OmegaRuntimeAdapterCapability[] {
  return [...new Set(values)];
}

function uniqueRuntimeProtocols(values: readonly OmegaRuntimeAdapterProtocol[]): OmegaRuntimeAdapterProtocol[] {
  return [...new Set(values)];
}

function uniqueConnectorAuth(values: readonly OmegaConnectorAuth[]): OmegaConnectorAuth[] {
  return [...new Set(values)];
}

function uniqueDeploymentCapabilities(values: readonly AgentDeploymentAdapterCapability[]): AgentDeploymentAdapterCapability[] {
  return [...new Set(values)];
}

function uniqueModalities(values: readonly Modality[]): Modality[] {
  return [...new Set(values)];
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

/**
 * The registry file's content: every record of each kind in a stable order. A write folds in what other
 * writers saved first, so these maps hold everything known when the lock is held.
 */
function runtimeAdapterRegistryPayload(
  manifests: ReadonlyMap<string, OmegaRuntimeAdapterManifestRecord>,
  readiness: ReadonlyMap<string, OmegaRuntimeAdapterReadinessRecord>,
  invocations: ReadonlyMap<string, OmegaRuntimeAdapterInvocationRecord>,
  lifecycle: ReadonlyMap<string, OmegaRuntimeAdapterLifecycleRecord>
): OmegaRuntimeAdapterRegistryPayload {
  return {
    version: 1,
    manifests: sortedRuntimeAdapterManifestRecords(Array.from(manifests.values())).map(omegaRuntimeAdapterManifestRecordToJson),
    readiness: sortedRuntimeAdapterReadinessRecords(Array.from(readiness.values())).map(omegaRuntimeAdapterReadinessRecordToJson),
    invocations: sortedRuntimeAdapterInvocationRecords(Array.from(invocations.values())).map(omegaRuntimeAdapterInvocationRecordToJson),
    lifecycle: sortedRuntimeAdapterLifecycleRecords(Array.from(lifecycle.values())).map(omegaRuntimeAdapterLifecycleRecordToJson)
  };
}

/**
 * A request as its invocation record keeps it. `credentials` holds evidence about credentials (ref, status, header name),
 * never a value, so each entry is masked on its own and not as data below a secret name.
 */
function recordedRuntimeAdapterRequest(request: JsonObject): JsonObject {
  const { credentials } = request;
  return {
    ...redactSecretsInJsonObject(request),
    ...(Array.isArray(credentials) ? { credentials: credentials.map((entry) => redactSecretsInJsonValue(entry as JsonValue)) } : {})
  };
}

// At the end so that no line above it moves (the docs cite this file by line number).
import { pathSegment } from "./path-segment.js";
