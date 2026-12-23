import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createFsIdentityStore, createFsPairingStore, saveGatewayPlatform } from "@omega/gateway";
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

  it("reports configured channels, paired identities, and pending pairing codes from the real rows shape without leaking secrets", () => {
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
          rows: [
            {
              platform: "telegram",
              platformUserId: "42",
              accountId: "owner",
              linkedAt: nowMs - 10_000,
            },
          ],
        },
      },
      gatewayPairing: {
        exists: true,
        parsed: {
          rows: [{ codeHash: "hash-expired", expiresAt: nowMs - 1_000 }],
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
      gatewayIdentity: { exists: true, parsed: { rows: [] } },
      gatewayPairing: {
        exists: true,
        parsed: { rows: [{ codeHash: "hash-active", expiresAt: nowMs + 60_000 }] },
      },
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
  it("reads real @omega/gateway stores accurately across pending and approved pairings without leaking secrets", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-doc-gw-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-doc-ws-"));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        OMEGA_HOME: home,
        OMEGA_DOCTOR_BROWSER_PROBE: "off",
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_ALLOWED_USERS: "1001",
      };

      saveGatewayPlatform("telegram", { botToken: "fixture-local-token" }, env);
      const codes = ["PAIR01", "PAIR02"];
      let idx = 0;
      const pairing = createFsPairingStore(env, { generate: () => codes[idx++] ?? "PAIR99" });
      pairing.issue({ platform: "telegram", chatId: "1", userId: "1001", chatType: "dm" });
      pairing.issue({ platform: "telegram", chatId: "2", userId: "1002", chatType: "dm" });

      // Approve the first code so 1 is linked and 1 stays pending.
      const claimed = pairing.claim("PAIR01");
      expect(claimed.ok).toBe(true);
      createFsIdentityStore(env).link({
        platform: "telegram",
        platformUserId: "1001",
        accountId: "owner",
      });

      const pendingCheck = collectGatewayAccessDoctorCheck(env);
      expect(pendingCheck?.id).toBe(DOCTOR_GATEWAY_ACCESS_ID);
      expect(pendingCheck?.status).toBe("warn");
      expect(pendingCheck?.measured).toContain("1 paired, 1 pending");

      // Approve the second code so 2 are linked and 0 remain pending.
      const secondClaim = pairing.claim("PAIR02");
      expect(secondClaim.ok).toBe(true);
      createFsIdentityStore(env).link({
        platform: "telegram",
        platformUserId: "1002",
        accountId: "owner",
      });

      const approvedCheck = collectGatewayAccessDoctorCheck(env);
      expect(approvedCheck?.status).toBe("ok");
      expect(approvedCheck?.measured).toContain("2 paired, 0 pending");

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
      expect(gatewayCheck?.measured).toContain("2 paired, 0 pending");
      expect(stdout).not.toContain("fixture-local-token");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("warns on a pending pairing code even when gateway.json does not exist", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-doc-gw-pending-"));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        OMEGA_HOME: home,
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_ALLOWED_USERS: "",
      };
      const pairing = createFsPairingStore(env, { generate: () => "WAIT01" });
      pairing.issue({ platform: "telegram", chatId: "9", userId: "9001", chatType: "dm" });

      const check = collectGatewayAccessDoctorCheck(env);
      expect(check?.status).toBe("warn");
      expect(check?.measured).toContain(
        "channels: none; pairing: default-deny (0 paired, 1 pending)",
      );
      expect(check?.fixCommand).toBe("omega gateway status");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("returns undefined and creates zero files on a clean home, and fails without leaking tokens on corrupt JSON", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-doc-gw-clean-"));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        OMEGA_HOME: home,
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_ALLOWED_USERS: "",
      };
      expect(collectGatewayAccessDoctorCheck(env)).toBeUndefined();
      expect(readdirSync(home)).toEqual([]);

      writeFileSync(
        path.join(home, "gateway.json"),
        '{"platforms":{"telegram":{"botToken":"corrupt-secret-token"',
        "utf8",
      );
      const corruptCheck = collectGatewayAccessDoctorCheck(env);
      expect(corruptCheck?.status).toBe("fail");
      expect(corruptCheck?.measured).toContain("corrupt gateway store: gateway.json");
      expect(corruptCheck?.measured).not.toContain("corrupt-secret-token");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
