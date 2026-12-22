import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { canonicalJson } from "./canonical-json.js";
import { ownField } from "./own-fields.js";
import { ed25519SkillKeyFingerprint, type SkillSigningKeyInput } from "./skill-signing.js";

/** The in-toto Statement v1 type used by portable Omega session receipts. */
export const OMEGA_IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1" as const;
/** The predicate contract for a signed Omega session receipt. */
export const OMEGA_SESSION_RECEIPT_PREDICATE_TYPE =
  "https://omega.dev/receipts/session/v1" as const;
/** The one signature algorithm a session receipt uses. */
export const OMEGA_SESSION_RECEIPT_SIGNATURE_ALGORITHM = "ed25519" as const;

/** One changed file: its name and the sha256 of its content, 64 lowercase hex characters. */
export interface OmegaSessionReceiptSubject {
  readonly name: string;
  readonly digest: { readonly sha256: string };
}

/** One command the session ran, with the sandbox mode and profile it ran under when they are known. */
export interface OmegaSessionReceiptCommand {
  readonly command: string;
  readonly sandboxMode?: string;
  readonly profile?: string;
}

/** One answer of the sandbox egress proxy: whether a host and port could be reached, and why not. */
export interface OmegaSessionReceiptEgressDecision {
  readonly host: string;
  readonly port: number;
  readonly allowed: boolean;
  readonly reason?: string;
}

/** One approval decision of the session, with what it was asked for when that is known. */
export interface OmegaSessionReceiptApprovalDecision {
  readonly id: string;
  readonly decision: string;
  readonly action?: string;
  readonly resource?: string;
  readonly recordedAt?: string;
}

/** A named item, such as an MCP server or a skill, pinned by its sha256 (64 lowercase hex characters). */
export interface OmegaSessionReceiptDigest {
  readonly name: string;
  readonly sha256: string;
}

/** What the session did: its commands, decisions, models, MCP servers and skills. Every list is required and may be empty. */
export interface OmegaSessionReceiptPredicate {
  readonly sessionId: string;
  readonly generatedAt: string;
  readonly commands: readonly OmegaSessionReceiptCommand[];
  readonly egressDecisions: readonly OmegaSessionReceiptEgressDecision[];
  readonly approvalDecisions: readonly OmegaSessionReceiptApprovalDecision[];
  readonly models: readonly string[];
  readonly mcpServers: readonly OmegaSessionReceiptDigest[];
  readonly skills: readonly OmegaSessionReceiptDigest[];
  /** `null` means no managed-settings file was in force when the receipt was made. */
  readonly managedSettingsSha256: string | null;
}

/** What {@link signOmegaSessionReceipt} signs. It needs at least one subject. */
export interface OmegaSessionReceiptInput {
  readonly subject: readonly OmegaSessionReceiptSubject[];
  readonly predicate: OmegaSessionReceiptPredicate;
}

/** The Ed25519 signature of a receipt, with the public key (PEM) that checks it and the fingerprint of that key. */
export interface OmegaSessionReceiptSignature {
  readonly algorithm: typeof OMEGA_SESSION_RECEIPT_SIGNATURE_ALGORITHM;
  readonly keyid: string;
  readonly publicKey: string;
  readonly sig: string;
}

/** A signed in-toto Statement v1. The `signature` extension is covered by the receipt contract. */
export interface OmegaSessionReceipt {
  readonly _type: typeof OMEGA_IN_TOTO_STATEMENT_TYPE;
  readonly subject: readonly OmegaSessionReceiptSubject[];
  readonly predicateType: typeof OMEGA_SESSION_RECEIPT_PREDICATE_TYPE;
  readonly predicate: OmegaSessionReceiptPredicate;
  readonly signature: OmegaSessionReceiptSignature;
}

/** The result of {@link verifyOmegaSessionReceipt}: `reason` says why `ok` is false. A good result proves the receipt is unchanged; compare `keyFingerprint` with a key you trust to know who signed it. */
export interface OmegaSessionReceiptVerification {
  readonly ok: boolean;
  readonly reason?: string;
  readonly keyFingerprint?: string;
}

/** The canonical bytes signed by a receipt. The signature itself is deliberately excluded. */
export function omegaSessionReceiptSigningPayload(
  receipt: OmegaSessionReceiptInput | OmegaSessionReceipt,
): string {
  const statement =
    "signature" in receipt
      ? {
          _type: receipt._type,
          subject: receipt.subject,
          predicateType: receipt.predicateType,
          predicate: receipt.predicate,
        }
      : {
          _type: OMEGA_IN_TOTO_STATEMENT_TYPE,
          subject: receipt.subject,
          predicateType: OMEGA_SESSION_RECEIPT_PREDICATE_TYPE,
          predicate: receipt.predicate,
        };
  return canonicalJson(statement);
}

/** Build and sign an in-toto session Statement with the existing Omega Ed25519 key primitive. */
export function signOmegaSessionReceipt(
  input: OmegaSessionReceiptInput,
  privateKey: SkillSigningKeyInput,
): OmegaSessionReceipt {
  const key = requireEd25519PrivateKey(privateKey);
  const unsigned = normalizeUnsignedReceipt(input);
  const publicKey = createPublicKey(key.export({ type: "pkcs8", format: "pem" }).toString());
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const signature = sign(
    null,
    Buffer.from(omegaSessionReceiptSigningPayload(unsigned), "utf8"),
    key,
  ).toString("base64");
  return {
    ...unsigned,
    signature: {
      algorithm: OMEGA_SESSION_RECEIPT_SIGNATURE_ALGORITHM,
      keyid: ed25519SkillKeyFingerprint(publicKey),
      publicKey: publicKeyPem,
      sig: signature,
    },
  };
}

/** Verify a receipt without any Omega secret. The public key is carried by the signed receipt. */
export function verifyOmegaSessionReceipt(value: unknown): OmegaSessionReceiptVerification {
  try {
    if (!isRecord(value)) return { ok: false, reason: "receipt must be a JSON object" };
    if (value._type !== OMEGA_IN_TOTO_STATEMENT_TYPE)
      return { ok: false, reason: "unsupported in-toto statement type" };
    if (value.predicateType !== OMEGA_SESSION_RECEIPT_PREDICATE_TYPE)
      return { ok: false, reason: "unsupported session receipt predicate type" };
    const unsigned = normalizeUnsignedReceipt({
      subject: value.subject as readonly OmegaSessionReceiptSubject[],
      predicate: value.predicate as OmegaSessionReceiptPredicate,
    });
    const signature = value.signature;
    if (
      !isRecord(signature) ||
      signature.algorithm !== OMEGA_SESSION_RECEIPT_SIGNATURE_ALGORITHM ||
      typeof signature.keyid !== "string" ||
      typeof signature.publicKey !== "string" ||
      typeof signature.sig !== "string"
    ) {
      return { ok: false, reason: "receipt has no valid Ed25519 signature" };
    }
    const publicKey = createPublicKey(signature.publicKey);
    const keyFingerprint = ed25519SkillKeyFingerprint(publicKey);
    if (signature.keyid !== keyFingerprint)
      return {
        ok: false,
        reason: "signature key fingerprint does not match the public key",
        keyFingerprint,
      };
    const valid = verify(
      null,
      Buffer.from(omegaSessionReceiptSigningPayload(unsigned), "utf8"),
      publicKey,
      Buffer.from(signature.sig, "base64"),
    );
    return valid
      ? { ok: true, keyFingerprint }
      : { ok: false, reason: "Ed25519 signature does not match the receipt", keyFingerprint };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "receipt verification failed",
    };
  }
}

function normalizeUnsignedReceipt(
  input: OmegaSessionReceiptInput,
): Omit<OmegaSessionReceipt, "signature"> {
  if (!Array.isArray(input.subject) || input.subject.length === 0)
    throw new TypeError("session receipt requires at least one subject");
  const subject = input.subject
    .map((item, index) => {
      if (
        !isRecord(item) ||
        typeof item.name !== "string" ||
        item.name.trim() === "" ||
        !isRecord(item.digest) ||
        typeof item.digest.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/u.test(item.digest.sha256)
      ) {
        throw new TypeError(
          `session receipt subject[${index}] must have a name and a lowercase sha256 digest`,
        );
      }
      return { name: item.name, digest: { sha256: item.digest.sha256 } };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
  const predicate = normalizePredicate(input.predicate);
  return {
    _type: OMEGA_IN_TOTO_STATEMENT_TYPE,
    subject,
    predicateType: OMEGA_SESSION_RECEIPT_PREDICATE_TYPE,
    predicate,
  };
}

function normalizePredicate(value: OmegaSessionReceiptPredicate): OmegaSessionReceiptPredicate {
  if (
    !isRecord(value) ||
    typeof value.sessionId !== "string" ||
    value.sessionId.trim() === "" ||
    typeof value.generatedAt !== "string" ||
    !Array.isArray(value.commands) ||
    !Array.isArray(value.egressDecisions) ||
    !Array.isArray(value.approvalDecisions) ||
    !Array.isArray(value.models) ||
    !Array.isArray(value.mcpServers) ||
    !Array.isArray(value.skills) ||
    (value.managedSettingsSha256 !== null &&
      (typeof value.managedSettingsSha256 !== "string" ||
        !/^[0-9a-f]{64}$/u.test(value.managedSettingsSha256)))
  ) {
    throw new TypeError("session receipt predicate is incomplete or malformed");
  }
  return {
    sessionId: value.sessionId,
    generatedAt: value.generatedAt,
    commands: value.commands.map((item, index) => {
      if (!isRecord(item) || typeof item.command !== "string" || item.command.trim() === "")
        throw new TypeError(`session receipt commands[${index}] is malformed`);
      return {
        command: item.command,
        ...(typeof item.sandboxMode === "string" ? { sandboxMode: item.sandboxMode } : {}),
        ...(typeof item.profile === "string" ? { profile: item.profile } : {}),
      };
    }),
    egressDecisions: value.egressDecisions.map((item, index) => {
      const host = isRecord(item) ? ownField(item, "host") : undefined;
      const port = isRecord(item) ? ownField(item, "port") : undefined;
      if (
        !isRecord(item) ||
        typeof host !== "string" ||
        typeof port !== "number" ||
        !Number.isInteger(port) ||
        typeof item.allowed !== "boolean"
      )
        throw new TypeError(`session receipt egressDecisions[${index}] is malformed`);
      return {
        host,
        port,
        allowed: item.allowed,
        ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
      };
    }),
    approvalDecisions: value.approvalDecisions.map((item, index) => {
      if (!isRecord(item) || typeof item.id !== "string" || typeof item.decision !== "string")
        throw new TypeError(`session receipt approvalDecisions[${index}] is malformed`);
      return {
        id: item.id,
        decision: item.decision,
        ...(typeof item.action === "string" ? { action: item.action } : {}),
        ...(typeof item.resource === "string" ? { resource: item.resource } : {}),
        ...(typeof item.recordedAt === "string" ? { recordedAt: item.recordedAt } : {}),
      };
    }),
    models: value.models.map((item, index) => {
      if (typeof item !== "string" || item.trim() === "")
        throw new TypeError(`session receipt models[${index}] is malformed`);
      return item;
    }),
    mcpServers: normalizeDigests(value.mcpServers, "mcpServers"),
    skills: normalizeDigests(value.skills, "skills"),
    managedSettingsSha256: value.managedSettingsSha256,
  };
}

function normalizeDigests(items: readonly unknown[], field: string): OmegaSessionReceiptDigest[] {
  return items
    .map((item, index) => {
      if (
        !isRecord(item) ||
        typeof item.name !== "string" ||
        item.name.trim() === "" ||
        typeof item.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/u.test(item.sha256)
      )
        throw new TypeError(`session receipt ${field}[${index}] is malformed`);
      return { name: item.name, sha256: item.sha256 };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

function requireEd25519PrivateKey(input: SkillSigningKeyInput): KeyObject {
  const key = typeof input === "string" ? createPublicOrPrivateKey(input) : input;
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519")
    throw new TypeError("session receipt signing requires an Ed25519 private key");
  return key;
}

function createPublicOrPrivateKey(pem: string): KeyObject {
  try {
    return createPrivateKey(pem);
  } catch {
    throw new TypeError("session receipt signing requires an Ed25519 private key");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
