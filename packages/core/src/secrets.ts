import { nowIso } from "./id.js";
import { redactSecretValuesInText } from "./secret-redaction.js";
import type { JsonObject, JsonValue } from "./types.js";

export type OmegaSecretProviderKind = "environment" | "static" | "http" | "custom";
export type OmegaSecretResolutionStatus = "resolved" | "missing" | "denied" | "invalid" | "failed";
export type OmegaSecretLeasePolicyStatus = "ready" | "review_required" | "blocked";
export type OmegaSecretLeasePolicyFindingStatus = "passed" | "warning" | "failed" | "not_applicable";
export type OmegaSecretLeasePolicyFindingKind =
  | "resolution_status"
  | "provider_id"
  | "provider_kind"
  | "resolved_age"
  | "expires_at"
  | "renewal_window"
  | "version";

export interface OmegaSecretReference {
  readonly name: string;
  readonly providerId?: string | undefined;
  readonly namespace?: string | undefined;
  readonly version?: string | undefined;
  readonly path?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface OmegaSecretResolutionEvidence {
  readonly providerId: string;
  readonly providerKind: OmegaSecretProviderKind;
  readonly name: string;
  readonly namespace?: string | undefined;
  readonly version?: string | undefined;
  readonly path?: string | undefined;
  readonly status: OmegaSecretResolutionStatus;
  readonly resolvedAt?: string | undefined;
  readonly expiresAt?: string | undefined;
  readonly latencyMs: number;
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}

export interface OmegaSecretResolution {
  readonly value?: string | undefined;
  readonly evidence: OmegaSecretResolutionEvidence;
}

export interface OmegaSecretLeasePolicy {
  readonly id?: string | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly renewWithinMs?: number | undefined;
  readonly requireExpiresAt?: boolean | undefined;
  readonly requireVersion?: boolean | undefined;
  readonly providerIds?: readonly string[] | undefined;
  readonly providerKinds?: readonly OmegaSecretProviderKind[] | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface OmegaSecretLeasePolicyFinding {
  readonly id: string;
  readonly kind: OmegaSecretLeasePolicyFindingKind;
  readonly status: OmegaSecretLeasePolicyFindingStatus;
  readonly providerId: string;
  readonly providerKind: OmegaSecretProviderKind;
  readonly name: string;
  readonly namespace?: string | undefined;
  readonly version?: string | undefined;
  readonly resolvedAt?: string | undefined;
  readonly expiresAt?: string | undefined;
  readonly ageMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly thresholdMs?: number | undefined;
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}

export interface OmegaSecretLeasePolicyEvaluation {
  readonly id: string;
  readonly policyId: string;
  readonly status: OmegaSecretLeasePolicyStatus;
  readonly evaluatedAt: string;
  readonly checkedSecrets: number;
  readonly passed: number;
  readonly warnings: number;
  readonly failed: number;
  readonly findings: readonly OmegaSecretLeasePolicyFinding[];
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}

export interface OmegaSecretProviderResolution {
  readonly value?: string | undefined;
  readonly status?: OmegaSecretResolutionStatus | undefined;
  readonly version?: string | undefined;
  readonly expiresAt?: string | undefined;
  readonly summary?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export type OmegaSecretProviderResult = string | OmegaSecretProviderResolution | undefined;

export interface OmegaSecretProvider {
  readonly id: string;
  readonly kind: OmegaSecretProviderKind;
  resolve(reference: OmegaSecretReference): Promise<OmegaSecretProviderResult> | OmegaSecretProviderResult;
}

export interface OmegaEnvironmentSecretProviderOptions {
  readonly id?: string | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  readonly prefix?: string | undefined;
}

export interface OmegaStaticSecretProviderOptions {
  readonly id?: string | undefined;
  readonly values: Record<string, string | undefined>;
}

export interface OmegaCallbackSecretProviderOptions {
  readonly id: string;
  readonly kind?: OmegaSecretProviderKind | undefined;
  readonly resolve: OmegaSecretProvider["resolve"];
}

export interface OmegaHttpSecretProviderOptions {
  readonly id: string;
  readonly endpoint: string;
  readonly headers?: Record<string, string> | undefined;
  readonly fetch?: typeof fetch | undefined;
  /** How long to wait for the vault's reply before the resolution is reported `failed`. Default 10000 ms; 0 waits without a limit. */
  readonly timeoutMs?: number | undefined;
}

export interface OmegaSecretResolutionOptions {
  readonly resolvedAt?: string | undefined;
}

export interface OmegaSecretLeasePolicyEvaluationOptions {
  readonly evaluatedAt?: string | undefined;
}

export function createEnvironmentOmegaSecretProvider(options: OmegaEnvironmentSecretProviderOptions = {}): OmegaSecretProvider {
  const providerId = options.id ?? "environment";
  const source = options.env ?? process.env;
  const prefix = options.prefix ?? "";
  return {
    id: providerId,
    kind: "environment",
    resolve(reference) {
      const envName = `${prefix}${reference.name}`;
      const value = Object.hasOwn(source, envName) ? source[envName] : undefined;
      return {
        value,
        status: typeof value === "string" && value.length > 0 ? "resolved" : "missing",
        metadata: { envName },
        summary: typeof value === "string" && value.length > 0
          ? `Secret ${reference.name} resolved from environment provider ${providerId}.`
          : `Secret ${reference.name} was not present in environment provider ${providerId}.`
      };
    }
  };
}

export function createStaticOmegaSecretProvider(options: OmegaStaticSecretProviderOptions): OmegaSecretProvider {
  const providerId = options.id ?? "static";
  return {
    id: providerId,
    kind: "static",
    resolve(reference) {
      const value = Object.hasOwn(options.values, reference.name) ? options.values[reference.name] : undefined;
      return {
        value,
        status: typeof value === "string" && value.length > 0 ? "resolved" : "missing",
        summary: typeof value === "string" && value.length > 0
          ? `Secret ${reference.name} resolved from static provider ${providerId}.`
          : `Secret ${reference.name} was not present in static provider ${providerId}.`
      };
    }
  };
}

export function createCallbackOmegaSecretProvider(options: OmegaCallbackSecretProviderOptions): OmegaSecretProvider {
  return {
    id: options.id,
    kind: options.kind ?? "custom",
    resolve: options.resolve
  };
}

/** An endpoint a secret request may go to: https, or plain http only to this machine (a loopback address). */
function secretProviderEndpointAllowed(endpoint: string): boolean {
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  // The URL parser writes an IPv4 host as four decimal parts and an IPv6 one in brackets.
  const host = url.hostname.toLowerCase();
  const ipv4 = host.split(".").length === 4 && [...host].every((char) => char === "." || (char >= "0" && char <= "9"));
  return host === "localhost" || host === "[::1]" || (ipv4 && host.startsWith("127."));
}

export function createHttpOmegaSecretProvider(options: OmegaHttpSecretProviderOptions): OmegaSecretProvider {
  return {
    id: options.id,
    kind: "http",
    async resolve(reference) {
      const fetchImpl = options.fetch ?? globalThis.fetch;
      if (typeof fetchImpl !== "function") {
        return {
          status: "failed",
          summary: `Secret provider ${options.id} cannot resolve ${reference.name} because fetch is unavailable.`
        };
      }
      if (!secretProviderEndpointAllowed(options.endpoint)) {
        return {
          status: "failed",
          summary: `Secret provider ${options.id} cannot resolve ${reference.name}: its endpoint must be https, or http on a loopback address.`
        };
      }
      const timeoutMs = options.timeoutMs ?? 10_000;
      const response = await fetchImpl(options.endpoint, {
        ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
        // The provider's headers go to this endpoint only, and only its own answer is a secret: a redirect is a failure.
        redirect: "manual",
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...options.headers
        },
        body: JSON.stringify(cleanObject({
          name: reference.name,
          namespace: reference.namespace,
          version: reference.version,
          path: reference.path,
          metadata: reference.metadata
        }))
      });
      if (!response.ok) {
        return {
          status: response.status === 401 || response.status === 403
            ? "denied"
            : response.status === 404
              ? "missing"
              : "failed",
          summary: `Secret provider ${options.id} returned HTTP ${response.status} for ${reference.name}.`
        };
      }
      const body = await parseSecretProviderResponse(response);
      if (typeof body.value === "string" && body.value.length > 0) {
        return {
          value: body.value,
          status: "resolved",
          version: typeof body.version === "string" ? body.version : undefined,
          expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : undefined,
          metadata: isJsonObject(body.metadata) ? body.metadata : undefined,
          summary: typeof body.summary === "string" ? body.summary : `Secret ${reference.name} resolved from HTTP provider ${options.id}.`
        };
      }
      return {
        status: omegaSecretResolutionStatusFromValue(body.status) ?? "missing",
        version: typeof body.version === "string" ? body.version : undefined,
        expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : undefined,
        metadata: isJsonObject(body.metadata) ? body.metadata : undefined,
        summary: typeof body.summary === "string" ? body.summary : `Secret ${reference.name} was not resolved by HTTP provider ${options.id}.`
      };
    }
  };
}

export async function resolveOmegaSecretReference(
  provider: OmegaSecretProvider,
  reference: OmegaSecretReference,
  options: OmegaSecretResolutionOptions = {}
): Promise<OmegaSecretResolution> {
  const resolvedAt = options.resolvedAt ?? nowIso();
  const started = Date.now();
  if (reference.providerId !== undefined && reference.providerId !== provider.id) {
    return {
      evidence: secretEvidence(provider, reference, {
        status: "invalid",
        latencyMs: Date.now() - started,
        summary: `Secret ${reference.name} requires provider ${reference.providerId}, but provider ${provider.id} was configured.`
      })
    };
  }
  try {
    const raw = await provider.resolve(reference);
    const normalized = normalizeProviderResolution(raw);
    const latencyMs = Date.now() - started;
    // Only a non-empty string is a secret value: an empty or non-string `value` (a provider's mistake) is a
    // miss, never a "resolved" secret that would be handed on as an empty credential.
    const hasValue = typeof normalized.value === "string" && normalized.value.length > 0;
    const status = hasValue ? "resolved" : normalized.status === "resolved" || normalized.status === undefined ? "missing" : normalized.status;
    return {
      ...(hasValue ? { value: normalized.value as string } : {}),
      evidence: secretEvidence(provider, reference, {
        status,
        resolvedAt: status === "resolved" ? resolvedAt : undefined,
        latencyMs,
        version: normalized.version,
        expiresAt: normalized.expiresAt,
        summary: normalized.summary ?? defaultSecretSummary(provider, reference, status),
        metadata: normalized.metadata
      })
    };
  } catch (error) {
    return {
      evidence: secretEvidence(provider, reference, {
        status: "failed",
        latencyMs: Date.now() - started,
        summary: `Secret provider ${provider.id} failed while resolving ${reference.name}: ${redactSecretValuesInText(errorMessage(error))}.`
      })
    };
  }
}

export function evaluateOmegaSecretLeasePolicy(
  evidence: readonly OmegaSecretResolutionEvidence[],
  policy: OmegaSecretLeasePolicy = {},
  options: OmegaSecretLeasePolicyEvaluationOptions = {}
): OmegaSecretLeasePolicyEvaluation {
  const evaluatedAt = options.evaluatedAt ?? nowIso();
  const policyId = policy.id ?? "secret-lease-policy";
  const findings: OmegaSecretLeasePolicyFinding[] = [];
  for (const item of evidence) {
    findings.push(...omegaSecretLeasePolicyFindings(item, policy, evaluatedAt));
  }
  const failed = findings.filter((finding) => finding.status === "failed").length;
  const warnings = findings.filter((finding) => finding.status === "warning").length;
  const passed = findings.filter((finding) => finding.status === "passed").length;
  const status: OmegaSecretLeasePolicyStatus = failed > 0
    ? "blocked"
    : warnings > 0
      ? "review_required"
      : "ready";
  return cleanObject({
    id: `secret_lease_eval_${slugForId(policyId)}_${slugForId(evaluatedAt)}`,
    policyId,
    status,
    evaluatedAt,
    checkedSecrets: evidence.length,
    passed,
    warnings,
    failed,
    findings,
    summary: omegaSecretLeasePolicySummary(status, evidence.length, failed, warnings),
    metadata: policy.metadata
  }) as unknown as OmegaSecretLeasePolicyEvaluation;
}

export function summarizeOmegaSecretLeasePolicyEvaluation(evaluation: OmegaSecretLeasePolicyEvaluation): JsonObject {
  return cleanObject({
    id: evaluation.id,
    policyId: evaluation.policyId,
    status: evaluation.status,
    evaluatedAt: evaluation.evaluatedAt,
    checkedSecrets: evaluation.checkedSecrets,
    passed: evaluation.passed,
    warnings: evaluation.warnings,
    failed: evaluation.failed,
    findings: evaluation.findings,
    summary: evaluation.summary
  });
}

export function formatOmegaSecretLeasePolicyEvaluation(evaluation: OmegaSecretLeasePolicyEvaluation): string {
  return [
    `Omega secret lease policy: ${evaluation.status}`,
    `Policy: ${evaluation.policyId}`,
    `Checked secrets: ${evaluation.checkedSecrets}`,
    `Passed: ${evaluation.passed}`,
    `Warnings: ${evaluation.warnings}`,
    `Failed: ${evaluation.failed}`,
    evaluation.summary
  ].join("\n");
}

function omegaSecretLeasePolicyFindings(
  evidence: OmegaSecretResolutionEvidence,
  policy: OmegaSecretLeasePolicy,
  evaluatedAt: string
): OmegaSecretLeasePolicyFinding[] {
  const findings: OmegaSecretLeasePolicyFinding[] = [];
  findings.push(secretLeasePolicyFinding(evidence, "resolution_status", evidence.status === "resolved" ? "passed" : "failed", {
    summary: evidence.status === "resolved"
      ? `Secret ${evidence.name} resolved before lease evaluation.`
      : `Secret ${evidence.name} cannot satisfy lease policy because resolution status is ${evidence.status}.`
  }));

  if (policy.providerIds !== undefined && policy.providerIds.length > 0) {
    const matched = policy.providerIds.includes(evidence.providerId);
    findings.push(secretLeasePolicyFinding(evidence, "provider_id", matched ? "passed" : "failed", {
      summary: matched
        ? `Secret ${evidence.name} resolved from an allowed provider.`
        : `Secret ${evidence.name} resolved from provider ${evidence.providerId}, which is not allowed by this lease policy.`
    }));
  }

  if (policy.providerKinds !== undefined && policy.providerKinds.length > 0) {
    const matched = policy.providerKinds.includes(evidence.providerKind);
    findings.push(secretLeasePolicyFinding(evidence, "provider_kind", matched ? "passed" : "failed", {
      summary: matched
        ? `Secret ${evidence.name} resolved from an allowed provider kind.`
        : `Secret ${evidence.name} resolved from provider kind ${evidence.providerKind}, which is not allowed by this lease policy.`
    }));
  }

  if (policy.maxAgeMs !== undefined) {
    findings.push(secretLeaseAgeFinding(evidence, Math.max(1, Math.floor(policy.maxAgeMs)), evaluatedAt));
  }

  if (policy.requireVersion === true) {
    findings.push(secretLeasePolicyFinding(evidence, "version", evidence.version !== undefined && evidence.version.trim() !== "" ? "passed" : "failed", {
      summary: evidence.version !== undefined && evidence.version.trim() !== ""
        ? `Secret ${evidence.name} carries provider version ${evidence.version}.`
        : `Secret ${evidence.name} must include provider version evidence before the worker can trust rotation state.`
    }));
  }

  if (policy.requireExpiresAt === true || policy.renewWithinMs !== undefined) {
    findings.push(...secretLeaseExpiryFindings(evidence, policy, evaluatedAt));
  }

  return findings;
}

function secretLeaseAgeFinding(
  evidence: OmegaSecretResolutionEvidence,
  maxAgeMs: number,
  evaluatedAt: string
): OmegaSecretLeasePolicyFinding {
  const evaluatedTime = Date.parse(evaluatedAt);
  const resolvedTime = evidence.resolvedAt !== undefined ? Date.parse(evidence.resolvedAt) : Number.NaN;
  if (!Number.isFinite(resolvedTime) || !Number.isFinite(evaluatedTime)) {
    return secretLeasePolicyFinding(evidence, "resolved_age", "failed", {
      thresholdMs: maxAgeMs,
      summary: `Secret ${evidence.name} must include valid resolvedAt evidence before max-age lease checks can pass.`
    });
  }
  const ageMs = Math.max(0, evaluatedTime - resolvedTime);
  return secretLeasePolicyFinding(evidence, "resolved_age", ageMs <= maxAgeMs ? "passed" : "failed", {
    ageMs,
    thresholdMs: maxAgeMs,
    summary: ageMs <= maxAgeMs
      ? `Secret ${evidence.name} resolution age is within the configured rotation window.`
      : `Secret ${evidence.name} resolution age exceeds the configured rotation window.`
  });
}

function secretLeaseExpiryFindings(
  evidence: OmegaSecretResolutionEvidence,
  policy: OmegaSecretLeasePolicy,
  evaluatedAt: string
): OmegaSecretLeasePolicyFinding[] {
  const findings: OmegaSecretLeasePolicyFinding[] = [];
  const evaluatedTime = Date.parse(evaluatedAt);
  const expiresTime = evidence.expiresAt !== undefined ? Date.parse(evidence.expiresAt) : Number.NaN;
  if (evidence.expiresAt === undefined) {
    findings.push(secretLeasePolicyFinding(evidence, "expires_at", policy.requireExpiresAt === true ? "failed" : "not_applicable", {
      summary: policy.requireExpiresAt === true
        ? `Secret ${evidence.name} must include expiresAt evidence before lease checks can pass.`
        : `Secret ${evidence.name} has no expiresAt evidence for renewal-window checks.`
    }));
    return findings;
  }
  if (!Number.isFinite(expiresTime) || !Number.isFinite(evaluatedTime)) {
    findings.push(secretLeasePolicyFinding(evidence, "expires_at", "failed", {
      summary: `Secret ${evidence.name} must include a valid expiresAt timestamp before lease checks can pass.`
    }));
    return findings;
  }
  const ttlMs = expiresTime - evaluatedTime;
  findings.push(secretLeasePolicyFinding(evidence, "expires_at", ttlMs > 0 ? "passed" : "failed", {
    ttlMs,
    summary: ttlMs > 0
      ? `Secret ${evidence.name} lease has not expired.`
      : `Secret ${evidence.name} lease expired before this worker cycle.`
  }));
  if (policy.renewWithinMs !== undefined && ttlMs > 0) {
    const renewWithinMs = Math.max(1, Math.floor(policy.renewWithinMs));
    findings.push(secretLeasePolicyFinding(evidence, "renewal_window", ttlMs <= renewWithinMs ? "warning" : "passed", {
      ttlMs,
      thresholdMs: renewWithinMs,
      summary: ttlMs <= renewWithinMs
        ? `Secret ${evidence.name} lease should be renewed before the next worker cycle.`
        : `Secret ${evidence.name} lease is outside the renewal-warning window.`
    }));
  }
  return findings;
}

function secretLeasePolicyFinding(
  evidence: OmegaSecretResolutionEvidence,
  kind: OmegaSecretLeasePolicyFindingKind,
  status: OmegaSecretLeasePolicyFindingStatus,
  input: {
    readonly summary: string;
    readonly ageMs?: number | undefined;
    readonly ttlMs?: number | undefined;
    readonly thresholdMs?: number | undefined;
    readonly metadata?: JsonObject | undefined;
  }
): OmegaSecretLeasePolicyFinding {
  return cleanObject({
    id: `secret_lease_${slugForId(evidence.providerId)}_${slugForId(evidence.name)}_${kind}`,
    kind,
    status,
    providerId: evidence.providerId,
    providerKind: evidence.providerKind,
    name: evidence.name,
    namespace: evidence.namespace,
    version: evidence.version,
    resolvedAt: evidence.resolvedAt,
    expiresAt: evidence.expiresAt,
    ageMs: input.ageMs,
    ttlMs: input.ttlMs,
    thresholdMs: input.thresholdMs,
    summary: input.summary,
    metadata: input.metadata
  }) as unknown as OmegaSecretLeasePolicyFinding;
}

function omegaSecretLeasePolicySummary(
  status: OmegaSecretLeasePolicyStatus,
  checkedSecrets: number,
  failed: number,
  warnings: number
): string {
  if (checkedSecrets === 0) {
    return "No provider-backed secret evidence was present for lease policy evaluation.";
  }
  if (status === "blocked") {
    return `Secret lease policy blocked this worker cycle with ${failed} failed check(s).`;
  }
  if (status === "review_required") {
    return `Secret lease policy passed hard gates with ${warnings} renewal warning(s).`;
  }
  return "Secret lease policy passed for all checked provider-backed secrets.";
}

function normalizeProviderResolution(raw: OmegaSecretProviderResult): OmegaSecretProviderResolution {
  if (typeof raw === "string") {
    return raw.length > 0 ? { value: raw, status: "resolved" } : { status: "missing" };
  }
  if (raw === undefined) {
    return { status: "missing" };
  }
  return raw;
}

function secretEvidence(
  provider: OmegaSecretProvider,
  reference: OmegaSecretReference,
  input: {
    readonly status: OmegaSecretResolutionStatus;
    readonly latencyMs: number;
    readonly summary: string;
    readonly resolvedAt?: string | undefined;
    readonly version?: string | undefined;
    readonly expiresAt?: string | undefined;
    readonly metadata?: JsonObject | undefined;
  }
): OmegaSecretResolutionEvidence {
  return cleanObject({
    providerId: provider.id,
    providerKind: provider.kind,
    name: reference.name,
    namespace: reference.namespace,
    version: input.version ?? reference.version,
    path: reference.path,
    status: input.status,
    resolvedAt: input.resolvedAt,
    expiresAt: input.expiresAt,
    latencyMs: input.latencyMs,
    summary: input.summary,
    metadata: input.metadata
  }) as unknown as OmegaSecretResolutionEvidence;
}

function defaultSecretSummary(provider: OmegaSecretProvider, reference: OmegaSecretReference, status: OmegaSecretResolutionStatus): string {
  if (status === "resolved") {
    return `Secret ${reference.name} resolved from provider ${provider.id}.`;
  }
  return `Secret ${reference.name} was not resolved by provider ${provider.id}.`;
}

async function parseSecretProviderResponse(response: Response): Promise<JsonObject> {
  const text = await response.text();
  if (!text.trim()) {
    return {};
  }
  const parsed = JSON.parse(text) as unknown;
  return isJsonObject(parsed) ? parsed : {};
}

function omegaSecretResolutionStatusFromValue(value: unknown): OmegaSecretResolutionStatus | undefined {
  return value === "resolved" ||
    value === "missing" ||
    value === "denied" ||
    value === "invalid" ||
    value === "failed"
    ? value
    : undefined;
}

function slugForId(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return slug ? slug.slice(0, 80) : "value";
}

function cleanObject<T extends Record<string, unknown>>(value: T): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      output[key] = toJsonValue(item);
    }
  }
  return output;
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (typeof value === "object") {
    return cleanObject(value as Record<string, unknown>);
  }
  return String(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
