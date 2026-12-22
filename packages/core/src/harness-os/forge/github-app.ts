/**
 * @module harness-os/forge/github-app
 *
 * P7.1 — the GitHub App credential provider (Pillar 3, owner-gated). Turns one org-owned GitHub
 * App ("Omega Agent") into short-lived, repo-scoped installation access tokens that a managed
 * agent's git/PR operations can consume, and NOTHING more.
 *
 * ## The one long-lived secret, and where it lives
 *
 * The App PRIVATE KEY is the ONLY long-lived credential. It is owner-gated: registered out of band
 * (env / owner secret store) and passed to {@link createGitHubAppProvider} as `credentials`. It
 * NEVER enters a sandbox and is NEVER logged. What flows into a workspace is a minted, ≤1h,
 * single-repo installation token — and only through the {@link SecretSource} adapter, so the secret
 * broker's default-deny + TTL + value-free audit ledger governs it exactly like any other secret.
 *
 * ## Fail-closed states (the honest "connect GitHub" seam)
 *
 * - No `credentials` provisioned            -> every mint denies with `github_not_configured`.
 * - Target repo not in the connected set    -> `repo_not_connected` (the allowlist bites).
 * - GitHub rejects the token/JWT exchange   -> `mint_failed` (never a fabricated token).
 *
 * ## Value-free audit
 *
 * Every mint attempt appends a {@link GitHubTokenMintAudit} entry carrying the target + outcome +
 * expiry — but only the token's CHARACTER COUNT, never the token itself. Mirrors the secret broker:
 * governance sees keys and decisions, never values.
 *
 * The RS256 JWT signing + injectable `fetch`/`now` mirror `vertex-auth.ts` (same house pattern for
 * minting a bearer token from a private key without a third-party auth dependency).
 */

import { createSign } from "node:crypto";
import type { SecretSource } from "../sandbox-secrets/types.js";

/** The default env var name a materialized GitHub repo's git/PR ops read the minted token from. */
export const GITHUB_TOKEN_SECRET_KEY = "GITHUB_TOKEN" as const;

/** The owner-gated GitHub App credential. The private key NEVER enters a sandbox and is never logged. */
export interface GitHubAppCredentials {
  /** The GitHub App id (numeric string), the JWT `iss`. */
  readonly appId: string;
  /** The App's RS256 private key (PEM). The only long-lived secret; owner-gated. */
  readonly privateKeyPem: string;
  /** Optional App client id (device-flow fallback; unused by the token mint). */
  readonly clientId?: string;
}

/** A repo the owner/admin connected the App to: the mint allowlist entry. */
export interface GitHubConnectedRepo {
  readonly installationId: string;
  readonly owner: string;
  readonly repo: string;
  /** GitHub's numeric repo id, when known — scopes the token to exactly this repo. */
  readonly repositoryId?: number;
}

/** A repo the caller wants a token for. */
export interface GitHubRepoTarget {
  readonly owner: string;
  readonly repo: string;
}

/** Why a token mint was refused. Every path is fail-closed with one of these codes. */
export type GitHubTokenDenyReason =
  | "github_not_configured" // no App private key provisioned (the connect CTA)
  | "repo_not_connected" // target repo is not in the connected allowlist
  | "mint_failed"; // the App JWT / installation-token exchange failed

/** A minted, short-lived, single-repo installation access token. `token` is NEVER logged. */
export interface ScopedInstallationToken {
  readonly token: string;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  readonly installationId: string;
  readonly owner: string;
  readonly repo: string;
  readonly permissions: Readonly<Record<string, string>>;
}

export type MintScopedTokenResult =
  | { readonly ok: true; readonly token: ScopedInstallationToken }
  | { readonly ok: false; readonly reason: GitHubTokenDenyReason };

/** One value-free mint-audit record: the target + outcome + expiry, never the token itself. */
export interface GitHubTokenMintAudit {
  readonly at: string;
  /**
   * `minted`: the token was returned. `denied`: nothing was minted. `withheld`: GitHub issued a token,
   * but the audit sink could not record it, so it was not returned (it expires at `expiresAt`).
   */
  readonly outcome: "minted" | "denied" | "withheld";
  readonly owner: string;
  readonly repo: string;
  readonly installationId?: string;
  readonly reason?: GitHubTokenDenyReason;
  readonly expiresAt?: string;
  /** Character count of the minted token (a value-free integrity signal), never the token. */
  readonly tokenChars?: number;
}

/** Options for {@link createGitHubAppProvider}. */
export interface GitHubAppProviderOptions {
  /** The owner-gated App credential. ABSENT => provider is unconfigured (fail-closed everywhere). */
  readonly credentials?: GitHubAppCredentials;
  /** The connected-repo allowlist. A mint for a repo outside this set is denied. */
  readonly connectedRepos: readonly GitHubConnectedRepo[];
  /** Injectable fetch (tests / a fake GitHub API). Default global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Injectable clock (ms epoch) for deterministic JWT/expiry tests. Default `Date.now`. */
  readonly now?: () => number;
  /** GitHub API base. Default `https://api.github.com`. */
  readonly apiBaseUrl?: string;
  /** App JWT lifetime in seconds (GitHub caps at 600). Default 540. */
  readonly appJwtTtlSeconds?: number;
  /**
   * Receives every mint-audit entry as it is recorded, so the trail can outlive the process (an
   * append-only file, a database, your log pipeline). Entries are value-free: they never carry the
   * token. Called synchronously, before the entry joins `tokenMintAudit()`. If it throws while
   * recording a successful mint, the token is withheld and the mint returns `mint_failed` (no
   * unaudited token leaves the provider): the trail then holds one `withheld` entry for the attempt,
   * also offered to the sink. A throw while recording a deny or a withheld token is ignored.
   */
  readonly auditSink?: (entry: GitHubTokenMintAudit) => void;
}

/**
 * The credential provider. Mints repo-scoped installation tokens, exposes them ONLY through a
 * {@link SecretSource} (so the broker governs injection), and keeps a value-free mint-audit trail.
 */
export interface GitHubAppProvider {
  /** True only when an App private key is provisioned. False => `github_not_configured` everywhere. */
  isConfigured(): boolean;
  /** The connected-repo allowlist (metadata only, never a token). */
  listConnectedRepos(): readonly GitHubConnectedRepo[];
  /** Mint a ≤1h token scoped to exactly `target`, or a typed deny. Records a value-free audit entry. */
  mintScopedToken(target: GitHubRepoTarget): Promise<MintScopedTokenResult>;
  /**
   * A {@link SecretSource} bound to one repo + key: `get(key)` mints and returns the token string for
   * a matching key, and `undefined` for anything else (so the broker fail-closes to a value-free deny).
   * This is what gets passed to `createSecretBroker({ source })`.
   */
  secretSourceFor(target: GitHubRepoTarget, key?: string): SecretSource;
  /** The value-free mint-audit trail (targets + outcomes + expiries). NEVER contains a token. */
  tokenMintAudit(): readonly GitHubTokenMintAudit[];
}

/** Create a {@link GitHubAppProvider}. See the module header for the owner-gated / fail-closed model. */
export function createGitHubAppProvider(options: GitHubAppProviderOptions): GitHubAppProvider {
  return new GitHubAppProviderImpl(options);
}

class GitHubAppProviderImpl implements GitHubAppProvider {
  private readonly credentials: GitHubAppCredentials | undefined;
  private readonly connected: readonly GitHubConnectedRepo[];
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly apiBaseUrl: string;
  private readonly appJwtTtlSeconds: number;
  private readonly auditLog: GitHubTokenMintAudit[] = [];
  private readonly auditSink: ((entry: GitHubTokenMintAudit) => void) | undefined;

  constructor(options: GitHubAppProviderOptions) {
    this.credentials = options.credentials;
    this.connected = options.connectedRepos ?? [];
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.appJwtTtlSeconds = Math.min(options.appJwtTtlSeconds ?? 540, 600);
    this.auditSink = options.auditSink;
  }

  isConfigured(): boolean {
    return this.credentials !== undefined && this.credentials.privateKeyPem.trim().length > 0;
  }

  listConnectedRepos(): readonly GitHubConnectedRepo[] {
    return this.connected.map((r) => ({ ...r }));
  }

  async mintScopedToken(target: GitHubRepoTarget): Promise<MintScopedTokenResult> {
    const at = new Date(this.now()).toISOString();
    if (!this.isConfigured()) {
      return this.deny(at, target, "github_not_configured");
    }
    const connected = this.connected.find((r) => r.owner === target.owner && r.repo === target.repo);
    if (connected === undefined) {
      return this.deny(at, target, "repo_not_connected");
    }
    try {
      const jwt = this.buildAppJwt(this.credentials as GitHubAppCredentials);
      const body: Record<string, unknown> = {
        // Scope the token to exactly this one repo (never the whole installation).
        repositories: [connected.repo],
        ...(connected.repositoryId !== undefined ? { repository_ids: [connected.repositoryId] } : {})
      };
      const res = await this.fetchImpl(`${this.apiBaseUrl}/app/installations/${pathSegment(connected.installationId, "installationId")}/access_tokens`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${jwt}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "x-github-api-version": "2022-11-28"
        },
        body: JSON.stringify(body)
      });
      if (!res.ok) {
        return this.deny(at, target, "mint_failed");
      }
      const json = (await res.json()) as { token?: unknown; expires_at?: unknown; permissions?: unknown };
      if (typeof json.token !== "string" || json.token.length === 0) {
        return this.deny(at, target, "mint_failed");
      }
      const expiresAt = typeof json.expires_at === "string" ? json.expires_at : new Date(this.now() + 3600_000).toISOString();
      const parsedExpiry = Date.parse(expiresAt);
      const scoped: ScopedInstallationToken = {
        token: json.token,
        expiresAt,
        expiresAtMs: Number.isFinite(parsedExpiry) ? parsedExpiry : this.now() + 3600_000,
        installationId: connected.installationId,
        owner: connected.owner,
        repo: connected.repo,
        permissions: isStringMap(json.permissions) ? json.permissions : {}
      };
      const entry: GitHubTokenMintAudit = {
        at,
        outcome: "minted",
        owner: connected.owner,
        repo: connected.repo,
        installationId: connected.installationId,
        expiresAt,
        tokenChars: scoped.token.length
      };
      // The sink records the mint before the token is returned; if it cannot, the token is withheld
      // and the trail says so once, instead of holding a `minted` entry for a token nobody got.
      try {
        this.auditSink?.(entry);
      } catch {
        this.recordAuditQuietly({ ...entry, outcome: "withheld", reason: "mint_failed" });
        return { ok: false, reason: "mint_failed" };
      }
      this.auditLog.push(entry);
      return { ok: true, token: scoped };
    } catch {
      return this.deny(at, target, "mint_failed");
    }
  }

  secretSourceFor(target: GitHubRepoTarget, key: string = GITHUB_TOKEN_SECRET_KEY): SecretSource {
    return {
      get: async (requestedKey: string): Promise<string | undefined> => {
        if (requestedKey !== key) {
          return undefined;
        }
        const minted = await this.mintScopedToken(target);
        return minted.ok ? minted.token.token : undefined;
      }
    };
  }

  tokenMintAudit(): readonly GitHubTokenMintAudit[] {
    return [...this.auditLog];
  }

  // --- internals ---

  /**
   * Append to the in-memory trail and offer the entry to the sink. Nothing is handed out with these
   * entries, so a sink failure does not change the result.
   */
  private recordAuditQuietly(entry: GitHubTokenMintAudit): void {
    this.auditLog.push(entry);
    try {
      this.auditSink?.(entry);
    } catch {
      // Ignored: see above.
    }
  }

  private deny(at: string, target: GitHubRepoTarget, reason: GitHubTokenDenyReason): MintScopedTokenResult {
    this.recordAuditQuietly({ at, outcome: "denied", owner: target.owner, repo: target.repo, reason });
    return { ok: false, reason };
  }

  /** RS256 App JWT: `iss` = appId, back-dated `iat`, ≤10min `exp`. Mirrors the vertex SA JWT-bearer grant. */
  private buildAppJwt(credentials: GitHubAppCredentials): string {
    const nowSec = Math.floor(this.now() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + this.appJwtTtlSeconds, iss: credentials.appId }));
    const signingInput = `${header}.${claims}`;
    const signature = base64url(createSign("RSA-SHA256").update(signingInput).sign(credentials.privateKeyPem));
    return `${signingInput}.${signature}`;
  }
}

// ---------------------------------------------------------------------------
// Pull-request port (P7.3 consumer): open a DRAFT PR with a minted scoped token.
// ---------------------------------------------------------------------------

/** Input to open a draft PR. `owner`/`repo` may be omitted when `remoteUrl` carries them. */
export interface OpenDraftPullRequestInput {
  readonly owner?: string;
  readonly repo?: string;
  /** A git remote URL to derive owner/repo from when not given explicitly (e.g. a github.com URL). */
  readonly remoteUrl?: string;
  readonly title: string;
  /** The pushed branch to merge FROM. */
  readonly head: string;
  /** The mainline branch to merge INTO (from the connected repo's base-branch allowlist). */
  readonly base: string;
  readonly body?: string;
  /** Draft by default (human review required). Explicit `false` is honored but discouraged. */
  readonly draft?: boolean;
}

/** A freshly opened pull request. */
export interface OpenedPullRequest {
  readonly number: number;
  readonly url: string;
  readonly checksUrl?: string;
}

export type OpenPullRequestResult =
  | { readonly ok: true; readonly pullRequest: OpenedPullRequest }
  | { readonly ok: false; readonly reason: GitHubTokenDenyReason | "invalid_target" };

/** Opens draft PRs against GitHub using the App provider's scoped tokens. */
export interface GitHubPullRequestPort {
  openDraftPullRequest(input: OpenDraftPullRequestInput): Promise<OpenPullRequestResult>;
}

export interface GitHubPullRequestPortOptions {
  readonly fetch?: typeof fetch;
  readonly apiBaseUrl?: string;
}

/**
 * A {@link GitHubPullRequestPort} backed by the App provider: mint a token scoped to the target repo,
 * then `POST /repos/:owner/:repo/pulls` with `draft:true`. The token is never logged; an unconfigured
 * App yields `github_not_configured` so the publish flow degrades to the honest connect state.
 */
export function createGitHubPullRequestPort(
  provider: GitHubAppProvider,
  options: GitHubPullRequestPortOptions = {}
): GitHubPullRequestPort {
  const fetchImpl = options.fetch ?? fetch;
  const apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  return {
    openDraftPullRequest: async (input: OpenDraftPullRequestInput): Promise<OpenPullRequestResult> => {
      const target = resolveRepoTarget(input);
      if (target === undefined || !isPathSegment(target.owner) || !isPathSegment(target.repo)) {
        return { ok: false, reason: "invalid_target" };
      }
      const minted = await provider.mintScopedToken(target);
      if (!minted.ok) {
        return { ok: false, reason: minted.reason };
      }
      try {
        const res = await fetchImpl(`${apiBaseUrl}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls`, {
          method: "POST",
          headers: {
            authorization: `token ${minted.token.token}`,
            accept: "application/vnd.github+json",
            "content-type": "application/json",
            "x-github-api-version": "2022-11-28"
          },
          body: JSON.stringify({
            title: input.title,
            head: input.head,
            base: input.base,
            draft: input.draft !== false,
            ...(input.body !== undefined ? { body: input.body } : {})
          })
        });
        if (!res.ok) {
          return { ok: false, reason: "mint_failed" };
        }
        const json = (await res.json()) as { number?: unknown; html_url?: unknown };
        if (typeof json.number !== "number" || typeof json.html_url !== "string") {
          return { ok: false, reason: "mint_failed" };
        }
        return {
          ok: true,
          pullRequest: { number: json.number, url: json.html_url, checksUrl: `${json.html_url}/checks` }
        };
      } catch {
        return { ok: false, reason: "mint_failed" };
      }
    }
  };
}

/**
 * Compose several {@link SecretSource}s into one: the first source to yield a non-empty value for a
 * key wins. This is how a GitHub token source is layered alongside the deployment's other secret
 * sources behind the single `createSecretBroker({ source })` seam.
 */
export function composeSecretSources(...sources: readonly SecretSource[]): SecretSource {
  return {
    get: async (key: string): Promise<string | undefined> => {
      for (const source of sources) {
        const value = await source.get(key);
        if (typeof value === "string" && value.length > 0) {
          return value;
        }
      }
      return undefined;
    }
  };
}

// --- helpers ---

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function isStringMap(value: unknown): value is Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return Object.values(value as Record<string, unknown>).every((v) => typeof v === "string");
}

/** Resolve owner/repo from explicit fields or by parsing a github.com remote URL. */
function resolveRepoTarget(input: OpenDraftPullRequestInput): GitHubRepoTarget | undefined {
  if (typeof input.owner === "string" && input.owner.length > 0 && typeof input.repo === "string" && input.repo.length > 0) {
    return { owner: input.owner, repo: input.repo };
  }
  if (typeof input.remoteUrl === "string" && input.remoteUrl.length > 0) {
    return parseGitHubRemote(input.remoteUrl);
  }
  return undefined;
}

/** Parse `owner/repo` from an https or ssh github remote URL, tolerating a trailing `.git`. */
export function parseGitHubRemote(remoteUrl: string): GitHubRepoTarget | undefined {
  const match = remoteUrl.match(/github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (match === null || match[1] === undefined || match[2] === undefined) {
    return undefined;
  }
  return { owner: match[1], repo: match[2] };
}

// At the end so that no line above it moves (the docs cite this file by line number).
import { isPathSegment, pathSegment } from "../../path-segment.js";
