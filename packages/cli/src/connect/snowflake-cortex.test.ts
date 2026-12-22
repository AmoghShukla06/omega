import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { authCommand } from "../auth-command.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore } from "./store.js";
import {
  CONNECT_OAUTH_VENDORS,
  normalizeSnowflakeAccount,
  resolveOAuthInferenceRoute,
  resolveOAuthProviderConfig,
} from "./providers.js";
import {
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  generatePkce,
  refreshTokens,
  runOAuthLogin,
} from "./oauth-flow.js";
import {
  oauthMethodToVendor,
  OAUTH_PROVIDER_MENU_ENTRIES,
  providerSignInMethods,
} from "../chat/tui/auth-menu-offers.js";

const ACCESS = "snowflake-access-token";
const REFRESH = "snowflake-refresh-token";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("Snowflake Cortex OAuth", () => {
  it("normalizes account identifiers and builds the account-scoped PKCE authorize URL", () => {
    expect(normalizeSnowflakeAccount("https://Acme-Org.snowflakecomputing.com")).toBe("acme-org");
    expect(() => normalizeSnowflakeAccount("https://acme.org/path")).toThrow(
      /Invalid Snowflake account/,
    );

    const provider = resolveOAuthProviderConfig("snowflake-cortex", {
      env: { SNOWFLAKE_ACCOUNT: "acme-org" } as NodeJS.ProcessEnv,
    })!;
    const pkce = generatePkce();
    const url = new URL(buildAuthorizeUrl(provider, "http://127.0.0.1:43210/", pkce));

    expect(url.origin).toBe("https://acme-org.snowflakecomputing.com");
    expect(url.pathname).toBe("/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("LOCAL_APPLICATION");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:43210/");
    expect(url.searchParams.get("scope")).toBe("refresh_token");
    expect(url.searchParams.get("code_challenge")).toBe(pkce.challenge);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(pkce.state);
  });

  it("uses the provider's ephemeral root callback in the browser flow", async () => {
    const provider = resolveOAuthProviderConfig("snowflake-cortex", {
      account: "acme-org",
      env: {} as NodeJS.ProcessEnv,
    })!;
    let callbackUrl = "";
    const result = await runOAuthLogin({
      provider,
      openBrowser: async () => undefined,
      autoCallback: (url, redirectUri) => {
        callbackUrl = redirectUri;
        return { code: "authorization-code", state: new URL(url).searchParams.get("state") ?? "" };
      },
      fetch: async () =>
        jsonResponse({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 600 }),
      now: () => 1_000,
    });
    expect(new URL(callbackUrl).pathname).toBe("/");
    expect(result.accessToken.reveal()).toBe(ACCESS);
  });

  it("exchanges and refreshes Snowflake tokens with the LOCAL_APPLICATION Basic header", async () => {
    const provider = resolveOAuthProviderConfig("snowflake-cortex", {
      account: "acme-org",
      env: {} as NodeJS.ProcessEnv,
    })!;
    const requests: Array<{ readonly url: string; readonly init: RequestInit }> = [];
    const fetchStub: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), init: init ?? {} });
      return jsonResponse({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 600 });
    };

    const exchanged = await exchangeCodeForTokens({
      provider,
      code: "authorization-code",
      verifier: "pkce-verifier",
      redirectUri: "http://127.0.0.1:43210/",
      state: "state",
      fetch: fetchStub,
      now: () => 1_000,
    });
    expect(exchanged.accessToken.reveal()).toBe(ACCESS);
    expect(exchanged.refreshToken?.reveal()).toBe(REFRESH);
    expect(requests[0]!.url).toBe("https://acme-org.snowflakecomputing.com/oauth/token-request");
    expect(new Headers(requests[0]!.init.headers).get("authorization")).toBe(
      "Basic TE9DQUxfQVBQTElDQVRJT046TE9DQUxfQVBQTElDQVRJT04=",
    );
    expect(String(requests[0]!.init.body)).toContain("grant_type=authorization_code");
    expect(String(requests[0]!.init.body)).toContain("client_id=LOCAL_APPLICATION");

    const refreshed = await refreshTokens({
      provider,
      refreshToken: REFRESH,
      fetch: fetchStub,
      now: () => 2_000,
    });
    expect(refreshed.accessToken.reveal()).toBe(ACCESS);
    expect(String(requests[1]!.init.body)).toContain("grant_type=refresh_token");
    expect(String(requests[1]!.init.body)).toContain("refresh_token=snowflake-refresh-token");
  });

  it("routes OAuth inference to the selected Snowflake account and exposes the TUI login entry", () => {
    expect(
      resolveOAuthInferenceRoute("snowflake-cortex", {} as NodeJS.ProcessEnv, {
        snowflakeAccount: "acme-org",
      }),
    ).toEqual({
      baseUrl: "https://acme-org.snowflakecomputing.com/api/v2/cortex/v1",
    });
    expect(CONNECT_OAUTH_VENDORS).toContain("snowflake-cortex");
    const entry = OAUTH_PROVIDER_MENU_ENTRIES.find(
      (candidate) => candidate.vendor === "snowflake-cortex",
    )!;
    expect(oauthMethodToVendor(entry.method)).toBe("snowflake-cortex");
    expect(providerSignInMethods("snowflake-cortex").map((method) => method.kind)).toEqual([
      "oauth",
      "api-key",
      "gateway",
    ]);
  });

  it("logs out of snowflake-cortex cleanly without SNOWFLAKE_ACCOUNT in env (with or without stored meta)", async () => {
    const sink = () => {
      const chunks: string[] = [];
      return {
        stream: new Writable({
          write(chunk, _enc, cb) {
            chunks.push(String(chunk));
            cb();
          },
        }),
        text: () => chunks.join(""),
      };
    };

    for (const meta of [{ snowflakeAccount: "acme-org" }, undefined] as const) {
      const home = mkdtempSync(path.join(tmpdir(), "omega-snowflake-logout-"));
      try {
        const store = new OmegaConnectStore({ dir: home });
        await store.setCredential({
          vendor: "snowflake-cortex",
          authMode: "oauth",
          secret: new RedactedSecret("sf-access-token"),
          refreshToken: new RedactedSecret("sf-refresh-token"),
          ...(meta !== undefined ? { meta } : {}),
        });
        const out = sink();
        const err = sink();
        const code = await authCommand(["logout", "snowflake-cortex"], {
          stdout: out.stream,
          stderr: err.stream,
          env: {} as NodeJS.ProcessEnv,
          store,
          isTty: false,
        });
        expect(code).toBe(0);
        expect(err.text()).toBe("");
        const after = await store.load();
        expect(after.credentials["snowflake-cortex"]).toBeUndefined();
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });
});
