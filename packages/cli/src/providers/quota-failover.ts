/**
 * Same-provider credential failover for quota exhaustion.
 *
 * A provider account is deliberately gated in memory as soon as it returns a quota error. The
 * persistent callback records the same reset deadline in providers.json, so a new Omega process
 * starts with the exhausted account skipped until its reset instead of rediscovering the outage.
 */
import { ModelFallbackError, withModelFallbacks, type ModelProvider } from "@omega/core";
import type { ProviderAccount } from "./account.js";
import { ownField } from "../own-fields.js";

/** A missing provider reset hint gets a bounded cooldown rather than a permanent lockout. */
export const DEFAULT_QUOTA_COOLDOWN_MS = 60 * 60 * 1000;

// Explicit account-credit signals only. A bare "quota" or "usage limit" is also how per-minute rate limits read
// (Gemini's "Quota exceeded for metric ... per minute"), and those must not cool an account down for an hour.
const QUOTA_TEXT =
  /insufficient[_ ]quota|exceeded your current quota|out of credits?|insufficient (?:credits?|balance|funds)|plan[_ -]?limit/iu;

/** The refusal for an account still inside its quota cooldown; the chain moves past it to the next account. */
class QuotaAccountCoolingDownError extends Error {
  readonly status = 429;
  constructor(readonly retryAfterMs: number) {
    super("Provider account is out of credit until its quota resets.");
    this.name = "QuotaAccountCoolingDownError";
  }
}

export interface QuotaAccountProvider {
  readonly account: ProviderAccount;
  readonly provider: ModelProvider;
}

/** True for an account-level quota/credit exhaustion, not a temporary burst rate limit. */
export function isCredentialQuotaExhaustion(error: unknown): boolean {
  const entries: unknown[] = [error];
  const seen = new Set<object>();
  for (let index = 0; index < entries.length && index < 8; index += 1) {
    const entry = entries[index];
    if (entry === null || (typeof entry !== "object" && typeof entry !== "function")) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    const record = entry as {
      message?: unknown;
      status?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    const message = typeof record.message === "string" ? record.message : "";
    const recordStatus = ownField(record, "status");
    const status = typeof recordStatus === "number" ? recordStatus : undefined;
    if (entry instanceof QuotaAccountCoolingDownError || QUOTA_TEXT.test(message) || status === 402)
      return true;
    if (record.cause !== undefined) entries.push(record.cause);
    if (Array.isArray(record.errors)) entries.push(...record.errors.slice(0, 8));
  }
  return false;
}

/** Compute the persisted cooldown from provider retry metadata, falling back to one hour. */
export function quotaExhaustedUntil(error: unknown, now = Date.now()): number {
  const retryAfterMs = findRetryAfterMs(error);
  const delay = retryAfterMs === undefined ? DEFAULT_QUOTA_COOLDOWN_MS : retryAfterMs;
  return now + Math.max(0, delay);
}

function findRetryAfterMs(error: unknown): number | undefined {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  for (let index = 0; index < pending.length && index < 8; index += 1) {
    const entry = pending[index];
    if (entry === null || (typeof entry !== "object" && typeof entry !== "function")) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    const retryAfterMs = (entry as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0)
      return retryAfterMs;
    const cause = (entry as { cause?: unknown }).cause;
    if (cause !== undefined) pending.push(cause);
  }
  return undefined;
}

/**
 * The accounts to try for one request: every account out of its cooldown, in the store's default-first order, or,
 * when all of them are cooling down, the one whose reset comes first, so a request is never refused unseen.
 */
export function quotaAccountsToTry(
  accounts: readonly ProviderAccount[],
  now = Date.now(),
): readonly ProviderAccount[] {
  const ready = availableQuotaAccounts(accounts, now);
  if (ready.length > 0) return ready;
  const soonest = accounts
    .filter((account) => account.status === "active" || account.status === "unverified")
    .sort((a, b) => (a.quotaExhaustedUntil ?? 0) - (b.quotaExhaustedUntil ?? 0))[0];
  return soonest === undefined ? [] : [soonest];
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

export interface QuotaAccountFallbackOptions {
  readonly candidates: readonly QuotaAccountProvider[];
  readonly markExhausted: (accountId: string, until: number) => void | Promise<void>;
}

/**
 * Build one provider that tries each eligible account in order. The external id remains the primary
 * model id; account ids are internal to the fallback chain and never reach provider error text.
 * A single account is returned as it is: with nothing to rotate to, its own error reaches the user
 * and no cooldown is recorded.
 */
export function withQuotaAccountFallback(options: QuotaAccountFallbackOptions): ModelProvider {
  if (options.candidates.length === 0)
    throw new Error("Cannot build a quota fallback with no accounts.");
  if (options.candidates.length === 1) return options.candidates[0]!.provider;
  const states = options.candidates.map((candidate) => ({
    accountId: candidate.account.id,
    until: 0,
    // The account's last own provider error, reported when a request is refused only by cooldowns.
    lastError: undefined as unknown,
    providerId: `${candidate.provider.id}\u001f${candidate.account.id}`,
    provider: candidate.provider,
  }));
  const byProviderId = new Map(states.map((state) => [state.providerId, state]));
  const soonestCoolingState = () =>
    states.reduce((soonest, state) => (state.until < soonest.until ? state : soonest));
  const gated = states.map((state) => {
    const provider = state.provider;
    const gate = (): void => {
      const now = Date.now();
      if (state.until <= now) return;
      // Every account cooling down: the one whose reset comes first is still tried, so a topped-up
      // account is found instead of every request being refused unseen until the cooldowns lapse.
      if (states.every((other) => other.until > now) && soonestCoolingState() === state) return;
      throw new QuotaAccountCoolingDownError(state.until - now);
    };
    const succeeded = (): void => {
      state.until = 0;
      state.lastError = undefined;
    };
    return {
      ...provider,
      id: state.providerId,
      generate: async (request: Parameters<ModelProvider["generate"]>[0]) => {
        gate();
        const response = await provider.generate(request);
        succeeded();
        return response;
      },
      ...(provider.stream !== undefined
        ? {
            async *stream(request: Parameters<NonNullable<ModelProvider["stream"]>>[0]) {
              gate();
              yield* provider.stream!(request);
              succeeded();
            },
          }
        : {}),
    } as ModelProvider;
  });
  const composite = withModelFallbacks(gated[0]!, gated.slice(1), {
    shouldFallback: isCredentialQuotaExhaustion,
    onFailure: ({ providerId, error }) => {
      const state = byProviderId.get(providerId);
      // A refusal by the gate is not a provider answer: it neither extends nor re-persists the cooldown.
      if (state === undefined || error instanceof QuotaAccountCoolingDownError) return;
      state.lastError = error;
      if (!isCredentialQuotaExhaustion(error)) return;
      // An account already cooling down (the soonest one, tried again) keeps its reset and its persisted record.
      if (state.until > Date.now()) return;
      state.until = quotaExhaustedUntil(error);
      void Promise.resolve(options.markExhausted(state.accountId, state.until)).catch(
        () => undefined,
      );
    },
  });
  // withModelFallbacks takes its public id from the primary. Restore the route's original model id
  // after using internal ids to identify each account in the failure callback.
  Object.defineProperty(composite, "id", {
    value: options.candidates[0]!.provider.id,
    writable: true,
    configurable: true,
    enumerable: true,
  });
  // When every account fails, report the last provider's own error ("out of credit", its status), not the chain's
  // generic aggregate, so the turn's diagnosis still reads it.
  const generate = composite.generate;
  composite.generate = async (request) => {
    try {
      return await generate(request);
    } catch (error) {
      throw lastAccountError(error, states);
    }
  };
  const stream = composite.stream;
  if (stream !== undefined) {
    composite.stream = async function* (request) {
      try {
        yield* stream(request);
      } catch (error) {
        throw lastAccountError(error, states);
      }
    };
  }
  return composite;
}

function lastAccountError(
  error: unknown,
  states: readonly { readonly lastError: unknown }[],
): unknown {
  if (!(error instanceof ModelFallbackError)) return error;
  const errors = error.failures.map((failure) => failure.error);
  const providerErrors = errors.filter((entry) => !(entry instanceof QuotaAccountCoolingDownError));
  // Refused only by cooldowns: the accounts' own last errors still say why (out of credit, and its status).
  const remembered = states.map((state) => state.lastError).filter((entry) => entry !== undefined);
  return providerErrors.at(-1) ?? remembered.at(-1) ?? errors.at(-1) ?? error;
}
