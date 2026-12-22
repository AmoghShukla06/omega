/**
 * Whether a society member did its part, read from what it returned and how it ended. A run whose members could not
 * act reported success before: with no tool to read the files a goal named, some members wrote "not audited" and others
 * returned a bare `{"findings":[]}`, and both read as a delivered result.
 *
 * - {@link societyMemberOutputConcern}: a member that used no tool and returned an empty result (`[]`, `{}`,
 *   `{"findings":[]}`, nothing), or, on a goal that needs the workspace ({@link
 *   societyGoalNeedsWorkspace}), said explicitly that it had no access to the files, the repository or the tools its
 *   part needed. A member that used a tool acted, whatever it concluded.
 * - {@link societyProviderRefusal}: a model call the provider refused for its content (a refusal stop, a content
 *   filter, a safeguard), however it arrived, even as an HTTP 500. The same input is refused again, so it is not retried.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { cutForDisplay } from "../display-cut.js";

/** What a member had no access to: the files, the repository or the workspace (not "the code", which a finding names). */
const WORKSPACE_THING = String.raw`(?:files?|repositor(?:y|ies)|repo|workspace|codebase|code\s?base|director(?:y|ies)|folders?|file\s?system|source\s+(?:files?|code|tree|director(?:y|ies)))\b`;
/** The words between an access verb and what it names: "any of the", "your", "these". */
const DETERMINERS = String.raw`(?:(?:any|all|the|of|your|these|those|this|that|its|their|my|our)\s+)*(?:[\w-]+\s+)?`;
const COULD_NOT = String.raw`(?:could\s+not|couldn['’]t|cannot|can['’]t|can\s+not|(?:was|were|am|are)\s+unable\s+to)`;
const DO_NOT_HAVE = String.raw`(?:do\s+not|don['’]t|did\s+not|didn['’]t)\s+have\s+(?:any\s+)?`;

/**
 * Explicit first-person statements that the member lacked the access, the tools or the files its part needed. Only
 * those: a member that reviewed code can write "I cannot see any problems", "I can't see how this could fail", "I did
 * not inspect it further" or "the review did not run into any problems", and each is a finding. So see and view, and
 * review, audit, inspect and examine, are never read as an inability, and read, open and access count only with the
 * files, the repository or the workspace as their object. These are read only on a goal that needs the workspace
 * ({@link societyGoalNeedsWorkspace}).
 */
const COULD_NOT_ACT: readonly RegExp[] = [
  new RegExp(
    String.raw`\b(?:I|we)\s+${COULD_NOT}\s+(?:access|read|open)\s+${DETERMINERS}${WORKSPACE_THING}`,
    "iu",
  ),
  new RegExp(
    String.raw`\b(?:I|we)\s+${DO_NOT_HAVE}(?:direct\s+)?access\s+to\s+${DETERMINERS}(?:${WORKSPACE_THING}|tools?\b)`,
    "iu",
  ),
  new RegExp(
    String.raw`\b(?:I|we)\s+${DO_NOT_HAVE}(?:(?:file|file[- ]?read(?:ing)?|read(?:ing)?|search|shell|filesystem)[- ]?)?tools?\b`,
    "iu",
  ),
  new RegExp(
    String.raw`\b(?:I|we)\s+${DO_NOT_HAVE}(?:file|filesystem|file\s+system|workspace|repository|repo|read)[- ]access\b`,
    "iu",
  ),
  /\bno\s+(?:(?:file[- ]?read(?:ing)?|file|search|shell|read|filesystem)\b[^.\n]{0,40}?\b)?(?:tools?|tooling)\b[^.\n]{0,20}?\b(?:was|were|is|are)\s+(?:available|provided|mounted|given)\b/iu,
  /\b(?:I|we)\s+(?:had|have)\s+no\s+(?:way|tools?|access|means)\s+to\s+(?:read|open|access|search|list)\b/iu,
  /\bnone of the\b[^.\n]{0,60}\bfiles?\b[^.\n]{0,40}\b(?:were|was|could be)\s+(?:read|opened)\b/iu,
  /\bstatus"?\s*[:=]\s*"?not[\s_-]+audited\b/iu,
];

/**
 * Where a member says it could not act: the opening of its answer. A real answer can mention, further on, something it
 * has no access to ("I don't have access to production metrics") and still be the work its part asked for.
 */
const OPENING_CHARS = 300;

/**
 * Why a member's result does not show its part done (see the module comment), or undefined when it does.
 * `toolCalls` counts the tool calls that succeeded: a member whose every read was refused did not act either.
 * `goalNeedsWorkspace` ({@link societyGoalNeedsWorkspace}): only then is the member's own word that it could not act
 * read; an empty result is read on any goal.
 */
export function societyMemberOutputConcern(
  output: string,
  toolCalls: number,
  goalNeedsWorkspace = false,
): string | undefined {
  if (toolCalls > 0) return undefined;
  const text = output.trim();
  if (text.length === 0 || isEmptyResult(text))
    return `returned an empty result and no explanation (${JSON.stringify(cutForDisplay(text, 60))})`;
  if (!goalNeedsWorkspace) return undefined;
  const opening = text.slice(0, OPENING_CHARS);
  for (const pattern of COULD_NOT_ACT) {
    const said = pattern.exec(opening)?.[0];
    if (said !== undefined)
      return `said it could not do its part: "${cutForDisplay(said.replace(/\s+/gu, " "), 120)}"`;
  }
  return undefined;
}

/** Code and comments pasted into a goal: what they say is not an ask. */
const PASTED_CODE = /```[\s\S]*?```|\/\*[\s\S]*?\*\/|(?<!:)\/\/.*|^\s*#.*/gmu;
const DETERMINER = String.raw`(?:(?:all|any|each|every|the|its|my|our|your|their|entire|whole|full|of) )`;
const WORKSPACE = String.raw`(?:${DETERMINER}|this |that )*(?:repository|repositories|repo|workspace|codebase|code base|working directory|source tree)`;
/**
 * A sentence or list item that starts by asking to read, scan, search, open, inspect or audit the repository, the
 * workspace or its files: "Scan our entire codebase for TODOs", "Can you read the repo?", "Inspect all the files".
 * Anything else is a mention, and the goal carries its own input: "this snippet is from our repo: ...", "our bot
 * clones and scans the repo", "you don't need to read the repo", "audit this repo helper: ...". A doubtful sentence
 * is a mention, so a member's real answer is never thrown away for it.
 */
const WORKSPACE_ASK = new RegExp(
  String.raw`^ ?(?:[-+] |\d+\) )?(?:(?:task|goal): )?(?:(?:please|first|next|then|now|also|finally),? )*(?:(?:can|could|would|will) you |I (?:want|need) you to |I['’]d like you to )?(?:please )?` +
    String.raw`(?:read|scan|search|open|inspect|audit) (?:through )?(?:${WORKSPACE}|${DETERMINER}+(?:source )?(?:files|folders|directories)(?: (?:in|of|under|across) ${WORKSPACE})?)` +
    String.raw`(?:[.,!?)]*(?: ?$)|, | (?:and|for|to|before|after|then|so)\b)`,
  "iu",
);

/** The goal's sentences and list items, on one line each, without the code pasted into it. */
function goalSentences(goal: string): string[] {
  return goal
    .replace(PASTED_CODE, "")
    .replace(/[^\S\n]+/gu, " ")
    .replace(/\n[ \n]*\n|\n(?= ?(?:[-+]|\d+[.)]) )/gu, ". ")
    .replace(/\n/gu, " ")
    .split(/(?<=[.!?]) /u);
}

/**
 * Whether a goal needs the workspace: it names a file or directory that exists under `root`, or has a sentence that
 * starts by asking to read, scan, search, open, inspect or audit the repository, the workspace or its files
 * ({@link WORKSPACE_ASK}). A goal that carries its own input (code pasted inline) does not, so a member that answers
 * it without a tool is never read as unable to act, whatever it wrote.
 */
export function societyGoalNeedsWorkspace(goal: string, root: string): boolean {
  if (goalSentences(goal.slice(0, 20_000)).some((sentence) => WORKSPACE_ASK.test(sentence)))
    return true;
  const base = path.resolve(root);
  const tokens = goal
    .slice(0, 20_000)
    .split(/[\s"'`()[\]{}<>,;|*]+/u)
    .slice(0, 2_000);
  for (const raw of tokens) {
    const token = raw.replace(/[.:!?]+$/u, "");
    if (token.length === 0 || token.length > 1_024 || !/[/\\]|\.[\w-]/u.test(token)) continue;
    const resolved = path.resolve(base, token);
    const relative = path.relative(base, resolved);
    if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    if (existsSync(resolved)) return true;
  }
  return false;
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
