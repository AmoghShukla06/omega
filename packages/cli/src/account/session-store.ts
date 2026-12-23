import { chmod, mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { connectHomeDir } from "../connect/store.js";
import { renameWithRetry } from "@omega/core";
import { RedactedSecret } from "../connect/redacted-secret.js";

/**
 * Where a TUI login's ACCOUNT session lives — deliberately its own file, beside the model-vendor
 * credentials and not inside them.
 *
 * Omega has two logins with genuinely different jobs. `omega login` authenticates a MODEL VENDOR (your
 * Anthropic key, your Claude subscription). `omega account login` authenticates the PERSON against an
 * Omega deployment, and that session is what attaches you to your org, your memory and your bill. They
 * have different lifetimes, different blast radii and different revocation paths: signing out of an org
 * must not drop your Anthropic key, and rotating your Anthropic key must not sign you out of your org.
 *
 * They therefore get separate files. `~/.omega/account.json` sits in the same 0700 home as
 * `connect.json` and carries the same fail-closed permission discipline — 0600, refuse to load a
 * group/other-readable file, atomic temp+rename writes — but a write to one can never disturb the
 * other, and `rm ~/.omega/account.json` is a complete, obvious local sign-out.
 *
 * THE TOKEN NEVER PRINTS. It is wrapped in {@link RedactedSecret} the moment it leaves disk, so it
 * cannot escape through a log line, a template literal, `JSON.stringify`, `util.inspect`, or a crash
 * dump. `reveal()` is called at exactly one place in this package: building the Authorization header.
 *
 * NOTHING AUTHORITATIVE IS CACHED HERE. The org id, plan and model roster are re-fetched from the
 * server on every attach. What is stored is the credential plus non-authoritative display hints, so a
 * stale local file can make the TUI look out of date but can never make it act out of scope. If those
 * two ever disagree, the server wins — the client does not hold the authorization decision.
 */

const STORE_FILE = "account.json";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** The on-disk shape version. Bumped when a field's meaning changes so an old file fails loudly. */
export const ACCOUNT_SESSION_VERSION = 1 as const;

/** A persisted account session: the credential, the deployment it is valid against, and display hints. */
export interface AccountSession {
  readonly version: typeof ACCOUNT_SESSION_VERSION; readonly source?: "environment";
  /** The deployment this session authenticates against. A session is worthless at any other origin. */
  readonly serverUrl: string;
  /** The session bearer. Always redacted in memory; revealed only when building a request header. */
  readonly token: RedactedSecret;
  /** The signed-in account id, as the SERVER resolved it. A display hint, never an authorization input. */
  readonly accountId: string;
  readonly email: string;
  /** When this session was established (ISO), for `omega account status`. */
  readonly loggedInAt: string;
  /**
   * The org id the server last reported. A DISPLAY HINT ONLY: it is never sent back to the server and
   * never used to scope a request. Scope is derived server-side from the token on every call.
   */
  readonly orgIdHint?: string;
  readonly orgNameHint?: string;
}

/** Absolute path to the account session file under the (profile-scoped) Connect home. */
export function accountStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), STORE_FILE);
}

/**
 * Reads/writes the per-machine account session with the same fail-closed discipline as the Connect
 * credential store: 0700 directory, 0600 file, refuse to load a world/group-readable file, atomic write.
 */
export class OmegaAccountStore {
  readonly dir: string;
  readonly file: string; get environmentActive(): boolean { const env = accountStoreEnvironments.get(this); return env !== undefined && ownField(env, "OMEGA_ACCOUNT_TOKEN") !== undefined; }

  constructor(options: { env?: NodeJS.ProcessEnv; dir?: string } = {}) {
    accountStoreEnvironments.set(this, options.env ?? process.env); this.dir = options.dir ?? connectHomeDir(options.env);
    this.file = path.join(this.dir, STORE_FILE);
  }

  /** Load the stored session, or `undefined` when signed out. Throws on loose file permissions. */
  async load(): Promise<AccountSession | undefined> {
    const supplied = accountSessionFromEnvironment(accountStoreEnvironments.get(this) ?? process.env); if (supplied !== undefined) return supplied; let raw: string;
    try {
      await this.assertSecurePerms();
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    return parseSession(raw);
  }

  /** Persist a session atomically (temp 0600 → rename) inside a 0700 dir, replacing any previous one. */
  async save(session: AccountSession): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await chmod(this.dir, DIR_MODE).catch(() => undefined);
    // A name no other save shares, even in this process: overlapping saves must not open, replace or remove each other's temp file.
    const tmp = `${this.file}.tmp-${process.pid.toString(36)}-${randomUUID()}`;
    try {
      const handle = await open(tmp, "wx", FILE_MODE);
      try {
        await handle.writeFile(serializeSession(session), "utf8");
      } finally {
        await handle.close();
      }
      await renameWithRetry(tmp, this.file);
    } catch (error) {
      await unlink(tmp).catch(() => undefined); // never leave a token on disk under a temp name
      throw error;
    }
    await chmod(this.file, FILE_MODE).catch(() => undefined);
  }

  /**
   * Remove the stored session (local sign-out). Returns true when a session was actually removed, so
   * `omega account logout` can tell the user the truth about what it did.
   *
   * This ends the session ON THIS MACHINE. It does not revoke it server-side — say so, never imply it.
   */
  async clear(): Promise<boolean> {
    try {
      await unlink(this.file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  /** Fail-closed: refuse to read a credential file any other user on the box can read. */
  private async assertSecurePerms(): Promise<void> {
    let info;
    try {
      info = await stat(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    // Windows has no POSIX group/other bits: Node reports 0666 (or 0444 when read-only) for every file there, so
    // this check could never pass and chmod cannot fix it. The profile folder's ACL guards the file instead, as in
    // connect/store.ts.
    if (process.platform === "win32") {
      return;
    }
    const mode = info.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new Error(
        `Refusing to load ${this.file}: it is group/other-accessible (mode ${mode.toString(8)}). ` +
          `A session token must be private. Fix with: chmod 600 ${this.file}`
      );
    }
  }
}

/** Serialize for disk, revealing the token at the single persistence egress. */
function serializeSession(session: AccountSession): string {
  return `${JSON.stringify(
    {
      version: ACCOUNT_SESSION_VERSION,
      serverUrl: session.serverUrl,
      token: session.token.reveal(),
      accountId: session.accountId,
      email: session.email,
      loggedInAt: session.loggedInAt,
      ...(session.orgIdHint !== undefined ? { orgIdHint: session.orgIdHint } : {}),
      ...(session.orgNameHint !== undefined ? { orgNameHint: session.orgNameHint } : {})
    },
    null,
    2
  )}\n`;
}

/**
 * Parse on-disk JSON, wrapping the token in a {@link RedactedSecret} immediately. A file missing any
 * required field is treated as SIGNED OUT rather than half-loaded: a partial credential that looks
 * present is worse than an absent one, because the user would believe they were attached.
 */
function parseSession(raw: string): AccountSession | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const token = typeof parsed.token === "string" && parsed.token.length > 0 ? parsed.token : undefined;
  const serverUrl = stringField(parsed.serverUrl);
  const accountId = stringField(parsed.accountId);
  const email = stringField(parsed.email);
  const loggedInAt = stringField(parsed.loggedInAt);
  if (
    parsed.version !== ACCOUNT_SESSION_VERSION ||
    token === undefined ||
    serverUrl === undefined ||
    accountId === undefined ||
    email === undefined ||
    loggedInAt === undefined
  ) {
    return undefined;
  }
  const orgIdHint = stringField(parsed.orgIdHint);
  const orgNameHint = stringField(parsed.orgNameHint);
  return {
    version: ACCOUNT_SESSION_VERSION,
    serverUrl,
    token: new RedactedSecret(token, "omega-account-session"),
    accountId,
    email,
    loggedInAt,
    ...(orgIdHint !== undefined ? { orgIdHint } : {}),
    ...(orgNameHint !== undefined ? { orgNameHint } : {})
  };
}

function stringField(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const accountStoreEnvironments = new WeakMap<OmegaAccountStore, NodeJS.ProcessEnv>();

/** Environment sessions have no cached identity. Every consumer still attaches to the server. */
function accountSessionFromEnvironment(env: NodeJS.ProcessEnv): AccountSession | undefined {
  const token = environmentCredential(env, "OMEGA_ACCOUNT_TOKEN");
  if (token === undefined) return undefined;
  const server = ownField(env, "OMEGA_SERVER_URL");
  if (server === undefined) throw new Error("OMEGA_ACCOUNT_TOKEN requires OMEGA_SERVER_URL to bind its destination.");
  return { version: ACCOUNT_SESSION_VERSION, source: "environment", serverUrl: credentialOriginUrl(server).origin,
    token: new RedactedSecret(token, "omega-account-session"), accountId: "", email: "", loggedInAt: "" };
}
// Imported last (imports are hoisted)
import { credentialOriginUrl, environmentCredential } from "../store-environment.js";

// Imported last (imports are hoisted).
import { ownField } from "../own-fields.js";
