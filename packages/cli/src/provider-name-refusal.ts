/**
 * An unknown provider name is refused, never run as another provider.
 *
 * `omega code-worker chat --provider <name>` built the OpenAI provider for every name it did not know, so a typo
 * such as `--provider opneai` (or `antropic`, or `gemni`) sent the task to api.openai.com with OPENAI_API_KEY, or
 * failed asking for that key. Each command that takes a provider name now checks it against the names it knows
 * before anything runs: an unknown one is a usage error with exit code {@link UNKNOWN_PROVIDER_EXIT_CODE} that names
 * the closest known names and lists them all, and no request is sent.
 *
 * The name given is shown only when it passes {@link providerNamePassesWordTest} and is within a typo of a known
 * name, and `omega code-worker` shows none; else it is "the --provider name given (not shown)".
 */
import { looksLikeSecretValue } from "./chat/credential-value.js";
import { codeWorkerShownCommandName } from "./code-worker-refusal-names.js";

/** The exit code of a refused provider name: a usage error. */
export const UNKNOWN_PROVIDER_EXIT_CODE = 2;

/** A provider name and the other spellings that select it (a catalog alias suggests the name it selects). */
export interface KnownProviderName {
  readonly name: string;
  readonly aliases?: readonly string[];
}

/**
 * A refused provider name, thrown where the command cannot return its own exit code (`createProvider`, the model
 * smoke commands). `runMain` writes its message to standard error and exits {@link UNKNOWN_PROVIDER_EXIT_CODE}.
 */
export class UnknownProviderNameError extends Error {
  readonly exitCode = UNKNOWN_PROVIDER_EXIT_CODE;

  constructor(message: string) {
    super(message);
    this.name = "UnknownProviderNameError";
  }
}

export function isUnknownProviderNameError(error: unknown): error is UnknownProviderNameError {
  return error instanceof UnknownProviderNameError;
}

/** Damerau distance (optimal string alignment): a swapped pair of letters, as in `opneai`, costs 1. */
function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, rows[i - 2]![j - 2]! + 1);
      rows[i]![j] = value;
    }
  }
  return rows[a.length]![b.length]!;
}

/**
 * The known names within a typo of `typed` (1 edit for a name of up to 4 letters, 2 for a longer one, compared in
 * lower case against each name and its aliases), nearest first and then in the order given, at most `max`. Empty
 * when none is that close: a far guess is worse than none, and the refusal lists every name anyway.
 */
export function closestProviderNames(typed: string, known: readonly KnownProviderName[], max = 3): string[] {
  const needle = typed.trim().toLowerCase();
  if (needle.length === 0) return [];
  const limit = needle.length <= 4 ? 1 : 2;
  const scored: { readonly name: string; readonly distance: number; readonly order: number }[] = [];
  known.forEach((entry, order) => {
    const distance = Math.min(...[entry.name, ...(entry.aliases ?? [])].map((spelling) => editDistance(needle, spelling.toLowerCase())));
    if (distance <= limit && !scored.some((item) => item.name === entry.name)) scored.push({ name: entry.name, distance, order });
  });
  return scored.sort((a, b) => a.distance - b.distance || a.order - b.order).slice(0, max).map((item) => item.name);
}

/** The longest name {@link providerNamePassesWordTest} lets a refusal show. */
const SHOWN_NAME_MAX = 32;

/**
 * Lead ruling 329's strict word test, the first half of what a refusal needs before it shows a provider, backend or
 * vendor name: at most 32 characters, each a lowercase letter, a digit, `.`, `_` or `-`; no run of 6 or more digits;
 * and no secret shape (`looksLikeSecretValue`: a vendor key prefix such as `sk-`, a JWT, a long hex blob). `opneai`
 * passes; a pasted key, a long number and a name with capitals or spaces do not.
 */
export function providerNamePassesWordTest(typed: string): boolean {
  return typed.length > 0 && typed.length <= SHOWN_NAME_MAX && regExpTest(/^[a-z0-9._-]+$/, typed) && !regExpTest(/\d{6}/, typed) && !looksLikeSecretValue(typed);
}

/**
 * Which names given a refusal may show: `near-word`, the name when it passes
 * {@link providerNamePassesWordTest} and {@link closestProviderNames} finds a known name within a typo of it (a far
 * guess, a passphrase of lowercase words among them, is not shown); `closed-list`, only a name from the known list
 * (`codeWorkerShownCommandName`, ruling 287), which a refused name never is, so `omega code-worker` shows none.
 */
export type ProviderNameShowRule = "near-word" | "closed-list";

/** The name given as a refusal may show it under `rule` (default `near-word`), or `undefined` when it is not shown. */
export function shownProviderName(typed: string, known: readonly KnownProviderName[], rule: ProviderNameShowRule = "near-word"): string | undefined {
  if (typed.startsWith("-")) return undefined;
  if (rule === "closed-list") return codeWorkerShownCommandName(typed, new Set(known.flatMap((entry) => [entry.name, ...(entry.aliases ?? [])])));
  return providerNamePassesWordTest(typed) && closestProviderNames(typed, known).length > 0 ? typed : undefined;
}

/** What a refusal says in place of a name it does not show: `the --provider name given (not shown)`. */
export function providerNameNotShown(flag: string): string {
  return `the ${flag} name given (not shown)`;
}

/** `Closest: a, b. Known: x, y, z.`, or only the known names when none is close. */
export function providerChoicesText(typed: string, known: readonly KnownProviderName[]): string {
  const closest = closestProviderNames(typed, known);
  const all = `Known: ${known.map((entry) => entry.name).join(", ")}.`;
  return closest.length > 0 ? `Closest: ${closest.join(", ")}. ${all}` : `None of the known names is close. ${all}`;
}

/**
 * The refusal: `<lead> "<name>" (<flag>), so nothing was run. <choices>[ <hint>]` when {@link shownProviderName} shows
 * the name, else `<lead>: the <flag> name given (not shown), so nothing was run. <choices>[ <hint>]`.
 */
export function unknownProviderMessage(input: {
  /** What has no such provider, ending where the name goes: `omega code-worker has no provider`. */
  readonly lead: string;
  /** The flag the name came from (`--provider`, `--backend`); a name from no flag is `provider` or `backend`. */
  readonly flag: string;
  /** Where the name came from, after a shown name, when not `(<flag>)` (`""` for none): `(the backend saved in .omega/chat.config.json)`. */
  readonly source?: string;
  /** What stands for a name not shown, when not {@link providerNameNotShown}: `the backend name saved in .omega/chat.config.json (not shown)`. */
  readonly notShown?: string;
  readonly typed: string;
  readonly known: readonly KnownProviderName[];
  /** Which names given it may show; default `near-word`. */
  readonly rule?: ProviderNameShowRule;
  readonly hint?: string;
}): string {
  const shown = shownProviderName(input.typed, input.known, input.rule);
  const source = input.source ?? (input.flag.startsWith("-") ? `(${input.flag})` : undefined);
  const name = shown !== undefined
    ? `${input.lead} "${shown}"${source !== undefined && source !== "" ? ` ${source}` : ""}`
    : `${input.lead.replace(/:$/, "")}: ${input.notShown ?? providerNameNotShown(input.flag)}`;
  return `${name}, so nothing was run. ${providerChoicesText(input.typed, input.known)}${input.hint !== undefined ? ` ${input.hint}` : ""}`;
}

/** The {@link KnownProviderName} entries of a plain list of names. */
export function knownNames(names: readonly string[]): KnownProviderName[] {
  return names.map((name) => ({ name }));
}

/** The `--provider` kinds `createProvider` builds (cli-main.ts and cli-model-providers.ts). */
const CLI_PROVIDER_KIND_BASE = ["echo", "chat-completions", "anthropic", "vertex"] as const;

/**
 * The refusal of a `--provider` kind `createProvider` (cli-main.ts) does not build, for `omega worker`, `omega eval`
 * and the other one-shot commands. It keeps the lead `Unsupported provider:` the command printed before.
 */
export function cliUnknownProviderError(typed: string, vendorKinds: readonly string[]): UnknownProviderNameError {
  return new UnknownProviderNameError(unknownProviderMessage({
    lead: "Unsupported provider:",
    flag: "--provider",
    typed,
    known: knownNames([...CLI_PROVIDER_KIND_BASE, ...vendorKinds])
  }));
}

/**
 * The provider kinds `omega model smoke`, `smoke-suite` and `conformance` build (`modelSmokeProviderFromArgs`,
 * model-command.ts; a test reads them from it).
 */
export const MODEL_SMOKE_PROVIDER_KINDS = [
  "echo", "chat-completions", "chat-completions-compatible", "responses", "responses-compatible", "structured-responses"
] as const;

/** The refusal of a model smoke provider kind (given with `--provider` or as the first argument) it does not build. */
export function modelSmokeUnknownProviderError(typed: string): UnknownProviderNameError {
  return new UnknownProviderNameError(unknownProviderMessage({
    lead: "Unsupported model smoke provider:",
    flag: "provider",
    typed,
    known: knownNames(MODEL_SMOKE_PROVIDER_KINDS)
  }));
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpTest } from "./own-fields.js";
