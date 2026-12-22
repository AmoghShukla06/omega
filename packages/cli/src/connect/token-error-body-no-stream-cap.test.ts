import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectStorePath } from "./store.js";
import { readStoredSecretValues } from "./stored-secret-values.js";
import { TOKEN_ERROR_BODY_READ_LIMIT, screenedTokenErrorText } from "./token-error-body.js";

// fi-security FOUR-SITES-2: the CLI token error body read cap for a response without a stream (text() read
// whole) sliced the body at 64 KiB before masking it, unlike core's twin (token-endpoint-error-body.ts, which masks the
// whole text first). The saved connect-store keys are read only when the masked text holds a candidate run (16+ letters
// and digits), so a saved key whose head is short groups of letters, straddling the cap after a body with no candidate
// run, was masked in neither the slice nor its cut tail, and its head reached the message. Masked whole first, the key's
// own tail is in the text and the key is masked whole. Values are synthetic.

/** A saved key: short letter groups (no candidate run on their own), then a 20-character letters-and-digits tail. */
const KEY_HEAD = "qvx wyz qvw xyq ";
const KEY = `${KEY_HEAD}${Array.from({ length: 20 }, (_, index) => (index % 2 === 0 ? "QVWXYZ" : "23456789").charAt(index % 6)).join("")}`;
/** An environment value the masker reads on every call (no store read needed), for the control. */
const ENV_NAME = "OME952_NO_STREAM_PROBE_API_KEY";
const ENV_VALUE = `${KEY_HEAD}${"ZYXWVQ".repeat(2)}98765432`;
const DISPLAY_MAX = 500;
/** Characters of the key before the cap: inside each head group, at each space, and into the tail. */
const OFFSETS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 17, 20, 24, 30] as const;
/** Each looped case screens 19 bodies of 64 KiB (about 2 s each alone); with a full suite in parallel 60 s is too short. */
const CAP_CASES_TIMEOUT_MS = 180_000;

let home: string | undefined;
const saved = { HOME: process.env.HOME, OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_PROFILE: process.env.OMEGA_PROFILE };

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-ref952-cap-"));
  process.env.HOME = path.join(home, "home");
  process.env.OMEGA_HOME = path.join(home, "omega");
  delete process.env.OMEGA_PROFILE;
  await mkdir(process.env.HOME, { recursive: true });
});

afterEach(async () => {
  delete process.env[ENV_NAME];
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  if (home !== undefined) await rm(home, { recursive: true, force: true });
  home = undefined;
});

async function saveKey(key: string): Promise<void> {
  const store = connectStorePath(process.env);
  await mkdir(path.dirname(store), { recursive: true });
  await writeFile(store, JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: key } } }), { mode: 0o600 });
  const read = readStoredSecretValues(process.env);
  if (read.unreadable || read.values.length !== 1 || read.values[0] !== key) throw new Error("the saved key was not read back from the connect store");
}

/**
 * `error: sk-<letters>` up to `k` characters before the read cap (one run the secret-shape screen masks whole, with no
 * digit, so no candidate run), then `value`, then a tail. With `candidate`, the run holds digits (a candidate run).
 */
function cappedBody(value: string, k: number, candidate = false): string {
  const head = "error: ";
  const before = TOKEN_ERROR_BODY_READ_LIMIT - k;
  const letters = candidate ? "a1B2c3D4e5" : "abcdefghij";
  const run = `sk-proj-${letters.repeat(Math.ceil(before / letters.length))}`.slice(0, before - head.length - 1);
  const body = `${head}${run} ${value} was not accepted by the token endpoint`;
  expect(body.slice(before, TOKEN_ERROR_BODY_READ_LIMIT)).toBe(value.slice(0, k));
  return body;
}

/** A 400 answer with no body stream, read through `text()` (token-error-body.ts's no-stream read cap). */
function textOnly(body: string): Response {
  return { ok: false, status: 400, body: null, text: async () => body } as unknown as Response;
}

/** Leaks of `value`'s start in `out`: a start (any length) where `out` ends, and its first 3 characters anywhere. */
function startLeaks(out: string, value: string): string[] {
  const leaks: string[] = [];
  for (let length = value.length; length >= 1; length -= 1) {
    if (out.endsWith(value.slice(0, length))) {
      leaks.push(`ends with a ${length}-character start`);
      break;
    }
  }
  if (out.includes(value.slice(0, 3))) leaks.push("holds its first 3 characters");
  return leaks;
}

describe("FOUR-SITES-2: a body without a stream is masked whole before the 64 KiB read cap", () => {
  it("FS2-RED-1: a saved key straddling the cap after a body with no candidate run shows no start of itself", async () => {
    await saveKey(KEY);
    const violations: string[] = [];
    for (const k of OFFSETS) {
      const out = await screenedTokenErrorText(textOnly(cappedBody(KEY, k)), [], DISPLAY_MAX);
      const leaks = startLeaks(out, KEY);
      if (leaks.length > 0) violations.push(`k=${k}: ${leaks.join(", ")}`);
    }
    expect(violations, "saved key's start shown at the no-stream read cap").toEqual([]);
  }, CAP_CASES_TIMEOUT_MS);

  it("FS2-RED-2: the saved key straddling the cap reads as the placeholder, as core's twin shows it", async () => {
    await saveKey(KEY);
    // 20 characters of the key before the cap: masked whole, the placeholder ends 10 characters before the cap.
    const out = await screenedTokenErrorText(textOnly(cappedBody(KEY, 20)), [], DISPLAY_MAX);
    expect(out.startsWith("error: [redacted] [redacted] was not")).toBe(true);
    expect(startLeaks(out, KEY)).toEqual([]);
  });
});

describe("controls", () => {
  it("FS2-CTL-1: a credential-named environment value straddling the no-stream cap shows no start (read without the store)", async () => {
    process.env[ENV_NAME] = ENV_VALUE;
    const violations: string[] = [];
    for (const k of OFFSETS) {
      const leaks = startLeaks(await screenedTokenErrorText(textOnly(cappedBody(ENV_VALUE, k)), [], DISPLAY_MAX), ENV_VALUE);
      if (leaks.length > 0) violations.push(`k=${k}: ${leaks.join(", ")}`);
    }
    expect(violations).toEqual([]);
  }, CAP_CASES_TIMEOUT_MS);

  it("FS2-CTL-2: with a candidate run before the cap the saved key is read and shows no start", async () => {
    await saveKey(KEY);
    const violations: string[] = [];
    for (const k of OFFSETS) {
      const leaks = startLeaks(await screenedTokenErrorText(textOnly(cappedBody(KEY, k, true)), [], DISPLAY_MAX), KEY);
      if (leaks.length > 0) violations.push(`k=${k}: ${leaks.join(", ")}`);
    }
    expect(violations).toEqual([]);
  }, CAP_CASES_TIMEOUT_MS);

  it("FS2-CTL-3: a streamed body straddling the cap is read up to the cap only (the reader path)", async () => {
    await saveKey(KEY);
    const out = await screenedTokenErrorText(new Response(cappedBody(KEY, 8, true), { status: 400 }), [], DISPLAY_MAX);
    expect(out).not.toContain("was not accepted");
    expect(startLeaks(out, KEY)).toEqual([]);
  });

  it("FS2-CTL-4: a short body without a stream and nothing to mask is shown as written", async () => {
    const body = '{"error":"invalid_grant","error_description":"code expired"}';
    expect(await screenedTokenErrorText(textOnly(body), [], DISPLAY_MAX)).toBe(body);
  });
});
