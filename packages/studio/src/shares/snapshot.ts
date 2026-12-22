// What a public share link may show: one concern. The snapshot is the trace-tree answer, redacted once at creation and
// again on every read (so a secret Studio learned since is masked too). Redaction that throws is a refusal, never a pass.

import { isSensitiveSecretFieldName, redactSecretsInJsonText, redactSecretsInText, REDACTED_PLACEHOLDER, secretPairName, UNWALKABLE_JSON_MARKER, type JsonValue } from "@omega/core";
import type { StudioSecretSet } from "../http/redaction.js";
import { redactStudioValue } from "../http/redaction.js";
import { regExpReplace, regExpTest } from "../own-fields.js";

/** Fields that name a person, a connection or the request's own credentials: dropped, whatever their value. */
const WITHHELD = /^(headers?|env|environment|cookies?|authorization|credentials?|connector|connectors?|connectorConfig|presetContext|memory|memories|email|emails|userId|userEmail|authUser|files?|artifacts?|bytes)$/i;
const NEVER_NUMBER = /secret|password|passphrase|apikey/i;
/** Header, cookie and env containers under any other name (`requestHeaders`, `envVars`, `processEnv`, `setCookies`). */
const WITHHELD_CONTAINER = /(?:headers?|cookies?|env|envvars?|environment|environmentvariables?)$/;
/** A name that is a secret itself, not a setting about one (`passwordPolicy`) or a count (`tokens`): its numbers are the secret too. */
const SECRET_NOUN = /(?:secrets?|passwords?|passphrases?|passwd|apikeys?|credentialvalues?|keys?(?:pem|der|hex|b64|base64|bytes|jwk|value|data|material)?)$/;
/** The largest JSON text read as JSON; larger JSON text is withheld. */
const JSON_TEXT_MAX_CHARS = 262_144;

/** What a name hides below it: nothing, its strings, or its strings and numbers. */
const STRINGS = 1, NUMBERS = 2;

/**
 * A field name as the rules here read it: compatibility forms decomposed, then every character that is not a letter or digit
 * (a combining mark too) dropped, so `private.key`, `user_email`, a full-width `ｐａｓｓｗｏｒｄ` or a name split by a zero-width
 * space is the plain name.
 */
function fold(name: string): string {
  return regExpReplace(name.normalize("NFKD"), /[^\p{L}\p{N}]/gu, "").toLowerCase();
}

/**
 * Whether a rule holds for a name as written or as folded. Folding must only ever add a match: the punctuation it drops can be
 * what keeps a name (`secret(ref)`, `secret-ref.`) off core's `…ref` reference exemption, so the name as written still counts.
 */
function either(rule: (form: string) => boolean, name: string): boolean {
  return rule(name) || rule(fold(name));
}

const withheld = (form: string): boolean => regExpTest(WITHHELD, form) || regExpTest(WITHHELD_CONTAINER, fold(form));
const neverNumber = (form: string): boolean => regExpTest(NEVER_NUMBER, form);

/** `walk()`, or the core's marker when the JSON it walks nests too deep for the stack; any other throw is a refusal. */
function walkable<T>(walk: () => T): T | typeof UNWALKABLE_JSON_MARKER {
  try { return walk(); } catch (error) { if (error instanceof RangeError) return UNWALKABLE_JSON_MARKER; throw error; }
}

/** The mask a field name puts on everything below it. */
function maskOf(name: string | undefined): number {
  if (name === undefined || !either(isSensitiveSecretFieldName, name)) return 0;
  return regExpTest(SECRET_NOUN, fold(name)) ? STRINGS | NUMBERS : STRINGS;
}

/**
 * The mask a pair puts on its value: that of every name it gives (`{ name, value }` or `{ key, value }` in any case), and that
 * of the pair the core reads (`{ header, value }`, `{ name, val }`), with the field that holds the value.
 */
function pairOf(record: Record<string, unknown>): { readonly mask: number; readonly slots: ReadonlySet<string> } {
  const slots = new Set(Object.keys(record).filter((field) => field.toLowerCase() === "value"));
  let mask = slots.size === 0 ? 0 : Object.entries(record).reduce((found, [field, item]) =>
    regExpTest(/^(?:name|key)$/i, field) && typeof item === "string" ? found | maskOf(item) : found, 0);
  const core = secretPairName(record);
  if (core !== undefined && typeof core.slot === "string") {
    slots.add(core.slot);
    mask |= maskOf(core.name);
  }
  return { mask, slots };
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
 * The share's copy of `value`, found under `name`. `above` is the mask of the names above it: below a secret name every string
 * is masked at any depth (and every number, under a name that is a secret itself), while arrays and objects keep their shape.
 * A secret named by a value rather than a key is masked the same way: the value of a `{ name, value }` pair, the second item
 * of a `[name, value]` tuple, and the item after a `--flag` in an argument list.
 */
function scrub(value: unknown, name?: string, above = 0): JsonValue | undefined {
  if (name !== undefined && either(withheld, name)) return undefined;
  const mask = above | maskOf(name);
  if (typeof value === "string") return mask & STRINGS ? REDACTED_PLACEHOLDER : scrubText(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    // A count named after tokens (inputTokens) is public data; a number that is a secret by name is not.
    return typeof value === "number" && (mask & NUMBERS || (name !== undefined && either(neverNumber, name))) ? REDACTED_PLACEHOLDER : value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const before: unknown = value[index - 1];
      const named = typeof before === "string" && ((value.length === 2 && index === 1) || before.startsWith("-"));
      return scrub(item, undefined, mask | (named ? maskOf(before) : 0)) ?? null;
    });
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, JsonValue> = {};
    const record = value as Record<string, unknown>;
    const pair = pairOf(record);
    for (const [field, item] of Object.entries(record)) {
      const kept = scrub(item, field, pair.slots.has(field) ? mask | pair.mask : mask);
      if (kept !== undefined) out[redactSecretsInText(field)] = kept; // a key is text too (a token-shaped map key)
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
