import { regExpExec, regExpMatchAll, regExpReplace } from "../own-fields.js";
import { credentialAssignmentIsProse } from "./credential-assignment-context.js";
import { credentialValueMustBeHidden, looksLikeSecretValue } from "./credential-value.js";
import { countAddedRedactionSpans } from "./terminal-text-sanitizer.js";

interface RedactionRule {
  readonly name: string;
  readonly pattern: RegExp;
  readonly replace: string;
  /** When set, a match is kept verbatim unless the VALUE itself must be hidden. */
  readonly valueGated?: boolean;
}

const WHITE_SPACE = String.raw`[^\S\r\n]`;
const GAP = `${WHITE_SPACE}*`;
/** A name that says it holds a credential. */
const NAME = String.raw`[\w-]*(?:api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential)[\w-]*`;
/** A value that is itself such a name with a value after it (`a_secret: b_token: <value>`) is read as the name it is. */
const NO_NAME = String.raw`(?!${NAME}[:=]${WHITE_SPACE}+(?!${NAME}${GAP}[:=])(?:\\{1,7}["'])?[^\s,}{\\])`;
const NAME_ENDS = String.raw`\\{0,7}["']?${GAP}[:=]`;
/** A value ends at a written line break (`\n`), or at a mark such as `&`, when such a name with its own value follows. */
const NO_NEXT_NAME = String.raw`(?!(?:\\{1,7}[nrt]|\\{1,7}u0026|[&?|;])(?=[\w-]+${NAME_ENDS})${NAME}${NAME_ENDS})`;

/** The quote that ends a string in JSON, also when it is spelled `\u0022`, by the mark and the value that follow it. */
const STRING_ENDS = String.raw`\\{0,7}"(?:[\]}]+(?:[\s,"\\]|$)|[,:](?:[\s"\\[{]|-?\d|true|false|null|$))|\\{1,7}u0022[\]},:]`;

const CREDENTIAL_REDACTION_RULES: readonly RedactionRule[] = [
  {
    name: "bearer-token",
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi,
    replace: "Bearer [redacted]",
  },
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replace: "[redacted-jwt]",
  },
  {
    // OpenAI/Anthropic, GitHub, Slack, AWS access-key, Google API/OAuth prefixes.
    name: "known-key-prefix",
    pattern:
      /\b(?:sk-(?:ant|proj|svcacct|or-v1)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]+)\b/g,
    replace: "[redacted-key]",
  },
  {
    // `token=…`, `api_key: "…"`, `"client_secret":"…"`, `PASSWORD=…` — redact the VALUE, keep the key.
    // M10K-011 — exclude backtick `` so inline Markdown code fences are never eaten.
    name: "credential-assignment",
    valueGated: true,
    pattern: new RegExp(
      String.raw`(?<![\w-])(?=[\w-]+["']?${GAP}[:=]${GAP}["']?[^\s"'${"`"},}{])-*(${NAME})["']?${GAP}[:=]${GAP}["']?${NO_NAME}(?:${NO_NEXT_NAME}[^\s"'${"`"},}{])+`,
      "gi",
    ),
    replace: "$1=[redacted]",
  },
  {
    // The same assignment after a tool result or argv has been JSON-stringified.
    name: "escaped-credential-assignment",
    valueGated: true,
    pattern: new RegExp(
      String.raw`(?<![\w-])(?=[\w-]+\\{0,7}["']?${GAP}[:=]${GAP}\\{0,7}["']?[^\s\\"'${"`"},}{])-*(${NAME})\\{0,7}["']?${GAP}[:=]${GAP}\\{0,7}["']?${NO_NAME}(?:${NO_NEXT_NAME}[^\s\\"'${"`"},}{])+`,
      "gi",
    ),
    replace: "$1=[redacted]",
  },
  {
    // Command receipts frequently preserve argv (--api-key VALUE) instead of key/value syntax.
    // The value ends where the string that holds the command ends.
    name: "credential-argument",
    valueGated: true,
    pattern: new RegExp(
      String.raw`(?<![\w-])(?=-[\w-]*${WHITE_SPACE}+\S)(--?${NAME}${WHITE_SPACE}+)(?:(?!${STRING_ENDS})${NO_NEXT_NAME}\S)+`,
      "gi",
    ),
    replace: "$1[redacted]",
  },
];

const HOME_PATH_REDACTION_RULES: readonly RedactionRule[] = [
  { name: "home-path-unix", pattern: /(?:\/Users\/|\/home\/)[^/\s:"']+/g, replace: "~" },
  { name: "home-path-windows", pattern: /[A-Za-z]:\\Users\\[^\\/\s:"']+/g, replace: "~" },
];

/**
 * Ordered free-text redaction rules shared by local diagnostics and feedback exports.
 * Kept in a zero-side-effect leaf module (no config/disk/runtime imports) so lightweight guards load cleanly.
 */
const REDACTION_RULES: readonly RedactionRule[] = [
  ...CREDENTIAL_REDACTION_RULES,
  ...HOME_PATH_REDACTION_RULES,
];

/** The human-readable names of the redaction rules (for the export's redaction receipt). */
export const REDACTION_RULE_NAMES: readonly string[] = REDACTION_RULES.map((rule) => rule.name);

const SEPARATED_ASSIGNMENT_PREFIX_RE = /^\\{0,7}["']?[^\S\r\n]*[:=][^\S\r\n]*\\{0,7}["']?/u;

/** A value that stands next to a credential's name, and has to be hidden: where it is, and what a mask of it reads. */
interface NamedValue {
  readonly start: number;
  readonly end: number;
  /** The text from the name to the end of the value, masked. */
  readonly masked: string;
}

/** The value `rule` found next to the name `key` in `whole`, undefined when it may stay. `match` stands at `offset`. */
function namedValue(
  rule: RedactionRule,
  match: string,
  key: string,
  offset: number,
  whole: string,
): NamedValue | undefined {
  const keyStart = offset + match.indexOf(key);
  const keyEnd = keyStart + key.length;
  const matchEnd = offset + match.length;
  const separatorAndValue = whole.slice(keyEnd, matchEnd);
  // OCI/Docker image refs precede the repo segment with `/` and attach a tag/digest with `:`.
  if (keyStart > 0 && whole[keyStart - 1] === "/" && separatorAndValue.startsWith(":"))
    return undefined;
  const value = regExpReplace(separatorAndValue, SEPARATED_ASSIGNMENT_PREFIX_RE, "");
  if (!credentialValueMustBeHidden(value)) return undefined;
  const prose = credentialAssignmentIsProse({
    before: whole.slice(Math.max(0, keyStart - 8), keyStart), // the word that runs into the name: its end is enough
    separatorAndValue,
    after: whole.slice(matchEnd),
  });
  if (prose && !looksLikeSecretValue(value)) return undefined;
  const start = matchEnd - value.length;
  // The quote that ends the value stays: the backslashes before it, or all of it when JSON spells it `\u0022`.
  let end = start + regExpReplace(value, SPELLED_QUOTE_RE, "").length;
  // An argument's value reads through quotes: the only one, at its end, ends the string that the command is written in.
  if (rule.name === "credential-argument" && regExpExec(LAST_QUOTE_RE, value) !== null) end -= 1;
  if (isQuote(whole[end])) while (end > start && whole[end - 1] === "\\") end -= 1;
  if (end === start) return undefined;
  const marker = rule.replace.slice(rule.replace.indexOf("$1") + 2);
  const member = regExpExec(MEMBER_NAME_END_RE, separatorAndValue);
  if (member === null || rule.name === "credential-argument")
    return { start, end, masked: `${key}${marker}` };
  // A member of a JSON document keeps its marks, so the document still parses: a value without quotes gets the name's.
  const bare = !isQuote(whole[start - 1]);
  const opened = bare
    ? whole.slice(start, end).length - trimmedOf(whole.slice(start, end)).length
    : 0;
  const quote = bare ? member[0] : "";
  return {
    start,
    end,
    masked: `${whole.slice(keyStart, start + opened)}${quote}[redacted]${quote}`,
  };
}

/** The quote that ends a name in quotes, with the backslash that escapes it. */
const MEMBER_NAME_END_RE = /^\\{0,7}["']/u;
const OPENING_BRACKETS_RE = /^\[+/u;
/** A quote that JSON spells as an escape, where a string ends. */
const SPELLED_QUOTE_RE = /\\{1,7}u0022\]*$/u;
const LAST_QUOTE_RE = /^[^"']*["']$/u;
const trimmedOf = (value: string): string => regExpReplace(value, OPENING_BRACKETS_RE, "");
const isQuote = (char: string | undefined): boolean => char === '"' || char === "'";

function applyRedactionRules(text: string, rules: readonly RedactionRule[]): string {
  let out = text;
  for (const rule of rules) {
    out =
      rule.valueGated !== true
        ? regExpReplace(out, rule.pattern, rule.replace)
        : regExpReplace(
            out,
            rule.pattern,
            (match: string, key: string, offset: number, whole: string) => {
              const value = namedValue(rule, match, key, offset, whole);
              return value === undefined
                ? match
                : match.slice(0, match.indexOf(key)) +
                    value.masked +
                    whole.slice(value.end, offset + match.length);
            },
          );
  }
  return out;
}

/**
 * Where the credentials stand that {@link redactSensitiveText} masks in `text`, for a caller that masks them together with
 * what other rules find: rules that run one after another can take the name that a later one needs.
 */
export function credentialSpans(text: string): Array<readonly [start: number, end: number]> {
  return CREDENTIAL_REDACTION_RULES.flatMap((rule) =>
    regExpMatchAll(text, rule.pattern).flatMap((match) => {
      const { 0: whole, 1: name = "", index } = match;
      if (rule.valueGated !== true) return [[index + name.length, index + whole.length] as const];
      const value = namedValue(rule, whole, name, index, text);
      return value === undefined ? [] : [[value.start, value.end] as const];
    }),
  );
}

/**
 * Strip credentials and home-path usernames from one free-text field. Deterministic and pure — the
 * one place redaction is defined for the ledger recorder and feedback-pack export.
 */
export function redactSensitiveText(text: string): string {
  return applyRedactionRules(text, REDACTION_RULES);
}

const URL_USERINFO_REDACT_RE = /\b([a-z][a-z0-9+.-]*):\/\/[^\s/@:]+:[^\s/@]+@/gi;
const SENSITIVE_LOCAL_PATH_REDACT_RE =
  /(?:~|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/(?:\.?(?:aws|config|credentials)|\.omega\/[^\s:]+|\.config\/[^\s:]+|\.ssh\/[^\s:]+)/g;

/** Non-approval screen redaction: credentials, home paths, URL userinfo, and sensitive local paths. */
export function redactVisibleCredentialAndPathText(value: string): string {
  return regExpReplace(
    regExpReplace(redactSensitiveText(value), URL_USERINFO_REDACT_RE, "$1://[redacted]@"),
    SENSITIVE_LOCAL_PATH_REDACT_RE,
    "[redacted-local-path]",
  );
}

/** Approval-card redaction: mask credential values and URL userinfo only, never target/home paths. */
export function redactApprovalVisibleText(value: string): string {
  return regExpReplace(
    applyRedactionRules(value, CREDENTIAL_REDACTION_RULES),
    URL_USERINFO_REDACT_RE,
    "$1://[redacted]@",
  );
}

/** Redact `value` for approval-card display and return how many spans were newly masked. */
export function redactApprovalTextWithCount(value: string): {
  readonly text: string;
  readonly maskedSpans: number;
} {
  const text = redactApprovalVisibleText(value);
  const counted = countAddedRedactionSpans(value, text);
  return { text, maskedSpans: text !== value && counted === 0 ? 1 : counted };
}
