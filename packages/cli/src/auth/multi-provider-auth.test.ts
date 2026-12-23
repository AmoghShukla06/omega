import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ALL_AUTH_PROVIDERS,
  authKeyringFileMode,
  connectProviderWithToken,
  generatePkcePair,
  getProviderCredential,
  listProviderSummaries,
  loadAuthKeyring,
  maskSecret,
  multiProviderAuthCommand,
  multiProviderLoginCommand,
  refreshProviderTokenIfNeeded,
  removeProviderCredential,
  resolveModelSubscriptionBacking,
  runStandardDeviceCodeFlow,
  runStandardOAuthPkceFlow,
  subscribeCliCommand,
  switchActiveProvider
} from "./index.js";
import { loadGatewayAuth, resolveGatewayAuthPath, saveGatewayAuth } from "../gateway-auth-store.js";
import { SubscribeCardOverlay } from "../chat/tui/components/SubscribeCardOverlay.js";
import { AuthProvidersOverlay } from "../chat/tui/components/AuthProvidersOverlay.js";
import { GatewayModelPicker } from "../chat/tui/components/GatewayModelPicker.js";
import { DESIGNER_TUI_THEMES } from "../chat/tui/themes.js";
import { resolveTuiSlash } from "../chat/tui/slash.js";
// Loaded here, because saving a key loads it on first use and a test's time limit should not cover that.
import "../connect/core-file-lock.js";

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\x1b\]8;;[^\x07]*\x07/g, "");
}

function expectRowsWithin(frame: string, columns: number): void {
  for (const line of frame.split("\n")) expect(line.length, line).toBeLessThanOrEqual(columns);
}

describe("Wave-11 Direct Future AGI Subscription + Multi-Provider OAuth 2.0 Keyring", () => {
  const dirs: string[] = [];
  let oauthServer: Server;
  let oauthBaseUrl = "";
  let devicePollCount = 0;

  beforeAll(async () => {
    oauthServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        const params = new URLSearchParams(bodyStr);

        if (req.url === "/oauth/token") {
          const grant = params.get("grant_type");
          if (grant === "authorization_code") {
            const code = params.get("code");
            const verifier = params.get("code_verifier");
            if (code === "valid-auth-code" && verifier && verifier.length >= 32) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  access_token: "oauth_access_secret_pkce_99887766",
                  refresh_token: "oauth_refresh_secret_pkce_11223344",
                  expires_in: 3600,
                  token_type: "Bearer"
                })
              );
              return;
            }
          }
          if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
            devicePollCount += 1;
            if (devicePollCount === 1) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "authorization_pending" }));
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: "oauth_device_secret_token_55443322",
                refresh_token: "oauth_device_refresh_77665544",
                expires_in: 1800,
                token_type: "Bearer"
              })
            );
            return;
          }
          if (grant === "refresh_token") {
            if (params.get("refresh_token") === "oauth_refresh_secret_pkce_11223344") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  access_token: "oauth_rotated_access_secret_aabbccdd",
                  refresh_token: "oauth_rotated_refresh_secret_eeff0011",
                  expires_in: 7200
                })
              );
              return;
            }
          }
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }

        if (req.url === "/oauth/device") {
          devicePollCount = 0;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              device_code: "dev_code_12345",
              user_code: "OMEG-7742",
              verification_uri: `${oauthBaseUrl}/verify`,
              verification_uri_complete: `${oauthBaseUrl}/verify?user_code=OMEG-7742`,
              expires_in: 300,
              interval: 1
            })
          );
          return;
        }

        if (req.url === "/v1/billing/credits") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              orgId: "org_test",
              plan: "pro",
              currency: "USD",
              balanceUsd: 38.4,
              monthlySpendUsd: 4.15,
              topUpUrl: "https://app.futureagi.com/dashboard/settings/billing",
              transactions: []
            })
          );
          return;
        }

        res.writeHead(404);
        res.end("not found");
      });
    });

    await new Promise<void>((resolve) => {
      oauthServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = oauthServer.address() as AddressInfo;
    oauthBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => oauthServer.close(() => resolve()));
  });

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeEnv(): NodeJS.ProcessEnv {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-auth-test-"));
    dirs.push(dir);
    return { ...process.env, OMEGA_HOME: dir };
  }

  it("generates valid RFC 7636 S256 PKCE pairs and completes loopback OAuth PKCE + automatic refresh at mode 0600", async () => {
    const pkce = generatePkcePair();
    const expectedChallenge = createHash("sha256").update(pkce.codeVerifier).digest("base64url");
    expect(pkce.codeChallenge).toBe(expectedChallenge);
    expect(pkce.codeChallengeMethod).toBe("S256");

    const env = makeEnv();
    const pkceResult = await runStandardOAuthPkceFlow({
      provider: "openai",
      authorizeUrl: `${oauthBaseUrl}/oauth/authorize`,
      tokenUrl: `${oauthBaseUrl}/oauth/token`,
      clientId: "test-org-registered-client-id",
      scopes: ["openid", "offline_access"],
      accountLabel: "dev@example.com",
      env,
      onAuthorizeUrl: async ({ redirectUri, state, codeChallenge }) => {
        expect(codeChallenge.length).toBeGreaterThan(20);
        // Simulate browser loopback redirect with exact CSRF state.
        await fetch(`${redirectUri}?code=valid-auth-code&state=${encodeURIComponent(state)}`);
      }
    });

    expect(pkceResult.summary.connected).toBe(true);
    expect(pkceResult.summary.authMethod).toBe("oauth_pkce");
    expect(pkceResult.summary.hasRefreshToken).toBe(true);
    expect(pkceResult.summary.maskedToken).toBe("••••••••7766");
    // Hard security invariant: raw token NEVER in summary or mode != 0600.
    expect(JSON.stringify(pkceResult.summary)).not.toContain("oauth_access_secret_pkce_99887766");
    expect(authKeyringFileMode(env)).toBe(0o600);

    // Automatic refresh-token rotation updates ~/.omega/auth.json atomically at 0600.
    const refreshed = await refreshProviderTokenIfNeeded({
      provider: "openai",
      force: true,
      env
    });
    expect(refreshed.refreshed).toBe(true);
    expect(refreshed.credential?.accessToken).toBe("oauth_rotated_access_secret_aabbccdd");
    expect(refreshed.credential?.refreshToken).toBe("oauth_rotated_refresh_secret_eeff0011");
    expect(authKeyringFileMode(env)).toBe(0o600);
  });

  it("rejects OAuth PKCE callback with mismatched CSRF state", async () => {
    const env = makeEnv();
    await expect(
      runStandardOAuthPkceFlow({
        provider: "google",
        authorizeUrl: `${oauthBaseUrl}/oauth/authorize`,
        tokenUrl: `${oauthBaseUrl}/oauth/token`,
        clientId: "test-google-client-id",
        env,
        onAuthorizeUrl: async ({ redirectUri }) => {
          await fetch(`${redirectUri}?code=valid-auth-code&state=forged_state_xyz`);
        }
      })
    ).rejects.toThrow(/state mismatch/i);
  });

  it("completes RFC 8628 Device-Code flow (pending -> approved) with zero leaked tokens", async () => {
    const env = makeEnv();
    let seenCode = "";
    const result = await runStandardDeviceCodeFlow({
      provider: "github-copilot",
      deviceAuthorizationUrl: `${oauthBaseUrl}/oauth/device`,
      tokenUrl: `${oauthBaseUrl}/oauth/token`,
      clientId: "test-github-oauth-app-id",
      env,
      pollIntervalMs: 10,
      sleep: async () => undefined,
      onDevicePrompt: ({ userCode }) => {
        seenCode = userCode;
      }
    });

    expect(seenCode).toBe("OMEG-7742");
    expect(result.summary.connected).toBe(true);
    expect(result.summary.authMethod).toBe("oauth_device");
    expect(result.summary.maskedToken).toBe("••••••••3322");
    expect(JSON.stringify(result.summary)).not.toContain("oauth_device_secret_token_55443322");
    expect(authKeyringFileMode(env)).toBe(0o600);
  });

  it("manages multi-provider keyring CLI (`login --provider`, `auth list|switch|remove`), preserves Gateway auth, and echoes ZERO secrets", async () => {
    const env = makeEnv();
    const anthropicFixture = "fixture-aaaa-aaaa-7654";
    const googleFixture = "fixture-bbbb-bbbb-1234";
    const gatewayFixture = "fixture-cccc-cccc-4321";

    // Connect Future AGI Gateway first (Wave-10 v1 compatibility)
    saveGatewayAuth(
      {
        gatewayUrl: oauthBaseUrl,
        authMode: "api_key",
        accessToken: gatewayFixture,
        user: { id: "u1", email: "founder@example.com", name: "Founder" },
        org: { id: "o1", name: "Future AGI", plan: "pro" },
        cachedBalanceUsd: 38.4
      },
      env
    );

    let out = "";
    const io = {
      stdout: { write(v: string) { out += v; return true; } },
      stderr: { write(v: string) { out += v; return true; } },
      env
    };

    // Connect Anthropic and Google via CLI `--provider`
    expect(await multiProviderLoginCommand(["--provider", "anthropic", "--api-key", anthropicFixture], io)).toBe(0);
    expect(out).not.toContain(anthropicFixture);
    expect(out).toContain("••••••••7654");

    out = "";
    expect(await multiProviderLoginCommand(["--provider", "google", "--api-key", googleFixture, "--json"], io)).toBe(0);
    expect(out).not.toContain(googleFixture);
    expect(JSON.parse(out).ok).toBe(true);

    // Gateway auth v1 loader STILL works cleanly alongside multi-provider entries!
    const gw = loadGatewayAuth(env);
    expect(gw?.accessToken).toBe(gatewayFixture);
    expect(authKeyringFileMode(env)).toBe(0o600);

    // `omega auth list --json` lists all 7 providers and leaks ZERO tokens
    out = "";
    expect(await multiProviderAuthCommand(["list", "--json"], io)).toBe(0);
    expect(out).not.toContain(anthropicFixture);
    expect(out).not.toContain(googleFixture);
    expect(out).not.toContain(gatewayFixture);
    const listed = JSON.parse(out) as { activeProvider: string; providers: Array<{ provider: string; connected: boolean }> };
    expect(listed.providers).toHaveLength(ALL_AUTH_PROVIDERS.length);
    expect(listed.activeProvider).toBe("google");

    // `omega auth switch future-agi`
    out = "";
    expect(await multiProviderAuthCommand(["switch", "future-agi"], io)).toBe(0);
    expect(loadAuthKeyring(env).activeProvider).toBe("future-agi");

    // `omega auth remove google`
    out = "";
    expect(await multiProviderAuthCommand(["remove", "google"], io)).toBe(0);
    expect(getProviderCredential("google", env)).toBeUndefined();
    expect(readFileSync(resolveGatewayAuthPath(env), "utf8")).not.toContain(googleFixture);
    expect(maskSecret("short")).toBe("••••••••");
  });

  it("never offers or starts OAuth for Anthropic on `login --provider` and points to the API-key route", async () => {
    const env = makeEnv();
    delete env["ANTHROPIC_API_KEY"];
    delete env["OPENAI_API_KEY"];
    let out = "";
    let flowStarted = 0;
    const io = {
      stdout: { write(v: string) { out += v; return true; } },
      stderr: { write(v: string) { out += v; return true; } },
      env,
      fetchImpl: (async () => { flowStarted++; throw new Error("no OAuth request may be sent"); }) as unknown as typeof fetch,
      openBrowser: () => { flowStarted++; },
      onAuthorizeUrl: () => { flowStarted++; },
      onDevicePrompt: () => { flowStarted++; }
    };

    // No credential: the hint names the API key and never --oauth / --device / --client-id.
    for (const provider of ["anthropic", "claude"]) {
      out = "";
      expect(await multiProviderLoginCommand(["--provider", provider], io)).toBe(1);
      expect(out).toContain("--api-key");
      expect(out).toContain("ANTHROPIC_API_KEY");
      expect(out).not.toMatch(/--oauth|--device|--client-id/);
    }

    // OAuth flags are refused before any flow starts, even with a client id and endpoints.
    const endpoints = ["--client-id", "cid", "--authorize-url", `${oauthBaseUrl}/oauth/authorize`, "--token-url", `${oauthBaseUrl}/oauth/token`, "--device-url", `${oauthBaseUrl}/oauth/device`, "--no-open"];
    for (const flag of ["--oauth", "--pkce", "--device"]) {
      out = "";
      expect(await multiProviderLoginCommand(["--provider", "anthropic", flag, ...endpoints], io)).toBe(2);
      expect(out).toContain("OAuth sign-in isn't available for anthropic");
      expect(out).toContain("--api-key");
      out = "";
      expect(await multiProviderLoginCommand(["--provider", "anthropic", flag, ...endpoints, "--json"], io)).toBe(2);
      expect(JSON.parse(out)).toMatchObject({ ok: false });
    }
    expect(flowStarted).toBe(0);
    expect(getProviderCredential("anthropic", env)).toBeUndefined();

    // Help for Anthropic lists no OAuth options.
    out = "";
    expect(await multiProviderLoginCommand(["--provider", "anthropic", "--help"], io)).toBe(0);
    expect(out).not.toMatch(/--oauth|--pkce|--device/);
    expect(out).toContain("--api-key");

    // Other providers keep their OAuth hint and help.
    out = "";
    expect(await multiProviderLoginCommand(["--provider", "openai"], io)).toBe(1);
    expect(out).toContain("--oauth / --device");
    out = "";
    expect(await multiProviderLoginCommand(["--provider", "openai", "--help"], io)).toBe(0);
    expect(out).toContain("--oauth, --pkce");
    expect(out).toContain("--device");
  });

  it("renders `/subscribe` canonical Pricing V2 plans (Developer $0 · Team $29/mo ($312/yr) · Business $150/mo ($1,620/yr) · Enterprise from $30K/yr, 0% model markup, active vCPU-only billing) and `/model` subscription backing badges", async () => {
    const env = makeEnv();
    saveGatewayAuth(
      {
        gatewayUrl: oauthBaseUrl,
        authMode: "device",
        accessToken: "fi_gw_token_99990000",
        user: { id: "u1", email: "dev@example.com", name: "Dev" },
        org: { id: "o1", name: "Future AGI", plan: "team" },
        cachedBalanceUsd: 38.4
      },
      env
    );
    connectProviderWithToken({ provider: "openai", token: "sk-openai-test-0001", authMethod: "api_key", setActive: false, env });
    connectProviderWithToken({ provider: "anthropic", token: "sk-ant-test-0002", authMethod: "api_key", setActive: false, env });

    // CLI `omega subscribe`
    let subOut = "";
    const exitCode = await subscribeCliCommand([], {
      stdout: { write(v: string) { subOut += v; return true; } },
      stderr: { write(v: string) { subOut += v; return true; } },
      env
    });
    expect(exitCode).toBe(0);
    expect(subOut).toContain("Developer");
    expect(subOut).toContain("$0");
    expect(subOut).toContain("Team");
    expect(subOut).toContain("$29/mo ($312/yr)");
    expect(subOut).toContain("Business");
    expect(subOut).toContain("$150/mo ($1,620/yr)");
    expect(subOut).toContain("from $30K/yr");
    expect(subOut).toContain("Enterprise");
    expect(subOut).toContain("Custom");
    expect(subOut).toContain("0% model markup");
    expect(subOut).toContain("Active vCPU-only billing");
    expect(subOut).toContain("$0.048/vCPU-h");
    expect(subOut).toContain("$0.00 paused/idle");
    expect(subOut).not.toContain("$0.015/GiB-h");
    expect(subOut).toContain("$38.40 USD");
    expect(subOut).not.toContain("fi_gw_token_99990000");

    // Verify `/subscribe` and `/migrate` slash routing
    expect(resolveTuiSlash("/subscribe")).toEqual({ kind: "subscribe" });
    expect(resolveTuiSlash("/migrate")).toEqual({ kind: "migrate", argv: [] });
    expect(resolveTuiSlash("/migrate apply --dry-run")).toEqual({ kind: "migrate", argv: ["apply", "--dry-run"] });

    // Verify SubscribeCardOverlay TUI rendering
    const subFrame = stripAnsi(
      render(
        createElement(SubscribeCardOverlay, {
          theme: DESIGNER_TUI_THEMES["future-agi"],
          data: {
            authenticated: true,
            activePlan: "team",
            accountLabel: "dev@example.com",
            orgName: "Future AGI",
            balanceUsd: 38.4,
            monthlySpendUsd: 4.15,
            subscribeUrl: "https://app.futureagi.com/dashboard/settings/pricing",
            topUpUrl: "https://app.futureagi.com/dashboard/settings/billing"
          },
          columns: 114
        })
      ).lastFrame() ?? ""
    );
    expect(subFrame).toContain("Developer");
    expect(subFrame).toContain("$29/mo ($312/yr)");
    expect(subFrame).toContain("Business");
    expect(subFrame).toContain("$150/mo ($1,620/yr)");
    expect(subFrame).toContain("from $30K/yr");
    expect(subFrame).toContain("0% model markup");
    expect(subFrame).toContain("Active vCPU-only billing");
    expect(subFrame).toContain("$0.048/vCPU-h");
    expect(subFrame).toContain("$0.00 paused/idle");
    expect(subFrame).not.toContain("$0.015/GiB-h");
    for (const columns of [20, 16]) {
      const narrow = stripAnsi(
        render(
          createElement(SubscribeCardOverlay, {
            theme: DESIGNER_TUI_THEMES["future-agi"],
            data: {
              authenticated: true,
              activePlan: "team",
              accountLabel: "dev@example.com",
              orgName: "Future AGI",
              balanceUsd: 38.4,
              monthlySpendUsd: 4.15,
              subscribeUrl: "https://app.futureagi.com/dashboard/settings/pricing",
              topUpUrl: "https://app.futureagi.com/dashboard/settings/billing"
            },
            columns
          })
        ).lastFrame() ?? ""
      );
      expectRowsWithin(narrow, columns);
    }

    // Verify AuthProvidersOverlay TUI rendering (zero raw secrets)
    const summaries = listProviderSummaries(env);
    const authFrame = stripAnsi(
      render(
        createElement(AuthProvidersOverlay, {
          theme: DESIGNER_TUI_THEMES["future-agi"],
          providers: summaries,
          activeProvider: "future-agi",
          columns: 114
        })
      ).lastFrame() ?? ""
    );
    expect(authFrame).toContain("Multi-Provider Auth & Subscription Keyring");
    expect(authFrame).toContain("Future AGI Gateway");
    expect(authFrame).toContain("OpenAI");
    expect(authFrame).toContain("Anthropic");
    expect(authFrame).not.toContain("fi_gw_token_99990000");
    expect(authFrame).not.toContain("sk-openai-test-0001");
    expect(authFrame).not.toContain("sk-ant-test-0002");
    for (const columns of [20, 16]) {
      const narrow = stripAnsi(
        render(
          createElement(AuthProvidersOverlay, {
            theme: DESIGNER_TUI_THEMES["future-agi"],
            providers: summaries,
            activeProvider: "future-agi",
            columns
          })
        ).lastFrame() ?? ""
      );
      expectRowsWithin(narrow, columns);
    }

    // Verify `/model` subscription backing resolution (Future AGI Credits vs BYOK · OpenAI)
    expect(
      resolveModelSubscriptionBacking("anthropic/claude-sonnet-4-5", "anthropic", summaries, "future-agi").badge
    ).toBe("Future AGI Credits");

    switchActiveProvider("openai", env);
    const afterSwitch = listProviderSummaries(env);
    expect(
      resolveModelSubscriptionBacking("openai/gpt-5", "openai", afterSwitch, "openai").badge
    ).toBe("BYOK · OpenAI");

    // Verify GatewayModelPicker displays subscription backing badge cleanly
    const pickerFrame = stripAnsi(
      render(
        createElement(GatewayModelPicker, {
          theme: DESIGNER_TUI_THEMES["future-agi"],
          models: [
            {
              id: "openai/gpt-5",
              provider: "openai",
              contextWindow: 400000,
              pricing: { inputPerM: 1.25, outputPerM: 10.0 }
            },
            {
              id: "anthropic/claude-sonnet-4-5",
              provider: "anthropic",
              contextWindow: 200000,
              pricing: { inputPerM: 3.0, outputPerM: 15.0 }
            }
          ],
          connectedProviders: summaries,
          activeProvider: "future-agi",
          columns: 116,
          onSelect: () => undefined
        })
      ).lastFrame() ?? ""
    );
    expect(pickerFrame).toContain("Future AGI Credits");
  });
});
