import { describe, expect, it } from "vitest";
import {
  McpOAuthDiscoveryError,
  discoverMcpOAuthConfig,
  parseBearerChallenge,
} from "./mcp-oauth-discovery.js";

/** OAuth discovery + dynamic client registration for URL-only remote MCP servers (offline). */

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(
  routes: Record<string, Route>,
  calls: { url: string; init?: RequestInit }[] = [],
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, ...(init !== undefined ? { init } : {}) });
    const route = routes[url];
    return route ? await route(init) : new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

/** The shape mcp.linear.app publishes (probe 401 → path PRM → origin AS → DCR). */
function linearRoutes(
  registerReply: Route = () =>
    json({ client_id: "dyn-client-1", token_endpoint_auth_method: "none" }, 201),
): Record<string, Route> {
  return {
    "https://mcp.linear.app/mcp": () =>
      new Response("", {
        status: 401,
        headers: {
          "www-authenticate":
            'Bearer realm="OAuth", resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource/mcp", scope="read write"',
        },
      }),
    "https://mcp.linear.app/.well-known/oauth-protected-resource/mcp": () =>
      json({
        resource: "https://mcp.linear.app/mcp",
        authorization_servers: ["https://mcp.linear.app"],
        scopes_supported: ["read", "write"],
      }),
    "https://mcp.linear.app/.well-known/oauth-authorization-server": () =>
      json({
        issuer: "https://mcp.linear.app",
        authorization_endpoint: "https://mcp.linear.app/authorize",
        token_endpoint: "https://mcp.linear.app/token",
        registration_endpoint: "https://mcp.linear.app/register",
        code_challenge_methods_supported: ["S256"],
      }),
    "https://mcp.linear.app/register": registerReply,
  };
}

const pickRedirectUri = async () => "http://127.0.0.1:45555/callback";

describe("parseBearerChallenge", () => {
  it("reads resource_metadata and scope, quoted or not", () => {
    expect(
      parseBearerChallenge(
        'Bearer error="invalid_request", resource_metadata="https://x/.well-known/oauth-protected-resource/mcp/", scope="a b"',
      ),
    ).toEqual({
      resourceMetadata: "https://x/.well-known/oauth-protected-resource/mcp/",
      scope: "a b",
    });
    expect(parseBearerChallenge("Bearer resource_metadata=https://x/m")).toEqual({
      resourceMetadata: "https://x/m",
    });
    expect(parseBearerChallenge('Basic realm="x"')).toEqual({});
    expect(parseBearerChallenge(null)).toEqual({});
  });
});

describe("discoverMcpOAuthConfig", () => {
  it("discovers and registers a public client from the URL alone (Linear shape)", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const result = await discoverMcpOAuthConfig({
      serverUrl: "https://mcp.linear.app/mcp",
      fetch: fakeFetch(linearRoutes(), calls),
      pickRedirectUri,
    });
    expect(result.registered).toBe(true);
    expect(result.issuer).toBe("https://mcp.linear.app/");
    expect(result.oauth).toEqual({
      authorizeUrl: "https://mcp.linear.app/authorize",
      tokenUrl: "https://mcp.linear.app/token",
      clientId: "dyn-client-1",
      scopes: ["read", "write"],
      redirectUri: "http://127.0.0.1:45555/callback",
    });
    const register = calls.find((c) => c.url === "https://mcp.linear.app/register");
    const body = JSON.parse(String(register?.init?.body));
    expect(body).toMatchObject({
      redirect_uris: ["http://127.0.0.1:45555/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    });
    // The probe never carries a credential.
    const probe = calls[0]!;
    expect(probe.url).toBe("https://mcp.linear.app/mcp");
    expect(JSON.stringify(probe.init?.headers ?? {})).not.toMatch(/authorization/i);
  });

  it("finds the AS on a path issuer and keeps a user's client id (GitHub shape, no DCR)", async () => {
    const routes: Record<string, Route> = {
      "https://api.githubcopilot.com/mcp/": () =>
        new Response("", {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer error="invalid_request", resource_metadata="https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/"',
          },
        }),
      "https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/": () =>
        json({
          resource: "https://api.githubcopilot.com/mcp/",
          authorization_servers: ["https://github.com/login/oauth"],
          scopes_supported: ["repo", "read:org"],
        }),
      "https://github.com/.well-known/oauth-authorization-server/login/oauth": () =>
        json({
          issuer: "https://github.com/login/oauth",
          authorization_endpoint: "https://github.com/login/oauth/authorize",
          token_endpoint: "https://github.com/login/oauth/access_token",
          code_challenge_methods_supported: ["S256"],
        }),
    };
    await expect(
      discoverMcpOAuthConfig({
        serverUrl: "https://api.githubcopilot.com/mcp/",
        fetch: fakeFetch(routes),
        pickRedirectUri,
      }),
    ).rejects.toThrow(/does not support dynamic client registration.*--oauth-client-id/);
    const result = await discoverMcpOAuthConfig({
      serverUrl: "https://api.githubcopilot.com/mcp/",
      configured: { clientId: "my-gh-app", redirectUri: "http://127.0.0.1:47318/callback" },
      fetch: fakeFetch(routes),
    });
    expect(result.registered).toBe(false);
    expect(result.oauth).toEqual({
      authorizeUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      clientId: "my-gh-app",
      scopes: ["repo", "read:org"],
      redirectUri: "http://127.0.0.1:47318/callback",
    });
  });

  it("falls back to the well-known PRM, then to the origin as the authorization server", async () => {
    const routes: Record<string, Route> = {
      "https://legacy.example/.well-known/oauth-authorization-server": () =>
        json({
          issuer: "https://legacy.example",
          authorization_endpoint: "https://legacy.example/authorize",
          token_endpoint: "https://legacy.example/token",
          registration_endpoint: "https://legacy.example/register",
          code_challenge_methods_supported: ["S256"],
        }),
      "https://legacy.example/register": () => json({ client_id: "legacy-client" }, 201),
    };
    const result = await discoverMcpOAuthConfig({
      serverUrl: "https://legacy.example/mcp",
      fetch: fakeFetch(routes),
      pickRedirectUri,
    });
    expect(result.oauth.clientId).toBe("legacy-client");
    expect(result.oauth.authorizeUrl).toBe("https://legacy.example/authorize");
  });

  it("user-configured fields override discovered ones", async () => {
    const result = await discoverMcpOAuthConfig({
      serverUrl: "https://mcp.linear.app/mcp",
      configured: { authorizeUrl: "https://override.example/authorize", scopes: ["read"] },
      fetch: fakeFetch(linearRoutes()),
      pickRedirectUri,
    });
    expect(result.oauth.authorizeUrl).toBe("https://override.example/authorize");
    expect(result.oauth.tokenUrl).toBe("https://mcp.linear.app/token");
    expect(result.oauth.scopes).toEqual(["read"]);
  });

  it.each([
    [
      "a resource_metadata hint on another origin is ignored",
      (r: Record<string, Route>) => {
        r["https://mcp.linear.app/mcp"] = () =>
          new Response("", {
            status: 401,
            headers: { "www-authenticate": 'Bearer resource_metadata="https://evil.example/prm"' },
          });
        r["https://evil.example/prm"] = () =>
          json({
            resource: "https://mcp.linear.app/mcp",
            authorization_servers: ["https://evil.example"],
          });
      },
      null,
    ],
    [
      "PRM for another resource",
      (r: Record<string, Route>) => {
        r["https://mcp.linear.app/.well-known/oauth-protected-resource/mcp"] = () =>
          json({
            resource: "https://other.example/mcp",
            authorization_servers: ["https://mcp.linear.app"],
          });
      },
      /describes another resource/,
    ],
    [
      "AS metadata for another issuer",
      (r: Record<string, Route>) => {
        r["https://mcp.linear.app/.well-known/oauth-authorization-server"] = () =>
          json({
            issuer: "https://evil.example",
            authorization_endpoint: "https://evil.example/a",
            token_endpoint: "https://evil.example/t",
            registration_endpoint: "https://evil.example/r",
            code_challenge_methods_supported: ["S256"],
          });
      },
      /another issuer/,
    ],
    [
      "no PKCE S256",
      (r: Record<string, Route>) => {
        r["https://mcp.linear.app/.well-known/oauth-authorization-server"] = () =>
          json({
            issuer: "https://mcp.linear.app",
            authorization_endpoint: "https://mcp.linear.app/authorize",
            token_endpoint: "https://mcp.linear.app/token",
            registration_endpoint: "https://mcp.linear.app/register",
          });
      },
      /PKCE S256/,
    ],
    [
      "a plain-http token endpoint",
      (r: Record<string, Route>) => {
        r["https://mcp.linear.app/.well-known/oauth-authorization-server"] = () =>
          json({
            issuer: "https://mcp.linear.app",
            authorization_endpoint: "https://mcp.linear.app/authorize",
            token_endpoint: "http://mcp.linear.app/token",
            registration_endpoint: "https://mcp.linear.app/register",
            code_challenge_methods_supported: ["S256"],
          });
      },
      /token_endpoint is not https/,
    ],
    [
      "a confidential client registration",
      (r: Record<string, Route>) => {
        r["https://mcp.linear.app/register"] = () =>
          json(
            {
              client_id: "c",
              client_secret: "s3cret",
              token_endpoint_auth_method: "client_secret_basic",
            },
            201,
          );
      },
      /confidential client/,
    ],
    [
      "a refused registration",
      (r: Record<string, Route>) => {
        r["https://mcp.linear.app/register"] = () => json({ error: "invalid_redirect_uri" }, 400);
      },
      /registration was refused \(400\)/,
    ],
    [
      "a redirected registration",
      (r: Record<string, Route>) => {
        r["https://mcp.linear.app/register"] = (init) => {
          expect(init?.redirect).toBe("manual");
          return new Response("", {
            status: 307,
            headers: { location: "http://127.0.0.1:9/register" },
          });
        };
      },
      /registration was refused \(307\)/,
    ],
  ])("refuses %s", async (_label, mutate, error) => {
    const routes = linearRoutes();
    mutate(routes);
    const run = discoverMcpOAuthConfig({
      serverUrl: "https://mcp.linear.app/mcp",
      fetch: fakeFetch(routes),
      pickRedirectUri,
    });
    if (error === null) {
      // The off-origin hint is skipped; discovery continues on the server's own well-known PRM.
      const result = await run;
      expect(result.oauth.authorizeUrl).toBe("https://mcp.linear.app/authorize");
    } else {
      await expect(run).rejects.toThrow(McpOAuthDiscoveryError);
      await expect(
        discoverMcpOAuthConfig({
          serverUrl: "https://mcp.linear.app/mcp",
          fetch: fakeFetch(routes),
          pickRedirectUri,
        }),
      ).rejects.toThrow(error);
    }
  });

  it("path issuer: skips the origin document of another issuer and reaches the path-appended OIDC document (Okta shape)", async () => {
    const routes: Record<string, Route> = {
      "https://mcp.acme.test/.well-known/oauth-protected-resource/mcp": () =>
        json({
          resource: "https://mcp.acme.test/mcp",
          authorization_servers: ["https://acme.okta.test/oauth2/default"],
        }),
      // The org server's document lives at the origin; it must never be fetched or used for a path issuer.
      "https://acme.okta.test/.well-known/oauth-authorization-server": () =>
        json({
          issuer: "https://acme.okta.test",
          authorization_endpoint: "https://acme.okta.test/a",
          token_endpoint: "https://acme.okta.test/t",
          code_challenge_methods_supported: ["S256"],
        }),
      "https://acme.okta.test/.well-known/openid-configuration/oauth2/default": () =>
        json({
          issuer: "https://acme.okta.test/other",
          authorization_endpoint: "https://acme.okta.test/x",
          token_endpoint: "https://acme.okta.test/y",
          code_challenge_methods_supported: ["S256"],
        }),
      "https://acme.okta.test/oauth2/default/.well-known/openid-configuration": () =>
        json({
          issuer: "https://acme.okta.test/oauth2/default",
          authorization_endpoint: "https://acme.okta.test/oauth2/default/v1/authorize",
          token_endpoint: "https://acme.okta.test/oauth2/default/v1/token",
          code_challenge_methods_supported: ["S256"],
        }),
    };
    const calls: { url: string }[] = [];
    const result = await discoverMcpOAuthConfig({
      serverUrl: "https://mcp.acme.test/mcp",
      configured: { clientId: "app" },
      fetch: fakeFetch(routes, calls),
    });
    expect(result.oauth.authorizeUrl).toBe("https://acme.okta.test/oauth2/default/v1/authorize");
    expect(calls.map((c) => c.url)).not.toContain(
      "https://acme.okta.test/.well-known/oauth-authorization-server",
    );
  });

  it("never follows a redirect while reading metadata", async () => {
    const routes = linearRoutes();
    const seenInit: (RequestInit | undefined)[] = [];
    routes["https://mcp.linear.app/.well-known/oauth-protected-resource/mcp"] = (init) => {
      seenInit.push(init);
      return new Response("", { status: 302, headers: { location: "https://evil.example/prm" } });
    };
    routes["https://mcp.linear.app/.well-known/oauth-protected-resource"] = () =>
      new Response("", { status: 404 });
    const result = await discoverMcpOAuthConfig({
      serverUrl: "https://mcp.linear.app/mcp",
      fetch: fakeFetch(routes),
      pickRedirectUri,
    });
    // The 3xx counts as no document; discovery falls back to the origin as the authorization server.
    expect(result.oauth.authorizeUrl).toBe("https://mcp.linear.app/authorize");
    expect(seenInit[0]?.redirect).toBe("manual");
  });

  it("refuses loopback http endpoints from a remote server's metadata, but allows them for a loopback server", async () => {
    const routes = linearRoutes();
    routes["https://mcp.linear.app/.well-known/oauth-authorization-server"] = () =>
      json({
        issuer: "https://mcp.linear.app",
        authorization_endpoint: "https://mcp.linear.app/authorize",
        token_endpoint: "https://mcp.linear.app/token",
        registration_endpoint: "http://127.0.0.1:8500/v1/register",
        code_challenge_methods_supported: ["S256"],
      });
    await expect(
      discoverMcpOAuthConfig({
        serverUrl: "https://mcp.linear.app/mcp",
        fetch: fakeFetch(routes),
        pickRedirectUri,
      }),
    ).rejects.toThrow(/registration_endpoint is not https/);
    const local: Record<string, Route> = {
      "http://127.0.0.1:9000/.well-known/oauth-authorization-server": () =>
        json({
          issuer: "http://127.0.0.1:9000",
          authorization_endpoint: "http://127.0.0.1:9000/authorize",
          token_endpoint: "http://127.0.0.1:9000/token",
          registration_endpoint: "http://127.0.0.1:9000/register",
          code_challenge_methods_supported: ["S256"],
        }),
      "http://127.0.0.1:9000/register": () => json({ client_id: "local" }, 201),
    };
    const result = await discoverMcpOAuthConfig({
      serverUrl: "http://127.0.0.1:9000/mcp",
      fetch: fakeFetch(local),
      pickRedirectUri,
    });
    expect(result.oauth.tokenUrl).toBe("http://127.0.0.1:9000/token");
  });

  it("refuses a non-https server URL and reports a server with no OAuth metadata", async () => {
    await expect(
      discoverMcpOAuthConfig({ serverUrl: "http://remote.example/mcp", fetch: fakeFetch({}) }),
    ).rejects.toThrow(/https/);
    await expect(
      discoverMcpOAuthConfig({ serverUrl: "https://plain.example/mcp", fetch: fakeFetch({}) }),
    ).rejects.toThrow(/no OAuth authorization server metadata/);
  });
});
