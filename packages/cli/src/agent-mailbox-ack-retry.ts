export interface AckLockTimeoutRetryOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
}

const CLI_ACK_LOCK_TIMEOUT_MAX_RETRIES = 2;
const CLI_ACK_LOCK_TIMEOUT_BASE_DELAY_MS = 25;
const CLI_ACK_LOCK_TIMEOUT_MAX_DELAY_MS = 160;
const ACK_LOCK_RETRY_EXHAUSTED_SYMBOL = Symbol.for("omega.agentMailbox.ackLockRetryExhausted");

export function isAgentMailboxLockTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith("Timed out acquiring ") &&
    error.message.includes(" lock")
  );
}

function hasExhaustedStoreLockRetries(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Object.getOwnPropertyDescriptor(error, ACK_LOCK_RETRY_EXHAUSTED_SYMBOL)?.value === true
  );
}

/** Bounded jittered retry for CLI acknowledgement paths on lock contention timeout. */
export async function acknowledgeMailboxWithLockRetry<T>(
  operation: () => Promise<T>,
  options: AckLockTimeoutRetryOptions = {},
): Promise<T> {
  const maxRetries = Math.max(
    0,
    Math.floor(options.maxRetries ?? CLI_ACK_LOCK_TIMEOUT_MAX_RETRIES),
  );
  const baseDelayMs = Math.max(
    1,
    Math.floor(options.baseDelayMs ?? CLI_ACK_LOCK_TIMEOUT_BASE_DELAY_MS),
  );
  const maxDelayMs = Math.max(
    baseDelayMs,
    Math.floor(options.maxDelayMs ?? CLI_ACK_LOCK_TIMEOUT_MAX_DELAY_MS),
  );

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        !isAgentMailboxLockTimeoutError(error) ||
        hasExhaustedStoreLockRetries(error) ||
        attempt >= maxRetries
      ) {
        throw error;
      }
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const delayMs = Math.max(1, Math.floor(backoff * (0.5 + Math.random())));
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
