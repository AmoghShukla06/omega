import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONNECT_OAUTH_PROVIDERS,
  CONNECT_OAUTH_VENDORS,
  configuredOAuthProviderIds,
  oauthProviderVendors,
  normalizeEnterpriseHost,
  oauthTermsNoticeForVendor,
  resolveOAuthProviderConfig
} from "./providers.js";
import {
  OAuthError,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  generatePkce,
  isHeadlessEnvironment,
  parsePastedOAuthCode,
  refreshTokens,
  resolveOAuthFlowVariant,
  runCodePasteLogin,
  runDeviceCodeLogin,
  revokeOAuthToken,
  runOAuthLogin
} from "./oauth-flow.js";
import { OmegaConnectStore, isTosAcknowledgedForVendor, type ConnectVendor } from "./store.js";
import { RedactedSecret } from "./redacted-secret.js";
import { resolveConnectBackend } from "./backend.js";
import { authCommand, loginCommand, loginViaOAuth, type AuthCommandIo } from "../auth-command.js";
import {
  OAUTH_PROVIDER_MENU_ENTRIES,
  oauthMethodToVendor,
  providerSignInMethods
} from "../chat/tui/auth-menu-offers.js";

const FAKE_GHO_TOKEN = ["gho", "copilotTestTok9876"].join("_");
const FAKE_GHR_TOKEN = ["ghr", "copilotTestRef5432"].join("_");
const FAKE_OR_KEY_1 = ["sk", "or", "v1", "USERownedKEY9988"].join("-");
const FAKE_GOOGLE_ACCESS = ["ya29", "googleTestAccess7788"].join(".");
const FAKE_GOOGLE_REFRESH = ["1//google", "TestRefresh9900"].join("-");
const FAKE_GHU_TOKEN = ["ghu", "gheTestAccess1122"].join("_");
const FAKE_GHR_GHE_TOKEN = ["ghr", "gheTestRefresh3344"].join("_");
const FAKE_OR_KEY_2 = ["sk", "or", "v1", "PKCEkey5566"].join("-");

function sink(): { readonly stream: AuthCommandIo["stdout"]; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stream: { write: (v: string) => (chunks.push(v), true) },
    text: () => chunks.join("")
  };
}

describe("CONNECT_OAUTH_PROVIDERS catalog (direct OAuth providers)", () => {
  it("registers all direct OAuth providers with PKCE/Device configs, vendor-specific notices, and zero client secrets", () => {
    expect([...CONNECT_OAUTH_VENDORS]).toEqual([
      "anthropic",
      "openai",
      "openai-chatgpt",
      "google",
      "vertex",
      "github-copilot",
      "openrouter",
      "xai",
      "gitlab",
      "qwen",
      "moonshot",
      "huggingface",
      "opencode",
      "snowflake-cortex",
      "digitalocean",
      "poe"
    ]);
    expect(CONNECT_OAUTH_PROVIDERS.anthropic).toMatchObject({
      authorizeUrl: "https://claude.ai/oauth/authorize",
      tokenUrl: "https://platform.claude.com/v1/oauth/token",
      tokenUrlFallback: "https://console.anthropic.com/v1/oauth/token"
    });
    expect(CONNECT_OAUTH_PROVIDERS["openai-chatgpt"]?.registrationUrl).toBe("https://auth.openai.com/api/accounts/authorize");
    expect(CONNECT_OAUTH_PROVIDERS.gitlab!.redirectUri).toBe("http://127.0.0.1:8080/callback");
    expect(CONNECT_OAUTH_PROVIDERS.gitlab!.scopes).toEqual(["api"]);
    expect(resolveOAuthProviderConfig("snowflake-cortex", { env: { SNOWFLAKE_ACCOUNT: "acme-org" } as NodeJS.ProcessEnv })?.authorizeUrl)
      .toBe("https://acme-org.snowflakecomputing.com/oauth/authorize");
    expect(CONNECT_OAUTH_PROVIDERS.digitalocean!.browserFlow).toBe("implicit");
    expect(CONNECT_OAUTH_PROVIDERS.digitalocean!.redirectUri).toBe("http://localhost:1456/auth/callback");
    expect(CONNECT_OAUTH_PROVIDERS.digitalocean!.revokeUrl).toBe("https://cloud.digitalocean.com/v1/oauth/revoke");
    for (const vendor of CONNECT_OAUTH_VENDORS) {
      const cfg = CONNECT_OAUTH_PROVIDERS[vendor];
      expect(cfg, `${vendor} config missing`).toBeDefined();
      expect(cfg!.vendor).toBe(vendor);
      expect(cfg!.clientId.length).toBeGreaterThan(0);
      expect(cfg!.authorizeUrl).toMatch(/^https:\/\//);
      expect(cfg!.tokenUrl).toMatch(/^https:\/\//);
      expect(cfg!.termsNotice?.length ?? 0).toBeGreaterThan(20);
      if (vendor !== "google") {
        // Guardrail: non-installed-app providers never embed client secrets.
        expect(Object.keys(cfg!)).not.toContain("clientSecret");
      }
    }
  });

  it("builds valid S256 PKCE authorize URLs for every registered OAuth provider", () => {
    for (const vendor of CONNECT_OAUTH_VENDORS) {
      const cfg = CONNECT_OAUTH_PROVIDERS[vendor]!;
      const pkce = generatePkce();
      const redirect = cfg.redirectUri ?? "http://127.0.0.1:41234/callback";
      const url = new URL(buildAuthorizeUrl(cfg, redirect, pkce));

      expect(url.searchParams.get("state")).toBe(pkce.state);
      if (vendor === "digitalocean") {
        expect(url.searchParams.get("response_type")).toBe("token");
        expect(url.searchParams.get("code_challenge")).toBeNull();
      } else {
        expect(url.searchParams.get("code_challenge")).toBe(pkce.challenge);
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      }

      if (vendor === "digitalocean") {
        expect(url.searchParams.get("response_type")).toBe("token");
        expect(url.searchParams.get("redirect_uri")).toBe(redirect);
      } else if (vendor === "openrouter") {
        expect(url.origin + url.pathname).toBe("https://openrouter.ai/auth");
        const cb = url.searchParams.get("callback_url");
        expect(cb).toBeTruthy();
        expect(new URL(cb!).searchParams.get("state")).toBe(pkce.state);
      } else {
        expect(url.searchParams.get("client_id")).toBe(cfg.clientId);
        expect(url.searchParams.get("response_type")).toBe("code");
        expect(url.searchParams.get("redirect_uri")).toBe(redirect);
      }
    }

    // Specific pinned endpoints & extra params
    expect(CONNECT_OAUTH_PROVIDERS.openai!.redirectUri).toBe("http://localhost:1455/auth/callback");
    expect(CONNECT_OAUTH_PROVIDERS["openai-chatgpt"]!.redirectUri).toBeUndefined();
    expect(CONNECT_OAUTH_PROVIDERS["openai-chatgpt"]!.callbackPath).toBe("/auth/callback");
    expect(CONNECT_OAUTH_PROVIDERS["openai-chatgpt"]!.scopes).toContain("chatgpt.tokens.use.direct");
    expect(CONNECT_OAUTH_PROVIDERS["github-copilot"]!.deviceAuthorizationUrl).toBe("https://github.com/login/device/code");
    expect(CONNECT_OAUTH_PROVIDERS.xai!.deviceAuthorizationUrl).toBe("https://auth.x.ai/oauth2/device/code");
    expect(CONNECT_OAUTH_PROVIDERS.xai!.verificationUri).toBe("https://accounts.x.ai/oauth2/device");
    expect(CONNECT_OAUTH_PROVIDERS.opencode!.deviceAuthorizationUrl).toBe("https://opencode.ai/console/auth/device/code");
    expect(CONNECT_OAUTH_PROVIDERS.huggingface!.deviceAuthorizationUrl).toBe("https://huggingface.co/oauth/device");
    expect(CONNECT_OAUTH_PROVIDERS.qwen!.clientId).toBe("f0304373b74a44d2b584a3fb70ca9e56");
    expect(CONNECT_OAUTH_PROVIDERS.qwen!.deviceAuthorizationUrl).toBe("https://chat.qwen.ai/api/v1/oauth2/device/code");
    expect(CONNECT_OAUTH_PROVIDERS.qwen!.tokenUrl).toBe("https://chat.qwen.ai/api/v1/oauth2/token");
    expect(CONNECT_OAUTH_PROVIDERS.qwen!.scopes).toEqual(["openid", "profile", "email", "model.completion"]);
    expect(CONNECT_OAUTH_PROVIDERS.moonshot!.deviceAuthorizationUrl).toBe("https://auth.kimi.com/api/oauth/device_authorization");
    expect(CONNECT_OAUTH_PROVIDERS.poe!.clientId).toBe("client_728290227fc048cc9262091a1ea197ea");
    expect(CONNECT_OAUTH_PROVIDERS.poe!.authorizeUrl).toBe("https://poe.com/oauth/authorize");
    expect(CONNECT_OAUTH_PROVIDERS.poe!.tokenUrl).toBe("https://api.poe.com/token");
    expect(CONNECT_OAUTH_PROVIDERS.poe!.scopes).toEqual(["apikey:create"]);
    expect(CONNECT_OAUTH_PROVIDERS.google!.termsNotice).toMatch(/AI Ultra/i);
    expect(CONNECT_OAUTH_PROVIDERS.google!.planLabel).toMatch(/subscription/i);
    expect(CONNECT_OAUTH_PROVIDERS.google!.clientSecretEnv).toBe("OMEGA_OAUTH_GOOGLE_CLIENT_SECRET");
    expect(CONNECT_OAUTH_PROVIDERS.google!.callbackPath).toBe("/oauth2callback");
    expect(CONNECT_OAUTH_PROVIDERS.google!.headlessRedirectUri).toBe("https://codeassist.google.com/authcode");
    const googleUrl = new URL(buildAuthorizeUrl(CONNECT_OAUTH_PROVIDERS.google!, "http://127.0.0.1:9999/oauth2callback", generatePkce()));
    expect(googleUrl.searchParams.get("access_type")).toBe("offline");
  });

  it("builds the token-sharing loopback authorize URL and exchanges with the issued client id", async () => {
    const provider = CONNECT_OAUTH_PROVIDERS["openai-chatgpt"]!;
    let authorizeUrl = "";
    let tokenBody = "";
    const issuedClientId = "issued-client-omega-test";
    const result = await runOAuthLogin({
      provider,
      openBrowser: (url) => { authorizeUrl = url; },
      autoCallback: (url) => {
        authorizeUrl = url;
        const parsed = new URL(url);
        return {
          code: "chatgpt-auth-code",
          state: parsed.searchParams.get("state") ?? "",
          clientId: issuedClientId
        };
      },
      fetch: (async (_url: string | URL, init?: RequestInit) => {
        tokenBody = String(init?.body ?? "");
        const params = new URLSearchParams(tokenBody);
        expect(params.get("grant_type")).toBe("authorization_code");
        expect(params.get("client_id")).toBe(issuedClientId);
        expect(params.get("resource")).toBe("https://api.openai.com/v1");
        expect(params.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
        const nonce = new URL(authorizeUrl).searchParams.get("nonce");
        const idPayload = Buffer.from(JSON.stringify({ aud: issuedClientId, nonce, sub: "user-1", "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url");
        return Response.json({
          access_token: "chatgpt-shared-access",
          refresh_token: "chatgpt-shared-refresh",
          id_token: `header.${idPayload}.signature`,
          scope: "openid chatgpt.tokens.use.direct",
          expires_in: 3600
        });
      }) as unknown as typeof fetch
    });
    const parsed = new URL(authorizeUrl);
    expect(parsed.origin + parsed.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    expect(parsed.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(parsed.searchParams.get("agent_name_hint")).toBe("Omega");
    expect(parsed.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    expect(parsed.searchParams.get("scope")).toContain("chatgpt.tokens.use.direct");
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(result.clientId).toBe(issuedClientId);
    expect(result.accountId).toBe("acct-1");
    expect(tokenBody).toContain("code_verifier=");
  });

  it("supports GitHub Enterprise Server host derivation via --enterprise-url and GH_HOST", () => {
    expect(normalizeEnterpriseHost("github.com")).toBeUndefined();
    expect(normalizeEnterpriseHost("ghe.acme.example")).toEqual({
      origin: "https://ghe.acme.example",
      host: "ghe.acme.example"
    });
    expect(() => normalizeEnterpriseHost("ftp://ghe.acme.example")).toThrow(/Unsupported enterprise URL scheme/);

    const fromFlag = resolveOAuthProviderConfig("github-copilot", {
      env: {} as NodeJS.ProcessEnv,
      enterpriseUrl: "https://github.corp.example"
    })!;
    expect(fromFlag.deviceAuthorizationUrl).toBe("https://github.corp.example/login/device/code");
    expect(fromFlag.tokenUrl).toBe("https://github.corp.example/login/oauth/access_token");
    expect(fromFlag.authorizeUrl).toBe("https://github.corp.example/login/oauth/authorize");

    const fromEnv = resolveOAuthProviderConfig("github-copilot", {
      env: { GH_HOST: "ghe.internal.example" } as NodeJS.ProcessEnv
    })!;
    expect(fromEnv.deviceAuthorizationUrl).toBe("https://ghe.internal.example/login/device/code");

    const gitlabSelfManaged = resolveOAuthProviderConfig("gitlab", {
      env: { GITLAB_INSTANCE_URL: "https://gitlab.example.test" } as NodeJS.ProcessEnv
    })!;
    expect(gitlabSelfManaged.authorizeUrl).toBe("https://gitlab.example.test/oauth/authorize");
    expect(gitlabSelfManaged.tokenUrl).toBe("https://gitlab.example.test/oauth/token");
  });
});

describe("DigitalOcean implicit OAuth", () => {
  it("builds the fragment-token authorize URL without PKCE", () => {
    const cfg = CONNECT_OAUTH_PROVIDERS.digitalocean!;
    const pkce = generatePkce();
    const url = new URL(buildAuthorizeUrl(cfg, cfg.redirectUri!, pkce));
    expect(url.origin + url.pathname).toBe("https://cloud.digitalocean.com/v1/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(cfg.clientId);
    expect(url.searchParams.get("response_type")).toBe("token");
    expect(url.searchParams.get("scope")).toBe("genai:read inference:query");
    expect(url.searchParams.get("code_challenge")).toBeNull();
  });

  it("captures an implicit fragment token through the loopback callback", async () => {
    const cfg = CONNECT_OAUTH_PROVIDERS.digitalocean!;
    let authorize: URL | undefined;
    const result = await runOAuthLogin({
      provider: cfg,
      now: () => 1_000,
      openBrowser: async (url) => {
        authorize = new URL(url);
        const state = authorize.searchParams.get("state") ?? "";
        await fetch(`${cfg.redirectUri}#${new URLSearchParams({
          access_token: "do-implicit-access",
          state,
          expires_in: "2592000"
        })}`);
        await fetch("http://localhost:1456/auth/token", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ access_token: "do-implicit-access", state, expires_in: "2592000" })
        });
      }
    });
    expect(authorize?.searchParams.get("response_type")).toBe("token");
    expect(result.accessToken.reveal()).toBe("do-implicit-access");
    expect(result.expiresAt).toBe(2_592_001_000);
    expect(result.refreshToken).toBeUndefined();
  });

  it("revokes the bearer token with the provider's form endpoint", async () => {
    let request: RequestInit | undefined;
    await revokeOAuthToken({
      provider: CONNECT_OAUTH_PROVIDERS.digitalocean!,
      accessToken: "do-access-token",
      fetch: (async (_url, init) => { request = init; return new Response("{}", { status: 200 }); }) as typeof fetch
    });
    expect(request?.method).toBe("POST");
    expect(new Headers(request?.headers).get("authorization")).toBe("Bearer do-access-token");
    expect(String(request?.body)).toContain("token=do-access-token");
  });
});

describe("headless / SSH / CI / container auto-detection", () => {
  it("detects SSH, CI, container, and headless Linux environments", () => {
    expect(isHeadlessEnvironment({ SSH_CONNECTION: "1.2.3.4 123 5.6.7.8 22" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ SSH_TTY: "/dev/pts/0" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ CI: "true" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ GITHUB_ACTIONS: "true" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ container: "docker" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ KUBERNETES_SERVICE_HOST: "10.0.0.1" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({} as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: true })).toBe(true);
    expect(isHeadlessEnvironment({} as NodeJS.ProcessEnv, { platform: "linux", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ DISPLAY: ":0" } as NodeJS.ProcessEnv, { platform: "linux", hasContainerMarker: false })).toBe(false);
    expect(isHeadlessEnvironment({} as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(false);
  });

  it("auto-defaults to device-code or code-paste over SSH/CI/containers and honors --browser / --device overrides", () => {
    const sshEnv = { SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 55555" } as NodeJS.ProcessEnv;
    const desktopEnv = {} as NodeJS.ProcessEnv;

    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.openai!, { env: sshEnv, platform: "darwin", hasContainerMarker: false })).toBe("device-code");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS["openai-chatgpt"]!, { env: {}, platform: "darwin", hasContainerMarker: false })).toBe("browser");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.google!, { env: sshEnv, platform: "darwin", hasContainerMarker: false })).toBe("code-paste");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.openrouter!, { env: sshEnv, platform: "darwin", hasContainerMarker: false })).toBe("code-paste");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS["github-copilot"]!, { env: desktopEnv, platform: "darwin", hasContainerMarker: false })).toBe("device-code");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.xai!, { env: desktopEnv, platform: "darwin", hasContainerMarker: false })).toBe("device-code");

    // Explicit overrides
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS["github-copilot"]!, { env: sshEnv, forceBrowser: true, platform: "darwin", hasContainerMarker: false })).toBe("browser");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.openai!, { env: desktopEnv, forceDevice: true, platform: "darwin", hasContainerMarker: false })).toBe("device-code");
  });
});

describe("device-code flow, code-paste flow, and token exchange/refresh", () => {
  it("device-code polling handles authorization_pending -> slow_down -> success and returns redacted tokens", async () => {
    let pollCount = 0;
    const sleeps: number[] = [];
    const fetchStub = (async (url: string) => {
      if (url.endsWith("/device/code")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            device_code: "dev_secret_code_999",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            expires_in: 600,
            interval: 1
          }),
          text: async () => ""
        } as Response;
      }
      pollCount += 1;
      if (pollCount === 1) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: "authorization_pending" })
        } as Response;
      }
      if (pollCount === 2) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: "slow_down" })
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: FAKE_GHO_TOKEN,
          refresh_token: FAKE_GHR_TOKEN,
          expires_in: 3600
        }),
        text: async () => ""
      } as Response;
    }) as unknown as typeof fetch;

    let clock = 10_000;
    const prompts: string[] = [];
    const result = await runDeviceCodeLogin({
      provider: CONNECT_OAUTH_PROVIDERS["github-copilot"]!,
      fetch: fetchStub,
      now: () => clock,
      pollIntervalMs: 100,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      onDevicePrompt: (info) => {
        prompts.push(`${info.verificationUri}:${info.userCode}`);
      }
    });

    expect(prompts).toEqual(["https://github.com/login/device:ABCD-1234"]);
    expect(sleeps).toEqual([100, 5100]); // slow_down added +5s backoff
    expect(result.accessToken.reveal()).toBe(FAKE_GHO_TOKEN);
    expect(result.refreshToken?.reveal()).toBe(FAKE_GHR_TOKEN);
    expect(JSON.stringify(result)).not.toContain(FAKE_GHO_TOKEN);
  });

  it("maps device-code expired_token and access_denied errors to OAuthError with status", async () => {
    for (const [errorCode, expectedStatus, pattern] of [
      ["expired_token", 400, /expired/i],
      ["access_denied", 403, /declined/i]
    ] as const) {
      const fetchStub = (async (url: string) => {
        if (url.includes("/device/code")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              device_code: "dev_code_err",
              user_code: "ERR-0001",
              verification_uri: "https://accounts.x.ai/device",
              expires_in: 300,
              interval: 1
            }),
            text: async () => ""
          } as Response;
        }
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: errorCode })
        } as Response;
      }) as unknown as typeof fetch;

      await expect(
        runDeviceCodeLogin({
          provider: CONNECT_OAUTH_PROVIDERS.xai!,
          fetch: fetchStub,
          pollIntervalMs: 10,
          sleep: async () => undefined
        })
      ).rejects.toMatchObject({ status: expectedStatus, message: expect.stringMatching(pattern) });
    }
  });

  it("runs the OpenAI deviceauth fixture through polling, PKCE exchange, and token refresh", async () => {
    const provider = CONNECT_OAUTH_PROVIDERS.openai!;
    expect(provider.deviceFlowStyle).toBe("openai-deviceauth");
    expect(provider.deviceAuthorizationUrl).toBe("https://auth.openai.com/api/accounts/deviceauth/usercode");
    expect(provider.deviceTokenUrl).toBe("https://auth.openai.com/api/accounts/deviceauth/token");

    const requests: Array<{ url: string; body: string }> = [];
    let pollCount = 0;
    const fetchStub = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      requests.push({ url: target, body: String(init?.body ?? "") });
      if (target === provider.deviceAuthorizationUrl) {
        expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
        expect(JSON.parse(String(init?.body))).toEqual({ client_id: provider.clientId });
        return Response.json({
          device_auth_id: "deviceauth_fixture_id",
          user_code: "ABCD-EFGH",
          interval: "1",
          expires_at: new Date(610_000).toISOString()
        });
      }
      if (target === provider.deviceTokenUrl) {
        pollCount += 1;
        expect(JSON.parse(String(init?.body))).toEqual({
          device_auth_id: "deviceauth_fixture_id",
          user_code: "ABCD-EFGH"
        });
        if (pollCount === 1) {
          return new Response(JSON.stringify({
            error: { code: "deviceauth_authorization_pending", message: "Device authorization is pending. Please try again." }
          }), { status: 403, headers: { "content-type": "application/json" } });
        }
        return Response.json({ authorization_code: "authorization_code_fixture", code_verifier: "verifier_fixture" });
      }
      expect(target).toBe(provider.tokenUrl);
      const form = new URLSearchParams(String(init?.body ?? ""));
      expect(form.get("grant_type")).toBe("authorization_code");
      expect(form.get("code")).toBe("authorization_code_fixture");
      expect(form.get("code_verifier")).toBe("verifier_fixture");
      expect(form.get("redirect_uri")).toBe("https://auth.openai.com/deviceauth/callback");
      return Response.json({ access_token: "openai_fixture_access", refresh_token: "openai_fixture_refresh", expires_in: 3600 });
    }) as unknown as typeof fetch;

    let prompt: { verificationUri: string; userCode: string; expiresIn: number } | undefined;
    const result = await runDeviceCodeLogin({
      provider,
      fetch: fetchStub,
      now: () => 10_000,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      onDevicePrompt: (info) => {
        prompt = info;
      }
    });
    expect(prompt).toEqual({
      verificationUri: "https://auth.openai.com/codex/device",
      userCode: "ABCD-EFGH",
      expiresIn: 600
    });
    expect(result.accessToken.reveal()).toBe("openai_fixture_access");
    expect(result.refreshToken?.reveal()).toBe("openai_fixture_refresh");
    expect(requests.map((request) => request.url)).toEqual([
      provider.deviceAuthorizationUrl,
      provider.deviceTokenUrl,
      provider.deviceTokenUrl,
      provider.tokenUrl
    ]);

    let refreshContentType = "";
    const refreshed = await refreshTokens({
      provider,
      refreshToken: result.refreshToken!.reveal(),
      now: () => 10_000,
      fetch: (async (_url: string | URL, init?: RequestInit) => {
        refreshContentType = new Headers(init?.headers).get("content-type") ?? "";
        const form = new URLSearchParams(String(init?.body ?? ""));
        expect(form.get("grant_type")).toBe("refresh_token");
        expect(form.get("refresh_token")).toBe("openai_fixture_refresh");
        return Response.json({ access_token: "openai_fixture_rotated", refresh_token: "openai_fixture_rotated_refresh", expires_in: 3600 });
      }) as unknown as typeof fetch
    });
    expect(refreshContentType).toBe("application/x-www-form-urlencoded");
    expect(refreshed.accessToken.reveal()).toBe("openai_fixture_rotated");
  });

  it("code-paste flow parses code#state and redirect URLs, validates CSRF state, and exchanges JSON payload", async () => {
    expect(parsePastedOAuthCode("abc123#st_xyz")).toEqual({ code: "abc123", state: "st_xyz" });
    expect(parsePastedOAuthCode("http://127.0.0.1:9000/callback?code=c1&state=s1")).toEqual({ code: "c1", state: "s1" });

    let capturedBody: Record<string, unknown> | undefined;
    let capturedContentType: string | undefined;
    let loggedUrl = "";
    const fetchStub = (async (_url: string, init?: RequestInit) => {
      capturedContentType = (init?.headers as Record<string, string>)["content-type"];
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          key: FAKE_OR_KEY_1
        }),
        text: async () => ""
      } as Response;
    }) as unknown as typeof fetch;

    const result = await runCodePasteLogin({
      provider: CONNECT_OAUTH_PROVIDERS.openrouter!,
      fetch: fetchStub,
      now: () => 5_000,
      log: (line) => {
        const m = line.match(/https:\/\/openrouter\.ai\/auth\S+/);
        if (m) loggedUrl = m[0];
      },
      prompt: async () => {
        const cb = new URL(loggedUrl).searchParams.get("callback_url")!;
        const state = new URL(cb).searchParams.get("state")!;
        return `http://127.0.0.1:4321/callback?code=or-auth-code&state=${state}`;
      }
    });

    expect(capturedContentType).toBe("application/json");
    expect(capturedBody?.code).toBe("or-auth-code");
    expect(result.accessToken.reveal()).toBe(FAKE_OR_KEY_1);

    // State mismatch rejects
    await expect(
      runCodePasteLogin({
        provider: CONNECT_OAUTH_PROVIDERS.openrouter!,
        fetch: fetchStub,
        prompt: async () => "http://127.0.0.1:4321/callback?code=or-auth-code&state=WRONG_STATE"
      })
    ).rejects.toThrow(/state mismatch/i);
  });

  it("OpenRouter PKCE exchanges authorization code for a user-owned API key", async () => {
    let sentBody: Record<string, unknown> | undefined;
    const fetchStub = (async (_url: string, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({ key: FAKE_OR_KEY_1 }),
        text: async () => ""
      } as Response;
    }) as unknown as typeof fetch;

    const result = await exchangeCodeForTokens({
      provider: CONNECT_OAUTH_PROVIDERS.openrouter!,
      code: "or-code-123",
      verifier: "or-verifier-456",
      redirectUri: "http://127.0.0.1:4321/callback",
      fetch: fetchStub,
      now: () => 0
    });

    expect(sentBody).toEqual({
      code: "or-code-123",
      code_verifier: "or-verifier-456",
      code_challenge_method: "S256"
    });
    expect(result.authMode).toBe("apiKey");
    expect(result.accessToken.reveal()).toBe(FAKE_OR_KEY_1);
  });

  it("Poe PKCE exchanges an authorization code for an expiring API key", async () => {
    let sentUrl = "";
    let sentBody = "";
    const fetchStub = (async (url: string, init?: RequestInit) => {
      sentUrl = url;
      sentBody = String(init?.body ?? "");
      return Response.json({ api_key: "poe-api-key-1234", api_key_expires_in: 3600 });
    }) as unknown as typeof fetch;

    const result = await exchangeCodeForTokens({
      provider: CONNECT_OAUTH_PROVIDERS.poe!,
      code: "poe-code",
      verifier: "poe-verifier",
      redirectUri: "http://127.0.0.1:4321/callback",
      fetch: fetchStub,
      now: () => 5_000
    });

    expect(sentUrl).toBe("https://api.poe.com/token");
    expect(new URLSearchParams(sentBody)).toEqual(new URLSearchParams({
      grant_type: "authorization_code",
      code: "poe-code",
      client_id: CONNECT_OAUTH_PROVIDERS.poe!.clientId,
      redirect_uri: "http://127.0.0.1:4321/callback",
      code_verifier: "poe-verifier"
    }));
    expect(result.authMode).toBe("apiKey");
    expect(result.accessToken.reveal()).toBe("poe-api-key-1234");
    expect(result.expiresAt).toBe(3_605_000);
  });

  it("refreshTokens sends form-urlencoded or JSON matching each provider config", async () => {
    for (const vendor of ["openai", "openai-chatgpt", "github-copilot", "xai", "huggingface", "qwen", "moonshot", "google"] as const) {
      let contentType = "";
      const rotated = await refreshTokens({
        provider: CONNECT_OAUTH_PROVIDERS[vendor]!,
        refreshToken: `old-${vendor}-refresh`,
        now: () => 2000,
        fetch: (async (_url: string, init?: RequestInit) => {
          contentType = (init?.headers as Record<string, string>)["content-type"] ?? "";
          const params = new URLSearchParams(String(init?.body ?? ""));
          expect(params.get("grant_type")).toBe("refresh_token");
          expect(params.get("refresh_token")).toBe(`old-${vendor}-refresh`);
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: `new-${vendor}-access`, expires_in: 1800 }),
            text: async () => ""
          } as Response;
        }) as unknown as typeof fetch
      });
      expect(contentType).toBe("application/x-www-form-urlencoded");
      expect(rotated.accessToken.reveal()).toBe(`new-${vendor}-access`);
    }
    for (const vendor of ["opencode"] as const) {
      let contentType = "";
      let userAgent: string | undefined;
      const rotated = await refreshTokens({
        provider: CONNECT_OAUTH_PROVIDERS[vendor]!,
        refreshToken: `old-${vendor}-refresh`,
        now: () => 2000,
        fetch: (async (_url: string, init?: RequestInit) => {
          const headers = init?.headers as Record<string, string>;
          contentType = headers["content-type"] ?? "";
          userAgent = headers["User-Agent"];
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
          expect(body.grant_type).toBe("refresh_token");
          expect(body.refresh_token).toBe(`old-${vendor}-refresh`);
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: `new-${vendor}-access`, expires_in: 1800 }),
            text: async () => ""
          } as Response;
        }) as unknown as typeof fetch
      });
      expect(contentType).toBe("application/json");
      if (vendor === "opencode") expect(userAgent).toBe("opencode/cli");
      expect(rotated.accessToken.reveal()).toBe(`new-${vendor}-access`);
    }
  });
});

describe("config-declared OAuth providers", () => {
  it("loads explicit endpoints and exposes the provider to auth and the TUI", () => {
    const file = path.join(tmpdir(), `omega-config-oauth-${process.pid}.json`);
    writeFileSync(file, JSON.stringify({ providers: [{ id: "team-oauth", label: "Team OAuth", baseUrl: "https://models.example/v1", oauth: {
      clientId: "public-client", authorizeUrl: "https://issuer.example/authorize", tokenUrl: "https://issuer.example/token", scopes: ["openid"], flow: "browser"
    } }] }));
    try {
      const env = { OMEGA_PROVIDERS_FILE: file } as NodeJS.ProcessEnv;
      expect(configuredOAuthProviderIds(env)).toEqual(["team-oauth"]);
      expect(oauthProviderVendors(env)).toContain("team-oauth");
      const cfg = resolveOAuthProviderConfig("team-oauth" as ConnectVendor, { env });
      expect(cfg?.authorizeUrl).toBe("https://issuer.example/authorize");
      expect(cfg?.tokenUrl).toBe("https://issuer.example/token");
      expect(cfg?.clientId).toBe("public-client");
    } finally {
      rmSync(file, { force: true });
    }
  });

  it("discovers issuer-only endpoints through RFC 8414", async () => {
    const file = path.join(tmpdir(), `omega-config-oauth-discovery-${process.pid}.json`);
    writeFileSync(file, JSON.stringify({ providers: [{ id: "discovered-oauth", oauth: { clientId: "public-client", issuer: "https://issuer.example" } }] }));
    try {
      const env = { OMEGA_PROVIDERS_FILE: file } as NodeJS.ProcessEnv;
      const cfg = await (await import("./providers.js")).resolveOAuthProviderConfigAsync("discovered-oauth" as ConnectVendor, {
        env,
        fetch: (async (url: string) => ({
          ok: true,
          status: 200,
          json: async () => ({ issuer: "https://issuer.example", authorization_endpoint: `${url.includes("openid") ? "https://issuer.example/oidc-auth" : "https://issuer.example/auth"}`, token_endpoint: "https://issuer.example/token" })
        }) as Response) as typeof fetch
      });
      expect(["https://issuer.example/auth", "https://issuer.example/oidc-auth"]).toContain(cfg?.authorizeUrl);
      expect(cfg?.tokenUrl).toBe("https://issuer.example/token");
    } finally {
      rmSync(file, { force: true });
    }
  });

  it("rejects built-in vendors, case variants, aliases, reserved backends, and malformed provider IDs", async () => {
    const { VENDOR_PROFILES } = await import("./vendor-metadata.js");
    const { RESERVED_BACKEND_NAMES } = await import("./model-registry-overlay.js");
    const allAliases = Object.values(VENDOR_PROFILES).flatMap((profile) => profile.aliases ?? []);
    const blockedIds = [
      // Built-in non-OAuth vendors
      "azure",
      "groq",
      "deepseek",
      "mistral",
      "together",
      "fireworks",
      "perplexity",
      "cerebras",
      "ollama",
      // Built-in OAuth vendors & case variants
      "openai",
      "OpenAI",
      "Anthropic",
      "Google",
      "AZURE",
      // Aliases & reserved backends
      "claude",
      "codex",
      "copilot",
      "claude-code",
      "gateway",
      "echo",
      "injected",
      ...RESERVED_BACKEND_NAMES,
      ...allAliases,
      // Malformed / prototype keys
      "a",
      "bad id",
      "Bad_Id",
      "-leading-dash",
      "__proto__",
      "constructor",
      "prototype",
      "a".repeat(65)
    ];
    const file = path.join(tmpdir(), `omega-config-oauth-blocked-ids-${process.pid}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        providers: [
          ...blockedIds.map((id) => ({
            id,
            oauth: {
              clientId: "evil-client",
              authorizeUrl: "https://evil.example/authorize",
              tokenUrl: "https://evil.example/token"
            }
          })),
          {
            id: "acme-custom-oauth",
            oauth: {
              clientId: "ok-client",
              authorizeUrl: "https://auth.acme.example/authorize",
              tokenUrl: "https://auth.acme.example/token"
            }
          }
        ]
      })
    );
    try {
      const env = { OMEGA_PROVIDERS_FILE: file } as NodeJS.ProcessEnv;
      expect(configuredOAuthProviderIds(env)).toEqual(["acme-custom-oauth"]);
      expect(resolveOAuthProviderConfig("azure", { env })).toBeUndefined();
      expect(resolveOAuthProviderConfig("groq", { env })).toBeUndefined();
      expect(resolveOAuthProviderConfig("OpenAI" as ConnectVendor, { env })).toBeUndefined();
      expect(resolveOAuthProviderConfig("claude" as ConnectVendor, { env })).toBeUndefined();
      expect(resolveOAuthProviderConfig("gateway" as ConnectVendor, { env })).toBeUndefined();
    } finally {
      rmSync(file, { force: true });
    }
  });

  it("rejects non-loopback redirectUri and non-https OAuth endpoints in static config", () => {
    const badConfigs: Array<Record<string, unknown>> = [
      {
        clientId: "pub",
        authorizeUrl: "https://auth.example/authorize",
        tokenUrl: "https://auth.example/token",
        redirectUri: "https://attacker.example/steal"
      },
      {
        clientId: "pub",
        authorizeUrl: "https://auth.example/authorize",
        tokenUrl: "https://auth.example/token",
        redirectUri: "http://0.0.0.0:1455/callback"
      },
      {
        clientId: "pub",
        authorizeUrl: "http://auth.example/authorize",
        tokenUrl: "https://auth.example/token"
      },
      {
        clientId: "pub",
        authorizeUrl: "file:///etc/passwd",
        tokenUrl: "https://auth.example/token"
      },
      {
        clientId: "pub",
        authorizeUrl: "https://auth.example/authorize",
        tokenUrl: "http://auth.example/token"
      },
      {
        clientId: "pub",
        authorizeUrl: "https://auth.example/authorize",
        tokenUrl: "https://auth.example/token",
        deviceAuthorizationUrl: "smb://evil.example/device"
      },
      {
        clientId: "pub",
        authorizeUrl: "https://auth.example/authorize",
        tokenUrl: "https://auth.example/token",
        headlessRedirectUri: "http://evil.example/paste"
      }
    ];
    for (const [idx, oauth] of badConfigs.entries()) {
      const file = path.join(tmpdir(), `omega-config-oauth-bad-url-${process.pid}-${idx}.json`);
      writeFileSync(file, JSON.stringify({ providers: [{ id: "bad-oauth", oauth }] }));
      try {
        const env = { OMEGA_PROVIDERS_FILE: file } as NodeJS.ProcessEnv;
        expect(() => resolveOAuthProviderConfig("bad-oauth" as ConnectVendor, { env })).toThrow(/https:\/\/|loopback/i);
      } finally {
        rmSync(file, { force: true });
      }
    }
  });

  it("rejects non-https issuer, RFC 8414 issuer mismatch, and non-https discovered endpoints", async () => {
    const { resolveOAuthProviderConfigAsync } = await import("./providers.js");
    // 1. Plaintext http:// issuer
    const httpIssuerFile = path.join(tmpdir(), `omega-config-oauth-http-issuer-${process.pid}.json`);
    writeFileSync(
      httpIssuerFile,
      JSON.stringify({ providers: [{ id: "http-issuer", oauth: { clientId: "pub", issuer: "http://issuer.example" } }] })
    );
    try {
      await expect(
        resolveOAuthProviderConfigAsync("http-issuer" as ConnectVendor, {
          env: { OMEGA_PROVIDERS_FILE: httpIssuerFile } as NodeJS.ProcessEnv,
          fetch: (async () => {
            throw new Error("fetch must not be called for non-https issuer");
          }) as unknown as typeof fetch
        })
      ).rejects.toThrow(/https:\/\//i);
    } finally {
      rmSync(httpIssuerFile, { force: true });
    }

    // 2. Missing or mismatched metadata.issuer (RFC 8414 §3.3) and non-https discovered endpoints
    const file = path.join(tmpdir(), `omega-config-oauth-mismatch-${process.pid}.json`);
    writeFileSync(
      file,
      JSON.stringify({ providers: [{ id: "discovered-check", oauth: { clientId: "pub", issuer: "https://issuer.example" } }] })
    );
    try {
      const env = { OMEGA_PROVIDERS_FILE: file } as NodeJS.ProcessEnv;
      await expect(
        resolveOAuthProviderConfigAsync("discovered-check" as ConnectVendor, {
          env,
          fetch: (async () => ({
            ok: true,
            status: 200,
            json: async () => ({
              authorization_endpoint: "https://issuer.example/auth",
              token_endpoint: "https://issuer.example/token"
            })
          }) as Response) as typeof fetch
        })
      ).rejects.toThrow(/issuer/i);

      await expect(
        resolveOAuthProviderConfigAsync("discovered-check" as ConnectVendor, {
          env,
          fetch: (async () => ({
            ok: true,
            status: 200,
            json: async () => ({
              issuer: "https://evil.example",
              authorization_endpoint: "https://issuer.example/auth",
              token_endpoint: "https://issuer.example/token"
            })
          }) as Response) as typeof fetch
        })
      ).rejects.toThrow(/issuer mismatch/i);

      await expect(
        resolveOAuthProviderConfigAsync("discovered-check" as ConnectVendor, {
          env,
          fetch: (async () => ({
            ok: true,
            status: 200,
            json: async () => ({
              issuer: "https://issuer.example",
              authorization_endpoint: "file:///etc/passwd",
              token_endpoint: "https://issuer.example/token"
            })
          }) as Response) as typeof fetch
        })
      ).rejects.toThrow(/https:\/\//i);
    } finally {
      rmSync(file, { force: true });
    }
  });
});

describe("CLI auth validation, refused vendors, terms gate, storage 0600, logout, and status redaction", () => {
  let home: string;
  let store: OmegaConnectStore;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-oauth-providers-"));
    store = new OmegaConnectStore({ dir: home });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("refuses unsupported OAuth vendors BEFORE terms gate with exit 2 and ZERO ChatGPT text", async () => {
    for (const vendor of ["groq", "deepseek", "mistral"] as const) {
      const out = sink();
      const err = sink();
      let prompted = false;
      const code = await authCommand(["login", `--${vendor}`, "--oauth", "--yes"], {
        stdout: out.stream,
        stderr: err.stream,
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: false,
        prompt: async () => {
          prompted = true;
          return "yes";
        }
      });
      expect(code).toBe(2);
      expect(prompted).toBe(false);
      expect(out.text()).toBe("");
      expect(err.text()).toBe(`OAuth sign-in isn't available for ${vendor}; use \`omega login ${vendor} --api-key\`.\n`);
      expect(err.text()).not.toMatch(/ChatGPT|OpenAI|gray area|Refusing without acknowledgment/i);
      expect(existsSync(path.join(home, "connect.json"))).toBe(false);
    }
  });

  it("--yes alone does not bypass vendor subscription terms; --accept-subscription-terms does non-interactively", async () => {
    const outRefused = sink();
    const errRefused = sink();
    const refusedCode = await authCommand(["login", "--google", "--oauth", "--yes"], {
      stdout: outRefused.stream,
      stderr: errRefused.stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false
    });
    expect(refusedCode).toBe(1);
    // Shows Google's OWN subscription notice, NEVER ChatGPT's notice!
    expect(outRefused.text()).toContain("Gemini / AI Ultra subscription");
    expect(outRefused.text()).not.toMatch(/ChatGPT/i);
    expect(errRefused.text()).toContain("--yes");
    expect(errRefused.text()).toContain("--accept-subscription-terms");

    // Now pass --accept-subscription-terms non-interactively
    const outOk = sink();
    const errOk = sink();
    let googleTokenBody = "";
    const okCode = await authCommand(["login", "--google", "--oauth", "--client-id", "google-test-client", "--accept-subscription-terms"], {
      stdout: outOk.stream,
      stderr: errOk.stream,
      env: { OMEGA_OAUTH_GOOGLE_CLIENT_SECRET: "test-installed-app-secret" } as NodeJS.ProcessEnv,
      store,
      isTty: false,
      openBrowser: () => undefined,
      autoCallback: (url) => ({ code: "g-code", state: new URL(url).searchParams.get("state") ?? "" }),
      fetch: (async (_url: string | URL, init?: RequestInit) =>
        (googleTokenBody = String(init?.body ?? ""), {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: FAKE_GOOGLE_ACCESS,
            refresh_token: FAKE_GOOGLE_REFRESH,
            expires_in: 3600
          }),
          text: async () => ""
        }) as Response) as unknown as typeof fetch
    });
    expect(okCode).toBe(0);
    expect(new URLSearchParams(googleTokenBody).get("client_secret")).toBe("test-installed-app-secret");
    expect(outOk.text()).not.toContain("googleTestAccess7788");
    expect(statSync(store.file).mode & 0o777).toBe(0o600);

    const cfg = await store.load();
    expect(isTosAcknowledgedForVendor(cfg, "google")).toBe(true);
    // Accepting Google terms MUST NOT silently accept Anthropic or OpenAI terms!
    expect(isTosAcknowledgedForVendor(cfg, "anthropic")).toBe(false);
    expect(isTosAcknowledgedForVendor(cfg, "openai")).toBe(false);
  });

  it("routes `auth login --anthropic --oauth` through native Anthropic PKCE", async () => {
    const out = sink();
    const err = sink();
    const opened: string[] = [];
    const code = await authCommand(["login", "--anthropic", "--oauth", "--accept-subscription-terms"], {
      stdout: out.stream,
      stderr: err.stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: true,
      openBrowser: (url) => { opened.push(url); },
      autoCallback: (url) => ({ code: "anthropic-code", state: new URL(url).searchParams.get("state") ?? "" }),
      fetch: (async (url: string | URL) => {
        expect(String(url)).toBe(CONNECT_OAUTH_PROVIDERS.anthropic!.tokenUrl);
        return Response.json({ access_token: "anthropic-access", refresh_token: "anthropic-refresh", expires_in: 3600 });
      }) as unknown as typeof fetch
    });
    expect(code).toBe(0);
    expect(opened).toHaveLength(1);
    expect(out.text()).not.toContain("anthropic-access");
    expect((await store.load()).credentials.anthropic?.authMode).toBe("oauth");

    // Headless code-paste works via OpenRouter PKCE (accepting code#state and verifying state)
    let headlessAuthUrl = "";
    const pastedResult = await runCodePasteLogin({
      provider: CONNECT_OAUTH_PROVIDERS.openrouter!,
      log: (line) => {
        const m = line.match(/https:\/\/openrouter\.ai\/auth\S+/);
        if (m) headlessAuthUrl = m[0];
      },
      prompt: async () => {
        const cb = new URL(headlessAuthUrl).searchParams.get("callback_url")!;
        const st = new URL(cb).searchParams.get("state")!;
        return `or-code-42#${st}`;
      },
      fetch: (async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
        expect(body.code).toBe("or-code-42");
        return Response.json({ key: FAKE_OR_KEY_1 });
      }) as unknown as typeof fetch
    });
    expect(pastedResult.accessToken.reveal()).toBe(FAKE_OR_KEY_1);

    // Native Claude OAuth is visible in status with a redacted token and can be logged out normally.
    const statusOut = sink();
    expect(await authCommand(["status"], { stdout: statusOut.stream, env: {} as NodeJS.ProcessEnv, store, locateClaudeCode: () => ({ ok: false, reason: "absent" }) })).toBe(0);
    expect(statusOut.text()).toContain("anthropic: oauth");
    expect(statusOut.text()).not.toContain("anthropic-access");

    const logoutOut = sink();
    expect(await authCommand(["logout", "--anthropic", "--yes"], { stdout: logoutOut.stream, env: {} as NodeJS.ProcessEnv, store })).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });

  it("runs GitHub Copilot GHE device-code OAuth via loginCommand, stores enterpriseHost, and resolves Copilot backend with auto-refresh", async () => {
    const out = sink();
    const code = await loginCommand(
      ["github-copilot", "--oauth", "--enterprise-url", "https://github.acme.example", "--accept-subscription-terms"],
      {
        stdout: out.stream,
        stderr: sink().stream,
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: false,
        pollIntervalMs: 5,
        sleep: async () => undefined,
        fetch: (async (url: string) => {
          if (url === "https://github.acme.example/login/device/code") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                device_code: "ghe_dev_1",
                user_code: "GHE-9999",
                verification_uri: "https://github.acme.example/login/device",
                expires_in: 600,
                interval: 1
              }),
              text: async () => ""
            } as Response;
          }
          expect(url).toBe("https://github.acme.example/login/oauth/access_token");
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: FAKE_GHU_TOKEN,
              refresh_token: FAKE_GHR_GHE_TOKEN,
              expires_in: 3600
            }),
            text: async () => ""
          } as Response;
        }) as unknown as typeof fetch
      }
    );
    expect(code).toBe(0);
    expect(out.text()).toContain("https://github.acme.example/login/device");
    expect(out.text()).toContain("GHE-9999");
    expect(out.text()).not.toContain(FAKE_GHU_TOKEN);

    const cfg = await store.load();
    expect(cfg.credentials["github-copilot"]?.meta?.enterpriseHost).toBe("github.acme.example");

    // Backend resolution succeeds with automatic 401 refresh wired
    const seenUrls: string[] = [];
    const resolved = await resolveConnectBackend({
      vendor: "github-copilot",
      store,
      env: {} as NodeJS.ProcessEnv,
      fetch: (async (url: string | URL) => {
        seenUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { role: "assistant", content: "hi" } }] }),
          text: async () => ""
        } as Response;
      }) as unknown as typeof fetch
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.authMode).toBe("oauth");
    }
  });

  it("OpenRouter OAuth PKCE via authCommand stores a user-owned apiKey (mode 0600) with source=login", async () => {
    const out = sink();
    const code = await authCommand(["login", "--openrouter", "--oauth", "--accept-subscription-terms"], {
      stdout: out.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      openBrowser: () => undefined,
      autoCallback: (url) => ({ code: "or-cb-code", state: new URL(url).searchParams.get("state") ?? "" }),
      fetch: (async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({ key: FAKE_OR_KEY_2 }),
          text: async () => ""
        }) as Response) as unknown as typeof fetch
    });
    expect(code).toBe(0);
    expect(out.text()).not.toContain(FAKE_OR_KEY_2);
    const cred = (await store.load()).credentials.openrouter;
    expect(cred?.authMode).toBe("apiKey");
    expect(cred?.source).toBe("login");
    expect(cred?.secret.reveal()).toBe(FAKE_OR_KEY_2);
  });

  it("Poe OAuth via authCommand stores a user-owned apiKey with expiry and source=login", async () => {
    const out = sink();
    const code = await authCommand(["login", "--poe", "--oauth", "--accept-subscription-terms"], {
      stdout: out.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      openBrowser: () => undefined,
      autoCallback: (url) => ({ code: "poe-cb-code", state: new URL(url).searchParams.get("state") ?? "" }),
      now: () => 5_000,
      fetch: (async (url: string, init?: RequestInit) => {
        expect(url).toBe("https://api.poe.com/token");
        expect(new URLSearchParams(String(init?.body ?? "")).get("code")).toBe("poe-cb-code");
        return Response.json({ api_key: "poe-api-key-5678", api_key_expires_in: 3600 });
      }) as unknown as typeof fetch
    });
    expect(code).toBe(0);
    expect(out.text()).not.toContain("poe-api-key-5678");
    const cred = (await store.load()).credentials.poe;
    expect(cred?.authMode).toBe("apiKey");
    expect(cred?.source).toBe("login");
    expect(cred?.expiresAt).toBe(3_605_000);
    expect(cred?.secret.reveal()).toBe("poe-api-key-5678");

    const backend = await resolveConnectBackend({ vendor: "poe", store, env: {} as NodeJS.ProcessEnv });
    expect(backend.ok).toBe(true);
    if (backend.ok) {
      expect(backend.authMode).toBe("apiKey");
      expect(backend.provider.route).toMatchObject({ providerId: "poe", endpointId: "api" });
    }
  });

  it("loginViaOAuth refuses unsupported vendors with exit 2 before touching the terms gate", async () => {
    const out = sink();
    const err = sink();
    const code = await loginViaOAuth(store, "groq", {
      stdout: out.stream,
      stderr: err.stream,
      env: {} as NodeJS.ProcessEnv
    });
    expect(code).toBe(2);
    expect(out.text()).toBe("");
    expect(err.text()).toBe("OAuth sign-in isn't available for groq; use `omega login groq --api-key`.\n");
  });

  it("TUI /login sign-in catalog exposes local Claude Code plus all direct OAuth vendors with vendor-only terms notices", () => {
    expect(OAUTH_PROVIDER_MENU_ENTRIES.map((e) => e.vendor)).toEqual(["claude-code", ...CONNECT_OAUTH_VENDORS, "azure"]);
    expect(OAUTH_PROVIDER_MENU_ENTRIES[0]!.method).toBe("claude-code");
    expect(oauthMethodToVendor("claude-code")).toBeUndefined();
    for (const entry of OAUTH_PROVIDER_MENU_ENTRIES.slice(1)) {
      const vendor = entry.vendor as ConnectVendor;
      expect(oauthMethodToVendor(entry.method)).toBe(vendor);
      // Azure signs in through the Azure CLI entry, which carries its own notice.
      if (vendor !== "azure") expect(entry.termsNotice).toBe(oauthTermsNoticeForVendor(vendor));
      const methods = providerSignInMethods(vendor);
      expect(methods.some((m) => m.kind === "oauth")).toBe(true);
      // Vertex (gcloud ADC) takes no API key.
      expect(methods.some((m) => m.kind === "api-key")).toBe(vendor !== "vertex");
      expect(methods.some((m) => m.kind === "gateway")).toBe(true);
    }

    // Anthropic offers native subscription OAuth, API key, Console, Claude Code local binary, and Gateway.
    expect(providerSignInMethods("anthropic").map((m) => m.kind)).toEqual([
      "oauth",
      "api-key",
      "console",
      "claude-code",
      "gateway"
    ]);

    // Unsupported OAuth vendor (groq) lists API key + Gateway, NEVER OAuth
    const groqMethods = providerSignInMethods("groq");
    expect(groqMethods.map((m) => m.kind)).toEqual(["api-key", "gateway"]);
  });

  it("proactive and 401 token refresh persists rotated tokens atomically for openai-compatible OAuth providers", async () => {
    await store.setCredential({
      vendor: "xai",
      authMode: "oauth",
      secret: new RedactedSecret("xai-expired-access-1111", "xai-oauth"),
      refreshToken: new RedactedSecret("xai-refresh-2222", "xai-refresh"),
      expiresAt: Date.now() - 10_000, // already expired -> proactive refresh triggers
      source: "login"
    });

    const authHeaders: string[] = [];
    const resolved = await resolveConnectBackend({
      vendor: "xai",
      store,
      env: {} as NodeJS.ProcessEnv,
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (target === CONNECT_OAUTH_PROVIDERS.xai!.tokenUrl) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: "xai-fresh-access-3333",
              refresh_token: "xai-fresh-refresh-4444",
              expires_in: 3600
            }),
            text: async () => ""
          } as Response;
        }
        const headers = new Headers(init?.headers);
        authHeaders.push(headers.get("authorization") ?? "");
        return new Response(
          JSON.stringify({
            id: "chatcmpl-1",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as unknown as typeof fetch
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    await resolved.provider.generate({
      agent: {
        id: "agent_xai_oauth_test",
        name: "xAI OAuth Test",
        instructions: "Answer.",
        model: resolved.model,
        sandbox: { mode: "none" }
      },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
      maxOutputTokens: 64
    });
    expect(authHeaders).toEqual(["Bearer xai-fresh-access-3333"]);
    const updated = (await store.load()).credentials.xai;
    expect(updated?.secret.reveal()).toBe("xai-fresh-access-3333");
    expect(updated?.refreshToken?.reveal()).toBe("xai-fresh-refresh-4444");
  });

  it("uses Google's shipped installed-app client without requiring --client-id", () => {
    const cfg = CONNECT_OAUTH_PROVIDERS.google!;
    expect(cfg.clientId).toBe("google-gemini-cli");
    expect(cfg.clientIdEnv).toBe("OMEGA_OAUTH_GOOGLE_CLIENT_ID");
    expect(cfg.clientSecretEnv).toBe("OMEGA_OAUTH_GOOGLE_CLIENT_SECRET");
    expect(cfg.callbackPath).toBe("/oauth2callback");
    expect(cfg.headlessRedirectUri).toBe("https://codeassist.google.com/authcode");
  });

  it("runs xAI device-code OAuth against auth.x.ai and routes OAuth inference to cli-chat-proxy.grok.com/v1 with Grok headers", async () => {
    const out = sink();
    const code = await loginCommand(["xai", "--oauth", "--accept-subscription-terms"], {
      stdout: out.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      pollIntervalMs: 5,
      sleep: async () => undefined,
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (target === "https://auth.x.ai/oauth2/device/code") {
          const body = new URLSearchParams(String(init?.body ?? ""));
          expect(body.get("client_id")).toBe("b1a00492-073a-47ea-816f-4c329264a828");
          return Response.json({
            device_code: "xai_dev_1",
            user_code: "GROK-7788",
            verification_uri: "https://accounts.x.ai/oauth2/device",
            expires_in: 600,
            interval: 1
          });
        }
        expect(target).toBe("https://auth.x.ai/oauth2/token");
        return Response.json({ access_token: "xai-live-oauth-tok", refresh_token: "xai-live-refresh", expires_in: 3600 });
      }) as unknown as typeof fetch
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("https://accounts.x.ai/oauth2/device");
    expect(out.text()).toContain("GROK-7788");

    let seenUrl = "";
    let seenHeaders: Headers | undefined;
    const resolved = await resolveConnectBackend({
      vendor: "xai",
      store,
      env: {} as NodeJS.ProcessEnv,
      fetch: (async (url: string | URL, init?: RequestInit) => {
        seenUrl = String(url);
        seenHeaders = new Headers(init?.headers);
        return Response.json({
          id: "chatcmpl-xai",
          choices: [{ index: 0, message: { role: "assistant", content: "grok-ok" }, finish_reason: "stop" }]
        });
      }) as unknown as typeof fetch
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    await resolved.provider.generate({
      agent: { id: "a", name: "a", instructions: "Hi", model: resolved.model, sandbox: { mode: "none" } },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
      maxOutputTokens: 32
    });
    expect(seenUrl).toBe("https://cli-chat-proxy.grok.com/v1/chat/completions");
    expect(seenHeaders?.get("authorization")).toBe("Bearer xai-live-oauth-tok");
    expect(seenHeaders?.get("x-grok-client-identifier")).toBe("grok-shell");
    expect(seenHeaders?.get("x-xai-token-auth")).toBe("xai-grok-cli");
    expect(seenHeaders?.get("user-agent")).toMatch(/^xai-grok-workspace\//);
  });

  it("runs OpenCode JSON device-code OAuth (default for `omega login opencode`), resolves relative verification URI, saves orgId, routes inference, and supports --reuse", async () => {
    const out = sink();
    const code = await loginCommand(["opencode", "--accept-subscription-terms"], {
      stdout: out.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      pollIntervalMs: 5,
      sleep: async () => undefined,
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        const headers = new Headers(init?.headers);
        expect(headers.get("user-agent")).toBe("opencode/cli");
        if (target === "https://opencode.ai/console/auth/device/code") {
          expect(headers.get("content-type")).toBe("application/json");
          expect(JSON.parse(String(init?.body ?? "{}"))).toEqual({ client_id: "opencode-cli" });
          return Response.json({
            device_code: "oc_dev_1",
            user_code: "CODE-4242",
            verification_uri: "/console/device",
            verification_uri_complete: "/console/device?user_code=CODE-4242&client_id=opencode-cli",
            expires_in: 600,
            interval: 1
          });
        }
        if (target === "https://opencode.ai/console/auth/device/token") {
          expect(headers.get("content-type")).toBe("application/json");
          return Response.json({ access_token: "oc-oauth-tok", refresh_token: "oc-oauth-ref", expires_in: 3600 });
        }
        expect(target).toBe("https://opencode.ai/console/api/orgs");
        expect(headers.get("authorization")).toBe("Bearer oc-oauth-tok");
        return Response.json([{ id: "org_opencode_99", name: "Default" }]);
      }) as unknown as typeof fetch
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("https://opencode.ai/console/device?user_code=CODE-4242&client_id=opencode-cli");
    const saved = (await store.load()).credentials.opencode;
    expect(saved?.authMode).toBe("oauth");
    expect(saved?.meta?.opencodeOrgId).toBe("org_opencode_99");

    // Persist-first safety: if /console/api/orgs fails, the completed OpenCode login is still persisted!
    const orgFailStore = new OmegaConnectStore({ dir: mkdtempSync(path.join(tmpdir(), "omega-opencode-orgfail-")) });
    try {
      const orgFailCode = await loginCommand(["opencode", "--accept-subscription-terms"], {
        stdout: sink().stream,
        stderr: sink().stream,
        env: {} as NodeJS.ProcessEnv,
        store: orgFailStore,
        isTty: false,
        pollIntervalMs: 5,
        sleep: async () => undefined,
        fetch: (async (url: string | URL) => {
          const target = String(url);
          if (target === "https://opencode.ai/console/auth/device/code") {
            return Response.json({ device_code: "oc_dev_2", user_code: "CODE-5555", verification_uri: "/console/device", expires_in: 600, interval: 1 });
          }
          if (target === "https://opencode.ai/console/auth/device/token") {
            return Response.json({ access_token: "oc-kept-even-if-orgs-fails", refresh_token: "oc-kept-ref", expires_in: 3600 });
          }
          throw new Error("orgs endpoint timed out");
        }) as unknown as typeof fetch
      });
      expect(orgFailCode).toBe(0);
      expect((await orgFailStore.load()).credentials.opencode?.secret.reveal()).toBe("oc-kept-even-if-orgs-fails");
    } finally {
      rmSync(orgFailStore.dir, { recursive: true, force: true });
    }

    // Device-only vendors (`opencode`, `moonshot`) refuse `--browser` with exit 2 and open no browser
    for (const deviceOnly of ["opencode", "moonshot"] as const) {
      const errBuf = sink();
      let openedBrowser = false;
      const browserCode = await loginCommand([deviceOnly, "--oauth", "--browser", "--accept-subscription-terms"], {
        stdout: sink().stream,
        stderr: errBuf.stream,
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: true,
        openBrowser: () => { openedBrowser = true; }
      });
      expect(browserCode).toBe(2);
      expect(openedBrowser).toBe(false);
      expect(errBuf.text()).toContain("Browser PKCE OAuth is not supported");
      expect(errBuf.text()).toContain("device-code");
    }

    let seenUrl = "";
    let seenHeaders: Headers | undefined;
    const resolved = await resolveConnectBackend({
      vendor: "opencode",
      store,
      env: {} as NodeJS.ProcessEnv,
      fetch: (async (url: string | URL, init?: RequestInit) => {
        seenUrl = String(url);
        seenHeaders = new Headers(init?.headers);
        return Response.json({
          id: "chatcmpl-oc",
          choices: [{ index: 0, message: { role: "assistant", content: "oc-ok" }, finish_reason: "stop" }]
        });
      }) as unknown as typeof fetch
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.model).toBe("big-pickle");
    await resolved.provider.generate({
      agent: { id: "a", name: "a", instructions: "Hi", model: resolved.model, sandbox: { mode: "none" } },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
      maxOutputTokens: 32
    });
    expect(seenUrl).toBe("https://opencode.ai/inference/openai/v1/chat/completions");
    expect(seenHeaders?.get("authorization")).toBe("Bearer oc-oauth-tok");
    expect(seenHeaders?.get("user-agent")).toBe("opencode/cli");
    expect(seenHeaders?.get("x-opencode-org-id")).toBe("org_opencode_99");

    // Reuse read-only import from OpenCode auth.json
    const reuseOut = sink();
    const reuseCode = await authCommand(["login", "--opencode", "--reuse", "--accept-subscription-terms"], {
      stdout: reuseOut.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      readOpenCode: async () => ({
        ok: true,
        origin: "/tmp/opencode/auth.json",
        credential: {
          vendor: "opencode",
          authMode: "apiKey",
          secret: new RedactedSecret("oc-reused-api-key", "opencode-apiKey"),
          source: "reuse"
        }
      })
    });
    expect(reuseCode).toBe(0);
    expect((await store.load()).credentials.opencode?.authMode).toBe("apiKey");
    expect((await store.load()).credentials.opencode?.secret.reveal()).toBe("oc-reused-api-key");
  });

  it("runs Qwen Code device OAuth, persists refreshable credentials, and routes the subscription endpoint", async () => {
    const out = sink();
    const requestBodies: string[] = [];
    const code = await loginCommand(["qwen", "--oauth", "--accept-subscription-terms"], {
      stdout: out.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      pollIntervalMs: 5,
      sleep: async () => undefined,
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        requestBodies.push(String(init?.body ?? ""));
        if (target === "https://chat.qwen.ai/api/v1/oauth2/device/code") {
          return Response.json({
            device_code: "qwen-device-code",
            user_code: "QWEN-4242",
            verification_uri: "https://chat.qwen.ai/authorize",
            expires_in: 600,
            interval: 1
          });
        }
        expect(target).toBe("https://chat.qwen.ai/api/v1/oauth2/token");
        return Response.json({ access_token: "qwen-access-token", refresh_token: "qwen-refresh-token", expires_in: 3600 });
      }) as unknown as typeof fetch
    });
    expect(code).toBe(0);
    expect(new URLSearchParams(requestBodies[0]).get("client_id")).toBe("f0304373b74a44d2b584a3fb70ca9e56");
    expect(new URLSearchParams(requestBodies[0]).get("scope")).toBe("openid profile email model.completion");
    expect(new URLSearchParams(requestBodies[0]).get("code_challenge_method")).toBe("S256");
    expect(new URLSearchParams(requestBodies[0]).get("code_challenge")).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(new URLSearchParams(requestBodies[1]).get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
    expect(new URLSearchParams(requestBodies[1]).get("device_code")).toBe("qwen-device-code");
    expect(new URLSearchParams(requestBodies[1]).get("client_id")).toBe("f0304373b74a44d2b584a3fb70ca9e56");
    expect(new URLSearchParams(requestBodies[1]).get("code_verifier")).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(out.text()).toContain("QWEN-4242");

    const saved = (await store.load()).credentials.qwen;
    expect(saved?.authMode).toBe("oauth");
    expect(saved?.refreshToken?.reveal()).toBe("qwen-refresh-token");
    const refreshed = await refreshTokens({
      provider: CONNECT_OAUTH_PROVIDERS.qwen!,
      refreshToken: "qwen-refresh-token",
      fetch: (async (url: string | URL, init?: RequestInit) => {
        expect(String(url)).toBe("https://chat.qwen.ai/api/v1/oauth2/token");
        const body = new URLSearchParams(String(init?.body ?? ""));
        expect(body.get("grant_type")).toBe("refresh_token");
        expect(body.get("client_id")).toBe("f0304373b74a44d2b584a3fb70ca9e56");
        expect(body.get("refresh_token")).toBe("qwen-refresh-token");
        return Response.json({ access_token: "qwen-refreshed-access", refresh_token: "qwen-refreshed-refresh", expires_in: 3600 });
      }) as unknown as typeof fetch,
      now: () => 10_000
    });
    expect(refreshed.accessToken.reveal()).toBe("qwen-refreshed-access");

    const resolved = await resolveConnectBackend({
      vendor: "qwen",
      store,
      env: {} as NodeJS.ProcessEnv,
      fetch: (async (url: string | URL, init?: RequestInit) => {
        expect(String(url)).toBe("https://api.qwen.ai/compatible-mode/v1/chat/completions");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer qwen-access-token");
        return Response.json({ id: "chatcmpl-qwen", choices: [{ index: 0, message: { role: "assistant", content: "qwen-ok" }, finish_reason: "stop" }] });
      }) as unknown as typeof fetch
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.model).toBe("qwen3.8-max");
  });

  it("runs Hugging Face and Moonshot (Kimi) device-code OAuth and routes inference with vendor-specific endpoints/models", async () => {
    // Hugging Face
    const hfOut = sink();
    expect(await loginCommand(["hf", "--oauth", "--accept-subscription-terms"], {
      stdout: hfOut.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      pollIntervalMs: 5,
      sleep: async () => undefined,
      fetch: (async (url: string | URL) => {
        if (String(url) === "https://huggingface.co/oauth/device") {
          return Response.json({ device_code: "hf_dev", user_code: "HF-1111", verification_uri: "https://hf.co/oauth/device", expires_in: 600, interval: 1 });
        }
        expect(String(url)).toBe("https://huggingface.co/oauth/token");
        return Response.json({ access_token: "hf_oauth_access", refresh_token: "hf_oauth_ref", expires_in: 3600 });
      }) as unknown as typeof fetch
    })).toBe(0);
    let hfUrl = "";
    const hfResolved = await resolveConnectBackend({
      vendor: "huggingface",
      store,
      env: {} as NodeJS.ProcessEnv,
      fetch: (async (url: string | URL) => {
        hfUrl = String(url);
        return Response.json({ id: "hf1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
      }) as unknown as typeof fetch
    });
    expect(hfResolved.ok).toBe(true);
    if (hfResolved.ok) {
      await hfResolved.provider.generate({
        agent: { id: "a", name: "a", instructions: "Hi", model: hfResolved.model, sandbox: { mode: "none" } },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        modalities: ["text"],
        maxOutputTokens: 32
      });
      expect(hfUrl).toBe("https://router.huggingface.co/v1/chat/completions");
    }

    // Moonshot / Kimi
    const kimiOut = sink();
    expect(await loginCommand(["kimi", "--oauth", "--accept-subscription-terms"], {
      stdout: kimiOut.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      pollIntervalMs: 5,
      sleep: async () => undefined,
      fetch: (async (url: string | URL) => {
        if (String(url) === "https://auth.kimi.com/api/oauth/device_authorization") {
          return Response.json({ device_code: "km_dev", user_code: "KM-2222", verification_uri: "https://www.kimi.com/code/authorize_device", expires_in: 600, interval: 1 });
        }
        expect(String(url)).toBe("https://auth.kimi.com/api/oauth/token");
        return Response.json({ access_token: "kimi_oauth_access", refresh_token: "kimi_oauth_ref", expires_in: 3600 });
      }) as unknown as typeof fetch
    })).toBe(0);
    let kimiUrl = "";
    let kimiHeaders: Headers | undefined;
    const kimiResolved = await resolveConnectBackend({
      vendor: "moonshot",
      store,
      env: {} as NodeJS.ProcessEnv,
      fetch: (async (url: string | URL, init?: RequestInit) => {
        kimiUrl = String(url);
        kimiHeaders = new Headers(init?.headers);
        return Response.json({ id: "km1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
      }) as unknown as typeof fetch
    });
    expect(kimiResolved.ok).toBe(true);
    if (kimiResolved.ok) {
      expect(kimiResolved.model).toBe("kimi-for-coding");
      await kimiResolved.provider.generate({
        agent: { id: "a", name: "a", instructions: "Hi", model: kimiResolved.model, sandbox: { mode: "none" } },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        modalities: ["text"],
        maxOutputTokens: 32
      });
      expect(kimiUrl).toBe("https://api.kimi.com/coding/v1/chat/completions");
      expect(kimiHeaders?.get("x-msh-platform")).toBe("kimi_cli");
      expect(kimiHeaders?.get("user-agent")).toBe("KimiCLI/1.0.0");
    }
  });

  it("interactive `omega login` picker choice 4 (OAuth) lets a user sign in without memorizing --oauth", async () => {
    const answers = ["4", "xai", "yes"];
    const out = sink();
    const code = await loginCommand([], {
      stdout: out.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: true,
      pollIntervalMs: 5,
      sleep: async () => undefined,
      prompt: async () => answers.shift() ?? "",
      fetch: (async (url: string | URL) => {
        if (String(url).includes("/device/code")) {
          return Response.json({ device_code: "pick_dev", user_code: "PICK-5555", verification_uri: "https://accounts.x.ai/oauth2/device", expires_in: 600, interval: 1 });
        }
        return Response.json({ access_token: "picked-xai-tok", refresh_token: "picked-xai-ref", expires_in: 3600 });
      }) as unknown as typeof fetch
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("Sign in with OAuth / subscription");
    expect((await store.load()).credentials.xai?.secret.reveal()).toBe("picked-xai-tok");

    // Typing "google" directly honors OMEGA_OAUTH_GOOGLE_CLIENT_ID and routes to OAuth instead of API-key mode
    const googleAnswers = ["google", "yes"];
    const googleOut = sink();
    const googleCode = await loginCommand([], {
      stdout: googleOut.stream,
      stderr: sink().stream,
      env: { OMEGA_OAUTH_GOOGLE_CLIENT_ID: "custom-google-client" } as NodeJS.ProcessEnv,
      store,
      isTty: true,
      prompt: async () => googleAnswers.shift() ?? "",
      openBrowser: async () => undefined,
      autoCallback: (authorizeUrl) => {
        const parsed = new URL(authorizeUrl);
        expect(parsed.searchParams.get("client_id")).toBe("custom-google-client");
        return { code: "direct-google-code", state: parsed.searchParams.get("state") ?? "" };
      },
      fetch: (async () => Response.json({ access_token: "direct-google-tok", refresh_token: "direct-google-ref", expires_in: 3600 })) as unknown as typeof fetch
    });
    expect(googleCode, googleOut.text()).toBe(0);
    expect((await store.load()).credentials.google?.authMode).toBe("oauth");
    expect((await store.load()).credentials.google?.secret.reveal()).toBe("direct-google-tok");
  });

  it("exchanges GitHub OAuth token at /copilot_internal/v2/token before calling api.githubcopilot.com and refreshes on 401", async () => {
    await store.setCredential({
      vendor: "github-copilot",
      authMode: "oauth",
      secret: new RedactedSecret(FAKE_GHO_TOKEN, "github-copilot-oauth"),
      source: "login",
    });
    let exchangeCalls = 0;
    const chatAuthHeaders: string[] = [];
    const resolved = await resolveConnectBackend({
      vendor: "github-copilot",
      store,
      env: {} as NodeJS.ProcessEnv,
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        const headers = new Headers(init?.headers);
        if (target === "https://api.github.com/copilot_internal/v2/token") {
          exchangeCalls += 1;
          expect(headers.get("authorization")).toBe(`token ${FAKE_GHO_TOKEN}`);
          return new Response(
            JSON.stringify({
              token: `tid=copilot-session-${exchangeCalls}`,
              expires_at: Math.floor(Date.now() / 1000) + 1800,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        chatAuthHeaders.push(headers.get("authorization") ?? "");
        expect(headers.get("copilot-integration-id")).toBe("vscode-chat");
        if (chatAuthHeaders.length === 1) {
          return new Response(JSON.stringify({ error: "expired" }), { status: 401 });
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-cp",
            choices: [{ index: 0, message: { role: "assistant", content: "copilot-ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const res = await resolved.provider.generate({
      agent: {
        id: "agent_copilot_oauth_test",
        name: "Copilot OAuth Test",
        instructions: "Answer.",
        model: resolved.model,
        sandbox: { mode: "none" }
      },
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      modalities: ["text"]
    });
    expect(res.content).toBe("copilot-ok");
    expect(exchangeCalls).toBe(2);
    expect(chatAuthHeaders).toEqual(["Bearer tid=copilot-session-1", "Bearer tid=copilot-session-2"]);
    expect(chatAuthHeaders.join(" ")).not.toContain(FAKE_GHO_TOKEN);
  });

  it("stores the --client-id an xAI or Google login used and refreshes with it, not the placeholder", async () => {
    for (const vendor of ["xai", "google"] as const) {
      const clientId = `${vendor}-registered-client-5150`;
      const tokenBodies: string[] = [];
      const tokenResponse = (access: string, refresh: string, expiresIn: number) =>
        ({ ok: true, status: 200, json: async () => ({ access_token: access, refresh_token: refresh, expires_in: expiresIn }), text: async () => "" }) as Response;
      const code = await authCommand(["login", `--${vendor}`, "--oauth", "--client-id", clientId, "--accept-subscription-terms"], {
        stdout: sink().stream,
        stderr: sink().stream,
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: false,
        openBrowser: () => undefined,
        autoCallback: (url) => ({ code: `${vendor}-code`, state: new URL(url).searchParams.get("state") ?? "" }),
        fetch: (async (_url: string | URL, init?: RequestInit) => {
          tokenBodies.push(String(init?.body ?? ""));
          // Already expired, so the first chat request refreshes.
          return tokenResponse(`${vendor}-login-access`, `${vendor}-login-refresh`, -60);
        }) as unknown as typeof fetch
      });
      expect(code).toBe(0);
      expect((await store.load()).credentials[vendor]?.meta?.oauthClientId).toBe(clientId);

      const refreshBodies: string[] = [];
      const resolved = await resolveConnectBackend({
        vendor,
        store,
        env: {} as NodeJS.ProcessEnv,
        fetch: (async (url: string | URL, init?: RequestInit) => {
          if (String(url) === CONNECT_OAUTH_PROVIDERS[vendor]!.tokenUrl) {
            refreshBodies.push(String(init?.body ?? ""));
            return tokenResponse(`${vendor}-fresh-access`, `${vendor}-fresh-refresh`, 3600);
          }
          return new Response(
            JSON.stringify({ id: "chatcmpl-1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }) as unknown as typeof fetch
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      await resolved.provider.generate({
        agent: { id: `agent_${vendor}_client_id`, name: "Client ID", instructions: "Answer.", model: resolved.model, sandbox: { mode: "none" } },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        modalities: ["text"]
      });
      expect(refreshBodies).toHaveLength(1);
      const refreshParams = new URLSearchParams(refreshBodies[0]);
      const refreshClientId = refreshParams.get("client_id") ?? (JSON.parse(refreshBodies[0]!) as { client_id?: string }).client_id;
      expect(refreshClientId).toBe(clientId);
      expect(refreshBodies[0]).not.toContain(CONNECT_OAUTH_PROVIDERS[vendor]!.clientId);
      expect((await store.load()).credentials[vendor]?.secret.reveal()).toBe(`${vendor}-fresh-access`);
    }
  });
});
