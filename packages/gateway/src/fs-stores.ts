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
 *   gateway-dedupe.json    — bounded inbound message claims of the local `omega gateway` (`createFsGatewayDedupeStore`)
 */
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { createPairingStore, type PairingPersistence, type PairingRecord, type PairingStore, type PairingStoreOptions } from "./pairing.js";
import { createGatewayIdentityStore, type GatewayIdentityStore, type IdentityLink, type IdentityPersistence } from "./identity-store.js";
import type { GatewayDedupeStore } from "./runner.js";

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

/** Read a JSON value from a file, or a fallback when it is missing/unreadable/malformed (fail-soft). */
function readJson<T>(file: string, fallback: T): T {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    // Only a plain object is a usable store file: `null`, numbers, strings and arrays read as the fallback.
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Atomically write a JSON value (temp + rename), 0600 in a 0700 dir. */
function writeJson(file: string, value: unknown): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: FILE_MODE });
  renameSync(tmp, file);
  try { chmodSync(file, FILE_MODE); } catch { /* best-effort */ }
}

/** A read-through array persistence over one JSON file (load reads fresh each call — supports cross-process). */
function jsonArrayPersistence<T>(file: string): { load(): readonly T[]; save(rows: readonly T[]): void } {
  return {
    load: () => {
      const parsed = readJson<{ rows?: readonly T[] }>(file, {});
      // Rows that are not objects (null, a string) are dropped so one bad row cannot throw in every lookup.
      return Array.isArray(parsed.rows) ? parsed.rows.filter((r): r is T => typeof r === "object" && r !== null) : [];
    },
    save: (rows) => writeJson(file, { rows })
  };
}

/** Fs-backed pairing persistence under the gateway home. */
export function createFsPairingPersistence(env: NodeJS.ProcessEnv = process.env): PairingPersistence {
  return jsonArrayPersistence<PairingRecord>(path.join(gatewayHomeDir(env), "gateway-pairing.json"));
}

/** Serialize a filesystem store mutation, not just its final atomic rename. */
function withFileLock<T>(file: string, label: string, action: () => T, waitMs = 5000): T {
  ensureDir(path.dirname(file));
  const lockFile = `${file}.lock`;
  const deadline = performance.now() + waitMs;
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
        throw new Error(`Timed out waiting for ${label} lock ${lockFile}; remove an abandoned lock only after stopping all gateway writers`);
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

function withIdentityLock<T>(file: string, action: () => T): T {
  return withFileLock(file, "identity store", action);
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

/** How many claims `gateway-dedupe.json` keeps by default. */
const DEFAULT_GATEWAY_DEDUPE_CAP = 4096;
/** How long `release` waits for the file lock. */
const RELEASE_LOCK_WAIT_MS = 1000;

/** Options for `createFsGatewayDedupeStore`. */
export interface GatewayDedupeStoreOptions {
  /** How many claims the file keeps, for all scopes together; the oldest go first. Default 4096. */
  readonly cap?: number;
  /** The clock for claim timestamps. Default `Date.now`. */
  readonly now?: () => number;
  /**
   * The bot whose claims these are, such as `telegram:<bot id>`. Message ids are only unique per bot, so two
   * bots sharing one Omega home need different scopes or one would drop the other's messages as duplicates.
   */
  readonly scope?: string;
}

interface GatewayDedupeRecord {
  readonly key: string;
  readonly claimedAt: number;
}

function isGatewayDedupeRecord(value: unknown): value is GatewayDedupeRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Partial<GatewayDedupeRecord>;
  return typeof record.key === "string" && record.key.length > 0
    && typeof record.claimedAt === "number" && Number.isFinite(record.claimedAt);
}

/**
 * The durable dedupe store of the local `omega gateway`, in `gateway-dedupe.json` under the gateway home. Each
 * claim holds a file lock across load, check and atomic rename, so of two overlapping processes only one runs a
 * message. A damaged file reads as empty and the next claim rewrites it; an abandoned lock makes `claim` throw
 * after five seconds and `release` after one, since a stop waits for it.
 */
export function createFsGatewayDedupeStore(
  env: NodeJS.ProcessEnv = process.env,
  options: GatewayDedupeStoreOptions = {}
): GatewayDedupeStore {
  const file = path.join(gatewayHomeDir(env), "gateway-dedupe.json");
  const cap = typeof options.cap === "number" && Number.isFinite(options.cap) && options.cap > 0
    ? Math.max(1, Math.floor(options.cap))
    : DEFAULT_GATEWAY_DEDUPE_CAP;
  const now = options.now ?? (() => Date.now());
  const scope = Object.hasOwn(options, "scope") ? options.scope : undefined;
  const prefix = scope ? `${encodeURIComponent(scope)}/` : "";
  const load = (): GatewayDedupeRecord[] => {
    const parsed = readJson<{ rows?: readonly unknown[] }>(file, {});
    const rows = Array.isArray(parsed.rows) ? parsed.rows.filter(isGatewayDedupeRecord) : [];
    return rows.length > cap ? rows.slice(-cap) : rows;
  };
  const save = (rows: readonly GatewayDedupeRecord[]): void => writeJson(file, { version: 1, rows });
  let releaseWaitMs = RELEASE_LOCK_WAIT_MS;

  return {
    claim(id): boolean {
      const key = prefix + id;
      return withFileLock(file, "gateway dedupe store", () => {
        const rows = load();
        if (rows.some((row) => row.key === key)) return false;
        const next = [...rows, { key, claimedAt: now() }];
        if (next.length > cap) next.splice(0, next.length - cap);
        save(next);
        return true;
      });
    },
    release(id): void {
      const key = prefix + id;
      const waitMs = releaseWaitMs;
      releaseWaitMs = 0; // one stop may release several messages: once the lock timed out, the next ones try it once
      withFileLock(file, "gateway dedupe store", () => save(load().filter((row) => row.key !== key)), waitMs);
      releaseWaitMs = RELEASE_LOCK_WAIT_MS;
    }
  };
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
  const parsed = readJson<Partial<GatewayConfig>>(configPath(env), {});
  // Only a plain object is a platform table; a string or array from a damaged or hand-edited file would
  // otherwise be spread into the saved config as indexed junk.
  const table = parsed.platforms;
  return { platforms: typeof table === "object" && table !== null && !Array.isArray(table) ? table : {} };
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
