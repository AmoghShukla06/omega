import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Sandbox } from "@omega/core";
import { createDaytonaSandbox, createE2BSandbox } from "@omega/sandbox-hosted-provider";
import type {
  SessionHandoffArtifactRef,
  SessionHandoffFireOutcome,
  SessionHandoffHostedProvider,
  SessionHandoffRecord,
} from "./session-handoff.js";

const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const DEFAULT_PATCH_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;

export interface HostedSessionHandoffRunnerOptions {
  /** The local workspace that owns the queue and receives the patch artifact. */
  readonly workspaceRoot: string;
  /** Default provider when a record did not seal one. */
  readonly provider?: SessionHandoffHostedProvider;
  /** Test seam and product seam for selecting a configured E2B or Daytona sandbox. */
  readonly sandboxFactory?: (provider: SessionHandoffHostedProvider) => Promise<Sandbox>;
  /** The headless Omega executable available in the hosted image. */
  readonly omegaCommand?: string;
  /** Credentials/model settings selected by the owner; never copied into the queue record. */
  readonly runEnv?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxPatchBytes?: number;
}

interface CommandResult {
  readonly stdout: string;
  readonly exitCode: number;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled?: boolean;
  readonly truncated?: boolean;
}

function providerFrom(
  options: HostedSessionHandoffRunnerOptions,
  record: SessionHandoffRecord,
): SessionHandoffHostedProvider {
  const provider =
    record.hostedProvider ?? options.provider ?? process.env.OMEGA_OFFLOAD_PROVIDER ?? "e2b";
  if (provider !== "e2b" && provider !== "daytona") {
    throw new Error(`Unsupported hosted handoff provider: ${provider}`);
  }
  return provider;
}

async function defaultSandboxFactory(provider: SessionHandoffHostedProvider): Promise<Sandbox> {
  return provider === "e2b"
    ? createE2BSandbox({ label: "omega-session-handoff" })
    : createDaytonaSandbox({ label: "omega-session-handoff" });
}

async function run(
  sandbox: Sandbox,
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  } = {},
): Promise<CommandResult> {
  const result = await sandbox.run({
    command,
    args: [...args],
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: { ...options.env } }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
  });
  return result;
}

async function runChecked(
  sandbox: Sandbox,
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  } = {},
): Promise<CommandResult> {
  const result = await run(sandbox, command, args, options);
  if (result.exitCode !== 0 || result.timedOut || result.cancelled === true) {
    throw new Error(
      `${command} ${args[0] ?? "command"} failed with exit code ${result.exitCode}${result.timedOut ? " (timed out)" : ""}`,
    );
  }
  if (result.truncated === true) {
    throw new Error(`${command} ${args[0] ?? "command"} returned truncated output`);
  }
  return result;
}

function runIdFromOutput(output: string, fallback: string): string {
  for (const line of output.split(/\r?\n/u).reverse()) {
    try {
      const value = JSON.parse(line) as {
        readonly run?: { readonly id?: unknown };
        readonly id?: unknown;
      };
      const id = value.run?.id ?? value.id;
      if (typeof id === "string" && id.length > 0) return id;
    } catch {
      // `omega run --json` may have informational lines before the final JSON receipt.
    }
  }
  return fallback;
}

function patchArtifactPath(workspaceRoot: string, recordId: string): string {
  return path.join(workspaceRoot, ".omega", "handoff-artifacts", `${recordId}.patch`);
}

async function persistPatch(
  workspaceRoot: string,
  recordId: string,
  patch: string,
): Promise<string> {
  const absolute = patchArtifactPath(workspaceRoot, recordId);
  await mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
  await writeFile(absolute, patch, { encoding: "utf8", mode: 0o600 });
  return path.relative(workspaceRoot, absolute);
}

function repositoryUrl(record: SessionHandoffRecord): string {
  if (record.repositoryUrl === undefined) {
    throw new Error("Hosted handoff is missing the sealed repository URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(record.repositoryUrl);
  } catch {
    throw new Error("Hosted handoff has an invalid sealed repository URL");
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error("Hosted handoff repository URL must be an HTTP(S) URL without credentials");
  }
  return parsed.toString();
}

function commitSha(record: SessionHandoffRecord): string {
  if (record.commitSha === undefined || !SHA_PATTERN.test(record.commitSha)) {
    throw new Error("Hosted handoff is missing a valid sealed commit SHA");
  }
  return record.commitSha;
}

function changedFileCount(output: string): number {
  return output.trim().length === 0 ? 0 : output.trim().split(/\r?\n/u).length;
}

/**
 * Build the fire function used by the schedule daemon for `target: "hosted"` records.
 *
 * The runner never gives a hosted process the local worktree. It checks out the sealed commit in a
 * disposable E2B/Daytona sandbox, runs headless Omega there, pulls back only a git patch, and closes
 * the sandbox before reporting completion. The patch is an artifact for `/merge-task` review; this
 * function never writes into the caller's repository and never merges.
 */
export function createHostedSessionHandoffFire(
  options: HostedSessionHandoffRunnerOptions,
): (record: SessionHandoffRecord) => Promise<SessionHandoffFireOutcome> {
  const sandboxFactory = options.sandboxFactory ?? defaultSandboxFactory;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxPatchBytes = options.maxPatchBytes ?? DEFAULT_PATCH_BYTES;
  return async (record) => {
    if (record.target !== "hosted") {
      return { status: "failed", detail: "The hosted handoff runner received a non-hosted record" };
    }

    const provider = providerFrom(options, record);
    const repository = repositoryUrl(record);
    const sha = commitSha(record);
    let sandbox: Sandbox | undefined;
    try {
      sandbox = await sandboxFactory(provider);
      const repoDir = "handoff-repo";
      await runChecked(sandbox, "git", ["init", repoDir], { timeoutMs });
      await runChecked(sandbox, "git", ["remote", "add", "origin", repository], {
        cwd: repoDir,
        timeoutMs,
      });
      await runChecked(sandbox, "git", ["fetch", "--depth=1", "origin", sha], {
        cwd: repoDir,
        timeoutMs,
      });
      await runChecked(sandbox, "git", ["checkout", "--detach", sha], { cwd: repoDir, timeoutMs });
      const checkedOut = (
        await runChecked(sandbox, "git", ["rev-parse", "HEAD"], { cwd: repoDir, timeoutMs })
      ).stdout.trim();
      if (checkedOut.toLowerCase() !== sha.toLowerCase()) {
        throw new Error("Hosted handoff checkout did not match the sealed commit SHA");
      }

      const omega = options.omegaCommand ?? "omega";
      const omegaRun = await runChecked(
        sandbox,
        omega,
        [
          "run",
          "--spec",
          "omega.agent.json",
          "--input",
          record.instruction,
          "--durable",
          "--json",
          "--run-store",
          ".omega/handoff-runs.json",
        ],
        {
          cwd: repoDir,
          ...(options.runEnv === undefined ? {} : { env: options.runEnv }),
          timeoutMs,
          maxOutputBytes: 2 * 1024 * 1024,
        },
      );

      // Stage everything the run left, new files included, except Omega's own run state under .omega/.
      await runChecked(sandbox, "git", ["add", "-A", "--", ".", ":(exclude).omega"], {
        cwd: repoDir,
        timeoutMs,
      });
      const names = await runChecked(
        sandbox,
        "git",
        ["diff", "--cached", "--name-only", sha, "--"],
        {
          cwd: repoDir,
          timeoutMs,
          maxOutputBytes: Math.min(maxPatchBytes, 1 * 1024 * 1024),
        },
      );
      const patch = (
        await runChecked(sandbox, "git", ["diff", "--cached", "--binary", sha, "--"], {
          cwd: repoDir,
          timeoutMs,
          maxOutputBytes: maxPatchBytes + 1,
        })
      ).stdout;
      if (Buffer.byteLength(patch, "utf8") > maxPatchBytes) {
        throw new Error(`Hosted handoff patch exceeds the ${maxPatchBytes}-byte artifact limit`);
      }
      const patchPath = await persistPatch(options.workspaceRoot, record.id, patch);
      const runId = runIdFromOutput(omegaRun.stdout, `hosted-${record.id}`);
      const artifact: SessionHandoffArtifactRef = {
        runId,
        patchPath,
        baseSha: sha,
        headSha: checkedOut,
        changedFiles: changedFileCount(names.stdout),
        summary:
          patch.length === 0
            ? "Hosted run completed with no working-tree changes."
            : `${changedFileCount(names.stdout)} file(s) changed in the hosted run.`,
      };
      return { status: "completed", runId, artifact };
    } finally {
      if (sandbox !== undefined) {
        await sandbox.dispose?.();
      }
    }
  };
}
