/**
 * Same-provider credential failover for quota exhaustion.
 *
 * An account that reports it is out of credit goes to the end of the chain until its reset, in this process and, through
 * the persistent callback that records the deadline in providers.json, in the next one. It is still tried when no other
 * account can answer, so an account topped up early is found without waiting for the reset.
 */
import {
  carryModelProviderDefaults,
  keepInternalCallsOnGenerate,
  ModelFallbackError,
  modelProviderDeclaration,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  withModelFallbacks,
  type ModelProvider,
} from "@omega/core";
import type { ProviderAccount } from "./account.js";
import { ownField } from "../own-fields.js";

/** A missing provider reset hint gets a bounded cooldown rather than a permanent lockout. */
export const DEFAULT_QUOTA_COOLDOWN_MS = 60 * 60 * 1000;
/** The longest cooldown recorded, whatever reset the provider names: a plan can be renewed or topped up before it. */
export const MAX_QUOTA_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** The cooldown for a per-minute limit reported without a wait of its own. */
export const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;

// Explicit account-credit signals only. A bare "quota" or "usage limit" is also how per-minute rate limits read
// (Gemini's "Quota exceeded for metric ... per minute"), and those must not cool an account down for an hour.
const QUOTA_TEXT =
  /insufficient[_ ]quota|exceeded your current quota|out of credits?|insufficient (?:credits?|balance|funds)|credit balance is too low|plan[_ -]?limit/iu;
// Gemini words its per-minute limit as a spent quota too; the metric it names, or the wait it asks for, tells them apart.
const PER_MINUTE_TEXT = /per[ _-]?(?:second|minute)/iu;
const PER_DAY_TEXT = /per[ _-]?(?:day|week|month)/iu;
const RETRY_IN_TEXT = /retry in (\d{1,6}(?:\.\d{1,9})?) ?s/iu;

export interface QuotaAccountProvider {
  readonly account: ProviderAccount;
  readonly provider: ModelProvider;
}

/** `error` with the causes and aggregated errors under it, nearest first and bounded. */
function errorEntries(error: unknown): readonly object[] {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  for (let index = 0; index < pending.length && index < 8; index += 1) {
    const entry = pending[index];
    if (entry === null || (typeof entry !== "object" && typeof entry !== "function")) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    const { cause, errors } = entry as { cause?: unknown; errors?: unknown };
    if (cause !== undefined) pending.push(cause);
    if (Array.isArray(errors)) pending.push(...errors.slice(0, 8));
  }
  return [...seen];
}

function messageOf(entry: object): string {
  const message = (entry as { message?: unknown }).message;
  return typeof message === "string" ? message : "";
}

/** True for an account-level quota/credit exhaustion, not a temporary burst rate limit. */
export function isCredentialQuotaExhaustion(error: unknown): boolean {
  return errorEntries(error).some(
    (entry) =>
      QUOTA_TEXT.test(messageOf(entry)) ||
      ownField(entry as { status?: unknown }, "status") === 402,
  );
}

/** The persisted cooldown's end: the provider's own wait, else a minute for a per-minute limit and an hour otherwise. */
export function quotaExhaustedUntil(error: unknown, now = Date.now()): number {
  const delay = retryAfterMs(error) ?? DEFAULT_QUOTA_COOLDOWN_MS;
  return now + Math.min(MAX_QUOTA_COOLDOWN_MS, Math.max(0, delay));
}

function retryAfterMs(error: unknown): number | undefined {
  const entries = errorEntries(error);
  for (const entry of entries) {
    const stated = (entry as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof stated === "number" && Number.isFinite(stated) && stated >= 0) return stated;
  }
  const messages = entries.map(messageOf);
  // A daily limit can also say "retry in 12s"; its account is spent for longer than that.
  if (messages.some((message) => PER_DAY_TEXT.test(message))) return undefined;
  for (const message of messages) {
    const seconds = RETRY_IN_TEXT.exec(message)?.[1];
    if (seconds !== undefined) return Math.ceil(Number(seconds) * 1000);
  }
  return messages.some((message) => PER_MINUTE_TEXT.test(message))
    ? RATE_LIMIT_COOLDOWN_MS
    : undefined;
}

/**
 * The accounts to try for one request: every account out of its cooldown, in the store's default-first order, then the
 * ones still cooling down, soonest reset first, so an account topped up early answers before the request is refused.
 */
export function quotaAccountsToTry(
  accounts: readonly ProviderAccount[],
  now = Date.now(),
): readonly ProviderAccount[] {
  const usable = accounts.filter(
    (account) => account.status === "active" || account.status === "unverified",
  );
  return readyFirst(usable, (account) => account.quotaExhaustedUntil ?? 0, now);
}

/** Accounts that can be tried now, preserving the provider store's default-first order. */
export function availableQuotaAccounts(
  accounts: readonly ProviderAccount[],
  now = Date.now(),
): readonly ProviderAccount[] {
  return accounts.filter(
    (account) =>
      (account.status === "active" || account.status === "unverified") &&
      (account.quotaExhaustedUntil === undefined || account.quotaExhaustedUntil <= now),
  );
}

function readyFirst<T>(items: readonly T[], until: (item: T) => number, now: number): readonly T[] {
  return [
    ...items.filter((item) => until(item) <= now),
    ...items.filter((item) => until(item) > now).sort((a, b) => until(a) - until(b)),
  ];
}

export interface QuotaAccountFallbackOptions {
  readonly candidates: readonly QuotaAccountProvider[];
  readonly markExhausted: (accountId: string, until: number) => void | Promise<void>;
  /** Optional live check before sending on an account; returns false when the account was removed or rotated. */
  readonly verifyCredential?: (accountId: string) => boolean | Promise<boolean>;
}

/** One account of the chain. `cooldown` is shared by every rebuild of the chain around its physical providers. */
interface ChainAccount {
  readonly accountId: string;
  readonly cooldown: { until: number };
  readonly provider: ModelProvider;
}

/**
 * Build one provider that tries each account in order. Its id is the primary's model id, and so is the id of every
 * account's provider that {@link OMEGA_MODEL_PROVIDER_PHYSICAL_MAP} hands out, so a meter prices each account's call by
 * that model. Account ids stay inside one request's chain and never reach provider error text.
 * A single account is returned as it is: with nothing to rotate to, its own error reaches the user
 * and no cooldown is recorded.
 */
export function withQuotaAccountFallback(options: QuotaAccountFallbackOptions): ModelProvider {
  if (options.candidates.length === 0)
    throw new Error("Cannot build a quota fallback with no accounts.");
  if (options.candidates.length === 1) return options.candidates[0]!.provider;
  return accountChain(
    options.candidates.map(({ account, provider }) => ({
      accountId: account.id,
      cooldown: { until: account.quotaExhaustedUntil ?? 0 },
      provider,
    })),
    options.markExhausted,
    options.verifyCredential,
  );
}

function accountChain(
  accounts: readonly ChainAccount[],
  markExhausted: QuotaAccountFallbackOptions["markExhausted"],
  verifyCredential?: QuotaAccountFallbackOptions["verifyCredential"],
): ModelProvider {
  const primary = accounts[0]!.provider;
  const chain = (): ModelProvider => requestChain(accounts, markExhausted, verifyCredential);
  const composite: ModelProvider = {
    id: primary.id,
    get supports() {
      return primary.supports;
    },
    get toolResultMedia() {
      return primary.toolResultMedia;
    },
    // Every account serves the same model over the same route, so the primary's claims hold for all of them.
    ...modelProviderDeclaration(primary),
    ...(primary.honorsMaxOutputTokens !== undefined
      ? { honorsMaxOutputTokens: primary.honorsMaxOutputTokens }
      : {}),
    ...(primary.hardBudget !== undefined ? { hardBudget: primary.hardBudget } : {}),
    ...(primary.billing !== undefined ? { billing: primary.billing } : {}),
    ...(primary.smokeContract !== undefined ? { smokeContract: primary.smokeContract } : {}),
    ...(primary.countTokens !== undefined
      ? { countTokens: primary.countTokens.bind(primary) }
      : {}),
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) =>
      accountChain(
        accounts.map((account) => ({ ...account, provider: map(account.provider) })),
        markExhausted,
        verifyCredential,
      ),
    async generate(request) {
      try {
        return await chain().generate(request);
      } catch (error) {
        throw lastAccountError(error);
      }
    },
    ...(primary.stream !== undefined
      ? {
          async *stream(request: Parameters<NonNullable<ModelProvider["stream"]>>[0]) {
            try {
              yield* chain().stream!(request);
            } catch (error) {
              throw lastAccountError(error);
            }
          },
        }
      : {}),
  };
  carryModelProviderDefaults(primary, composite);
  return keepInternalCallsOnGenerate(primary, composite);
}

/** The chain for one request, in the order the cooldowns give now. Only its ids carry the account, for `onFailure`. */
function requestChain(
  accounts: readonly ChainAccount[],
  markExhausted: QuotaAccountFallbackOptions["markExhausted"],
  verifyCredential?: QuotaAccountFallbackOptions["verifyCredential"],
): ModelProvider {
  const members = readyFirst(accounts, (account) => account.cooldown.until, Date.now()).map(
    (account) => ({ account, provider: chainMember(account, verifyCredential) }),
  );
  return withModelFallbacks(
    members[0]!.provider,
    members.slice(1).map((member) => member.provider),
    {
      shouldFallback: isCredentialQuotaExhaustion,
      onFailure: ({ providerId, error }) => {
        const account = members.find((member) => member.provider.id === providerId)?.account;
        // An account already cooling down, tried because no other could answer, keeps its reset and persisted record.
        if (account === undefined || account.cooldown.until > Date.now()) return;
        account.cooldown.until = quotaExhaustedUntil(error);
        void Promise.resolve(markExhausted(account.accountId, account.cooldown.until)).catch(
          () => undefined,
        );
      },
    },
  );
}

function chainMember(
  { accountId, cooldown, provider }: ChainAccount,
  verifyCredential?: QuotaAccountFallbackOptions["verifyCredential"],
): ModelProvider {
  const ensureCredentialCurrent = async (): Promise<void> => {
    if (verifyCredential !== undefined && !(await verifyCredential(accountId))) {
      throw new Error(
        "Credentials for this account were removed or changed during the turn. Run /login or retry.",
      );
    }
  };
  return {
    id: `${provider.id}\u001f${accountId}`,
    supports: provider.supports,
    ...(provider.toolResultMedia !== undefined
      ? { toolResultMedia: provider.toolResultMedia }
      : {}),
    ...modelProviderDeclaration(provider),
    async generate(request) {
      await ensureCredentialCurrent();
      const response = await provider.generate(request);
      cooldown.until = 0;
      return response;
    },
    ...(provider.stream !== undefined
      ? {
          async *stream(request: Parameters<NonNullable<ModelProvider["stream"]>>[0]) {
            await ensureCredentialCurrent();
            yield* provider.stream!(request);
            cooldown.until = 0;
          },
        }
      : {}),
  };
}

/** When every account fails: the last one's own error ("out of credit", its status), not the chain's aggregate. */
function lastAccountError(error: unknown): unknown {
  return error instanceof ModelFallbackError ? (error.failures.at(-1)?.error ?? error) : error;
}
