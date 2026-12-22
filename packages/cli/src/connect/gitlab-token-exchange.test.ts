import { describe, expect, it } from "vitest";
import { createGitLabOAuthFetch } from "./gitlab-token-exchange.js";

const TOKEN = "gitlab-direct-access-token";

describe("GitLab Duo OAuth gateway exchange", () => {
  it("exchanges the GitLab OAuth token for direct-access credentials and sends the returned headers", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, ...(init !== undefined ? { init } : {}) });
      if (url.endsWith("/api/v4/ai/third_party_agents/direct_access")) {
        return Response.json({
          token: TOKEN,
          headers: { "x-api-key": "must-not-forward", "x-gitlab-feature": "duo" },
        });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;
    const wrapped = createGitLabOAuthFetch({
      tokenManager: {
        getToken: () => "gitlab-oauth-token",
        ensureFresh: async () => undefined,
        refreshOnUnauthorized: async () => false,
      },
      baseFetch: fetchImpl,
      instanceUrl: "https://gitlab.com",
      compatBaseUrl: "https://cloud.gitlab.com/ai/v1/proxy/openai/v1",
    });

    const response = await wrapped(
      "https://cloud.gitlab.com/ai/v1/proxy/openai/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );

    expect(response.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe("https://gitlab.com/api/v4/ai/third_party_agents/direct_access");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      feature_flags: { duo_agent_platform_agentic_chat: true, duo_agent_platform: true },
    });
    const requestHeaders = new Headers(calls[1]?.init?.headers);
    expect(requestHeaders.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(requestHeaders.get("x-gitlab-feature")).toBe("duo");
    expect(requestHeaders.get("x-api-key")).toBeNull();
  });

  it("refreshes the OAuth token and retries direct access after a 401", async () => {
    let directAttempts = 0;
    let refreshes = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/direct_access")) {
        directAttempts += 1;
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === "Bearer old-oauth-token") return new Response("expired", { status: 401 });
        return Response.json({ token: "fresh-direct-token", headers: {} });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;
    const wrapped = createGitLabOAuthFetch({
      tokenManager: {
        getToken: () => (refreshes > 0 ? "new-oauth-token" : "old-oauth-token"),
        ensureFresh: async () => undefined,
        refreshOnUnauthorized: async () => {
          refreshes += 1;
          return true;
        },
      },
      baseFetch: fetchImpl,
      instanceUrl: "https://gitlab.example.test",
      compatBaseUrl: "https://cloud.gitlab.com/ai/v1/proxy/openai/v1",
    });

    await wrapped("https://cloud.gitlab.com/ai/v1/proxy/openai/v1/chat/completions", {
      method: "POST",
      body: "{}",
    });
    expect(directAttempts).toBe(2);
    expect(refreshes).toBe(1);
  });
});
