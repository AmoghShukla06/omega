/**
 * Startup update-notice (U1) + its per-user cache (W2-16). Pure helpers keep the on-launch check INSTANT
 * and NON-BLOCKING: show a notice from the last cached "behind" count immediately, refresh in the
 * background (no network on the hot path), 24h cadence, opt-out honored. The cache lives at
 * `~/.omega/update-check.json` — per-user, so one cache serves every directory omega launches from —
 * written atomically (0600 tmp + rename); a corrupt cache is quarantined to
 * `update-check.json.corrupt-<ts>` and treated as absent, never a crash.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";

export interface UpdateCheckState {
  readonly lastCheck?: number;
  /** Git-checkout installs: how many commits behind upstream the last refresh saw. */
  readonly behind?: number;
  /** Bundle installs: the latest version the release server last advertised (for the cached notice). */
  readonly latestVersion?: string;
  readonly updateAvailable?: boolean;
  readonly autoUpdatedFrom?: string; readonly autoUpdatedTo?: string;
  /** Version the user explicitly rolled back from; auto-update skips re-installing this version. */
  readonly skippedVersion?: string;
  /** An optional package npm left out of `latestVersion`, so the background npm update did not install it. */
  readonly missingPackage?: string;
  /** The background update keeps the installed version: it cannot tell whether another Omega is open. "told" once a launch said so. */
  readonly sessionsUnclear?: "new" | "told";
  /** The package manager that owns the install (package-manager-update.ts); it shapes the notice's command. */
  readonly installedBy?: "homebrew" | "npm";
}

const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CACHE_FILE = "update-check.json";

/** Absolute path of the per-user notice cache (`~/.omega/update-check.json`; honors OMEGA_HOME). */
export function updateCheckCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), CACHE_FILE);
}

/**
 * Read the per-user cache. Missing file → undefined. Unparseable/mis-shaped file → quarantined to
 * `update-check.json.corrupt-<ts>` (kept for inspection, never re-read) and undefined.
 */
export function readUpdateCheckState(env: NodeJS.ProcessEnv = process.env): UpdateCheckState | undefined {
  const file = updateCheckCachePath(env);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not a JSON object");
    }
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record["lastCheck"] === "number" ? { lastCheck: record["lastCheck"] } : {}),
      ...(typeof record["behind"] === "number" && record["behind"] >= 0 ? { behind: record["behind"] } : {}),
      ...(typeof record["latestVersion"] === "string" ? { latestVersion: record["latestVersion"] } : {}),
      ...(typeof record["updateAvailable"] === "boolean" ? { updateAvailable: record["updateAvailable"] } : {}),
      ...(typeof record["autoUpdatedFrom"] === "string" && record["autoUpdatedFrom"].length > 0 ? { autoUpdatedFrom: record["autoUpdatedFrom"] } : {}),
      ...(typeof record["autoUpdatedTo"] === "string" && record["autoUpdatedTo"].length > 0 ? { autoUpdatedTo: record["autoUpdatedTo"] } : {}),
      ...(typeof record["skippedVersion"] === "string" && record["skippedVersion"].length > 0 ? { skippedVersion: record["skippedVersion"] } : {}),
      ...(typeof record["missingPackage"] === "string" && record["missingPackage"].length > 0 ? { missingPackage: record["missingPackage"] } : {}),
      ...(record["sessionsUnclear"] === "new" || record["sessionsUnclear"] === "told" ? { sessionsUnclear: record["sessionsUnclear"] } : {}),
      ...(record["installedBy"] === "homebrew" || record["installedBy"] === "npm" ? { installedBy: record["installedBy"] } : {})
    };
  } catch {
    quarantineCorruptCache(file);
    return undefined;
  }
}

/** Atomic (0600 tmp + rename) write of the per-user cache. Fail-soft: returns false, never throws. */
export function persistUpdateCheckState(state: UpdateCheckState, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const file = updateCheckCachePath(env);
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid.toString(36)}`;
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600); // `mode` only applies on create; enforce on rewrite of a leftover tmp too
    } catch {
      /* best effort */
    }
    renameSync(tmp, file);
    return true;
  } catch {
    return false; // a cache write must never break a command
  }
}

function quarantineCorruptCache(file: string): void {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let target = `${file}.corrupt-${stamp}`;
    let attempt = 0;
    while (existsSync(target)) {
      attempt += 1;
      target = `${file}.corrupt-${stamp}-${attempt}`;
    }
    renameSync(file, target);
  } catch {
    /* quarantine is best-effort */
  }
}

/** A one-line notice from a known "behind" count, or undefined when up to date. Pure. */
export function updateNoticeFor(behind: number | undefined): string | undefined {
  if (behind === undefined || behind <= 0) {
    return undefined;
  }
  return `↑ ${behind} update${behind === 1 ? "" : "s"} available — run \`omega update\``;
}

/**
 * A one-line notice for a BUNDLE install from the cached remote version. Distinct from the git notice
 * (which counts commits): a bundle install has a single named remote release, so we name the version. Pure.
 */
export function bundleUpdateNoticeFor(latestVersion: string | undefined, updateAvailable: boolean | undefined, sessionsUnclear?: UpdateCheckState["sessionsUnclear"]): string | undefined {
  if (updateAvailable !== true || latestVersion === undefined || latestVersion.length === 0) {
    return undefined;
  }
  const why = sessionsUnclear === "new" ? " (it did not update itself: it cannot tell whether another omega is open, see auto-update.log)" : "";
  return `↑ omega ${latestVersion} is available — run \`omega update\`${why}`;
}

/** A one-line notice confirming a completed background self-update, with its 1-command rollback hint. Pure. */
export function bundleAutoUpdatedNoticeFor(
  fromVersion: string | undefined,
  toVersion: string | undefined,
  updateAvailable: boolean | undefined
): string | undefined {
  if (updateAvailable === true || fromVersion === undefined || toVersion === undefined || fromVersion.length === 0 || toVersion.length === 0) {
    return undefined;
  }
  return `✓ omega auto-updated ${fromVersion} → ${toVersion} (\`omega update rollback\` to revert)`;
}

/** What an omega without the optional package `name` cannot do. */
export function lossWithout(name: string): string {
  return name === "playwright" ? "the browser tools do not work" : `what needs ${name} does not work`;
}

/**
 * The notice for an install a package manager owns (package-manager-update.ts). Homebrew updates only when asked,
 * so its notice names the brew command `omega update` runs; npm's background update names what it changed. Pure.
 */
export function packageManagerNoticeFor(state: UpdateCheckState): string | undefined {
  const { latestVersion, updateAvailable, autoUpdatedFrom, autoUpdatedTo } = state;
  if (updateAvailable === true && latestVersion !== undefined && latestVersion.length > 0) {
    if (state.installedBy === "npm" && state.sessionsUnclear === "new")
      return bundleUpdateNoticeFor(latestVersion, true, "new");
    if (state.installedBy === "npm" && state.missingPackage !== undefined)
      return `↑ omega ${latestVersion} is available, but npm left out ${state.missingPackage} — run \`omega update\` to update without it (${lossWithout(state.missingPackage)} then)`;
    return state.installedBy === "homebrew"
      ? `↑ omega ${latestVersion} is available — run \`omega update\` (it runs \`brew upgrade future-agi/tap/omega\`)`
      : `↑ omega ${latestVersion} is available — run \`omega update\``;
  }
  if (updateAvailable !== true && autoUpdatedFrom !== undefined && autoUpdatedTo !== undefined) {
    return `✓ omega updated itself ${autoUpdatedFrom} → ${autoUpdatedTo} with npm; changes: https://github.com/future-agi/omega/releases/tag/v${autoUpdatedTo} (\`omega update rollback --yes\` goes back)`;
  }
  return undefined;
}

/**
 * The instant (no-network) notice from cached state. Prefers the git "behind" count when present (source
 * checkouts), else falls back to the bundle-install remote-version or auto-updated notice. Pure.
 */
export function cachedUpdateNotice(state: UpdateCheckState | undefined): string | undefined {
  if (state?.installedBy !== undefined) {
    return packageManagerNoticeFor(state);
  }
  return (
    updateNoticeFor(state?.behind) ??
    bundleUpdateNoticeFor(state?.latestVersion, state?.updateAvailable, state?.sessionsUnclear) ??
    bundleAutoUpdatedNoticeFor(state?.autoUpdatedFrom, state?.autoUpdatedTo, state?.updateAvailable)
  );
}

/** Is a background refresh due (never checked, or older than the interval)? Pure. */
export function updateCheckDue(state: UpdateCheckState | undefined, now: number, intervalMs: number = DEFAULT_INTERVAL_MS): boolean {
  if (state?.lastCheck === undefined) {
    return true;
  }
  return now - state.lastCheck >= intervalMs;
}
