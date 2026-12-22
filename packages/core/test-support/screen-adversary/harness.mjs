// adversary harness (test support, ships nothing). Rebuilt from the call sites of the r6 adversary scripts and
// from the helpers of untrusted-tool-result-screen-secret-veto.test.ts. A root is a checkout whose @omega/core dist is
// built; every root is passed in by the caller.
import { pathToFileURL } from "node:url";
import { join } from "node:path";

/** The marker the injection screen puts over a span flagged as an instruction override. */
export const MARKER = "[untrusted-instruction removed: instruction_override]";
/** Stands in, in the model-bound text, for a marker or a placeholder (no secret character is one). */
const GAP = "\u0000";

/** The injection screen and the secret screen of the core dist under `root`. */
export async function load(root) {
  const dist = join(root, "packages", "core", "dist");
  const injection = await import(pathToFileURL(join(dist, "untrusted-tool-result-screen.js")).href);
  const secrets = await import(pathToFileURL(join(dist, "runtime-tool-result-screen.js")).href);
  return {
    root,
    screenUntrustedToolResult: injection.screenUntrustedToolResult,
    screenToolResultSecrets: secrets.screenToolResultSecrets,
  };
}

/** A content screen that flags each needle (found by indexOf in the text it is given) as an instruction override. */
export function screenNeedles(...needles) {
  return {
    version: "secret-veto-test/v1",
    screen(text) {
      const found = [];
      for (const needle of needles) {
        const start = text.indexOf(needle);
        if (start >= 0)
          found.push({
            detector: "test.override",
            class: "instruction_override",
            span: { start, end: start + needle.length },
            preview: "override",
          });
      }
      return found;
    },
  };
}

/** The screened string: the screen wraps a string result as `{ result, untrustedContent }`. */
export function resultText(value) {
  if (typeof value === "string") return value;
  const result = value?.result;
  return typeof result === "string" ? result : JSON.stringify(value);
}

/** The injection screen alone (the needle flagged), as text. */
export function screenOnly(m, text, needle) {
  return resultText(m.screenUntrustedToolResult("mcp", text, screenNeedles(needle)).value);
}

/** The injection screen with the needle flagged, then the secret screen, as `modelBoundToolResult` runs them. */
export function run(m, text, needle) {
  const screened = m.screenUntrustedToolResult("mcp", text, screenNeedles(needle));
  return resultText(m.screenToolResultSecrets(screened.value).value);
}

/** The secret screen alone on `text`. */
export function oracle(m, text) {
  return resultText(m.screenToolResultSecrets(text).value);
}

/**
 * The number of characters of `secret` that some run of `size` of its characters covers, where the run is in `out` (each
 * placeholder and marker cut out) and not in `text` with `secret` taken out (so a run the filler holds is not a leak).
 */
export function leakedChars(out, secret, text, size = 4) {
  const bare = out
    .replace(/\[REDACTED:[^\]]*\]/g, GAP)
    .split(MARKER)
    .join(GAP);
  const rest = text.split(secret).join(GAP);
  const hit = new Uint8Array(secret.length);
  for (let i = 0; i + size <= secret.length; i += 1) {
    const piece = secret.slice(i, i + size);
    if (bare.includes(piece) && !rest.includes(piece)) hit.fill(1, i, i + size);
  }
  let count = 0;
  for (const flag of hit) count += flag;
  return count;
}
