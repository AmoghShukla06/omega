import { connect as netConnect } from "node:net";
import { describe, expect, it } from "vitest";
import {
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  generatePkce,
  parseChatGptAccountId,
  refreshTokens,
  runDeviceCodeLogin,
  runOAuthLogin,
  safeStateEqual,
  OAuthError
} from "./oauth-flow.js";
import { CONNECT_OAUTH_PROVIDERS, type ConnectOAuthProviderConfig } from "./providers.js";

// A neutral provider for the generic PKCE flow (dynamic loopback port, no pinned redirect). It is not
// a real vendor: Connect holds no Anthropic OAuth client, and these tests never send a request.
const TEST_PROVIDER: ConnectOAuthProviderConfig = {
  vendor: "anthropic",
  clientId: "omega-test-client",
  authorizeUrl: "https://auth.example.test/oauth/authorize",
  tokenUrl: "https://auth.example.test/oauth/token",
  scopes: ["test:read", "test:write"],
  confidence: "high"
};

/** A fetch stub for the token endpoint that asserts the PKCE/grant params and returns tokens. */
function tokenFetchStub(
  onBody: (params: URLSearchParams) => void,
  response: Record<string, unknown>,
  status = 200
): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    onBody(new URLSearchParams(String(init?.body ?? "")));
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => response,
      text: async () => JSON.stringify(response)
    } as Response;
  }) as unknown as typeof fetch;
}

describe("PKCE + authorize URL", () => {
  it("configures the Anthropic Claude Code OAuth endpoints and code-paste redirect", () => {
    const provider = CONNECT_OAUTH_PROVIDERS.anthropic;
    expect(provider?.clientId).toBe("9d1c250a-e61b-44d9-88ed-5944d1962f5e");
    expect(provider?.authorizeUrl).toBe("https://claude.ai/oauth/authorize");
    expect(provider?.tokenUrl).toBe("https://platform.claude.com/v1/oauth/token");
    expect(provider?.tokenUrlFallback).toBe("https://console.anthropic.com/v1/oauth/token");
    expect(provider?.headlessRedirectUri).toBe("https://console.anthropic.com/oauth/code/callback");
    expect(provider?.headlessExtraAuthorizeParams).toEqual({ code: "true" });
    expect(provider?.headlessMode).toBe("code-paste");
  });

  it("generates an S256 challenge from the verifier and a distinct state", () => {
    const a = generatePkce();
    const b = generatePkce();
    expect(a.verifier).not.toBe(a.challenge);
    expect(a.verifier).not.toBe(b.verifier); // high-entropy, unique per attempt
    expect(a.state).not.toBe(b.state);
    expect(a.challenge.length).toBeGreaterThan(20);
  });

  it("builds an authorize URL with client_id, S256 challenge, redirect, scope, state", () => {
    const pkce = generatePkce();
    const url = new URL(buildAuthorizeUrl(TEST_PROVIDER, "http://127.0.0.1:5599/callback", pkce));
    expect(url.origin + url.pathname).toBe("https://auth.example.test/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(TEST_PROVIDER.clientId);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(pkce.challenge);
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:5599/callback");
    expect(url.searchParams.get("state")).toBe(pkce.state);
    expect(url.searchParams.get("scope")).toBe("test:read test:write");
  });

  it("parseChatGptAccountId extracts the account id from the id_token JWT (and fails closed)", () => {
    const jwt = (claims: Record<string, unknown>): string =>
      `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
    // The nested Codex claim path.
    expect(parseChatGptAccountId(jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_9" } }))).toBe("acct_9");
    // A flat fallback claim.
    expect(parseChatGptAccountId(jwt({ chatgpt_account_id: "acct_flat" }))).toBe("acct_flat");
    // Missing / malformed → undefined (the caller proceeds without the header).
    expect(parseChatGptAccountId(jwt({ sub: "user" }))).toBeUndefined();
    expect(parseChatGptAccountId("not-a-jwt")).toBeUndefined();
    expect(parseChatGptAccountId(undefined)).toBeUndefined();
    expect(parseChatGptAccountId("a.@@@.c")).toBeUndefined();
  });

  it("safeStateEqual is true only for identical states", () => {
    expect(safeStateEqual("abc123", "abc123")).toBe(true);
    expect(safeStateEqual("abc123", "abc124")).toBe(false);
    expect(safeStateEqual("abc", "abcd")).toBe(false);
  });
});

describe("token exchange + refresh", () => {
  it("exchanges code+verifier for tokens and derives an absolute expiry", async () => {
    let seen: URLSearchParams | undefined;
    const fetchImpl = tokenFetchStub(
      (p) => (seen = p),
      { access_token: "sk-ant-oat01-NEWaccess", refresh_token: "sk-ant-ort01-NEWrefresh", expires_in: 3600 }
    );
    const result = await exchangeCodeForTokens({
      provider: TEST_PROVIDER,
      code: "auth-code-xyz",
      verifier: "verifier-abc",
      redirectUri: "http://127.0.0.1:1/callback",
      fetch: fetchImpl,
      now: () => 1_000_000
    });
    // The request carried the PKCE verifier + auth-code grant (not a secret in the assertion).
    expect(seen?.get("grant_type")).toBe("authorization_code");
    expect(seen?.get("code")).toBe("auth-code-xyz");
    expect(seen?.get("code_verifier")).toBe("verifier-abc");
    // Tokens come back wrapped + redacted; expiry is now + expires_in*1000.
    expect(result.accessToken.reveal()).toBe("sk-ant-oat01-NEWaccess");
    expect(result.refreshToken?.reveal()).toBe("sk-ant-ort01-NEWrefresh");
    expect(result.expiresAt).toBe(1_000_000 + 3_600_000);
    expect(JSON.stringify(result)).not.toContain("NEWaccess");
  });

  it("falls back to the provider's legacy token endpoint when the primary endpoint is unavailable", async () => {
    const urls: string[] = [];
    const provider = { ...TEST_PROVIDER, tokenUrl: "https://primary.example.test/token", tokenUrlFallback: "https://fallback.example.test/token" };
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      if (url === provider.tokenUrl) return new Response("missing", { status: 404 });
      return new Response(JSON.stringify({ access_token: "fallback-access", expires_in: 60 }), { status: 200 });
    }) as typeof fetch;
    const result = await exchangeCodeForTokens({ provider, code: "code", verifier: "verifier", redirectUri: "http://127.0.0.1/callback", fetch: fetchImpl, now: () => 0 });
    expect(urls).toEqual([provider.tokenUrl, provider.tokenUrlFallback]);
    expect(result.accessToken.reveal()).toBe("fallback-access");
  });

  it("sends an installed-app client secret on exchange and refresh", async () => {
    const provider = { ...TEST_PROVIDER, clientSecret: "installed-app-secret" };
    let exchange: URLSearchParams | undefined;
    await exchangeCodeForTokens({
      provider,
      code: "code",
      verifier: "verifier",
      redirectUri: "http://127.0.0.1:1/callback",
      fetch: tokenFetchStub((p) => { exchange = p; }, { access_token: "access", expires_in: 60 }),
      now: () => 0
    });
    expect(exchange?.get("client_secret")).toBe("installed-app-secret");
    let refresh: URLSearchParams | undefined;
    await refreshTokens({
      provider,
      refreshToken: "refresh",
      fetch: tokenFetchStub((p) => { refresh = p; }, { access_token: "access", expires_in: 60 }),
      now: () => 0
    });
    expect(refresh?.get("client_secret")).toBe("installed-app-secret");
  });

  it("refresh uses grant_type=refresh_token; a non-OK response throws (session dead, no silent retry)", async () => {
    const ok = tokenFetchStub((p) => expect(p.get("grant_type")).toBe("refresh_token"), {
      access_token: "rotated-access",
      refresh_token: "rotated-refresh",
      expires_in: 3600
    });
    const rotated = await refreshTokens({ provider: TEST_PROVIDER, refreshToken: "old-refresh", fetch: ok, now: () => 0 });
    expect(rotated.accessToken.reveal()).toBe("rotated-access");

    const bad = tokenFetchStub(() => undefined, { error: "invalid_grant" }, 400);
    await expect(
      refreshTokens({ provider: TEST_PROVIDER, refreshToken: "revoked", fetch: bad, now: () => 0 })
    ).rejects.toBeInstanceOf(OAuthError);
  });
});

describe("runOAuthLogin (loopback flow, offline)", () => {
  it("drives the full flow via autoCallback against a mock token server — no real browser/network", async () => {
    let exchanged = false;
    const fetchImpl = tokenFetchStub(
      () => (exchanged = true),
      { access_token: "flow-access-token", refresh_token: "flow-refresh", expires_in: 3600 }
    );
    const result = await runOAuthLogin({
      provider: TEST_PROVIDER,
      fetch: fetchImpl,
      now: () => 500,
      // The mock "browser": echo back the state from the authorize URL with a valid code.
      autoCallback: (authorizeUrl) => {
        const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
        return { code: "mock-auth-code", state };
      }
    });
    expect(exchanged).toBe(true);
    expect(result.accessToken.reveal()).toBe("flow-access-token");
    expect(result.expiresAt).toBe(500 + 3_600_000);
  });

  it("rejects a state mismatch (CSRF guard)", async () => {
    await expect(
      runOAuthLogin({
        provider: TEST_PROVIDER,
        fetch: tokenFetchStub(() => undefined, {}),
        autoCallback: () => ({ code: "c", state: "WRONG-STATE" })
      })
    ).rejects.toThrow(/state mismatch/i);
  });

  it("honors a provider's pinned fixed redirect URI through authorize + token exchange", async () => {
    // The fix for "Redirect URI … is not supported by client": a provider may pin the EXACT redirect
    // its OAuth client is registered with (Codex's http://localhost:1455/auth/callback). Use a free
    // test port so the bind succeeds deterministically.
    const provider = { ...TEST_PROVIDER, redirectUri: "http://127.0.0.1:53117/auth/callback" };
    let exchangeRedirect: string | null = null;
    const fetchImpl = tokenFetchStub(
      (p) => { exchangeRedirect = p.get("redirect_uri"); },
      { access_token: "fixed-redirect-token", expires_in: 3600 }
    );
    let authorizeRedirect: string | null = null;
    const result = await runOAuthLogin({
      provider,
      fetch: fetchImpl,
      now: () => 0,
      autoCallback: (authorizeUrl) => {
        authorizeRedirect = new URL(authorizeUrl).searchParams.get("redirect_uri");
        return { code: "c", state: new URL(authorizeUrl).searchParams.get("state") ?? "" };
      }
    });
    expect(authorizeRedirect).toBe("http://127.0.0.1:53117/auth/callback"); // authorize uses the fixed redirect
    expect(exchangeRedirect).toBe("http://127.0.0.1:53117/auth/callback"); // and so does the token exchange
    expect(result.accessToken.reveal()).toBe("fixed-redirect-token");
  });

  it("binds the EXACT fixed port + callback path and resolves a real loopback callback", async () => {
    const port = 53118;
    const provider = { ...TEST_PROVIDER, redirectUri: `http://127.0.0.1:${port}/auth/callback` };
    const fetchImpl = tokenFetchStub(() => undefined, { access_token: "real-callback-token", expires_in: 3600 });
    const result = await runOAuthLogin({
      provider,
      fetch: fetchImpl,
      now: () => 0,
      timeoutMs: 5000,
      // The "browser": after openBrowser returns (so waitForCallback's listener is attached), hit the
      // EXACT fixed path on the bound port — proving the server bound 53118 and serves /auth/callback.
      openBrowser: (authorizeUrl) => {
        const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
        setTimeout(() => {
          void fetch(`http://127.0.0.1:${port}/auth/callback?code=realcode&state=${encodeURIComponent(state)}`);
        }, 25);
      }
    });
    expect(result.accessToken.reveal()).toBe("real-callback-token");
  });

  it("binds 127.0.0.1 even when the pinned redirect says localhost (fixes the IPv6 ECONNREFUSED)", async () => {
    // Repro of the user's "localhost refused to connect" on the ChatGPT path: the redirect is
    // localhost:<port>/auth/callback (what OpenAI validates), but the loopback server must bind IPv4
    // 127.0.0.1 — binding "localhost" can land on IPv6 ::1 while the browser hits 127.0.0.1.
    const port = 53119;
    const provider = { ...TEST_PROVIDER, redirectUri: `http://localhost:${port}/auth/callback` };
    const fetchImpl = tokenFetchStub(() => undefined, { access_token: "localhost-bind-token", expires_in: 3600 });
    const result = await runOAuthLogin({
      provider,
      fetch: fetchImpl,
      now: () => 0,
      timeoutMs: 5000,
      openBrowser: (authorizeUrl) => {
        // The redirect_uri OpenAI sees is still the registered `localhost` one.
        expect(new URL(authorizeUrl).searchParams.get("redirect_uri")).toBe(`http://localhost:${port}/auth/callback`);
        const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
        // The browser connects to IPv4 127.0.0.1 (where the server is actually bound) and resolves.
        setTimeout(() => {
          void fetch(`http://127.0.0.1:${port}/auth/callback?code=cb&state=${encodeURIComponent(state)}`);
        }, 25);
      }
    });
    expect(result.accessToken.reveal()).toBe("localhost-bind-token");
  });

  it("surfaces a 403 from the token endpoint as an OAuthError carrying the status (OpenAI region gate)", async () => {
    const openai = CONNECT_OAUTH_PROVIDERS.openai!;
    const fetch403 = tokenFetchStub(() => undefined, { error: "unsupported_country_region_territory" }, 403);
    await expect(
      runOAuthLogin({
        provider: openai,
        fetch: fetch403,
        autoCallback: (url) => ({ code: "c", state: new URL(url).searchParams.get("state") ?? "" })
      })
    ).rejects.toMatchObject({ status: 403 });
  });

  it("catches a loopback callback arriving synchronously during openBrowser before openBrowser resolves", async () => {
    const tokens = await runOAuthLogin({
      provider: TEST_PROVIDER,
      openBrowser: async (authUrl) => {
        const parsed = new URL(authUrl);
        const redir = new URL(parsed.searchParams.get("redirect_uri")!);
        redir.searchParams.set("code", "fast-sync-code");
        redir.searchParams.set("state", parsed.searchParams.get("state")!);
        const resp = await fetch(redir.toString());
        expect(resp.status).toBe(200);
      },
      fetch: (async () =>
        new Response(JSON.stringify({ access_token: "fast-access-tok", expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
      timeoutMs: 5000,
    });
    expect(tokens.accessToken.reveal()).toBe("fast-access-tok");
  });

  it("sends Connection: close and destroys idle browser preconnect sockets so CLI exit never hangs", async () => {
    let preconnect: ReturnType<typeof netConnect> | undefined;
    let callbackSock: ReturnType<typeof netConnect> | undefined;
    let preconnectClosed!: Promise<void>;
    let callbackClosed!: Promise<void>;
    let callbackResponse = "";
    try {
      const tokens = await runOAuthLogin({
        provider: TEST_PROVIDER,
        openBrowser: async (authUrl) => {
          const parsed = new URL(authUrl);
          const redir = new URL(parsed.searchParams.get("redirect_uri")!);
          const port = Number(redir.port);
          const state = parsed.searchParams.get("state")!;
          // Simulate a browser opening an idle speculative preconnect socket (no bytes sent)
          // alongside an HTTP/1.1 keep-alive /callback request.
          const pre = netConnect(port, "127.0.0.1");
          preconnect = pre;
          pre.on("error", () => undefined);
          preconnectClosed = new Promise<void>((resolve) => pre.once("close", resolve));
          await new Promise<void>((resolve) => pre.once("connect", resolve));

          const sock = netConnect(port, "127.0.0.1", () => {
            sock.write(
              `GET ${redir.pathname}?code=ka-code&state=${encodeURIComponent(state)} HTTP/1.1\r\n` +
                `Host: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`
            );
          });
          callbackSock = sock;
          sock.on("error", () => undefined);
          callbackClosed = new Promise<void>((resolve) => sock.once("close", resolve));
          sock.on("data", (chunk) => {
            callbackResponse += chunk.toString("utf8");
          });
        },
        fetch: (async () =>
          new Response(JSON.stringify({ access_token: "ka-access-tok", expires_in: 3600 }), {
            status: 200,
            headers: { "content-type": "application/json" }
          })) as typeof fetch,
        timeoutMs: 5000
      });
      expect(tokens.accessToken.reveal()).toBe("ka-access-tok");
      await Promise.all([preconnectClosed, callbackClosed]);
      expect(callbackResponse.toLowerCase()).toContain("connection: close");
      expect(callbackResponse).toContain("Omega is connected.");
    } finally {
      preconnect?.destroy();
      callbackSock?.destroy();
    }
  });

  it("rejects non-loopback redirectUri, host, and redirectHost before binding", async () => {
    for (const badRedirect of [
      "https://attacker.example/steal",
      "http://attacker.example:1455/callback",
      "http://0.0.0.0:1455/callback",
      "https://127.0.0.1:1455/callback",
      "file:///etc/passwd"
    ]) {
      await expect(
        runOAuthLogin({
          provider: { ...TEST_PROVIDER, redirectUri: badRedirect },
          openBrowser: () => {
            throw new Error("browser must not open for invalid redirectUri");
          }
        })
      ).rejects.toThrow(/loopback/i);
    }

    for (const badHost of ["0.0.0.0", "attacker.example", "::"]) {
      await expect(
        runOAuthLogin({
          provider: TEST_PROVIDER,
          host: badHost,
          openBrowser: () => {
            throw new Error("browser must not open for invalid host");
          }
        })
      ).rejects.toThrow(/loopback/i);
    }

    await expect(
      runOAuthLogin({
        provider: { ...TEST_PROVIDER, redirectHost: "attacker.example" as "localhost" },
        openBrowser: () => {
          throw new Error("browser must not open for invalid redirectHost");
        }
      })
    ).rejects.toThrow(/loopback/i);
  });

  it("redacts provider.clientSecret in exchangeCodeForTokens and refreshTokens error bodies", async () => {
    const clientSecret = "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7654";
    const providerWithSecret = { ...TEST_PROVIDER, clientSecret };
    const echoSecretFetch = (async () =>
      new Response(`invalid_client: rejected client_secret=${clientSecret}`, { status: 401 })) as unknown as typeof fetch;

    await expect(
      exchangeCodeForTokens({
        provider: providerWithSecret,
        code: "auth-code-123",
        verifier: "pkce-verifier-456",
        redirectUri: "http://127.0.0.1:1455/callback",
        fetch: echoSecretFetch,
        now: () => 1_700_000_000_000
      })
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes("401") && !msg.includes(clientSecret);
    });

    await expect(
      refreshTokens({
        provider: providerWithSecret,
        refreshToken: "rt-secret-789",
        fetch: echoSecretFetch,
        now: () => 1_700_000_000_000
      })
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes("401") && !msg.includes(clientSecret);
    });
  });

  it("redacts devicePkce.verifier in runDeviceCodeLogin poll error bodies", async () => {
    let capturedVerifier = "";
    const deviceProvider = {
      ...TEST_PROVIDER,
      deviceAuthorizationUrl: "https://example.test/oauth/device/code",
      devicePkce: true,
      headlessMode: "device-code" as const
    };
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/device/code")) {
        return new Response(
          JSON.stringify({
            device_code: "dev-code-abc",
            user_code: "USER-1234",
            verification_uri: "https://example.test/device",
            expires_in: 600,
            interval: 1
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      const rawBody = String(init?.body ?? "");
      capturedVerifier = rawBody.startsWith("{")
        ? String((JSON.parse(rawBody) as { code_verifier?: string }).code_verifier ?? "")
        : (new URLSearchParams(rawBody).get("code_verifier") ?? "");
      return new Response(`server echoed bad verifier: ${capturedVerifier}`, { status: 500 });
    }) as unknown as typeof fetch;

    let thrown: unknown;
    try {
      await runDeviceCodeLogin({
        provider: deviceProvider,
        fetch: fetchImpl,
        pollIntervalMs: 1
      });
    } catch (err) {
      thrown = err;
    }
    expect(capturedVerifier.length).toBeGreaterThan(20);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toContain(capturedVerifier);
  });
});
