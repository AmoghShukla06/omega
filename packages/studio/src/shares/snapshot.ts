// What a public share link may show: one concern. The snapshot is the trace-tree answer, redacted once at creation and
// again on every read (so a secret Studio learned since is masked too). Redaction that throws is a refusal, never a pass.

import { isSensitiveSecretFieldName, redactSecretsInText, REDACTED_PLACEHOLDER, type JsonValue } from "@omega/core";
import type { StudioSecretSet } from "../http/redaction.js";
import { redactStudioValue } from "../http/redaction.js";
import { regExpReplace, regExpTest } from "../own-fields.js";

/** Fields that name a person, a connection or the request's own credentials: dropped, whatever their value. */
const WITHHELD = /^(headers?|env|environment|cookies?|authorization|credentials?|connector|connectors?|connectorConfig|presetContext|memory|memories|email|emails|userId|userEmail|authUser|files?|artifacts?|bytes)$/i;
const NEVER_NUMBER = /secret|password|passphrase|apikey/i;
/** A name that is a secret itself, not a setting about one (`passwordPolicy`) or a count (`tokens`): its numbers are the secret too. */
const SECRET_NOUN = /(?:secrets?|passwords?|passphrases?|passwd|apikeys?|credentialvalues?|keys?(?:pem|der|hex|b64|base64|bytes|jwk|value|data|material)?)$/;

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

const withheld = (form: string): boolean => regExpTest(WITHHELD, form);
const neverNumber = (form: string): boolean => regExpTest(NEVER_NUMBER, form);

/** The mask a field name puts on everything below it. */
function maskOf(name: string | undefined): number {
  if (name === undefined || !either(isSensitiveSecretFieldName, name)) return 0;
  return regExpTest(SECRET_NOUN, fold(name)) ? STRINGS | NUMBERS : STRINGS;
}

/** The mask a pair puts on its `value`: that of every name it gives, `{ name, value }` or `{ key, value }` in any case. */
function pairMask(record: Record<string, unknown>): number {
  if (!Object.keys(record).some((field) => field.toLowerCase() === "value")) return 0;
  return Object.entries(record).reduce((mask, [field, item]) =>
    regExpTest(/^(?:name|key)$/i, field) && typeof item === "string" ? mask | maskOf(item) : mask, 0);
}

/**
 * The share's copy of `value`, found under `name`. `above` is the mask of the names above it: below a secret name every string
 * is masked at any depth (and every number, under a name that is a secret itself), while arrays and objects keep their shape.
 * A secret named by a value rather than a key is masked the same way: the `value` of a `{ name, value }` pair, the second item
 * of a `[name, value]` tuple, and the item after a `--flag` in an argument list.
 */
function scrub(value: unknown, name?: string, above = 0): JsonValue | undefined {
  if (name !== undefined && either(withheld, name)) return undefined;
  const mask = above | maskOf(name);
  if (typeof value === "string") return mask & STRINGS ? REDACTED_PLACEHOLDER : redactSecretsInText(value);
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
  if (typeof value === "object" && value !== undefined) {
    const out: Record<string, JsonValue> = {};
    const record = value as Record<string, unknown>;
    const paired = pairMask(record);
    for (const [field, item] of Object.entries(record)) {
      const kept = scrub(item, field, field.toLowerCase() === "value" ? mask | paired : mask);
      if (kept !== undefined) out[field] = kept;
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
