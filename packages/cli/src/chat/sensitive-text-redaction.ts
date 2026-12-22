import { regExpReplace } from "../own-fields.js";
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

const CREDENTIAL_REDACTION_RULES: readonly RedactionRule[] = [
  {
    name: "bearer-token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
    replace: "Bearer [redacted]",
  },
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replace: "[redacted-jwt]",
  },
  {
    // OpenAI (incl. dashed sk-proj-/sk-svcacct-/sk-admin-), OpenRouter sk-or-v1-, Anthropic, GitHub, Slack,
    // AWS access-key, Google API/OAuth, Groq, xAI, Hugging Face, Stripe and webhook-secret prefixes.
    // The key may follow a JSON escape (`\nsk-…`, `\u0022sk-…`) or percent-encoding (`%3Dsk-…`), where
    // `\b` would not fire; a preceding letter or digit otherwise still blocks (`task-…` is not a key).
    name: "known-key-prefix",
    pattern:
      /(?:(?<![A-Za-z0-9])|(?<=\\[nrtbf])|(?<=\\u[0-9A-Fa-f]{4})|(?<=%[0-9A-Fa-f]{2}))(?:sk-(?:ant|proj|svcacct|or-v1)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9][A-Za-z0-9_-]{15,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]+|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{30,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})\b/g,
    replace: "[redacted-key]",
  },
  {
    // `token=…`, `api_key: "…"`, `"client_secret":"…"`, `PASSWORD=…` — redact the VALUE, keep the key.
    // M10K-011 — exclude backtick `` so inline Markdown code fences are never eaten.
    name: "credential-assignment",
    valueGated: true,
    pattern:
      /\b([\w-]*(?:api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential)[\w-]*)["']?[^\S\r\n]*[:=][^\S\r\n]*["']?[^\s"'`,}{]+/gi,
    replace: "$1=[redacted]",
  },
  {
    // The same assignment after a tool result or argv has been JSON-stringified.
    name: "escaped-credential-assignment",
    valueGated: true,
    pattern:
      /\b([\w-]*(?:api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential)[\w-]*)\\?["']?[^\S\r\n]*[:=][^\S\r\n]*\\?["']?[^\s\\"'`,}{]+/gi,
    replace: "$1=[redacted]",
  },
  {
    // Command receipts frequently preserve argv (--api-key VALUE) instead of key/value syntax.
    name: "credential-argument",
    valueGated: true,
    pattern:
      /(?<![\w-])(--?[\w-]*(?:api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential)[\w-]*[^\S\r\n]+)[^\s]+/gi,
    replace: "$1[redacted]",
  },
];

const HOME_PATH_REDACTION_RULES: readonly RedactionRule[] = [
  {
    // `/Users/<name>` and `/home/<name>` name a user wherever they sit (`/usr/home/…`, `/export/home/…`,
    // `/mnt/c/Users/…`). Only a `/home/` whose whole next segment, up to whitespace, `:`, a quote or the end, is
    // a file Omega writes there (`config.json`, `local-diagnostics.key`) is a folder, e.g. a custom OMEGA_HOME.
    name: "home-path-unix",
    pattern: /(?:\/Users\/|\/home\/(?!(?:config\.json|local-diagnostics\.key)(?![^\s:"'])))[^/\s:"']+/g,
    replace: "~",
  },
  // One or more backslashes, so a JSON-escaped path (`C:\\Users\\<name>`) is caught too.
  { name: "home-path-windows", pattern: /[A-Za-z]:\\+Users\\+[^\\/\s:"']+/g, replace: "~" },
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

const SEPARATED_ASSIGNMENT_PREFIX_RE = /^\\?["']?[^\S\r\n]*[:=][^\S\r\n]*\\?["']?/u;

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
              const separatorAndValue = match.slice(match.indexOf(key) + key.length);
              // OCI/Docker image refs precede the repo segment with `/` and attach a tag/digest with `:`.
              if (offset > 0 && whole[offset - 1] === "/" && separatorAndValue.startsWith(":"))
                return match;
              const value = regExpReplace(separatorAndValue, SEPARATED_ASSIGNMENT_PREFIX_RE, "");
              if (!credentialValueMustBeHidden(value)) return match;
              const prose = credentialAssignmentIsProse({
                before: whole.slice(0, offset),
                separatorAndValue,
                after: whole.slice(offset + match.length),
              });
              if (prose && !looksLikeSecretValue(value)) return match;
              const placeholder = rule.replace.indexOf("$1");
              return placeholder >= 0
                ? `${rule.replace.slice(0, placeholder)}${key}${rule.replace.slice(placeholder + 2)}`
                : rule.replace;
            },
          );
  }
  return out;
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
