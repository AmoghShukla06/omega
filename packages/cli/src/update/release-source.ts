/**
 * Release-source resolution + the `latest.json` contract (pure). Omega is NOT published to a registry;
 * a bundle install self-updates by pulling a sha256-pinned tarball from a SELF-HOSTED base URL the owner
 * controls. This module owns the boring-but-load-bearing pure parts of that story:
 *   - resolving the release base URL   (env > ~/.omega/config.json; there is NO default — unset means
 *                                        "no release server configured", and self-update makes no request),
 *   - resolving the release channel     (env > config > "stable"),
 *   - building the `{base}/{channel}/latest.json` manifest URL,
 *   - parsing + validating the latest.json contract, and
 *   - a semver-ish "is the remote strictly newer than what I run?" comparator.
 *
 * Everything here is PURE and unit-tested, EXCEPT the single clearly-marked fail-soft config-file read at
 * the very bottom ({@link readReleaseConfig}) — kept in this file so the resolver and its config source
 * live together, but doing no network and no filesystem writes. Downloading/verifying/swapping the tarball
 * is a separate concern (see bundle-update.ts); this module never touches the network.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";

/**
 * There is NO default release server: this is the empty string, which {@link resolveReleaseBaseUrl} returns
 * when neither `OMEGA_RELEASE_BASE_URL` nor `~/.omega/config.json` names one. It used to be a placeholder
 * host on an unregistered domain; because the tarball's sha256 comes from that same host, whoever registered
 * the domain could have served an update that verifies. `omega update` treats "" as "no release server
 * configured" and makes no request, and an empty base can never form an absolute manifest URL, so no
 * caller can reach the network through it by accident.
 */
export const DEFAULT_RELEASE_BASE_URL = "";

/** The default release channel. A channel is just the first path segment under the base URL. */
export const DEFAULT_RELEASE_CHANNEL = "stable";

/** Env override for the base URL (highest precedence). */
export const RELEASE_BASE_URL_ENV = "OMEGA_RELEASE_BASE_URL";
/** Env override for the channel (highest precedence). */
export const RELEASE_CHANNEL_ENV = "OMEGA_RELEASE_CHANNEL";

/** The per-user config file that can persist the base URL / channel (`~/.omega/config.json`). */
const CONFIG_FILE = "config.json";

/**
 * The validated `latest.json` contract the owner's server serves at `{base}/{channel}/latest.json`.
 * `url` is an absolute http(s) URL to the tarball; `sha256` is the lowercase-hex digest the client MUST
 * verify before swapping; `minNode` is an optional Node major-version floor.
 */
export interface LatestManifest {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly notes?: string;
  readonly minNode?: number;
}

/** The subset of `~/.omega/config.json` this module reads. Unknown keys are ignored. */
export interface ReleaseConfig {
  readonly releaseBaseUrl?: string;
  readonly releaseChannel?: string;
}

/** Inputs the pure resolvers consume — the process env plus an already-parsed config object. */
export interface ReleaseSourceContext {
  readonly env?: NodeJS.ProcessEnv;
  readonly config?: ReleaseConfig;
}

// A channel must be a single safe path segment: no slashes, no traversal, no whitespace.
const CHANNEL_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

// A loose-but-real semver core: 1–4 dotted numeric segments plus an optional `-prerelease` tag.
// Deliberately loose (accepts `0.0.1`, `1.2`, `2026.7.28.1`, `1.0.0-rc.2`) but rejects junk.
const VERSION_PATTERN = /^\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?$/;

// A sha256 digest is exactly 64 hex characters.
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * Normalize a base URL: trim, strip trailing slashes, and require an http(s) origin with a host. Returns
 * `undefined` for anything that isn't a usable absolute http(s) URL (so callers can fall through to the
 * next precedence source rather than build a broken manifest URL).
 */
export function normalizeBaseUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return undefined;
  }
  if (parsed.hostname.length === 0) {
    return undefined;
  }
  // Rebuild from origin + pathname so query/hash/credentials can never leak into a manifest URL, then
  // strip any trailing slashes so joining `/{channel}/latest.json` yields exactly one separator.
  const joined = `${parsed.origin}${parsed.pathname}`;
  return joined.replace(/\/+$/, "");
}

/**
 * Resolve the base URL by precedence: env `OMEGA_RELEASE_BASE_URL` > config `releaseBaseUrl` > none
 * ({@link DEFAULT_RELEASE_BASE_URL}, the empty string). An invalid value at any level is SKIPPED (not
 * fatal) and resolution falls through to the next source; with nothing valid configured the result is ""
 * ("no release server configured"). Pure.
 */
export function resolveReleaseBaseUrl(ctx: ReleaseSourceContext = {}): string {
  const env = ctx.env ?? process.env;
  return (
    normalizeBaseUrl(env[RELEASE_BASE_URL_ENV]) ??
    normalizeBaseUrl(ctx.config?.releaseBaseUrl) ??
    DEFAULT_RELEASE_BASE_URL
  );
}

/** Is `value` a usable channel (safe single path segment)? Pure. */
export function isValidChannel(value: string | undefined): value is string {
  return typeof value === "string" && CHANNEL_PATTERN.test(value.trim());
}

/**
 * Resolve the channel by precedence: env `OMEGA_RELEASE_CHANNEL` > config `releaseChannel` > "stable".
 * Invalid values fall through. Pure.
 */
export function resolveChannel(ctx: ReleaseSourceContext = {}): string {
  const env = ctx.env ?? process.env;
  const fromEnv = env[RELEASE_CHANNEL_ENV]?.trim();
  if (isValidChannel(fromEnv)) {
    return fromEnv;
  }
  const fromConfig = ctx.config?.releaseChannel?.trim();
  if (isValidChannel(fromConfig)) {
    return fromConfig;
  }
  return DEFAULT_RELEASE_CHANNEL;
}

/** Build the channel-head manifest URL `{base}/{channel}/latest.json`. Pure. */
export function latestManifestUrl(baseUrl: string, channel: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${channel}/latest.json`;
}

/**
 * Build the PINNED manifest URL `{base}/{channel}/versions/{version}.json`. The installer's `--version`
 * flag reads this so a client can request an exact build without the server rewriting `latest.json`. Pure.
 */
export function pinnedManifestUrl(baseUrl: string, channel: string, version: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${channel}/versions/${version}.json`;
}

/** Convenience: resolve base + channel from a context, then build the head manifest URL. Pure. */
export function resolveLatestManifestUrl(ctx: ReleaseSourceContext = {}): string {
  return latestManifestUrl(resolveReleaseBaseUrl(ctx), resolveChannel(ctx));
}

/** The result of validating a candidate manifest. */
export type ParsedManifest =
  | { readonly ok: true; readonly manifest: LatestManifest }
  | { readonly ok: false; readonly reason: string };

/**
 * Validate an already-parsed value against the latest.json contract. Every failure names the offending
 * field so a mis-served manifest produces an actionable error rather than a silent no-op. Pure.
 */
export function validateLatestManifest(value: unknown): ParsedManifest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "manifest is not a JSON object" };
  }
  const record = value as Record<string, unknown>;

  const version = record["version"];
  if (typeof version !== "string" || !VERSION_PATTERN.test(version.trim())) {
    return { ok: false, reason: `invalid or missing "version" (got ${describe(version)})` };
  }
  const url = record["url"];
  if (typeof url !== "string" || normalizeDownloadUrl(url) === undefined) {
    return { ok: false, reason: `invalid or missing "url" (must be an absolute http(s) URL)` };
  }
  const sha256 = record["sha256"];
  if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256.trim())) {
    return { ok: false, reason: `invalid or missing "sha256" (must be 64 hex chars)` };
  }
  const notes = record["notes"];
  if (notes !== undefined && typeof notes !== "string") {
    return { ok: false, reason: `"notes" must be a string when present` };
  }
  const minNode = record["minNode"];
  if (minNode !== undefined && (typeof minNode !== "number" || !Number.isInteger(minNode) || minNode < 1)) {
    return { ok: false, reason: `"minNode" must be a positive integer when present` };
  }

  const manifest: LatestManifest = {
    version: version.trim(),
    url: url.trim(),
    sha256: sha256.trim().toLowerCase(),
    ...(typeof notes === "string" ? { notes } : {}),
    ...(typeof minNode === "number" ? { minNode } : {})
  };
  return { ok: true, manifest };
}

/** Parse a raw JSON string then validate it against the contract. Pure (JSON parse errors are captured). */
export function parseLatestManifest(raw: string): ParsedManifest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return { ok: false, reason: maskCaughtErrorText(error, `manifest is not valid JSON: ${(error as Error).message}`) };
  }
  return validateLatestManifest(value);
}

/**
 * Normalize a tarball download URL: it must be an absolute http(s) URL. Returns the trimmed URL or
 * `undefined`. Kept separate from {@link normalizeBaseUrl} because a download URL keeps its full path
 * (and may carry a query, e.g. a signed URL), whereas a base URL is stripped to origin+path. Pure.
 */
export function normalizeDownloadUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return undefined;
  }
  return parsed.hostname.length > 0 ? trimmed : undefined;
}

// ── semver-ish comparison ──────────────────────────────────────────────────────────────

interface ParsedVersion {
  readonly release: readonly number[];
  readonly prerelease: readonly string[];
}

/** Parse `x.y.z[-pre]` into numeric release segments + prerelease identifiers, or undefined on junk. Pure. */
export function parseVersion(raw: string): ParsedVersion | undefined {
  const trimmed = raw.trim();
  if (!VERSION_PATTERN.test(trimmed)) {
    return undefined;
  }
  const [core, ...preParts] = trimmed.split("-");
  const release = core!.split(".").map((seg) => Number.parseInt(seg, 10));
  if (release.some((n) => !Number.isFinite(n))) {
    return undefined;
  }
  const prerelease = preParts.length > 0 ? preParts.join("-").split(".") : [];
  return { release, prerelease };
}

/**
 * Compare two versions like semver: -1 if a<b, 0 if equal, 1 if a>b. Release segments compare numerically
 * (missing segments treated as 0). A version WITHOUT a prerelease outranks the same version WITH one
 * (`1.0.0` > `1.0.0-rc.1`). Prerelease identifiers compare per semver §11 (numeric<non-numeric, numeric
 * numerically, else lexically, more identifiers wins ties). Returns `undefined` if either side is junk. Pure.
 */
export function compareVersions(a: string, b: string): number | undefined {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa === undefined || pb === undefined) {
    return undefined;
  }
  const width = Math.max(pa.release.length, pb.release.length);
  for (let i = 0; i < width; i += 1) {
    const na = pa.release[i] ?? 0;
    const nb = pb.release[i] ?? 0;
    if (na !== nb) {
      return na < nb ? -1 : 1;
    }
  }
  // Equal release cores. A missing prerelease outranks a present one.
  const emptyA = pa.prerelease.length === 0;
  const emptyB = pb.prerelease.length === 0;
  if (emptyA && emptyB) {
    return 0;
  }
  if (emptyA !== emptyB) {
    return emptyA ? 1 : -1;
  }
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  const width = Math.max(a.length, b.length);
  for (let i = 0; i < width; i += 1) {
    const ida = a[i];
    const idb = b[i];
    if (ida === undefined) {
      return -1; // a ran out of identifiers first → smaller
    }
    if (idb === undefined) {
      return 1;
    }
    const numA = /^\d+$/.test(ida);
    const numB = /^\d+$/.test(idb);
    if (numA && numB) {
      const va = Number.parseInt(ida, 10);
      const vb = Number.parseInt(idb, 10);
      if (va !== vb) {
        return va < vb ? -1 : 1;
      }
    } else if (numA !== numB) {
      return numA ? -1 : 1; // numeric identifiers are lower than non-numeric
    } else if (ida !== idb) {
      return ida < idb ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Is `latest` strictly newer than `current`? The single question `omega update` asks. Fail-CLOSED: if
 * either version can't be parsed we return `false` (never offer an update we can't reason about). Pure.
 */
export function isNewerVersion(current: string, latest: string): boolean {
  const cmp = compareVersions(latest, current);
  return cmp !== undefined && cmp > 0;
}

// ── fail-soft config-file read (the ONLY impure part of this module) ─────────────────────

/** Absolute path of the per-user release config (`~/.omega/config.json`; honors OMEGA_HOME/OMEGA_PROFILE). */
export function releaseConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), CONFIG_FILE);
}

/**
 * Read the release-relevant keys from `~/.omega/config.json`. Fail-soft in every way: a missing file, bad
 * JSON, or wrong-typed fields all yield `{}` (never throws, never partially-crashes a command). This is the
 * one side-effecting function here; the pure resolvers above take the returned object as data.
 */
export function readReleaseConfig(env: NodeJS.ProcessEnv = process.env): ReleaseConfig {
  let raw: string;
  try {
    raw = readFileSync(releaseConfigPath(env), "utf8");
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record["releaseBaseUrl"] === "string" ? { releaseBaseUrl: record["releaseBaseUrl"] } : {}),
      ...(typeof record["releaseChannel"] === "string" ? { releaseChannel: record["releaseChannel"] } : {})
    };
  } catch {
    return {};
  }
}

/**
 * Convenience wrapper: read the config file for `env`, then resolve base URL + channel + the head manifest
 * URL through the pure resolvers. Bundles the one impure read with the pure resolution the command needs.
 */
export function resolveReleaseSource(env: NodeJS.ProcessEnv = process.env): {
  readonly baseUrl: string;
  readonly channel: string;
  readonly manifestUrl: string;
} {
  const config = readReleaseConfig(env);
  const baseUrl = resolveReleaseBaseUrl({ env, config });
  const channel = resolveChannel({ env, config });
  return { baseUrl, channel, manifestUrl: latestManifestUrl(baseUrl, channel) };
}

/**
 * What is wrong with the release settings, in words, or undefined. The resolvers above skip a value they cannot use,
 * so a typo would send an update to another server or channel, or to none. A blank value counts as not set, and a
 * setting in the config counts only where the environment does not replace it.
 */
export function releaseSourceProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const isSet = (value: unknown): boolean =>
    typeof value === "string" ? value.trim().length > 0 : value !== undefined && value !== null;
  const wrong = (name: string, value: unknown, rule: string): string | undefined => {
    const usable = typeof value === "string" && (rule === URL_RULE ? normalizeBaseUrl(value) !== undefined : isValidChannel(value));
    return !isSet(value) || usable ? undefined : `${name} is ${shownSetting(value)}, which is not ${rule}`;
  };
  const baseUrl = env[RELEASE_BASE_URL_ENV];
  const channel = env[RELEASE_CHANNEL_ENV];
  const fromEnv = wrong(RELEASE_BASE_URL_ENV, baseUrl, URL_RULE) ?? wrong(RELEASE_CHANNEL_ENV, channel, CHANNEL_RULE);
  if (fromEnv !== undefined) return fromEnv;

  const file = releaseConfigPath(env);
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (isSet(baseUrl) || code === "ENOENT" || code === "ENOTDIR") return undefined;
    return code === undefined ? `${file} is not a JSON object` : `${file} cannot be read (${code})`;
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return isSet(baseUrl) ? undefined : `${file} is not a JSON object`;
  }
  const { releaseBaseUrl, releaseChannel } = config as Record<string, unknown>;
  return (isSet(baseUrl) ? undefined : wrong(`"releaseBaseUrl" in ${file}`, releaseBaseUrl, URL_RULE))
    ?? (isSet(channel) ? undefined : wrong(`"releaseChannel" in ${file}`, releaseChannel, CHANNEL_RULE));
}

const URL_RULE = "an http:// or https:// address";
const CHANNEL_RULE = 'a channel name such as "stable"';

/** A setting as a message shows it: without the login and the query of an address, and with keys masked. */
function shownSetting(value: unknown): string {
  if (typeof value !== "string") return "not text";
  return JSON.stringify(maskEchoedSpan(value.trim().replace(/^.*@/su, "…@").replace(/[?#].*$/su, "")));
}

function describe(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  return String(value);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan } from "../environment-variable-name.js";
