/**
 * Automatic, backup-before-migrate, idempotent user-data upgrade for `~/.omega/`
 * and `<workspace>/.omega/` local state when upgrading from the v1.0.0/v1.0.1 layout to state schema 2.
 * The receipt, backup folder and notice are labelled with the running CLI's own version (`omega --version`),
 * and a CLI run on data stamped by a newer release or schema prints a one-line warning.
 *
 * Guarantees:
 * - Zero manual migration commands required on upgrade.
 * - Never writes anything on fresh/empty homes or `--help`/`--version` invocations.
 * - Always creates a 0700/0600 backup copy before mutating any existing file.
 * - Preserves anti-downgrade security: never seals a plaintext memory file if a
 *   `.key` file already exists beside it, never follows symlinks, never relaxes
 *   `0600` permission checks on `connect.json`, and never re-signs HMAC chains.
 * - Emits at most one summary line to stderr when files were migrated, and none for a config that only got its version stamp.
 * - Changes a project file only in a trusted folder, and never encrypts a memory file git tracks unasked (project-data-gate.ts).
 */
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { FileMemoryStore, isSealedMemoryFile, MemoryFileCipher } from "@omega/core";
import { connectBaseHomeDir, connectHomeDir } from "./connect/store.js";
import { applyConfigMigrations } from "./chat/config-migrations.js";
import { appendConfigHistory } from "./chat/config-forensics.js";
import { cliVersion, isNewerRelease } from "./cli-version.js"; import { memoryEncryptionHold, memoryEncryptionHoldNotice, projectConfigHold, type HeldMemoryUse, type ProjectDataHold } from "./project-data-gate.js";

/** Current `~/.omega/` state schema version. */
export const OMEGA_USER_DATA_SCHEMA_VERSION = 2;
const STATE_VERSION_FILE = "state-version.json";
const BACKUPS_DIR_NAME = "backups";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export interface MigratedUserDataItem {
  readonly kind: "memory-seal" | "config-version" | "connect-normalize";
  readonly path: string;
  readonly backupPath: string;
  readonly detail: string;
  /** The file only got its schema version: no value changed, so nothing is announced. */
  readonly stampOnly?: true;
}

export interface OmegaUserDataMigrationResult {
  readonly migrated: boolean;
  readonly schemaVersion: number;
  readonly backupDir?: string;
  readonly items: readonly MigratedUserDataItem[];
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
  readonly notice?: string;
  /** Set when `state-version.json` was written by a newer release or schema than this CLI (also sent to `notice`). */
  readonly newerDataWarning?: string;
}

export interface EnsureOmegaUserDataMigratedOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceRoot?: string;
  readonly extraMemoryStorePaths?: readonly string[];
  readonly now?: () => Date;
  readonly notice?: (line: string) => void;
  /** The running CLI's version, used to label the receipt, backup folder and notice (default: `cliVersion()`). */
  readonly release?: string;
}

interface StateVersionReceipt {
  readonly schemaVersion: number;
  readonly release: string;
  readonly migratedAt: string;
  readonly backupDir?: string;
  readonly migratedCount: number;
  /** "cli": `release` is the version of the CLI that wrote it. Older receipts carry a fixed label ("1.0.2") instead. */
  readonly releaseSource?: "cli";
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function safeChmod(target: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(target, mode);
  } catch {
    // Best effort on filesystems without POSIX permissions.
  }
}

function writePrivateAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: FILE_MODE });
  safeChmod(tmp, FILE_MODE);
  renameSync(tmp, filePath);
}

function formatBackupStamp(now: Date): string {
  return now.toISOString().replace(/[:.]/gu, "-");
}

function isLegacyPlaintextMemoryDocument(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return false;
  if (isSealedMemoryFile(trimmed)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  // Valid legacy FileMemoryStore snapshots carry a `records` array (or empty object `{}`).
  if (Object.hasOwn(obj, "records")) {
    return Array.isArray(obj.records);
  }
  return Object.keys(obj).length === 0;
}

function readStateVersionReceipt(omegaHome: string): StateVersionReceipt | undefined {
  const receiptPath = path.join(omegaHome, STATE_VERSION_FILE);
  if (!isRegularNonSymlinkFile(receiptPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      typeof parsed.schemaVersion === "number" &&
      Number.isInteger(parsed.schemaVersion)
    ) {
      return {
        schemaVersion: parsed.schemaVersion,
        release: typeof parsed.release === "string" ? parsed.release : "",
        migratedAt: typeof parsed.migratedAt === "string" ? parsed.migratedAt : "",
        ...(typeof parsed.backupDir === "string" ? { backupDir: parsed.backupDir } : {}),
        migratedCount: typeof parsed.migratedCount === "number" ? parsed.migratedCount : 0,
        ...(parsed.releaseSource === "cli" ? { releaseSource: "cli" as const } : {})
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function writeStateVersionReceipt(
  omegaHome: string,
  release: string,
  now: Date,
  migratedCount: number,
  backupDir?: string
): void {
  const receiptPath = path.join(omegaHome, STATE_VERSION_FILE);
  const receipt: StateVersionReceipt = {
    schemaVersion: OMEGA_USER_DATA_SCHEMA_VERSION,
    release,
    migratedAt: now.toISOString(),
    ...(backupDir !== undefined ? { backupDir } : {}),
    migratedCount,
    releaseSource: "cli"
  };
  writePrivateAtomic(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
}

class BackupSession {
  private dirPath: string | undefined;
  private counter = 0;

  constructor(
    private readonly backupRoot: string,
    private readonly now: Date,
    private readonly release: string
  ) {}

  get dir(): string | undefined {
    return this.dirPath;
  }

  backup(sourceFile: string, label: string): string {
    if (this.dirPath === undefined) {
      const candidate = path.join(
        this.backupRoot,
        BACKUPS_DIR_NAME,
        `upgrade-v${this.release}-${formatBackupStamp(this.now)}`
      );
      mkdirSync(candidate, { recursive: true, mode: DIR_MODE });
      safeChmod(path.dirname(candidate), DIR_MODE);
      safeChmod(candidate, DIR_MODE);
      this.dirPath = candidate;
    }
    this.counter += 1;
    const safeLabel = label.replace(/[^a-zA-Z0-9._-]+/gu, "_");
    const dest = path.join(this.dirPath, `${String(this.counter).padStart(2, "0")}-${safeLabel}`);
    copyFileSync(sourceFile, dest);
    safeChmod(dest, FILE_MODE);
    return dest;
  }
}

/**
 * Migrate a single legacy plaintext `FileMemoryStore` file to an AES-256-GCM sealed envelope,
 * creating a backup first and verifying readability through the default sealed `FileMemoryStore`.
 *
 * Security: skips silently if a `.key` file already exists beside the store (preserving
 * fail-closed anti-downgrade protection against a replaced plaintext file).
 */
export async function migratePlaintextMemoryStoreFile(
  filePath: string,
  backupSession: BackupSession,
  env: NodeJS.ProcessEnv = process.env
): Promise<
  | { readonly status: "migrated"; readonly item: MigratedUserDataItem }
  | { readonly status: "skipped"; readonly reason: string }
> {
  const resolved = path.resolve(filePath);
  if (!isRegularNonSymlinkFile(resolved)) {
    return { status: "skipped", reason: "missing-or-symlink" };
  }
  // Never auto-seal when the user explicitly disabled memory store encryption.
  if (env["OMEGA_MEMORY_FILE_ENCRYPTION"]?.trim().toLowerCase() === "false") {
    return { status: "skipped", reason: "encryption-disabled" };
  }
  let raw: string;
  try {
    raw = readFileSync(resolved, "utf8");
  } catch {
    return { status: "skipped", reason: "unreadable" };
  }
  if (raw.trim() === "") {
    return { status: "skipped", reason: "empty" };
  }
  if (isSealedMemoryFile(raw)) {
    return { status: "skipped", reason: "already-sealed" };
  }
  // Anti-downgrade guard: if a key file already exists beside this store, the store was
  // previously sealed and must stay fail-closed (never silently seal a swapped plaintext file).
  const keyFile = `${resolved}.key`;
  if (existsSync(keyFile)) {
    return { status: "skipped", reason: "keyfile-exists-refuse-downgrade" };
  }
  if (!isLegacyPlaintextMemoryDocument(raw)) {
    return { status: "skipped", reason: "not-legacy-memory-document" };
  }

  const hold = memoryEncryptionHold(resolved, env); if (hold !== undefined) return { status: "skipped", reason: hold };
  // Validate that FileMemoryStore can read the legacy plaintext store cleanly before modifying it.
  let priorCount = 0;
  try {
    const legacyReader = new FileMemoryStore(resolved, { migratePlaintext: true });
    const records = await legacyReader.list();
    priorCount = records.length;
  } catch {
    return { status: "skipped", reason: "invalid-legacy-memory-store" };
  }

  const backupPath = backupSession.backup(resolved, path.basename(resolved));
  const cipher = new MemoryFileCipher(resolved, undefined, true);
  try {
    const sealed = await cipher.seal(raw);
    writePrivateAtomic(resolved, sealed);

    // Post-migration verification: open with default sealed FileMemoryStore (no migratePlaintext).
    const verifiedStore = new FileMemoryStore(resolved);
    const verifiedRecords = await verifiedStore.list();
    if (verifiedRecords.length !== priorCount) {
      throw new Error(
        `Record count mismatch after sealing (${verifiedRecords.length} !== ${priorCount})`
      );
    }
    return {
      status: "migrated",
      item: {
        kind: "memory-seal",
        path: resolved,
        backupPath,
        detail: `sealed legacy plaintext memory store (${priorCount} record${priorCount === 1 ? "" : "s"}) to AES-256-GCM`
      }
    };
  } catch {
    // Roll back to exact original plaintext bytes and remove any newly generated keyfile.
    try {
      copyFileSync(backupPath, resolved);
      if (existsSync(keyFile)) {
        unlinkSync(keyFile);
      }
    } catch {
      // Best-effort rollback; backup remains intact at backupPath.
    }
    return { status: "skipped", reason: "seal-verification-failed-rolled-back" };
  }
}

function migrateConfigJsonFile(
  filePath: string,
  backupSession: BackupSession,
  options: { readonly workspaceRoot?: string; readonly now: Date; readonly env: NodeJS.ProcessEnv }
):
  | { readonly status: "migrated"; readonly item: MigratedUserDataItem }
  | { readonly status: "skipped"; readonly reason: string } {
  const resolved = path.resolve(filePath);
  if (!isRegularNonSymlinkFile(resolved)) {
    return { status: "skipped", reason: "missing-or-symlink" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolved, "utf8"));
  } catch {
    return { status: "skipped", reason: "corrupt-json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "skipped", reason: "not-json-object" };
  }
  const rawObj = parsed as Record<string, unknown>;
  const nested =
    rawObj.chat !== undefined &&
    rawObj.chat !== null &&
    typeof rawObj.chat === "object" &&
    !Array.isArray(rawObj.chat);
  const topKeys = Object.keys(rawObj);
  if (!nested && (topKeys.length === 0 || topKeys.every((k) => k === "mcp"))) {
    return { status: "skipped", reason: "no-chat-config" };
  }
  const target = nested ? (rawObj.chat as Record<string, unknown>) : rawObj;
  const outcome = applyConfigMigrations(target);
  if (!outcome.changed) {
    return { status: "skipped", reason: "already-current" };
  }
  const hold = projectConfigHold(resolved, options.env); if (hold !== undefined) return { status: "skipped", reason: hold };

  const backupPath = backupSession.backup(resolved, path.basename(resolved));
  const nextRaw = nested ? { ...rawObj, chat: outcome.target } : outcome.target;
  writePrivateAtomic(resolved, `${JSON.stringify(nextRaw, null, 2)}\n`);

  if (options.workspaceRoot !== undefined) {
    try {
      appendConfigHistory(
        options.workspaceRoot,
        {
          actor: "migration",
          summary:
            outcome.applied.map((m) => m.summary).join("; ") ||
            `schema v${outcome.fromVersion} -> v${outcome.toVersion}`,
          keys: [...new Set(outcome.applied.flatMap((m) => m.keys))],
          fromVersion: outcome.fromVersion,
          toVersion: outcome.toVersion
        },
        () => options.now
      );
    } catch {
      // Forensics log is best-effort.
    }
  }

  return {
    status: "migrated",
    item: {
      kind: "config-version",
      path: resolved,
      backupPath,
      detail: `upgraded config schema v${outcome.fromVersion} -> v${outcome.toVersion}`,
      ...(outcome.applied.every((step) => step.keys.length === 0) ? { stampOnly: true as const } : {})
    }
  };
}

function migrateConnectJsonFile(
  filePath: string,
  backupSession: BackupSession
):
  | { readonly status: "migrated"; readonly item: MigratedUserDataItem }
  | { readonly status: "skipped"; readonly reason: string } {
  const resolved = path.resolve(filePath);
  if (!isRegularNonSymlinkFile(resolved)) {
    return { status: "skipped", reason: "missing-or-symlink" };
  }
  // Respect fail-closed permission discipline: never rewrite a world/group-readable secret file.
  if (process.platform !== "win32") {
    const st = lstatSync(resolved);
    if ((st.mode & 0o077) !== 0) {
      return { status: "skipped", reason: "insecure-permissions" };
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolved, "utf8"));
  } catch {
    return { status: "skipped", reason: "corrupt-json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "skipped", reason: "not-json-object" };
  }
  const obj = parsed as Record<string, unknown>;
  const hasVersion = obj.version === 1;
  const hasTosBoolean = typeof obj.tosAcknowledged === "boolean";
  const hasCredentialsObj =
    obj.credentials !== undefined &&
    obj.credentials !== null &&
    typeof obj.credentials === "object" &&
    !Array.isArray(obj.credentials);

  if (hasVersion && hasTosBoolean && hasCredentialsObj) {
    return { status: "skipped", reason: "already-current" };
  }

  const backupPath = backupSession.backup(resolved, "connect.json");
  const normalized: Record<string, unknown> = {
    ...obj,
    version: 1,
    tosAcknowledged: obj.tosAcknowledged === true,
    credentials: hasCredentialsObj ? obj.credentials : {}
  };
  writePrivateAtomic(resolved, `${JSON.stringify(normalized, null, 2)}\n`);
  return {
    status: "migrated",
    item: {
      kind: "connect-normalize",
      path: resolved,
      backupPath,
      detail: "normalized legacy connect.json envelope to version 1"
    }
  };
}

function collectProfileMemoryFiles(baseHome: string): string[] {
  const profilesDir = path.join(baseHome, "profiles");
  if (!existsSync(profilesDir)) return [];
  const found: string[] = [];
  try {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidate = path.join(profilesDir, entry.name, "brain", "memory.json");
      if (isRegularNonSymlinkFile(candidate)) {
        found.push(candidate);
      }
    }
  } catch {
    return [];
  }
  return found;
}

/**
 * Synchronous, zero-allocation fast check: true ONLY when `filePath` exists as a regular
 * non-symlink file, has no companion `.key` file, and does not already hold a sealed envelope.
 * Allows callers (such as `memoryCommand`) to avoid even a single extra microtask tick on
 * missing or already-sealed stores.
 */
export function needsPlaintextMemoryMigration(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env["OMEGA_MEMORY_FILE_ENCRYPTION"]?.trim().toLowerCase() === "false") {
    return false;
  }
  const resolved = path.resolve(filePath);
  if (!isRegularNonSymlinkFile(resolved)) return false;
  if (existsSync(`${resolved}.key`)) return false;
  try {
    const raw = readFileSync(resolved, "utf8");
    return isLegacyPlaintextMemoryDocument(raw);
  } catch {
    return false;
  }
}

/**
 * Ensure a specific `FileMemoryStore` path is migrated from legacy plaintext to AES-256-GCM
 * before opening it. Safe, idempotent, backup-before-migrate, and anti-downgrade protected.
 */
export async function ensureMemoryStoreMigrated(
  filePath: string,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly now?: () => Date;
    readonly notice?: (line: string) => void;
    readonly release?: string;
    /** What the caller does with a file that is left as it is. Default: a chat's use, which reads none before the folder is trusted. */
    readonly heldUse?: (hold: ProjectDataHold) => HeldMemoryUse;
  } = {}
): Promise<OmegaUserDataMigrationResult> {
  const env = options.env ?? process.env;
  const now = (options.now ?? (() => new Date()))();
  const release = options.release ?? cliVersion();
  const omegaHome = connectHomeDir(env);
  const backupSession = new BackupSession(omegaHome, now, release);
  const res = await migratePlaintextMemoryStoreFile(filePath, backupSession, env);
  if (res.status === "migrated") {
    const noticeLine = `[omega] Upgraded local memory store to encrypted v${release} format (backup: ${backupSession.dir}).`;
    options.notice?.(noticeLine);
    return {
      migrated: true,
      schemaVersion: OMEGA_USER_DATA_SCHEMA_VERSION,
      ...(backupSession.dir !== undefined ? { backupDir: backupSession.dir } : {}),
      items: [res.item],
      skipped: [],
      notice: noticeLine
    };
  }
  if (res.reason === "folder-not-trusted" || res.reason === "tracked-by-git" || res.reason === "git-cannot-tell") {
    const use = options.heldUse ?? ((hold) => chatUseOf(filePath, hold));
    options.notice?.(memoryEncryptionHoldNotice(filePath, res.reason, use(res.reason), env));
  }
  return {
    migrated: false,
    schemaVersion: OMEGA_USER_DATA_SCHEMA_VERSION,
    items: [],
    skipped: [{ path: path.resolve(filePath), reason: res.reason }]
  };
}

/**
 * The one-line warning for a `state-version.json` written by a newer release (or a newer state schema) than
 * this CLI, or undefined when the data is not newer.
 */
export function newerUserDataWarning(
  receipt: { readonly schemaVersion: number; readonly release: string; readonly backupDir?: string; readonly releaseSource?: "cli" },
  release: string,
  omegaHome: string
): string | undefined {
  const newerSchema = receipt.schemaVersion > OMEGA_USER_DATA_SCHEMA_VERSION;
  // Only a receipt whose release names the CLI that wrote it is compared by release: receipts from before
  // all say "1.0.2" whatever build wrote them, so they are compared by state schema alone.
  const newerRelease = receipt.releaseSource === "cli" && isNewerRelease(receipt.release, release);
  if (!newerSchema && !newerRelease) {
    return undefined;
  }
  const writer = receipt.release.length > 0 ? `omega v${receipt.release}` : "a newer omega";
  const schema = newerSchema ? ` (state schema ${receipt.schemaVersion}; this CLI reads ${OMEGA_USER_DATA_SCHEMA_VERSION})` : "";
  const backup = receipt.backupDir !== undefined ? `; the pre-upgrade backup is ${receipt.backupDir}` : "";
  return `[omega] Warning: ${omegaHome} was upgraded by ${writer}${schema}, newer than this CLI (v${release}). Update omega if something looks wrong${backup}.`;
}

/** The memory files a chat of this process opened before their folder was trusted: it reads nothing from them until it opens them again. */
const openedBeforeTrust = new Set<string>();

function chatUseOf(filePath: string, hold: ProjectDataHold): HeldMemoryUse {
  if (hold === "folder-not-trusted") return "not-used";
  return openedBeforeTrust.has(path.resolve(filePath)) ? "read-only-from-next-start" : "read-only";
}

/** Notes how a chat opens its memory file, for the line that says what is done with it. */
export function noteChatMemoryOpened(filePath: string, hold: ProjectDataHold | undefined): void {
  if (hold === "folder-not-trusted") openedBeforeTrust.add(path.resolve(filePath));
  else openedBeforeTrust.delete(path.resolve(filePath));
}

/** The chat's memory file, upgraded when it may be; `say` gets the line that tells what was done, or why it was left as it is. Never throws. */
export async function upgradeChatMemoryFile(filePath: string, env: NodeJS.ProcessEnv, say: (line: string) => void): Promise<void> {
  if (!needsPlaintextMemoryMigration(filePath, env)) return;
  await ensureMemoryStoreMigrated(filePath, { env, notice: (line) => { say(line.replace(/^\[omega\] /u, "")); } }).catch(() => undefined);
}

/**
 * Automatically upgrade existing `~/.omega/` (and optional `<workspace>/.omega/`) user data
 * from the v1.0.0/v1.0.1 layout to state schema 2 on first CLI/TUI invocation.
 *
 * - Idempotent: stamped via `<omegaHome>/state-version.json`.
 * - Backup-before-migrate: original files are copied to `<omegaHome>/backups/...` (0700/0600).
 * - Non-destructive: never creates `~/.omega/` if it does not already exist and no legacy
 *   workspace files need migration.
 * - Single clean one-line notice via `options.notice` ONLY when at least one file was migrated.
 */
export async function ensureOmegaUserDataMigrated(
  options: EnsureOmegaUserDataMigratedOptions = {}
): Promise<OmegaUserDataMigrationResult> {
  const env = options.env ?? process.env;
  const now = (options.now ?? (() => new Date()))();
  const release = options.release ?? cliVersion();
  const omegaHome = connectHomeDir(env);
  const baseHome = connectBaseHomeDir(env);
  const homeExists = existsSync(omegaHome);
  const receipt = homeExists ? readStateVersionReceipt(omegaHome) : undefined;
  const homeAlreadyCurrent =
    receipt !== undefined && receipt.schemaVersion >= OMEGA_USER_DATA_SCHEMA_VERSION;
  const newerDataWarning = receipt !== undefined ? newerUserDataWarning(receipt, release, omegaHome) : undefined;
  if (newerDataWarning !== undefined) {
    options.notice?.(newerDataWarning);
  }
  const warned = newerDataWarning !== undefined ? { newerDataWarning } : {};

  const memoryCandidates = new Set<string>();
  if (!homeAlreadyCurrent && homeExists) {
    memoryCandidates.add(path.join(omegaHome, "brain", "memory.json"));
    if (baseHome === omegaHome) {
      for (const p of collectProfileMemoryFiles(baseHome)) {
        memoryCandidates.add(p);
      }
    }
  }
  if (options.workspaceRoot !== undefined) {
    const wsOmega = path.join(options.workspaceRoot, ".omega");
    if (existsSync(wsOmega)) {
      memoryCandidates.add(path.join(wsOmega, "memory.json"));
      memoryCandidates.add(path.join(wsOmega, "chat-memory.json"));
    }
  }
  for (const extra of options.extraMemoryStorePaths ?? []) {
    if (extra.trim().length > 0) {
      memoryCandidates.add(path.resolve(extra));
    }
  }

  const hasWorkspaceConfig =
    options.workspaceRoot !== undefined &&
    isRegularNonSymlinkFile(path.join(options.workspaceRoot, ".omega", "chat.config.json"));

  // Fast path: nothing to inspect or migrate.
  if (homeAlreadyCurrent && memoryCandidates.size === 0 && !hasWorkspaceConfig) {
    return {
      migrated: false,
      schemaVersion: receipt.schemaVersion,
      items: [],
      skipped: [],
      ...warned
    };
  }
  if (!homeExists && memoryCandidates.size === 0 && !hasWorkspaceConfig) {
    return {
      migrated: false,
      schemaVersion: OMEGA_USER_DATA_SCHEMA_VERSION,
      items: [],
      skipped: []
    };
  }

  const backupSession = new BackupSession(omegaHome, now, release);
  const items: MigratedUserDataItem[] = [];
  const skipped: { readonly path: string; readonly reason: string }[] = [];

  // 1. Migrate legacy plaintext FileMemoryStore files to AES-256-GCM sealed envelopes.
  for (const candidate of memoryCandidates) {
    const res = await migratePlaintextMemoryStoreFile(candidate, backupSession, env);
    if (res.status === "migrated") {
      items.push(res.item);
    } else if (res.reason !== "missing-or-symlink") {
      skipped.push({ path: candidate, reason: res.reason });
    }
  }

  // 2. Migrate user-scope ~/.omega/config.json and ~/.omega/connect.json if home is pre-v2.
  if (!homeAlreadyCurrent && homeExists) {
    const userConfig = path.join(omegaHome, "config.json");
    const cfgRes = migrateConfigJsonFile(userConfig, backupSession, { now, env });
    if (cfgRes.status === "migrated") {
      items.push(cfgRes.item);
    } else if (cfgRes.reason !== "missing-or-symlink") {
      skipped.push({ path: userConfig, reason: cfgRes.reason });
    }

    const connectPath = path.join(omegaHome, "connect.json");
    const connRes = migrateConnectJsonFile(connectPath, backupSession);
    if (connRes.status === "migrated") {
      items.push(connRes.item);
    } else if (connRes.reason !== "missing-or-symlink") {
      skipped.push({ path: connectPath, reason: connRes.reason });
    }
  }

  // 3. Migrate project-scope <workspace>/.omega/chat.config.json (with backup before migrate).
  if (hasWorkspaceConfig && options.workspaceRoot !== undefined) {
    const projectConfig = path.join(options.workspaceRoot, ".omega", "chat.config.json");
    const projRes = migrateConfigJsonFile(projectConfig, backupSession, {
      workspaceRoot: options.workspaceRoot,
      now,
      env
    });
    if (projRes.status === "migrated") {
      items.push(projRes.item);
    } else if (projRes.reason !== "missing-or-symlink") {
      skipped.push({ path: projectConfig, reason: projRes.reason });
    }
  }

  // Stamp state-version.json only when at least one file was actually migrated.
  if (items.length > 0) {
    try {
      writeStateVersionReceipt(omegaHome, release, now, items.length, backupSession.dir);
    } catch {
      // Never block CLI startup on a read-only home directory.
    }
  }

  if (items.length > 0) {
    const noticeLine = `[omega] Upgraded local user data to v${release} (${items.length} file${items.length === 1 ? "" : "s"} migrated; backup: ${backupSession.dir}).`;
    const announced = !items.every((item) => item.stampOnly === true); // a new install writes its config without a version, too: that is no upgrade
    if (announced) options.notice?.(noticeLine);
    return {
      migrated: true,
      schemaVersion: OMEGA_USER_DATA_SCHEMA_VERSION,
      ...(backupSession.dir !== undefined ? { backupDir: backupSession.dir } : {}),
      items,
      skipped,
      ...(announced ? { notice: noticeLine } : {}),
      ...warned
    };
  }

  return {
    migrated: false,
    schemaVersion: OMEGA_USER_DATA_SCHEMA_VERSION,
    items,
    skipped,
    ...warned
  };
}

/**
 * Scrub cleared credentials from any pre-upgrade `connect.json` backups under `<omegaHome>/backups/upgrade-*`.
 * When `vendor` is given, only that vendor's credential is removed (and the backup file is unlinked if no
 * credentials remain); when omitted, every credential backup copy is removed.
 */
export function scrubConnectBackups(omegaHome: string, vendor?: string): number {
  const backupsRoot = path.join(omegaHome, BACKUPS_DIR_NAME);
  if (!existsSync(backupsRoot)) return 0;
  let scrubbed = 0;
  try {
    for (const dirEntry of readdirSync(backupsRoot, { withFileTypes: true })) {
      if (!dirEntry.isDirectory() || dirEntry.isSymbolicLink() || !dirEntry.name.startsWith("upgrade-")) continue;
      const upgradeDir = path.join(backupsRoot, dirEntry.name);
      for (const fileEntry of readdirSync(upgradeDir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || fileEntry.isSymbolicLink() || !fileEntry.name.endsWith("-connect.json")) continue;
        const target = path.join(upgradeDir, fileEntry.name);
        if (vendor === undefined) {
          try {
            unlinkSync(target);
            scrubbed += 1;
          } catch {
            // Best-effort cleanup.
          }
          continue;
        }
        try {
          const parsed = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>;
          const creds =
            parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) &&
            parsed.credentials !== null && typeof parsed.credentials === "object" && !Array.isArray(parsed.credentials)
              ? { ...(parsed.credentials as Record<string, unknown>) }
              : undefined;
          if (creds === undefined) continue;
          if (vendor === "anthropic-claude-token") {
            const anth = creds["anthropic"];
            if (
              anth === null ||
              typeof anth !== "object" ||
              Array.isArray(anth) ||
              (anth as Record<string, unknown>)["authMode"] !== "oauth"
            ) {
              continue;
            }
            delete creds["anthropic"];
          } else {
            if (!Object.hasOwn(creds, vendor)) continue;
            delete creds[vendor];
          }
          if (Object.keys(creds).length === 0) {
            unlinkSync(target);
          } else {
            writePrivateAtomic(target, `${JSON.stringify({ ...parsed, credentials: creds }, null, 2)}\n`);
          }
          scrubbed += 1;
        } catch {
          try {
            unlinkSync(target);
            scrubbed += 1;
          } catch {
            // Best-effort cleanup.
          }
        }
      }
    }
  } catch {
    return scrubbed;
  }
  return scrubbed;
}
