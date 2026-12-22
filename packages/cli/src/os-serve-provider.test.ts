import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { profileConnectStore } from "./chat/profiles.js";
import { OmegaConnectStore } from "./connect/store.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import {
  OS_SERVE_CREDENTIAL_IDENTITY_AUTHORITY_ID,
  OS_SERVE_PROVIDER_IDENTITY_AUTHORITY_ID,
  assertLiveOsServeProviderResolution,
  isLiveOsServeProviderResolution,
  resolveOsServeProvider
} from "./os-serve-provider.js";

function streamingResponsesOk(): Response {
  return new Response(
    [
      'data: {"type":"response.output_text.delta","delta":"ok"}\n\n',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
      "data: [DONE]\n\n"
    ].join(""),
    { headers: { "content-type": "text/event-stream" } }
  );
}

describe("OS daemon provider resolution", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-os-provider-"));
    env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("resolves Vertex without reading a Connect credential", async () => {
    const resolution = await resolveOsServeProvider({ backend: "vertex", env });
    expect(resolution).toEqual({
      ok: true,
      kind: "vertex",
      backend: "vertex",
      providerName: "vertex",
      model: "gemini-3.5-flash",
      identity: {
        provider: {
          providerId: "vertex:gemini-3.5-flash",
          vendor: "vertex",
          model: "gemini-3.5-flash",
          authorityId: OS_SERVE_PROVIDER_IDENTITY_AUTHORITY_ID
        },
        profileBinding: {
          profileName: "default",
          bindingId: "profile:default:provider:vertex",
          credentialSource: "vertex",
          profileCredential: false,
          authorityId: OS_SERVE_CREDENTIAL_IDENTITY_AUTHORITY_ID
        },
        principal: {
          verifiable: false,
          reason: "provider_has_no_profile_credential"
        }
      }
    });
    expect(Object.isFrozen(resolution)).toBe(true);
    expect(isLiveOsServeProviderResolution(resolution)).toBe(true);
    expect(assertLiveOsServeProviderResolution(resolution)).toBe(resolution);

    const archive = structuredClone(resolution);
    expect(isLiveOsServeProviderResolution(archive)).toBe(false);
    expect(() => assertLiveOsServeProviderResolution(archive)).toThrow(
      /not issued by the live named-profile resolver/
    );
  });

  it("never grants live resolver provenance to failures or handcrafted identities", async () => {
    const failed = await resolveOsServeProvider({
      backend: "unsupported-provider",
      env
    });
    expect(failed.ok).toBe(false);
    expect(isLiveOsServeProviderResolution(failed)).toBe(false);

    const forged = {
      ok: true,
      kind: "vertex",
      backend: "vertex",
      providerName: "vertex",
      model: "gemini-3.5-flash",
      identity: {
        provider: {
          providerId: "vertex:gemini-3.5-flash",
          vendor: "vertex",
          model: "gemini-3.5-flash",
          authorityId: OS_SERVE_PROVIDER_IDENTITY_AUTHORITY_ID
        },
        profileBinding: {
          profileName: "default",
          bindingId: "profile:default:provider:vertex",
          credentialSource: "vertex",
          profileCredential: false,
          authorityId: OS_SERVE_CREDENTIAL_IDENTITY_AUTHORITY_ID
        },
        principal: {
          verifiable: false,
          reason: "provider_has_no_profile_credential"
        }
      }
    } as const;
    expect(isLiveOsServeProviderResolution(forged)).toBe(false);
  });

  it("isolates explicit profile A/B credentials and identities", async () => {
    await profileConnectStore(env, "alpha").setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("alpha-access-token", "openai-oauth"),
      refreshToken: new RedactedSecret("alpha-refresh-token", "openai-refresh"),
      source: "login",
      meta: { chatgptAccountId: "acct_alpha" }
    });
    await profileConnectStore(env, "beta").setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("beta-access-token", "openai-oauth"),
      refreshToken: new RedactedSecret("beta-refresh-token", "openai-refresh"),
      source: "login",
      meta: { chatgptAccountId: "acct_beta" }
    });

    const requests: Array<{ readonly url: string; readonly headers: Headers }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), headers: new Headers(init?.headers) });
      return streamingResponsesOk();
    }) as unknown as typeof fetch;
    const alpha = await resolveOsServeProvider({
      backend: "codex",
      model: "gpt-5.5",
      profile: "alpha",
      env,
      fetch: fetchImpl
    });
    const beta = await resolveOsServeProvider({
      backend: "codex",
      model: "gpt-5.5",
      profile: "beta",
      env,
      fetch: fetchImpl
    });

    expect(alpha).toMatchObject({
      ok: true,
      identity: {
        profileBinding: {
          profileName: "alpha",
          bindingId: "profile:alpha:provider:openai",
          credentialSource: "store",
          profileCredential: true
        },
        principal: {
          verifiable: true,
          principalId: "openai-chatgpt-account:acct_alpha"
        }
      }
    });
    expect(beta).toMatchObject({
      ok: true,
      identity: {
        profileBinding: {
          profileName: "beta",
          bindingId: "profile:beta:provider:openai",
          credentialSource: "store",
          profileCredential: true
        },
        principal: {
          verifiable: true,
          principalId: "openai-chatgpt-account:acct_beta"
        }
      }
    });
    const diagnostics = `${JSON.stringify({ alpha, beta })}\n${inspect({ alpha, beta }, { depth: 8 })}`;
    expect(diagnostics).not.toContain("alpha-access-token");
    expect(diagnostics).not.toContain("alpha-refresh-token");
    expect(diagnostics).not.toContain("beta-access-token");
    expect(diagnostics).not.toContain("beta-refresh-token");

    if (!alpha.ok || alpha.kind !== "connect" || !beta.ok || beta.kind !== "connect") {
      throw new Error("expected both named profiles to resolve Connect providers");
    }
    const request = {
      agent: {
        id: "profile-isolation-test",
        name: "Profile isolation test",
        instructions: "Reply.",
        model: "gpt-5.5",
        sandbox: { mode: "none" as const }
      },
      messages: [{ role: "user" as const, content: "Reply with ok." }],
      tools: [],
      modalities: ["text" as const]
    };
    await alpha.provider.generate(request);
    await beta.provider.generate(request);
    expect(requests.map(({ headers }) => headers.get("authorization"))).toEqual([
      "Bearer alpha-access-token",
      "Bearer beta-access-token"
    ]);
    expect(requests.map(({ headers }) => headers.get("chatgpt-account-id"))).toEqual([
      "acct_alpha",
      "acct_beta"
    ]);
  });

  it("does not let the ambient active profile override an explicit profile", async () => {
    await profileConnectStore(env, "alpha").setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("explicit-alpha-token", "openai-oauth"),
      source: "login",
      meta: { chatgptAccountId: "acct_explicit_alpha" }
    });
    await profileConnectStore(env, "beta").setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("ambient-beta-token", "openai-oauth"),
      source: "login",
      meta: { chatgptAccountId: "acct_ambient_beta" }
    });
    const ambientBeta = { ...env, OMEGA_PROFILE: "beta" };

    const explicit = await resolveOsServeProvider({
      backend: "codex",
      model: "gpt-5.5",
      profile: "ALPHA",
      env: ambientBeta
    });
    const legacyAmbient = await resolveOsServeProvider({
      backend: "codex",
      model: "gpt-5.5",
      env: ambientBeta
    });

    expect(explicit).toMatchObject({
      ok: true,
      identity: {
        profileBinding: { profileName: "alpha" },
        principal: { verifiable: true, principalId: "openai-chatgpt-account:acct_explicit_alpha" }
      }
    });
    expect(legacyAmbient).toMatchObject({
      ok: true,
      identity: {
        profileBinding: { profileName: "beta" },
        principal: { verifiable: true, principalId: "openai-chatgpt-account:acct_ambient_beta" }
      }
    });
  });

  it("requires Codex OAuth to carry an exact ChatGPT account binding", async () => {
    const store = new OmegaConnectStore({ dir: home, env });
    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("missing-account-token", "openai-oauth"),
      source: "login"
    });

    const result = await resolveOsServeProvider({ backend: "codex", model: "gpt-5.5", env });
    expect(result).toEqual({
      ok: false,
      reason: "The stored OpenAI OAuth session is missing its ChatGPT account binding. Run `omega login openai` again."
    });
    expect(JSON.stringify(result)).not.toContain("missing-account-token");
  });

  it("requires the account binding when OpenAI is an alias for stored OAuth", async () => {
    const store = new OmegaConnectStore({ dir: home, env });
    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("missing-alias-account-token", "openai-oauth"),
      source: "login"
    });

    const result = await resolveOsServeProvider({ backend: "openai", model: "gpt-5.5", env });
    expect(result).toEqual({
      ok: false,
      reason: "The stored OpenAI OAuth session is missing its ChatGPT account binding. Run `omega login openai` again."
    });
    expect(JSON.stringify(result)).not.toContain("missing-alias-account-token");
  });

  it("keeps account-bound Codex OAuth secret state inside the forwarding provider", async () => {
    const store = new OmegaConnectStore({ dir: home, env });
    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("bound-oauth-token", "openai-oauth"),
      refreshToken: new RedactedSecret("bound-refresh-token", "openai-refresh"),
      source: "login",
      meta: { chatgptAccountId: "acct_bound_daemon" }
    });
    const requests: Array<{ readonly url: string; readonly headers: Headers }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), headers: new Headers(init?.headers) });
      return streamingResponsesOk();
    }) as unknown as typeof fetch;

    const result = await resolveOsServeProvider({ backend: "codex", model: "gpt-5.5", env, fetch: fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== "connect") return;
    expect(result).toMatchObject({
      kind: "connect",
      backend: "codex",
      providerName: "openai",
      model: "gpt-5.5",
      identity: {
        provider: {
          providerId: "gpt-5.5",
          vendor: "openai",
          model: "gpt-5.5",
          authorityId: OS_SERVE_PROVIDER_IDENTITY_AUTHORITY_ID
        },
        profileBinding: {
          profileName: "default",
          bindingId: "profile:default:provider:openai",
          credentialSource: "store",
          profileCredential: true,
          authorityId: OS_SERVE_CREDENTIAL_IDENTITY_AUTHORITY_ID
        },
        principal: {
          verifiable: true,
          principalId: "openai-chatgpt-account:acct_bound_daemon",
          source: "stored-metadata",
          authorityId: OS_SERVE_CREDENTIAL_IDENTITY_AUTHORITY_ID
        }
      }
    });
    expect(result.provider.id).toBe("gpt-5.5");
    expect(result.provider.honorsMaxOutputTokens).toBe(false);

    const diagnostics = `${JSON.stringify(result)}\n${inspect(result, { depth: 8 })}`;
    expect(diagnostics).not.toContain("bound-oauth-token");
    expect(diagnostics).not.toContain("bound-refresh-token");

    await result.provider.generate({
      agent: {
        id: "daemon-provider-test",
        name: "Daemon provider test",
        instructions: "Reply.",
        model: result.provider.id,
        sandbox: { mode: "none" }
      },
      messages: [{ role: "user", content: "Reply with ok." }],
      tools: [],
      modalities: ["text"]
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer bound-oauth-token");
    expect(requests[0]?.headers.get("chatgpt-account-id")).toBe("acct_bound_daemon");
  });

  it("marks an API-key principal unverifiable and resolves an Anthropic OAuth profile, without projecting arbitrary metadata", async () => {
    await profileConnectStore(env, "api-key-profile").setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("stored-api-key-secret", "openai-api-key"),
      source: "manual",
      meta: { principalId: "untrusted-principal-metadata" }
    });
    await profileConnectStore(env, "unknown-oauth-profile").setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("unknown-oauth-token", "anthropic-oauth"),
      source: "login",
      meta: { accountId: "unsupported-account-id", principalId: "unsupported-principal-id" }
    });

    const apiKey = await resolveOsServeProvider({
      backend: "openai",
      model: "gpt-4o",
      profile: "api-key-profile",
      env
    });
    const unknownOAuth = await resolveOsServeProvider({
      backend: "anthropic",
      model: "claude-sonnet-4-6",
      profile: "unknown-oauth-profile",
      env
    });

    expect(apiKey).toMatchObject({
      ok: true,
      identity: {
        profileBinding: { profileCredential: true, credentialSource: "store" },
        principal: { verifiable: false, reason: "principal_metadata_unavailable" }
      }
    });
    // A stored Anthropic subscription OAuth token is a usable credential; its metadata is still not projected.
    expect(unknownOAuth).toMatchObject({ ok: true });
    const diagnostics = `${JSON.stringify({ apiKey, unknownOAuth })}\n${inspect({ apiKey, unknownOAuth }, { depth: 8 })}`;
    expect(diagnostics).not.toContain("stored-api-key-secret");
    expect(diagnostics).not.toContain("unknown-oauth-token");
    expect(diagnostics).not.toContain("untrusted-principal-metadata");
    expect(diagnostics).not.toContain("unsupported-account-id");
    expect(diagnostics).not.toContain("unsupported-principal-id");
  });

  it("marks environment credentials as not profile-bound", async () => {
    const result = await resolveOsServeProvider({
      backend: "openai",
      model: "gpt-4o",
      profile: "role-a",
      env: { ...env, OPENAI_API_KEY: "environment-api-key-secret" }
    });

    expect(result).toMatchObject({
      ok: true,
      identity: {
        profileBinding: {
          profileName: "role-a",
          credentialSource: "env",
          profileCredential: false
        },
        principal: {
          verifiable: false,
          reason: "credential_not_profile_bound"
        }
      }
    });
    const diagnostics = `${JSON.stringify(result)}\n${inspect(result, { depth: 8 })}`;
    expect(diagnostics).not.toContain("environment-api-key-secret");
  });

  it("rejects an unsafe explicit profile instead of falling back to the default store", async () => {
    await new OmegaConnectStore({ dir: home, env }).setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("default-profile-token", "openai-oauth"),
      source: "login",
      meta: { chatgptAccountId: "acct_default" }
    });

    const result = await resolveOsServeProvider({
      backend: "codex",
      model: "gpt-5.5",
      profile: "../default",
      env
    });

    expect(result).toEqual({
      ok: false,
      reason: 'Invalid daemon provider profile "../default". Use letters, digits, "-", or "_" with no path separators.'
    });
    expect(JSON.stringify(result)).not.toContain("default-profile-token");
  });

  it("does not silently use an OpenAI API key for the Codex backend", async () => {
    const result = await resolveOsServeProvider({
      backend: "codex",
      env: { ...env, OPENAI_API_KEY: "api-key-must-not-be-used" }
    });
    expect(result).toEqual({
      ok: false,
      reason: "The codex backend requires a stored OpenAI OAuth credential. Run `omega login openai`; use --backend openai for OPENAI_API_KEY."
    });
    expect(JSON.stringify(result)).not.toContain("api-key-must-not-be-used");
  });
});
