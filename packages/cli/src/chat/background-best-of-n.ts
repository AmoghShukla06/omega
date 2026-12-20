import { LocalSandbox, type LocalSandboxPolicy } from "@omega/core";
import { chatSandboxPolicy } from "./sandbox-policy.js";

export const BACKGROUND_BEST_OF_MAX_TRIES = 3;
const VERIFICATION_TIMEOUT_MS = 10 * 60 * 1000;
const VERIFICATION_OUTPUT_MAX_CHARS = 4_000;

export interface BackgroundVerification {
  readonly command: string;
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly output?: string;
  readonly durationMs: number;
}

export interface BackgroundBestOfAttemptSummary {
  readonly id: string;
  readonly attempt: number;
  readonly status: "done" | "failed" | "cancelled";
  readonly passed: boolean;
  readonly diffSize: number | null;
}

export interface BackgroundBestOfMetadata {
  readonly groupId: string;
  readonly role: "group" | "attempt";
  readonly tries: number;
  readonly attempt?: number;
  readonly verifyCommand: string;
  readonly verification?: BackgroundVerification;
  readonly winnerId?: string;
  readonly rank?: number;
  readonly winner?: boolean;
  readonly hidden?: boolean;
  readonly attempts?: readonly BackgroundBestOfAttemptSummary[];
}

export interface BackgroundBestOfCandidate {
  readonly id: string;
  readonly attempt: number;
  readonly status: "done" | "failed" | "cancelled";
  readonly verification?: BackgroundVerification;
  readonly diffStat?: string;
}

export function diffSizeFromStat(stat: string | undefined): number | null {
  if (stat === undefined || stat.trim().length === 0) return null;
  const additions = /([\d,]+) insertion(?:s)?\(\+\)/.exec(stat)?.[1];
  const deletions = /([\d,]+) deletion(?:s)?\(-\)/.exec(stat)?.[1];
  if (additions === undefined && deletions === undefined) return null;
  return [additions, deletions]
    .filter((value): value is string => value !== undefined)
    .map((value) => Number(value.replaceAll(",", "")))
    .reduce((total, value) => total + value, 0);
}

export function rankBackgroundBestOfCandidates(
  candidates: readonly BackgroundBestOfCandidate[],
): readonly BackgroundBestOfCandidate[] {
  return [...candidates].sort((left, right) => {
    const leftPassed = left.verification?.passed === true ? 0 : 1;
    const rightPassed = right.verification?.passed === true ? 0 : 1;
    if (leftPassed !== rightPassed) return leftPassed - rightPassed;
    const leftSize = diffSizeFromStat(left.diffStat) ?? Number.POSITIVE_INFINITY;
    const rightSize = diffSizeFromStat(right.diffStat) ?? Number.POSITIVE_INFINITY;
    if (leftSize !== rightSize) return leftSize - rightSize;
    return left.attempt - right.attempt;
  });
}

/**
 * The sandbox a verification command runs in. The attempt edited the worktree, so its test script is
 * untrusted code that runs without an approval, and on some hosts a confined shell can still read the
 * home's credential files. So the confinement is required (a host without it fails the check instead of
 * running it unconfined) and there is no network (a host that cannot hold that fails the check too, with
 * the fix in its output), so nothing it reads can leave.
 */
export function backgroundVerificationPolicy(cwd: string): LocalSandboxPolicy {
  const { egressAllowlist: _egressAllowlist, ...policy } = chatSandboxPolicy(cwd);
  return { ...policy, confineShell: "required", network: "none" };
}

/**
 * Run the project's verification command in the attempt's worktree under {@link backgroundVerificationPolicy}:
 * the worktree is the root, and host variables (provider keys included) do not reach it.
 */
export async function runBackgroundVerification(input: {
  readonly command: string;
  readonly cwd: string;
}): Promise<BackgroundVerification> {
  const started = Date.now();
  const sandbox = new LocalSandbox(backgroundVerificationPolicy(input.cwd));
  try {
    const result = await sandbox.run({
      command: "bash",
      args: ["-c", input.command],
      timeoutMs: VERIFICATION_TIMEOUT_MS,
    });
    const output = verificationOutput(result.stdout, result.stderr);
    return {
      command: input.command,
      passed: result.exitCode === 0,
      exitCode: result.exitCode,
      ...(output !== undefined ? { output } : {}),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    const output = error instanceof Error ? verificationOutput("", error.message) : undefined;
    return {
      command: input.command,
      passed: false,
      exitCode: null,
      ...(output !== undefined ? { output } : {}),
      durationMs: Date.now() - started,
    };
  } finally {
    await sandbox.dispose().catch(() => undefined);
  }
}

function verificationOutput(stdout: string, stderr: string): string | undefined {
  const output = [stdout, stderr]
    .filter((part) => part.length > 0)
    .join("\n")
    .trim();
  if (output.length === 0) return undefined;
  return output.length <= VERIFICATION_OUTPUT_MAX_CHARS
    ? output
    : `${output.slice(0, VERIFICATION_OUTPUT_MAX_CHARS)}…`;
}
