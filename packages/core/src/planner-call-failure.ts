/**
 * Why a planning call failed, passed from the planner to the society run that asked for the plan. The plan itself says
 * only "single", which also means the model chose not to split, so a run could not say which of the two happened.
 * Internal: the run reports it as `SocietyRunResult.planningFailure`.
 */
import { redactSecretsInText } from "./secret-redaction.js";

/** Longest error text kept; a caller that shows it shortens it further, after its own masking. */
const MAX_ERROR_CHARS = 2_000;
const failures = new WeakMap<object, string>();

/** Notes that the planning call made for `asker` (the call's own diagnostic sink, one per run) failed with `error`. */
export function notePlannerCallFailure(asker: object | undefined, error: unknown): void {
  if (asker === undefined) return;
  // Masked before it is cut, so a cut never leaves half of a key that no longer looks like one.
  const why = redactSecretsInText(error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, " ")
    .trim();
  const cause = why.length > MAX_ERROR_CHARS ? `${why.slice(0, MAX_ERROR_CHARS - 3)}...` : why;
  failures.set(asker, `the planning call failed: ${cause || "no reason given"}`);
}

/** The run result's `planningFailure`, when the planning call made for `asker` failed. */
export function planningFailureOf(asker: object): { readonly planningFailure?: string } {
  const planningFailure = failures.get(asker);
  return planningFailure === undefined ? {} : { planningFailure };
}
