import { admitSkillArtifact, admitSkillArtifactSet, capturedSkillName, skillPermission } from "./skill-artifact-admission.js";
import type { SkillArtifactSnapshotError } from "./skill-artifact-snapshot.js";
export { SkillArtifactSnapshotError } from "./skill-artifact-snapshot.js";
import { composePreActionAuthorizers, type OmegaPreActionAuthorizer } from "./pre-action-authorization.js";
import { createSkillCapabilityAuthorizer, type SkillToolCapabilityNeeds } from "./skill-capability-gate.js";
import type { MemoryPolicy, SkillManifest } from "./types.js";

/**
 * Skill artifact (`omega-skill-artifact/v0`): an installable skill's permissions and provenance.
 * Required signatures must pass a built-in HMAC/Ed25519 verifier with a host-trusted key; presence
 * alone never admits a shared skill. Required admission captures the entire set once as frozen JSON
 * data (plain/null-prototype records and dense ordinary arrays, without accessors or hidden fields).
 * Verification, install scans and all leases consume only that snapshot, never mutable originals.
 * Install scans remain injected and cannot replace signatures. Explicit signature opt-out is unchanged.
 * Authorizers lease only verified manifest tools, with exec/network/memory denied unless granted.
 */

export const OMEGA_SKILL_ARTIFACT_PROTOCOL = "omega-skill-artifact/v0" as const;

/** The closed authority contract a skill installs with. Everything not granted here is denied. */
export interface OmegaSkillPermissionManifest {
  /** The ONLY tools this skill may invoke. A call to any other tool is blocked before execution. */
  readonly allowedTools: readonly string[];
  /**
   * Whether the skill may run sandbox/exec commands. Default: false (deny). The artifact authorizer
   * denies a listed tool whose `annotations.permissions` declare exec (an `execute` grant, or a
   * `terminal`, `shell-session` or `process` surface) unless this is true.
   */
  readonly allowExec?: boolean;
  /**
   * Whether the skill may reach the network. Default: false (deny). The artifact authorizer denies a
   * listed tool whose `annotations.permissions` declare network (a `network` grant, surface or scope)
   * unless this is true.
   */
  readonly allowNetwork?: boolean;
  /** Memory scopes the skill is leased, enforced by `memoryPolicyLeasedToSkills` on the agent's memory policy. Default: none. */
  readonly memoryScopes?: readonly string[];
}

/** Publisher provenance over the artifact's content fingerprint. Absent ⇒ unsigned (local-dev only). */
export interface OmegaSkillProvenance {
  /** The publisher signature over {@link fingerprint}. Checked by a built-in verifier when required. */
  readonly signature: string;
  /** The publisher key id/fingerprint the signature was made with. */
  readonly keyFingerprint: string;
  /** The content fingerprint the signature covers (so a tampered skill fails verification). */
  readonly fingerprint: string;
  /**
   * The signature algorithm. Absent means the built-in HMAC (`omega-skill-signing/v0`); `"ed25519"`
   * is a publisher signature that verifies with the public key alone.
   */
  readonly algorithm?: "hmac-sha256" | "ed25519";
}

export interface OmegaSkillArtifact {
  readonly protocol: typeof OMEGA_SKILL_ARTIFACT_PROTOCOL;
  readonly skill: SkillManifest;
  readonly permissions: OmegaSkillPermissionManifest;
  /** Absent ⇒ unsigned; blocked under `requireSignature` (the default for shared installs). */
  readonly provenance?: OmegaSkillProvenance;
}

export interface OmegaSkillVerificationOptions {
  /**
   * Require a (verified) signature. Default TRUE — shared skills must be signed. Set false ONLY for an
   * explicitly trusted local-dev skill (the unsigned path is opt-in, never the default).
   */
  readonly requireSignature?: boolean;
  /**
   * Required signatures need createEd25519SkillVerifier or createHmacSkillVerifier with a host-trusted
   * key. Missing/arbitrary callbacks cannot satisfy requireSignature; provenance alone is not proof.
   * With requireSignature:false, the existing optional host-callback behavior is unchanged.
   */
  readonly verifySignature?: (provenance: OmegaSkillProvenance, artifact: OmegaSkillArtifact) => boolean;
  /** The install scan (INJECTED — e.g. secret/forbidden-pattern detection). Omitted ⇒ no scan. */
  readonly scan?: (artifact: OmegaSkillArtifact) => { readonly ok: boolean; readonly reason?: string };
}

export interface OmegaSkillVerification {
  readonly ok: boolean;
  /** Present iff blocked: the fail-closed reason (shown in the deny + audit). */
  readonly blockedReason?: string;
  /** Required admission refused a non-JSON/behavioral shape before reading or verifying it. */
  readonly snapshotError?: SkillArtifactSnapshotError;
}

/**
 * Least-authority default: a skill leases EXACTLY the tools it declares (`skill.tools[].name`), nothing
 * more — so the common case needs no hand-written tool list. `overrides` narrows further or sets the
 * exec/network/memory defaults (which stay OFF unless set). This is the "manifest writes itself" path
 * that keeps adoption a one-liner while staying least-authority.
 */
export function permissionManifestFromSkill(
  skill: SkillManifest,
  overrides: Partial<OmegaSkillPermissionManifest> = {}
): OmegaSkillPermissionManifest {
  const declared = (skill.tools ?? []).map((tool) => tool.name);
  return { allowedTools: overrides.allowedTools ?? declared, ...stripUndefined(overrides) };
}

function stripUndefined(value: Partial<OmegaSkillPermissionManifest>): Partial<OmegaSkillPermissionManifest> {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) if (v !== undefined) out[key] = v;
  return out as Partial<OmegaSkillPermissionManifest>;
}

/** Construct an artifact from a skill + its authority contract (the install-time bind). */
export function defineSkillArtifact(
  skill: SkillManifest,
  permissions: OmegaSkillPermissionManifest,
  provenance?: OmegaSkillProvenance
): OmegaSkillArtifact {
  return provenance === undefined
    ? { protocol: OMEGA_SKILL_ARTIFACT_PROTOCOL, skill, permissions }
    : { protocol: OMEGA_SKILL_ARTIFACT_PROTOCOL, skill, permissions, provenance };
}

/**
 * Fail-closed verification: a required signature must pass a built-in cryptographic verifier.
 * An explicitly unsigned local-dev install remains opt-in. Any uncertainty denies.
 */
export function verifyOmegaSkillArtifact(
  artifact: OmegaSkillArtifact,
  options: OmegaSkillVerificationOptions = {}
): OmegaSkillVerification {
  return admitSkillArtifact(artifact, options).verification;
}

/** Runtime enforcement: only verified tool/exec/network grants are leased; otherwise every tool is denied.
 * Wire as runtime.preActionAuthorizer while the skill is active. */
export function createSkillArtifactAuthorizer(
  artifact: OmegaSkillArtifact,
  options: OmegaSkillVerificationOptions = {}
): OmegaPreActionAuthorizer {
  const admission = admitSkillArtifact(artifact, options);
  const { verification } = admission;
  if (!verification.ok) {
    return {
      authorize: () => ({
        allowed: false,
        reason: `skill '${admission.artifact ? capturedSkillName(admission.artifact) : "artifact"}' is not installed: ${verification.blockedReason}`
      })
    };
  }
  const verified = admission.artifact!;
  return createSkillCapabilityAuthorizer(skillToolGrants([verified]), `skill '${capturedSkillName(verified)}'`);
}

/**
 * Each tool the artifacts list, with the exec/network grants of the listings. A tool listed by
 * several skills gets a surface when ANY skill that lists it grants that surface.
 */
function skillToolGrants(artifacts: readonly OmegaSkillArtifact[]): Map<string, SkillToolCapabilityNeeds> {
  const grants = new Map<string, SkillToolCapabilityNeeds>();
  for (const artifact of artifacts) {
    for (const tool of skillPermission(artifact, "allowedTools")!) {
      const prior = grants.get(tool);
      grants.set(tool, {
        exec: (prior?.exec ?? false) || skillPermission(artifact, "allowExec") === true, // own grants only (P-POLL N-08)
        network: (prior?.network ?? false) || skillPermission(artifact, "allowNetwork") === true
      });
    }
  }
  return grants;
}

export interface OmegaSkillSetVerification {
  readonly ok: boolean;
  /** Present iff blocked: the first failing skill's name + its fail-closed reason. */
  readonly blockedReason?: string;
  /** The union of every verified skill's manifested tools (present iff `ok`). */
  readonly allowedTools?: readonly string[];
  /** Identifies the artifact index and data path that could not be captured inertly. */
  readonly snapshotError?: SkillArtifactSnapshotError;
}

/**
 * Verify a SET of installed skills as one boundary. A real agent installs several skills; the lease is
 * the UNION of their manifests. Fail-closed across the set: if ANY artifact fails verification the whole
 * set is blocked (a bad skill installed alongside good ones is a security event, not a silent exclusion —
 * a caller who wants exclude-and-continue filters the list itself before calling).
 */
export function verifyOmegaSkillArtifactSet(
  artifacts: readonly OmegaSkillArtifact[],
  options: OmegaSkillVerificationOptions = {}
): OmegaSkillSetVerification {
  return admitSkillArtifactSet(artifacts, options).verification;
}

/**
 * The enforcement seam for a multi-skill agent: a default-deny authorizer leasing the UNION of every
 * verified skill's manifest. If any artifact fails verification, EVERY tool is denied (the whole install
 * set is blocked) — fail-closed by construction, composing `omega-pre-action-authorization/v0`.
 */
export function createSkillSetAuthorizer(
  artifacts: readonly OmegaSkillArtifact[],
  options: OmegaSkillVerificationOptions = {}
): OmegaPreActionAuthorizer {
  return skillSetAuthorizer(admitSkillArtifactSet(artifacts, options));
}

function skillSetAuthorizer(admission: ReturnType<typeof admitSkillArtifactSet>): OmegaPreActionAuthorizer {
  const { verification, artifacts: verified } = admission;
  if (!verification.ok) {
    return { authorize: () => ({ allowed: false, reason: `skill set not installed: ${verification.blockedReason}` }) };
  }
  return createSkillCapabilityAuthorizer(skillToolGrants(verified!), "skill set");
}

export interface ComposeSkillSetPreActionAuthorizerOptions extends OmegaSkillVerificationOptions {
  /**
   * An optional base authorizer (e.g. a role/default-deny lease) to AND-compose with the skill-set
   * authorizer. A tool must be allowed by BOTH the skill manifest union AND this base lease
   * (least-authority intersection). Omitted ⇒ only the skill manifest union governs.
   */
  readonly base?: OmegaPreActionAuthorizer;
}

/**
 * Compose the verified skill manifest union with an optional base/role authorizer (intersection).
 * Any unverified artifact blocks every tool. Empty artifacts with no base retain the allow-all
 * no-op. Nothing installs this helper implicitly; wire it as runtime.preActionAuthorizer.
 */
export function composeSkillSetPreActionAuthorizer(
  artifacts: readonly OmegaSkillArtifact[],
  options: ComposeSkillSetPreActionAuthorizerOptions = {}
): OmegaPreActionAuthorizer {
  const { base, ...verifyOptions } = options;

  const admission = admitSkillArtifactSet(artifacts, verifyOptions);
  // Only a captured, verified empty set may select the existing allow-all no-op.
  if (admission.verification.ok && admission.artifacts!.length === 0 && base === undefined) {
    return composePreActionAuthorizers();
  }

  const skillAuthorizer = skillSetAuthorizer(admission);

  // If there is no base lease, the skill authorizer alone governs.
  if (base === undefined) {
    return skillAuthorizer;
  }

  // AND-compose: skill manifest union first, then the base lease (fail-fast on the skill union).
  return composePreActionAuthorizers(skillAuthorizer, base);
}

// ---------------------------------------------------------------------------
// Concrete install scanner — secret / forbidden-pattern detection
// ---------------------------------------------------------------------------

/**
 * Patterns that flag a skill body as containing secret-like or forbidden content. The scanner is
 * purely structural (regex over string fields); no cryptography is performed here. Any match is a
 * hard BLOCK — the presence of a credential template or a key header in a skill's instructions /
 * tool descriptions / metadata is always suspicious at install time.
 */
const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  // PEM private-key headers (RSA / EC / generic "PRIVATE KEY" blocks)
  { pattern: /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/i, label: "PEM private key header" },
  // AWS access key prefix (AKIA… / ASIA… style)
  { pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA|AROA|AIDA|ANPA|ANVA|APKA)[A-Z0-9]{16,}(?![A-Za-z0-9])/, label: "AWS access key token" },
  // Anthropic API keys (sk-ant-...)
  { pattern: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{12,}/, label: "Anthropic API key token" },
  // OpenAI API keys (sk-...)
  { pattern: /(?<![A-Za-z0-9])sk-(?!ant-)[A-Za-z0-9_-]{12,}/, label: "OpenAI API key token" },
  // GitHub classic & fine-grained PATs
  {
    pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{22,255})/,
    label: "GitHub access token"
  },
  // JWT literals (three base64url segments starting with eyJ)
  {
    pattern: /(?<![A-Za-z0-9])eyJ(?<!(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9-])/,
    label: "JWT token literal"
  },
  // Basic-auth credentialed URLs
  { pattern: /\b[a-z](?<!\b[a-z][a-z0-9+.-]*?\b[a-z])[a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s"']+/i, label: "credentialed URL" },
  // URL query secrets (?api_key=..., &access_token=..., &token=...)
  {
    pattern: /[?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd)=[^&#\s"']+/i,
    label: "URL query secret parameter"
  },
  // Inline password/secret/token assignment patterns (password=..., secret=..., token=...)
  {
    pattern: /(?:password|passwd|secret|api[-_]?key|auth[-_]?token|access[-_]?token)\s*[:=]\s*\S{6,}/i,
    label: "inline credential assignment"
  },
  // Bearer token literals in text
  { pattern: /Bearer\s+[A-Za-z0-9\-._~+/]+=*/i, label: "Bearer token literal" },
  // SSN PII literal (including underscore-prefixed e.g. ssn_123-45-6789)
  { pattern: /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/, label: "SSN PII literal" },
  // Email address PII literal
  { pattern: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/, label: "email address PII" },
  // Hex-encoded secrets: long (32+ char) lowercase hex strings that look like a key material
  { pattern: /\b[0-9a-f]{64}\b/, label: "64-character hex secret (possible key material)" },
  // Base64-encoded blocks longer than 60 chars that start like a raw key (common credential pattern)
  {
    pattern: /(?:[A-Za-z0-9+/]{20,}={0,2}){3,}/,
    label: "long base64 block (possible encoded credential)"
  },
];

const CARD_CANDIDATE_RE = /(?<![\d-])(?<!(?=[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}(?![0-9a-fA-F]))[0-9a-fA-F-]{0,35})(?:\d[ -]?){12,18}\d(?![\d-])/g; // not inside a UUID

function luhnValidCard(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function findSecretPatternLabel(text: string): string | undefined {
  for (const { pattern, label } of SECRET_PATTERNS) {
    if (pattern.test(text)) return label;
  }
  const cardMatches = text.match(CARD_CANDIDATE_RE);
  if (cardMatches !== null) {
    for (const raw of cardMatches) {
      if (luhnValidCard(raw.replace(/[^0-9]/g, ""))) {
        return "credit card PII literal";
      }
    }
  }
  return undefined;
}

/**
 * Whether the text matches one of the secret/PII patterns the skill body scan refuses.
 * The one pattern set, so a caller that screens text for credentials/PII agrees with the skill scan.
 */
export function containsSecretPattern(text: string): boolean {
  return findSecretPatternLabel(text) !== undefined;
}

/**
 * Collect all string-valued keys and leaves from a plain object/array/primitive (shallow depth limit to
 * avoid runaway recursion on a deeply nested metadata tree). Max depth: 6.
 */
function collectStrings(value: unknown, depth = 0): string[] {
  if (depth > 6) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((v) => collectStrings(v, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => [k, ...collectStrings(v, depth + 1)]);
  }
  return [];
}

/**
 * Scan result returned by the concrete scanner.
 */
export interface SkillScanResult {
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * Returns a concrete `scan` function suitable for injection into {@link OmegaSkillVerificationOptions}.
 * The scanner checks every string field in the skill's `name`, `instructions`, `description`,
 * tool `description` / `name` / `inputSchema`, `metadata`, and `permissions` for secret-like or
 * PII patterns. No cryptography — pure regex + Luhn validation.
 */
export function createSecretPatternSkillScan(): (artifact: OmegaSkillArtifact) => SkillScanResult {
  return (artifact: OmegaSkillArtifact): SkillScanResult => {
    const skill = artifact.skill;
    // Gather every string in the fields that a malicious publisher would abuse.
    const candidates: string[] = [
      skill.name,
      ...(skill.instructions !== undefined ? [skill.instructions] : []),
      ...(skill.description !== undefined ? [skill.description] : []),
      ...(skill.tools ?? []).flatMap((t) => [t.name, t.description ?? "", ...collectStrings(t.inputSchema)]),
      ...collectStrings(skill.metadata),
      ...collectStrings(artifact.permissions),
    ];

    for (const text of candidates) {
      const matchedLabel = findSecretPatternLabel(text);
      if (matchedLabel !== undefined) {
        return { ok: false, reason: `skill body contains forbidden pattern: ${matchedLabel}` };
      }
    }
    return { ok: true };
  };
}

// ---------------------------------------------------------------------------
// Memory lease — the manifest's memoryScopes applied to the agent's memory policy
// ---------------------------------------------------------------------------

/**
 * Lease only the verified manifests' memory scope union, without widening the agent's policy.
 * Conversation writes require the session scope. Failed verification disables recall and writes.
 * All other policy fields (including explicit sharedBlockIds) are kept. Wire the returned policy
 * as the agent's memory while these skills are active; nothing applies it implicitly.
 */
export function memoryPolicyLeasedToSkills(
  policy: MemoryPolicy,
  artifacts: readonly OmegaSkillArtifact[],
  options: OmegaSkillVerificationOptions = {}
): MemoryPolicy {
  const { verification, artifacts: verified } = admitSkillArtifactSet(artifacts, options);
  if (!verification.ok) {
    return { ...policy, enabled: false };
  }
  const leased = new Set(verified!.flatMap((artifact) => skillPermission(artifact, "memoryScopes") ?? [])); // own lease only (P-POLL N-08)
  const sessionLeased = leased.has("session");
  return {
    ...policy,
    scopes: policy.scopes.filter((scope) => leased.has(scope)),
    ...(policy.writeUserMessages !== undefined ? { writeUserMessages: policy.writeUserMessages && sessionLeased } : {}),
    ...(policy.writeAssistantMessages !== undefined ? { writeAssistantMessages: policy.writeAssistantMessages && sessionLeased } : {})
  };
}
