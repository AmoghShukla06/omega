/**
 * The credential plane's PUBLIC half.
 *
 * The hard rule is that a key is never returned by a read API, never logged, and never in an error.
 * The way to guarantee that is not discipline, it is to make the secret **unrepresentable in the
 * read model**: `ProviderAccount` has no field capable of holding secret material, so the list route
 * has nothing to redact because there is nothing there.
 *
 * The secret half lives in {@link ProviderSecretMaterial}, in a separate keyspace, reachable only
 * through `OmegaProviderStore.resolveSecret()` — the single greppable egress.
 *
 * Kimi Code's `provider list --json` writes `config.providers` verbatim to stdout, and their
 * `ProviderConfig` contains `apiKey` plus a `source` blob that for registry imports is
 * `{kind:"apiJson", url, apiKey}` — so one command emits TWO copies of the key. That happens because
 * their read model and their storage model are the same object. Ours are two objects, on purpose.
 */
import { createHash, randomBytes } from "node:crypto";
import type { AuthMethodId } from "@omega/core";
import { RedactedSecret } from "../connect/redacted-secret.js";

/** Who may use an account. `local` never leaves the machine that holds it. */
export type CredentialScope = "local" | "user" | "workspace" | "org";

export type ProviderAccountStatus = "active" | "expired" | "revoked" | "unverified";

/** Where an account's record came from, so a read-only legacy row can be shown as such. */
export type AccountProvenance =
  /** Added through `omega providers add`, lives in providers.json. */
  | "providers-v2"
  /** Lifted read-only from a v1 `connect.json` credential (one per vendor). */
  | "connect-v1"
  /** Synthesized from process env (a Vertex service account, a bare API key). */
  | "env";

/**
 * PUBLIC. Safe to serialize, log, sync, and return from any API. Structurally incapable of carrying
 * a secret: there is no field for one.
 */
export interface ProviderAccount {
  /** Stable id referenced by selections: `acct_openai_7f3a91c4`. */
  readonly id: string;
  readonly providerId: string;
  /** Pin to one endpoint; absent = the provider's default. */
  readonly endpointId?: string;
  /** User-chosen: "work ChatGPT", "personal key". */
  readonly label: string;
  readonly authMethod: AuthMethodId;
  readonly scope: CredentialScope;
  readonly createdAt: string;
  readonly lastUsedAt?: string;
  readonly status: ProviderAccountStatus;
  /** Epoch milliseconds until which this account is skipped after a quota exhaustion. */
  readonly quotaExhaustedUntil?: number;
  /** Last 4 characters ONLY — the existing `preview()` contract, never more. */
  readonly hint?: string;
  /** A non-secret principal (the ChatGPT account id sent as a header). */
  readonly binding?: { readonly kind: "chatgpt-account"; readonly id: string };
  readonly provenance: AccountProvenance;
  /** Non-secret metadata: subscriptionType, scopes. Never credential material. */
  readonly meta?: Readonly<Record<string, string>>;
}

/**
 * PRIVATE. Reachable only through `resolveSecret`. Never crosses a serialization boundary, and every
 * string field is a {@link RedactedSecret} whose every coercion path yields `secret(label:…last4)`.
 */
export type ProviderSecretMaterial =
  | { readonly kind: "api-key"; readonly secret: RedactedSecret }
  | {
      readonly kind: "oauth";
      readonly access: RedactedSecret;
      readonly refresh?: RedactedSecret;
      readonly expiresAt?: number;
    }
  /** A filesystem path to a service-account JSON. A path is not a secret; the file it names is. */
  | { readonly kind: "service-account"; readonly path: string }
  /** Local keyless servers (ollama, lmstudio). */
  | { readonly kind: "none" };

/** Field names that must never appear in a public projection. Used by the store and by tests. */
export const FORBIDDEN_ACCOUNT_FIELDS: readonly string[] = [
  "secret",
  "apiKey",
  "api_key",
  "token",
  "accessToken",
  "access",
  "refresh",
  "refreshToken",
  "password",
  "credential"
];

/**
 * Mint a stable account id. Deterministic in the provider + label + salt so a re-add of the same
 * account is idempotent for the caller who supplies the salt, and random otherwise.
 */
export function mintAccountId(providerId: string, seed?: string): string {
  const suffix =
    seed === undefined
      ? randomBytes(4).toString("hex")
      : createHash("sha256").update(`${providerId}\u0000${seed}`).digest("hex").slice(0, 8);
  return `acct_${providerId.replace(/[^a-z0-9]+/gi, "")}_${suffix}`;
}

/** The last 4 characters of a secret, and nothing more. Matches `redactPreview`'s disclosure. */
export function accountHint(material: ProviderSecretMaterial): string | undefined {
  const raw =
    material.kind === "api-key"
      ? material.secret.reveal()
      : material.kind === "oauth"
        ? material.access.reveal()
        : undefined;
  if (raw === undefined || raw.length < LAST4_DISPLAY_MIN_LENGTH) return undefined;
  return raw.slice(-4);
}

/**
 * Assert a value is a legal public projection: no forbidden field name at any depth, and no
 * `RedactedSecret` instance smuggled through. Throws with a message that names the FIELD, never the
 * value — an error message is exactly the place a naive implementation leaks.
 */
export function assertNoSecretFields(value: unknown, path = "$"): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoSecretFields(entry, `${path}[${index}]`));
    return;
  }
  if (typeof (value as { reveal?: unknown }).reveal === "function") {
    throw new Error(`Public projection at ${path} carries credential material.`);
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_ACCOUNT_FIELDS.includes(key)) {
      throw new Error(`Public projection at ${path}.${key} uses a credential-bearing field name.`);
    }
    assertNoSecretFields(entry, `${path}.${key}`);
  }
}

/** Human-readable one-liner for `omega providers list`. Contains the hint, never the secret. */
export function describeAccount(account: ProviderAccount): string {
  const endpoint = account.endpointId !== undefined ? `/${account.endpointId}` : "";
  const hint = account.hint !== undefined ? ` …${account.hint}` : "";
  const binding = account.binding !== undefined ? ` [${account.binding.kind}]` : "";
  return `${account.id}  ${account.providerId}${endpoint}  ${account.authMethod}${hint}  "${account.label}"  ${account.scope}/${account.provenance}  ${account.status}${binding}`;
}

import { LAST4_DISPLAY_MIN_LENGTH } from "../connect/redacted-secret.js";
