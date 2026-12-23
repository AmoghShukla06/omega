/**
 * The LOCAL credential store — the TUI's half of "TUI keeps credentials on this machine, browser and
 * Electron use the copy the server holds".
 *
 * `~/.omega/providers.json` v2. Everything already proven in `connect/store.ts` is inherited:
 * `$OMEGA_HOME`/`$OMEGA_PROFILE` scoping, dir 0700, file 0600, atomic temp+rename, an advisory
 * lockfile, and the fail-closed refusal to load a group/other-readable file with a chmod remediation.
 *
 * What is NEW is the shape. v1 was `credentials: Partial<Record<ConnectVendor, ConnectCredential>>`,
 * so a second OpenAI account overwrote the first. v2 is `accounts: ProviderAccount[]` keyed by a
 * stable id with a `defaults` pointer per provider, and the secrets live in a SEPARATE keyspace that
 * no read API touches.
 *
 * COMPATIBILITY, deliberately conservative: v1 `connect.json` is READ (its credentials appear as
 * `provenance: "connect-v1"` accounts, one per vendor) and never written. Nothing this module does
 * can corrupt an existing Connect credential or race the single-flight OAuth refresh that owns it.
 */
import { chmod, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { AuthMethodId } from "@omega/core";
import { OmegaConnectStore, connectHomeDir, type ConnectVendor } from "../connect/store.js";
import {
  accountHint,
  mintAccountId,
  type AccountProvenance,
  type CredentialScope,
  type ProviderAccount,
  type ProviderAccountStatus,
  type ProviderSecretMaterial
} from "./account.js";
import { materialFromDisk, materialToDisk, type OnDiskSecret } from "./secret-serde.js";
import { liftLegacyConnectAccounts, type LiftedLegacyAccounts } from "./legacy-accounts.js";

const STORE_FILE = "providers.json";
const LOCK_FILE = "providers.lock";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 15_000;

export const PROVIDER_STORE_VERSION = 2;

/** The PUBLIC view of the store. Note what it does not have: any way to reach a secret. */
export interface ProviderStoreView {
  readonly version: number;
  readonly accounts: readonly ProviderAccount[];
  /** providerId → accountId. The account used when a selection names no account. */
  readonly defaults: Readonly<Record<string, string>>;
}

export interface AddAccountInput {
  readonly providerId: string;
  readonly endpointId?: string;
  readonly label: string;
  readonly authMethod: AuthMethodId;
  readonly material: ProviderSecretMaterial;
  readonly scope?: CredentialScope;
  readonly status?: ProviderAccountStatus;
  readonly binding?: { readonly kind: "chatgpt-account"; readonly id: string };
  readonly meta?: Readonly<Record<string, string>>;
  /** Deterministic id seed; omitted ⇒ random. */
  readonly idSeed?: string;
  /** Make this the provider's default even if one already exists. */
  readonly makeDefault?: boolean;
}

/** Absolute path to `providers.json` under the (profile-scoped) Connect home, or `OMEGA_PROVIDERS_FILE` when set. */
export function providerStorePath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env["OMEGA_PROVIDERS_FILE"]?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return path.resolve(explicit);
  }
  return path.join(connectHomeDir(env), STORE_FILE);
}

interface OnDiskConfig {
  readonly version: number;
  readonly accounts: readonly ProviderAccount[];
  readonly defaults: Record<string, string>;
  readonly secrets: Record<string, OnDiskSecret>;
  /** Preserved unknown top-level fields (including custom OpenAI-compatible `providers` endpoint definitions). */
  readonly extraFields: Record<string, unknown>;
}

const KNOWN_NATIVE_KEYS = new Set(["version", "accounts", "defaults", "secrets"]);

export class OmegaProviderStore {
  readonly dir: string;
  readonly file: string;
  private readonly lockFile: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly connectStore: OmegaConnectStore;

  constructor(options: { env?: NodeJS.ProcessEnv; dir?: string; connectStore?: OmegaConnectStore } = {}) {
    this.env = options.env ?? process.env;
    if (options.dir !== undefined) {
      this.dir = options.dir;
      this.file = path.join(this.dir, STORE_FILE);
    } else {
      this.file = providerStorePath(this.env);
      this.dir = path.dirname(this.file);
    }
    this.lockFile = `${this.file}.lock`;
    this.connectStore =
      options.connectStore ??
      new OmegaConnectStore({ ...(options.dir !== undefined ? { dir: options.dir } : { env: this.env }) });
  }

  /**
   * The PUBLIC read. Returns accounts and defaults; there is no code path from this result to a
   * secret, because `ProviderAccount` has no field that could hold one.
   */
  async list(): Promise<ProviderStoreView> {
    const native = await this.readNative();
    const legacy = await this.readLegacyAccounts();
    const accounts = [...native.accounts, ...legacy.accounts];
    const defaults: Record<string, string> = { ...legacy.defaults, ...native.defaults };
    for (const account of accounts) {
      defaults[account.providerId] ??= account.id;
    }
    return { version: PROVIDER_STORE_VERSION, accounts, defaults: Object.freeze(defaults) };
  }

  /** Accounts for one provider, default first. */
  async accountsFor(providerId: string): Promise<readonly ProviderAccount[]> {
    const view = await this.list();
    const defaultId = view.defaults[providerId];
    const matching = view.accounts.filter((account) => account.providerId === providerId);
    return [...matching].sort((a, b) =>
      a.id === defaultId ? -1 : b.id === defaultId ? 1 : a.createdAt.localeCompare(b.createdAt)
    );
  }

  /** Accounts that are usable now, preserving default-first order. */
  async availableAccountsFor(providerId: string, now = Date.now()): Promise<readonly ProviderAccount[]> {
    return (await this.accountsFor(providerId)).filter((account) =>
      (account.status === "active" || account.status === "unverified") &&
      (account.quotaExhaustedUntil === undefined || account.quotaExhaustedUntil <= now)
    );
  }

  /** One account by id, or undefined. Public projection only. */
  async account(accountId: string): Promise<ProviderAccount | undefined> {
    return (await this.list()).accounts.find((candidate) => candidate.id === accountId);
  }

  /**
   * Persist a quota cooldown without touching the secret keyspace. Legacy connect-v1 accounts are
   * read-only and return false; a failed write never becomes a model-call failure.
   */
  async markQuotaExhausted(accountId: string, until: number): Promise<boolean> {
    if (!Number.isFinite(until) || until < 0) return false;
    try {
      return await this.withLock(async () => {
        const current = await this.readNative();
        const account = current.accounts.find((candidate) => candidate.id === accountId);
        if (account !== undefined) {
          const nextUntil = Math.max(account.quotaExhaustedUntil ?? 0, until);
          if (nextUntil === account.quotaExhaustedUntil) return true;
          await this.writeNative({
            ...current,
            accounts: current.accounts.map((candidate) =>
              candidate.id === accountId ? { ...candidate, quotaExhaustedUntil: nextUntil } : candidate
            )
          });
          return true;
        }
        const legacy = (await this.readLegacyAccounts()).accounts.find((candidate) => candidate.id === accountId);
        return legacy === undefined ? false : await this.connectStore.markQuotaExhausted(legacy.providerId as ConnectVendor, until);
      });
    } catch {
      return false;
    }
  }

  /**
   * THE SINGLE EGRESS. Every path that turns a stored credential into a live request goes through
   * here, and nothing else in this module returns secret material. Grep for `resolveSecret` to
   * enumerate every consumer.
   */
  async resolveSecret(accountId: string): Promise<ProviderSecretMaterial | undefined> {
    const native = await this.readNative();
    const stored = native.secrets[accountId];
    if (stored !== undefined) return materialFromDisk(accountId, stored);
    const legacy = await this.readLegacyAccounts();
    return legacy.secrets[accountId];
  }

  /** Add an account + its secret. Returns the PUBLIC record — the caller never gets the secret back. */
  async addAccount(input: AddAccountInput): Promise<ProviderAccount> {
    return await this.withLock(async () => {
      const current = await this.readNative();
      const id = unusedProviderAccountId(input, current, await this.readLegacyAccounts());
      const hint = accountHint(input.material);
      const account: ProviderAccount = {
        id,
        providerId: input.providerId,
        ...(input.endpointId !== undefined ? { endpointId: input.endpointId } : {}),
        label: input.label,
        authMethod: input.authMethod,
        scope: input.scope ?? "local",
        createdAt: new Date().toISOString(),
        status: input.status ?? "active",
        ...(hint !== undefined ? { hint } : {}),
        ...(input.binding !== undefined ? { binding: input.binding } : {}),
        provenance: "providers-v2" as AccountProvenance,
        ...(input.meta !== undefined ? { meta: input.meta } : {})
      };
      const defaults = { ...current.defaults };
      if (input.makeDefault === true || defaults[input.providerId] === undefined) {
        defaults[input.providerId] = id;
      }
      await this.writeNative({
        version: PROVIDER_STORE_VERSION,
        accounts: [...current.accounts, account],
        defaults,
        secrets: { ...current.secrets, [id]: materialToDisk(input.material) },
        extraFields: current.extraFields
      });
      return account;
    });
  }

  /** Update public account metadata without ever loading its secret into the returned value. */
  async updateAccount(
    accountId: string,
    input: { readonly label?: string; readonly endpointId?: string | null },
  ): Promise<ProviderAccount | undefined> {
    return await this.withLock(async () => {
      const current = await this.readNative();
      const account = current.accounts.find((candidate) => candidate.id === accountId);
      if (account === undefined) return undefined;
      const label = input.label?.trim();
      if (input.label !== undefined && (label === undefined || label.length === 0)) return undefined;
      let next: ProviderAccount = {
        ...account,
        ...(label !== undefined ? { label } : {}),
        ...(input.endpointId !== undefined && input.endpointId !== null ? { endpointId: input.endpointId } : {}),
      };
      if (input.endpointId === null) {
        const withoutEndpoint: Record<string, unknown> = { ...next };
        delete withoutEndpoint.endpointId;
        next = withoutEndpoint as unknown as ProviderAccount;
      }
      await this.writeNative({
        ...current,
        accounts: current.accounts.map((candidate) => candidate.id === accountId ? next : candidate),
      });
      return next;
    });
  }

  /**
   * Replace a stored credential atomically. The caller must validate the replacement first. A different API key
   * ends the old key's quota cooldown; refreshed sign-in tokens belong to the same plan, so theirs stays.
   */
  async replaceSecret(accountId: string, material: ProviderSecretMaterial): Promise<ProviderAccount | undefined> {
    return await this.withLock(async () => {
      const current = await this.readNative();
      const account = current.accounts.find((candidate) => candidate.id === accountId);
      if (account === undefined) return undefined;
      const hint = accountHint(material);
      const next: Record<string, unknown> = { ...account, authMethod: material.kind === "api-key" ? "api-key" : account.authMethod };
      if (hint === undefined) delete next.hint;
      else next.hint = hint;
      if (material.kind === "api-key" && current.secrets[accountId]?.secret !== material.secret.reveal()) delete next.quotaExhaustedUntil;
      await this.writeNative({
        ...current,
        accounts: current.accounts.map((candidate) => candidate.id === accountId ? next as unknown as ProviderAccount : candidate),
        secrets: { ...current.secrets, [accountId]: materialToDisk(material) },
      });
      return next as unknown as ProviderAccount;
    });
  }

  /** Remove an account and its secret. Legacy `connect-v1` rows are refused — `omega logout` owns those. */
  async removeAccount(accountId: string): Promise<boolean> {
    return await this.withLock(async () => {
      const current = await this.readNative();
      if (!current.accounts.some((account) => account.id === accountId)) return false;
      const secrets = { ...current.secrets };
      delete secrets[accountId];
      const defaults = { ...current.defaults };
      for (const [providerId, id] of Object.entries(defaults)) {
        if (id === accountId) delete defaults[providerId];
      }
      await this.writeNative(
        {
          version: PROVIDER_STORE_VERSION,
          accounts: current.accounts.filter((account) => account.id !== accountId),
          defaults,
          secrets,
          extraFields: current.extraFields
        },
        { skipBackup: true }
      );
      await this.scrubBackupEntries({ accountIds: [accountId] });
      return true;
    });
  }

  /**
   * Remove signed-out accounts and secrets from `<providers.json>.bak` if a backup exists.
   * Preserves custom endpoint definitions and other accounts; unlinks the backup when empty or unparseable.
   * Lets filesystem errors propagate so sign-out fails closed if cleanup fails.
   */
  async scrubBackupForProvider(providerId: string | "all"): Promise<void> {
    await this.withLock(async () => {
      await this.scrubBackupEntries(providerId === "all" ? { all: true } : { providerId });
    });
  }

  /** Point a provider's default at an existing account. */
  async setDefault(providerId: string, accountId: string): Promise<boolean> {
    const known = await this.account(accountId);
    if (known === undefined || known.providerId !== providerId) return false;
    return await this.withLock(async () => {
      const current = await this.readNative();
      await this.writeNative({ ...current, defaults: { ...current.defaults, [providerId]: accountId } });
      return true;
    });
  }

  /** Record that an account was just used. Best-effort; never fails a request. */
  async touch(accountId: string, at = new Date().toISOString()): Promise<void> {
    try {
      await this.withLock(async () => {
        const current = await this.readNative();
        if (!current.accounts.some((account) => account.id === accountId)) return;
        await this.writeNative({
          ...current,
          accounts: current.accounts.map((account) =>
            account.id === accountId ? { ...account, lastUsedAt: at } : account
          )
        });
      });
    } catch {
      // Usage bookkeeping must never break a model call.
    }
  }

  // ── internals ────────────────────────────────────────────────────────────────────────────────

  private async readNative(): Promise<OnDiskConfig> {
    let raw: string;
    try {
      await this.assertSecurePerms();
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: PROVIDER_STORE_VERSION, accounts: [], defaults: {}, secrets: {}, extraFields: {} };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(
          `Could not read ${this.file}: not valid JSON. This file holds saved provider credentials; repair the JSON syntax instead of deleting it.`
        );
      }
      throw error;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        `Could not read ${this.file}: not valid JSON. This file holds saved provider credentials; repair the JSON syntax instead of deleting it.`
      );
    }
    const extraFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!KNOWN_NATIVE_KEYS.has(key)) {
        extraFields[key] = value;
      }
    }
    const typed = parsed as Partial<OnDiskConfig>;
    return {
      version: typeof typed.version === "number" ? typed.version : PROVIDER_STORE_VERSION,
      accounts: Array.isArray(typed.accounts) ? withCurrentHints(typed.accounts, typed.secrets ?? {}) : [], // RL 1765(c): hints re-derived
      defaults: typed.defaults ?? {},
      secrets: typed.secrets ?? {},
      extraFields
    };
  }

  private async writeNative(
    config: OnDiskConfig,
    options: { readonly skipBackup?: boolean } = {}
  ): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await chmod(this.dir, DIR_MODE).catch(() => undefined);
    // Never write stored secrets to providers.json.bak: removed or replaced keys must not linger on
    // disk. Only non-secret extra fields (such as custom endpoint metadata) are kept in the backup;
    // when none exist, remove any stale .bak file.
    if (options.skipBackup !== true) {
      try {
        const existing = await readFile(this.file, "utf8");
        let backupExtra: Record<string, unknown> | undefined;
        if (existing.trim().length > 0) {
          const prior = JSON.parse(existing) as unknown;
          if (prior !== null && typeof prior === "object" && !Array.isArray(prior)) {
            const extras: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(prior as Record<string, unknown>)) {
              if (!KNOWN_NATIVE_KEYS.has(key)) extras[key] = value;
            }
            if (Object.keys(extras).length > 0) backupExtra = extras;
          }
        }
        if (backupExtra !== undefined) {
          const bakTmp = `${this.file}.bak.tmp-${process.pid.toString(36)}`;
          const bakHandle = await open(bakTmp, "wx", FILE_MODE);
          try {
            await bakHandle.writeFile(`${JSON.stringify(backupExtra, null, 2)}\n`, "utf8");
          } finally {
            await bakHandle.close();
          }
          await rename(bakTmp, `${this.file}.bak`);
          await chmod(`${this.file}.bak`, FILE_MODE).catch(() => undefined);
        } else {
          await unlink(`${this.file}.bak`).catch(() => undefined);
        }
      } catch {
        await unlink(`${this.file}.bak`).catch(() => undefined);
      }
    }
    const serialized: Record<string, unknown> = {
      ...config.extraFields,
      version: config.version,
      accounts: config.accounts,
      defaults: config.defaults,
      secrets: config.secrets
    };
    const tmp = `${this.file}.tmp-${process.pid.toString(36)}`;
    const handle = await open(tmp, "wx", FILE_MODE);
    try {
      await handle.writeFile(`${JSON.stringify(serialized, null, 2)}\n`, "utf8");
    } finally {
      await handle.close();
    }
    await rename(tmp, this.file);
    await chmod(this.file, FILE_MODE).catch(() => undefined);
  }

  private async scrubBackupEntries(
    filter: { readonly all?: boolean; readonly accountIds?: readonly string[]; readonly providerId?: string }
  ): Promise<void> {
    const bakPath = `${this.file}.bak`;
    let raw: string;
    try {
      raw = await readFile(bakPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await unlink(bakPath);
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      await unlink(bakPath);
      return;
    }
    const record = parsed as Record<string, unknown>;
    const extraFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (!KNOWN_NATIVE_KEYS.has(key)) {
        extraFields[key] = value;
      }
    }
    const accounts = Array.isArray(record["accounts"]) ? (record["accounts"] as ProviderAccount[]) : [];
    const secretsObj =
      record["secrets"] !== null && typeof record["secrets"] === "object" && !Array.isArray(record["secrets"])
        ? { ...(record["secrets"] as Record<string, unknown>) }
        : {};
    const defaultsObj =
      record["defaults"] !== null && typeof record["defaults"] === "object" && !Array.isArray(record["defaults"])
        ? { ...(record["defaults"] as Record<string, string>) }
        : {};

    const removeSet = new Set<string>(filter.accountIds ?? []);
    const keptAccounts: ProviderAccount[] = [];
    for (const acct of accounts) {
      const matches =
        filter.all === true ||
        removeSet.has(acct.id) ||
        (filter.providerId !== undefined && acct.providerId === filter.providerId);
      if (matches) {
        removeSet.add(acct.id);
      } else {
        keptAccounts.push(acct);
      }
    }
    if (filter.all === true) {
      for (const key of Object.keys(secretsObj)) delete secretsObj[key];
      for (const key of Object.keys(defaultsObj)) delete defaultsObj[key];
    } else {
      for (const id of removeSet) {
        delete secretsObj[id];
      }
      for (const [pid, id] of Object.entries(defaultsObj)) {
        if (removeSet.has(id) || (filter.providerId !== undefined && pid === filter.providerId)) {
          delete defaultsObj[pid];
        }
      }
    }

    const hasRemainingSecrets = Object.keys(secretsObj).length > 0;
    const hasExtraFields = Object.keys(extraFields).length > 0;
    if (keptAccounts.length === 0 && !hasRemainingSecrets && !hasExtraFields) {
      await unlink(bakPath);
      return;
    }
    const serialized: Record<string, unknown> = {
      ...extraFields,
      version: typeof record["version"] === "number" ? record["version"] : PROVIDER_STORE_VERSION,
      accounts: keptAccounts,
      defaults: defaultsObj,
      secrets: secretsObj
    };
    const bakTmp = `${bakPath}.tmp-${process.pid.toString(36)}-${crypto.randomUUID()}`;
    const bakHandle = await open(bakTmp, "wx", FILE_MODE);
    try {
      await bakHandle.writeFile(`${JSON.stringify(serialized, null, 2)}\n`, "utf8");
    } finally {
      await bakHandle.close();
    }
    await rename(bakTmp, bakPath);
    await chmod(bakPath, FILE_MODE).catch(() => undefined);
  }

  /**
   * The v1 `connect.json` credentials, lifted to read-only accounts. Never written back — see
   * `legacy-accounts.ts` for why. A missing or unreadable legacy file is not an error.
   */
  private async readLegacyAccounts(): Promise<LiftedLegacyAccounts> {
    try {
      return liftLegacyConnectAccounts(await this.connectStore.load());
    } catch {
      return { accounts: [], defaults: {}, secrets: {} };
    }
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await chmod(this.dir, DIR_MODE).catch(() => undefined);
    return (await import("../connect/core-file-lock.js")).withFileLock(this.lockFile, operation, {
      timeoutMs: LOCK_TIMEOUT_MS,
      staleMs: STALE_LOCK_MS
    });
  }

  /** Fail-closed: refuse a secret file that is group/other-accessible. */
  private async assertSecurePerms(): Promise<void> {
    let info;
    try {
      info = await stat(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    // Windows has no POSIX group/other bits: Node reports 0666 (or 0444 when read-only) for every file there, so
    // this check could never pass and chmod cannot fix it. The profile folder's ACL guards the file instead, as in
    // connect/store.ts.
    if (process.platform === "win32") return;
    const mode = info.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new Error(
        `Refusing to load ${this.file}: it is group/other-accessible (mode ${mode.toString(8)}). ` +
          `Secrets must be private. Fix with: chmod 600 ${this.file}`
      );
    }
  }
}

/**
 * Accounts as read, each hint re-derived from its stored secret by the current rule:
 * a hint saved under an older rule (a key of 8-19 characters) is not shown, and
 * no hint is kept where the secret cannot be read. The secret itself never leaves this function.
 */
function withCurrentHints(accounts: readonly ProviderAccount[], secrets: Readonly<Record<string, OnDiskSecret>>): ProviderAccount[] {
  return accounts.map((account) => {
    if (account.hint === undefined) return account;
    let hint: string | undefined;
    try {
      const stored = secrets[account.id];
      const material = stored === undefined ? undefined : materialFromDisk(account.id, stored);
      hint = material === undefined ? undefined : accountHint(material);
    } catch {
      hint = undefined;
    }
    if (hint === account.hint) return account;
    const copy: Record<string, unknown> = { ...account };
    delete copy.hint;
    if (hint !== undefined) copy.hint = hint;
    return copy as unknown as ProviderAccount;
  });
}


// Allocation is distinct from an explicitly authorized replacement. Check every occupied key under providers.lock.
function unusedProviderAccountId(input: AddAccountInput, current: OnDiskConfig, legacy: LiftedLegacyAccounts): string {
  const occupied = new Set([
    ...current.accounts.map((account) => account.id), ...Object.keys(current.secrets), ...Object.values(current.defaults),
    ...legacy.accounts.map((account) => account.id), ...Object.keys(legacy.secrets), ...Object.values(legacy.defaults)
  ]);
  for (let attempt = 0; attempt < 128; attempt += 1) {
    const id = mintAccountId(input.providerId, attempt === 0 ? input.idSeed : undefined);
    if (!occupied.has(id)) return id;
  }
  throw new Error("Could not allocate an unused provider account id.");
}
