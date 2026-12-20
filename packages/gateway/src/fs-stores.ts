/**
 * Filesystem-backed persistence + config for the gateway, shared by the SERVER daemon (issues codes, resolves
 * links) and the CLI (`omega gateway connect/approve`, run out-of-band). Both use the same files under the Omega
 * home, so a code the CLI approves takes effect in the running daemon on the next message (read-through `load()`).
 *
 * Files (under `$OMEGA_HOME` or `~/.omega`, all 0600):
 *   gateway.json           — per-platform config: bot tokens + webhook secrets (owner-provisioned)
 *   gateway-pairing.json   — pending pairing records (salted-hash codes; daemon writes, CLI claims)
 *   gateway-identity.json  — platform-user → account links (CLI writes, daemon reads-through)
 *   gateway-salt           — per-install pairing salt, created once and shared by daemon and CLI (`gatewayPairingSalt`)
 */
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { createPairingStore, type PairingPersistence, type PairingRecord, type PairingStore, type PairingStoreOptions } from "./pairing.js";
import { createGatewayIdentityStore, type GatewayIdentityStore, type IdentityLink, type IdentityPersistence } from "./identity-store.js";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** The Omega home (mirrors the connect store's base): `$OMEGA_HOME` if set, else `~/.omega`. */
export function gatewayHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OMEGA_HOME?.trim();
  return override ? path.resolve(override) : path.join(homedir(), ".omega");
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  try { chmodSync(dir, DIR_MODE); } catch { /* best-effort tighten */ }
}

function lastKnownGoodPath(file: string): string {
  return `${file}.last-known-good`;
}

function quarantineCorruptFile(file: string): string | undefined {
  const quarantine = `${file}.corrupt-${Date.now()}-${randomBytes(2).toString("hex")}`;
  try { renameSync(file, quarantine); return quarantine; } catch { return undefined; }
}

function warnCorruption(file: string, quarantine: string | undefined): void {
  const moved = quarantine === undefined ? "the file could not be moved aside" : `quarantined it as ${quarantine}`;
  process.stderr.write(`Warning: gateway store ${file} is corrupt; ${moved}. Restore ${file} from ${lastKnownGoodPath(file)} after reviewing it.\n`);
}

function readJson<T>(file: string, fallback: T, valid?: (value: unknown) => boolean): T {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    return fallback;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnCorruption(file, quarantineCorruptFile(file));
    return fallback;
  }
  // Only plain objects are usable store roots; malformed shapes are preserved just like bad JSON.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || (valid !== undefined && !valid(parsed))) {
    warnCorruption(file, quarantineCorruptFile(file));
    return fallback;
  }
  return parsed as T;
}

function saveLastKnownGood(file: string, contents: string): void {
  const backup = lastKnownGoodPath(file);
  const tmp = `${backup}.tmp-${process.pid.toString(36)}`;
  try {
    writeFileSync(tmp, contents, { mode: FILE_MODE });
    renameSync(tmp, backup);
    try { chmodSync(backup, FILE_MODE); } catch { /* best-effort tighten */ }
  } catch {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
  }
}

/** Atomically write a JSON value (temp + rename), 0600 in a 0700 dir, and retain its recovery copy. */
function writeJson(file: string, value: unknown): void {
  ensureDir(path.dirname(file));
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, contents, { mode: FILE_MODE });
  renameSync(tmp, file);
  try { chmodSync(file, FILE_MODE); } catch { /* best-effort tighten */ }
  saveLastKnownGood(file, contents);
}

/** A read-through array persistence over one JSON file (load reads fresh each call — supports cross-process). */
function jsonArrayPersistence<T>(file: string): { load(): readonly T[]; save(rows: readonly T[]): void } {
  return {
    load: () => {
      const parsed = readJson<{ rows: readonly T[] }>(file, { rows: [] }, (value) => Array.isArray((value as { rows?: unknown }).rows));
      // Rows that are not objects (null, a string) are dropped so one bad row cannot throw in every lookup.
      return parsed.rows.filter((r): r is T => typeof r === "object" && r !== null);
    },
    save: (rows) => writeJson(file, { rows })
  };
}

/** Fs-backed pairing persistence under the gateway home. */
export function createFsPairingPersistence(env: NodeJS.ProcessEnv = process.env): PairingPersistence {
  return jsonArrayPersistence<PairingRecord>(path.join(gatewayHomeDir(env), "gateway-pairing.json"));
}

/** Serialize the entire identity mutation, not just its final atomic rename. */
function withIdentityLock<T>(file: string, action: () => T): T {
  ensureDir(path.dirname(file));
  const lockFile = `${file}.lock`;
  const deadline = performance.now() + 5000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let fd: number;
  for (;;) {
    try {
      fd = openSync(lockFile, "wx", FILE_MODE);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") { throw error; }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        // Never steal by age: a paused live owner could still commit a stale snapshot.
        // A crash leaves a lock behind; bound the wait and require quiescent recovery.
        throw new Error(`Timed out waiting for identity store lock ${lockFile}; remove an abandoned lock only after stopping all gateway writers`);
      }
      Atomics.wait(sleeper, 0, 0, Math.min(10, remaining));
    }
  }
  try {
    return action();
  } finally {
    try { closeSync(fd); } finally { unlinkSync(lockFile); }
  }
}

/**
 * Fs-backed identity persistence under the gateway home. Store mutations hold an exclusive file lock
 * across load and save. An abandoned lock times out after five seconds; remove it only with all
 * gateway writers stopped. Reads remain lock-free and see either complete atomic file version.
 */
export function createFsIdentityPersistence(env: NodeJS.ProcessEnv = process.env): IdentityPersistence {
  const file = path.join(gatewayHomeDir(env), "gateway-identity.json");
  return { ...jsonArrayPersistence<IdentityLink>(file), withLock: (action) => withIdentityLock(file, action) };
}

/**
 * A STABLE per-install pairing salt, read from (or created once in) `<home>/gateway-salt`. Critical for
 * cross-process pairing: the daemon that ISSUES a code and the CLI that CLAIMS it must hash with the same
 * salt, so the salt cannot be per-process-random — it is persisted here and shared by both.
 */
export function gatewayPairingSalt(env: NodeJS.ProcessEnv = process.env): string {
  const file = path.join(gatewayHomeDir(env), "gateway-salt");
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (existing.length > 0) { return existing; }
  } catch { /* create below */ }
  const salt = randomBytes(16).toString("hex");
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, salt, { mode: FILE_MODE });
  renameSync(tmp, file);
  try { chmodSync(file, FILE_MODE); } catch { /* best-effort */ }
  return salt;
}

/**
 * The pending (unexpired) pairing records in `gateway-pairing.json`, read WITHOUT the salt, so a read-only
 * caller (`omega gateway status`) never creates `gateway-salt` or any other file. Raw codes are never stored,
 * so nothing here can be claimed.
 */
export function listPendingGatewayPairings(env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): readonly PairingRecord[] {
  return createFsPairingPersistence(env).load().filter((r) => typeof r.expiresAt === "number" && r.expiresAt > now);
}

/**
 * The fs-backed pairing store both the daemon and the CLI construct — same persistence + same PERSISTED
 * salt, so a code issued by one is claimable by the other. Extra `opts` (e.g. a deterministic `generate`
 * in tests) override the defaults.
 */
export function createFsPairingStore(env: NodeJS.ProcessEnv = process.env, opts: PairingStoreOptions = {}): PairingStore {
  return createPairingStore({ persistence: createFsPairingPersistence(env), salt: gatewayPairingSalt(env), ...opts });
}

/** The fs-backed identity store both the daemon and the CLI construct. */
export function createFsIdentityStore(env: NodeJS.ProcessEnv = process.env): GatewayIdentityStore {
  return createGatewayIdentityStore({ persistence: createFsIdentityPersistence(env) });
}

// --- Per-platform config (bot tokens + webhook secrets), owner-provisioned via `omega gateway connect`. ---

/** One platform's owner-provisioned credentials. */
export interface GatewayPlatformConfig {
  /** Outbound API token (Telegram bot token · Slack bot token · WhatsApp access token). */
  readonly botToken?: string;
  /** Inbound webhook signing secret / secret-token / signing secret / app secret. Absent ⇒ long-poll (dev). */
  readonly webhookSecret?: string;
  /** GET-handshake verify token (WhatsApp/Meta's `hub.verify_token`). */
  readonly verifyToken?: string;
  /** Outbound routing id (WhatsApp business phone-number id). */
  readonly phoneNumberId?: string;
}

/** The gateway config stored in `gateway.json`. */
export interface GatewayConfig {
  /** Each platform's credentials, by platform id. */
  readonly platforms: Readonly<Record<string, GatewayPlatformConfig>>;
}

function configPath(env: NodeJS.ProcessEnv): string {
  return path.join(gatewayHomeDir(env), "gateway.json");
}

/**
 * Load the owner-provisioned gateway config (empty when unset).
 *
 * @param env - The environment, for `OMEGA_HOME`. Defaults to `process.env`.
 * @returns The config, or an empty one when the file is missing or unreadable.
 *
 * @remarks Security: `gateway.json` holds bot tokens and webhook secrets in plain text. The file is
 * written with mode 0600 in a 0700 directory; protect the Omega home accordingly.
 */
export function loadGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const parsed = readJson<GatewayConfig>(configPath(env), { platforms: {} }, (value) => {
    const platforms = (value as { platforms?: unknown }).platforms;
    return typeof platforms === "object" && platforms !== null && !Array.isArray(platforms);
  });
  return { platforms: parsed.platforms };
}

/** Upsert one platform's config (merging with any existing fields) and persist. Returns the new config. */
export function saveGatewayPlatform(
  platform: string,
  patch: GatewayPlatformConfig,
  env: NodeJS.ProcessEnv = process.env
): GatewayConfig {
  const current = loadGatewayConfig(env);
  const existing: unknown = current.platforms[platform];
  const base = typeof existing === "object" && existing !== null && !Array.isArray(existing) ? (existing as GatewayPlatformConfig) : {};
  const merged: GatewayPlatformConfig = { ...base, ...patch };
  const next: GatewayConfig = { platforms: { ...current.platforms, [platform]: merged } };
  writeJson(configPath(env), next);
  return next;
}

/** Remove one platform's config and persist. Returns whether it existed. */
export function removeGatewayPlatform(platform: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const current = loadGatewayConfig(env);
  if (current.platforms[platform] === undefined) {
    return false;
  }
  const platforms = { ...current.platforms };
  delete platforms[platform];
  writeJson(configPath(env), { platforms });
  return true;
}
