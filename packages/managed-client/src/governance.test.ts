import { describe, expect, expectTypeOf, it } from "vitest";
import type { OmegaApiPromise, OmegaRequestInit, OmegaTransport } from "./client.js";
import {
  GOVERNANCE_CLIENT_SURFACE,
  OmegaOrganizationsResource,
  OmegaWorkspaceGovernanceResource
} from "./governance.js";
import type {
  OmegaCompleteOrganizationSsoRequest,
  OmegaConnectOrganizationRepoRequest,
  OmegaCreateOrganizationPlaybookOptions,
  OmegaGitHubInstallationGrantView,
  OmegaGitHubInstallationSetupStartResult,
  OmegaOrganization,
  OmegaOrganizationActivityResult,
  OmegaOrganizationExport,
  OmegaOrganizationGitHubInstallationsResult,
  OmegaOrganizationInvite,
  OmegaOrganizationInvitesResult,
  OmegaOrganizationMembership,
  OmegaOrganizationMembersResult,
  OmegaOrganizationOidcConfig,
  OmegaOrganizationOidcResult,
  OmegaOrganizationPlaybooksResult,
  OmegaOrganizationRepoConnection,
  OmegaOrganizationRepoInstallationsResult,
  OmegaOrganizationReposResult,
  OmegaOrganizationRetentionPreview,
  OmegaOrganizationRetentionRunResult,
  OmegaOrganizationRetentionRunOptions,
  OmegaOrganizationRetentionStatus,
  OmegaOrganizationsListResult,
  OmegaOrganizationSettings,
  OmegaOrganizationSettingsPatch,
  OmegaOrganizationSpendSummary,
  OmegaOrganizationSsoSession,
  OmegaOrganizationSsoRequestOptions,
  OmegaOrganizationSsoStart,
  OmegaOrganizationWorkspacesResult,
  OmegaRepoInstallation,
  OmegaRepoInstallationRepository,
  OmegaSetOrganizationOidcRequest,
  OmegaUpdateOrganizationSettingsRequest,
  OmegaUpdateWorkspaceRequest,
  OmegaWorkspace,
  OmegaWorkspaceSettings,
  OmegaWorkspaceSettingsPatch,
  OmegaWorkspaceRoleGrant,
  OmegaWorkspaceRolesResult
} from "./governance.js";

const EXPECTED_ROUTES = [
  ["GET", "/auth/orgs"],
  ["POST", "/auth/orgs"],
  ["POST", "/auth/orgs/invites/accept"],
  ["GET", "/auth/orgs/:id"],
  ["DELETE", "/auth/orgs/:id"],
  ["GET", "/auth/orgs/:id/members"],
  ["POST", "/auth/orgs/:id/members"],
  ["PATCH", "/auth/orgs/:id/members/:accountId"],
  ["DELETE", "/auth/orgs/:id/members/:accountId"],
  ["POST", "/auth/orgs/:id/members/provision"],
  ["GET", "/auth/orgs/:id/invites"],
  ["POST", "/auth/orgs/:id/invites"],
  ["DELETE", "/auth/orgs/:id/invites/:inviteId"],
  ["POST", "/auth/orgs/:id/invites/:inviteId/reissue"],
  ["GET", "/auth/orgs/:id/workspaces"],
  ["POST", "/auth/orgs/:id/workspaces"],
  ["PATCH", "/auth/orgs/:id/settings"],
  ["GET", "/auth/orgs/:id/retention"],
  ["POST", "/auth/orgs/:id/retention/preview"],
  ["POST", "/auth/orgs/:id/retention/runs"],
  ["POST", "/auth/orgs/:id/leave"],
  ["POST", "/auth/orgs/:id/transfer"],
  ["GET", "/auth/orgs/:id/activity"],
  ["GET", "/auth/orgs/:id/usage"],
  ["GET", "/auth/orgs/:id/export"],
  ["GET", "/auth/orgs/:id/playbooks"],
  ["POST", "/auth/orgs/:id/playbooks"],
  ["DELETE", "/auth/orgs/:id/playbooks/:playbookId"],
  ["GET", "/auth/orgs/:id/sso"],
  ["PUT", "/auth/orgs/:id/sso"],
  ["GET", "/auth/orgs/:id/sso/start"],
  ["GET", "/auth/orgs/:id/sso/callback"],
  ["POST", "/auth/orgs/:id/sso/callback"],
  ["GET", "/auth/orgs/:id/domains"],
  ["PUT", "/auth/orgs/:id/domains"],
  ["GET", "/auth/orgs/:id/github/installations"],
  ["POST", "/auth/orgs/:id/github/installations"],
  ["POST", "/auth/orgs/:id/repos:connect"],
  ["GET", "/auth/orgs/:id/repos"],
  ["GET", "/auth/orgs/:id/repos/installations"],
  ["GET", "/auth/workspaces/:id/roles"],
  ["PUT", "/auth/workspaces/:id/roles/:accountId"],
  ["DELETE", "/auth/workspaces/:id/roles/:accountId"],
  ["PATCH", "/auth/workspaces/:id/settings"],
  ["DELETE", "/auth/workspaces/:id"]
] as const;

function recordingTransport(result: unknown = { ok: true }): {
  readonly transport: OmegaTransport;
  readonly calls: OmegaRequestInit[];
} {
  const calls: OmegaRequestInit[] = [];
  const transport: OmegaTransport = {
    request<T = unknown>(init: OmegaRequestInit): OmegaApiPromise<T> {
      calls.push(init);
      return Promise.resolve(result as T) as unknown as OmegaApiPromise<T>;
    },
    requestRaw(): Promise<Response> {
      return Promise.resolve(new Response());
    }
  };
  return { transport, calls };
}

describe("managed governance SDK", () => {
  it("locks all 45 organization and workspace-governance operations", () => {
    const actual = Object.values(GOVERNANCE_CLIENT_SURFACE).flatMap((resource) =>
      Object.values(resource).map((route) => [route.method, route.path])
    );

    expect(actual).toEqual(EXPECTED_ROUTES);
    expect(new Set(actual.map(([method, path]) => `${method} ${path}`)).size).toBe(45);
  });

  it("provides strong default result types across every governance area", () => {
    const { transport } = recordingTransport();
    const organizations = new OmegaOrganizationsResource(transport);
    const workspaces = new OmegaWorkspaceGovernanceResource(transport);

    expectTypeOf(organizations.list()).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationsListResult>>();
    expectTypeOf(organizations.create({ name: "Acme" })).toEqualTypeOf<OmegaApiPromise<OmegaOrganization>>();
    expectTypeOf(organizations.listMembers("org")).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationMembersResult>>();
    expectTypeOf(organizations.listInvites("org")).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationInvitesResult>>();
    expectTypeOf(organizations.listWorkspaces("org")).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationWorkspacesResult>>();
    expectTypeOf(organizations.listActivity("org")).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationActivityResult>>();
    expectTypeOf(organizations.getUsage("org")).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationSpendSummary>>();
    expectTypeOf(
      organizations.getRetentionStatus("org")
    ).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationRetentionStatus>>();
    expectTypeOf(
      organizations.previewRetention("org")
    ).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationRetentionPreview>>();
    expectTypeOf(
      organizations.runRetention("org")
    ).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationRetentionRunResult>>();
    expectTypeOf(organizations.export("org")).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationExport>>();
    expectTypeOf(organizations.listPlaybooks("org")).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationPlaybooksResult>>();
    expectTypeOf(organizations.getSso("org")).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationOidcResult>>();
    expectTypeOf(organizations.startSso("org")).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationSsoStart>>();
    expectTypeOf(
      organizations.completeSsoBrowser("org", { code: "provider-code", state: "signed-state" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationSsoSession>>();
    expectTypeOf(
      organizations.completeSso("org", { code: "provider-code", state: "signed-state" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationSsoSession>>();
    expectTypeOf(
      organizations.listGitHubInstallations("org")
    ).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationGitHubInstallationsResult>>();
    expectTypeOf(
      organizations.startGitHubInstallation("org")
    ).toEqualTypeOf<OmegaApiPromise<OmegaGitHubInstallationSetupStartResult>>();
    expectTypeOf(organizations.listRepos("org")).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationReposResult>>();
    expectTypeOf(
      organizations.listRepoInstallations("org")
    ).toEqualTypeOf<OmegaApiPromise<OmegaOrganizationRepoInstallationsResult>>();
    expectTypeOf<OmegaOrganizationRepoConnection["repositoryId"]>().toEqualTypeOf<number>();
    expectTypeOf<OmegaConnectOrganizationRepoRequest["repositoryId"]>().toEqualTypeOf<number>();
    expectTypeOf<OmegaRepoInstallationRepository["id"]>().toEqualTypeOf<number>();
    expectTypeOf<OmegaOrganization["settings"]>().toEqualTypeOf<OmegaOrganizationSettings | undefined>();
    expectTypeOf<OmegaWorkspace["settings"]>().toEqualTypeOf<OmegaWorkspaceSettings | undefined>();
    expectTypeOf(workspaces.listRoles("workspace")).toEqualTypeOf<OmegaApiPromise<OmegaWorkspaceRolesResult>>();
    expectTypeOf(
      workspaces.setRole("workspace", "account", { role: "admin" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaWorkspaceRoleGrant>>();
    expectTypeOf(
      workspaces.updateSettings("workspace", { name: "Production" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaWorkspace>>();
  });

  it("separates non-null read settings from nullable PATCH settings", async () => {
    type OrgReadAllowsNull = null extends OmegaOrganizationSettings["requireApproval"] ? true : false;
    type WorkspaceReadAllowsNull = null extends OmegaWorkspaceSettings["sandboxKind"] ? true : false;
    type OrgPatchAllowsNull = null extends OmegaOrganizationSettingsPatch["monthlySpendLimitUsd"] ? true : false;
    type WorkspacePatchAllowsNull = null extends OmegaWorkspaceSettingsPatch["sandboxKind"] ? true : false;

    expectTypeOf<OrgReadAllowsNull>().toEqualTypeOf<false>();
    expectTypeOf<WorkspaceReadAllowsNull>().toEqualTypeOf<false>();
    expectTypeOf<OrgPatchAllowsNull>().toEqualTypeOf<true>();
    expectTypeOf<WorkspacePatchAllowsNull>().toEqualTypeOf<true>();

    const orgRead = {
      displayName: "Acme",
      defaultModel: "vertex:gemini-3.5-flash",
      dataRetentionDays: 0,
      requireApproval: false,
      monthlySpendLimitUsd: 0
    } satisfies OmegaOrganizationSettings;
    const workspaceRead = {
      defaultModel: "vertex:gemini-3.5-flash",
      sandboxKind: "container",
      requireApproval: false
    } satisfies OmegaWorkspaceSettings;
    const orgPatch = {
      settings: {
        displayName: null,
        defaultModel: null,
        dataRetentionDays: 0,
        requireApproval: false,
        monthlySpendLimitUsd: 0
      }
    } satisfies OmegaUpdateOrganizationSettingsRequest;
    const workspacePatch = {
      name: "Production",
      settings: {
        defaultModel: null,
        sandboxKind: null,
        requireApproval: false
      }
    } satisfies OmegaUpdateWorkspaceRequest;

    expect(orgRead.requireApproval).toBe(false);
    expect(orgRead.dataRetentionDays).toBe(0);
    expect(orgRead.monthlySpendLimitUsd).toBe(0);
    expect(workspaceRead.requireApproval).toBe(false);

    const { transport, calls } = recordingTransport();
    const organizations = new OmegaOrganizationsResource(transport);
    const workspaces = new OmegaWorkspaceGovernanceResource(transport);
    await organizations.updateSettings("org/settings", orgPatch);
    await workspaces.updateSettings("workspace/settings", workspacePatch);

    expect(calls[0]?.body).toEqual(orgPatch);
    expect(calls[1]?.body).toEqual(workspacePatch);

    if (false) {
      // @ts-expect-error Stored org settings never expose null values.
      ({ requireApproval: null }) satisfies OmegaOrganizationSettings;
      // @ts-expect-error Stored workspace settings never expose null values.
      ({ sandboxKind: null }) satisfies OmegaWorkspaceSettings;
    }
  });

  it("executes every facade method on the exact encoded route", async () => {
    const { transport, calls } = recordingTransport();
    const organizations = new OmegaOrganizationsResource(transport);
    const workspaces = new OmegaWorkspaceGovernanceResource(transport);
    const orgId = "org/acme";
    const accountId = "acct owner";
    const workspaceId = "ws/acme";
    const inviteId = "inv/lost token";

    await organizations.list();
    await organizations.create({ name: "Acme" });
    await organizations.acceptInvite({ token: "invite-secret" });
    await organizations.get(orgId);
    await organizations.delete(orgId);
    await organizations.listMembers(orgId);
    await organizations.addMember(orgId, { email: "member@example.test", role: "member" });
    await organizations.updateMemberRole(orgId, accountId, { role: "admin" });
    await organizations.removeMember(orgId, accountId);
    await organizations.provisionMembers(orgId, {
      members: [{ email: "first@example.test" }, { email: "second@example.test", role: "admin" }]
    });
    await organizations.listInvites(orgId);
    await organizations.createInvite(orgId, { email: "invitee@example.test", role: "member" });
    await organizations.revokeInvite(orgId, inviteId);
    await organizations.reissueInvite(orgId, inviteId, { manualDelivery: true });
    await organizations.listWorkspaces(orgId);
    await organizations.createWorkspace(orgId, { name: "Production" });
    await organizations.updateSettings(orgId, { settings: { requireApproval: true } });
    await organizations.getRetentionStatus(orgId);
    await organizations.previewRetention(orgId);
    await organizations.runRetention(orgId);
    await organizations.leave(orgId);
    await organizations.transferOwnership(orgId, accountId);
    await organizations.listActivity(orgId, { limit: 25 });
    await organizations.getUsage(orgId);
    await organizations.export(orgId);
    await organizations.listPlaybooks(orgId);
    await organizations.createPlaybook(orgId, { name: "Deploy", prompt: "Deploy the release" });
    await organizations.deletePlaybook(orgId, "playbook/one");
    await organizations.getSso(orgId);
    await organizations.setSso(orgId, { providerId: "acme" });
    await organizations.startSso(orgId);
    await organizations.completeSsoBrowser(orgId, {
      code: "provider-browser-code-secret",
      state: "signed-browser-state-secret",
      iss: "https://idp.example.test"
    });
    await organizations.completeSso(orgId, {
      code: "provider-code-secret",
      state: "signed-state-secret",
      iss: "https://idp.example.test"
    });
    await organizations.listDomains(orgId);
    await organizations.claimDomain(orgId, { domain: "example.test", defaultRole: "member", autoJoin: true });
    await organizations.listGitHubInstallations(orgId);
    await organizations.startGitHubInstallation(orgId);
    await organizations.connectRepo(orgId, {
      installationId: "42",
      owner: "acme",
      repo: "widgets",
      repositoryId: 7,
      baseBranchAllowlist: ["main"],
      prPolicy: { draftOnly: true, requireHumanReview: true }
    });
    await organizations.listRepos(orgId);
    await organizations.listRepoInstallations(orgId);
    await workspaces.listRoles(workspaceId);
    await workspaces.setRole(workspaceId, accountId, { role: "admin" });
    await workspaces.removeRole(workspaceId, accountId);
    await workspaces.updateSettings(workspaceId, { name: "Production", settings: { sandboxKind: "container" } });
    await workspaces.delete(workspaceId);

    expect(calls.map(({ method, path }) => [method, path])).toEqual([
      ["GET", "/auth/orgs"],
      ["POST", "/auth/orgs"],
      ["POST", "/auth/orgs/invites/accept"],
      ["GET", "/auth/orgs/org%2Facme"],
      ["DELETE", "/auth/orgs/org%2Facme"],
      ["GET", "/auth/orgs/org%2Facme/members"],
      ["POST", "/auth/orgs/org%2Facme/members"],
      ["PATCH", "/auth/orgs/org%2Facme/members/acct%20owner"],
      ["DELETE", "/auth/orgs/org%2Facme/members/acct%20owner"],
      ["POST", "/auth/orgs/org%2Facme/members/provision"],
      ["GET", "/auth/orgs/org%2Facme/invites"],
      ["POST", "/auth/orgs/org%2Facme/invites"],
      ["DELETE", "/auth/orgs/org%2Facme/invites/inv%2Flost%20token"],
      ["POST", "/auth/orgs/org%2Facme/invites/inv%2Flost%20token/reissue"],
      ["GET", "/auth/orgs/org%2Facme/workspaces"],
      ["POST", "/auth/orgs/org%2Facme/workspaces"],
      ["PATCH", "/auth/orgs/org%2Facme/settings"],
      ["GET", "/auth/orgs/org%2Facme/retention"],
      ["POST", "/auth/orgs/org%2Facme/retention/preview"],
      ["POST", "/auth/orgs/org%2Facme/retention/runs"],
      ["POST", "/auth/orgs/org%2Facme/leave"],
      ["POST", "/auth/orgs/org%2Facme/transfer"],
      ["GET", "/auth/orgs/org%2Facme/activity"],
      ["GET", "/auth/orgs/org%2Facme/usage"],
      ["GET", "/auth/orgs/org%2Facme/export"],
      ["GET", "/auth/orgs/org%2Facme/playbooks"],
      ["POST", "/auth/orgs/org%2Facme/playbooks"],
      ["DELETE", "/auth/orgs/org%2Facme/playbooks/playbook%2Fone"],
      ["GET", "/auth/orgs/org%2Facme/sso"],
      ["PUT", "/auth/orgs/org%2Facme/sso"],
      ["GET", "/auth/orgs/org%2Facme/sso/start"],
      ["GET", "/auth/orgs/org%2Facme/sso/callback"],
      ["POST", "/auth/orgs/org%2Facme/sso/callback"],
      ["GET", "/auth/orgs/org%2Facme/domains"],
      ["PUT", "/auth/orgs/org%2Facme/domains"],
      ["GET", "/auth/orgs/org%2Facme/github/installations"],
      ["POST", "/auth/orgs/org%2Facme/github/installations"],
      ["POST", "/auth/orgs/org%2Facme/repos:connect"],
      ["GET", "/auth/orgs/org%2Facme/repos"],
      ["GET", "/auth/orgs/org%2Facme/repos/installations"],
      ["GET", "/auth/workspaces/ws%2Facme/roles"],
      ["PUT", "/auth/workspaces/ws%2Facme/roles/acct%20owner"],
      ["DELETE", "/auth/workspaces/ws%2Facme/roles/acct%20owner"],
      ["PATCH", "/auth/workspaces/ws%2Facme/settings"],
      ["DELETE", "/auth/workspaces/ws%2Facme"]
    ]);
    expect(calls[22]?.query).toEqual({ limit: 25 });
    expect(calls[19]).toMatchObject({
      method: "POST",
      path: "/auth/orgs/org%2Facme/retention/runs",
      maxRetries: 0,
      autoIdempotencyKey: false
    });
    expect(calls[30]?.query).toEqual({ redirect: false });
    expect(calls.slice(29, 33).every(({ maxRetries }) => maxRetries === 0)).toBe(true);
    expect(calls.slice(29, 33).every(({ autoIdempotencyKey }) => autoIdempotencyKey === false)).toBe(true);
    expect(calls[31]?.query).toEqual({
      code: "provider-browser-code-secret",
      state: "signed-browser-state-secret",
      iss: "https://idp.example.test"
    });
    expect(calls[35]?.body).toBeUndefined();
    expect(calls[36]?.body).toBeUndefined();
  });

  it("keeps invite and IdP credentials body-only and propagates request options", async () => {
    const { transport, calls } = recordingTransport();
    const organizations = new OmegaOrganizationsResource(transport);
    const workspaces = new OmegaWorkspaceGovernanceResource(transport);
    const signal = new AbortController().signal;
    const options = {
      signal,
      idempotencyKey: "governance-1",
      timeout: 4_000,
      maxRetries: 0,
      headers: { "x-omega-trace": "trace-1" }
    } as const;
    const ssoOptions = {
      signal,
      timeout: 4_000,
      headers: { "x-omega-trace": "trace-1" }
    } as const;

    await organizations.acceptInvite({ token: "invite-token-secret" }, options);
    await organizations.completeSso(
      "org/one",
      { code: "provider-code-secret", state: "provider-state-secret" },
      ssoOptions
    );
    await workspaces.updateSettings("workspace/one", { settings: { requireApproval: true } }, options);

    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/auth/orgs/invites/accept",
      body: { token: "invite-token-secret" },
      signal,
      idempotencyKey: "governance-1",
      timeout: 4_000,
      maxRetries: 0,
      headers: { "x-omega-trace": "trace-1" }
    });
    expect(calls[0]?.query).toBeUndefined();
    expect(calls[0]?.path).not.toContain("invite-token-secret");

    expect(calls[1]).toMatchObject({
      method: "POST",
      path: "/auth/orgs/org%2Fone/sso/callback",
      body: { code: "provider-code-secret", state: "provider-state-secret" },
      auth: false,
      signal,
      timeout: 4_000,
      headers: { "x-omega-trace": "trace-1" },
      maxRetries: 0,
      autoIdempotencyKey: false
    });
    expect(calls[1]?.query).toBeUndefined();
    expect(calls[1]?.path).not.toContain("provider-code-secret");
    expect(calls[1]?.path).not.toContain("provider-state-secret");

    expect(calls[2]).toMatchObject({
      method: "PATCH",
      path: "/auth/workspaces/workspace%2Fone/settings",
      body: { settings: { requireApproval: true } },
      signal,
      idempotencyKey: "governance-1",
      timeout: 4_000,
      maxRetries: 0,
      headers: { "x-omega-trace": "trace-1" }
    });

    type SsoOptions = NonNullable<Parameters<typeof organizations.completeSso>[2]>;
    expectTypeOf<SsoOptions>().toEqualTypeOf<OmegaOrganizationSsoRequestOptions>();
    type RetentionRunOptions = NonNullable<Parameters<typeof organizations.runRetention>[1]>;
    expectTypeOf<RetentionRunOptions>().toEqualTypeOf<OmegaOrganizationRetentionRunOptions>();

    if (false) {
      // @ts-expect-error OIDC callbacks consume one-time state and cannot be retried.
      organizations.completeSso("org/one", { code: "code", state: "state" }, { maxRetries: 1 });
      // @ts-expect-error `/auth` does not honor generic idempotency keys for OIDC state consumption.
      organizations.completeSso("org/one", { code: "code", state: "state" }, { idempotencyKey: "ignored" });
      // @ts-expect-error Manual cleanup cannot be retried after an outcome-ambiguous transport failure.
      organizations.runRetention("org/one", { maxRetries: 1 });
      // @ts-expect-error `/auth` does not honor generic idempotency keys for retention cleanup.
      organizations.runRetention("org/one", { idempotencyKey: "ignored" });
    }
  });

  it("creates playbooks once without transport-level idempotency", async () => {
    const { transport, calls } = recordingTransport();
    const organizations = new OmegaOrganizationsResource(transport);
    const signal = new AbortController().signal;
    const body = { name: "Deploy", prompt: "Deploy the release", agentId: "agent/release" } as const;

    await organizations.createPlaybook("org/acme", body, {
      signal,
      timeout: 4_000,
      headers: { "x-omega-trace": "playbook-create" }
    });

    expect(calls).toEqual([
      {
        method: "POST",
        path: "/auth/orgs/org%2Facme/playbooks",
        body,
        signal,
        timeout: 4_000,
        headers: { "x-omega-trace": "playbook-create" },
        maxRetries: 0,
        autoIdempotencyKey: false
      }
    ]);

    type CreatePlaybookOptions = NonNullable<Parameters<typeof organizations.createPlaybook>[2]>;
    expectTypeOf<CreatePlaybookOptions>().toEqualTypeOf<OmegaCreateOrganizationPlaybookOptions>();

    if (false) {
      // @ts-expect-error Playbook creation cannot send an idempotency key that `/auth` ignores.
      organizations.createPlaybook("org/acme", body, { idempotencyKey: "ignored-key" });
      // @ts-expect-error Playbook creation cannot opt into retries after outcome-ambiguous dispatch.
      organizations.createPlaybook("org/acme", body, { maxRetries: 1 });
    }
  });

  it("keeps retained governance views free of invite and provider secrets", () => {
    type InviteHasToken = "token" extends keyof OmegaOrganizationInvite ? true : false;
    type OidcHasClientSecret = "clientSecret" extends keyof OmegaOrganizationOidcConfig ? true : false;
    type RepoHasAccessToken = "accessToken" extends keyof OmegaOrganizationRepoConnection ? true : false;
    type InstallationHasProviderToken = "providerToken" extends keyof OmegaRepoInstallation ? true : false;
    type GrantHasPrivateKey = "privateKeyPem" extends keyof OmegaGitHubInstallationGrantView ? true : false;
    type GrantHasAccessToken = "accessToken" extends keyof OmegaGitHubInstallationGrantView ? true : false;
    type GrantHasProviderToken = "providerToken" extends keyof OmegaGitHubInstallationGrantView ? true : false;
    type SetupHasState = "state" extends keyof OmegaGitHubInstallationSetupStartResult ? true : false;
    type SetupHasPrivateKey = "privateKeyPem" extends keyof OmegaGitHubInstallationSetupStartResult ? true : false;
    type ExportInviteHasTokenHash = "tokenHash" extends keyof OmegaOrganizationExport["invites"][number] ? true : false;
    type SetSsoHasIssuer = "issuer" extends keyof OmegaSetOrganizationOidcRequest ? true : false;
    type SetSsoHasJwks = "jwksUri" extends keyof OmegaSetOrganizationOidcRequest ? true : false;
    type CallbackHasIdToken = "idToken" extends keyof OmegaCompleteOrganizationSsoRequest ? true : false;
    type CallbackHasRawIdToken = "id_token" extends keyof OmegaCompleteOrganizationSsoRequest ? true : false;

    expectTypeOf<InviteHasToken>().toEqualTypeOf<false>();
    expectTypeOf<OidcHasClientSecret>().toEqualTypeOf<false>();
    expectTypeOf<RepoHasAccessToken>().toEqualTypeOf<false>();
    expectTypeOf<InstallationHasProviderToken>().toEqualTypeOf<false>();
    expectTypeOf<GrantHasPrivateKey>().toEqualTypeOf<false>();
    expectTypeOf<GrantHasAccessToken>().toEqualTypeOf<false>();
    expectTypeOf<GrantHasProviderToken>().toEqualTypeOf<false>();
    expectTypeOf<SetupHasState>().toEqualTypeOf<false>();
    expectTypeOf<SetupHasPrivateKey>().toEqualTypeOf<false>();
    expectTypeOf<ExportInviteHasTokenHash>().toEqualTypeOf<false>();
    expectTypeOf<SetSsoHasIssuer>().toEqualTypeOf<false>();
    expectTypeOf<SetSsoHasJwks>().toEqualTypeOf<false>();
    expectTypeOf<CallbackHasIdToken>().toEqualTypeOf<false>();
    expectTypeOf<CallbackHasRawIdToken>().toEqualTypeOf<false>();

    const invite: OmegaOrganizationInvite = {
      id: "invite-1",
      orgId: "org-1",
      email: "member@example.test",
      role: "member",
      invitedByAccountId: "account-1",
      createdAt: "2026-07-10T00:00:00.000Z",
      expiresAt: "2026-07-11T00:00:00.000Z",
      status: "pending"
    };
    const sso: OmegaOrganizationOidcConfig = {
      orgId: "org-1",
      providerId: "acme",
      issuer: "https://idp.example.test",
      clientId: "omega-client",
      createdAt: "2026-07-10T00:00:00.000Z"
    };
    const membership: OmegaOrganizationMembership = {
      orgId: "org-1",
      accountId: "account-1",
      role: "owner",
      createdAt: "2026-07-10T00:00:00.000Z"
    };
    const grant: OmegaGitHubInstallationGrantView = {
      orgId: "org-1",
      appId: "42",
      installationId: "77",
      githubAccountId: "90071992547409931",
      accountLogin: "acme",
      accountType: "Organization",
      status: "active",
      createdAt: "2026-07-10T00:00:00.000Z",
      updatedAt: "2026-07-10T00:00:00.000Z"
    };
    const setup: OmegaGitHubInstallationSetupStartResult = {
      ok: true,
      installUrl: "https://github.com/apps/omega-agent/installations/new?state=opaque",
      expiresAt: "2026-07-10T00:10:00.000Z"
    };
    const connection = {
      id: "repo-connection-1",
      orgId: "org-1",
      installationId: "77",
      owner: "acme",
      repo: "widgets",
      repositoryId: 12345,
      baseBranchAllowlist: ["main"],
      prPolicy: { draftOnly: true, requireHumanReview: true },
      connectedByAccountId: "account-1",
      createdAt: "2026-07-10T00:00:00.000Z"
    } satisfies OmegaOrganizationRepoConnection;
    const catalogRepository = {
      id: 12345,
      owner: "acme",
      repo: "widgets",
      fullName: "acme/widgets"
    } satisfies OmegaRepoInstallationRepository;

    expect(invite).not.toHaveProperty("token");
    expect(sso).not.toHaveProperty("clientSecret");
    expect(membership).not.toHaveProperty("sessionToken");
    expect(grant).not.toHaveProperty("privateKeyPem");
    expect(grant).not.toHaveProperty("accessToken");
    expect(grant).not.toHaveProperty("providerToken");
    expect(setup).not.toHaveProperty("state");
    expect(setup).not.toHaveProperty("privateKeyPem");
    expect(Number.isSafeInteger(connection.repositoryId) && connection.repositoryId > 0).toBe(true);
    expect(Number.isSafeInteger(catalogRepository.id) && catalogRepository.id > 0).toBe(true);
  });

  it("refuses dot-segment and empty path identifiers without issuing a request", () => {
    const { transport, calls } = recordingTransport();
    const organizations = new OmegaOrganizationsResource(transport);
    const workspaces = new OmegaWorkspaceGovernanceResource(transport);

    for (const bad of [".", "..", " .. ", ""]) {
      expect(() => organizations.removeMember("org-1", bad)).toThrow(/Invalid path segment/);
      expect(() => organizations.updateMemberRole("org-1", bad, { role: "member" })).toThrow(/Invalid path segment/);
      expect(() => organizations.revokeInvite("org-1", bad)).toThrow(/Invalid path segment/);
      expect(() => organizations.get(bad)).toThrow(/Invalid path segment/);
      expect(() => workspaces.delete(bad)).toThrow(/Invalid path segment/);
    }
    expect(calls).toHaveLength(0);
  });
});
