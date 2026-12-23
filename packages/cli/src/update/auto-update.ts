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
import { mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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

/** An update writes its owner file right after it makes the lock. A lock that has none for this long was left behind. */
const OWNERLESS_LOCK_MS = 10_000;

/** Who made this lock, and when. Undefined when it has no owner file, or one that was cut short. */
function readOwner(lockDir: string): { readonly pid: number; readonly createdAt: number } | undefined {
  try {
    const { pid, createdAt } = JSON.parse(readFileSync(path.join(lockDir, AUTO_UPDATE_LOCK_OWNER), "utf8")) as Record<string, unknown>;
    return typeof pid === "number" && typeof createdAt === "number" ? { pid, createdAt } : undefined;
  } catch {
    return undefined;
  }
}

/** Does an update that no longer runs hold this lock? False as well when the lock is gone by now. */
function isLockStale(lockDir: string, now: number): boolean {
  const owner = readOwner(lockDir);
  if (owner === undefined) return isOld(lockDir, now);
  if (!isPidAlive(owner.pid)) return true;
  const old = now - owner.createdAt >= STALE_LOCK_MS;
  const running = processInfo(owner.pid);
  if (running === undefined) return old;
  // Another process may have got the number of an update that was killed. It started after the lock was made (the
  // system tells that to about a second) or is no omega. An omega gets the benefit of the doubt for the first ten
  // minutes, because a clock that was set forward makes a running update look the same. After that, only an update that
  // still runs keeps its lock: `omega update` by hand has no time limit.
  const startedLater = running.startedAt > owner.createdAt + 5_000;
  const isOmega = /^omega( |$)/u.test(running.command);
  return old ? startedLater || !isOmega : startedLater && !isOmega;
}

/** Was this file or folder last changed more than {@link OWNERLESS_LOCK_MS} ago? False when it is gone. */
function isOld(file: string, now: number): boolean {
  const changed = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  return changed !== undefined && Math.abs(now - changed) >= OWNERLESS_LOCK_MS; // a clock that was set back counts too
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "failed";

/** Make a file or folder that must not exist yet; false when it does. */
function makeNew(make: () => void): boolean {
  try {
    make();
    return true;
  } catch (error) {
    if (codeOf(error) === "EEXIST") return false;
    throw error;
  }
}

/** Name this process as the owner. Only one process can: the file must not exist. A lock without an owner is removed. */
function writeOwner(lockDir: string, now: number): boolean {
  const text = `${JSON.stringify({ pid: process.pid, createdAt: now })}\n`;
  try {
    return makeNew(() => writeFileSync(path.join(lockDir, AUTO_UPDATE_LOCK_OWNER), text, { mode: 0o600, flag: "wx" }));
  } catch (error) {
    removeLock(lockDir);
    throw error;
  }
}

/** Is this still the lock this process took at `now`? Another update may have taken it over. */
function isOwn(lockDir: string, now: number): boolean {
  const owner = readOwner(lockDir);
  return owner?.pid === process.pid && owner.createdAt === now;
}

/** Remove the owner file, then the folder unless another process has named itself in between. */
function removeLock(lockDir: string): void {
  try {
    rmSync(path.join(lockDir, AUTO_UPDATE_LOCK_OWNER), { force: true });
    rmdirSync(lockDir);
  } catch {
    /* best effort: a lock without an owner does not block for long */
  }
}

/**
 * Take the lock, or take over one that was left behind; false when another update holds it. Only one process at a time
 * takes a lock over, and it looks again first: another one may have taken it over since, and must keep it.
 */
function takeLock(lockDir: string, now: number): boolean {
  mkdirSync(path.dirname(lockDir), { recursive: true });
  if (makeNew(() => mkdirSync(lockDir, { mode: 0o700 }))) return writeOwner(lockDir, now);
  if (!isLockStale(lockDir, now)) return false;
  const takeover = `${lockDir}.takeover`;
  if (isOld(takeover, now)) rmSync(takeover, { force: true }); // its process was killed
  if (!makeNew(() => writeFileSync(takeover, "", { mode: 0o600, flag: "wx" }))) return false;
  try {
    if (!isLockStale(lockDir, now)) return false;
    rmSync(path.join(lockDir, AUTO_UPDATE_LOCK_OWNER), { force: true });
    return writeOwner(lockDir, now);
  } finally {
    rmSync(takeover, { force: true });
  }
}

/** Undefined when this process now holds the lock, "held" when another does, else the error code of the failed write. */
function lockProblem(lockDir: string, now: number): string | undefined {
  try {
    return takeLock(lockDir, now) ? undefined : "held";
  } catch (error) {
    return codeOf(error);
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
    if (isOwn(lockDir, now)) removeLock(lockDir);
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { processInfo } from "./process-info.js";
