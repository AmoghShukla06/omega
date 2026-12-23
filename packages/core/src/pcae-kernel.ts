/**
 * @module pcae-kernel
 *
 * PCAE v1 — Proof-Carrying Agent Execution Kernel for Omega.
 *
 * Enforces an algebraic effect type system over every tool invocation:
 *   `pure | idempotent | reversible | irreversible`
 *
 * Before any `irreversible` (or invariant-gated) action can execute:
 * 1. {@link PcaeInvariantEngine} runs deterministic `< 1 ms` pure invariant verifiers:
 *    - Financial double-entry conservation (`sum(debits) === sum(credits)` in integer minor units)
 *    - PII non-interference across outbound write scopes
 *    - Numeric threshold bounds & spend budget caps
 *    - UTC date/timestamp window bounds
 *    - Read/write scope containment
 *    - Custom pure predicates
 * 2. On 100% invariant pass, {@link issuePcaeProofCertificate} emits a canonical
 *    `omega.pcae.v1` HMAC-SHA256 (or Ed25519) signed {@link PcaeProofCertificate}
 *    wire-compatible with Future AGI Gateway's PCAE verifier.
 * 3. {@link PcaeEnforcer} verifies signature, canonical field bindings, required invariants,
 *    strict expiry window, and monotonic anti-replay nonce — failing closed (`0` leaks)
 *    on any missing, forged, tampered, expired, or replayed certificate.
 */

import {
  createHash,
  createHmac,
  randomUUID,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyLike
} from "node:crypto";
import { canonicalJson } from "./canonical-json.js";
import { resourcesOverlap } from "./specexec-vm.js";

// ---------------------------------------------------------------------------
// 1. Algebraic Effect Types & Wire-Compatible Protocol Constants
// ---------------------------------------------------------------------------

export const PCAE_PROTOCOL_VERSION = "omega.pcae.v1" as const;

export type PcaeEffectClass = "pure" | "idempotent" | "reversible" | "irreversible";

export type PcaeSignatureAlgorithm = "hmac-sha256" | "ed25519";

/** Algebraic effect signature declared for a tool in the PCAE kernel. */
export interface PcaeEffectSignature {
  readonly toolName: string;
  readonly effectClass: PcaeEffectClass;
  readonly readScopes: readonly string[];
  readonly writeScopes: readonly string[];
  /** Hard per-action spend ceiling in micro-USD (`1 USD = 1_000_000 microUsd`). */
  readonly maxSpendMicroUsd: number;
  /** Invariant IDs that MUST be verified and attested in `certificate.invariantsPassed`. */
  readonly requiredInvariants: readonly string[];
}

/**
 * Canonical `omega.pcae.v1` Proof Certificate wire format.
 * Byte-for-byte compatible with Future AGI Gateway's PCAE verifier.
 */
export interface PcaeProofCertificate {
  readonly version: typeof PCAE_PROTOCOL_VERSION;
  readonly certificateId: string;
  readonly tenantId: string;
  readonly toolName: string;
  readonly effectClass: PcaeEffectClass;
  /** Lowercase 64-char SHA-256 hex digest of canonical tool invocation `(toolName, args)`. */
  readonly actionDigest: string;
  /** Lowercase 64-char SHA-256 hex digest of pre-execution workspace/account state root. */
  readonly stateRootHash: string;
  /** Lexicographically sorted unique list of verified invariant IDs. */
  readonly invariantsPassed: readonly string[];
  /** Strictly monotonic positive integer nonce (`>= 1`) per `(tenantId, keyId)`. */
  readonly nonce: number;
  /** Unix epoch milliseconds when certificate was issued. */
  readonly issuedAtMs: number;
  /** Unix epoch milliseconds when certificate expires (`expiresAtMs > issuedAtMs`). */
  readonly expiresAtMs: number;
  /** Key identifier selecting the verification secret / public key. */
  readonly keyId: string;
  readonly algorithm: PcaeSignatureAlgorithm;
  /** Lowercase hex signature over `buildPcaeCanonicalSigningString(cert)`. */
  readonly signature: string;
}

export type PcaeUnsignedCertificate = Omit<PcaeProofCertificate, "signature">;

// ---------------------------------------------------------------------------
// 2. Canonical Digests & Cross-Language Signing Payload
// ---------------------------------------------------------------------------

const HEX64_RE = /^[0-9a-f]{64}$/;

function assertNoControlNewlines(label: string, value: string): void {
  if (value.includes("\n") || value.includes("\r") || value.includes("\0")) {
    throw new Error(`PCAE canonical field '${label}' must not contain CR, LF, or NUL characters.`);
  }
}

/** Deterministic SHA-256 digest of a tool invocation `(toolName, args)`. */
export function computePcaeActionDigest(
  toolName: string,
  args: Readonly<Record<string, unknown>>
): string {
  return createHash("sha256")
    .update(`${toolName}\n${canonicalJson(args)}`, "utf8")
    .digest("hex");
}

/** Deterministic SHA-256 digest of a pre-execution state snapshot. */
export function computePcaeStateRootHash(state: unknown): string {
  return createHash("sha256")
    .update(typeof state === "string" ? state : canonicalJson(state), "utf8")
    .digest("hex");
}

/** Normalize invariant IDs into a sorted, deduplicated array. */
export function normalizeInvariantIds(ids: readonly string[]): readonly string[] {
  const unique = new Set<string>();
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    assertNoControlNewlines("invariantsPassed", trimmed);
    if (trimmed.includes(",")) {
      throw new Error(`PCAE invariant id '${trimmed}' must not contain commas.`);
    }
    unique.add(trimmed);
  }
  return Object.freeze([...unique].sort());
}

/**
 * Build the exact LF-delimited canonical signing string shared between
 * `@omega/core` (TypeScript) and the Future AGI Gateway PCAE verifier (Go).
 */
export function buildPcaeCanonicalSigningString(cert: PcaeUnsignedCertificate): string {
  assertNoControlNewlines("version", cert.version);
  assertNoControlNewlines("certificateId", cert.certificateId);
  assertNoControlNewlines("tenantId", cert.tenantId);
  assertNoControlNewlines("toolName", cert.toolName);
  assertNoControlNewlines("effectClass", cert.effectClass);
  assertNoControlNewlines("actionDigest", cert.actionDigest);
  assertNoControlNewlines("stateRootHash", cert.stateRootHash);
  assertNoControlNewlines("keyId", cert.keyId);

  const sortedInvariants = normalizeInvariantIds(cert.invariantsPassed);

  return [
    cert.version,
    `certificateId=${cert.certificateId}`,
    `tenantId=${cert.tenantId}`,
    `toolName=${cert.toolName}`,
    `effectClass=${cert.effectClass}`,
    `actionDigest=${cert.actionDigest}`,
    `stateRootHash=${cert.stateRootHash}`,
    `invariantsPassed=${sortedInvariants.join(",")}`,
    `nonce=${String(cert.nonce)}`,
    `issuedAtMs=${String(cert.issuedAtMs)}`,
    `expiresAtMs=${String(cert.expiresAtMs)}`,
    `keyId=${cert.keyId}`
  ].join("\n");
}

export interface PcaeSigningMaterial {
  readonly algorithm: PcaeSignatureAlgorithm;
  readonly keyId: string;
  /** Shared HMAC secret (UTF-8 string or Buffer) when `algorithm === "hmac-sha256"`. */
  readonly hmacSecret?: string | Buffer;
  /** Private key (KeyLike / PEM) when `algorithm === "ed25519"`. */
  readonly ed25519PrivateKey?: KeyLike | string | Buffer;
}

export interface PcaeVerificationKey {
  readonly algorithm: PcaeSignatureAlgorithm;
  readonly keyId: string;
  readonly hmacSecret?: string | Buffer;
  readonly ed25519PublicKey?: KeyLike | string | Buffer;
}

/** Sign an unsigned PCAE certificate payload and return an immutable `PcaeProofCertificate`. */
export function signPcaeCertificate(
  unsigned: PcaeUnsignedCertificate,
  signing: PcaeSigningMaterial
): PcaeProofCertificate {
  if (unsigned.version !== PCAE_PROTOCOL_VERSION) {
    throw new Error(`Unsupported PCAE version: ${String(unsigned.version)}`);
  }
  if (!Number.isSafeInteger(unsigned.nonce) || unsigned.nonce < 1) {
    throw new Error(`PCAE nonce must be a positive safe integer, got ${String(unsigned.nonce)}.`);
  }
  if (!Number.isSafeInteger(unsigned.issuedAtMs) || !Number.isSafeInteger(unsigned.expiresAtMs)) {
    throw new Error("PCAE timestamps must be safe integer epoch milliseconds.");
  }
  if (unsigned.expiresAtMs <= unsigned.issuedAtMs) {
    throw new Error("PCAE expiresAtMs must be strictly greater than issuedAtMs.");
  }
  if (!HEX64_RE.test(unsigned.actionDigest) || !HEX64_RE.test(unsigned.stateRootHash)) {
    throw new Error("PCAE actionDigest and stateRootHash must be 64-character lowercase hex SHA-256 digests.");
  }

  const normalized: PcaeUnsignedCertificate = {
    ...unsigned,
    invariantsPassed: normalizeInvariantIds(unsigned.invariantsPassed),
    keyId: signing.keyId,
    algorithm: signing.algorithm
  };

  const payload = Buffer.from(buildPcaeCanonicalSigningString(normalized), "utf8");
  let signatureHex: string;

  if (signing.algorithm === "hmac-sha256") {
    if (signing.hmacSecret === undefined || signing.hmacSecret.length === 0) {
      throw new Error("PCAE hmac-sha256 signing requires a non-empty hmacSecret.");
    }
    signatureHex = createHmac("sha256", signing.hmacSecret).update(payload).digest("hex");
  } else {
    if (signing.ed25519PrivateKey === undefined) {
      throw new Error("PCAE ed25519 signing requires ed25519PrivateKey.");
    }
    signatureHex = cryptoSign(null, payload, signing.ed25519PrivateKey).toString("hex");
  }

  return Object.freeze({
    ...normalized,
    signature: signatureHex
  });
}

/** Constant-time cryptographic verification of a `PcaeProofCertificate` signature. */
export function verifyPcaeCertificateSignature(
  cert: PcaeProofCertificate,
  key: PcaeVerificationKey
): boolean {
  if (cert.algorithm !== key.algorithm || cert.keyId !== key.keyId) {
    return false;
  }
  if (!/^[0-9a-f]+$/.test(cert.signature) || cert.signature.length % 2 !== 0) {
    return false;
  }

  let payload: Buffer;
  try {
    payload = Buffer.from(buildPcaeCanonicalSigningString(cert), "utf8");
  } catch {
    return false;
  }

  if (key.algorithm === "hmac-sha256") {
    if (key.hmacSecret === undefined || key.hmacSecret.length === 0) return false;
    const expected = createHmac("sha256", key.hmacSecret).update(payload).digest();
    const actual = Buffer.from(cert.signature, "hex");
    if (expected.length !== actual.length) return false;
    return timingSafeEqual(expected, actual);
  }

  if (key.ed25519PublicKey === undefined) return false;
  try {
    const sigBuf = Buffer.from(cert.signature, "hex");
    return cryptoVerify(null, payload, key.ed25519PublicKey, sigBuf);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 3. Deterministic <1 ms Invariant Verification Engine
// ---------------------------------------------------------------------------

export interface PcaeLedgerEntry {
  readonly account: string;
  /** Exact integer minor units (e.g. cents or micro-USD). Must be a non-negative safe integer. */
  readonly amountMinorUnits: number;
}

export interface PcaeFinancialConservationSpec {
  readonly id: string;
  readonly kind: "financial_conservation";
  readonly debitsField?: string;
  readonly creditsField?: string;
  readonly requireNonEmpty?: boolean;
}

export interface PcaePiiNonInterferenceSpec {
  readonly id: string;
  readonly kind: "pii_non_interference";
  /** Target scopes allowed to carry PII; any other write scope forbids PII. */
  readonly piiPermittedScopes?: readonly string[];
  /** Optional custom sensitive tokens that must never appear in outbound payload. */
  readonly forbiddenTokens?: readonly string[];
}

export interface PcaeNumericBoundsSpec {
  readonly id: string;
  readonly kind: "numeric_bounds";
  /** Dot-path into `args` (e.g. `"amountMicroUsd"` or `"transfer.fee"`). */
  readonly fieldPath: string;
  readonly min?: number;
  readonly max?: number;
  readonly inclusive?: boolean;
}

export interface PcaeDateBoundsSpec {
  readonly id: string;
  readonly kind: "date_bounds";
  /** Dot-path into `args` containing an ISO-8601 string or epoch-ms number. */
  readonly fieldPath: string;
  readonly notBeforeMs?: number;
  readonly notAfterMs?: number;
}

export interface PcaeSpendBudgetSpec {
  readonly id: string;
  readonly kind: "spend_budget";
  readonly spendFieldPath?: string;
}

export interface PcaeScopeContainmentSpec {
  readonly id: string;
  readonly kind: "scope_containment";
}

export interface PcaeCustomPredicateSpec {
  readonly id: string;
  readonly kind: "custom";
  readonly predicate: (ctx: PcaeInvariantContext) => { readonly passed: boolean; readonly reason?: string };
}

export type PcaeInvariantSpec =
  | PcaeFinancialConservationSpec
  | PcaePiiNonInterferenceSpec
  | PcaeNumericBoundsSpec
  | PcaeDateBoundsSpec
  | PcaeSpendBudgetSpec
  | PcaeScopeContainmentSpec
  | PcaeCustomPredicateSpec;

export interface PcaeInvariantContext {
  readonly tenantId: string;
  readonly toolName: string;
  readonly effect: PcaeEffectSignature;
  readonly args: Readonly<Record<string, unknown>>;
  readonly accessedReadScopes?: readonly string[];
  readonly accessedWriteScopes?: readonly string[];
  readonly spendMicroUsd?: number;
  readonly nowMs: number;
}

export interface PcaeInvariantCheckResult {
  readonly id: string;
  readonly passed: boolean;
  readonly reason?: string;
}

export interface PcaeInvariantVerificationReport {
  readonly allPassed: boolean;
  readonly passedIds: readonly string[];
  readonly failedResults: readonly PcaeInvariantCheckResult[];
  readonly results: readonly PcaeInvariantCheckResult[];
  readonly latencyMs: number;
}

// Fast deterministic PII detectors (non-backtracking linear-time patterns).
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;
const EMAIL_RE = /@(?<=\b[A-Za-z0-9._%+-]+@)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const PHONE_RE = /(?:\+1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/;
const CARD_CANDIDATE_RE = /\b(?<!(?=[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}(?![0-9a-fA-F]))[0-9a-fA-F-]{0,35})(?:\d[ -]*?){13,19}\b/g; // not inside a UUID

function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (doubleNext) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

function detectPiiInString(text: string, forbiddenTokens?: readonly string[]): string | undefined {
  if (SSN_RE.test(text)) return "ssn_detected";
  if (EMAIL_RE.test(text)) return "email_detected";
  if (PHONE_RE.test(text)) return "phone_detected";
  CARD_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CARD_CANDIDATE_RE.exec(text)) !== null) {
    const digits = match[0].replace(/[^0-9]/g, "");
    if (passesLuhn(digits)) return "payment_card_detected";
  }
  if (forbiddenTokens !== undefined) {
    for (const token of forbiddenTokens) {
      if (token.length > 0 && text.includes(token)) {
        return "forbidden_pii_token_detected";
      }
    }
  }
  return undefined;
}

function scanObjectForPii(
  value: unknown,
  forbiddenTokens?: readonly string[],
  depth = 0
): string | undefined {
  if (depth > 16 || value === null || value === undefined) return undefined;
  if (typeof value === "string") return detectPiiInString(value, forbiddenTokens);
  if (typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = scanObjectForPii(item, forbiddenTokens, depth + 1);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    const hit = scanObjectForPii(rec[key], forbiddenTokens, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function readFieldPath(obj: Readonly<Record<string, unknown>>, path: string): unknown {
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function sumLedgerSide(raw: unknown): { readonly ok: boolean; readonly total: number; readonly count: number; readonly reason?: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, total: 0, count: 0, reason: "ledger side is not an array" };
  }
  let total = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (entry === null || typeof entry !== "object") {
      return { ok: false, total: 0, count: 0, reason: `invalid ledger entry at index ${i}` };
    }
    const amt = (entry as Record<string, unknown>).amountMinorUnits;
    if (typeof amt !== "number" || !Number.isSafeInteger(amt) || amt < 0) {
      return { ok: false, total: 0, count: 0, reason: `non-integer or negative amountMinorUnits at index ${i}` };
    }
    total += amt;
    if (!Number.isSafeInteger(total)) {
      return { ok: false, total: 0, count: 0, reason: "ledger sum overflowed safe integer range" };
    }
  }
  return { ok: true, total, count: raw.length };
}

function scopeListContained(requested: readonly string[], allowed: readonly string[]): boolean {
  for (const req of requested) {
    const permitted = allowed.some((a) => resourcesOverlap(a, req) && (a === "*" || req === a || req.startsWith(`${a.replace(/\/\*$/, "")}/`) || a.replace(/\/\*$/, "") === req));
    if (!permitted) return false;
  }
  return true;
}

/**
 * Deterministic sub-millisecond invariant verifier for PCAE v1.
 */
export class PcaeInvariantEngine {
  private readonly specs = new Map<string, PcaeInvariantSpec>();

  constructor(initialSpecs: readonly PcaeInvariantSpec[] = []) {
    for (const spec of initialSpecs) {
      this.register(spec);
    }
  }

  register(spec: PcaeInvariantSpec): void {
    if (!spec.id || spec.id.trim().length === 0) {
      throw new Error("PcaeInvariantEngine: invariant id must be non-empty.");
    }
    this.specs.set(spec.id, spec);
  }

  has(id: string): boolean {
    return this.specs.has(id);
  }

  /** Verify all requested invariant IDs deterministically, failing closed on any unknown or throwing check. */
  verify(invariantIds: readonly string[], ctx: PcaeInvariantContext): PcaeInvariantVerificationReport {
    const startHr = process.hrtime.bigint();
    const results: PcaeInvariantCheckResult[] = [];
    const passedIds: string[] = [];
    const failedResults: PcaeInvariantCheckResult[] = [];

    for (const id of normalizeInvariantIds(invariantIds)) {
      const spec = this.specs.get(id);
      if (spec === undefined) {
        const res: PcaeInvariantCheckResult = Object.freeze({
          id,
          passed: false,
          reason: `Unknown invariant '${id}' (fail-closed)`
        });
        results.push(res);
        failedResults.push(res);
        continue;
      }

      const res = this.evaluateSpec(spec, ctx);
      results.push(res);
      if (res.passed) passedIds.push(id);
      else failedResults.push(res);
    }

    const latencyMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
    return Object.freeze({
      allPassed: failedResults.length === 0,
      passedIds: Object.freeze(passedIds),
      failedResults: Object.freeze(failedResults),
      results: Object.freeze(results),
      latencyMs
    });
  }

  private evaluateSpec(spec: PcaeInvariantSpec, ctx: PcaeInvariantContext): PcaeInvariantCheckResult {
    try {
      switch (spec.kind) {
        case "financial_conservation": {
          const debits = sumLedgerSide(readFieldPath(ctx.args, spec.debitsField ?? "debits"));
          if (!debits.ok) {
            return Object.freeze({ id: spec.id, passed: false, reason: `debits invalid: ${debits.reason}` });
          }
          const credits = sumLedgerSide(readFieldPath(ctx.args, spec.creditsField ?? "credits"));
          if (!credits.ok) {
            return Object.freeze({ id: spec.id, passed: false, reason: `credits invalid: ${credits.reason}` });
          }
          if ((spec.requireNonEmpty ?? true) && (debits.count === 0 || credits.count === 0)) {
            return Object.freeze({ id: spec.id, passed: false, reason: "debits and credits must both be non-empty" });
          }
          if (debits.total !== credits.total) {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: `conservation violated: sum(debits)=${debits.total} !== sum(credits)=${credits.total}`
            });
          }
          return Object.freeze({ id: spec.id, passed: true });
        }

        case "pii_non_interference": {
          const writeScopes = ctx.accessedWriteScopes ?? ctx.effect.writeScopes;
          const permitted = spec.piiPermittedScopes ?? [];
          const allWritesPermittedForPii =
            writeScopes.length > 0 &&
            permitted.length > 0 &&
            scopeListContained(writeScopes, permitted);
          if (allWritesPermittedForPii) {
            return Object.freeze({ id: spec.id, passed: true });
          }
          const hit = scanObjectForPii(ctx.args, spec.forbiddenTokens);
          if (hit !== undefined) {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: `PII non-interference violated (${hit})`
            });
          }
          return Object.freeze({ id: spec.id, passed: true });
        }

        case "numeric_bounds": {
          const raw = readFieldPath(ctx.args, spec.fieldPath);
          if (typeof raw !== "number" || !Number.isFinite(raw)) {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: `field '${spec.fieldPath}' is missing or non-finite`
            });
          }
          const inclusive = spec.inclusive ?? true;
          if (spec.min !== undefined && (inclusive ? raw < spec.min : raw <= spec.min)) {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: `field '${spec.fieldPath}' (${raw}) violates lower bound ${spec.min}`
            });
          }
          if (spec.max !== undefined && (inclusive ? raw > spec.max : raw >= spec.max)) {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: `field '${spec.fieldPath}' (${raw}) violates upper bound ${spec.max}`
            });
          }
          return Object.freeze({ id: spec.id, passed: true });
        }

        case "date_bounds": {
          const raw = readFieldPath(ctx.args, spec.fieldPath);
          let epochMs: number;
          if (typeof raw === "number" && Number.isFinite(raw)) {
            epochMs = raw;
          } else if (typeof raw === "string" && raw.trim().length > 0) {
            epochMs = Date.parse(raw);
          } else {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: `date field '${spec.fieldPath}' is missing`
            });
          }
          if (!Number.isFinite(epochMs)) {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: `date field '${spec.fieldPath}' is unparseable`
            });
          }
          if (spec.notBeforeMs !== undefined && epochMs < spec.notBeforeMs) {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: `date '${spec.fieldPath}' precedes lower bound`
            });
          }
          if (spec.notAfterMs !== undefined && epochMs > spec.notAfterMs) {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: `date '${spec.fieldPath}' exceeds upper bound`
            });
          }
          return Object.freeze({ id: spec.id, passed: true });
        }

        case "spend_budget": {
          const candidate =
            ctx.spendMicroUsd !== undefined
              ? ctx.spendMicroUsd
              : readFieldPath(ctx.args, spec.spendFieldPath ?? "spendMicroUsd");
          const spend = candidate === undefined ? 0 : candidate;
          if (typeof spend !== "number" || !Number.isFinite(spend) || spend < 0) {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: "spendMicroUsd must be a non-negative finite number"
            });
          }
          if (spend > ctx.effect.maxSpendMicroUsd) {
            return Object.freeze({
              id: spec.id,
              passed: false,
              reason: `spend ${spend} exceeds maxSpendMicroUsd=${ctx.effect.maxSpendMicroUsd}`
            });
          }
          return Object.freeze({ id: spec.id, passed: true });
        }

        case "scope_containment": {
          const reqReads = ctx.accessedReadScopes ?? [];
          const reqWrites = ctx.accessedWriteScopes ?? [];
          if (!scopeListContained(reqReads, ctx.effect.readScopes)) {
            return Object.freeze({ id: spec.id, passed: false, reason: "read scope exceeds declared readScopes" });
          }
          if (!scopeListContained(reqWrites, ctx.effect.writeScopes)) {
            return Object.freeze({ id: spec.id, passed: false, reason: "write scope exceeds declared writeScopes" });
          }
          return Object.freeze({ id: spec.id, passed: true });
        }

        case "custom": {
          const out = spec.predicate(ctx);
          return Object.freeze({
            id: spec.id,
            passed: out.passed === true,
            ...(out.reason !== undefined ? { reason: out.reason } : {})
          });
        }
      }
    } catch (error) {
      return Object.freeze({
        id: spec.id,
        passed: false,
        reason: `invariant evaluation threw (fail-closed): ${error instanceof Error ? error.message : String(error)}`
      });
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Fail-Closed PCAE Enforcer & Proof Issuer
// ---------------------------------------------------------------------------

export type PcaeDenialCode =
  | "DENY_UNREGISTERED_TOOL"
  | "DENY_MISSING_CERTIFICATE"
  | "DENY_INVALID_VERSION"
  | "DENY_UNKNOWN_KEY"
  | "DENY_INVALID_SIGNATURE"
  | "DENY_TENANT_MISMATCH"
  | "DENY_TOOL_MISMATCH"
  | "DENY_EFFECT_MISMATCH"
  | "DENY_ACTION_DIGEST_MISMATCH"
  | "DENY_STATE_ROOT_MISMATCH"
  | "DENY_MISSING_REQUIRED_INVARIANT"
  | "DENY_EXPIRED_CERTIFICATE"
  | "DENY_NOT_YET_VALID"
  | "DENY_EXCESSIVE_TTL"
  | "DENY_REPLAY_NONCE"
  | "DENY_REPLAY_CERT_ID"
  | "DENY_SPEND_CAP_EXCEEDED"
  | "DENY_SCOPE_VIOLATION"
  | "DENY_INVARIANT_FAILED";

export interface PcaeEnforcementRequest {
  readonly tenantId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly stateRootHash: string;
  readonly certificate?: PcaeProofCertificate;
  readonly accessedReadScopes?: readonly string[];
  readonly accessedWriteScopes?: readonly string[];
  readonly spendMicroUsd?: number;
  readonly nowMs?: number;
}

export interface PcaeEnforcementDecision {
  readonly allowed: boolean;
  readonly code: "ALLOW" | PcaeDenialCode;
  readonly reason: string;
  readonly effectClass?: PcaeEffectClass;
  readonly certificateId?: string;
  readonly latencyMs: number;
}

export interface PcaeEnforcerOptions {
  readonly verificationKeys: readonly PcaeVerificationKey[];
  readonly effects?: readonly PcaeEffectSignature[];
  readonly maxCertificateTtlMs?: number;
  readonly maxClockSkewMs?: number;
  readonly failClosedOnUnknownTool?: boolean;
  readonly now?: () => number;
}

/**
 * Fail-closed Proof-Carrying Agent Execution (PCAE) Enforcer.
 *
 * Enforces algebraic effect types, cryptographic proof certificates, monotonic
 * anti-replay nonces, expiry windows, spend ceilings, and scope containment.
 */
export class PcaeEnforcer {
  private readonly keys = new Map<string, PcaeVerificationKey>();
  private readonly effects = new Map<string, PcaeEffectSignature>();
  private readonly highWaterNonce = new Map<string, number>();
  private readonly seenCertIds = new Set<string>();
  private readonly maxCertificateTtlMs: number;
  private readonly maxClockSkewMs: number;
  private readonly failClosedOnUnknownTool: boolean;
  private readonly now: () => number;

  constructor(options: PcaeEnforcerOptions) {
    for (const k of options.verificationKeys) {
      this.keys.set(k.keyId, k);
    }
    for (const eff of options.effects ?? []) {
      this.registerEffect(eff);
    }
    this.maxCertificateTtlMs = Math.max(1_000, options.maxCertificateTtlMs ?? 300_000);
    this.maxClockSkewMs = Math.max(0, options.maxClockSkewMs ?? 5_000);
    this.failClosedOnUnknownTool = options.failClosedOnUnknownTool ?? true;
    this.now = options.now ?? (() => Date.now());
  }

  registerEffect(effect: PcaeEffectSignature): void {
    this.effects.set(effect.toolName, Object.freeze({
      ...effect,
      readScopes: Object.freeze([...effect.readScopes]),
      writeScopes: Object.freeze([...effect.writeScopes]),
      requiredInvariants: normalizeInvariantIds(effect.requiredInvariants)
    }));
  }

  getEffect(toolName: string): PcaeEffectSignature | undefined {
    return this.effects.get(toolName);
  }

  /**
   * Verify and enforce an action request fail-closed.
   * Any `irreversible` tool call without a valid, fresh, un-replayed, invariant-complete
   * cryptographic certificate is unconditionally denied.
   */
  enforce(req: PcaeEnforcementRequest): PcaeEnforcementDecision {
    const startHr = process.hrtime.bigint();
    const finish = (
      allowed: boolean,
      code: "ALLOW" | PcaeDenialCode,
      reason: string,
      effectClass?: PcaeEffectClass,
      certificateId?: string
    ): PcaeEnforcementDecision =>
      Object.freeze({
        allowed,
        code,
        reason,
        ...(effectClass !== undefined ? { effectClass } : {}),
        ...(certificateId !== undefined ? { certificateId } : {}),
        latencyMs: Number(process.hrtime.bigint() - startHr) / 1_000_000
      });

    const effect = this.effects.get(req.toolName);
    if (effect === undefined) {
      if (this.failClosedOnUnknownTool) {
        return finish(false, "DENY_UNREGISTERED_TOOL", `Tool '${req.toolName}' has no declared PCAE effect signature.`);
      }
      return finish(true, "ALLOW", "Unregistered tool permitted by non-strict policy.");
    }

    // Spend cap & scope containment hold for EVERY effect class.
    const spend = req.spendMicroUsd ?? 0;
    if (!Number.isFinite(spend) || spend < 0 || spend > effect.maxSpendMicroUsd) {
      return finish(
        false,
        "DENY_SPEND_CAP_EXCEEDED",
        `Spend ${String(spend)} exceeds maxSpendMicroUsd=${effect.maxSpendMicroUsd} for '${req.toolName}'.`,
        effect.effectClass
      );
    }
    if (
      (req.accessedReadScopes !== undefined && !scopeListContained(req.accessedReadScopes, effect.readScopes)) ||
      (req.accessedWriteScopes !== undefined && !scopeListContained(req.accessedWriteScopes, effect.writeScopes))
    ) {
      return finish(
        false,
        "DENY_SCOPE_VIOLATION",
        `Accessed scopes exceed declared PCAE scopes for '${req.toolName}'.`,
        effect.effectClass
      );
    }

    const requiresCertificate = effect.effectClass === "irreversible" || effect.requiredInvariants.length > 0;
    if (!requiresCertificate && req.certificate === undefined) {
      return finish(true, "ALLOW", `Effect class '${effect.effectClass}' allowed without certificate.`, effect.effectClass);
    }

    const cert = req.certificate;
    if (cert === undefined) {
      return finish(
        false,
        "DENY_MISSING_CERTIFICATE",
        `Tool '${req.toolName}' (${effect.effectClass}) requires a valid PCAE proof certificate.`,
        effect.effectClass
      );
    }

    if (cert.version !== PCAE_PROTOCOL_VERSION) {
      return finish(false, "DENY_INVALID_VERSION", `Unsupported certificate version '${String(cert.version)}'.`, effect.effectClass, cert.certificateId);
    }

    const key = this.keys.get(cert.keyId);
    if (key === undefined) {
      return finish(false, "DENY_UNKNOWN_KEY", `Unknown PCAE keyId '${cert.keyId}'.`, effect.effectClass, cert.certificateId);
    }

    if (!verifyPcaeCertificateSignature(cert, key)) {
      return finish(false, "DENY_INVALID_SIGNATURE", "PCAE certificate cryptographic signature verification failed.", effect.effectClass, cert.certificateId);
    }

    if (cert.tenantId !== req.tenantId) {
      return finish(false, "DENY_TENANT_MISMATCH", `Certificate tenant '${cert.tenantId}' !== request tenant '${req.tenantId}'.`, effect.effectClass, cert.certificateId);
    }
    if (cert.toolName !== req.toolName) {
      return finish(false, "DENY_TOOL_MISMATCH", `Certificate tool '${cert.toolName}' !== request tool '${req.toolName}'.`, effect.effectClass, cert.certificateId);
    }
    if (cert.effectClass !== effect.effectClass) {
      return finish(false, "DENY_EFFECT_MISMATCH", `Certificate effectClass '${cert.effectClass}' !== declared '${effect.effectClass}'.`, effect.effectClass, cert.certificateId);
    }

    const expectedActionDigest = computePcaeActionDigest(req.toolName, req.args);
    if (cert.actionDigest !== expectedActionDigest) {
      return finish(false, "DENY_ACTION_DIGEST_MISMATCH", "Certificate actionDigest does not match live tool arguments.", effect.effectClass, cert.certificateId);
    }
    if (cert.stateRootHash !== req.stateRootHash) {
      return finish(false, "DENY_STATE_ROOT_MISMATCH", "Certificate stateRootHash does not match live state root.", effect.effectClass, cert.certificateId);
    }

    const passedSet = new Set(cert.invariantsPassed);
    for (const requiredId of effect.requiredInvariants) {
      if (!passedSet.has(requiredId)) {
        return finish(
          false,
          "DENY_MISSING_REQUIRED_INVARIANT",
          `Certificate missing required invariant '${requiredId}'.`,
          effect.effectClass,
          cert.certificateId
        );
      }
    }

    const nowMs = req.nowMs ?? this.now();
    if (cert.expiresAtMs - cert.issuedAtMs > this.maxCertificateTtlMs || cert.expiresAtMs <= cert.issuedAtMs) {
      return finish(false, "DENY_EXCESSIVE_TTL", "Certificate TTL exceeds maximum allowed window.", effect.effectClass, cert.certificateId);
    }
    if (nowMs > cert.expiresAtMs) {
      return finish(false, "DENY_EXPIRED_CERTIFICATE", "Certificate has expired.", effect.effectClass, cert.certificateId);
    }
    if (nowMs < cert.issuedAtMs - this.maxClockSkewMs) {
      return finish(false, "DENY_NOT_YET_VALID", "Certificate issuedAtMs is in the future beyond clock skew.", effect.effectClass, cert.certificateId);
    }

    // Strict anti-replay: unique certificateId + strictly monotonic nonce per (tenantId, keyId).
    if (this.seenCertIds.has(cert.certificateId)) {
      return finish(false, "DENY_REPLAY_CERT_ID", `Replayed certificateId '${cert.certificateId}'.`, effect.effectClass, cert.certificateId);
    }
    const nonceBucket = `${cert.tenantId}\0${cert.keyId}`;
    const lastNonce = this.highWaterNonce.get(nonceBucket) ?? 0;
    if (!Number.isSafeInteger(cert.nonce) || cert.nonce <= lastNonce) {
      return finish(
        false,
        "DENY_REPLAY_NONCE",
        `Non-monotonic or replayed nonce ${String(cert.nonce)} (high-water=${lastNonce}).`,
        effect.effectClass,
        cert.certificateId
      );
    }

    // Commit anti-replay state ONLY after every cryptographic & semantic check has passed.
    this.highWaterNonce.set(nonceBucket, cert.nonce);
    this.seenCertIds.add(cert.certificateId);

    return finish(true, "ALLOW", "PCAE proof certificate verified and accepted.", effect.effectClass, cert.certificateId);
  }
}

/**
 * Convenience issuer that verifies every required invariant via {@link PcaeInvariantEngine},
 * allocates a strictly monotonic nonce per tenant, and emits a signed {@link PcaeProofCertificate}.
 */
export class PcaeProofIssuer {
  private readonly nonces = new Map<string, number>();

  constructor(
    private readonly engine: PcaeInvariantEngine,
    private readonly signing: PcaeSigningMaterial,
    private readonly defaultTtlMs = 60_000,
    private readonly now: () => number = () => Date.now()
  ) {}

  issue(input: {
    readonly tenantId: string;
    readonly effect: PcaeEffectSignature;
    readonly args: Readonly<Record<string, unknown>>;
    readonly stateRootHash: string;
    readonly accessedReadScopes?: readonly string[];
    readonly accessedWriteScopes?: readonly string[];
    readonly spendMicroUsd?: number;
    readonly ttlMs?: number;
    readonly nowMs?: number;
  }): {
    readonly issued: boolean;
    readonly certificate?: PcaeProofCertificate;
    readonly verification: PcaeInvariantVerificationReport;
  } {
    const nowMs = input.nowMs ?? this.now();
    const verification = this.engine.verify(input.effect.requiredInvariants, {
      tenantId: input.tenantId,
      toolName: input.effect.toolName,
      effect: input.effect,
      args: input.args,
      ...(input.accessedReadScopes !== undefined ? { accessedReadScopes: input.accessedReadScopes } : {}),
      ...(input.accessedWriteScopes !== undefined ? { accessedWriteScopes: input.accessedWriteScopes } : {}),
      ...(input.spendMicroUsd !== undefined ? { spendMicroUsd: input.spendMicroUsd } : {}),
      nowMs
    });

    if (!verification.allPassed) {
      return Object.freeze({ issued: false, verification });
    }

    const nextNonce = (this.nonces.get(input.tenantId) ?? 0) + 1;
    this.nonces.set(input.tenantId, nextNonce);

    const ttl = Math.max(1_000, input.ttlMs ?? this.defaultTtlMs);
    const certificate = signPcaeCertificate(
      {
        version: PCAE_PROTOCOL_VERSION,
        certificateId: `pcae_${randomUUID()}`,
        tenantId: input.tenantId,
        toolName: input.effect.toolName,
        effectClass: input.effect.effectClass,
        actionDigest: computePcaeActionDigest(input.effect.toolName, input.args),
        stateRootHash: input.stateRootHash,
        invariantsPassed: verification.passedIds,
        nonce: nextNonce,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + ttl,
        keyId: this.signing.keyId,
        algorithm: this.signing.algorithm
      },
      this.signing
    );

    return Object.freeze({
      issued: true,
      certificate,
      verification
    });
  }
}
