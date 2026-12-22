import { describe, expect, it } from "vitest";
import {
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  generatePkce,
  refreshTokens,
} from "./oauth-flow.js";
import { CONNECT_OAUTH_PROVIDERS } from "./providers.js";

const provider = CONNECT_OAUTH_PROVIDERS.anthropic!;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("native Anthropic subscription OAuth", () => {
  it("builds the S256 browser authorize URL and headless code callback parameters", () => {
    const pkce = { verifier: "verifier", challenge: "challenge", state: "state" };
    const url = new URL(
      buildAuthorizeUrl(
        provider,
        provider.headlessRedirectUri!,
        pkce,
        provider.headlessExtraAuthorizeParams,
      ),
    );
    expect(url.origin + url.pathname).toBe("https://claude.ai/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(provider.clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(provider.headlessRedirectUri);
    expect(url.searchParams.get("code_challenge")).toBe("challenge");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe("state");
    expect(url.searchParams.get("code")).toBe("true");
    expect(url.searchParams.get("scope")).toContain("user:inference");
  });

  it("generates PKCE material with a verifier matching its S256 challenge", async () => {
    const pkce = generatePkce();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pkce.verifier));
    const challenge = Buffer.from(digest).toString("base64url");
    expect(pkce.challenge).toBe(challenge);
    expect(pkce.state).not.toBe(pkce.verifier);
  });

  it("exchanges JSON authorization codes at platform and falls back to console", async () => {
    const requests: { url: string; body: Record<string, string> }[] = [];
    const fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, body: JSON.parse(String(init?.body)) as Record<string, string> });
      if (requests.length === 1) return jsonResponse({ error: "not found" }, 404);
      return jsonResponse({
        access_token: "access",
        refresh_token: "refresh",
        expires_in: 3600,
        scope: "user:inference",
      });
    }) as typeof globalThis.fetch;
    const result = await exchangeCodeForTokens({
      provider,
      code: "code",
      verifier: "verifier",
      redirectUri: provider.headlessRedirectUri!,
      state: "state",
      fetch,
      now: () => 1_000,
    });
    expect(requests.map((request) => request.url)).toEqual([
      provider.tokenUrl,
      provider.tokenUrlFallback,
    ]);
    expect(requests[1]?.body).toMatchObject({
      grant_type: "authorization_code",
      code: "code",
      client_id: provider.clientId,
      code_verifier: "verifier",
    });
    expect(result.accessToken.reveal()).toBe("access");
    expect(result.refreshToken?.reveal()).toBe("refresh");
    expect(result.expiresAt).toBe(3_601_000);
  });

  it("refreshes with the rotated refresh token and preserves JSON request construction", async () => {
    let request: { url: string; body: Record<string, string> } | undefined;
    const fetch = (async (input: string | URL, init?: RequestInit) => {
      request = {
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, string>,
      };
      return jsonResponse({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 900,
      });
    }) as typeof globalThis.fetch;
    const result = await refreshTokens({
      provider,
      refreshToken: "old-refresh",
      fetch,
      now: () => 2_000,
    });
    expect(request).toEqual({
      url: provider.tokenUrl,
      body: {
        grant_type: "refresh_token",
        refresh_token: "old-refresh",
        client_id: provider.clientId,
      },
    });
    expect(result.accessToken.reveal()).toBe("new-access");
    expect(result.refreshToken?.reveal()).toBe("new-refresh");
  });
});
