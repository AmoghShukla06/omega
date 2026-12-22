/**
 * Phase MCP slice 3b — secret-at-rest for MCP server credentials, keyed by ENV VAR NAME.
 *
 * The connect store (`connect.json`) is vendor-enum-keyed, so MCP env-var secrets can't live there; this is a
 * parallel store at `<OMEGA_HOME>/mcp-secrets.json`, following the SAME model the project already uses for
 * connect.json: the secret is written as a raw string protected by FILE PERMISSIONS (the file is forced to mode
 * 0600 on every write so other users can't read it). Values are never logged — callers handle them as opaque and
 * inject them only into the matching MCP server's spawn env (see `resolvePlaceholderEnv`).
 *
 * Security invariants:
 *  - the file is created + kept at mode 0600 (owner read/write only);
 *  - a missing file or private corrupt JSON reads as empty; unsafe files are refused;
 *  - this module never writes a secret value to stdout/logs — only get/set/list-NAMES.
 */
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";

import {
  assertPrivateFileWriteSupported, PrivateFileUnsafePathError, PrivateFileUnsupportedPlatformError,
  readPrivateFile, writePrivateFileAtomic
} from "./private-file-write.js";

const SECRETS_FILE = "mcp-secrets.json";

export function mcpSecretsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), SECRETS_FILE);
}

/** Check (and, for a 0755 home an older writer made, repair to 0700) the Omega home a private secrets file lives in. */
export function prepareSecretsHome(file: string): void {
  // Keep the existing platform-specific read/write refusals before any filesystem changes.
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    const directory = path.dirname(path.resolve(file));
    const before = lstatSync(directory, { throwIfNoEntry: false });
    // The private writer creates a missing home with mode 0700.
    if (before === undefined) return;
    if (typeof process.getuid !== "function") throw new PrivateFileUnsafePathError();
    const uid = process.getuid();
    if (!Number.isSafeInteger(uid) || uid < 0 || !before.isDirectory() || before.uid !== uid) {
      throw new PrivateFileUnsafePathError();
    }
    if ((before.mode & 0o7777) === 0o700) return;
    if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_DIRECTORY !== "number") {
      throw new PrivateFileUnsafePathError();
    }
    // Older config writers created this shared home with the default umask (often 0755).
    // Bind the repair to the checked inode, never to a pathname that can be substituted.
    fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const checkDirectory = (requirePrivate: boolean): void => {
      const opened = fstatSync(fd!);
      const current = lstatSync(directory);
      if (!opened.isDirectory() || !current.isDirectory() || opened.uid !== uid || current.uid !== uid ||
          opened.dev !== before.dev || opened.ino !== before.ino ||
          current.dev !== opened.dev || current.ino !== opened.ino ||
          (requirePrivate && ((opened.mode & 0o7777) !== 0o700 || (current.mode & 0o7777) !== 0o700))) {
        throw new PrivateFileUnsafePathError();
      }
    };
    checkDirectory(false);
    fchmodSync(fd, 0o700);
    checkDirectory(true);
  } catch {
    throw new PrivateFileUnsafePathError();
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { throw new PrivateFileUnsafePathError(); }
    }
  }
}

function readAll(file: string): Record<string, string> {
  prepareSecretsHome(file);
  const raw = readPrivateFile(file);
  if (raw === undefined) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
    return {};
  } catch {
    return {};
  }
}

function credentialWrite<T>(operation: () => T): T {
  try {
    assertPrivateFileWriteSupported();
    return operation();
  } catch (error) {
    if (error instanceof PrivateFileUnsupportedPlatformError) {
      error.message = "saving this credential isn't supported on Windows in this release";
    }
    throw error;
  }
}

function writeAll(file: string, secrets: Record<string, string>): void {
  // Intentional credential store: no content-screening policy applies here.
  writePrivateFileAtomic(file, `${JSON.stringify(secrets, null, 2)}\n`);
}

/** Store (or replace) the secret for `envVarName`. The value is never logged. */
export function setMcpSecret(envVarName: string, value: string, env: NodeJS.ProcessEnv = process.env): void {
  return credentialWrite(() => {
    const file = mcpSecretsPath(env);
    const all = readAll(file);
    all[envVarName] = value;
    writeAll(file, all);
  });
}

/** The stored secret for `envVarName`, or undefined. */
export function getMcpSecret(envVarName: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = readAll(mcpSecretsPath(env))[envVarName];
  return value !== undefined && value.length > 0 ? value : undefined;
}

/** The NAMES of stored secrets (never the values) — safe to display. */
export function mcpSecretNames(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return Object.keys(readAll(mcpSecretsPath(env))).sort();
}

/** Remove a stored secret. Returns true if one was removed. */
export function deleteMcpSecret(envVarName: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return credentialWrite(() => {
    const file = mcpSecretsPath(env);
    const all = readAll(file);
    if (!(envVarName in all)) return false;
    delete all[envVarName];
    writeAll(file, all);
    return true;
  });
}
