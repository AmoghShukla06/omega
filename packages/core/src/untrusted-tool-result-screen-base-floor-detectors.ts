/**
 * FROZEN: the secret detectors of c24b2111 (packages/memory/src/guards/secret-scan.ts at commit c24b2111, tree
 * 7f94538c), which the frozen read in untrusted-tool-result-screen-base-floor.ts runs. Internal to `@omega/core`: not
 * exported from the package index.
 *
 * Why they are frozen. The frozen read is the c24b2111 side of the floor of the injection screen's secret read, so it
 * must return the spans c24b2111 returned. Bound to the live `@omega/memory` detectors, it moved whenever those
 * detectors changed, and a floor must not move. It runs this copy instead: a later change to the live detectors leaves
 * the floor where it is. untrusted-tool-result-screen-base-floor.test.ts holds the read, and so this copy, to the spans
 * c24b2111's own build returned (the committed fixture). Do not edit the code below: a change to it is a change to the
 * floor of the screen.
 *
 * What is copied. The secret detectors of c24b2111's `SECRET_AND_PII_DETECTORS`, in its order (its second
 * `secret.stripe-key` entry included), the helpers they call and its `scanSecretsAndPii`, as c24b2111 wrote them, with
 * these changes only:
 *  - its three PII detectors (`pii.email`, `pii.phone-e164`, `pii.credit-card`, the last in the list) are left out, with
 *    `luhnValid`, and so is `redactFindings`: the frozen read uses a finding of a window's scan only when its class is
 *    `secret`, and from a re-read only the end of a finding whose detector is that of a secret finding it cut, so a PII
 *    finding changes nothing it returns;
 *  - `SECRET_AND_PII_DETECTORS` is {@link BASE_FLOOR_DETECTORS}, `scanSecretsAndPii` is {@link scanBaseFloorDetectors},
 *    and `redactedPreviewOf` is not exported; the doc comments of those two are reworded to say so;
 *  - the imports are at the top: the guard types from `@omega/memory/guards` (types only), and `regExpMatchAll` and
 *    `regExpTester` from this package's own-fields.ts, which runs a pattern through the RegExp methods captured at load
 *    as the helpers c24b2111's file imported from packages/memory/src/internal/own-fields.ts did;
 *  - the layout is the repository formatter's (Biome, biome.json).
 *
 * Why `regExpMatchAll` and `regExpTester` are not copied. They hold no detection rule: each answers what
 * `String.prototype.matchAll` and `RegExp.prototype.test` answer on a clean `RegExp.prototype`, and
 * own-fields-captured-scan.test.ts holds them to that, so a change to them that moved a span here fails that test too.
 * They are also the tamper guard of every secret scan (the RegExp methods captured at load), kept as one byte-identical
 * own-fields.ts per package (scripts/check-no-proto-reads.test.mjs): a copy here would sit outside that check and miss
 * a later fix to the guard. The patterns, thresholds and logic below are the detection rules: they are what is frozen.
 */
import type { GuardDetector, GuardFinding } from "@omega/memory/guards";
import { regExpMatchAll, regExpTester } from "./own-fields.js";

/** How many leading characters of a match a preview may reveal. */
const PREVIEW_PREFIX = 4;
/** Matches shorter than this reveal no prefix at all (too much of the value would leak). */
const MIN_LENGTH_FOR_PREFIX = 9;

/** Build the safe preview for a matched value: short prefix + length, never the full value. */
function redactedPreviewOf(value: string): string {
  if (value.length < MIN_LENGTH_FOR_PREFIX) {
    return `…(${value.length} chars)`;
  }
  return `${value.slice(0, PREVIEW_PREFIX)}…(${value.length} chars)`;
}

/** Build a detector from a regex whose every match is a finding. */
function regexDetector(id: string, klass: "secret" | "pii", pattern: RegExp): GuardDetector {
  return {
    id,
    class: klass,
    scan(text: string): readonly GuardFinding[] {
      const findings: GuardFinding[] = [];
      // regExpMatchAll matches on its own copy of the pattern, made through the getters captured at load.
      for (const match of regExpMatchAll(text, pattern)) {
        const value = match[0];
        if (match.index === undefined || value.length === 0) {
          continue;
        }
        findings.push({
          detector: id,
          class: klass,
          span: { start: match.index, end: match.index + value.length },
          redactedPreview: redactedPreviewOf(value),
        });
      }
      return findings;
    },
  };
}

/**
 * PEM private-key detector: matches the whole armored block when the END marker is present,
 * otherwise from BEGIN to end-of-input, so redaction always covers the key material.
 */
const pemPrivateKeyDetector: GuardDetector = {
  id: "secret.pem-private-key",
  class: "secret",
  scan(text: string): readonly GuardFinding[] {
    const findings: GuardFinding[] = [];
    const pattern =
      /-----BEGIN ([A-Z ]*)PRIVATE KEY-----(?:[\s\S]*?-----END \1PRIVATE KEY-----|[\s\S]*$)/g;
    for (const match of regExpMatchAll(text, pattern)) {
      if (match.index === undefined) {
        continue;
      }
      findings.push({
        detector: "secret.pem-private-key",
        class: "secret",
        span: { start: match.index, end: match.index + match[0].length },
        redactedPreview: `-----BEGIN ${match[1] ?? ""}PRIVATE KEY…(${match[0].length} chars)`,
      });
    }
    return findings;
  },
};

/** Names whose value is a credential: `secret`, `token`, `password`, `api key`, `access key`, ... (not `max_tokens`). */
const SECRET_NAME = String.raw`[A-Za-z0-9_.-]{0,128}(?:secret|passw(?:or)?d|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|credential|tokens?(?![a-z])|_tokens?)[A-Za-z0-9_.-]{0,128}`;
const ASSIGNED_VALUE = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])(${SECRET_NAME})(["']?\s*[:=]\s*["']?)([A-Za-z0-9+/_.~!@#$%^&*-]{8,}={0,2})`,
  "gi",
);
const PLACEHOLDER =
  /^(?:changeme|change[-_]me|example|your[-_.]|<|\$|process\.|env\.|null|none|true|false|string|undefined|xxxx|\*{4}|redacted)/i;

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** A value that looks generated: a digit or symbol plus mixed classes and enough entropy; never a plain word or call. */
function looksLikeSecretValue(value: string, passwordName: boolean): boolean {
  const words = splitOnNameSeparators(value);
  if (
    isMemberAccess(value) ||
    (words.length >= 3 && words.filter((w) => isShortWord(w)).length * 3 >= words.length * 2)
  ) {
    return false; // member access (`cfg.accessKeyId`) or a hyphenated phrase (`Choose-a-strong-password`), not a generated value
  }
  if (isPlaceholder(value) || hasBracket(value) || isWordChain(value) || !hasDigit(value)) {
    return false;
  }
  const classes = [hasLower, hasUpper, hasDigit, hasSymbol].filter((has) => has(value)).length;
  if (value.length >= 20) {
    return shannonEntropy(value) >= 3.3 && classes >= 2;
  }
  if (value.length >= 12) {
    return shannonEntropy(value) >= 3.0 && classes >= 2;
  }
  return passwordName && classes >= 3 && shannonEntropy(value) >= 2.8;
}

/**
 * Unprefixed credentials: a high-entropy value assigned to a secret-like name (`aws_secret_access_key = ...`,
 * `"client_secret": "..."`, `GITLAB_TOKEN=...`, `password: ...`) in env, ini, YAML, JSON or key=value text.
 * Only the value is flagged; the name stays so the line still reads. Values must mix character classes,
 * include a digit and clear an entropy floor, so prose, placeholders, env references and type names pass.
 */
const assignedSecretDetector: GuardDetector = {
  id: "secret.assigned-value",
  class: "secret",
  scan(text: string): readonly GuardFinding[] {
    const findings: GuardFinding[] = [];
    for (const match of regExpMatchAll(text, ASSIGNED_VALUE)) {
      const [whole, name, separator, value] = match;
      if (
        match.index === undefined ||
        name === undefined ||
        separator === undefined ||
        value === undefined
      ) {
        continue;
      }
      if (endsWithIdentifierWord(name) && !endsWithSecretWord(name)) {
        continue; // a config identifier next to a secret-like word (`secretName`, `credential_path`), not the secret
      }
      if (text[match.index + whole.length] === "(") {
        continue; // a call such as `secret: base64FromString(credential)`
      }
      if (!looksLikeSecretValue(value, isPasswordName(name))) {
        continue;
      }
      const start = match.index + whole.length - value.length;
      findings.push({
        detector: "secret.assigned-value",
        class: "secret",
        span: { start, end: start + value.length },
        redactedPreview: `…(${value.length} chars)`,
      });
    }
    return findings;
  },
};

/** An AWS access key id (long-lived `AKIA`, temporary `ASIA`). */
const AWS_ACCESS_KEY_ID = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
/**
 * An AWS secret access key: exactly 40 characters of `[A-Za-z0-9/+=]`, not part of a longer run. Only the first character
 * is tested against its left neighbour, so a long run is read once.
 */
const AWS_SECRET_RUN = /(?<![A-Za-z0-9/+_-])[A-Za-z0-9/+][A-Za-z0-9/+=]{39}(?![A-Za-z0-9/+=_-])/g;
/**
 * A key name (`secret`, `secret_access_key`, `aws_secret_access_key`, `SecretAccessKey`, `secret access key`, any case), an
 * optional quote (a backslash may come before it, as in JSON inside a JSON string), a separator (`=`, `:` or white space, up to 16
 * characters each side) and an optional quote, then the run. The run does not start with `=`, so a 39-character value after `secret=` is
 * not read as a run that takes the separator.
 * Every quantifier is bounded, so the scan stays linear in the text.
 */
const AWS_SECRET_AFTER_NAME =
  /secret(?:[_ -]?access)?(?:[_ -]?key)?(?=\\?["'\s:=])(?:\\?["'])?\s{0,16}[:=]?\s{0,16}(?:\\?["'])?([A-Za-z0-9/+][A-Za-z0-9/+=]{39})(?![A-Za-z0-9/+=_-])/gi;
const AWS_SECRET_LENGTH = 40;

/**
 * AWS secret access keys. A 40-character run is flagged only with context, not alone (a bare run is also a sha1, a git
 * sha or base64 data): (1) after a key name on the same line or the line break after it, or (2) anywhere after an access
 * key id in the same text (the record rule, which counts a run on the line after the key id). A match is one token of
 * run characters, so a line break does not join two tokens, and a second pair after a space, a newline or a no-break space is
 * found on its own. The value is flagged and the name stays, as the assigned-value detector does.
 */
const awsSecretAccessKeyDetector: GuardDetector = {
  id: "secret.aws-secret-access-key",
  class: "secret",
  scan(text: string): readonly GuardFinding[] {
    const starts = new Set<number>();
    for (const match of regExpMatchAll(text, AWS_SECRET_AFTER_NAME)) {
      starts.add(match.index + match[0].length - AWS_SECRET_LENGTH);
    }
    const firstKeyId = regExpMatchAll(text, AWS_ACCESS_KEY_ID)[0];
    if (firstKeyId !== undefined) {
      const after = firstKeyId.index + firstKeyId[0].length;
      for (const match of regExpMatchAll(text, AWS_SECRET_RUN)) {
        if (match.index >= after) {
          starts.add(match.index);
        }
      }
    }
    return [...starts]
      .sort((a, b) => a - b)
      .map((start) => ({
        detector: "secret.aws-secret-access-key",
        class: "secret" as const,
        span: { start, end: start + AWS_SECRET_LENGTH },
        redactedPreview: `…(${AWS_SECRET_LENGTH} chars)`,
      }));
  },
};

/**
 * c24b2111's built-in detector set without its PII detectors (see the header). Ordered secrets-first so overlapping spans
 * (e.g. a basic-auth URL whose credentials also look like an email) are attributed to the secret class.
 */
export const BASE_FLOOR_DETECTORS: readonly GuardDetector[] = [
  // AWS access key ids: AKIA (long-lived) / ASIA (temporary).
  regexDetector("secret.aws-access-key-id", "secret", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g),
  // The 40-character secret access key that goes with it (after a key id or a key name, not alone).
  awsSecretAccessKeyDetector,
  // Google API keys.
  regexDetector("secret.gcp-api-key", "secret", /\bAIza[0-9A-Za-z_-]{35}\b/g),
  // GitHub classic (ghp_/gho_/ghu_/ghs_/ghr_) and fine-grained (github_pat_) tokens.
  regexDetector(
    "secret.github-token",
    "secret",
    /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g,
  ),
  // Stripe live and restricted API keys and webhook signing secrets.
  regexDetector(
    "secret.stripe-key",
    "secret",
    /\b(?:[sr]k_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})\b/g,
  ),
  // Slack bot/app/legacy tokens.
  regexDetector("secret.slack-token", "secret", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g),
  // Anthropic keys (sk-ant-...), labelled apart from OpenAI's.
  regexDetector("secret.anthropic-key", "secret", /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g),
  // OpenAI-style keys (sk-..., incl. sk-proj-...). Conservative: prefers a false flag over a leak.
  regexDetector(
    "secret.openai-key",
    "secret",
    /\bsk-(?!ant-[A-Za-z0-9_-]{16})[A-Za-z0-9_-]{20,}\b/g,
  ),
  // Other model and platform vendors' keys: Groq, xAI, Stripe live/restricted keys and Hugging Face tokens.
  regexDetector("secret.groq-key", "secret", /\bgsk_[A-Za-z0-9]{20,}\b/g),
  regexDetector("secret.xai-key", "secret", /\bxai-[A-Za-z0-9]{20,}\b/g),
  regexDetector("secret.stripe-key", "secret", /\b[sr]k_live_[A-Za-z0-9]{16,}\b/g),
  regexDetector("secret.huggingface-token", "secret", /\bhf_[A-Za-z0-9]{30,}\b/g),
  pemPrivateKeyDetector,
  assignedSecretDetector,
  // JWTs: three base64url segments, the first starting with `eyJ` (base64 of `{"`).
  regexDetector(
    "secret.jwt",
    "secret",
    /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
  ),
  // Credentials embedded in URLs: scheme://user:password@host...
  regexDetector(
    "secret.basic-auth-url",
    "secret",
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s"']+/gi,
  ),
];

/**
 * c24b2111's `scanSecretsAndPii` over {@link BASE_FLOOR_DETECTORS}: every detector's findings, in list order. Pure; no
 * network, no model.
 */
export function scanBaseFloorDetectors(text: string): readonly GuardFinding[] {
  const findings: GuardFinding[] = [];
  for (const detector of BASE_FLOOR_DETECTORS) {
    findings.push(...detector.scan(text));
  }
  return findings;
}

/** `value.split(/[-_.]/)` with no RegExp: the parts between each `-`, `_` and `.`. */
function splitOnNameSeparators(value: string): string[] {
  const words: string[] = [];
  let start = 0;
  for (let at = 0; at < value.length; at += 1) {
    if (value[at] === "-" || value[at] === "_" || value[at] === ".") {
      words.push(value.slice(start, at));
      start = at + 1;
    }
  }
  words.push(value.slice(start));
  return words;
}

// The per-value checks of the assigned-value detector, each built once through the methods captured at load. A copy per call
// made a 1 MB text of short assignments cost more than a second.
const isMemberAccess = regExpTester(/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/);
const isShortWord = regExpTester(/^[a-z]{1,10}$/i);
const isPlaceholder = regExpTester(PLACEHOLDER);
const hasBracket = regExpTester(/[(){}]/);
const isWordChain = regExpTester(/^[a-z]+(?:[-_.][a-z]+)+$/i);
const hasLower = regExpTester(/[a-z]/);
const hasUpper = regExpTester(/[A-Z]/);
const hasDigit = regExpTester(/\d/);
const hasSymbol = regExpTester(/[^A-Za-z0-9]/);
const endsWithIdentifierWord = regExpTester(/(?:name|id|path|file|ref|arn|url|limit)$/i);
const endsWithSecretWord = regExpTester(/(?:secret|token|key|password)$/i);
const isPasswordName = regExpTester(/passw|pwd/i);
