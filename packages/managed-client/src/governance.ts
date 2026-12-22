// @omega/managed-client - typed organization and workspace governance resources.
//
// This module is fetch-only and structural: it mirrors the public account-governance JSON contracts
// without importing server or core implementation types, so it remains safe in browser bundles.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";

export type OmegaOrganizationRole = "owner" | "admin" | "member";

export interface OmegaOrganizationSettings {
  readonly displayName?: string;
  readonly defaultModel?: string;
  readonly dataRetentionDays?: number;
  readonly requireApproval?: boolean;
  readonly monthlySpendLimitUsd?: number;
}

/** Merge patch for org settings. `null` explicitly clears a stored setting; absence preserves it. */
export interface OmegaOrganizationSettingsPatch {
  readonly displayName?: string | null;
  readonly defaultModel?: string | null;
  readonly dataRetentionDays?: number | null;
  readonly requireApproval?: boolean | null;
  readonly monthlySpendLimitUsd?: number | null;
}

export interface OmegaWorkspaceSettings {
  readonly defaultModel?: string;
  readonly sandboxKind?: "local" | "container";
  readonly requireApproval?: boolean;
}

/** Merge patch for workspace settings. `null` explicitly clears a stored override; absence preserves it. */
export interface OmegaWorkspaceSettingsPatch {
  readonly defaultModel?: string | null;
  readonly sandboxKind?: "local" | "container" | null;
  readonly requireApproval?: boolean | null;
}

export interface OmegaOrganization {
  readonly id: string;
  readonly name: string;
  readonly ownerAccountId: string;
  readonly personal?: boolean;
  readonly settings?: OmegaOrganizationSettings;
  readonly defaultWorkspaceId?: string;
  readonly createdAt: string;
}

export interface OmegaOrganizationMembership {
  readonly orgId: string;
  readonly accountId: string;
  readonly role: OmegaOrganizationRole;
  readonly createdAt: string;
}

export interface OmegaOrganizationMembershipView {
  readonly org: OmegaOrganization;
  readonly role: OmegaOrganizationRole;
}

export interface OmegaWorkspace {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly settings?: OmegaWorkspaceSettings;
  readonly createdAt: string;
}

export interface OmegaWorkspaceRoleGrant {
  readonly workspaceId: string;
  readonly orgId: string;
  readonly accountId: string;
  readonly role: OmegaOrganizationRole;
  readonly createdAt: string;
}

export type OmegaOrganizationInviteStatus = "pending" | "consumed";

/** Retained invite metadata. The opaque acceptance token is intentionally absent. */
export interface OmegaOrganizationInvite {
  readonly id: string;
  readonly orgId: string;
  readonly email: string;
  readonly role: OmegaOrganizationRole;
  readonly invitedByAccountId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly status: OmegaOrganizationInviteStatus;
  readonly consumedAt?: string;
  readonly consumedByAccountId?: string;
}

/** Invite creation returns this one-time credential; invite listing returns only `OmegaOrganizationInvite`. */
export interface OmegaIssuedOrganizationInvite {
  readonly token: string;
  readonly invite: OmegaOrganizationInvite;
}

export interface OmegaOrganizationPlaybook {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly prompt: string;
  readonly agentId?: string;
  readonly createdByAccountId: string;
  readonly createdAt: string;
}

/** Public OIDC registration metadata. Provider client secrets and signing material are never exposed. */
export interface OmegaOrganizationOidcConfig {
  readonly orgId: string;
  readonly providerId: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly createdAt: string;
}

export interface OmegaOrganizationDomain {
  readonly orgId: string;
  readonly domain: string;
  readonly defaultRole: OmegaOrganizationRole;
  readonly autoJoin: boolean;
  readonly createdAt: string;
}

export interface OmegaOrganizationActivityEvent {
  readonly type: string;
  readonly at: string;
  readonly accountId?: string;
  readonly email?: string;
  readonly role?: OmegaOrganizationRole;
  readonly workspaceId?: string;
  readonly workspaceName?: string;
}

export interface OmegaOrganizationSpendSummary {
  readonly orgId: string;
  readonly spentUsd: number;
  readonly limitUsd: number | null;
  readonly remainingUsd: number | null;
  readonly withinLimit: boolean;
}

/** Aggregate, side-effect-free view of conversations selected by the organization's current policy. */
export interface OmegaOrganizationRetentionPreview {
  readonly orgId: string;
  readonly policyDays: number | null;
  readonly strictestPolicyWins: true;
  readonly scanned: number;
  readonly expiresNow: number;
  readonly evaluatedAt: string;
}

/** structured durable proof of a manually requested retention cleanup. */
export interface OmegaOrganizationRetentionReceipt {
  readonly id: string;
  readonly orgId: string;
  readonly actorAccountId: string;
  readonly source: "manual";
  readonly scanned: number;
  readonly purged: number;
  /** Commits to the selected conversation ids without exposing them. */
  readonly selectionHash: string;
  readonly at: string;
  readonly previousReceiptHash?: string;
  readonly receiptHash: string;
}

export interface OmegaOrganizationRetentionStatus {
  readonly orgId: string;
  readonly policyDays: number | null;
  readonly strictestPolicyWins: true;
  readonly automatic: {
    readonly enabled: boolean;
    readonly cadenceHours: 6;
    readonly running: boolean;
    readonly lastCompletedAt?: string;
    readonly lastError?: {
      readonly at: string;
      readonly message: string;
    };
  };
  readonly preview: OmegaOrganizationRetentionPreview;
  readonly recentReceipts: readonly OmegaOrganizationRetentionReceipt[];
}

export interface OmegaOrganizationRetentionRunResult {
  readonly receipt: OmegaOrganizationRetentionReceipt;
  readonly preview: OmegaOrganizationRetentionPreview;
}

/** Manual cleanup is one-shot because `/auth` does not honor generic SDK idempotency keys. */
export type OmegaOrganizationRetentionRunOptions = Omit<
  OmegaRequestOptions,
  "idempotencyKey" | "maxRetries"
> & {
  readonly idempotencyKey?: never;
  readonly maxRetries?: never;
};

export interface OmegaOrganizationExportMember {
  readonly accountId: string;
  readonly email: string;
  readonly role: OmegaOrganizationRole;
  readonly joinedAt: string;
}

export interface OmegaOrganizationExport {
  readonly org: OmegaOrganization;
  readonly members: readonly OmegaOrganizationExportMember[];
  readonly workspaces: readonly OmegaWorkspace[];
  readonly workspaceRoles: readonly OmegaWorkspaceRoleGrant[];
  readonly invites: readonly OmegaOrganizationInvite[];
  readonly exportedAt: string;
  /** Unauthenticated SHA-256 integrity checksum of the canonical export body excluding `contentHash`. */
  readonly contentHash: string;
}

export interface OmegaGovernanceAccountProfile {
  readonly id: string;
  readonly email: string;
  readonly createdAt: string;
}

export interface OmegaGovernanceIssuedSession {
  readonly token: string;
  readonly accountId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface OmegaOrganizationSsoSession {
  readonly account: OmegaGovernanceAccountProfile;
  readonly session: OmegaGovernanceIssuedSession;
}

export interface OmegaProvisionOrganizationMembersResult {
  readonly added: readonly string[];
  readonly invited: readonly string[];
  readonly alreadyMember: readonly string[];
  readonly skipped: readonly { readonly email: string; readonly reason: string }[];
}

export interface OmegaRepoPrPolicy {
  readonly draftOnly: boolean;
  readonly requireHumanReview: boolean;
  readonly allowSelfImprove?: boolean;
}

export type OmegaGitHubInstallationGrantStatus = "active" | "suspended" | "deleted";

/** structured durable authority granted by a GitHub App installation to one Omega organization. */
export interface OmegaGitHubInstallationGrantView {
  readonly orgId: string;
  readonly appId: string;
  readonly installationId: string;
  /** GitHub ids are decimal strings so values outside JavaScript's safe integer range remain exact. */
  readonly githubAccountId: string;
  readonly accountLogin: string;
  readonly accountType?: string;
  readonly status: OmegaGitHubInstallationGrantStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** structured connected repository binding. App keys and provider access tokens are never returned. */
export interface OmegaOrganizationRepoConnection {
  readonly id: string;
  readonly orgId: string;
  readonly installationId: string;
  readonly owner: string;
  readonly repo: string;
  /** Positive safe-integer GitHub repository id used as the immutable authorization identity. */
  readonly repositoryId: number;
  readonly baseBranchAllowlist: readonly string[];
  readonly prPolicy: OmegaRepoPrPolicy;
  readonly connectedByAccountId: string;
  readonly createdAt: string;
}

export interface OmegaRepoInstallationRepository {
  /** Positive safe-integer GitHub repository id returned by the provider catalog. */
  readonly id: number;
  readonly owner: string;
  readonly repo: string;
  readonly fullName: string;
  readonly private?: boolean;
  readonly defaultBranch?: string;
}

export interface OmegaRepoInstallation {
  readonly installationId: string;
  readonly accountLogin: string;
  readonly accountType?: string;
  readonly repositories: readonly OmegaRepoInstallationRepository[];
}

export interface OmegaCreateOrganizationRequest {
  readonly name: string;
}

export type OmegaAddOrganizationMemberRequest = Readonly<{ role: OmegaOrganizationRole }> &
  (
    | Readonly<{ email: string; accountId?: string }>
    | Readonly<{ accountId: string; email?: string }>
  );

export interface OmegaOrganizationRoleRequest {
  readonly role: OmegaOrganizationRole;
}

export interface OmegaProvisionOrganizationMembersRequest {
  readonly members: readonly {
    readonly email: string;
    readonly role?: OmegaOrganizationRole;
  }[];
}

export interface OmegaCreateOrganizationInviteRequest {
  readonly email: string;
  readonly role: OmegaOrganizationRole;
  /** Return the one-time token in the response instead of attempting email delivery. */
  readonly manualDelivery?: boolean;
}

/**
 * A re-issue mints a REPLACEMENT one-time token for a live pending invite. The original token is shown
 * once and only its hash is stored, so an admin who loses it has no other way to unblock that person.
 * The previous token is withdrawn before the new one exists — this replaces a credential, never
 * multiplies live ones.
 */
export interface OmegaReissueOrganizationInviteRequest {
  /** Return the token in the response instead of emailing it. Absent means deliver by email as usual. */
  readonly manualDelivery?: boolean;
}

export interface OmegaCreateWorkspaceRequest {
  readonly name: string;
}

export interface OmegaUpdateOrganizationSettingsRequest {
  readonly settings: OmegaOrganizationSettingsPatch;
}

export interface OmegaCreateOrganizationPlaybookRequest {
  readonly name: string;
  readonly prompt: string;
  readonly agentId?: string;
}

/** Playbook creation is one-shot because `/auth` dispatches before generic idempotency handling. */
export type OmegaCreateOrganizationPlaybookOptions = Omit<
  OmegaRequestOptions,
  "idempotencyKey" | "maxRetries"
> & {
  readonly idempotencyKey?: never;
  readonly maxRetries?: never;
};

export interface OmegaSetOrganizationOidcRequest {
  /**
   * Selects a server-configured provider. Pre-release migration: replace issuer/audience/JWKS inputs with
   * `providerId`; client credentials and endpoints are never caller input.
   */
  readonly providerId: string;
}

export interface OmegaOrganizationSsoStart {
  readonly authorizeUrl: string;
  readonly expiresAt: string;
}

/**
 * Programmatic equivalent of the provider's authorization-code callback. Pre-release migration: send the
 * authorization code and server-issued state; raw `idToken` callbacks are no longer accepted.
 */
export interface OmegaCompleteOrganizationSsoRequest {
  readonly code: string;
  readonly state: string;
  /** Authorization-response issuer when the provider advertises RFC 9207 support. */
  readonly iss?: string;
}

/** OIDC state creation/consumption is one-shot and `/auth` does not honor generic idempotency keys. */
export type OmegaOrganizationSsoRequestOptions = Omit<OmegaRequestOptions, "idempotencyKey" | "maxRetries"> & {
  readonly idempotencyKey?: never;
  readonly maxRetries?: never;
};

export interface OmegaClaimOrganizationDomainRequest {
  readonly domain: string;
  readonly defaultRole?: OmegaOrganizationRole;
  readonly autoJoin?: boolean;
}

export interface OmegaConnectOrganizationRepoRequest {
  readonly installationId: string;
  readonly owner: string;
  readonly repo: string;
  /** Positive safe-integer GitHub repository id selected from the installation catalog. */
  readonly repositoryId: number;
  readonly baseBranchAllowlist: readonly string[];
  readonly prPolicy?: OmegaRepoPrPolicy;
}

export interface OmegaUpdateWorkspaceRequest {
  readonly name?: string;
  readonly settings?: OmegaWorkspaceSettingsPatch;
}

export interface OmegaOrganizationsListResult {
  readonly orgs: readonly OmegaOrganizationMembershipView[];
}

export interface OmegaOrganizationMembersResult {
  readonly members: readonly OmegaOrganizationMembership[];
}

export interface OmegaOrganizationInvitesResult {
  readonly invites: readonly OmegaOrganizationInvite[];
}

export interface OmegaOrganizationWorkspacesResult {
  readonly workspaces: readonly OmegaWorkspace[];
}

export interface OmegaOrganizationActivityResult {
  readonly activity: readonly OmegaOrganizationActivityEvent[];
}

export interface OmegaOrganizationPlaybooksResult {
  readonly playbooks: readonly OmegaOrganizationPlaybook[];
}

export interface OmegaOrganizationOidcResult {
  readonly sso: OmegaOrganizationOidcConfig | null;
}

export interface OmegaOrganizationDomainsResult {
  readonly domains: readonly OmegaOrganizationDomain[];
}

export interface OmegaOrganizationGitHubInstallationsResult {
  readonly configured: boolean;
  readonly grants: readonly OmegaGitHubInstallationGrantView[];
}

/** Successful start of the one-time GitHub App installation setup flow. */
export interface OmegaGitHubInstallationSetupStartResult {
  readonly ok: true;
  readonly installUrl: string;
  readonly expiresAt: string;
}

export interface OmegaOrganizationReposResult {
  readonly configured: boolean;
  readonly repos: readonly OmegaOrganizationRepoConnection[];
}

export interface OmegaOrganizationRepoInstallationsResult {
  readonly configured: true;
  readonly installations: readonly OmegaRepoInstallation[];
}

export interface OmegaWorkspaceRolesResult {
  readonly roles: readonly OmegaWorkspaceRoleGrant[];
}

export interface OmegaOkResult {
  readonly ok: true;
}

export const ORGANIZATIONS_CLIENT_SURFACE = {
  organizations: {
    list: { method: "GET", path: "/auth/orgs" },
    create: { method: "POST", path: "/auth/orgs" },
    acceptInvite: { method: "POST", path: "/auth/orgs/invites/accept" },
    get: { method: "GET", path: "/auth/orgs/:id" },
    delete: { method: "DELETE", path: "/auth/orgs/:id" },
    listMembers: { method: "GET", path: "/auth/orgs/:id/members" },
    addMember: { method: "POST", path: "/auth/orgs/:id/members" },
    updateMemberRole: { method: "PATCH", path: "/auth/orgs/:id/members/:accountId" },
    removeMember: { method: "DELETE", path: "/auth/orgs/:id/members/:accountId" },
    provisionMembers: { method: "POST", path: "/auth/orgs/:id/members/provision" },
    listInvites: { method: "GET", path: "/auth/orgs/:id/invites" },
    createInvite: { method: "POST", path: "/auth/orgs/:id/invites" },
    revokeInvite: { method: "DELETE", path: "/auth/orgs/:id/invites/:inviteId" },
    reissueInvite: { method: "POST", path: "/auth/orgs/:id/invites/:inviteId/reissue" },
    listWorkspaces: { method: "GET", path: "/auth/orgs/:id/workspaces" },
    createWorkspace: { method: "POST", path: "/auth/orgs/:id/workspaces" },
    updateSettings: { method: "PATCH", path: "/auth/orgs/:id/settings" },
    getRetentionStatus: { method: "GET", path: "/auth/orgs/:id/retention" },
    previewRetention: { method: "POST", path: "/auth/orgs/:id/retention/preview" },
    runRetention: { method: "POST", path: "/auth/orgs/:id/retention/runs" },
    leave: { method: "POST", path: "/auth/orgs/:id/leave" },
    transferOwnership: { method: "POST", path: "/auth/orgs/:id/transfer" },
    listActivity: { method: "GET", path: "/auth/orgs/:id/activity" },
    getUsage: { method: "GET", path: "/auth/orgs/:id/usage" },
    export: { method: "GET", path: "/auth/orgs/:id/export" },
    listPlaybooks: { method: "GET", path: "/auth/orgs/:id/playbooks" },
    createPlaybook: { method: "POST", path: "/auth/orgs/:id/playbooks" },
    deletePlaybook: { method: "DELETE", path: "/auth/orgs/:id/playbooks/:playbookId" },
    getSso: { method: "GET", path: "/auth/orgs/:id/sso" },
    setSso: { method: "PUT", path: "/auth/orgs/:id/sso" },
    startSso: { method: "GET", path: "/auth/orgs/:id/sso/start" },
    completeSsoBrowser: { method: "GET", path: "/auth/orgs/:id/sso/callback" },
    completeSso: { method: "POST", path: "/auth/orgs/:id/sso/callback" },
    listDomains: { method: "GET", path: "/auth/orgs/:id/domains" },
    claimDomain: { method: "PUT", path: "/auth/orgs/:id/domains" },
    listGitHubInstallations: { method: "GET", path: "/auth/orgs/:id/github/installations" },
    startGitHubInstallation: { method: "POST", path: "/auth/orgs/:id/github/installations" },
    connectRepo: { method: "POST", path: "/auth/orgs/:id/repos:connect" },
    listRepos: { method: "GET", path: "/auth/orgs/:id/repos" },
    listRepoInstallations: { method: "GET", path: "/auth/orgs/:id/repos/installations" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

export const WORKSPACE_GOVERNANCE_CLIENT_SURFACE = {
  workspaceGovernance: {
    listRoles: { method: "GET", path: "/auth/workspaces/:id/roles" },
    setRole: { method: "PUT", path: "/auth/workspaces/:id/roles/:accountId" },
    removeRole: { method: "DELETE", path: "/auth/workspaces/:id/roles/:accountId" },
    updateSettings: { method: "PATCH", path: "/auth/workspaces/:id/settings" },
    delete: { method: "DELETE", path: "/auth/workspaces/:id" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/** Complete account-governance surface, ready to be spread into `OMEGA_CLIENT_SURFACE`. */
export const GOVERNANCE_CLIENT_SURFACE = {
  ...ORGANIZATIONS_CLIENT_SURFACE,
  ...WORKSPACE_GOVERNANCE_CLIENT_SURFACE
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/** Organization membership, provisioning, policy, SSO, domain, playbook, and repository governance. */
export class OmegaOrganizationsResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaOrganizationsListResult>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/auth/orgs", ...overrides(options) });
  }

  create<T = OmegaOrganization>(
    body: OmegaCreateOrganizationRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: "/auth/orgs", body, ...overrides(options) });
  }

  /** The invite credential stays in the request body so it cannot leak through URL logging. */
  acceptInvite<T = { readonly membership: OmegaOrganizationMembership; readonly org: OmegaOrganization }>(
    body: { readonly token: string },
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: "/auth/orgs/invites/accept",
      body,
      ...overrides(options)
    });
  }

  get<T = OmegaOrganization>(orgId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: orgPath(orgId), ...overrides(options) });
  }

  delete<T = OmegaOkResult>(orgId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "DELETE", path: orgPath(orgId), ...overrides(options) });
  }

  listMembers<T = OmegaOrganizationMembersResult>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: orgPath(orgId, "members"), ...overrides(options) });
  }

  addMember<T = OmegaOrganizationMembership>(
    orgId: string,
    body: OmegaAddOrganizationMemberRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: orgPath(orgId, "members"), body, ...overrides(options) });
  }

  updateMemberRole<T = OmegaOrganizationMembership>(
    orgId: string,
    accountId: string,
    body: OmegaOrganizationRoleRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "PATCH",
      path: `${orgPath(orgId, "members")}/${seg(accountId)}`,
      body,
      ...overrides(options)
    });
  }

  removeMember<T = { readonly ok: true; readonly removed: OmegaOrganizationMembership }>(
    orgId: string,
    accountId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `${orgPath(orgId, "members")}/${seg(accountId)}`,
      ...overrides(options)
    });
  }

  provisionMembers<T = OmegaProvisionOrganizationMembersResult>(
    orgId: string,
    body: OmegaProvisionOrganizationMembersRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: orgPath(orgId, "members/provision"),
      body,
      ...overrides(options)
    });
  }

  listInvites<T = OmegaOrganizationInvitesResult>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: orgPath(orgId, "invites"), ...overrides(options) });
  }

  createInvite<T = OmegaIssuedOrganizationInvite>(
    orgId: string,
    body: OmegaCreateOrganizationInviteRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: orgPath(orgId, "invites"), body, ...overrides(options) });
  }

  /** Withdraw a live pending invite. Its token stops resolving at once and the reserved seat is released. */
  revokeInvite<T = { readonly ok: true; readonly invite: OmegaOrganizationInvite }>(
    orgId: string,
    inviteId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `${orgPath(orgId, "invites")}/${seg(inviteId)}`,
      ...overrides(options)
    });
  }

  /** Replace a lost one-time invite token. The old token is withdrawn before the replacement exists. */
  reissueInvite<T = OmegaIssuedOrganizationInvite>(
    orgId: string,
    inviteId: string,
    body?: OmegaReissueOrganizationInviteRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `${orgPath(orgId, "invites")}/${seg(inviteId)}/reissue`,
      ...(body === undefined ? {} : { body }),
      ...overrides(options)
    });
  }

  listWorkspaces<T = OmegaOrganizationWorkspacesResult>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: orgPath(orgId, "workspaces"), ...overrides(options) });
  }

  createWorkspace<T = OmegaWorkspace>(
    orgId: string,
    body: OmegaCreateWorkspaceRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: orgPath(orgId, "workspaces"), body, ...overrides(options) });
  }

  updateSettings<T = OmegaOrganization>(
    orgId: string,
    body: OmegaUpdateOrganizationSettingsRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "PATCH", path: orgPath(orgId, "settings"), body, ...overrides(options) });
  }

  getRetentionStatus<T = OmegaOrganizationRetentionStatus>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: orgPath(orgId, "retention"),
      ...overrides(options)
    });
  }

  previewRetention<T = OmegaOrganizationRetentionPreview>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: orgPath(orgId, "retention/preview"),
      ...overrides(options)
    });
  }

  runRetention<T = OmegaOrganizationRetentionRunResult>(
    orgId: string,
    options?: OmegaOrganizationRetentionRunOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: orgPath(orgId, "retention/runs"),
      ...retentionRunOverrides(options),
      maxRetries: 0,
      autoIdempotencyKey: false
    });
  }

  leave<T = OmegaOkResult>(orgId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: orgPath(orgId, "leave"), ...overrides(options) });
  }

  transferOwnership<T = OmegaOkResult>(
    orgId: string,
    targetAccountId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: orgPath(orgId, "transfer"),
      body: { targetAccountId },
      ...overrides(options)
    });
  }

  listActivity<T = OmegaOrganizationActivityResult>(
    orgId: string,
    query: { readonly limit?: number } = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: orgPath(orgId, "activity"),
      query: { limit: query.limit },
      ...overrides(options)
    });
  }

  getUsage<T = OmegaOrganizationSpendSummary>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: orgPath(orgId, "usage"), ...overrides(options) });
  }

  export<T = OmegaOrganizationExport>(orgId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: orgPath(orgId, "export"), ...overrides(options) });
  }

  listPlaybooks<T = OmegaOrganizationPlaybooksResult>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: orgPath(orgId, "playbooks"), ...overrides(options) });
  }

  createPlaybook<T = OmegaOrganizationPlaybook>(
    orgId: string,
    body: OmegaCreateOrganizationPlaybookRequest,
    options?: OmegaCreateOrganizationPlaybookOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: orgPath(orgId, "playbooks"),
      body,
      ...createPlaybookOverrides(options),
      maxRetries: 0,
      autoIdempotencyKey: false
    });
  }

  deletePlaybook<T = OmegaOkResult>(
    orgId: string,
    playbookId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `${orgPath(orgId, "playbooks")}/${seg(playbookId)}`,
      ...overrides(options)
    });
  }

  getSso<T = OmegaOrganizationOidcResult>(orgId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: orgPath(orgId, "sso"), ...overrides(options) });
  }

  setSso<T = OmegaOrganizationOidcConfig>(
    orgId: string,
    body: OmegaSetOrganizationOidcRequest,
    options?: OmegaOrganizationSsoRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "PUT",
      path: orgPath(orgId, "sso"),
      body,
      ...overrides(options),
      maxRetries: 0,
      autoIdempotencyKey: false
    });
  }

  /** Start server-owned OIDC state/nonce/PKCE without attaching an Omega bearer. */
  startSso<T = OmegaOrganizationSsoStart>(
    orgId: string,
    options?: OmegaOrganizationSsoRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: orgPath(orgId, "sso/start"),
      query: { redirect: false },
      auth: false,
      ...overrides(options),
      maxRetries: 0,
      autoIdempotencyKey: false
    });
  }

  /** Complete the provider's query-mode browser callback without attaching an existing Omega bearer. */
  completeSsoBrowser<T = OmegaOrganizationSsoSession>(
    orgId: string,
    query: OmegaCompleteOrganizationSsoRequest,
    options?: OmegaOrganizationSsoRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: orgPath(orgId, "sso/callback"),
      query: {
        code: query.code,
        state: query.state,
        ...(query.iss === undefined ? {} : { iss: query.iss })
      },
      auth: false,
      ...overrides(options),
      maxRetries: 0,
      autoIdempotencyKey: false
    });
  }

  /** Complete an authorization-code callback without attaching an existing Omega bearer. */
  completeSso<T = OmegaOrganizationSsoSession>(
    orgId: string,
    body: OmegaCompleteOrganizationSsoRequest,
    options?: OmegaOrganizationSsoRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: orgPath(orgId, "sso/callback"),
      body,
      auth: false,
      ...overrides(options),
      maxRetries: 0,
      autoIdempotencyKey: false
    });
  }

  listDomains<T = OmegaOrganizationDomainsResult>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: orgPath(orgId, "domains"), ...overrides(options) });
  }

  claimDomain<T = OmegaOrganizationDomain>(
    orgId: string,
    body: OmegaClaimOrganizationDomainRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "PUT", path: orgPath(orgId, "domains"), body, ...overrides(options) });
  }

  listGitHubInstallations<T = OmegaOrganizationGitHubInstallationsResult>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: orgPath(orgId, "github/installations"),
      ...overrides(options)
    });
  }

  startGitHubInstallation<T = OmegaGitHubInstallationSetupStartResult>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: orgPath(orgId, "github/installations"),
      ...overrides(options)
    });
  }

  connectRepo<T = { readonly connection: OmegaOrganizationRepoConnection }>(
    orgId: string,
    body: OmegaConnectOrganizationRepoRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: orgPath(orgId, "repos:connect"),
      body,
      ...overrides(options)
    });
  }

  listRepos<T = OmegaOrganizationReposResult>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: orgPath(orgId, "repos"), ...overrides(options) });
  }

  listRepoInstallations<T = OmegaOrganizationRepoInstallationsResult>(
    orgId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: orgPath(orgId, "repos/installations"),
      ...overrides(options)
    });
  }
}

/** Per-workspace role grants, settings, and lifecycle governance. */
export class OmegaWorkspaceGovernanceResource {
  constructor(private readonly t: OmegaTransport) {}

  listRoles<T = OmegaWorkspaceRolesResult>(
    workspaceId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: workspacePath(workspaceId, "roles"),
      ...overrides(options)
    });
  }

  setRole<T = OmegaWorkspaceRoleGrant>(
    workspaceId: string,
    accountId: string,
    body: OmegaOrganizationRoleRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "PUT",
      path: `${workspacePath(workspaceId, "roles")}/${seg(accountId)}`,
      body,
      ...overrides(options)
    });
  }

  removeRole<T = OmegaOkResult>(
    workspaceId: string,
    accountId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `${workspacePath(workspaceId, "roles")}/${seg(accountId)}`,
      ...overrides(options)
    });
  }

  updateSettings<T = OmegaWorkspace>(
    workspaceId: string,
    body: OmegaUpdateWorkspaceRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "PATCH",
      path: workspacePath(workspaceId, "settings"),
      body,
      ...overrides(options)
    });
  }

  delete<T = OmegaOkResult>(workspaceId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "DELETE", path: workspacePath(workspaceId), ...overrides(options) });
  }
}

function orgPath(orgId: string, suffix?: string): string {
  const base = `/auth/orgs/${seg(orgId)}`;
  return suffix === undefined ? base : `${base}/${suffix}`;
}

function workspacePath(workspaceId: string, suffix?: string): string {
  const base = `/auth/workspaces/${seg(workspaceId)}`;
  return suffix === undefined ? base : `${base}/${suffix}`;
}

function seg(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === "." || trimmed === "..") {
    throw new Error(`Invalid path segment: ${JSON.stringify(value)}.`);
  }
  return encodeURIComponent(value);
}

function overrides(options?: OmegaRequestOptions): Record<string, unknown> {
  if (options === undefined) return {};
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}

function createPlaybookOverrides(options?: OmegaCreateOrganizationPlaybookOptions): Record<string, unknown> {
  if (options === undefined) return {};
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}

function retentionRunOverrides(options?: OmegaOrganizationRetentionRunOptions): Record<string, unknown> {
  if (options === undefined) return {};
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}
