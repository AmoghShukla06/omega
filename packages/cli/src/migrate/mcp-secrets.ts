/**
 * Replaces credentials in a detected MCP server's command, arguments and URL with `${NAME}`, so a migration
 * neither prints them nor writes them to the workspace. The values stay where they were, in the source file.
 */
import { isSensitiveSecretFieldName, redactSecretsInText } from "@omega/core";
import { isCredentialKeyName, looksLikeSecretValue } from "../chat/credential-value.js";
import { regExpReplace, regExpTest } from "../own-fields.js";

export interface McpSecretPlaceholders {
  /** `text` with every credential in it replaced, or `text` itself. */
  text(text: string): string;
  /** A server's arguments: also a value that follows a flag such as `--api-key`. */
  args(args: readonly string[]): string[];
  url(url: string): string;
  /** The names put in place of credentials, in the order they were found. */
  readonly names: readonly string[];
}

const REFERENCE = /^(?:\$\{(?:env:|input:)?\w+\}|\$\w+)$/u;
const KEY_PREFIX = /^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|hf_|glpat-)[\w-]{6,}/u;
const URL_START = /^[a-z][a-z0-9+.-]*:\/\//iu;
const FILE_PATH = /^(?:[~.]{0,2}[\\/]|[A-Za-z]:[\\/])/u;
const REDACTED = /\[redacted[^\]]*\]/gu;

/** `--api-key`, `GITHUB_TOKEN`, `X-Auth`, `sig`: the name says its value is a credential. */
function isSecretName(name: string): boolean {
  const bare = regExpReplace(name, /^-+/u, "");
  if (/(?:^|[-_.])(?:env|file|path|url|uri|type|name|id)$/iu.test(bare)) return false;
  return (
    isSensitiveSecretFieldName(bare) ||
    isCredentialKeyName(bare) ||
    /(?:^|[-_.])(?:key|auth|bearer|pass|passwd|pwd|pat|sig|signature|cookie|credentials?)$/iu.test(
      bare,
    )
  );
}

export function createMcpSecretPlaceholders(
  server: string,
  taken: readonly string[] = [],
): McpSecretPlaceholders {
  const byName = new Map<string, string | undefined>(taken.map((name) => [name, undefined]));
  const names: string[] = [];

  const placeholder = (label: string, value: string): string => {
    if (value === "" || REFERENCE.test(value)) return value;
    const words = regExpReplace(`${server}_${label}`, /[^A-Za-z0-9]+/gu, "_");
    const base = regExpReplace(
      regExpReplace(words, /^_+|_+$/gu, "").toUpperCase(),
      /^(?=\d)/u,
      "MCP_",
    );
    let name = base;
    for (let n = 2; byName.has(name) && byName.get(name) !== value; n += 1) name = `${base}_${n}`;
    if (!byName.has(name)) {
      byName.set(name, value);
      names.push(name);
    }
    return `\${${name}}`;
  };

  /** Keeps `Bearer ` or `Basic ` in front of a header's credential. */
  const header = (name: string, value: string): string => {
    const [, scheme = "", rest = ""] = /^((?:bearer|basic|token)\s+)?([\s\S]*)$/iu.exec(value)!;
    return scheme + placeholder(name, rest);
  };

  const assignments = (part: string): string =>
    part
      .split("&")
      .map((pair) => {
        const eq = pair.indexOf("=");
        if (eq < 0) return pair;
        const name = pair.slice(0, eq);
        const value = pair.slice(eq + 1);
        return `${name}=${isSecretName(name) || isKeyMaterial(value) ? placeholder(name, value) : value}`;
      })
      .join("&");

  const url = (text: string): string => {
    const [, scheme = "", rest = "", query = "", hash = ""] =
      /^([a-z][a-z0-9+.-]*:\/\/)([^?#]*)(\?[^#]*)?([\s\S]*)$/iu.exec(text) ?? [];
    if (scheme === "") return text;
    // A password may hold a "/" that was not escaped, so with "user:" in front the last "@" ends it.
    const slash = rest.indexOf("/");
    const host = slash < 0 ? rest : rest.slice(0, slash);
    const at = host.includes("@")
      ? host.lastIndexOf("@")
      : /:(?!\d*$)/u.test(host)
        ? rest.lastIndexOf("@")
        : -1;
    let login = "";
    if (at >= 0) {
      const colon = rest.indexOf(":");
      login =
        colon >= 0 && colon < at
          ? `${rest.slice(0, colon)}:${placeholder("url_password", rest.slice(colon + 1, at))}@`
          : `${placeholder("url_user", rest.slice(0, at))}@`;
    }
    const pathPart = rest
      .slice(at + 1)
      .split("/")
      .map((segment) => (isKeyMaterial(segment) ? placeholder("url_key", segment) : segment))
      .join("/");
    return (
      scheme +
      login +
      pathPart +
      (query === "" ? "" : `?${assignments(query.slice(1))}`) +
      (hash.includes("=") ? `#${assignments(hash.slice(1))}` : hash)
    );
  };

  const text = (value: string): string => {
    if (REFERENCE.test(value)) return value;
    if (URL_START.test(value) && !/\s/u.test(value)) return url(value);
    const assigned = /^(-{0,2}[A-Za-z][\w.-]*)=([\s\S]*)$/u.exec(value);
    if (assigned !== null)
      return `${assigned[1]}=${isSecretName(assigned[1]!) ? placeholder(assigned[1]!, assigned[2]!) : text(assigned[2]!)}`;
    const headed = /^([A-Za-z][\w-]*)(:\s*)(?!\/\/)([\s\S]*)$/u.exec(value);
    if (headed !== null && isSecretName(headed[1]!))
      return headed[1]! + headed[2]! + header(headed[1]!, headed[3]!);
    if (isKeyMaterial(value)) return placeholder("arg", value);
    const words = /\s/u.test(value) ? args(value.split(/(\s+)/u)).join("") : value;
    // What is left is a credential in the middle of a longer text.
    const parts = redactSecretsInText(words).split(REDACTED);
    return parts.length === 1
      ? words
      : parts.reduce((left, right) => `${left}${placeholder("arg", words)}${right}`);
  };

  const args = (list: readonly string[]): string[] => {
    let flag: string | undefined;
    return list.map((arg) => {
      if (/^\s*$/u.test(arg)) return arg;
      const name = flag;
      flag = /^--?[A-Za-z][\w.-]*$/u.test(arg) && isSecretName(arg) ? arg : undefined;
      if (name !== undefined && flag === undefined && !arg.startsWith("--"))
        return placeholder(name, arg);
      return text(arg);
    });
  };

  return { text, args, url, names };
}

function isKeyMaterial(value: string): boolean {
  return (
    regExpTest(KEY_PREFIX, value) ||
    (!regExpTest(FILE_PATH, value) &&
      !regExpTest(/\.[a-z]{1,4}$/iu, value) &&
      looksLikeSecretValue(value))
  );
}

/** A copy of a rule or hook in which the credentials inside its texts are masked. */
export function withoutSecretsInTexts(value: unknown): unknown {
  if (typeof value === "string") return redactSecretsInText(value);
  if (Array.isArray(value)) return value.map(withoutSecretsInTexts);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, withoutSecretsInTexts(child)]),
  );
}
