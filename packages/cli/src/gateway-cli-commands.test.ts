import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import {
  GatewayInsufficientCreditsError,
  getLatestGatewayBillingSnapshot,
  isGatewayInsufficientCreditsError,
  resetGatewayBillingSnapshot,
  subscribeGatewayBillingUpdates,
  withGatewayRunBilling
} from "./chat/gateway-billed-cost.js";
import { gatewayAuthFileMode, loadGatewayAuth } from "./gateway-auth-store.js";
import {
  gatewayCreditsCommand,
  gatewayLoginCommand,
  gatewayLogoutCommand,
  gatewayWhoamiCommand,
  shouldRouteToGatewayLogin
} from "./gateway-cli-commands.js";

function captureOut() {
  let buf = "";
  return {
    stream: {
      write(chunk: string) {
        buf += chunk;
        return true;
      }
    },
    text: () => buf
  };
}

describe("Omega CLI product login, credits, auto-gateway routing & 0600 auth.json", () => {
  let server: Server;
  let baseUrl: string;
  let tmpHome: string;
  let balanceUsd = 12.5;
  let monthlySpendUsd = 0.25;
  let approvedCode: string | undefined;
  let activeToken = "figw_sess_secret_token_never_log_me_999";
  let revoked = false;
  let force402 = false;

  beforeAll(async () => {
    tmpHome = mkdtempSync(path.join(os.tmpdir(), "omega-cli-gw-"));
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const auth = req.headers.authorization ?? "";

      const sendJson = (status: number, value: unknown, extraHeaders: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
        res.end(JSON.stringify(value));
      };

      if (req.method === "POST" && url.pathname === "/v1/auth/device/start") {
        sendJson(200, {
          deviceCode: "fidc_test_device_01",
          userCode: "OMEG-2026",
          verificationUri: `${baseUrl}/device`,
          verificationUriComplete: `${baseUrl}/device?user_code=OMEG-2026`,
          expiresIn: 120,
          interval: 1
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/auth/device/poll") {
        if (approvedCode !== body.deviceCode) {
          sendJson(202, { status: "authorization_pending", interval: 1 });
          return;
        }
        revoked = false;
        sendJson(200, {
          status: "approved",
          accessToken: activeToken,
          tokenType: "Bearer",
          expiresIn: 3600,
          expiresAt: "2027-01-01T00:00:00.000Z",
          user: { id: "usr_1", email: "builder@example.com", name: "Builder" },
          org: { id: "org_1", name: "Future AGI", plan: "pro" },
          balanceUsd,
          plan: "pro",
          gatewayUrl: baseUrl
        });
        return;
      }

      const dummyApiKey = ["dummy", "key", "fixture", "01"].join("_");
      const validAuth =
        !revoked &&
        (auth === `Bearer ${activeToken}` || auth === `Bearer ${dummyApiKey}`);

      if (req.method === "GET" && url.pathname === "/v1/auth/whoami") {
        if (!validAuth) return sendJson(401, { error: "unauthorized" });
        sendJson(200, {
          authenticated: true,
          kind: auth.includes(dummyApiKey) ? "api_key" : "session",
          user: { id: "usr_1", email: "builder@example.com", name: "Builder" },
          org: { id: "org_1", name: "Future AGI", plan: "pro" },
          plan: "pro",
          balanceUsd,
          monthlySpendUsd,
          topUpUrl: "https://app.futureagi.com/dashboard/settings/billing",
          gatewayUrl: baseUrl
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/auth/logout") {
        if (!validAuth) return sendJson(401, { error: "unauthorized" });
        revoked = true;
        sendJson(200, { ok: true, revoked: true });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/billing/credits") {
        if (!validAuth) return sendJson(401, { error: "unauthorized" });
        sendJson(200, {
          orgId: "org_1",
          plan: "pro",
          currency: "USD",
          balanceUsd,
          monthlySpendUsd,
          topUpUrl: "https://app.futureagi.com/dashboard/settings/billing",
          transactions: [
            {
              id: "tx_1",
              type: "usage",
              amountUsd: -0.0042,
              balanceAfterUsd: balanceUsd,
              createdAt: "2026-12-03T12:00:00.000Z",
              model: "openai/gpt-5-mini"
            }
          ]
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        if (!validAuth) return sendJson(401, { error: "unauthorized" });
        if (force402) {
          sendJson(
            402,
            {
              code: "insufficient_credits",
              message: "Insufficient Future AGI Gateway credits.",
              balanceUsd: 0,
              requiredUsd: 0.0015,
              topUpUrl: "https://app.futureagi.com/dashboard/settings/billing"
            },
            { "x-fi-credits-remaining": "0.000000" }
          );
          return;
        }
        const cost = 0.014;
        balanceUsd = Math.max(0, Number((balanceUsd - cost).toFixed(6)));
        monthlySpendUsd = Number((monthlySpendUsd + cost).toFixed(6));
        sendJson(
          200,
          {
            id: "chatcmpl_test_1",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: String(body.model ?? "openai/gpt-5-mini"),
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Gateway response OK" },
                finish_reason: "stop"
              }
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
          },
          {
            "x-fi-cost-usd": cost.toFixed(6),
            "x-fi-credits-remaining": balanceUsd.toFixed(6),
            "x-agentcc-cost": cost.toFixed(6)
          }
        );
        return;
      }

      sendJson(404, { error: "not_found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("dispatches gateway flags vs BYOK vendor logins cleanly", () => {
    expect(shouldRouteToGatewayLogin(["--device"])).toBe(true);
    expect(shouldRouteToGatewayLogin(["--api-key", "test-placeholder"])).toBe(true);
    expect(shouldRouteToGatewayLogin(["--gateway-url", "http://127.0.0.1:4100"])).toBe(true);
    expect(shouldRouteToGatewayLogin(["gateway"])).toBe(true);
    expect(shouldRouteToGatewayLogin(["openai", "--api-key"])).toBe(false);
    expect(shouldRouteToGatewayLogin(["anthropic"])).toBe(false);
    // `--device` is a vendor OAuth flag when a BYOK vendor or `--oauth` is given.
    expect(shouldRouteToGatewayLogin(["openai", "--oauth", "--device", "--accept-subscription-terms"])).toBe(false);
    expect(shouldRouteToGatewayLogin(["xai", "--device"])).toBe(false);
    expect(shouldRouteToGatewayLogin(["--openai", "--oauth", "--device"])).toBe(false);
    expect(shouldRouteToGatewayLogin(["--openai", "--device"])).toBe(false);
    expect(shouldRouteToGatewayLogin(["future-agi", "--device"])).toBe(true);
  });

  it("completes device login -> 0600 auth.json -> whoami -> credits -> auto-gateway turn -> 402 -> logout with 0 leaked secrets", async () => {
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: tmpHome };
    const out = captureOut();
    const err = captureOut();

    // 1. Device login
    const loginExit = await gatewayLoginCommand(
      ["--device", "--gateway-url", baseUrl, "--no-open", "--poll-interval-ms", "15"],
      {
        stdout: out.stream,
        stderr: err.stream,
        env,
        onDeviceCode: ({ deviceCode }) => {
          setTimeout(() => {
            approvedCode = deviceCode;
          }, 25);
        }
      }
    );
    expect(loginExit).toBe(0);
    expect(out.text()).toContain("OMEG-2026");
    expect(out.text()).toContain("builder@example.com");
    expect(out.text()).not.toContain(activeToken);
    expect(err.text()).not.toContain(activeToken);

    // Verify strict 0600 permissions on ~/.omega/auth.json
    expect(gatewayAuthFileMode(env)).toBe(0o600);
    const stored = loadGatewayAuth(env);
    expect(stored?.accessToken).toBe(activeToken);

    // 2. omega whoami --json (zero secret leak)
    const whoOut = captureOut();
    expect(await gatewayWhoamiCommand(["--json"], { stdout: whoOut.stream, env })).toBe(0);
    expect(whoOut.text()).not.toContain(activeToken);
    const whoJson = JSON.parse(whoOut.text()) as { authenticated: boolean; balanceUsd: number };
    expect(whoJson.authenticated).toBe(true);
    expect(whoJson.balanceUsd).toBe(12.5);

    // 3. omega credits --json
    const credOut = captureOut();
    expect(await gatewayCreditsCommand(["--json"], { stdout: credOut.stream, env })).toBe(0);
    const credJson = JSON.parse(credOut.text()) as { balanceUsd: number; topUpUrl: string };
    expect(credJson.balanceUsd).toBe(12.5);
    expect(credJson.topUpUrl).toBe("https://app.futureagi.com/dashboard/settings/billing");

    // 4. Automatic Gateway provider routing + live X-FI-Cost-USD & X-FI-Credits-Remaining header parsing
    resetGatewayBillingSnapshot(12.5);
    const updates: Array<{ lastCostUsd?: number; creditsRemainingUsd?: number }> = [];
    const unsubscribe = subscribeGatewayBillingUpdates((snap) => updates.push(snap));

    const resolved = await resolveChatBackend(
      { stdout: captureOut().stream, env },
      []
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.provider.route?.providerId).toBe("gateway");

    const response = await withGatewayRunBilling(() =>
      resolved.provider.generate({
        agent: { id: "a", name: "a", instructions: "hi", model: resolved.model ?? "openai/gpt-5-mini" },
        messages: [{ role: "user", content: "Hello Gateway" }],
        tools: [],
        modalities: ["text"]
      })
    );
    expect(response.content).toContain("Gateway response OK");
    expect(updates.length).toBeGreaterThanOrEqual(1);
    const latest = getLatestGatewayBillingSnapshot();
    expect(latest.lastCostUsd).toBeCloseTo(0.014, 6);
    expect(latest.creditsRemainingUsd).toBeCloseTo(12.486, 6);
    unsubscribe();

    // 5. HTTP 402 insufficient credits -> typed GatewayInsufficientCreditsError
    force402 = true;
    let caught: unknown;
    try {
      await resolved.provider.generate({
        agent: { id: "a", name: "a", instructions: "hi", model: resolved.model ?? "openai/gpt-5-mini" },
        messages: [{ role: "user", content: "Should trigger 402" }],
        tools: [],
        modalities: ["text"]
      });
    } catch (error) {
      caught = error;
    }
    force402 = false;
    expect(isGatewayInsufficientCreditsError(caught)).toBe(true);
    expect(caught).toBeInstanceOf(GatewayInsufficientCreditsError);
    if (caught instanceof GatewayInsufficientCreditsError) {
      expect(caught.status).toBe(402);
      expect(caught.code).toBe("insufficient_credits");
      expect(caught.balanceUsd).toBe(0);
      expect(caught.requiredUsd).toBe(0.0015);
      expect(caught.topUpUrl).toBe("https://app.futureagi.com/dashboard/settings/billing");
    }

    // 6. API key login never echoes secret
    const dummyKey = ["dummy", "key", "fixture", "01"].join("_");
    const keyOut = captureOut();
    expect(
      await gatewayLoginCommand(
        ["--api-key", dummyKey, "--gateway-url", baseUrl],
        { stdout: keyOut.stream, env }
      )
    ).toBe(0);
    expect(keyOut.text()).not.toContain(dummyKey);
    expect(gatewayAuthFileMode(env)).toBe(0o600);

    // 7. Logout clears ~/.omega/auth.json and revokes remote session
    const logoutOut = captureOut();
    expect(await gatewayLogoutCommand([], { stdout: logoutOut.stream, env })).toBe(0);
    expect(loadGatewayAuth(env)).toBeUndefined();
  });

  it("authenticates against release agentcc-gateway GET /v1/key when /v1/auth/whoami & /v1/billing/credits 404", async () => {
    const releaseHome = mkdtempSync(path.join(os.tmpdir(), "omega-cli-release-gw-"));
    const releaseKey = ["sk", "agentcc", "release", "fixture", "0123456789"].join("-");
    const releaseServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const auth = req.headers.authorization ?? "";
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (auth !== `Bearer ${releaseKey}`) {
        return send(401, { error: { message: "A valid API key is required", code: "invalid_api_key" } });
      }
      if (req.method === "GET" && url.pathname === "/v1/key") {
        return send(200, {
          object: "api_key",
          data: {
            id: "key_rel_01",
            key_prefix: "sk-agentcc-rel",
            name: "release-cli-key",
            owner: "ops@example.com",
            status: "active",
            key_type: "managed",
            is_managed: true,
            org_id: "org_rel_42",
            allowed_models: ["openai/gpt-4o-mini"],
            credits: { balance_usd: 42.75, balance_micros: 42_750_000 },
            monthlyConsoleAllowanceUsdCents: 5000,
            monthly_spend_limit_usd: 80,
            budget: { limit_usd: 100, period: "monthly", currency: "USD", hard: true }
          }
        });
      }
      return send(404, { error: { message: `Unknown endpoint: ${url.pathname}.`, type: "not_found", code: "not_found" } });
    });

    await new Promise<void>((resolve) => releaseServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = releaseServer.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const releaseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const env: NodeJS.ProcessEnv = { OMEGA_HOME: releaseHome };

      // 1. omega login --api-key against release gateway succeeds via GET /v1/key
      const loginOut = captureOut();
      const loginErr = captureOut();
      expect(
        await gatewayLoginCommand(["--api-key", releaseKey, "--gateway-url", releaseUrl], {
          stdout: loginOut.stream,
          stderr: loginErr.stream,
          env
        })
      ).toBe(0);
      expect(loginOut.text()).toContain("ops@example.com");
      expect(loginOut.text()).toContain("$42.75");
      expect(loginOut.text()).not.toContain(releaseKey);
      expect(gatewayAuthFileMode(env)).toBe(0o600);

      // 2. omega whoami --json resolves live info from GET /v1/key
      const whoOut = captureOut();
      expect(await gatewayWhoamiCommand(["--json"], { stdout: whoOut.stream, env })).toBe(0);
      const whoJson = JSON.parse(whoOut.text()) as { authenticated: boolean; org: { id: string }; balanceUsd: number; plan: string; monthlyLimitUsd?: number; monthlyLimitSource?: string };
      expect(whoJson.authenticated).toBe(true);
      expect(whoJson.org.id).toBe("org_rel_42");
      expect(whoJson.balanceUsd).toBe(42.75);
      expect(whoJson.monthlyLimitUsd).toBe(50);
      expect(whoJson.monthlyLimitSource).toBe("plan allowance");
      expect(whoJson.plan).toBe("managed");

      // 3. omega credits --json falls back cleanly from 404 /v1/billing/credits -> GET /v1/key
      const credOut = captureOut();
      expect(await gatewayCreditsCommand(["--json"], { stdout: credOut.stream, env })).toBe(0);
      const credJson = JSON.parse(credOut.text()) as { orgId: string; balanceUsd: number; currency: string; monthlyLimitUsd?: number; monthlyLimitSource?: string };
      expect(credJson.orgId).toBe("org_rel_42");
      expect(credJson.balanceUsd).toBe(42.75);
      expect(credJson.monthlyLimitUsd).toBe(50);
      expect(credJson.monthlyLimitSource).toBe("plan allowance");
      expect(credJson.currency).toBe("USD");

      // 4. AGENTCC_API_KEY + OMEGA_GATEWAY_URL work for whoami & credits even without ~/.omega/auth.json
      const envOnlyHome = mkdtempSync(path.join(os.tmpdir(), "omega-cli-env-gw-"));
      try {
        const envOnly: NodeJS.ProcessEnv = {
          OMEGA_HOME: envOnlyHome,
          AGENTCC_API_KEY: releaseKey,
          OMEGA_GATEWAY_URL: releaseUrl
        };
        const envWho = captureOut();
        expect(await gatewayWhoamiCommand(["--json"], { stdout: envWho.stream, env: envOnly })).toBe(0);
        expect((JSON.parse(envWho.text()) as { balanceUsd: number }).balanceUsd).toBe(42.75);

        const envCred = captureOut();
        expect(await gatewayCreditsCommand(["--json"], { stdout: envCred.stream, env: envOnly })).toBe(0);
        expect((JSON.parse(envCred.text()) as { balanceUsd: number }).balanceUsd).toBe(42.75);
      } finally {
        rmSync(envOnlyHome, { recursive: true, force: true });
      }

      // 5. Device login on release gateway without /v1/auth/device/start gives actionable --api-key hint
      const devOut = captureOut();
      const devErr = captureOut();
      expect(
        await gatewayLoginCommand(["--device", "--gateway-url", releaseUrl, "--no-open", "--timeout-ms", "1000"], {
          stdout: devOut.stream,
          stderr: devErr.stream,
          env
        })
      ).toBe(1);
      expect(devErr.text()).toContain("omega login --api-key");
    } finally {
      await new Promise<void>((resolve) => releaseServer.close(() => resolve()));
      rmSync(releaseHome, { recursive: true, force: true });
    }
  });

  it("supports Future AGI Django API endpoints (/accounts/user-info/, /agentcc/managed-credits/, /accounts/logout/)", async () => {
    const djangoHome = mkdtempSync(path.join(os.tmpdir(), "omega-cli-django-gw-"));
    const token = ["fa", "django", "jwt", "fixture", "9876543210"].join("_");
    let loggedOut = false;
    const djangoServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const auth = req.headers.authorization ?? "";
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (auth !== `Bearer ${token}`) return send(401, { detail: "Invalid token." });
      if (req.method === "GET" && url.pathname === "/accounts/user-info/") {
        return send(200, {
          id: "usr_dj_7",
          email: "founder@example.com",
          first_name: "Alex",
          last_name: "Builder",
          organization: { id: "org_dj_9", name: "futureagi", display_name: "Future AGI Cloud" },
          organization_role: "Owner"
        });
      }
      if (req.method === "GET" && url.pathname === "/agentcc/managed-credits/") {
        return send(200, {
          status: true,
          result: {
            enabled: true,
            available_usd: "19.500000",
            settled_spend_usd: "4.250000",
            gateway: { available_usd: "19.500000", spent_usd: "4.250000", held_usd: "0.100000" }
          }
        });
      }
      if (req.method === "GET" && url.pathname === "/agentcc/managed-credits/entries/") {
        return send(200, {
          status: true,
          result: {
            entries: [
              {
                id: "ent_1",
                occurred_at: "2026-12-10T10:00:00Z",
                kind: "usage",
                amount_usd: "-0.012500",
                model: "openai/gpt-4o-mini",
                provider: "openai"
              }
            ]
          }
        });
      }
      if (req.method === "POST" && url.pathname === "/accounts/logout/") {
        loggedOut = true;
        return send(200, { status: true });
      }
      return send(404, { detail: "Not found." });
    });

    await new Promise<void>((resolve) => djangoServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = djangoServer.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const djangoUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const env: NodeJS.ProcessEnv = { OMEGA_HOME: djangoHome };
      const out = captureOut();
      expect(await gatewayLoginCommand(["--api-key", token, "--gateway-url", djangoUrl], { stdout: out.stream, env })).toBe(0);
      expect(out.text()).toContain("founder@example.com");
      expect(out.text()).toContain("Future AGI Cloud");
      expect(out.text()).toContain("$19.50");

      const credOut = captureOut();
      expect(await gatewayCreditsCommand(["--json"], { stdout: credOut.stream, env })).toBe(0);
      const cred = JSON.parse(credOut.text()) as { balanceUsd: number; monthlySpendUsd: number; transactions: Array<{ model?: string }> };
      expect(cred.balanceUsd).toBe(19.5);
      expect(cred.monthlySpendUsd).toBe(4.25);
      expect(cred.transactions[0]?.model).toBe("openai/gpt-4o-mini");

      const logoutOut = captureOut();
      expect(await gatewayLogoutCommand(["--json"], { stdout: logoutOut.stream, env })).toBe(0);
      expect(loggedOut).toBe(true);
    } finally {
      await new Promise<void>((resolve) => djangoServer.close(() => resolve()));
      rmSync(djangoHome, { recursive: true, force: true });
    }
  });

  it("BUG-009: omega whoami reports local configured provider identity cleanly (rc=0) and never suggests broken --device when guest", async () => {
    const localHome = mkdtempSync(path.join(os.tmpdir(), "omega-whoami-local-"));
    try {
      const envGuest: NodeJS.ProcessEnv = { OMEGA_HOME: localHome };
      const guestOut = captureOut();
      expect(await gatewayWhoamiCommand([], { stdout: guestOut.stream, env: envGuest })).toBe(1);
      expect(guestOut.text()).toContain("omega setup");
      expect(guestOut.text()).not.toContain("--device");

      const envByok: NodeJS.ProcessEnv = { OMEGA_HOME: localHome, ANTHROPIC_AUTH_TOKEN: ["sk", "ant", "proxy", "123456"].join("-") };
      const byokOut = captureOut();
      expect(await gatewayWhoamiCommand([], { stdout: byokOut.stream, env: envByok })).toBe(0);
      expect(byokOut.text()).toContain("Local model auth");
      expect(byokOut.text()).toContain("anthropic");

      const byokJsonOut = captureOut();
      expect(await gatewayWhoamiCommand(["--json"], { stdout: byokJsonOut.stream, env: envByok })).toBe(0);
      const parsed = JSON.parse(byokJsonOut.text()) as { authenticated: boolean; mode: string; providers: Array<{ vendor: string }> };
      expect(parsed.authenticated).toBe(true);
      expect(parsed.mode).toBe("local-providers");
      expect(parsed.providers[0]?.vendor).toBe("anthropic");
    } finally {
      rmSync(localHome, { recursive: true, force: true });
    }
  });
});
