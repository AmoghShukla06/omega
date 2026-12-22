import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkGatewayAccessControl,
  collectGatewayAccessDoctorCheck,
  DOCTOR_GATEWAY_ACCESS_ID,
} from "./access-control.js";
import { runDoctorCommand } from "./doctor-command.js";

const MISSING = { exists: false } as const;

describe("checkGatewayAccessControl", () => {
  it("returns undefined when no local gateway env vars or gateway state files exist", () => {
    expect(
      checkGatewayAccessControl({
        telegramTokenSet: false,
        gatewayConfig: MISSING,
        gatewayPairing: MISSING,
        gatewayIdentity: MISSING,
      }),
    ).toBeUndefined();
  });

  it("reports ok when local Telegram allowlist has valid integer user ids", () => {
    const row = checkGatewayAccessControl({
      telegramTokenSet: true,
      telegramAllowedUsersRaw: "12345, 67890",
      gatewayConfig: MISSING,
      gatewayPairing: MISSING,
      gatewayIdentity: MISSING,
    });
    expect(row).toBeDefined();
    expect(row?.id).toBe(DOCTOR_GATEWAY_ACCESS_ID);
    expect(row?.status).toBe("ok");
    expect(row?.measured).toContain("allowlist default-deny (2 users)");
  });

  it("warns when TELEGRAM_BOT_TOKEN is set without TELEGRAM_ALLOWED_USERS", () => {
    const row = checkGatewayAccessControl({
      telegramTokenSet: true,
      gatewayConfig: MISSING,
      gatewayPairing: MISSING,
      gatewayIdentity: MISSING,
    });
    expect(row?.status).toBe("warn");
    expect(row?.measured).toContain("TELEGRAM_ALLOWED_USERS unset");
  });

  it("fails on malformed local Telegram allowlist entries without echoing raw values", () => {
    const row = checkGatewayAccessControl({
      telegramTokenSet: true,
      telegramAllowedUsersRaw: "12345, not-an-id, -99",
      gatewayConfig: MISSING,
      gatewayPairing: MISSING,
      gatewayIdentity: MISSING,
    });
    expect(row?.status).toBe("fail");
    expect(row?.measured).toContain("2 invalid entries");
    expect(row?.measured).not.toContain("not-an-id");
  });

  it("reports configured channels, paired identities, and pending pairing codes without leaking secrets", () => {
    const nowMs = 1_700_000_000_000;
    const okRow = checkGatewayAccessControl({
      telegramTokenSet: false,
      gatewayConfig: {
        exists: true,
        parsed: {
          platforms: {
            telegram: { botToken: "fixture-bot-token", webhookSecret: "fixture-webhook-secret" },
            slack: { botToken: "fixture-slack-token" },
          },
        },
      },
      gatewayIdentity: {
        exists: true,
        parsed: {
          "telegram:42": { accountId: "owner", pairedAt: nowMs - 10_000 },
        },
      },
      gatewayPairing: {
        exists: true,
        parsed: {
          EXPIRED1: { expiresAt: nowMs - 1_000 },
        },
      },
      nowMs,
    });
    expect(okRow?.status).toBe("ok");
    expect(okRow?.measured).toContain("channels: telegram(webhook), slack(long-poll)");
    expect(okRow?.measured).toContain("pairing: default-deny (1 paired, 0 pending)");
    expect(okRow?.measured).not.toContain("fixture-bot-token");
    expect(okRow?.measured).not.toContain("fixture-webhook-secret");

    const pendingRow = checkGatewayAccessControl({
      telegramTokenSet: false,
      gatewayConfig: { exists: true, parsed: { platforms: { telegram: { botToken: "fixture" } } } },
      gatewayIdentity: { exists: true, parsed: {} },
      gatewayPairing: { exists: true, parsed: { ABCD12: { expiresAt: nowMs + 60_000 } } },
      nowMs,
    });
    expect(pendingRow?.status).toBe("warn");
    expect(pendingRow?.measured).toContain("0 paired, 1 pending");
    expect(pendingRow?.fixCommand).toBe("omega gateway status");
  });

  it("fails when a gateway store JSON file is corrupt", () => {
    const row = checkGatewayAccessControl({
      telegramTokenSet: false,
      gatewayConfig: { exists: true, parseError: "Unexpected token" },
      gatewayIdentity: MISSING,
      gatewayPairing: MISSING,
    });
    expect(row?.status).toBe("fail");
    expect(row?.measured).toContain("corrupt gateway store: gateway.json");
  });
});

describe("collectGatewayAccessDoctorCheck + runDoctorCommand integration", () => {
  it("surfaces the gateway access policy check in omega doctor --json when gateway files exist", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-doc-gw-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-doc-ws-"));
    try {
      writeFileSync(
        path.join(home, "gateway.json"),
        JSON.stringify({ platforms: { telegram: { botToken: "fixture-local-token" } } }),
        "utf8",
      );
      writeFileSync(
        path.join(home, "gateway-identity.json"),
        JSON.stringify({ "telegram:1001": { accountId: "owner" } }),
        "utf8",
      );

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        OMEGA_HOME: home,
        OMEGA_DOCTOR_BROWSER_PROBE: "off",
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_ALLOWED_USERS: "1001",
      };
      const direct = collectGatewayAccessDoctorCheck(env);
      expect(direct?.id).toBe(DOCTOR_GATEWAY_ACCESS_ID);
      expect(direct?.status).toBe("ok");

      let stdout = "";
      await runDoctorCommand(["--json"], {
        env,
        workspace,
        stdout: {
          write: (chunk: string) => {
            stdout += chunk;
            return true;
          },
        },
      });
      const report = JSON.parse(stdout) as {
        checks: Array<{ id: string; status: string; measured: string }>;
      };
      const gatewayCheck = report.checks.find((c) => c.id === DOCTOR_GATEWAY_ACCESS_ID);
      expect(gatewayCheck).toBeDefined();
      expect(gatewayCheck?.status).toBe("ok");
      expect(gatewayCheck?.measured).toContain("allowlist default-deny (1 user)");
      expect(gatewayCheck?.measured).toContain("channels: telegram(long-poll)");
      expect(gatewayCheck?.measured).toContain("1 paired, 0 pending");
      expect(stdout).not.toContain("fixture-local-token");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
