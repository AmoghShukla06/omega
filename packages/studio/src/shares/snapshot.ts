// What a public share link may show: one concern. The snapshot is the trace-tree answer, redacted once at creation and
// again on every read (so a secret Studio learned since is masked too). Redaction that throws is a refusal, never a pass.

import { isSensitiveSecretFieldName, redactSecretsInJsonText, redactSecretsInText, REDACTED_PLACEHOLDER, secretPairName, UNWALKABLE_JSON_MARKER, type JsonValue } from "@omega/core";
import type { StudioSecretSet } from "../http/redaction.js";
import { redactStudioValue } from "../http/redaction.js";

/** Fields that name a person, a connection or the request's own credentials: dropped, whatever their value. */
const WITHHELD = /^(headers?|env|environment|cookies?|authorization|credentials?|connector|connectors?|connectorConfig|presetContext|memory|memories|email|emails|userId|userEmail|authUser|files?|artifacts?|bytes)$/i;
const NEVER_NUMBER = /secret|password|passphrase|apikey/i;
/** Header, cookie and env containers under any other name (`requestHeaders`, `envVars`, `processEnv`, `setCookies`). */
const WITHHELD_CONTAINER = /(?:headers?|cookies?|env|envvars?|environment|environmentvariables?)$/;
/** The largest JSON text read as JSON; larger JSON text is withheld. */
const JSON_TEXT_MAX_CHARS = 262_144;

/** `walk()`, or the core's marker when the JSON it walks nests too deep for the stack; any other throw is a refusal. */
function walkable<T>(walk: () => T): T | typeof UNWALKABLE_JSON_MARKER {
  try { return walk(); } catch (error) { if (error instanceof RangeError) return UNWALKABLE_JSON_MARKER; throw error; }
}

function withheld(key: string): boolean {
  return WITHHELD.test(key) || WITHHELD_CONTAINER.test(key.toLowerCase().replace(/[^a-z0-9]/g, ""));
}

/**
 * Text as the share shows it. The text rules read the whole text first (a private key split over JSON lines, a
 * secret-shaped key); JSON held in it is then scrubbed by the share's own rules and its serialization read by the text
 * rules again (a key `scrub` keeps). JSON too deep to walk is withheld behind the core's marker.
 */
function scrubText(text: string): JsonValue | undefined {
  const masked = redactSecretsInText(text);
  const trimmed = masked.trim();
  if (trimmed[0] === "{" || trimmed[0] === "[") {
    if (masked.length > JSON_TEXT_MAX_CHARS) return undefined;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { parsed = undefined; } // not JSON (core's pass below withholds JSON too deep to parse)
    if (parsed !== undefined) {
      const scrubbed = walkable(() => [JSON.stringify(scrub(parsed) ?? null), JSON.stringify(parsed)] as const);
      if (scrubbed === UNWALKABLE_JSON_MARKER) return scrubbed;
      return scrubbed[0] === scrubbed[1] ? masked : redactSecretsInText(scrubbed[0]);
    }
  }
  return redactSecretsInJsonText(masked);
}

/**
 * The share's copy of `value`, found under `key`. Below a secret name (`secretAbove`) every string is masked, at any depth,
 * while arrays and objects keep their shape. A pair held as data (`{ name: "DB_PASSWORD", value }`, a `["X-Api-Key",
 * value]` item of a list) is judged by the pair's name.
 */
function scrub(value: unknown, key?: string, secretAbove = false): JsonValue | undefined {
  if (key !== undefined && withheld(key)) return undefined;
  const secret = secretAbove || (key !== undefined && isSensitiveSecretFieldName(key));
  if (typeof value === "string") return secret ? REDACTED_PLACEHOLDER : scrubText(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    // A count named after tokens (inputTokens) is public data; a number that is a secret by name is not.
    return typeof value === "number" && key !== undefined && NEVER_NUMBER.test(key) ? REDACTED_PLACEHOLDER : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (secretPairName(item)?.slot !== 1) return scrub(item, undefined, secret) ?? null;
      const [name, inner] = item as [string, unknown];
      return [scrub(name, undefined, secret) ?? null, scrub(inner, name, secret) ?? null];
    });
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, JsonValue> = {};
    const pair = secretPairName(value);
    for (const [name, item] of Object.entries(value)) {
      const kept = scrub(item, pair !== undefined && name === pair.slot ? pair.name : name, secret);
      if (kept !== undefined) out[redactSecretsInText(name)] = kept; // a key is text too (a token-shaped map key)
    }
    return out;
  }
  return undefined;
}

/** The text a share stores for a trace tree. */
export function redactedSnapshot(tree: unknown, secrets: StudioSecretSet | undefined): string {
  const clean = scrub(JSON.parse(JSON.stringify(tree)));
  if (clean === undefined || clean === null || typeof clean !== "object" || Array.isArray(clean)) throw new Error("snapshot is not an object");
  return JSON.stringify(redactStudioValue(clean, secrets));
}

/** A stored snapshot as the read serves it, redacted again; throws on anything that is not a redacted object. */
export function servedSnapshot(stored: string, secrets: StudioSecretSet | undefined): unknown {
  const value: unknown = JSON.parse(stored);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("snapshot is not an object");
  return JSON.parse(redactedSnapshot(value, secrets));
}
