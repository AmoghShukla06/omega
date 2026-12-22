/**
 * headless-contract-verifier.ts — Headless `omega chat "<prompt>"` wiring for the clean-context
 * Design-by-Contract + QuickCheck executable verifier (`Contract-Verify-Refine`, CLTH).
 *
 * Defaults OFF for one-shot headless runs; opt in via `--contract-verifier on`,
 * `OMEGA_CONTRACT_VERIFIER=on`, or deep verify mode (`--verify-tree deep` / `OMEGA_DEEP_VERIFY=1`),
 * and stays off when `--verify-gate off`, explicitly disabled via `--contract-verifier off` / env,
 * or an interactive TTY session is active.
 */

import type { ModelProvider } from "@omega/core";
import type { ChatVerifyMode } from "./config.js";
import { OFFLINE_ECHO_PROVIDER_ID } from "./omega-runtime.js";

export const CHAT_CONTRACT_VERIFIER_FLAG = "--contract-verifier";
export const CHAT_CONTRACT_VERIFIER_ENV = "OMEGA_CONTRACT_VERIFIER";

export type ChatContractVerifierSetting = "on" | "off";

export function resolveChatContractVerifierSetting(
  args: readonly string[],
  env: NodeJS.ProcessEnv
): ChatContractVerifierSetting {
  let fromFlag: ChatContractVerifierSetting | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === CHAT_CONTRACT_VERIFIER_FLAG) {
      const next = args[i + 1]?.trim().toLowerCase();
      if (next === "on" || next === "off") fromFlag = next;
    } else if (token.startsWith(`${CHAT_CONTRACT_VERIFIER_FLAG}=`)) {
      const val = token.slice(CHAT_CONTRACT_VERIFIER_FLAG.length + 1).trim().toLowerCase();
      if (val === "on" || val === "off") fromFlag = val;
    }
  }
  if (fromFlag !== undefined) return fromFlag;
  const fromEnv = env[CHAT_CONTRACT_VERIFIER_ENV]?.trim().toLowerCase();
  if (fromEnv === "on" || fromEnv === "1" || fromEnv === "true") return "on";
  if (fromEnv === "off" || fromEnv === "0" || fromEnv === "false") return "off";
  // Default OFF so solver-owned in-context `preFinishCheck` runs cleanly with zero unsolicited verifier calls;
  // opt in via `--contract-verifier on` or `OMEGA_CONTRACT_VERIFIER=on`.
  return "off";
}

export function isChatContractVerifierExplicitlyOff(
  args: readonly string[],
  env: NodeJS.ProcessEnv
): boolean {
  let explicitFlag: "on" | "off" | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === CHAT_CONTRACT_VERIFIER_FLAG) {
      const next = args[i + 1]?.trim().toLowerCase();
      if (next === "off" || next === "on") explicitFlag = next;
    } else if (token.startsWith(`${CHAT_CONTRACT_VERIFIER_FLAG}=`)) {
      const val = token.slice(CHAT_CONTRACT_VERIFIER_FLAG.length + 1).trim().toLowerCase();
      if (val === "off" || val === "on") explicitFlag = val;
    }
  }
  if (explicitFlag !== undefined) return explicitFlag === "off";
  const fromEnv = env[CHAT_CONTRACT_VERIFIER_ENV]?.trim().toLowerCase();
  return fromEnv === "off" || fromEnv === "0" || fromEnv === "false";
}

export function chatHeadlessContractVerifierOption(input: {
  readonly oneShot: boolean;
  readonly setting: ChatContractVerifierSetting;
  readonly verifyMode?: ChatVerifyMode;
  readonly explicitlyOff?: boolean;
  readonly verifyGateSetting?: "on" | "off";
  readonly env?: NodeJS.ProcessEnv;
  readonly provider: ModelProvider;
  readonly workspaceRoot: string;
}): {
  readonly contractVerifier?: {
    readonly provider: ModelProvider;
    readonly workspaceRoot: string;
    readonly allowShellProbes: boolean;
    readonly maxRepairCycles: number;
    readonly maxTurns: number;
    readonly maxOutputTokens: number;
    readonly timeoutMs: number;
  };
} {
  if (!input.oneShot || input.explicitlyOff === true || input.verifyGateSetting === "off") return {};
  const deepMode = input.verifyMode === "deep";
  if (input.setting === "off" && !deepMode) return {};
  if (input.provider.id === OFFLINE_ECHO_PROVIDER_ID) return {};
  const execEnv = input.env?.["OMEGA_CONTRACT_VERIFIER_EXEC"]?.trim().toLowerCase();
  const allowShellProbes = execEnv === "0" || execEnv === "false" || execEnv === "off" ? false : true;
  return {
    contractVerifier: {
      provider: input.provider,
      workspaceRoot: input.workspaceRoot,
      allowShellProbes,
      maxRepairCycles: deepMode ? 2 : 1,
      maxTurns: deepMode ? 8 : 6,
      maxOutputTokens: 16_384,
      timeoutMs: deepMode ? 240_000 : 90_000
    }
  };
}

export interface ContractVerifierLaunchParseResult {
  readonly setting?: ChatContractVerifierSetting;
  readonly strippedArgs: readonly string[];
  readonly error?: string;
}

/**
 * Parse `--contract-verifier on|off` or `--contract-verifier=on|off` from CLI argv and strip it cleanly
 * so `unknownChatTuiFlags` and `--help` byte fixtures remain untouched while keeping CLI flag parity.
 */
export function parseContractVerifierLaunchArgs(args: readonly string[]): ContractVerifierLaunchParseResult {
  const stripped: string[] = [];
  let setting: ChatContractVerifierSetting | undefined;
  let error: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === CHAT_CONTRACT_VERIFIER_FLAG) {
      const next = args[i + 1]?.trim().toLowerCase();
      if (next === "on" || next === "off") {
        setting = next;
        i += 1;
        continue;
      }
      error = `omega chat: ${CHAT_CONTRACT_VERIFIER_FLAG} takes on or off; got ${JSON.stringify(args[i + 1] ?? "")}.\n`;
      if (args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) i += 1;
      continue;
    }
    if (token.startsWith(`${CHAT_CONTRACT_VERIFIER_FLAG}=`)) {
      const val = (token.split("=", 2)[1] ?? "").trim().toLowerCase();
      if (val === "on" || val === "off") {
        setting = val;
      } else {
        error = `omega chat: ${CHAT_CONTRACT_VERIFIER_FLAG} takes on or off; got ${JSON.stringify(val)}.\n`;
      }
      continue;
    }
    stripped.push(token);
  }

  return {
    ...(setting !== undefined ? { setting } : {}),
    strippedArgs: stripped,
    ...(error !== undefined ? { error } : {})
  };
}
