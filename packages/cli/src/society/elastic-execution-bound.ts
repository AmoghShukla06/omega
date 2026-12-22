import type { RuntimeToolCallBudget } from "@omega/core";

/** A zero-size claim inspects the captured admission view without spending or replenishing it. */
export function elasticToolCallAllowanceAvailable(budget: RuntimeToolCallBudget | undefined): boolean {
  if (budget === undefined) return true;
  try {
    const claim = budget.claim(0);
    return claim.admitted === 0 && Number.isSafeInteger(claim.remaining) && claim.remaining > 0;
  } catch { return false; }
}

/** One deadline/caller boundary for the complete fork-join execution, including awaited stages. */
export function createElasticExecutionBound(caller: AbortSignal | undefined, durationMs: number, label = "elastic society") {
  if (!Number.isFinite(durationMs) || durationMs < 0) throw new RangeError("Elastic deadline must be a finite non-negative duration.");
  const controller = new AbortController();
  const startedAt = Date.now();
  const deadlineAt = startedAt + durationMs;
  let reason: "deadline" | "aborted" | "tool_budget_exhausted" | "spend_budget" | "provider_refusal" | "members_unable" | undefined;
  /** `detail` names the session budget a `spend_budget` stop reached (`session token budget`), or what a
   *  `provider_refusal` or `members_unable` stop found. */
  const stop = (next: NonNullable<typeof reason>, detail?: string) => {
    if (reason !== undefined) return;
    reason = next;
    controller.abort(new Error(`${label} ${next === "deadline" ? "stopped at its wall-clock deadline"
      : next === "tool_budget_exhausted" ? "stopped because no delegated tool-call allowance remains"
      : next === "provider_refusal" || next === "members_unable" ? `stopped: ${detail ?? (next === "provider_refusal" ? "the provider refused the content" : "no member could do its part")}`
      : next === "spend_budget" ? `stopped at the ${detail ?? "session budget"}` : "aborted by the caller"}`));
  };
  const onCallerAbort = () => stop("aborted");
  caller?.addEventListener("abort", onCallerAbort, { once: true });
  if (caller?.aborted) onCallerAbort();
  if (durationMs === 0) stop("deadline");
  const timer = setTimeout(() => stop("deadline"), Math.min(durationMs, 2_147_483_647));
  const check = () => {
    if (Date.now() >= deadlineAt) stop("deadline");
    controller.signal.throwIfAborted();
  };
  return {
    startedAt, deadlineAt, signal: controller.signal, stop, check,
    reason: () => reason,
    async run<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
      check();
      return await new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(controller.signal.reason);
        controller.signal.addEventListener("abort", onAbort, { once: true });
        // Observe both settlements even if cancellation wins. Late callbacks cannot resume this
        // owning stage or produce an unhandled rejection; cooperative work receives the same signal.
        void Promise.resolve().then(() => { check(); return operation(controller.signal); }).then(
          (value) => { controller.signal.removeEventListener("abort", onAbort); resolve(value); },
          (error: unknown) => { controller.signal.removeEventListener("abort", onAbort); reject(error); },
        );
      });
    },
    dispose() { clearTimeout(timer); caller?.removeEventListener("abort", onCallerAbort); },
  };
}

export type ElasticExecutionBound = ReturnType<typeof createElasticExecutionBound>;
