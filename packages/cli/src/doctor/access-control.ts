/**
 * Doctor access-control report for messaging gateway channels, allowlists, and pairing policy.
 * Pure & read-only: never creates files, never mutates stores, and never prints tokens or secrets.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createFsIdentityStore, gatewayHomeDir, listPendingGatewayPairings } from "@omega/gateway";
import type { DoctorCheckResult, DoctorJsonFile, DoctorStatus } from "./checks.js";

export const DOCTOR_GATEWAY_ACCESS_ID = "gateway-access";

const POSITIVE_INT_RE = /^[1-9][0-9]*$/u;

export interface GatewayAccessDoctorInput {
  /** Whether TELEGRAM_BOT_TOKEN is non-empty (value is never stored or printed). */
  readonly telegramTokenSet: boolean;
  /** Raw TELEGRAM_ALLOWED_USERS env string, if set. */
  readonly telegramAllowedUsersRaw?: string;
  /** Parsed contents of `$OMEGA_HOME/gateway.json`. */
  readonly gatewayConfig: DoctorJsonFile;
  /** Parsed contents of `$OMEGA_HOME/gateway-pairing.json`. */
  readonly gatewayPairing: DoctorJsonFile;
  /** Parsed contents of `$OMEGA_HOME/gateway-identity.json`. */
  readonly gatewayIdentity: DoctorJsonFile;
  /** Linked identity count read from `createFsIdentityStore(env).links()`. */
  readonly pairedCount?: number;
  /** Unexpired pending pairing count read from `listPendingGatewayPairings(env, nowMs)`. */
  readonly pendingCount?: number;
  /** Clock for checking whether pending pairing codes have expired. */
  readonly nowMs?: number;
}

function readOptionalJson(filePath: string): DoctorJsonFile {
  if (!existsSync(filePath)) return { exists: false };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return isPlainObject(parsed)
      ? { exists: true, parsed }
      : { exists: true, parseError: "not a JSON object" };
  } catch (error) {
    return { exists: true, parseError: error instanceof Error ? error.message : String(error) };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function countRows(parsed: unknown): readonly Record<string, unknown>[] {
  if (!isPlainObject(parsed) || !Array.isArray(parsed.rows)) return [];
  return parsed.rows.filter((entry): entry is Record<string, unknown> => isPlainObject(entry));
}

/**
 * Pure check summarizing local Telegram allowlist posture and hosted gateway channel/pairing policy.
 * Returns `undefined` when neither local gateway env vars nor gateway state files are present.
 */
export function checkGatewayAccessControl(
  input: GatewayAccessDoctorInput,
): DoctorCheckResult | undefined {
  const allowedRaw = input.telegramAllowedUsersRaw ?? "";
  const hasAllowedEnv = allowedRaw.trim().length > 0;
  const hasAnyFile =
    input.gatewayConfig.exists || input.gatewayPairing.exists || input.gatewayIdentity.exists;
  if (!input.telegramTokenSet && !hasAllowedEnv && !hasAnyFile) {
    return undefined;
  }

  const base = {
    id: DOCTOR_GATEWAY_ACCESS_ID,
    group: "project" as const,
    label: "gateway access policy",
    expected:
      "explicit allowlist ids for local bot; paired identities and valid JSON for gateway channels",
  };

  const parts: string[] = [];
  let status: DoctorStatus = "ok";
  let fixCommand: string | undefined;

  const raise = (next: DoctorStatus, cmd?: string): void => {
    if (next === "fail" || (next === "warn" && status === "ok")) status = next;
    if (fixCommand === undefined && cmd !== undefined) fixCommand = cmd;
  };

  // 1. Local bot channel & allowlist (TELEGRAM_BOT_TOKEN + TELEGRAM_ALLOWED_USERS)
  if (input.telegramTokenSet || hasAllowedEnv) {
    if (hasAllowedEnv) {
      const entries = allowedRaw.split(",").map((s) => s.trim());
      const validIds = new Set<string>();
      let invalidCount = 0;
      for (const entry of entries) {
        if (POSITIVE_INT_RE.test(entry)) validIds.add(entry);
        else invalidCount += 1;
      }
      if (invalidCount > 0) {
        parts.push(
          `local telegram allowlist has ${invalidCount} invalid entr${invalidCount === 1 ? "y" : "ies"} (${validIds.size} valid)`,
        );
        raise("fail");
      } else {
        parts.push(
          `local telegram: ${input.telegramTokenSet ? "token set, " : ""}allowlist default-deny (${validIds.size} user${validIds.size === 1 ? "" : "s"})`,
        );
      }
    } else if (input.telegramTokenSet) {
      parts.push(
        "local telegram: token set, TELEGRAM_ALLOWED_USERS unset (default-deny until --allow <id>)",
      );
      raise("warn");
    }
  }

  // 2. Hosted gateway files (gateway.json, gateway-identity.json, gateway-pairing.json)
  const corruptFiles: string[] = [];
  if (
    input.gatewayConfig.exists &&
    (input.gatewayConfig.parseError !== undefined || !isPlainObject(input.gatewayConfig.parsed))
  ) {
    corruptFiles.push("gateway.json");
  }
  if (
    input.gatewayPairing.exists &&
    (input.gatewayPairing.parseError !== undefined || !isPlainObject(input.gatewayPairing.parsed))
  ) {
    corruptFiles.push("gateway-pairing.json");
  }
  if (
    input.gatewayIdentity.exists &&
    (input.gatewayIdentity.parseError !== undefined || !isPlainObject(input.gatewayIdentity.parsed))
  ) {
    corruptFiles.push("gateway-identity.json");
  }

  if (corruptFiles.length > 0) {
    parts.push(`corrupt gateway store: ${corruptFiles.join(", ")}`);
    raise("fail", "omega gateway status");
  } else if (hasAnyFile) {
    const platformsObj =
      isPlainObject(input.gatewayConfig.parsed) &&
      isPlainObject(input.gatewayConfig.parsed.platforms)
        ? input.gatewayConfig.parsed.platforms
        : {};
    const channelEntries = Object.entries(platformsObj).filter(([, cfg]) => isPlainObject(cfg));
    const channels = channelEntries.map(([name, cfg]) => {
      const hasWebhookSecret =
        typeof (cfg as Record<string, unknown>).webhookSecret === "string" &&
        ((cfg as Record<string, unknown>).webhookSecret as string).trim().length > 0;
      return `${name}(${hasWebhookSecret ? "webhook" : "long-poll"})`;
    });

    const pairedCount = input.pairedCount ?? countRows(input.gatewayIdentity.parsed).length;

    const nowMs = input.nowMs ?? Date.now();
    const activePending =
      input.pendingCount ??
      countRows(input.gatewayPairing.parsed).filter(
        (entry) => typeof entry.expiresAt === "number" && entry.expiresAt > nowMs,
      ).length;

    const channelSummary =
      channels.length > 0 ? `channels: ${channels.join(", ")}` : "channels: none";
    const pairingSummary = `pairing: default-deny (${pairedCount} paired, ${activePending} pending)`;
    parts.push(`${channelSummary}; ${pairingSummary}`);

    if (activePending > 0) {
      raise("warn", "omega gateway status");
    } else if (channels.length > 0 && pairedCount === 0) {
      raise("warn", "omega gateway status");
    }
  }

  return {
    ...base,
    status,
    measured: parts.join(" · "),
    ...(fixCommand !== undefined ? { fixCommand } : {}),
  };
}

/** Collect the gateway access-control doctor row from the machine environment and `$OMEGA_HOME`. Never throws. */
export function collectGatewayAccessDoctorCheck(
  env: NodeJS.ProcessEnv = process.env,
  nowMs?: number,
): DoctorCheckResult | undefined {
  const home = gatewayHomeDir(env);
  const gatewayConfig = readOptionalJson(path.join(home, "gateway.json"));
  const gatewayPairing = readOptionalJson(path.join(home, "gateway-pairing.json"));
  const gatewayIdentity = readOptionalJson(path.join(home, "gateway-identity.json"));
  const identityValid = gatewayIdentity.exists && gatewayIdentity.parseError === undefined;
  const pairingValid = gatewayPairing.exists && gatewayPairing.parseError === undefined;
  return checkGatewayAccessControl({
    telegramTokenSet: (env.TELEGRAM_BOT_TOKEN ?? "").trim().length > 0,
    ...(env.TELEGRAM_ALLOWED_USERS !== undefined
      ? { telegramAllowedUsersRaw: env.TELEGRAM_ALLOWED_USERS }
      : {}),
    gatewayConfig,
    gatewayPairing,
    gatewayIdentity,
    ...(identityValid ? { pairedCount: createFsIdentityStore(env).links().length } : {}),
    ...(pairingValid
      ? { pendingCount: listPendingGatewayPairings(env, nowMs ?? Date.now()).length }
      : {}),
    ...(nowMs !== undefined ? { nowMs } : {}),
  });
}
