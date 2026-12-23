import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render } from "ink-testing-library";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultTuiTheme } from "./theme.js";
import { GatewayStatusHeader } from "./components/GatewayStatusHeader.js";
import { StatusBar } from "./components/StatusBar.js";
import { InsufficientCreditsCard } from "./components/InsufficientCreditsCard.js";
import { GatewayCreditsCard } from "./components/GatewayCreditsCard.js";
import { GatewayModelPicker } from "./components/GatewayModelPicker.js";
import { ToolsExplorerOverlay } from "./components/ToolsExplorerOverlay.js";
import { resolveTuiSlash } from "./slash.js";
import { formatTuiTurnError } from "./turn-error-copy.js";
import {
  GatewayInsufficientCreditsError,
  getLatestGatewayBillingSnapshot,
  resetGatewayBillingSnapshot,
  withGatewayRunBilling
} from "../gateway-billed-cost.js";
import { resolveChatBackend } from "../backend-resolution.js";
import {
  gatewayCreditsCommand,
  gatewayLoginCommand,
  gatewayLogoutCommand
} from "../../gateway-cli-commands.js";
import { gatewayAuthFileMode, loadGatewayAuth } from "../../gateway-auth-store.js";
import type { TuiStatus } from "./types.js";

function plain(frame: string): string {
  // eslint-disable-next-line no-control-regex
  return frame.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\x1b\]8;;[^\x07]*\x07/g, "");
}

function expectRowsWithin(frame: string, columns: number): void {
  for (const line of frame.split("\n")) expect(line.length, line).toBeLessThanOrEqual(columns);
}

function gatewayStatus(overrides: Partial<TuiStatus> = {}): TuiStatus {
  return {
    model: "anthropic/claude-sonnet-4-5",
    sandbox: false,
    turn: 3,
    inputTokens: 4200,
    outputTokens: 880,
    costUsd: 0.014,
    costPriced: true,
    contextUsed: 32000,
    contextMax: 200000,
    bgTasks: 0,
    busy: false,
    statusLabel: "ready",
    gateway: {
      authenticated: true,
      userName: "Alex",
      userEmail: "dev@example.com",
      orgName: "Future AGI",
      plan: "pro",
      balanceUsd: 24.82,
      sessionSpendUsd: 0.014,
      monthlySpendUsd: 1.48,
      monthlyLimitUsd: 10,
      monthlyLimitSource: "workspace cap",
      monthlyRemainingUsd: 8.52,
      topUpUrl: "https://app.futureagi.com/dashboard/settings/billing"
    },
    dreaming: {
      enabled: true,
      status: "ready"
    },
    toolCount: 2048,
    ...overrides
  };
}

describe("Wave-10 10x Omega TUI components & slash commands", () => {
  it("renders GatewayStatusHeader and StatusBar cleanly across 80x24 and 180x50 viewports", () => {
    const status = gatewayStatus();
    const wide = plain(render(<GatewayStatusHeader theme={defaultTuiTheme} status={status} columns={180} />).lastFrame() ?? "");
    expect(wide).toContain("Alex · Future AGI");
    expect(wide).toContain("anthropic/claude-sonnet-4-5");
    expect(wide).toContain("$24.82 cr · -$0.014");
    expect(wide).toContain("$8.52 / $10.00 mo");
    expect(wide).toContain("dream ready");
    expect(wide).toContain("2,048 tools");

    const narrow = plain(render(<GatewayStatusHeader theme={defaultTuiTheme} status={status} columns={80} />).lastFrame() ?? "");
    expect(narrow).toContain("Future AGI");
    expect(narrow).toContain("$24.82 cr");
    // Bordered 1-row header is strictly 3 terminal lines tall (top border, content, bottom border)
    expect(narrow.split("\n").length).toBeLessThanOrEqual(3);

    const guest = plain(
      render(
        <GatewayStatusHeader
          theme={defaultTuiTheme}
          status={gatewayStatus({ gateway: { authenticated: false } })}
          columns={120}
        />
      ).lastFrame() ?? ""
    );
    expect(guest).toContain("Guest · /login");

    const bar = plain(render(<StatusBar theme={defaultTuiTheme} status={status} columns={140} />).lastFrame() ?? "");
    expect(bar).toContain("Alex · Future AGI");
    expect(bar).toContain("$24.82 cr · -$0.014");
    expect(bar).toContain("2,048 tools");
    expect(bar).toContain("ctx 16%");
  });

  it("renders graceful inline 402 Insufficient Credits card with zero stack traces", () => {
    const err = new GatewayInsufficientCreditsError({
      message: "Insufficient Future AGI Gateway credits.",
      balanceUsd: 0,
      requiredUsd: 0.0018,
      topUpUrl: "https://app.futureagi.com/dashboard/settings/billing"
    });
    const copy = formatTuiTurnError(err);
    expect(copy).toContain("[TUI-CREDITS-402]");
    expect(copy).toContain("https://app.futureagi.com/dashboard/settings/billing");
    expect(copy).not.toContain("at Object.");

    const frame = plain(
      render(
        <InsufficientCreditsCard
          theme={defaultTuiTheme}
          info={{
            balanceUsd: 0,
            requiredUsd: 0.0018,
            topUpUrl: "https://app.futureagi.com/dashboard/settings/billing"
          }}
          columns={100}
        />
      ).lastFrame() ?? ""
    );
    expect(frame).toContain("Insufficient Future AGI Gateway Credits (HTTP 402)");
    expect(frame).toContain("$0.0000");
    expect(frame).toContain("$0.0018");
    expect(frame).toContain("https://app.futureagi.com/dashboard/settings/billing");
    expect(frame).toContain("BYOK fallback");
    for (const columns of [20, 16]) {
      const narrow = plain(
        render(
          <InsufficientCreditsCard
            theme={defaultTuiTheme}
            info={{
              balanceUsd: 0,
              requiredUsd: 0.0018,
              topUpUrl: "https://app.futureagi.com/dashboard/settings/billing"
            }}
            columns={columns}
          />
        ).lastFrame() ?? ""
      );
      expectRowsWithin(narrow, columns);
    }
  });

  it("renders GatewayCreditsCard with live balance, session spend, and ledger transactions", () => {
    const frame = plain(
      render(
        <GatewayCreditsCard
          theme={defaultTuiTheme}
          accountLabel="dev@example.com"
          orgName="Future AGI"
          sessionSpendUsd={0.014}
          credits={{
            orgId: "org_1",
            plan: "pro",
            currency: "USD",
            balanceUsd: 24.82,
            monthlySpendUsd: 1.48,
            monthlyLimitUsd: 10,
            monthlyLimitSource: "workspace cap",
            topUpUrl: "https://app.futureagi.com/dashboard/settings/billing",
            transactions: [
              {
                id: "tx_1",
                type: "usage",
                amountUsd: -0.014,
                balanceAfterUsd: 24.82,
                createdAt: "2026-12-03T13:15:00.000Z",
                model: "anthropic/claude-sonnet-4-5"
              },
              {
                id: "tx_0",
                type: "topup",
                amountUsd: 25.0,
                balanceAfterUsd: 25.0,
                createdAt: "2026-12-03T12:00:00.000Z",
                note: "Pro monthly credits"
              }
            ]
          }}
          columns={104}
        />
      ).lastFrame() ?? ""
    );
    expect(frame).toContain("$24.82 USD");
    expect(frame).toContain("-$0.01");
    expect(frame).toContain("anthropic/claude-sonnet-4-5");
    expect(frame).toContain("Pro monthly credits");
    expect(frame).toContain("Monthly limit");
    expect(frame).toContain("$8.52 remaining");
    for (const columns of [20, 16]) {
      const narrow = plain(
        render(
          <GatewayCreditsCard
            theme={defaultTuiTheme}
            accountLabel="dev@example.com"
            orgName="Future AGI"
            sessionSpendUsd={0.014}
            credits={{
              orgId: "org_1",
              plan: "pro",
              currency: "USD",
              balanceUsd: 24.82,
              monthlySpendUsd: 1.48,
              topUpUrl: "https://app.futureagi.com/dashboard/settings/billing",
              transactions: [
                {
                  id: "tx_1",
                  type: "usage",
                  amountUsd: -0.014,
                  balanceAfterUsd: 24.82,
                  createdAt: "2026-12-03T13:15:00.000Z",
                  model: "anthropic/claude-sonnet-4-5"
                },
                {
                  id: "tx_0",
                  type: "topup",
                  amountUsd: 25.0,
                  balanceAfterUsd: 25.0,
                  createdAt: "2026-12-03T12:00:00.000Z",
                  note: "Pro monthly credits"
                }
              ]
            }}
            columns={columns}
          />
        ).lastFrame() ?? ""
      );
      expectRowsWithin(narrow, columns);
    }
  });

  it("renders searchable GatewayModelPicker with provider & pricing tags and supports filtering", async () => {
    const picked: string[] = [];
    const models = [
      { id: "openai/gpt-5", provider: "openai", contextWindow: 400_000, pricing: { inputPerM: 1.25, outputPerM: 10.0 }, capabilities: ["tools", "reasoning"] },
      { id: "anthropic/claude-sonnet-4-5", provider: "anthropic", contextWindow: 200_000, pricing: { inputPerM: 3.0, outputPerM: 15.0 }, capabilities: ["tools", "vision"] },
      { id: "google/gemini-3-flash", provider: "google", contextWindow: 1_000_000, pricing: { inputPerM: 0.35, outputPerM: 1.4 }, capabilities: ["tools", "vision"] }
    ];
    const { lastFrame, stdin } = render(
      <GatewayModelPicker
        theme={defaultTuiTheme}
        models={models}
        currentModel="openai/gpt-5"
        columns={110}
        onSelect={(m) => picked.push(m.id)}
      />
    );
    const initial = plain(lastFrame() ?? "");
    expect(initial).toContain("openai/gpt-5");
    expect(initial).toContain("$3.00/$15.00/M");
    expect(initial).toContain("1M");

    stdin.write("gemini");
    await new Promise((r) => setTimeout(r, 20));
    const filtered = plain(lastFrame() ?? "");
    expect(filtered).toContain("google/gemini-3-flash");
    expect(filtered).not.toContain("openai/gpt-5");

    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 20));
    expect(picked).toEqual(["google/gemini-3-flash"]);
    for (const columns of [20, 16]) {
      const narrow = plain(
        render(
          <GatewayModelPicker
            theme={defaultTuiTheme}
            models={models}
            currentModel="openai/gpt-5"
            columns={columns}
            onSelect={() => {}}
          />
        ).lastFrame() ?? ""
      );
      expectRowsWithin(narrow, columns);
    }
  });

  it("GatewayModelPicker: Enter pressed right after a search picks from that search, before any frame is drawn", () => {
    const models = [
      { id: "openai/gpt-5", provider: "openai" },
      { id: "google/gemini-3-flash", provider: "google" },
      { id: "google/gemini-3-pro", provider: "google" }
    ];
    const press = (...keys: string[]): string[] => {
      const picked: string[] = [];
      const { stdin, unmount } = render(<GatewayModelPicker theme={defaultTuiTheme} models={models} columns={110} onSelect={(m) => picked.push(m.id)} />);
      for (const key of keys) stdin.write(key);
      unmount();
      return picked;
    };
    expect(press("gemini", "\r")).toEqual(["google/gemini-3-flash"]);
    expect(press("gemini", "\u001b[B", "\r")).toEqual(["google/gemini-3-pro"]);
    expect(press("gpt", "\u001b[B", "\r")).toEqual(["openai/gpt-5"]); // one match: down stays on it
    expect(press("zzz", "\r")).toEqual([]);
  });

  it("renders searchable ToolsExplorerOverlay across 2,000+ tools", async () => {
    const { lastFrame, stdin } = render(
      <ToolsExplorerOverlay
        theme={defaultTuiTheme}
        totalCatalogCount={2048}
        tools={[
          { id: "github.create_pr", name: "github.create_pr", connector: "github", category: "engineering", description: "Open a pull request" },
          { id: "stripe.create_invoice", name: "stripe.create_invoice", connector: "stripe", category: "billing", description: "Create a customer invoice" },
          { id: "slack.post_message", name: "slack.post_message", connector: "slack", category: "comms", description: "Post a channel message" }
        ]}
        columns={110}
      />
    );
    expect(plain(lastFrame() ?? "")).toContain("2,048 catalog tools");
    stdin.write("stripe");
    await new Promise((r) => setTimeout(r, 20));
    const after = plain(lastFrame() ?? "");
    expect(after).toContain("stripe.create_invoice");
    expect(after).not.toContain("github.create_pr");
    for (const columns of [20, 16]) {
      const narrow = plain(
        render(
          <ToolsExplorerOverlay
            theme={defaultTuiTheme}
            totalCatalogCount={2048}
            tools={[
              { id: "github.create_pr", name: "github.create_pr", connector: "github", category: "engineering", description: "Open a pull request" },
              { id: "stripe.create_invoice", name: "stripe.create_invoice", connector: "stripe", category: "billing", description: "Create a customer invoice" },
              { id: "slack.post_message", name: "slack.post_message", connector: "slack", category: "comms", description: "Post a channel message" }
            ]}
            columns={columns}
          />
        ).lastFrame() ?? ""
      );
      expectRowsWithin(narrow, columns);
    }
  });

  it("routes /login, /logout, /credits, /billing, /model, /tools, /dream, /rewind cleanly", () => {
    expect(resolveTuiSlash("/login")).toEqual({ kind: "login" });
    expect(resolveTuiSlash("/logout")).toEqual({ kind: "logout" });
    expect(resolveTuiSlash("/credits")).toEqual({ kind: "credits" });
    expect(resolveTuiSlash("/billing")).toEqual({ kind: "credits" });
    expect(resolveTuiSlash("/model")).toEqual({ kind: "modelPicker" });
    expect(resolveTuiSlash("/tools stripe")).toEqual({ kind: "tools", query: "stripe" });
    expect(resolveTuiSlash("/dream --dry-run")).toEqual({ kind: "passthrough", text: "/dream --dry-run" });
    expect(resolveTuiSlash("/rewind 1")).toEqual({ kind: "transcriptRewrite", text: "/rewind 1" });
  });
});

describe("End-to-end device login -> live turn -> exact deduction -> 402 -> topup -> resume -> logout", () => {
  let server: Server;
  let baseUrl: string;
  let tmpHome: string;
  let balanceMicro = 2000; // $0.002000
  let approved: string | undefined;
  let activeToken = "figw_e2e_session_token_never_printed";
  let revoked = false;

  beforeAll(async () => {
    tmpHome = mkdtempSync(path.join(os.tmpdir(), "omega-e2e-w10-"));
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
      const send = (status: number, val: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(val));
      };
      if (req.method === "POST" && url.pathname === "/v1/auth/device/start") {
        return send(200, {
          deviceCode: "fidc_e2e_1",
          userCode: "W10T-UI01",
          verificationUri: `${baseUrl}/device`,
          expiresIn: 120,
          interval: 1
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/auth/device/poll") {
        if (approved !== body.deviceCode) return send(202, { status: "authorization_pending", interval: 1 });
        return send(200, {
          status: "approved",
          accessToken: activeToken,
          tokenType: "Bearer",
          user: { id: "u1", email: "e2e@example.com", name: "E2E Builder" },
          org: { id: "o1", name: "Future AGI E2E", plan: "pro" },
          balanceUsd: balanceMicro / 1_000_000,
          gatewayUrl: baseUrl
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/billing/credits/topup") {
        const addUsd = Number(body.amountUsd ?? 0);
        balanceMicro += Math.round(addUsd * 1_000_000);
        return send(200, { ok: true, balanceUsd: balanceMicro / 1_000_000 });
      }
      const authed = !revoked && req.headers.authorization === `Bearer ${activeToken}`;
      if (!authed) return send(401, { error: "unauthorized" });

      if (req.method === "POST" && url.pathname === "/v1/auth/logout") {
        revoked = true;
        return send(200, { ok: true, revoked: true });
      }
      if (req.method === "GET" && url.pathname === "/v1/billing/credits") {
        return send(200, {
          orgId: "o1",
          plan: "pro",
          currency: "USD",
          balanceUsd: balanceMicro / 1_000_000,
          monthlySpendUsd: 0.002,
          topUpUrl: "https://app.futureagi.com/dashboard/settings/billing",
          transactions: []
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const callCostMicro = 1500; // $0.001500
        if (balanceMicro < callCostMicro) {
          return send(
            402,
            {
              code: "insufficient_credits",
              message: "Insufficient Future AGI Gateway credits.",
              balanceUsd: balanceMicro / 1_000_000,
              requiredUsd: callCostMicro / 1_000_000,
              topUpUrl: "https://app.futureagi.com/dashboard/settings/billing"
            },
            { "x-fi-credits-remaining": (balanceMicro / 1_000_000).toFixed(6) }
          );
        }
        balanceMicro -= callCostMicro;
        return send(
          200,
          {
            id: "chatcmpl_e2e",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: String(body.model ?? "openai/gpt-5-mini"),
            choices: [{ index: 0, message: { role: "assistant", content: "E2E verified" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
          },
          {
            "x-fi-cost-usd": (callCostMicro / 1_000_000).toFixed(6),
            "x-fi-credits-remaining": (balanceMicro / 1_000_000).toFixed(6),
            "x-agentcc-cost": (callCostMicro / 1_000_000).toFixed(6)
          }
        );
      }
      send(404, { error: "not_found" });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("executes the full lifecycle seamlessly from login through 402 recovery to logout", async () => {
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: tmpHome };
    let loginBuf = "";
    const out = { write: (s: string) => { loginBuf += s; return true; } };

    // 1. Device login
    expect(
      await gatewayLoginCommand(["--device", "--gateway-url", baseUrl, "--no-open", "--poll-interval-ms", "10"], {
        stdout: out,
        env,
        onDeviceCode: ({ deviceCode }) => {
          approved = deviceCode;
        }
      })
    ).toBe(0);
    expect(gatewayAuthFileMode(env)).toBe(0o600);
    expect(loginBuf).not.toContain(activeToken);

    // 2. Live Gateway turn -> exact $0.001500 deduction ($0.000500 left)
    resetGatewayBillingSnapshot(0.002);
    const resolved = await resolveChatBackend({ stdout: out, env }, []);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const turn1 = await withGatewayRunBilling(() =>
      resolved.provider.generate({
        agent: { id: "a", name: "a", instructions: "ok", model: "openai/gpt-5-mini" },
        messages: [{ role: "user", content: "Turn 1" }],
        tools: [],
        modalities: ["text"]
      })
    );
    expect(turn1.content).toBe("E2E verified");
    expect(getLatestGatewayBillingSnapshot().creditsRemainingUsd).toBeCloseTo(0.0005, 6);

    // 3. Turn 2 hits HTTP 402 insufficient credits ($0.000500 < $0.001500)
    await expect(
      resolved.provider.generate({
        agent: { id: "a", name: "a", instructions: "ok", model: "openai/gpt-5-mini" },
        messages: [{ role: "user", content: "Turn 2" }],
        tools: [],
        modalities: ["text"]
      })
    ).rejects.toBeInstanceOf(GatewayInsufficientCreditsError);

    // 4. Top-up $5.00
    const topRes = await fetch(`${baseUrl}/v1/billing/credits/topup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amountUsd: 5.0 })
    });
    expect(topRes.status).toBe(200);

    // 5. Resume turn succeeds immediately after top-up
    const turn3 = await withGatewayRunBilling(() =>
      resolved.provider.generate({
        agent: { id: "a", name: "a", instructions: "ok", model: "openai/gpt-5-mini" },
        messages: [{ role: "user", content: "Turn 3 after top-up" }],
        tools: [],
        modalities: ["text"]
      })
    );
    expect(turn3.content).toBe("E2E verified");
    expect(getLatestGatewayBillingSnapshot().creditsRemainingUsd).toBeCloseTo(4.999, 6);

    // 6. Verify credits CLI + logout
    let credBuf = "";
    expect(await gatewayCreditsCommand(["--json"], { stdout: { write: (s) => { credBuf += s; return true; } }, env })).toBe(0);
    expect((JSON.parse(credBuf) as { balanceUsd: number }).balanceUsd).toBeCloseTo(4.999, 6);

    expect(await gatewayLogoutCommand([], { stdout: out, env })).toBe(0);
    expect(loadGatewayAuth(env)).toBeUndefined();
  });
});
