import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cutForDisplay } from "../display-cut.js";
import { exchangeCodeForTokens } from "./oauth-flow.js";
import type { ConnectOAuthProviderConfig } from "./providers.js";
import { TOKEN_ERROR_BODY_READ_LIMIT, TOKEN_ERROR_BODY_WITHHELD } from "./token-error-body.js";

// fi-security binding ruling (group S1): a display cut, or the token error body's 64K read cap, that ends
// inside a REGISTERED value (a credential-named environment value or a saved key) must not leave the value's start
// behind, and a registered value wholly inside a short body must be masked too (the <= 500 return path). The whole text
// is masked for registered values before any cut. Where the read cap loses the value's tail, no prefix of
// DISPLAY_CUT_PREFIX_MIN (3) or more characters may remain. Values are synthetic. Every case drives the real
// `exchangeCodeForTokens` (connect/oauth-flow.ts) with a stubbed token endpoint, except the cutForDisplay ones.

// The registered value holds a space (a run-ending character), so dropping the trailing token run at a cut does not
// remove all of it. Its first character "Z" appears in no filler, label or placeholder, so a one-character prefix is
// detectable too.
const VALUE = "Zq7mPx2KwL9rT4vN Hc8sWd3YbF6gJ1eA";
const ENV_NAME = "OMEGA_STRADDLE_FOO_API_KEY";
const PLACEHOLDER = "[redacted]";
const DISPLAY_MAX = 500;
const CODE = "4/0AeaYSHBxQk9vR2mT7wLscAbD8nFq";
const VERIFIER = "dBjftJe94CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const PROVIDER: ConnectOAuthProviderConfig = {
  vendor: "anthropic",
  clientId: "omega-test-client",
  authorizeUrl: "https://auth.example.test/oauth/authorize",
  tokenUrl: "https://auth.example.test/oauth/token",
  scopes: ["test:read"],
  confidence: "high"
};
/** Offsets: characters of the value before the cut (1, 2 and 3 included; 17 and on pass the value's space). */
const OFFSETS = [1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 17, 18, 20, 24, 30] as const;

let home: string | undefined;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-straddle-"));
  process.env.OMEGA_HOME = home;
  process.env[ENV_NAME] = VALUE;
});
afterEach(async () => {
  delete process.env[ENV_NAME];
  delete process.env.OMEGA_HOME;
  if (home !== undefined) await rm(home, { recursive: true, force: true });
  home = undefined;
});

/** A secret-shaped run the shape screen masks whole ("sk-proj-..." of `length` characters, no "Z"). */
function skRun(length: number): string {
  return `sk-proj-${"a1B2c3D4e5".repeat(Math.ceil(length / 10) + 1)}`.slice(0, length);
}

/** The lengths k (from `min`) for which `out` holds the value's first k characters. */
function prefixLeaks(out: string, min = 1): number[] {
  const leaks: number[] = [];
  for (let k = min; k <= VALUE.length; k += 1) if (out.includes(VALUE.slice(0, k))) leaks.push(k);
  return leaks;
}

/** Longest leaked prefix, for a readable failure. */
function leakNote(out: string, min = 1): string | undefined {
  const leaks = prefixLeaks(out, min);
  return leaks.length === 0 ? undefined : `leaks ${JSON.stringify(VALUE.slice(0, leaks[leaks.length - 1]!))}`;
}

/** The message of the failed exchange when the token endpoint answers `respond()`. */
async function exchangeMessage(respond: () => Response): Promise<string> {
  const fetchImpl = (async () => respond()) as unknown as typeof fetch;
  try {
    await exchangeCodeForTokens({ provider: PROVIDER, code: CODE, verifier: VERIFIER, redirectUri: "http://127.0.0.1:1/callback", fetch: fetchImpl, now: () => 0 });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the token exchange to fail");
}

/** A streamed 400 answer (the reader path, read cap at :60-76 and withoutTrailingToken at :94). */
function streamed(body: string): () => Response {
  return () => new Response(body, { status: 400, headers: { "content-type": "text/plain" } });
}

/** A 400 answer with no body stream, read through `text()` (the :53 `whole.slice(0, maxBytes)` path). */
function textOnly(body: string): () => Response {
  return () => ({ ok: false, status: 400, body: null, text: async () => body }) as unknown as Response;
}

describe("S1 screenedTokenErrorText via exchangeCodeForTokens: the <= 500 return path (:385)", () => {
  it("a registered value wholly inside a short error body is masked ([redacted]) and no prefix byte is shown", async () => {
    const bodies: readonly (readonly [body: string, kept: string])[] = [
      [`{"error":"invalid_client","error_description":"client key ${VALUE} rejected"}`, `{"error":"invalid_client","error_description":"client key ${PLACEHOLDER} rejected"}`],
      [`${VALUE} is not a valid client secret`, `${PLACEHOLDER} is not a valid client secret`],
      [`error: invalid api key: ${VALUE}`, `error: invalid api key: ${PLACEHOLDER}`],
      [`{"error":"unauthorized","key":"${VALUE}","hint":"rotate it"}`, `{"error":"unauthorized","key":"${PLACEHOLDER}","hint":"rotate it"}`]
    ];
    const violations: string[] = [];
    for (const [body, kept] of bodies) {
      expect(body.length).toBeLessThanOrEqual(DISPLAY_MAX);
      const message = await exchangeMessage(streamed(body));
      const leak = leakNote(message);
      if (leak !== undefined) violations.push(`${leak}: ${message}`);
      if (!message.includes(`token exchange failed: 400 ${kept}`)) violations.push(`kept text ${JSON.stringify(kept)} missing: ${message}`);
    }
    expect(violations, "registered value shown on the <= 500 return path").toEqual([]);
  });

  it("a large body the shape screen shrinks to <= 500 characters still masks a registered value it carries", async () => {
    const body = `{"error":"invalid_request","error_description":"rejected ${skRun(20_000)} for key ${VALUE} (client omega-test-client)"}`;
    expect(body.length).toBeGreaterThan(DISPLAY_MAX);
    const message = await exchangeMessage(streamed(body));
    const violations: string[] = [];
    const leak = leakNote(message);
    if (leak !== undefined) violations.push(`${leak}: ${message}`);
    const kept = `"error_description":"rejected ${PLACEHOLDER} for key ${PLACEHOLDER} (client omega-test-client)"`;
    if (!message.includes(kept)) violations.push(`kept text missing: ${message}`);
    expect(violations, "registered value shown after the screen shrank the body").toEqual([]);
  });
});

/**
 * A body whose registered value starts `k` characters before the read cap: `error: <sk run> VALUE...`, so the read text
 * ends with the value's first k characters and the screen shrinks the rest to "[redacted]" (the reported
 * "error: [redacted] Zq7mPx2KwL9rT4vN"). With `whole`, the value also appears whole near the start.
 */
function cappedBody(k: number, whole: boolean): string {
  const head = whole ? `error: key ${VALUE} refused; ` : "error: ";
  const before = TOKEN_ERROR_BODY_READ_LIMIT - k;
  const run = skRun(before - head.length - 1);
  const body = `${head}${run} ${VALUE} was not accepted by the token endpoint`;
  expect(body.slice(before, TOKEN_ERROR_BODY_READ_LIMIT)).toBe(VALUE.slice(0, k));
  return body;
}

/** Read-cap requirement: no prefix of 3+ characters; withheld, or the kept text with "[redacted]". */
function readCapViolations(k: number, message: string, whole: boolean): string[] {
  const violations: string[] = [];
  const leak = leakNote(message, 3);
  if (leak !== undefined) violations.push(`k=${k} ${leak}: ${JSON.stringify(message.slice(0, 120))}`);
  if (!message.startsWith("token exchange failed: 400 ")) violations.push(`k=${k} status prefix missing`);
  const withheld = message.includes(TOKEN_ERROR_BODY_WITHHELD);
  const kept = whole ? `error: key ${PLACEHOLDER} refused; ${PLACEHOLDER}` : `error: ${PLACEHOLDER}`;
  if (!withheld && !message.includes(kept)) violations.push(`k=${k} neither withheld nor ${JSON.stringify(kept)}: ${JSON.stringify(message.slice(0, 120))}`);
  return violations;
}

// Each read-cap case screens 15 bodies of 64 KiB through the real exchange; the default 5 s is too short on a loaded host.
describe("S1 screenedTokenErrorText via exchangeCodeForTokens: a registered value straddling the 64K read cap", () => {
  it("streamed body (:60-76 cap, :94 withoutTrailingToken): no prefix of 3+ characters at any offset", async () => {
    const violations: string[] = [];
    for (const k of OFFSETS) violations.push(...readCapViolations(k, await exchangeMessage(streamed(cappedBody(k, false))), false));
    expect(violations, "registered value's start shown at the read cap").toEqual([]);
  }, 60_000);

  it("body without a stream (:53 whole.slice(0, maxBytes)): no prefix of 3+ characters at any offset", async () => {
    const violations: string[] = [];
    for (const k of OFFSETS) violations.push(...readCapViolations(k, await exchangeMessage(textOnly(cappedBody(k, false))), false));
    expect(violations, "registered value's start shown at the text() read cap").toEqual([]);
  }, 60_000);

  it("the value also whole before the cap: [redacted] there, the text before it kept, no prefix of 3+ characters", async () => {
    const violations: string[] = [];
    for (const k of OFFSETS) violations.push(...readCapViolations(k, await exchangeMessage(streamed(cappedBody(k, true))), true));
    expect(violations, "registered value shown with a whole copy before the read cap").toEqual([]);
  }, 60_000);
});

describe("cutForDisplay threshold constant (display-cut.ts)", () => {
  it("exports DISPLAY_CUT_PREFIX_MIN = 3 (the token-error-body screen's VALUE_PREFIX_MIN)", async () => {
    const module = (await import("../display-cut.js")) as Record<string, unknown>;
    expect(module.DISPLAY_CUT_PREFIX_MIN, "display-cut.ts DISPLAY_CUT_PREFIX_MIN").toBe(3);
  });

  it("a cut ending 1..30 characters into a registered value joined to the text before it leaves no prefix byte", () => {
    const violations: string[] = [];
    for (const k of OFFSETS) {
      const lead = `note: key ${VALUE} was seen; ab cd ef `;
      const text = `${lead}keyx${VALUE} tail text after it`;
      const max = lead.length + "keyx".length + k;
      const out = cutForDisplay(text, max);
      const leak = leakNote(out);
      if (leak !== undefined) violations.push(`k=${k} ${leak}: ${JSON.stringify(out)}`);
      if (!out.startsWith(`note: key ${PLACEHOLDER} was seen; ab cd ef `)) violations.push(`k=${k} kept text missing: ${JSON.stringify(out)}`);
    }
    expect(violations, "cutForDisplay left a registered value's start").toEqual([]);
  });
});
