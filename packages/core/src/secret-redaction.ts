import { isAuthUserFieldName } from "./sensitive-field-names.js";
import { createHash } from "node:crypto";
import { redactFindings, scanSecretsAndPii, type GuardFinding } from "@omega/memory/guards";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * One redaction rule for every rendering of a secret.
 *
 * A secret that a command sends over the wire is legitimate; a secret PRINTED
 * into a terminal, a captured automation log or a saved trace file is a leak that
 * outlives the command. Rendering is therefore a boundary: the stored and
 * transmitted value stays intact, and everything a human or a log ever sees is
 * either a placeholder or a fingerprint.
 *
 * A fingerprint is the truncated SHA-256 of the value. It lets an operator check
 * that two configurations carry the same token, and that a rotation took effect,
 * without the value being recoverable from the transcript.
 */
export const REDACTED_PLACEHOLDER = "[redacted]" as const;

export type SecretRedactionMode = "placeholder" | "fingerprint";

export interface SecretRedactionOptions {
  /** `fingerprint` renders `[redacted:sha256:xxxxxxxxxxxx]`; `placeholder` renders `[redacted]`. */
  readonly mode?: SecretRedactionMode;
  /** Extra field names to treat as secret, in addition to the built-in rules. */
  readonly additionalSensitiveKeys?: readonly string[];
  /**
   * Also mask well-known token shapes ({@link SECRET_VALUE_PATTERNS}) wherever they appear in a
   * string, under any key and inside free text. Only the matched token is replaced; the rest of the
   * text stays readable.
   *
   * @default true
   */
  readonly scanValues?: boolean;
}

/** The class of a token shape, as {@link secretValueShape} names it. */
export type SecretShapeClass =
  | "private-key" | "openai-key" | "anthropic-key" | "github-token" | "stripe-key" | "aws-access-key-id" | "huggingface-token"
  | "slack-token" | "google-api-key" | "groq-key" | "xai-key" | "fireworks-key" | "together-key" | "bedrock-key" | "tavily-key"
  | "pinecone-key" | "e2b-key" | "daytona-key" | "json-web-token";

/** One named token shape: its class and the bounded pattern (a provider prefix plus a minimum body length and charset). */
interface SecretValueShape { readonly shape: SecretShapeClass; readonly pattern: RegExp }

/**
 * Token shapes masked inside any string value, whatever its key, each under the class a caller can name. High-confidence shapes
 * only (a provider prefix plus a long body, a JWT, a PEM private-key block), because a false positive hides text an operator
 * needs to read. {@link SECRET_VALUE_PATTERNS} is this table's patterns, so the masking and the classifier cannot drift.
 */
const SECRET_VALUE_SHAPES: readonly SecretValueShape[] = Object.freeze([
  // PEM private-key block, whole.
  { shape: "private-key", pattern: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY(?: BLOCK)?-----/ },
  // OpenAI / Anthropic style keys: sk-..., sk-proj-..., sk-ant-... (`secretValueShape` names an `sk-ant-` match anthropic-key).
  { shape: "openai-key", pattern: /\bsk-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_]{20,}\b/ },
  // GitHub tokens: ghp_, gho_, ghu_, ghs_, ghr_, and fine-grained github_pat_.
  { shape: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  // Stripe live and restricted keys and webhook secrets.
  { shape: "stripe-key", pattern: /\b(?:[sr]k_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})\b/ },
  // AWS access key ids.
  { shape: "aws-access-key-id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  // Hugging Face, Slack and Google API keys.
  { shape: "huggingface-token", pattern: /\bhf_[A-Za-z0-9]{30,}\b/ },
  { shape: "slack-token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
  { shape: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  // Keys of vendors Omega routes or integrates, by their documented prefixes: Groq, xAI, Fireworks (a body that is
  // not all lowercase, so a `fw_` identifier survives), Together, a Bedrock API key (bearer), Tavily, Pinecone,
  // E2B and Daytona. Unprefixed keys (Cohere, Brave, LiveKit) have no shape: pass their values instead.
  { shape: "groq-key", pattern: /\bgsk_[A-Za-z0-9]{40,}\b/ },
  { shape: "xai-key", pattern: /\bxai-[A-Za-z0-9]{40,}\b/ },
  { shape: "fireworks-key", pattern: /\bfw_(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{20,}\b/ },
  { shape: "together-key", pattern: /\btgp_v1_[A-Za-z0-9_-]{20,}/ },
  { shape: "bedrock-key", pattern: /\bABSK[A-Za-z0-9+/]{40,}={0,2}/ },
  { shape: "tavily-key", pattern: /\btvly-[A-Za-z0-9-]{20,}/ },
  { shape: "pinecone-key", pattern: /\bpcsk_[A-Za-z0-9_]{20,}/ },
  { shape: "e2b-key", pattern: /\be2b_[a-f0-9]{20,}\b/ },
  { shape: "daytona-key", pattern: /\bdtn_[a-f0-9]{20,}\b/ },
  // JSON Web Tokens: three base64url segments, the first two starting with an encoded `{"`.
  { shape: "json-web-token", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ }
]);

/**
 * Token shapes masked inside any string value, whatever its key: the patterns of the named shape table.
 *
 * The list is frozen and its patterns are not global, so `pattern.test(text)` is stateless and safe
 * to call from your own code; `redactSecretValuesInText` builds its own global copies.
 */
export const SECRET_VALUE_PATTERNS: readonly RegExp[] = Object.freeze(SECRET_VALUE_SHAPES.map(({ pattern }) => pattern));

/**
 * The class of the first token shape in `text`, or undefined when none matches. Each class is a bounded provider pattern (a prefix
 * plus a minimum body length and charset), so prose that only mentions a prefix (`sk-learn`, "the sk- prefix", `ghp_ tokens`)
 * is not a match. The answer is the class alone: it never carries any part of the matched text.
 *
 * @param text - Any text.
 * @returns The class of the first shape in the table's order that matches, or undefined.
 */
export function secretValueShape(text: string): SecretShapeClass | undefined {
  for (const { shape, pattern } of SECRET_VALUE_SHAPES) {
    const match = regExpExec(pattern, text);
    if (match === null) continue;
    return shape === "openai-key" && match[0].startsWith("sk-ant-") ? "anthropic-key" : shape;
  }
  return undefined;
}

/** Global copies of `SECRET_VALUE_PATTERNS` for `String.replace`, which resets their `lastIndex`. */
const GLOBAL_SECRET_VALUE_PATTERNS: readonly RegExp[] = SECRET_VALUE_PATTERNS.map(
  (pattern) => new RegExp(pattern.source, `${pattern.flags}g`)
);

/**
 * Replace every {@link SECRET_VALUE_PATTERNS} match in a string with the redaction marker.
 *
 * @param text - Any text.
 * @param mode - `placeholder` (default) or `fingerprint` of each matched token.
 * @returns The text with each token masked, or the same text when nothing matched.
 */
export function redactSecretValuesInText(text: string, mode: SecretRedactionMode = "placeholder"): string {
  let out = text;
  for (const pattern of GLOBAL_SECRET_VALUE_PATTERNS) {
    out = regExpReplace(out, pattern, (match) => redactedSecretMarker(match, mode));
  }
  return out;
}

/** Options for {@link isSensitiveSecretFieldName}. */
export interface SensitiveSecretFieldNameOptions {
  /**
   * Whether a name that contains "passphrase" counts (default true). The two environment-value collectors pass
   * false, so they collect exactly the variables they collected before "passphrase" joined this rule.
   */
  readonly passphrase?: boolean;
}

/**
 * Field names that carry secret material. Matching is on a normalized name so
 * `push_token`, `pushToken` and `PUSH-TOKEN` are all caught.
 */
export function isSensitiveSecretFieldName(
  key: string,
  additional: readonly string[] = [],
  options: SensitiveSecretFieldNameOptions = {}
): boolean {
  const normalized = normalizeFieldName(key);
  if (additional.some((candidate) => normalizeFieldName(candidate) === normalized)) {
    return true;
  }
  if (isSecretReferenceFieldName(key)) {
    return false;
  }
  return normalized.includes("secret")
    || normalized.includes("password")
    || (options.passphrase !== false && normalized.includes("passphrase"))
    || normalized.includes("token")
    || normalized.includes("apikey")
    || normalized.includes("credentialvalue")
    // `credentials` carries auth material; `credentialResolution` / `credentialRefs`
    // are evidence about a credential and must stay readable.
    || normalized === "credentials"
    || normalized === "authorization"
    || normalized === "proxyauthorization"
    || normalized === "cookie"
    || normalized === "setcookie" || normalized === "cookies" || isKeyMaterialName(normalized) || isCredentialNameByWords(key, normalized);
}

/**
 * Names that mention a secret without carrying one: `secretRef` points at a
 * secret, `credentialRefs` lists ids. Redacting these would destroy the audit
 * trail while protecting nothing.
 */
export function isSecretReferenceFieldName(key: string): boolean {
  const normalized = normalizeFieldName(key);
  return normalized.endsWith("ref")
    || normalized.endsWith("refs")
    || normalized === "secretresolution"
    || normalized === "secretresolutionevidence";
}

/** Truncated SHA-256 of a value, stable across processes. */
export function secretFingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
}

/** How a redacted value renders. */
export function redactedSecretMarker(value: JsonValue, mode: SecretRedactionMode): string {
  if (mode === "placeholder" || typeof value !== "string" || value.length === 0) {
    return REDACTED_PLACEHOLDER;
  }
  return `[redacted:sha256:${secretFingerprint(value)}]`;
}

/**
 * Redacts every sensitive field anywhere in a JSON value. Returns a new value.
 *
 * A scalar under a secret name is masked. Below a secret name, every string is masked at any depth, arrays and objects
 * keep their shape, and only fields that describe a credential or name its owner stay readable (`type`, `name`, `in`,
 * `scheme`, `username`, ..., and `secretRef`-style references): an A2A card's `securitySchemes: { apiKey: { type, name,
 * in } }` declares a scheme and stays readable, while `apiKeys: ["..."]` and `token: { value }` are masked. A pair held
 * as data (`{ name: "DB_PASSWORD", value }`, or a `["X-Api-Key", value]` item of a list) masks its value by its name.
 * A boolean is a verdict, never a credential, and a finite number under a token-count name (`maxTokens`, `input_tokens`)
 * is usage: both stay.
 */
export function redactSecretsInJsonValue(
  value: JsonValue,
  options: SecretRedactionOptions = {},
  key?: string
): JsonValue {
  return redactJsonTree(value, options, key, false);
}

/** A secret is a scalar. Containers are walked, never blanked. */
function isScalarLeaf(value: JsonValue): boolean {
  return value === null || typeof value !== "object";
}

/**
 * Renders a value the way `JSON.stringify` would before walking it, so a value
 * carrying its own serialization (a Date, or anything with `toJSON`) is not
 * flattened to `{}` by an `Object.entries` walk.
 */
function toJsonRepresentation(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const candidate = value as { toJSON?: () => JsonValue };
  return typeof candidate.toJSON === "function" ? candidate.toJSON() : value;
}

export function redactSecretsInJsonObject<T extends JsonObject | undefined>(
  value: T,
  options: SecretRedactionOptions = {}
): T {
  if (value === undefined) {
    return value;
  }
  return redactSecretsInJsonValue(value, options) as T;
}

/**
 * Redacts an arbitrary renderable payload. Values that are not JSON (undefined
 * members, class instances) are passed through structurally by the JSON round
 * trip the CLI performs anyway when it prints.
 */
export function redactSecretsForRendering<T>(value: T, options: SecretRedactionOptions = {}): T {
  return redactSecretsInJsonValue(value as unknown as JsonValue, options) as unknown as T;
}

function normalizeFieldName(key: string): string {
  return (fieldNameLetters ??= regExpReplacer(/[^A-Za-z0-9]/g, ""))(key).toLowerCase();
}

/** Credentials inside a URL (`scheme://user:pass@host`); {@link redactSecretsInText} applies it with {@link redactUrlUserinfo}. */
const URL_USERINFO_RULE = /([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi;

// Created on first use, not while this module evaluates: the own-fields import is at the end of this file
// (scripts/check-late-imports.mjs). Each tester is still made once, from the methods own-fields captured at load.
let urlSchemeCharTest: ((value: string) => boolean) | undefined;
let urlSchemeStartTest: ((value: string) => boolean) | undefined;
let whitespaceTest: ((value: string) => boolean) | undefined;
const isUrlSchemeChar = (value: string): boolean => (urlSchemeCharTest ??= regExpTester(/[a-z0-9+.-]/i))(value);
const isUrlSchemeStart = (value: string): boolean => (urlSchemeStartTest ??= regExpTester(/[a-z]/i))(value);
const isWhitespace = (value: string): boolean => (whitespaceTest ??= regExpTester(/\s/))(value);

/**
 * The same replacement as `text.replace(URL_USERINFO_RULE, "$1[redacted]@")`, in linear time. The regular expression
 * retries a long run of scheme characters from every position (about 1 s for 40,000 characters);
 * this finds each `://` and reads the scheme backwards from it and the userinfo forwards: the scheme starts at the
 * first letter of the run of scheme characters before `://` (not before the end of the previous match), and the
 * userinfo is the longest run of characters other than `/`, `@` and whitespace after it, which must be followed by `@`.
 */
function redactUrlUserinfo(text: string): string {
  let out = "";
  let kept = 0;
  for (let colon = text.indexOf("://"); colon !== -1; colon = text.indexOf("://", colon + 1)) {
    let start = colon;
    while (start > kept && isUrlSchemeChar(text[start - 1]!)) start -= 1;
    while (start < colon && !isUrlSchemeStart(text[start]!)) start += 1;
    if (start === colon) continue;
    let end = colon + 3;
    while (end < text.length && text[end] !== "/" && text[end] !== "@" && !isWhitespace(text[end]!)) end += 1;
    if (end === colon + 3 || text[end] !== "@") continue;
    out += `${text.slice(kept, colon + 3)}${REDACTED_PLACEHOLDER}@`;
    kept = end + 1;
    colon = end;
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/**
 * High-confidence secret shapes for FREE TEXT, where there is no field name to judge by: a key
 * pasted into a prompt, a bearer header echoed by a tool, credentials inside a URL or its query. Conservative
 * on purpose, so ordinary prose and code (`token: string`) survive.
 */
export const SECRET_TEXT_REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [URL_USERINFO_RULE, `$1${REDACTED_PLACEHOLDER}@`],
  [/(Authorization:\s*)(Bearer|Basic)\s+\S+/gi, `$1$2 ${REDACTED_PLACEHOLDER}`],
  [/(\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g, `$1${REDACTED_PLACEHOLDER}`],
  [/((?:api[_-]?key|secret|token|password|passwd|access[_-]?key|(?<![a-z])pass|_pwd?|(?:signing|encryption|master|hmac|app|license|store)[_-]?key)=)[^&\s"']+/gi, `$1${REDACTED_PLACEHOLDER}`],
  // A bare `key=` only as a URL query parameter (Google's `?key=AIza…`), so `key=value` in prose survives.
  [/([?&]key=)[^&\s"'#]+/gi, `$1${REDACTED_PLACEHOLDER}`],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED_PLACEHOLDER],
  [/\bhf_[A-Za-z0-9]{16,}\b/g, REDACTED_PLACEHOLDER],
  [/\bsk-[A-Za-z0-9][A-Za-z0-9_-]{16,}\b/g, REDACTED_PLACEHOLDER],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED_PLACEHOLDER],
  [/\b(?:[sr]k_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})\b/g, REDACTED_PLACEHOLDER],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED_PLACEHOLDER],
  [/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY(?: BLOCK)?-----/g, "[redacted private key]"],
  ...moreSecretTextRedactionRules()
];

/** A PEM private-key block's BEGIN and END lines, in the grammar of the block rule above. */
const PRIVATE_KEY_BEGIN = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY(?: BLOCK)?-----/g;
const PRIVATE_KEY_END = /-----END (?:[A-Z ]+ )?PRIVATE KEY(?: BLOCK)?-----/g;
const PRIVATE_KEY_MARKER = "[redacted private key]";
/** The length of a key-body window: a run of this many characters of a key body is masked wherever it appears. */
const KEY_BODY_WINDOW = 8;
/** At most this much of one block's body is read: longer than any standard PEM private key. */
const KEY_BODY_MAX_CHARS = 16_384;

/**
 * Every window of {@link KEY_BODY_WINDOW} characters of every private-key body in `text`. Each BEGIN line starts a
 * body, which runs to the first END line after it, the next BEGIN line, or {@link KEY_BODY_MAX_CHARS} characters,
 * whichever comes first, so a stray BEGIN line (with no END, or far from one) cannot hide a later key's body. The
 * bodies do not overlap and the END lines are found in one pass, so this is linear in `text`.
 */
function privateKeyBodyWindows(text: string): Set<string> {
  const windows = new Set<string>();
  if (!text.includes("PRIVATE KEY")) return windows;
  const begins: Array<readonly [number, number]> = [];
  PRIVATE_KEY_BEGIN.lastIndex = 0;
  for (let begin = regExpExec(PRIVATE_KEY_BEGIN, text); begin !== null; begin = regExpExec(PRIVATE_KEY_BEGIN, text)) {
    begins.push([begin.index, begin.index + begin[0].length]);
  }
  const ends: number[] = [];
  PRIVATE_KEY_END.lastIndex = 0;
  for (let end = regExpExec(PRIVATE_KEY_END, text); end !== null; end = regExpExec(PRIVATE_KEY_END, text)) ends.push(end.index);
  let nextEnd = 0;
  for (let index = 0; index < begins.length; index += 1) {
    const bodyStart = begins[index]![1];
    while (nextEnd < ends.length && ends[nextEnd]! < bodyStart) nextEnd += 1;
    const bodyEnd = Math.min(
      nextEnd < ends.length ? ends[nextEnd]! : text.length,
      index + 1 < begins.length ? begins[index + 1]![0] : text.length,
      bodyStart + KEY_BODY_MAX_CHARS
    );
    for (let at = bodyStart; at + KEY_BODY_WINDOW <= bodyEnd; at += 1) windows.add(text.slice(at, at + KEY_BODY_WINDOW));
  }
  return windows;
}

/**
 * `out` with every run of characters covered by a key-body window replaced by one `[redacted private key]`. It only
 * replaces text, so whatever `out` already masked stays masked. One pass over `out`.
 */
function sweepPrivateKeyBodies(out: string, windows: ReadonlySet<string>): string {
  if (windows.size === 0 || out.length < KEY_BODY_WINDOW) return out;
  let result = "";
  let kept = 0;
  let runEnd = -1;
  let runStart = -1;
  for (let at = 0; at + KEY_BODY_WINDOW <= out.length; at += 1) {
    if (!windows.has(out.slice(at, at + KEY_BODY_WINDOW))) continue;
    if (at > runEnd) {
      if (runStart !== -1) {
        result += out.slice(kept, runStart) + PRIVATE_KEY_MARKER;
        kept = runEnd;
      }
      runStart = at;
    }
    runEnd = at + KEY_BODY_WINDOW;
  }
  if (runStart === -1) return out;
  return result + out.slice(kept, runStart) + PRIVATE_KEY_MARKER + out.slice(runEnd);
}

/** `passphrase=` and its value, to the next space, quote, `&`, `;` or `,` (applied last by {@link redactSecretsInText}). */
const PASSPHRASE_ASSIGNMENT = /(passphrase=)[^&\s"';,]+/gi;

/** Options for {@link redactSecretsInText}. */
export interface SecretTextRedactionOptions {
  /**
   * Exact secret values to replace wherever they appear, such as the values of the process's own
   * credential variables. Values shorter than 8 characters are ignored so common words survive.
   */
  readonly values?: readonly string[];
}

/**
 * Redacts secrets inside free text: every exact value in `options.values`, then every shape in
 * {@link SECRET_TEXT_REDACTION_RULES}; last, any run of a private-key body found in the input that is still in the
 * result. Returns a new string; the input is unchanged.
 */
export function redactSecretsInText(text: string, options: SecretTextRedactionOptions = {}): string {
  let out = text;
  const values = [...new Set(ownField(options, "values") ?? [])]
    .filter((value) => value.length >= 8)
    .sort((a, b) => b.length - a.length);
  for (const value of values) {
    out = replaceLiteralSecret(out, value); // no String-separator Symbol.split/replace dispatch
  }
  for (const [pattern, replacement] of SECRET_TEXT_REDACTION_RULES) {
    out = pattern === URL_USERINFO_RULE ? redactUrlUserinfo(out) : regExpReplace(out, pattern, replacement);
  }
  // The shared token shapes (JWT, Slack, ASIA session keys, fine-grained GitHub tokens) the rules above lack.
  out = redactSecretValuesInText(out);
  out = redactBase64PrivateKeys(out);
  // Unprefixed credentials next to a secret-like name (`"client_secret": "..."`, `aws_secret_access_key = ...`),
  // and on a command line, after the name or flag and a space (`aws_secret_access_key <value>`, `--password <value>`).
  const named = [
    ...scanSecretsAndPii(out).filter((finding) => finding.detector === "secret.assigned-value"),
    ...commandLineSecretFindings(out)
  ];
  if (named.length > 0) {
    const byStart = new Map(named.flatMap((finding) => (finding.span === undefined ? [] : [[finding.span.start, finding] as const])));
    out = redactFindings(out, [...byStart.values()]);
  }
  // passphrase= runs LAST: everything the rules above mask (a PEM block, a generated value
  // after a name, a --password argument) is masked before it, so a passphrase value read too far can only mask more,
  // never hide a credential from those rules.
  out = regExpReplace(out, PASSPHRASE_ASSIGNMENT, `$1${REDACTED_PLACEHOLDER}`);
  // A private key the steps above leave visible (a name rule took its BEGIN line, a known
  // value overlapped it, or it has no END line) is masked by its body, found in the INPUT. This step only replaces
  // text, so it never unmasks what the steps above masked.
  return sweepPrivateKeyBodies(out, privateKeyBodyWindows(text));
}

/**
 * A secret-like name or flag, then spaces or tabs on the same line, then (looked ahead, not consumed, so
 * a value that is itself a name is scanned again) a value: the command-line form of an assignment.
 */
const COMMAND_LINE_SECRET = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])(-{0,2}[A-Za-z0-9_.-]*(?:secret|passw(?:or)?d|passwd|pwd|(?<![a-z])pass(?![a-z])|_pw(?![a-z])|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|(?:signing|encryption|master|hmac|app|session|license|store)[_-]?key|credential|tokens?(?![a-z])|_tokens?)[A-Za-z0-9_.-]*)([ \t]+)` +
    String.raw`(?=(["']?)([A-Za-z0-9+/_.~!@#$%^&*-]{8,}={0,2})\3(?![A-Za-z0-9+/_.~!@#$%^&*=-]))`,
  "gi"
);

/**
 * Unprefixed credentials on a command line: `aws configure set aws_secret_access_key <value>`, `--password
 * <value>`. Each candidate is judged by the same detector as `name=value`, so both forms agree on what a
 * secret looks like (a high-entropy value with a digit; not a path, a limit or a placeholder).
 */
function commandLineSecretFindings(text: string): GuardFinding[] {
  const findings: GuardFinding[] = [];
  for (const match of regExpMatchAll(text, COMMAND_LINE_SECRET)) {
    const [whole, name, , quote, value] = match;
    if (match.index === undefined || name === undefined || value === undefined) continue;
    const asAssignment = `${regExpReplace(name, /^-+/, "")}=${value}`;
    if (!scanSecretsAndPii(asAssignment).some((finding) => finding.detector === "secret.assigned-value")) continue;
    const start = match.index + whole.length + (quote ?? "").length;
    findings.push({ detector: "secret.assigned-value", class: "secret", span: { start, end: start + value.length }, redactedPreview: `…(${value.length} chars)` });
  }
  return findings;
}

// Through the RegExp.prototype methods captured at load (no-proto-reads regexp-decision). Imported last so the
// cited lines above keep their numbers.
import { regExpExec, regExpMatchAll, regExpReplace, regExpReplacer, regExpTester } from "./own-fields.js";


// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { ownField } from "./own-fields.js";

const literalApply = Reflect.apply;
const literalIndexOf = String.prototype.indexOf;
const literalSlice = String.prototype.slice;
/** Capturing split is insufficient: the separator's mutable Symbol.split would still be consulted. */
function replaceLiteralSecret(text: string, value: string): string {
  if (value.length === 0) return text;
  let out = "";
  let kept = 0;
  for (let at = literalApply(literalIndexOf, text, [value, kept]) as number; at !== -1;
    at = literalApply(literalIndexOf, text, [value, kept]) as number) {
    out += (literalApply(literalSlice, text, [kept, at]) as string) + REDACTED_PLACEHOLDER;
    kept = at + value.length;
  }
  return kept === 0 ? text : out + (literalApply(literalSlice, text, [kept]) as string);
}

let keyMaterialTest: ((value: string) => boolean) | undefined;
/**
 * Key material named by its use, on a normalized name: `privateKey`, `signing_key`, `ENCRYPTION_KEY`, `hmacKeyHex`. The
 * name ends at the key or its encoding, so a name that only points at a key (`publicKey`, `privateKeyId`,
 * `signingKeyPath`, `accessKeyId`) stays readable. Added at the end so the cited lines above keep their numbers.
 */
function isKeyMaterialName(normalized: string): boolean {
  keyMaterialTest ??= regExpTester(/(?:private|signing|encryption|decryption|access|session|master|hmac)keys?(?:pem|der|hex|b64|base64|bytes|jwk|value|data|material)?$/);
  return keyMaterialTest(normalized);
}

/**
 * Free-text rules added at the end so the cited lines above keep their numbers: header lines (`Cookie:`,
 * `Set-Cookie:`, `Authorization:` with any scheme or none), signed URLs (`sig=`, `X-Amz-Signature=`,
 * `X-Goog-Signature=`), webhook and bot URLs whose path is the credential, and the credential flags of `curl -u`,
 * `mysql -p`, `sshpass -p` and `redis-cli -a`.
 */
function moreSecretTextRedactionRules(): ReadonlyArray<readonly [RegExp, string]> {
  const masked = `$1${REDACTED_PLACEHOLDER}`;
  return [
    [/((?:^|['"])[ \t]*[<>]?[ \t]*(?:proxy-)?authorization:[ \t]*)([A-Za-z]{2,20}[ \t]+)?[^\s'"]+/gim, `$1$2${REDACTED_PLACEHOLDER}`],
    [/((?:^|['"])[ \t]*[<>]?[ \t]*(?:set-)?cookie:[ \t]*)[^\r\n'"]+/gim, masked],
    [/([?&](?:sig|signature|x-amz-signature|x-goog-signature)=)[^&\s"'#]+/gi, masked],
    [/(hooks\.slack\.com\/services\/[^/\s]+\/[^/\s]+\/)[^\s"'?#/]+/gi, masked],
    [/(discord(?:app)?\.com\/api\/webhooks\/\d+\/)[\w-]+/gi, masked],
    [/(api\.telegram\.org\/(?:file\/)?bot)\d+:[\w-]+/gi, masked],
    [/((?<!\S)(?:-u|--user)(?:[ \t]+|=)['"]?[^\s:'"]+:)[^\s'"]+/g, masked],
    [/(\b(?:mysql|mysqldump|mariadb|mysqladmin)\b[^\n]{0,256}?[ \t]-p)[^\s'"]+/g, masked],
    [/(\bsshpass[ \t]+-p[ \t]*)[^\s'"]+/g, masked],
    [/(\bredis-cli\b[^\n]{0,256}?[ \t]-a[ \t]+)[^\s'"]+/g, masked]
  ];
}

/** A base64 run that starts with the encoding of `-----BEGIN` (a kubeconfig `client-key-data`, a wrapped PEM). */
const BASE64_PEM = /\bLS0tLS1CRUdJTi[A-Za-z0-9+/]{16,}={0,2}/g;

/** `text` with every base64-wrapped private key masked whole; a wrapped certificate (public) stays. */
function redactBase64PrivateKeys(text: string): string {
  if (!text.includes("LS0tLS1CRUdJTi")) return text;
  return regExpReplace(text, BASE64_PEM, (run: string) =>
    Buffer.from(run, "base64").toString("latin1").includes("PRIVATE KEY") ? REDACTED_PLACEHOLDER : run);
}

/** Field names that describe a credential, its state or its owner rather than hold it: below a secret name they stay readable. */
const DESCRIPTIVE_FIELD_NAMES = new Set(["type", "in", "name", "location", "scheme", "bearerformat", "description", "title", "format", "user", "username", "kind", "label", "provider", "status", "state", "reason", "createdat", "updatedat", "expiresat"]);

/** The walk behind {@link redactSecretsInJsonValue}; `above` is true below a secret name. */
function redactJsonTree(value: JsonValue, options: SecretRedactionOptions, key: string | undefined, above: boolean): JsonValue {
  const mode = options.mode ?? "placeholder";
  const additional = options.additionalSensitiveKeys ?? [];
  const normalized = toJsonRepresentation(value);
  // The decoded auth user is personal data as a whole: its subtree is withheld, containers included.
  if (key !== undefined && isAuthUserFieldName(key)) return REDACTED_PLACEHOLDER;
  const named = key !== undefined && isSensitiveSecretFieldName(key, additional);
  if (isScalarLeaf(normalized)) {
    // A boolean is a verdict (`pass: true`, `auth: false`), never a credential; a token count is usage.
    if (named && typeof normalized !== "boolean" && !(typeof normalized === "number" && Number.isFinite(normalized) && isTokenCountFieldName(key!))) {
      return redactedSecretMarker(normalized, mode);
    }
    if (above && typeof normalized === "string" && !isReadableUnderSecret(key)) return redactedSecretMarker(normalized, mode);
    return typeof normalized === "string" && options.scanValues !== false ? redactSecretValuesInText(normalized, mode) : normalized;
  }
  // A descriptive name keeps only its own value readable; below it the secret name still holds, except under a reference.
  const secret = named || (above && !(key !== undefined && isSecretReferenceFieldName(key)));
  if (Array.isArray(normalized)) {
    return normalized.map((item) => {
      const pair = secretPairName(item, additional);
      if (pair === undefined || pair.slot !== 1) return redactJsonTree(item, options, undefined, secret);
      const [name, inner] = toJsonRepresentation(item) as JsonValue[];
      return [redactJsonTree(name!, options, undefined, secret), redactJsonTree(inner!, options, pair.name, secret)];
    });
  }
  const pair = secretPairName(normalized, additional);
  return Object.fromEntries(Object.entries(normalized as JsonObject).map(([itemKey, itemValue]) => [
    itemKey,
    redactJsonTree(itemValue as JsonValue, options, pair !== undefined && pair.slot === itemKey ? pair.name : itemKey, secret)
  ])) as JsonObject;
}

function isReadableUnderSecret(key: string | undefined): boolean {
  return key !== undefined && (DESCRIPTIVE_FIELD_NAMES.has(normalizeFieldName(key)) || isSecretReferenceFieldName(key));
}

let tokenCountTest: ((value: string) => boolean) | undefined;
/** A count of model tokens (`maxTokens`, `input_tokens`, `tokenBudget`): a finite number under it is usage. */
function isTokenCountFieldName(key: string): boolean {
  tokenCountTest ??= regExpTester(/tokens|token(?:count|budget|limit|usage|used|total)/);
  return tokenCountTest(normalizeFieldName(key));
}

/** A key/value pair held as data, whose name is a secret name: its name and where its value is. */
export interface SecretPair {
  readonly name: string;
  readonly slot: "value" | "val" | 1;
}

/**
 * The pair `value` holds as data when its name is a secret name ({@link isSensitiveSecretFieldName}), else undefined.
 * A pair is an object with a string `name`, `key` or `header` member and a `value` or `val` member (an env list
 * `[{ name: "DB_PASSWORD", value }]`, a HAR header), or a two-item array whose first item is a string (a header tuple
 * `["X-Api-Key", value]`). Walkers consult the array form only for an ITEM of a list, so `required: ["password",
 * "email"]` is not read as a pair.
 */
export function secretPairName(value: unknown, additional: readonly string[] = []): SecretPair | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    const name: unknown = value.length === 2 ? value[0] : undefined;
    return typeof name === "string" && isSensitiveSecretFieldName(name, additional) ? { name, slot: 1 } : undefined;
  }
  const slot = Object.hasOwn(value, "value") ? "value" : Object.hasOwn(value, "val") ? "val" : undefined;
  if (slot === undefined) return undefined;
  for (const field of ["name", "key", "header"]) {
    const name = ownField(value, field);
    if (typeof name === "string") return isSensitiveSecretFieldName(name, additional) ? { name, slot } : undefined;
  }
  return undefined;
}

let fieldNameLetters: ((value: string) => string) | undefined;
let nameWordTest: ((value: string) => boolean) | undefined;
let wordRuleTest: ((value: string) => boolean) | undefined;
let envStyleTest: ((value: string) => boolean) | undefined;
/** Words that make a `*_KEY` name a credential: `X-Auth-Key`, `ocp-apim-subscription-key`, `OMEGA_STORE_KEY`. */
const KEY_OWNER_WORDS = new Set(["auth", "access", "secret", "subscription", "functions", "master", "app", "store", "signing", "encryption", "decryption", "private", "session", "hmac", "license", "webhook"]);
const CREDENTIAL_EXACT_NAMES = new Set(["auth", "bearer", "credential"]);

/**
 * Credential names the substring rule misses: `passwd`, `auth`, `bearer`, `credential`, names that end in
 * `authorization`, `cookie(s)`, `credential` or `keydata`, with or without a trailing `header(s)`
 * (`http.request.header.authorization`, `authorizationHeader`, `sessionCookie`, `client-key-data`), and by the name's last word `pass`, `pwd`, `pw` or `auth` (`DB_PASS`, `mysqlPwd`, `X-Auth`) or a `key` that a
 * credential word owns (`X-Auth-Key`, `OMEGA_STORE_KEY`), or any upper-case env name ending `_KEY` that is not public.
 * The shell's own `PWD` and `OLDPWD` hold the working directory and stay readable.
 */
function isCredentialNameByWords(key: string, normalized: string): boolean {
  wordRuleTest ??= regExpTester(/pass|pw|key|auth|bearer|credential|cookie/);
  if (!wordRuleTest(normalized) || key === "PWD" || key === "OLDPWD") return false;
  if (normalized.includes("passwd") || normalized.includes("authkey") || CREDENTIAL_EXACT_NAMES.has(normalized)) return true;
  const unheaded = regExpReplace(normalized, /headers?$/, "");
  if (["authorization", "cookie", "cookies", "credential", "keydata"].some((end) => unheaded.endsWith(end))) return true;
  nameWordTest ??= regExpTester(/[A-Za-z]/);
  if (!nameWordTest(key)) return false;
  const words = regExpMatchAll(regExpReplace(key, /([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase(), /[a-z0-9]+/g).map((match) => match[0]);
  const last = words[words.length - 1];
  if (last === "pass" || last === "pwd" || last === "pw" || last === "auth") return true;
  if ((last !== "key" && last !== "keys") || words.length < 2 || words.includes("public")) return false;
  envStyleTest ??= regExpTester(/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/);
  return words.slice(0, -1).some((word) => KEY_OWNER_WORDS.has(word)) || envStyleTest(key);
}
