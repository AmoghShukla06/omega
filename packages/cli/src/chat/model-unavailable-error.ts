// In a module of its own: the retry policy needs only this, and `omega --help` loads the retry policy.

/**
 * True when the provider says the account cannot use this model (`model_not_found`, "the X model is not supported",
 * "not entitled"). Waiting does not fix it, even when it comes back as a 503. A bare `auth_unavailable` is not one:
 * a proxy says that while its whole credential pool cools down, and waiting does fix that. Nor is a feature the model
 * lacks ("Image input for this model is not supported"): the model works without it. That check
 * comes after the phrase, since looking behind every position of a long blank run takes seconds.
 */
export function isModelUnavailableError(message: string): boolean {
  return /\bmodel_not_found\b|\bmodel (?:is )?not supported\b(?<!\b(?:for|with|on|by)\s+(?:(?:this|the|that|your|a)\s+)?model (?:is )?not supported)|\bnot entitled\b|\bmissing entitlement\b|\bentitlement (?:required|missing|denied)\b/iu.test(
    message,
  );
}
