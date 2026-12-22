/**
 * Opt-out rules and non-blocking concurrency lock for automatic background bundle self-updates.
 *
 * Opt-out precedence (any disables automatic swap):
 *   - `OMEGA_NO_UPDATE_CHECK` non-empty (disables both check and auto-update)
 *   - `OMEGA_NO_AUTO_UPDATE=1` (or any truthy value: 1 / true / yes / on)
 *   - `OMEGA_AUTO_UPDATE=0` (or false / no / off), or any value that is not a known "on" one
 *   - `OMEGA_OFFLINE=1` (or true)
 *   - `autoUpdate: false` in `~/.omega/config.json`, or any value there that is not `true`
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
  /** True when config.json holds an `autoUpdate` that is neither true nor false; `autoUpdate` is then false. */
  readonly autoUpdateUnknown?: true;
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
    const value = record["autoUpdate"];
    if (value === undefined || value === null) return {};
    return typeof value === "boolean" ? { autoUpdate: value } : { autoUpdate: false, autoUpdateUnknown: true };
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
  return autoUpdateOffReason(env, config) !== undefined;
}

/**
 * The setting that turns automatic updates off, in words for the user; undefined when they are on. A value of an
 * on/off setting that Omega does not know counts as off: the user touched the switch, and a guess of "on" would
 * replace their install. Pure.
 */
export function autoUpdateOffReason(env: NodeJS.ProcessEnv = process.env, config: AutoUpdateConfig = {}): string | undefined {
  if ((env["OMEGA_NO_UPDATE_CHECK"] ?? "").trim().length > 0) {
    return "OMEGA_NO_UPDATE_CHECK is set";
  }
  if (isOfflineMode(env)) {
    return "offline mode is on (OMEGA_OFFLINE)";
  }
  const noAuto = (env[NO_AUTO_UPDATE_ENV] ?? "").trim().toLowerCase();
  if (noAuto.length > 0 && !FALSY_VALUES.has(noAuto)) {
    return `${NO_AUTO_UPDATE_ENV} is set`;
  }
  const autoEnv = (env[AUTO_UPDATE_ENV] ?? "").trim().toLowerCase();
  if (TRUTHY_VALUES.has(autoEnv)) {
    return undefined;
  }
  if (autoEnv.length > 0) {
    return FALSY_VALUES.has(autoEnv) ? `${AUTO_UPDATE_ENV} turns them off` : unknownAutoUpdateSetting(env, config);
  }
  return config.autoUpdate === false ? (unknownAutoUpdateSetting(env, config) ?? '"autoUpdate" is false in config.json') : undefined;
}

/** Names the automatic-update switch that holds a value Omega does not know, with what to use instead; else undefined. Pure. */
export function unknownAutoUpdateSetting(env: NodeJS.ProcessEnv = process.env, config: AutoUpdateConfig = {}): string | undefined {
  const autoEnv = (env[AUTO_UPDATE_ENV] ?? "").trim().toLowerCase();
  if (autoEnv.length > 0) {
    return FALSY_VALUES.has(autoEnv) || TRUTHY_VALUES.has(autoEnv)
      ? undefined
      : `${AUTO_UPDATE_ENV} has a value Omega does not know, which counts as off; use 1 to turn them on, or 0 to turn them off`;
  }
  return config.autoUpdateUnknown === true
    ? '"autoUpdate" in config.json has a value Omega does not know, which counts as off; use true to turn them on, or false to turn them off'
    : undefined;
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

/** True when the lock was taken, false when another update holds it, or the error code when it cannot be created at all. */
function tryAcquireLock(lockDir: string, now: number): boolean | string {
  try {
    mkdirSync(path.dirname(lockDir), { recursive: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "unknown error";
  }
  try {
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(path.join(lockDir, AUTO_UPDATE_LOCK_OWNER), `${JSON.stringify({ pid: process.pid, createdAt: now })}\n`, { mode: 0o600 });
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      return code ?? "unknown error";
    }
    if (!existsSync(lockDir) || !isLockStale(lockDir, now)) {
      return false;
    }
    try {
      rmSync(lockDir, { recursive: true, force: true });
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(path.join(lockDir, AUTO_UPDATE_LOCK_OWNER), `${JSON.stringify({ pid: process.pid, createdAt: now })}\n`, { mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Run `action` under a non-blocking per-user lock so two simultaneous `omega chat` launches never
 * race to swap the same bundle directory. Returns `{ acquired: false }` immediately when contended, with
 * `unavailable` (the error code) when nobody holds the lock but it cannot be created, as in a read-only home.
 */
export async function withAutoUpdateLock<T>(
  env: NodeJS.ProcessEnv,
  action: () => Promise<T>,
  now: number = Date.now()
): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false; readonly unavailable?: string }> {
  const lockDir = autoUpdateLockPath(env);
  const taken = tryAcquireLock(lockDir, now);
  if (taken !== true) {
    return taken === false ? { acquired: false } : { acquired: false, unavailable: taken };
  }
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
