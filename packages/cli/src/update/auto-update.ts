/**
 * Opt-out rules and non-blocking concurrency lock for automatic background bundle self-updates.
 *
 * Opt-out precedence (any disables automatic swap):
 *   - `OMEGA_NO_UPDATE_CHECK` non-empty (disables both check and auto-update)
 *   - `OMEGA_NO_AUTO_UPDATE=1` (or any truthy value: 1 / true / yes / on)
 *   - `OMEGA_AUTO_UPDATE=0` (or false / no / off)
 *   - `OMEGA_OFFLINE=1` (or true)
 *   - `autoUpdate: false` in `~/.omega/config.json`
 *
 * No process spawning or dynamic imports live here (keeps bundle load-site checks clean).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { releaseConfigPath } from "./release-source.js";

/** Env variable to enable (`1`) or disable (`0`/`false`/`off`) automatic background updates. */
export const AUTO_UPDATE_ENV = "OMEGA_AUTO_UPDATE";
/** Env variable to disable automatic background updates (`1`/`true`). */
export const NO_AUTO_UPDATE_ENV = "OMEGA_NO_AUTO_UPDATE";

const AUTO_UPDATE_LOCK_DIR = "auto-update.lock";
const AUTO_UPDATE_LOCK_OWNER = "owner.json";
const STALE_LOCK_MS = 10 * 60 * 1000;

const FALSY_VALUES = new Set(["0", "false", "no", "off"]);
const TRUTHY_VALUES = new Set(["1", "true", "yes", "on"]);

export interface AutoUpdateConfig {
  readonly autoUpdate?: boolean;
}

/** Fail-soft read of `autoUpdate` from `~/.omega/config.json`. Never throws. */
export function readAutoUpdateConfig(env: NodeJS.ProcessEnv = process.env): AutoUpdateConfig {
  try {
    const raw = readFileSync(releaseConfigPath(env), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const record = parsed as Record<string, unknown>;
    return typeof record["autoUpdate"] === "boolean" ? { autoUpdate: record["autoUpdate"] } : {};
  } catch {
    return {};
  }
}

/** True when `OMEGA_OFFLINE` is set to a truthy value (1, true, yes, on). Pure. */
export function isOfflineMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUTHY_VALUES.has((env["OMEGA_OFFLINE"] ?? "").trim().toLowerCase());
}

/**
 * True when automatic background bundle swaps are opted out via environment or config. Pure.
 * Note: `OMEGA_NO_UPDATE_CHECK` disables both checks and auto-updates; `OMEGA_NO_AUTO_UPDATE=1`
 * or `OMEGA_AUTO_UPDATE=0` disables automatic swaps while still allowing read-only update notices.
 */
export function isAutoUpdateDisabled(env: NodeJS.ProcessEnv = process.env, config: AutoUpdateConfig = {}): boolean {
  if ((env["OMEGA_NO_UPDATE_CHECK"] ?? "").trim().length > 0) {
    return true;
  }
  if (isOfflineMode(env)) {
    return true;
  }
  const noAuto = (env[NO_AUTO_UPDATE_ENV] ?? "").trim().toLowerCase();
  if (noAuto.length > 0 && !FALSY_VALUES.has(noAuto)) {
    return true;
  }
  const autoEnv = (env[AUTO_UPDATE_ENV] ?? "").trim().toLowerCase();
  if (autoEnv.length > 0 && FALSY_VALUES.has(autoEnv)) {
    return true;
  }
  if (autoEnv.length > 0 && TRUTHY_VALUES.has(autoEnv)) {
    return false;
  }
  return config.autoUpdate === false;
}

/** True when the user explicitly opted into automatic background updates via env or config. Pure. */
export function isAutoUpdateExplicitlyEnabled(env: NodeJS.ProcessEnv = process.env, config: AutoUpdateConfig = {}): boolean {
  if (isAutoUpdateDisabled(env, config)) {
    return false;
  }
  const autoEnv = (env[AUTO_UPDATE_ENV] ?? "").trim().toLowerCase();
  if (TRUTHY_VALUES.has(autoEnv)) {
    return true;
  }
  return config.autoUpdate === true;
}

/** Path to the per-user auto-update lock directory (`~/.omega/auto-update.lock`). */
export function autoUpdateLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), AUTO_UPDATE_LOCK_DIR);
}

/** Is a process with this id running (one we may not signal counts as running)? */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isLockStale(lockDir: string, now: number): boolean {
  const ownerFile = path.join(lockDir, AUTO_UPDATE_LOCK_OWNER);
  try {
    const parsed = JSON.parse(readFileSync(ownerFile, "utf8")) as { pid?: unknown; createdAt?: unknown };
    if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
      return true;
    }
    if (typeof parsed.createdAt === "number" && now - parsed.createdAt >= STALE_LOCK_MS) {
      return true;
    }
    return false;
  } catch {
    try {
      const mtime = statSync(lockDir).mtimeMs;
      return now - mtime >= STALE_LOCK_MS;
    } catch {
      return true;
    }
  }
}

/** Make the lock directory with its owner file. A lock that cannot name its owner is removed again. */
function writeLock(lockDir: string, now: number): void {
  mkdirSync(lockDir, { mode: 0o700 });
  try {
    writeFileSync(path.join(lockDir, AUTO_UPDATE_LOCK_OWNER), `${JSON.stringify({ pid: process.pid, createdAt: now })}\n`, { mode: 0o600 });
  } catch (error) {
    rmSync(lockDir, { recursive: true, force: true });
    throw error;
  }
}

/** Undefined when this process now holds the lock, "held" when another does, else the error code of the failed write. */
function lockProblem(lockDir: string, now: number): string | undefined {
  const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "failed";
  try {
    mkdirSync(path.dirname(lockDir), { recursive: true });
    writeLock(lockDir, now);
    return undefined;
  } catch (error) {
    if (codeOf(error) !== "EEXIST") return codeOf(error);
    if (!existsSync(lockDir) || !isLockStale(lockDir, now)) return "held";
    try {
      rmSync(lockDir, { recursive: true, force: true });
      writeLock(lockDir, now);
      return undefined;
    } catch (retryError) {
      return codeOf(retryError) === "EEXIST" ? "held" : codeOf(retryError);
    }
  }
}

/**
 * Run `action` under a non-blocking per-user lock so two simultaneous `omega chat` launches never
 * race to swap the same bundle directory. Returns `{ acquired: false }` immediately when contended;
 * `writeError` is set when nobody holds the lock but it could not be written, as on a full disk.
 */
export async function withAutoUpdateLock<T>(
  env: NodeJS.ProcessEnv,
  action: () => Promise<T>,
  now: number = Date.now()
): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false; readonly writeError?: string }> {
  const lockDir = autoUpdateLockPath(env);
  const problem = lockProblem(lockDir, now);
  if (problem !== undefined) return problem === "held" ? { acquired: false } : { acquired: false, writeError: problem };
  try {
    return { acquired: true, value: await action() };
  } finally {
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
