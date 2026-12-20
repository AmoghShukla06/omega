import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loginViaOAuth } from "../auth-command.js";
import {
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  generatePkce,
  refreshTokens,
} from "./oauth-flow.js";
import { CONNECT_OAUTH_PROVIDERS, resolveOAuthProviderConfig } from "./providers.js";
import { OmegaConnectStore } from "./store.js";

const provider = CONNECT_OAUTH_PROVIDERS.gitlab!;

function tokenResponse(access_token: string, refresh_token: string) {
  return Response.json({ access_token, refresh_token, expires_in: 3600 });
}

describe("GitLab Duo OAuth", () => {
  it("builds the pinned PKCE authorize URL and exchanges and refreshes form tokens", async () => {
    const pkce = generatePkce();
    const authorize = new URL(buildAuthorizeUrl(provider, provider.redirectUri!, pkce));
    expect(authorize.origin + authorize.pathname).toBe("https://gitlab.com/oauth/authorize");
    expect(authorize.searchParams.get("client_id")).toBe(provider.clientId);
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:8080/callback");
    expect(authorize.searchParams.get("scope")).toBe("api");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("code_challenge")).toBe(pkce.challenge);

    const bodies: URLSearchParams[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      bodies.push(new URLSearchParams(String(init?.body ?? "")));
      return tokenResponse("gitlab-access", "gitlab-refresh");
    }) as unknown as typeof fetch;
    const exchanged = await exchangeCodeForTokens({
      provider,
      code: "authorization-code",
      verifier: pkce.verifier,
      redirectUri: provider.redirectUri!,
      fetch: fetchImpl,
      now: () => 1000,
    });
    expect(exchanged.accessToken.reveal()).toBe("gitlab-access");
    expect(bodies[0]?.get("client_id")).toBe(provider.clientId);
    expect(bodies[0]?.get("redirect_uri")).toBe(provider.redirectUri);
    expect(bodies[0]?.get("code_verifier")).toBe(pkce.verifier);

    const refreshed = await refreshTokens({
      provider,
      refreshToken: "old-refresh",
      fetch: fetchImpl,
      now: () => 2000,
    });
    expect(refreshed.accessToken.reveal()).toBe("gitlab-access");
    expect(bodies[1]?.get("grant_type")).toBe("refresh_token");
    expect(bodies[1]?.get("refresh_token")).toBe("old-refresh");
  });

  it("supports a self-managed instance with a user-provided public client", () => {
    const config = resolveOAuthProviderConfig("gitlab", {
      env: { GITLAB_INSTANCE_URL: "https://gitlab.example.test" } as NodeJS.ProcessEnv,
      clientId: "self-managed-public-client",
    });
    expect(config?.authorizeUrl).toBe("https://gitlab.example.test/oauth/authorize");
    expect(config?.tokenUrl).toBe("https://gitlab.example.test/oauth/token");
    expect(config?.clientId).toBe("self-managed-public-client");
  });

  it("persists the OAuth credential from the browser flow", async () => {
    const store = new OmegaConnectStore({
      dir: mkdtempSync(path.join(tmpdir(), "omega-gitlab-login-")),
    });
    const fetchImpl = (async (url: string) => {
      expect(url).toBe(provider.tokenUrl);
      return tokenResponse("saved-gitlab-access", "saved-gitlab-refresh");
    }) as unknown as typeof fetch;
    const result = await loginViaOAuth(
      store,
      "gitlab",
      {
        stdout: { write: () => true },
        stderr: { write: () => true },
        fetch: fetchImpl,
        openBrowser: () => {},
        autoCallback: (url) => ({
          code: "browser-code",
          state: new URL(url).searchParams.get("state") ?? "",
        }),
        env: {} as NodeJS.ProcessEnv,
      },
      { acceptSubscriptionTerms: true },
    );
    expect(result).toBe(0);
    const saved = (await store.load()).credentials.gitlab;
    expect(saved?.authMode).toBe("oauth");
    expect(saved?.secret.reveal()).toBe("saved-gitlab-access");
    expect(saved?.refreshToken?.reveal()).toBe("saved-gitlab-refresh");
  });
});
