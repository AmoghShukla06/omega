// What a public share link may show: one concern. The snapshot is the trace-tree answer, redacted once at creation and
// again on every read (so a secret Studio learned since is masked too). Redaction that throws is a refusal, never a pass.

import { isSensitiveSecretFieldName, redactSecretsInText, REDACTED_PLACEHOLDER, type JsonValue } from "@omega/core";
import type { StudioSecretSet } from "../http/redaction.js";
import { redactStudioValue } from "../http/redaction.js";

/** Fields that name a person, a connection or the request's own credentials: dropped, whatever their value. */
const WITHHELD = /^(headers?|env|environment|cookies?|authorization|credentials?|connector|connectors?|connectorConfig|presetContext|memory|memories|email|emails|userId|userEmail|authUser|files?|artifacts?|bytes)$/i;
const NEVER_NUMBER = /secret|password|passphrase|apikey/i;

/**
 * The share's copy of `value`, found under `key`. Below a secret name (`secretAbove`) every string is masked, at any depth,
 * while arrays and objects keep their shape.
 */
function scrub(value: unknown, key?: string, secretAbove = false): JsonValue | undefined {
  if (key !== undefined && WITHHELD.test(key)) return undefined;
  const secret = secretAbove || (key !== undefined && isSensitiveSecretFieldName(key));
  if (typeof value === "string") return secret ? REDACTED_PLACEHOLDER : redactSecretsInText(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    // A count named after tokens (inputTokens) is public data; a number that is a secret by name is not.
    return typeof value === "number" && key !== undefined && NEVER_NUMBER.test(key) ? REDACTED_PLACEHOLDER : value;
  }
  if (Array.isArray(value)) return value.map((item) => scrub(item, undefined, secret) ?? null);
  if (typeof value === "object" && value !== undefined) {
    const out: Record<string, JsonValue> = {};
    for (const [name, item] of Object.entries(value)) {
      const kept = scrub(item, name, secret);
      if (kept !== undefined) out[name] = kept;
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
