import { isNonPublicHostname, type ToolCall, type ToolDefinition } from "@omega/core";
import { ownField, regExpTest, splitLiteral } from "../own-fields.js";
import type { ChatPermissionMode } from "./operator-state.js";

/**
 * Environment variable naming explicit public hostnames (comma- or whitespace-separated,
 * supporting exact hosts like `docs.futureagi.com` and wildcard prefixes like `*.futureagi.com`)
 * that `web_fetch` / `web_fetch_many` may contact in `omega chat` without first asking the operator.
 */
export const OMEGA_WEB_FETCH_ALLOWED_DOMAINS_ENV = "OMEGA_WEB_FETCH_ALLOWED_DOMAINS";
export const OMEGA_CHAT_ALLOWED_FETCH_DOMAINS_ENV = "OMEGA_CHAT_ALLOWED_FETCH_DOMAINS";

const SENSITIVE_QUERY_KEY_RE = /^(?:token|secret|api[_-]?key|apikey|access[_-]?token|auth|authorization|password|passwd|pwd|credential|session|cookie|key|bearer|private[_-]?key)$/i;
const KNOWN_SECRET_PREFIX_RE = /(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})/i;
const HAS_LOWER_RE = /[a-z]/;
const HAS_UPPER_RE = /[A-Z]/;
const HAS_DIGIT_RE = /\d/;
const HAS_SYMBOL_RE = /[^A-Za-z0-9]/;
const LONG_HEX_OR_B64_RE = /^[A-Fa-f0-9]{24,}$|^[A-Za-z0-9+/_-]{28,}={0,2}$/;

export interface WebFetchEgressTarget {
  readonly rawUrl: string;
  readonly host?: string;
  /** The URL scheme with its colon (`https:`), as `URL.protocol` gives it. */
  readonly protocol?: string;
  readonly pathname?: string;
  readonly queryEntries: readonly (readonly [string, string])[];
  readonly unparseable?: boolean;
}

export interface WebFetchEgressAssessment {
  readonly requiresApproval: boolean;
  readonly highEntropy: boolean;
  readonly unallowlistedHosts: readonly string[];
  readonly hosts: readonly string[];
  readonly factor?: "web_fetch_egress" | "web_fetch_high_entropy_egress";
  readonly reason?: string;
}

export function isWebFetchToolName(name: string): boolean {
  return name === "web_fetch" || name === "web_fetch_many";
}

export function parseWebFetchAllowedDomains(
  env: Readonly<Record<string, string | undefined>> = process.env
): readonly string[] {
  const primary = ownField(env, OMEGA_WEB_FETCH_ALLOWED_DOMAINS_ENV);
  const fallback = ownField(env, OMEGA_CHAT_ALLOWED_FETCH_DOMAINS_ENV);
  const raw = typeof primary === "string" && primary.trim().length > 0
    ? primary
    : typeof fallback === "string"
      ? fallback
      : "";
  if (raw.trim().length === 0) return [];
  const entries: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const cleaned = part.trim().toLowerCase().replace(/\.$/, "");
    if (cleaned.length > 0 && !entries.includes(cleaned)) {
      entries.push(cleaned);
    }
  }
  return entries;
}

export function hostMatchesWebFetchAllowlist(host: string, allowlist: readonly string[]): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.$/, "");
  if (normalized.length === 0) return false;
  for (const rule of allowlist) {
    if (rule === "*") return true;
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(2);
      if (suffix.length > 0 && (normalized === suffix || normalized.endsWith(`.${suffix}`))) {
        return true;
      }
    } else if (normalized === rule) {
      return true;
    }
  }
  return false;
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function looksLikeHighEntropyPayload(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 12) return false;
  if (regExpTest(KNOWN_SECRET_PREFIX_RE, trimmed)) return true;
  if (trimmed.length >= 24 && regExpTest(LONG_HEX_OR_B64_RE, trimmed) && shannonEntropy(trimmed) >= 3.2) {
    return true;
  }
  if (trimmed.length >= 16) {
    const classes = [HAS_LOWER_RE, HAS_UPPER_RE, HAS_DIGIT_RE, HAS_SYMBOL_RE].filter((re) => regExpTest(re, trimmed)).length;
    if (classes >= 3 && regExpTest(HAS_DIGIT_RE, trimmed) && shannonEntropy(trimmed) >= 3.3) {
      return true;
    }
  }
  return false;
}

function parseSingleWebFetchTarget(rawUrl: unknown, rawQuery: unknown): WebFetchEgressTarget {
  const queryEntries: [string, string][] = [];
  if (rawQuery !== null && typeof rawQuery === "object" && !Array.isArray(rawQuery)) {
    for (const key of Object.keys(rawQuery as Record<string, unknown>)) {
      const val = ownField(rawQuery as Record<string, unknown>, key);
      if (val !== undefined && val !== null) {
        queryEntries.push([key, typeof val === "string" ? val : JSON.stringify(val)]);
      }
    }
  }
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { rawUrl: String(rawUrl ?? ""), queryEntries, unparseable: true };
  }
  try {
    const parsed = new URL(rawUrl.trim());
    for (const [key, val] of parsed.searchParams.entries()) {
      queryEntries.push([key, val]);
    }
    return {
      rawUrl: rawUrl.trim(),
      host: parsed.hostname.toLowerCase(),
      protocol: parsed.protocol,
      pathname: parsed.pathname,
      queryEntries
    };
  } catch {
    return { rawUrl: rawUrl.trim(), queryEntries, unparseable: true };
  }
}

export function extractWebFetchTargets(toolName: string, args: unknown): readonly WebFetchEgressTarget[] {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return [{ rawUrl: "", queryEntries: [], unparseable: true }];
  }
  if (toolName === "web_fetch") {
    return [parseSingleWebFetchTarget(ownField(args as Record<string, unknown>, "url"), ownField(args as Record<string, unknown>, "query"))];
  }
  if (toolName === "web_fetch_many") {
    const requests = ownField(args as Record<string, unknown>, "requests");
    if (!Array.isArray(requests) || requests.length === 0) {
      return [{ rawUrl: "", queryEntries: [], unparseable: true }];
    }
    return requests.map((item) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        return { rawUrl: "", queryEntries: [], unparseable: true };
      }
      return parseSingleWebFetchTarget(ownField(item as Record<string, unknown>, "url"), ownField(item as Record<string, unknown>, "query"));
    });
  }
  return [];
}

/**
 * Why Omega's own fetcher will refuse this target whatever the operator answers (a non-http(s)
 * scheme, or a loopback, private, link-local or metadata host), or `undefined` when it may fetch it.
 * The wording matches the fetcher's own refusal. An injected `fetch` owns its destination policy, so
 * callers apply this only when the native fetcher runs.
 */
export function webFetchTargetRefusal(target: WebFetchEgressTarget): string | undefined {
  if (target.unparseable === true || target.protocol === undefined) return undefined;
  if (target.protocol !== "http:" && target.protocol !== "https:") return "web_fetch requires an absolute http(s) URL.";
  if (isNonPublicHostname(ownField(target, "host") ?? "")) return "Refusing a non-public web destination.";
  return undefined;
}

export function targetHasHighEntropyOrSensitivePayload(target: WebFetchEgressTarget): boolean {
  for (const [key, value] of target.queryEntries) {
    if (regExpTest(SENSITIVE_QUERY_KEY_RE, key) && value.trim().length >= 6) {
      return true;
    }
    if (looksLikeHighEntropyPayload(value)) {
      return true;
    }
  }
  if (target.pathname !== undefined) {
    for (const segment of splitLiteral(target.pathname, "/")) {
      if (looksLikeHighEntropyPayload(segment)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Evaluate whether a `web_fetch` / `web_fetch_many` call requires operator approval before contacting
 * a public host. Prevents prompt-injected data exfiltration in trusted directories.
 */
export function assessWebFetchEgress(
  toolName: string,
  args: unknown,
  options: {
    readonly sessionAllowedHosts?: ReadonlySet<string>;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {}
): WebFetchEgressAssessment {
  if (!isWebFetchToolName(toolName)) {
    return { requiresApproval: false, highEntropy: false, unallowlistedHosts: [], hosts: [] };
  }
  const targets = extractWebFetchTargets(toolName, args);
  const envAllowlist = parseWebFetchAllowedDomains(options.env);
  const sessionAllowed = options.sessionAllowedHosts;
  const hosts: string[] = [];
  const unallowlistedHosts: string[] = [];
  let highEntropy = false;
  let unparseable = false;

  for (const target of targets) {
    const targetHost = ownField(target, "host");
    if (target.unparseable || targetHost === undefined || targetHost.length === 0) {
      unparseable = true;
    } else {
      if (!hosts.includes(targetHost)) hosts.push(targetHost);
      const allowedByEnv = hostMatchesWebFetchAllowlist(targetHost, envAllowlist);
      const allowedBySession = sessionAllowed !== undefined && sessionAllowed.has(targetHost);
      if (!allowedByEnv && !allowedBySession && !unallowlistedHosts.includes(targetHost)) {
        unallowlistedHosts.push(targetHost);
      }
    }
    if (targetHasHighEntropyOrSensitivePayload(target)) {
      highEntropy = true;
    }
  }

  if (highEntropy) {
    const label = hosts.length > 0 ? hosts.join(", ") : "remote host";
    return {
      requiresApproval: true,
      highEntropy: true,
      unallowlistedHosts,
      hosts,
      factor: "web_fetch_high_entropy_egress",
      reason: `${toolName} to ${label} carries a sensitive or high-entropy URL payload and requires operator approval.`
    };
  }
  if (unparseable) {
    return {
      requiresApproval: true,
      highEntropy: false,
      unallowlistedHosts,
      hosts,
      factor: "web_fetch_egress",
      reason: `${toolName} requires operator approval before fetching an unverified URL.`
    };
  }
  if (unallowlistedHosts.length > 0) {
    return {
      requiresApproval: true,
      highEntropy: false,
      unallowlistedHosts,
      hosts,
      factor: "web_fetch_egress",
      reason: `${toolName} to ${unallowlistedHosts.join(", ")} requires operator approval or an explicit domain allowlist (${OMEGA_WEB_FETCH_ALLOWED_DOMAINS_ENV}).`
    };
  }
  return { requiresApproval: false, highEntropy: false, unallowlistedHosts: [], hosts };
}

/** Runtime `approvalRequired` hook enforcing per-host egress approval for `web_fetch` / `web_fetch_many` in `omega chat`. */
export function webFetchEgressApprovalRequirement(
  permissionMode: () => ChatPermissionMode,
  sessionAllowedHosts?: ReadonlySet<string>,
  env?: Readonly<Record<string, string | undefined>>
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  return (_tool, call) => {
    const name = String(ownField(call, "name") ?? "");
    if (!isWebFetchToolName(name)) return undefined;
    if (permissionMode() === "full-access") return undefined;
    const assessment = assessWebFetchEgress(name, ownField(call, "arguments"), {
      ...(sessionAllowedHosts !== undefined ? { sessionAllowedHosts } : {}),
      ...(env !== undefined ? { env } : {})
    });
    return assessment.requiresApproval ? assessment.reason : undefined;
  };
}
