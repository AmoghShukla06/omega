/**
 * Whether a society member did its part, read from what it returned and how it ended. A run whose members could not
 * act reported success before: with no tool to read the files a goal named, some members wrote "not audited" and others
 * returned a bare `{"findings":[]}`, and both read as a delivered result.
 *
 * - {@link societyMemberOutputConcern}: a member that used no tool and returned an empty result (`[]`, `{}`,
 *   `{"findings":[]}`, nothing) or said, in the first person, that it could not read or access what its part needed.
 *   A member that used a tool acted, whatever it concluded.
 * - {@link societyProviderRefusal}: a model call the provider refused for its content (a refusal stop, a content
 *   filter, a safeguard), however it arrived, even as an HTTP 500. The same input is refused again, so it is not retried.
 */
import { cutForDisplay } from "../display-cut.js";

/**
 * First-person statements that the member could not read, open or access what its part needed. "Did not" counts only
 * with the access verbs: "I did not see any problems in the code" is a finding, not an inability. "Could not see" or
 * "view" counts unless what follows is a finding: "I cannot see any problems in the code", "I can't see anything wrong
 * with it" and "I can't see why this code would fail" are findings; "I cannot see any files" is not.
 */
const COULD_NOT_ACT: readonly RegExp[] = [
  /\b(?:I|we)\s+(?:could not|couldn't|cannot|can't|can not|was unable to|were unable to|am unable to|are unable to)\s+(?:read|open|access|inspect|load|audit|examine|review|(?:see|view)(?!\s+(?:any|a|an|no)\s+(?:[\w-]+\s+){0,2}?(?:problems?|issues?|bugs?|defects?|errors?|faults?|flaws?|mistakes?|concerns?|risks?|vulnerabilit(?:y|ies))\b|\s+(?:anything|nothing)\s+(?:wrong|amiss|incorrect|broken|problematic|suspicious)\b|\s+why\b))\b[^.\n]{0,120}?\b(?:files?|code|source|repositor(?:y|ies)|repo|workspace|director(?:y|ies)|folders?|paths?)\b/iu,
  /\b(?:I|we)\s+(?:did not|didn't)\s+(?:read|open|access|load)\b[^.\n]{0,120}?\b(?:files?|code|source|repositor(?:y|ies)|repo|workspace|director(?:y|ies)|folders?|paths?)\b/iu,
  /\b(?:I|we)\s+(?:do not|don't|did not|didn't)\s+have\s+(?:any\s+)?(?:access|file access|(?:file|read|search|shell)[- ]?(?:access|tools?)|tools?)\b/iu,
  /\bno\s+(?:file[- ]?read(?:ing)?|file|search|shell|read|filesystem)\b[^.\n]{0,40}?\b(?:tools?|tooling|access)\b[^.\n]{0,20}?\b(?:was|were|is|are)\s+(?:available|provided|mounted|given)\b/iu,
  /\b(?:I|we)\s+had\s+no\s+(?:way|tools?|access|means)\s+to\s+(?:read|open|access|inspect|view|search|load|audit|examine|review)\b/iu,
  /\bnone of the\b[^.\n]{0,60}\bfiles?\b[^.\n]{0,40}\b(?:were|was|could be)\s+(?:read|opened|audited|reviewed)\b/iu,
  /\bstatus"?\s*[:=]\s*"?not[\s_-]+(?:audited|executed|performed|reviewed|completed|done|run)\b/iu,
  /\b(?:audit|review)\b[^.\n]{0,20}?\b(?:was not|wasn't|could not be|did not|not)\s+(?:performed|done|run|completed|carried out)\b/iu,
  /\bno\s+(?:audit|review)\s+was\s+(?:performed|done|run|carried out)\b/iu,
];

/**
 * Where a member says it could not act: the opening of its answer. A real answer can mention, further on, something it
 * has no access to ("I don't have access to production metrics") and still be the work its part asked for.
 */
const OPENING_CHARS = 300;

/**
 * Why a member's result does not show its part done (see the module comment), or undefined when it does.
 * `toolCalls` counts the tool calls that succeeded: a member whose every read was refused did not act either.
 */
export function societyMemberOutputConcern(output: string, toolCalls: number): string | undefined {
  if (toolCalls > 0) return undefined;
  const text = output.trim();
  if (text.length === 0 || isEmptyResult(text))
    return `returned an empty result and no explanation (${JSON.stringify(cutForDisplay(text, 60))})`;
  const opening = text.slice(0, OPENING_CHARS);
  for (const pattern of COULD_NOT_ACT) {
    const said = pattern.exec(opening)?.[0];
    if (said !== undefined)
      return `said it could not do its part: "${cutForDisplay(said.replace(/\s+/gu, " "), 120)}"`;
  }
  return undefined;
}

/** True when the text is JSON (fenced or not) holding nothing: `[]`, `{}`, `null`, `""`, or objects of those. */
function isEmptyResult(text: string): boolean {
  const body = text
    .replace(/^```[a-z]*\s*/iu, "")
    .replace(/\s*```$/u, "")
    .trim();
  if (!/^[[{"n]/u.test(body)) return false;
  try {
    return isEmptyValue(JSON.parse(body));
  } catch {
    return false;
  }
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.values(value).every(isEmptyValue);
  return false;
}

/** A provider's own content-refusal stop reasons, which only a provider's answer carries. */
const REFUSAL_STOP =
  /\bcontent[_ -]?filter(?:ed)?\b|\bcontent_blocked\b|\bguardrail_intervened\b/iu;
/** Refusal words, counted only in a provider's error (`Model provider <id> failed: ...`), never in Omega's own. */
const REFUSAL_WORDS = /\brefusal\b|\bsafeguards?\s+flagged\b|\bcontent\s+policy\b/iu;
const PROVIDER_ERROR = /\bprovider\b[^\n]{0,120}?\bfailed\b/iu;

/**
 * Whether a member's error is its provider refusing the content (core's `OmegaModelRefusalError`, or a provider error
 * whose text names a refusal, a content filter or a safeguard, even under a 5xx status): the reason, one line, at most
 * 160 characters; undefined for any other error, which may be transient.
 */
export function societyProviderRefusal(error: unknown): string | undefined {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { readonly code?: unknown }).code
      : undefined;
  const refused =
    code === "OMEGA_MODEL_REFUSAL" ||
    (message !== undefined &&
      (REFUSAL_STOP.test(message) ||
        (PROVIDER_ERROR.test(message) && REFUSAL_WORDS.test(message))));
  if (message === undefined || !refused) return undefined;
  return cutForDisplay(message.replace(/\s+/gu, " ").trim(), 160);
}
