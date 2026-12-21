import { hasFlag } from "./utils.js";

/**
 * Default general-purpose software-engineering verification prompt injected by `--self-verify`
 * / `OMEGA_SELF_VERIFY=1`. Contains zero benchmark or task-specific references.
 */
export const DEFAULT_SELF_VERIFY_PROMPT =
  "Before finishing, rigorously verify your solution from scratch: re-read every requirement, " +
  "run independent edge-case and adversarial tests against all modified files/outputs, check for " +
  "subtle bugs, formatting/schema mismatches, missing files, or leftover temporary artifacts, and " +
  "fix anything that fails. If everything passes completely, reply with your concise final summary.";

export const DEFAULT_SELF_VERIFY_MAX_ROUNDS = 2;

export interface ResolvedChatSelfVerifyOptions {
  readonly enabled: boolean;
  readonly maxRounds: number;
  readonly prompt: string;
}

function isTruthyEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
}

function parseMaxRounds(value: string | undefined): number {
  const trimmed = value?.trim();
  if (!trimmed) return DEFAULT_SELF_VERIFY_MAX_ROUNDS;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return DEFAULT_SELF_VERIFY_MAX_ROUNDS;
  return parsed;
}

/**
 * Resolve opt-in self-verification (`--self-verify` or `OMEGA_SELF_VERIFY=1`).
 * Disabled by default so interactive UX is completely unchanged.
 */
export function resolveChatSelfVerifyOptions(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = typeof process !== "undefined"
    ? process.env
    : {},
): ResolvedChatSelfVerifyOptions {
  const enabled = hasFlag(args, "--self-verify") || isTruthyEnv(env.OMEGA_SELF_VERIFY);
  return {
    enabled,
    maxRounds: parseMaxRounds(env.OMEGA_SELF_VERIFY_MAX_ROUNDS),
    prompt: DEFAULT_SELF_VERIFY_PROMPT,
  };
}
