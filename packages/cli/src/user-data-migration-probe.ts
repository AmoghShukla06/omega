/**
 * Zero-`@omega/core`, read-only pre-flight probe used by `cli-fast-dispatch.ts` before launching
 * interactive chat fast-boot. Returns `true` only when `ensureOmegaUserDataMigrated` would either
 * migrate a legacy file or emit a newer-data warning, or when an active non-default `OMEGA_PROFILE`
 * requires full profile-scoped launch validation.
 *
 * Fresh workspaces and already-migrated homes short-circuit in a few synchronous `stat`/`exists`
 * checks without importing `@omega/core` or writing to disk.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { applyConfigMigrations } from "./chat/config-migrations.js";
import { cliVersion, isNewerRelease } from "./cli-version.js";
import { connectBaseHomeDir, connectHomeDir } from "./connect/store.js"; import { memoryEncryptionHold, projectConfigHold } from "./project-data-gate.js";

const SCHEMA_VERSION = 2;
const STATE_VERSION_FILE = "state-version.json";
const SEALED_MEMORY_MARK = "omegaMemoryEncrypted";

function ownField(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function ownEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (!Object.hasOwn(env, key)) return undefined;
  const val = env[key];
  return typeof val === "string" ? val : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  if (!isRegularNonSymlinkFile(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function needsPlaintextMemoryMigrationFast(filePath: string, env: NodeJS.ProcessEnv): boolean {
  if (ownEnv(env, "OMEGA_MEMORY_FILE_ENCRYPTION")?.trim().toLowerCase() === "false") {
    return false;
  }
  const resolved = path.resolve(filePath);
  if (!isRegularNonSymlinkFile(resolved)) return false;
  if (existsSync(`${resolved}.key`)) return false;
  let raw: string;
  try {
    raw = readFileSync(resolved, "utf8").trim();
  } catch {
    return false;
  }
  if (!raw.startsWith("{")) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;
  if (Object.hasOwn(parsed, SEALED_MEMORY_MARK)) return false;
  if (Object.hasOwn(parsed, "records")) {
    return Array.isArray(ownField(parsed, "records"));
  }
  return Object.keys(parsed).length === 0;
}

function needsConfigMigrationFast(filePath: string): boolean {
  const rawObj = readJsonObject(filePath);
  if (rawObj === undefined) return false;
  const chatVal = ownField(rawObj, "chat");
  const nested = isPlainObject(chatVal);
  const topKeys = Object.keys(rawObj);
  if (!nested && (topKeys.length === 0 || topKeys.every((k) => k === "mcp"))) {
    return false;
  }
  const target = nested ? chatVal : rawObj;
  return applyConfigMigrations(target).changed;
}

function needsConnectMigrationFast(filePath: string): boolean {
  const resolved = path.resolve(filePath);
  if (!isRegularNonSymlinkFile(resolved)) return false;
  if (process.platform !== "win32") {
    try {
      const st = lstatSync(resolved);
      if ((st.mode & 0o077) !== 0) return false;
    } catch {
      return false;
    }
  }
  const obj = readJsonObject(resolved);
  if (obj === undefined) return false;
  const hasVersion = ownField(obj, "version") === 1;
  const hasTosBoolean = typeof ownField(obj, "tosAcknowledged") === "boolean";
  const hasCredentialsObj = isPlainObject(ownField(obj, "credentials"));
  return !(hasVersion && hasTosBoolean && hasCredentialsObj);
}

function hasPendingProfileMemoryMigration(baseHome: string, env: NodeJS.ProcessEnv): boolean {
  const profilesDir = path.join(baseHome, "profiles");
  if (!existsSync(profilesDir)) return false;
  try {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidate = path.join(profilesDir, entry.name, "brain", "memory.json");
      if (needsPlaintextMemoryMigrationFast(candidate, env)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** Resolve the effective chat workspace directory from `--workspace` / `--workspace=` or `cwd`. */
export function resolveChatWorkspaceFlag(
  args: readonly string[],
  cwd: string = process.cwd(),
): string {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === undefined) continue;
    if (tok === "--") break;
    if (tok === "--workspace") {
      const next = args[i + 1];
      if (next !== undefined && next.length > 0 && !next.startsWith("-")) {
        return path.resolve(cwd, next);
      }
      continue;
    }
    if (tok.startsWith("--workspace=")) {
      const val = tok.replace(/^--workspace=/u, "");
      if (val.length > 0) {
        return path.resolve(cwd, val);
      }
    }
  }
  return path.resolve(cwd);
}

/**
 * Return `true` when interactive chat fast-boot should step aside to `cli-main.ts` so automatic
 * user-data migration (or newer-data warning / profile-scoped config validation) runs before paint.
 */
export function shouldStepAsideForChatFastBoot(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): boolean {
  const omegaHome = connectHomeDir(env);
  const baseHome = connectBaseHomeDir(env);
  // Active non-default OMEGA_PROFILE: route to full path so profile-scoped config/backend validation runs.
  if (omegaHome !== baseHome) {
    return true;
  }

  const workspaceRoot = resolveChatWorkspaceFlag(args, cwd);
  const wsOmega = path.join(workspaceRoot, ".omega");
  if (existsSync(wsOmega)) {
    const [memory, chatMemory, config] = ["memory.json", "chat-memory.json", "chat.config.json"].map((name) => path.join(wsOmega, name)) as [string, string, string];
    if ([memory, chatMemory].some((file) => needsPlaintextMemoryMigrationFast(file, env) && memoryEncryptionHold(file, env) === undefined)) return true;
    if (needsConfigMigrationFast(config) && projectConfigHold(config, env) === undefined) return true; // a file the upgrade would leave as it is needs no full start
  }

  if (!existsSync(omegaHome)) {
    return false;
  }

  const receiptObj = readJsonObject(path.join(omegaHome, STATE_VERSION_FILE));
  const rawSchema = receiptObj !== undefined ? ownField(receiptObj, "schemaVersion") : undefined;
  const schemaVersion =
    typeof rawSchema === "number" && Number.isInteger(rawSchema) ? rawSchema : undefined;

  if (schemaVersion !== undefined) {
    if (schemaVersion > SCHEMA_VERSION) return true;
    const rawRelease = receiptObj !== undefined ? ownField(receiptObj, "release") : undefined;
    const releaseSource =
      receiptObj !== undefined ? ownField(receiptObj, "releaseSource") : undefined;
    if (
      releaseSource === "cli" &&
      typeof rawRelease === "string" &&
      rawRelease.length > 0 &&
      isNewerRelease(rawRelease, cliVersion())
    ) {
      return true;
    }
    if (schemaVersion >= SCHEMA_VERSION) {
      return false;
    }
  }

  if (needsPlaintextMemoryMigrationFast(path.join(omegaHome, "brain", "memory.json"), env)) {
    return true;
  }
  if (hasPendingProfileMemoryMigration(baseHome, env)) {
    return true;
  }
  if (needsConfigMigrationFast(path.join(omegaHome, "config.json"))) {
    return true;
  }
  if (needsConnectMigrationFast(path.join(omegaHome, "connect.json"))) {
    return true;
  }
  return false;
}
