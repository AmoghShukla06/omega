import { scanSecretsAndPii } from "@omega/core";

/**
 * A literal-secret check for delegated-worker adapter manifests, run before a manifest is written to
 * the adapter store (`omega delegated-work code-worker-admit`, `omega delegated-work adapter-save`).
 *
 * The `--redaction-secret` / `--forbidden-substring` check only finds values the caller already
 * knows. Without them, a manifest that carried `--api-key <value>` in its `args` or an `apiToken`
 * in its `metadata` was saved as it is, and the store kept the credential in clear text. This scan
 * needs no list of values: it reads the manifest's SHAPE.
 *
 * - `args`: the value after a secret-named flag (`--api-key VALUE`), and `--flag=VALUE` or
 *   `NAME=VALUE` with a secret-named left side.
 * - Every object field (`metadata` and the rest): a secret-named key holding a string or number.
 * - Every string anywhere: a value shaped like a provider key, token, private key or a URL with a
 *   password (the secret detectors of the memory write gate; PII detectors are not used).
 *
 * A name is secret-named when one of its words is `secret`, `password`, `passwd`, `token`,
 * `apikey`, `credential(s)` or `privatekey`, or two adjacent words read `api key`, `access key`,
 * `private key` or `auth key`. Whole words, so `tokenizer` and `maxTokens` are not. A name whose
 * last word says it REFERS to a secret (`ref`, `refs`, `env`, `file`, `path`, `var`, `name`, `url`,
 * `id`, `type`, `header`, `stdin`, `fd`, `prompt`, `command`, `cmd`, `helper`) is exempt:
 * `--api-key-env OPENAI_API_KEY`, `apiKeyRef`, `secretRefs` and `--password-stdin` name where a
 * secret comes from without carrying it. A plain number under a name with a count-like word
 * (`budget`, `limit`, `max`, `min`, `count`, `size`, `length`, `ttl`, `timeout`, `days`, ...) is a
 * setting, not a secret: `--token-budget 5000`, `passwordMinLength: 12`.
 *
 * `options.allow` names places to let through, as the findings print them (`args[3]`,
 * `metadata.auth.apiToken`): the `--allow-literal <place>` escape for a value that only looks like a
 * secret.
 *
 * Returns where each finding is (`args[3] (the value of --api-key)`, `metadata.auth.apiToken`),
 * never the value itself.
 */
export function findLiteralSecretsInAdapterManifest(
  manifest: unknown,
  options: { readonly allow?: readonly string[] } = {}
): string[] {
  const findings: string[] = [];
  if (!isRecord(manifest)) return findings;
  const args = Array.isArray(manifest.args) ? manifest.args : [];
  args.forEach((arg, index) => {
    if (typeof arg !== "string") return;
    const finding = argFinding(args, index) ?? shapeFinding(arg) ?? opaqueFinding(arg);
    if (finding !== undefined) findings.push(`args[${index}] (${finding})`);
  });
  for (const [key, value] of Object.entries(manifest)) {
    if (key === "args") continue;
    walkField(value, key, findings);
  }
  const allowed = new Set(options.allow ?? []);
  return findings.filter((finding) => !allowed.has(findingPlace(finding)));
}

/** The place a finding names: `args[3] (the value of --api-key)` → `args[3]`. */
function findingPlace(finding: string): string {
  const reason = finding.indexOf(" (");
  return reason === -1 ? finding : finding.slice(0, reason);
}

/** The refusal message for a manifest with findings; it names places, never values. */
export function literalSecretRefusal(findings: readonly string[]): string {
  return `Adapter manifest carries a literal secret (${findings.join(", ")}); nothing was saved. ` +
    "Pass secrets to the worker through the environment and name them in envVarRefs or secretRefs. " +
    `If a value only looks like a secret, let its place through with --allow-literal ${findingPlace(findings[0] ?? "<place>")}.`;
}

/** Throw {@link literalSecretRefusal} when the manifest has any finding not in `allow`. */
export function refuseManifestCarryingLiteralSecrets(manifest: unknown, allow: readonly string[] = []): void {
  const findings = findLiteralSecretsInAdapterManifest(manifest, { allow });
  if (findings.length > 0) throw new Error(literalSecretRefusal(findings));
}

const SECRET_WORDS = new Set(["secret", "password", "passwd", "token", "apikey", "credential", "credentials", "privatekey"]);
const SECRET_PAIRS = new Set(["api key", "access key", "private key", "auth key"]);
const REFERENCE_WORDS = new Set([
  "ref", "refs", "env", "file", "path", "var", "name", "url", "id", "type", "header",
  "stdin", "fd", "prompt", "command", "cmd", "helper"
]);
const COUNT_WORDS = new Set([
  "budget", "limit", "limits", "max", "min", "count", "size", "length", "len", "ttl", "timeout", "expiry",
  "lifetime", "rate", "quota", "bytes", "ms", "seconds", "secs", "minutes", "hours", "days", "age"
]);
const PLAIN_NUMBER = /^\d+(\.\d+)?$/;

/** A plain number under a name with a count-like word: a setting such as `--token-budget 5000`. */
function isCountSetting(name: string, value: unknown): boolean {
  const numeric = (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && regExpTest(PLAIN_NUMBER, value.trim()));
  return numeric && nameWords(name).some((word) => COUNT_WORDS.has(word));
}

function nameWords(name: string): string[] {
  return splitLiteral(regExpReplace(
    regExpReplace(name, /([a-z0-9])([A-Z])/g, "$1 $2"), /[^A-Za-z0-9]+/g, " "), " ")
    // A literal separator, split without consulting String.prototype[Symbol.split].
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

function isSecretName(name: string): boolean {
  const words = nameWords(name);
  if (words.length === 0 || REFERENCE_WORDS.has(words[words.length - 1]!)) return false;
  if (words.some((word) => SECRET_WORDS.has(word))) return true;
  return words.some((word, index) => index > 0 && SECRET_PAIRS.has(`${words[index - 1]} ${word}`));
}

function argFinding(args: readonly unknown[], index: number): string | undefined {
  const arg = args[index] as string;
  const assignment = regExpExec(/^(-{0,2})([A-Za-z_][A-Za-z0-9_.-]*)=(.+)$/s, arg);
  if (assignment !== null) {
    return isSecretName(assignment[2]!) && !isCountSetting(assignment[2]!, assignment[3]) ? `${assignment[1]}${assignment[2]}=…` : undefined;
  }
  const previous = index > 0 ? args[index - 1] : undefined;
  if (typeof previous === "string" && regExpTest(/^--?[A-Za-z]/, previous) && !previous.includes("=") && !arg.startsWith("-")) {
    const flag = regExpReplace(previous, /^-+/, "");
    return isSecretName(flag) && !isCountSetting(flag, arg) && arg.trim().length > 0 ? `the value of ${previous}` : undefined;
  }
  return undefined;
}

function shapeFinding(text: string): string | undefined {
  const finding = scanSecretsAndPii(text).find((candidate) => candidate.class === "secret");
  return finding === undefined ? undefined : `looks like ${finding.detector}`;
}

function walkField(value: unknown, path: string, findings: string[], depth = 0): void {
  if (depth > 8) return;
  if (typeof value === "string") {
    const shape = shapeFinding(value) ?? (isMetadataPath(path) ? opaqueFinding(value) : undefined);
    if (shape !== undefined) findings.push(`${path} (${shape})`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkField(item, `${path}[${index}]`, findings, depth + 1));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    const itemPath = `${path}.${key}`;
    const literal = (typeof item === "string" && item.trim().length > 0) || (typeof item === "number" && Number.isFinite(item));
    if (literal && isSecretName(key) && !isCountSetting(key, item)) {
      findings.push(itemPath);
      continue;
    }
    walkField(item, itemPath, findings, depth + 1);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A string in `args` or under `metadata` that is a random-looking token with no secret name before it
 * and no provider shape: 20 to 512 characters, only letters, digits and one token alphabet (`+ /` as in
 * base64, or `- _` as in base64url, at most one for every ten characters) with `=` padding at the end,
 * a digit, upper and lower case letters each at least a quarter of the letters, and Shannon entropy of
 * 3.5 bits a character or more. Code, paths, URLs, dotted, slashed or hyphenated model ids, digests,
 * uuids and most CamelCase words are not. In `NAME=VALUE` only the value is read. Own-field safe: only
 * character codes and a local Map are read, no pattern test. `--allow-literal <place>` lets one through.
 */
function opaqueFinding(arg: string): string | undefined {
  const equals = arg.indexOf("=");
  const value = equals > 0 ? arg.slice(equals + 1) : "";
  const candidate = !isPadding(value) && isAssignmentName(arg.slice(0, equals)) ? value : arg;
  return isOpaqueToken(candidate) ? "looks like a high-entropy literal" : undefined;
}

function isMetadataPath(path: string): boolean {
  return path === "metadata" || path.startsWith("metadata.") || path.startsWith("metadata[");
}

/** Empty, or only `=`: what is left after a base64 token's first padding character. */
function isPadding(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 61) return false;
  }
  return true;
}

function isAssignmentName(name: string): boolean {
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    const word = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!word && code !== 45 && code !== 46 && code !== 95) return false;
  }
  return name.length > 0;
}

function isOpaqueToken(value: string): boolean {
  if (value.length < 20 || value.length > 512 || value.startsWith("/") || value.startsWith("~")) return false;
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 61) end -= 1;
  let lower = 0;
  let upper = 0;
  let digit = 0;
  let base64 = false;
  let separators = 0;
  const counts = new Map<number, number>();
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    counts.set(code, (counts.get(code) ?? 0) + 1);
    if (index >= end) continue;
    if (code >= 97 && code <= 122) lower += 1;
    else if (code >= 65 && code <= 90) upper += 1;
    else if (code >= 48 && code <= 57) digit += 1;
    else if (code === 43 || code === 47) base64 = true;
    else if (code === 45 || code === 95) separators += 1;
    else return false;
  }
  const letters = lower + upper;
  if (end === 0 || (base64 && separators > 0) || separators * 10 > value.length || digit === 0 || upper * 4 < letters || lower * 4 < letters) return false;
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy >= 3.5;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpExec, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";
