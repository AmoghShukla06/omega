/**
 * Lifting v1 `connect.json` credentials into v2 accounts.
 *
 * READ ONLY, by design. The v1 file is owned by the Connect OAuth refresh path — single-flight
 * refresh with a compare-and-set write (`connect/backend.ts`, `connect/reuse-sync.ts`) — and a
 * second writer would race it. Making the new store a pure reader of the old one means nothing here
 * can corrupt a credential a user already has, which matters more than a tidy migration.
 *
 * A v1 credential is one-per-vendor, so each lifts to exactly one account with a deterministic id
 * (`acct_<vendor>_legacy`) and `provenance: "connect-v1"`, which the CLI renders as read-only and
 * points at `omega logout` for removal. The exception is a Claude subscription token an earlier
 * version stored: Omega no longer sends it, so it lifts to no account.
 */
import { isUnusedClaudeToken, type ConnectConfig } from "../connect/store.js";
import { accountHint, type ProviderAccount, type ProviderSecretMaterial } from "./account.js";

export interface LiftedLegacyAccounts {
  readonly accounts: readonly ProviderAccount[];
  readonly defaults: Record<string, string>;
  readonly secrets: Record<string, ProviderSecretMaterial>;
}

/** True when this vendor+auth pair is the ChatGPT-account Codex route, which pins an endpoint. */
function isCodexAccount(vendor: string, authMode: string): boolean {
  return vendor === "openai" && authMode === "oauth";
}

/**
 * Copy only metadata that is provably non-secret. An ALLOWLIST, not a denylist: an unrecognised
 * v1 meta key is dropped rather than guessed at, because a public projection is exactly where a
 * stray token would surface.
 */
export function nonSecretMeta(
  meta: Record<string, string> | undefined
): Readonly<Record<string, string>> | undefined {
  if (meta === undefined) return undefined;
  const allowed = ["subscriptionType", "scopes", "codexLastRefresh", "plan", "organization", "opencodeOrgId", "oauthFlow", "enterpriseHost", "gitlabInstanceUrl"];
  const out: Record<string, string> = {};
  for (const key of allowed) {
    const value = meta[key];
    if (typeof value === "string" && value.length > 0) out[key] = value;
  }
  return Object.keys(out).length > 0 ? Object.freeze(out) : undefined;
}

/** Lift every v1 credential into a read-only account plus its secret material. */
export function liftLegacyConnectAccounts(config: ConnectConfig): LiftedLegacyAccounts {
  const accounts: ProviderAccount[] = [];
  const defaults: Record<string, string> = {};
  const secrets: Record<string, ProviderSecretMaterial> = {};
  for (const [vendor, credential] of Object.entries(config.credentials)) {
    // A quarantined Claude subscription token is never sent, so it lifts to no account.
    if (credential === undefined || isUnusedClaudeToken(vendor, credential.authMode)) continue;
    const id = `acct_${vendor}_legacy`;
    const material: ProviderSecretMaterial =
      credential.authMode === "oauth"
        ? {
            kind: "oauth",
            access: credential.secret,
            ...(credential.refreshToken !== undefined ? { refresh: credential.refreshToken } : {}),
            ...(credential.expiresAt !== undefined ? { expiresAt: credential.expiresAt } : {})
          }
        : { kind: "api-key", secret: credential.secret };
    const chatgptAccountId = credential.meta?.chatgptAccountId?.trim();
    const hint = accountHint(material);
    const meta = nonSecretMeta(credential.meta);
    accounts.push({
      id,
      providerId: vendor,
      ...(isCodexAccount(vendor, credential.authMode) ? { endpointId: "codex" } : {}),
      label: `${vendor} (connect)`,
      authMethod: credential.authMode === "oauth" ? "oauth" : "api-key",
      scope: "local",
      createdAt: "1970-01-01T00:00:00.000Z",
      status: "active",
      ...(credential.quotaExhaustedUntil !== undefined ? { quotaExhaustedUntil: credential.quotaExhaustedUntil } : {}),
      ...(hint !== undefined ? { hint } : {}),
      ...(chatgptAccountId ? { binding: { kind: "chatgpt-account" as const, id: chatgptAccountId } } : {}),
      provenance: "connect-v1",
      ...(meta !== undefined ? { meta } : {})
    });
    defaults[vendor] = id;
    secrets[id] = material;
  }
  return { accounts, defaults, secrets };
}
