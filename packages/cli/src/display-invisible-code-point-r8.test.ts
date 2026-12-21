// r8 item 5 (lens r7 P2-5): a saved connect-store key with an invisible code point in its head (U+2028, U+2029,
// a tag character U+E0000-U+E007F, a variation selector U+E0100-U+E01EF), followed by a string-to-end introducer,
// shows no key character (a string introducer that runs to the end, or one ended by BEL or ST after the key).
// environment-variable-name.ts readScopeOf removed DISPLAY_INVISIBLE_CHARACTERS, so the key was
// read, but the matching views (ignorableViews) skipped by UTF-16 unit with Cc/Cf/Default_Ignorable only: U+2028 and
// U+2029 are Zl/Zp, and a tag or variation selector is a surrogate pair, so no view rejoined the key and the head
// before the introducer showed. Sites: DIRECT displayText, F1-region (wrongRegionMessage bundle_invalid), S1
// (screenedTokenErrorText).
// Keys are synthetic, drawn per case from crypto.randomBytes over [A-Z0-9] without every character of the site's
// static output (the site run with no key saved) and the fixture words. Assertion: 0 key characters in the output once
// C0, C1 and ESC are removed. Messages hold ids, offsets and counts only.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectStorePath } from "./connect/store.js";
import { readStoredSecretValues } from "./connect/stored-secret-values.js";
import { screenedTokenErrorText } from "./connect/token-error-body.js";
import { wrongRegionMessage } from "./deploy-region.js";
import { displayText } from "./display-cut.js";

const KEY_LENGTH = 24;
const REPS = 3;
const INVISIBLES: ReadonlyArray<readonly [string, string]> = [
  ["U+2028", "\u2028"], ["U+2029", "\u2029"], ["U+E0001", "\u{e0001}"], ["U+E0041", "\u{e0041}"], ["U+E007F", "\u{e007f}"],
  ["U+E0100", "\u{e0100}"], ["U+E01EF", "\u{e01ef}"]
];
const INTRODUCERS: ReadonlyArray<readonly [string, string, string]> = [
  ["no introducer", "", ""], ["ESC P", "\u001bP", ""], ["ESC ]", "\u001b]", ""], ["ESC _", "\u001b_", ""], ["U+0090", "\u0090", ""], ["U+009D", "\u009d", ""],
  ["ESC ] ... BEL", "\u001b]", "\u0007"], ["ESC P ... ESC \\", "\u001bP", "\u001b\\"], ["U+009D ... U+009C", "\u009d", "\u009c"]
];
/** Where the invisible code point goes, and where the introducer goes (characters of the key before each). */
const PLACES: ReadonlyArray<readonly [number, number]> = [[2, 6], [2, 10], [5, 9], [5, 16], [1, 20], [8, 12]];
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;
const CANDIDATES = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const INPUT_BYTES = "P]_\\ ab tail [redacted]";

type Site = { readonly id: string; readonly run: (text: string) => Promise<string> };
const SITES: readonly Site[] = [
  { id: "DIRECT", run: async (text) => displayText(text) },
  { id: "F1-region", run: async (text) => wrongRegionMessage({ error: { code: "bundle_invalid", message: text } }, `tok${randomBytes(16).toString("hex").replace(/[0-9]/gu, "x")}`, []) ?? "" },
  { id: "S1", run: async (text) => screenedTokenErrorText(new Response(text, { status: 400 }), [], 500) }
];

function draw(alphabet: string, length: number): string {
  let out = "";
  const limit = 256 - (256 % alphabet.length);
  while (out.length < length) for (const byte of randomBytes(64)) if (byte < limit && out.length < length) out += alphabet[byte % alphabet.length];
  return out;
}

const savedEnv = { HOME: process.env.HOME, OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_PROFILE: process.env.OMEGA_PROFILE };
const alphabets = new Map<string, string>();

/** Runs `site` on `text` under a fresh HOME, with `key` saved in the connect store when given. */
async function drive(site: Site, text: string, key: string | undefined): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-r8-p25-"));
  try {
    process.env.HOME = path.join(root, "home");
    delete process.env.OMEGA_HOME;
    delete process.env.OMEGA_PROFILE;
    await mkdir(process.env.HOME, { recursive: true });
    if (key !== undefined) {
      const store = connectStorePath(process.env);
      await mkdir(path.dirname(store), { recursive: true });
      await writeFile(store, JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: key } } }), { mode: 0o600 });
      const read = readStoredSecretValues(process.env);
      if (read.unreadable || read.values.length !== 1 || read.values[0] !== key) throw new Error("the saved key was not read back from the connect store");
    }
    return (await site.run(text)).split(root).join("<root>");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A fresh 24-character key over `alphabet` holding a letter and a digit, with no digit in its first `head` characters. */
function freshKey(alphabet: string, head: number): string {
  const letters = [...alphabet].filter((c) => !/[0-9]/u.test(c)).join("");
  for (;;) {
    const key = `${draw(letters, head)}${draw(alphabet, KEY_LENGTH - head)}`;
    if (/[0-9]/u.test(key) && /[A-Z]/u.test(key)) return key;
  }
}

beforeAll(async () => {
  for (const site of SITES) {
    let base = INPUT_BYTES;
    for (let i = 0; i < 3; i += 1) base += ` ${await drive(site, "ab  tail", undefined)}`;
    alphabets.set(site.id, [...CANDIDATES].filter((c) => !base.includes(c)).join(""));
  }
}, 60_000);

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

describe("r8 P2-5: a saved key with an invisible code point in its head, then a string-to-end introducer, shows no key character", () => {
  it("every site's key alphabet holds 4+ letters and 2+ digits", () => {
    for (const site of SITES) {
      const alphabet = alphabets.get(site.id) ?? "";
      expect([...alphabet].filter((c) => /[A-Z]/u.test(c)).length, `${site.id} letters`).toBeGreaterThanOrEqual(4);
      expect([...alphabet].filter((c) => /[0-9]/u.test(c)).length, `${site.id} digits`).toBeGreaterThanOrEqual(2);
    }
  });
  for (const site of SITES) {
    for (const [invName, inv] of INVISIBLES) {
      for (const [introName, intro, end] of INTRODUCERS) {
        it(`${site.id}: ${invName} then ${introName}`, async () => {
          const alphabet = alphabets.get(site.id)!;
          const shown: string[] = [];
          for (const [at, cut] of PLACES) {
            for (let rep = 0; rep < REPS; rep += 1) {
              const key = freshKey(alphabet, rep === 0 ? cut : 0);
              const text = `ab ${key.slice(0, at)}${inv}${key.slice(at, cut)}${intro}${key.slice(cut)}${end} tail`;
              const out = (await drive(site, text, key)).replace(CONTROL, "");
              const n = [...out].filter((c) => alphabet.includes(c)).length;
              if (n > 0) shown.push(`at=${at} cut=${cut} rep=${rep} n=${n}`);
            }
          }
          expect(shown, `${site.id} ${invName} ${introName}`).toEqual([]);
        }, 120_000);
      }
    }
  }
});
