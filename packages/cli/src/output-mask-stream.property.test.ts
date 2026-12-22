import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as cliMain from "./cli-main.js";

// The generative property test (invariants P-I1..P-I6).
// Seeded and bounded. The ORACLE is independent of the production masker: its
// own spelling generator, its own pattern-relative %XX case check, and its own end-of-output checks; it never calls
// the masker's matching, folding, holding or candidate helpers. Every check runs on the CUMULATIVE bytes written after
// EVERY operation (write, end, later write), not only on the final output. Two layers, named in every failure:
//   [class]   OutputMaskStream on its own (values: env, child, warm saved, cold saved, unreadable store);
//   [wrapper] withTypedEchoMaskedOnOutput (the real stdout/stderr byte boundary runMain uses), with the real
//             process-exit hook order: the exit hook ends the streams, then later exit-handler writes arrive.
// Budget: OMEGA_MASK_PROPERTY_CASES (class) and OMEGA_MASK_PROPERTY_WRAPPER_CASES (wrapper); small by default, the
// VM run sets them (20000 / 2000). Fixed seeds; a failure prints its seed and case so it can be replayed.

const CLASS_CASES = Number(process.env.OMEGA_MASK_PROPERTY_CASES ?? "300");
const WRAPPER_CASES = Number(process.env.OMEGA_MASK_PROPERTY_WRAPPER_CASES ?? "40");
const SEED = Number(process.env.OMEGA_MASK_PROPERTY_SEED ?? "1101");
const PLACEHOLDER = "[redacted]";

// ---- the oracle (independent) -------------------------------------------------------------------------------------

/** mulberry32: a small seeded generator. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** The oracle's own supported spellings: raw; JSON-escaped once to three times; percent with upper and lower hex. */
function oracleSpellings(value: string): string[] {
  const spellings = new Set<string>([value]);
  let escaped = value;
  for (let level = 0; level < 3; level += 1) {
    const next = JSON.stringify(escaped).slice(1, -1);
    if (next === escaped) break;
    spellings.add(next);
    escaped = next;
  }
  const upper = encodeURIComponent(value);
  spellings.add(upper);
  let lower = "";
  for (let index = 0; index < upper.length; index += 1) lower += index > 0 && (upper[index - 1] === "%" || upper[index - 2] === "%") ? upper[index]!.toLowerCase() : upper[index];
  spellings.add(lower);
  return [...spellings];
}

/** Positions of `pattern` where hex digits of its own `%XX` escapes may be in either case (pattern-relative). */
function escapeHexPositions(pattern: string): Set<number> {
  const positions = new Set<number>();
  // Only a complete, valid escape: "%" and two hex digits (fi-security on r21: a malformed "%qA" keeps its case).
  for (let index = 0; index + 2 < pattern.length; index += 1) {
    if (pattern[index] === "%" && /^[0-9A-Fa-f]{2}$/u.test(pattern.slice(index + 1, index + 3))) { positions.add(index + 1); positions.add(index + 2); }
  }
  return positions;
}

/** Whether `pattern` occurs in `hay` (escape hex digits compared in any case). */
function occurs(hay: string, pattern: string): boolean {
  const loose = escapeHexPositions(pattern);
  if (loose.size === 0) return hay.includes(pattern);
  outer: for (let at = 0; at + pattern.length <= hay.length; at += 1) {
    for (let index = 0; index < pattern.length; index += 1) {
      const a = hay[at + index]!;
      const b = pattern[index]!;
      if (a === b) continue;
      if (loose.has(index) && a.toLowerCase() === b.toLowerCase()) continue;
      continue outer;
    }
    return true;
  }
  return false;
}

/** The length of the longest proper prefix of `pattern` (at least `min` long) that `hay` ends with, or 0. */
function endsWithPrefix(hay: string, pattern: string, min: number): number {
  const loose = escapeHexPositions(pattern);
  for (let length = Math.min(pattern.length - 1, hay.length); length >= min; length -= 1) {
    let same = true;
    for (let index = 0; index < length && same; index += 1) {
      const a = hay[hay.length - length + index]!;
      const b = pattern[index]!;
      same = a === b || (loose.has(index) && a.toLowerCase() === b.toLowerCase());
    }
    if (same) return length;
  }
  return 0;
}

const isAlnum = (char: string | undefined): boolean => char !== undefined && /^[A-Za-z0-9]$/u.test(char);

/** A string's UTF-8 bytes, one character per byte (the byte adapter the CLI's boundary uses). */
const toBytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

/**
 * Whether the first 4 bytes of `pattern` occur anywhere in `hay` (escape hex digits in any case): a released start of
 * 4 or more bytes of a secret, even with a placeholder after it (fi-security amendment 1). Only checked in cases where
 * the oracle inserted the secret and no ordinary text can contain those bytes (the noise alphabet is disjoint).
 */
function releasedStart(hay: string, pattern: string): boolean {
  return pattern.length >= 4 && occurs(hay, pattern.slice(0, 4));
}

type Failure = { readonly layer: string; readonly invariant: string; readonly seed: number; readonly detail: string };

/**
 * P-I1..P-I4 on the cumulative output `out` after one operation. `final` is true after an end (and after each later
 * write, which ends again). `known` are the in-scope protected spellings (always-on, child, warm, or cold after its
 * read); `admitted` adds cold values in an admitted trigger class (P-I1 covers them).
 */
function checkAfter(out: string, final: boolean, known: readonly string[], admitted: readonly string[], fail: (invariant: string, detail: string) => void, startCheck = true): void {
  for (const spelling of [...known, ...admitted]) if (occurs(out, spelling)) fail("P-I1", `full spelling ${JSON.stringify(spelling.slice(0, 24))} in cumulative output`);
  // P-I2 (amendment 1): no start of 4 or more bytes of an inserted secret is ever released, mid-stream included. Not
  // checked for near-miss cases (ordinary text sharing a secret's start: RL 1698's incidental class, P-I5 instead).
  if (startCheck) for (const spelling of [...known, ...admitted]) if (releasedStart(out, spelling)) fail("P-I2", `a 4-byte start of ${JSON.stringify(spelling.slice(0, 24))} was released`);
  // Prefix exposure is defined at an end (nothing held, nothing pending to resolve it): mid-stream the masker still
  // holds what follows, so a prefix-looking end of the output so far is incidental (fi-security's P-I2 boundary).
  if (!final) return;
  // No exemption for a quote after a placeholder (fi-security on contract r2): the masker writes a quote at an end only
  // where JSON structure is known to follow, so the end checks read the output as it is.
  const end = out;
  for (const spelling of known) {
    const long = endsWithPrefix(end, spelling, 4);
    if (long > 0) fail("P-I2", `output ends with a ${long}-byte proper prefix of ${JSON.stringify(spelling.slice(0, 24))} at an end`);
    const short = endsWithPrefix(end, spelling, 1);
    if (short > 0 && short < 4 && !isAlnum(end[end.length - short - 1])) fail("P-I3", `a ${short}-byte start of ${JSON.stringify(spelling.slice(0, 24))} at the end, not glued after a letter or digit`);
  }
}

/** The index of the first byte of `written` that is not the next input byte in order (a subsequence check), if any. */
function notAnInputSubsequence(written: string, input: string): number | undefined {
  let at = 0;
  for (let index = 0; index < written.length; index += 1) {
    at = input.indexOf(written[index]!, at) + 1;
    if (at === 0) return index;
  }
  return undefined;
}

// ---- case generation -----------------------------------------------------------------------------------------------

const NOISE = "ghijkmnopqrstuvwxyz ,.:;!?()<>";
type ValueClass = "env" | "child" | "warm" | "cold" | "unreadable";
type Shape = "hexFirst" | "base64" | "quoteBackslash" | "allLetters" | "allDigits" | "multibyte" | "long" | "bookended" | "selfOverlap";
/** One generated case: the writes, where the end falls, the later writes, and which checks apply. */
type Case = { cls: ValueClass; value: string; writes: string[]; late: string[]; noiseOnly: boolean; nearMiss?: boolean; json?: boolean; unrelatedLate?: boolean };

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)]!;
}

function makeValue(random: () => number, shape: Shape): string {
  const take = (alphabet: string, length: number): string => Array.from({ length }, () => pick(random, [...alphabet])).join("");
  const length = 16 + Math.floor(random() * 32);
  switch (shape) {
    case "hexFirst": return pick(random, [..."ABCDEF"]) + take("abcdef0123456789XYZ", length - 1);
    case "base64": return take("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", 6) + "+" + take("ABCDEFabcdef0123456789", length - 10) + "/=" + "1";
    case "quoteBackslash": return `${take("ABCDEF0123456789", 6)}"${take("ABCDEF0123456789", 6)}\\${take("ABCDEF0123456789", length - 14)}`;
    case "allLetters": return take("ABCDEFGHJKLMNOPQRSTUVWXYZabcdef", length);
    case "allDigits": return take("0123456789", 8 + Math.floor(random() * 8));
    case "multibyte": return `é${take("ABCDEF0123456789", length - 2)}✓`;
    case "long": return `A1${take("ABCDEF0123456789", 8998)}`;
    // r21 review: a value with a quote at each end (its copies can overlap on the quote) and a self-overlapping value.
    case "bookended": return `"${take("ABCDEFabcdef0123456789", length - 2)}"`;
    case "selfOverlap": {
      // Letters disjoint from NOISE, so ordinary text never starts or continues it.
      const block = take("ABCDEFabcdef", 1 + Math.floor(random() * 4)) + take("0123456789", 1 + Math.floor(random() * 3));
      return block.repeat(Math.ceil(length / block.length)).slice(0, length);
    }
  }
}

const LEADS = ["", "%", "%2", "\\", '"', "abc", "x ", "token=", ": "];
/** Marker spellings source-side redactors emit, one per head and case, and the truncation suffixes. */
const MARKERS = ["[redacted]", "[REDACTED:SENSITIVE_ENV]", "[redacted:sha256:0123456789ab]", "<redacted>", "[secret]", "***", "\u2022\u2022\u2022\u2022", "...", "\u2026", "... (+12 more characters)"];

/** The length of the longest proper prefix of `text` that is also its suffix (its overlapping copies' shift). */
function border(text: string): number {
  const table = Array.from({ length: text.length }, () => 0);
  for (let index = 1, length = 0; index < text.length; index += 1) {
    while (length > 0 && text[index] !== text[length]) length = table[length - 1]!;
    if (text[index] === text[length]) length += 1;
    table[index] = length;
  }
  return text.length === 0 ? 0 : table[text.length - 1]!;
}

/**
 * Ordinary text that is close to a spelling but none of them (r21 review OPS-06): a literal A-F letter of a percent
 * spelling in the other case, or a spelling with its last character changed. Undefined when none can be made.
 */
function nearMissOf(random: () => number, spellings: readonly string[]): string | undefined {
  const spelling = pick(random, spellings);
  // A near miss of an overlength value still holds whole segments of it (masked by contract): not ordinary text.
  if (spelling.length > 8192) return undefined;
  const escapes = escapeHexPositions(spelling);
  const literal = [...spelling].flatMap((char, index) => (/[A-Fa-f]/u.test(char) && !escapes.has(index) ? [index] : []));
  let near: string;
  if (spelling.includes("%") && literal.length > 0 && random() < 0.7) {
    const at = pick(random, literal);
    const char = spelling[at]!;
    near = spelling.slice(0, at) + (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase()) + spelling.slice(at + 1);
  } else {
    near = `${spelling.slice(0, -1)}${spelling.endsWith("g") ? "h" : "g"}`;
  }
  return spellings.some((other) => occurs(near, other)) ? undefined : near;
}

/** One case: the stream of writes, where the end falls, and the later writes. */
function makeCase(random: () => number): Case {
  const cls = pick(random, ["env", "child", "warm", "cold", "unreadable"] as const);
  const shapes: Shape[] = cls === "cold" ? ["hexFirst", "base64", "quoteBackslash", "selfOverlap"] : cls === "env" || cls === "child" ? ["hexFirst", "base64", "quoteBackslash", "allLetters", "allDigits", "multibyte", "long", "bookended", "selfOverlap"] : ["hexFirst", "base64", "quoteBackslash", "allLetters", "multibyte", "bookended", "selfOverlap"];
  const value = makeValue(random, pick(random, shapes));
  const noiseOnly = random() < 0.15;
  const spellings = oracleSpellings(value);
  let spelling = pick(random, spellings);
  if (spelling.includes("%") && random() < 0.5) spelling = spelling.replace(/%([0-9A-Fa-f]{2})/gu, (_m, hex: string) => `%${[...hex].map((c) => (random() < 0.5 ? c.toLowerCase() : c.toUpperCase())).join("")}`);
  const noise = (): string => Array.from({ length: Math.floor(random() * 12) }, () => pick(random, [...NOISE])).join("");
  // A JSON line holding the value (as a string, inside a string, and as a number when it is one): the output must parse.
  if (!noiseOnly && cls !== "unreadable" && random() < 0.15) {
    const record: Record<string, unknown> = { id: noise(), key: value, note: `x${value}y` };
    if (/^[1-9][0-9]*$/u.test(value)) record.n = Number(value);
    const line = `${random() < 0.5 ? JSON.stringify(record) : JSON.stringify(record, undefined, 2)}\n`;
    return { cls, value, writes: splitRandom(random, line, 1 + Math.floor(random() * 6)), late: [], noiseOnly: false, json: true };
  }
  let text = noise();
  let nearMiss = false;
  if (noiseOnly && random() < 0.4) {
    const near = nearMissOf(random, spellings);
    if (near !== undefined) {
      text += pick(random, LEADS) + near + noise();
      nearMiss = true;
    }
  }
  if (!noiseOnly) {
    const copies = 1 + Math.floor(random() * 2);
    for (let copy = 0; copy < copies; copy += 1) {
      text += pick(random, LEADS) + spelling;
      // Overlapping copies (r21 review SEC-01): the next copy starts inside this one, on a shared border.
      const shared = border(spelling);
      if (shared > 0 && random() < 0.5) text += spelling.slice(shared);
      text += noise();
    }
    // What a source-side redactor leaves, a start of 4 or more
    // bytes of the spelling glued to a marker head. Known values only (env, child, warm: a 4..15-byte start of a cold
    // or unreadable value is not a trigger or candidate run). P-I2 applies: that start is never released.
    if ((cls === "env" || cls === "child" || cls === "warm") && random() < 0.2) {
      text += pick(random, LEADS) + spelling.slice(0, 4 + Math.floor(random() * (spelling.length - 4))) + pick(random, MARKERS) + noise();
    }
  }
  // Where the end falls: after a newline, right after a whole spelling with unrelated later writes, or (sometimes)
  // inside the last spelling, its rest arriving later.
  let late: string[] = [];
  if (!noiseOnly && cls !== "unreadable" && random() < 0.15) {
    text += pick(random, LEADS) + spelling;
    late = splitRandom(random, `${pick(random, [" ", ",", "!", "?"])}${noise()}\n`, 1 + Math.floor(random() * 2));
    return { cls, value, writes: splitRandom(random, text, 1 + Math.floor(random() * 6)), late, noiseOnly, unrelatedLate: true };
  }
  if (!noiseOnly && random() < 0.4) {
    const at = text.lastIndexOf(spelling) + 1 + Math.floor(random() * (spelling.length - 1));
    const rest = text.slice(at);
    text = text.slice(0, at);
    late = splitRandom(random, rest + (random() < 0.5 ? "\n" : noise() + "\n"), 1 + Math.floor(random() * 3));
    if (random() < 0.3) late.splice(Math.floor(random() * late.length), 0, "");
  } else {
    text += "\n";
  }
  return { cls, value, writes: splitRandom(random, text, 1 + Math.floor(random() * 6)), late, noiseOnly, nearMiss };
}

function splitRandom(random: () => number, text: string, parts: number): string[] {
  const cuts = Array.from({ length: parts - 1 }, () => Math.floor(random() * (text.length + 1))).sort((a, b) => a - b);
  const pieces: string[] = [];
  let from = 0;
  for (const cut of cuts) { pieces.push(text.slice(from, cut)); from = cut; }
  pieces.push(text.slice(from));
  return pieces;
}

// ---- [class] layer ---------------------------------------------------------------------------------------------------

type Stream = { push(piece: string): string; flush(): string; readonly hasTriggered: boolean; readonly failure?: string };
const OutputMaskStream = (cliMain as unknown as { readonly OutputMaskStream?: new (sources: Record<string, unknown>) => Stream }).OutputMaskStream;

describe("[class] property: the masker's cumulative output over seeded cases", () => {
  it(`P-I1..P-I5 hold for ${CLASS_CASES} seeded cases (seed ${SEED}) and every mandatory regression`, () => {
    expect(OutputMaskStream).toBeTypeOf("function");
    const failures: Failure[] = [];
    const cases: readonly { readonly seed: number; readonly fixed?: Case; readonly expect?: string }[] = [...mandatoryRegressions(), ...Array.from({ length: CLASS_CASES }, (_, index) => ({ seed: SEED * 100_000 + index }))];
    // Coverage accounting (fi-security on r4): cases generated and executed, by class and kind, reported as one line.
    const counts: Record<string, number> = {};
    const tally = (key: string): void => { counts[key] = (counts[key] ?? 0) + 1; };
    for (const entry of cases) {
      const random = generator(entry.seed);
      const generated: Case = entry.fixed ?? makeCase(random);
      tally(`class:${generated.cls}${generated.json === true ? ":json" : ""}${generated.nearMiss === true ? ":nearMiss" : ""}${generated.unrelatedLate === true ? ":unrelatedLate" : ""}${generated.noiseOnly ? ":noiseOnly" : ""}${entry.fixed !== undefined ? ":mandatory" : ""}`);
      // Bytes (fi-security amendment 2): every spelling and every chunk through the latin1 byte adapter, and chunks
      // split again at byte positions (inside multibyte characters too).
      const spellings = oracleSpellings(generated.value).map(toBytes);
      const byteWrites = generated.writes.flatMap((piece) => (entry.fixed !== undefined ? [toBytes(piece)] : splitRandom(random, toBytes(piece), 1 + Math.floor(random() * 2))));
      const byteLate = generated.late.map(toBytes);
      const always = generated.cls === "env" || generated.cls === "child" ? spellings : [];
      const saved = generated.cls === "warm" || generated.cls === "cold" ? spellings : [];
      // The fixture records its own reads of the saved set (fi-security: the oracle's evidence, not the masker's flag).
      let gatedCalls = 0;
      const stream = new OutputMaskStream!({
        always,
        triggers: [],
        candidateRuns: true,
        gated: () => { gatedCalls += 1; return saved; },
        gatedFailClosed: () => generated.cls === "unreadable",
        placeholder: PLACEHOLDER,
        // JSON lines run with the JSON promise (contract r5); everything else is free text.
        jsonMode: generated.json === true
      });
      let out = "";
      if (generated.cls === "warm") {
        out += stream.push("id run_01HF8Z5K3Q9V7N2M4X\n");
        if (gatedCalls === 0) failures.push({ layer: "class", invariant: "P-READ", seed: entry.seed, detail: "the warm setup read did not happen" });
      }
      const fail = (invariant: string, detail: string): void => {
        failures.push({ layer: "class", invariant, seed: entry.seed, detail: `${detail} | cls=${generated.cls} value=${JSON.stringify(generated.value.slice(0, 40))} writes=${JSON.stringify(generated.writes).slice(0, 300)} late=${JSON.stringify(generated.late).slice(0, 200)} out=${JSON.stringify(out.slice(-120))}` });
      };
      const scope = (): { known: string[]; admitted: string[] } => {
        if (generated.cls === "env" || generated.cls === "child") return { known: spellings, admitted: [] };
        if (generated.cls === "warm") return { known: spellings, admitted: [] };
        // Known once the fixture observed its saved set being read (its own record, not the masker's flag).
        if (generated.cls === "cold") return gatedCalls > 0 ? { known: spellings, admitted: [] } : { known: [], admitted: spellings };
        return { known: [], admitted: [] };
      };
      const stateBound = (): void => {
        const internal = stream as unknown as { held?: string; pending?: { text: string } };
        // The longest ADMITTED spelling (fi-security amendment 3): longer values are masked as 8192-byte segments.
        const longest = Math.min(8192, Math.max(16, ...spellings.map((spelling) => spelling.length)));
        if ((internal.held ?? "").length > Math.max(8192, 2 * longest)) fail("P-I4", `held ${(internal.held ?? "").length} bytes`);
        if ((internal.pending?.text.length ?? 0) > Math.max(longest, 2)) fail("P-I4", `pending ${internal.pending?.text.length} bytes`);
      };
      const prefixLength = out.length;
      const startCheck = generated.nearMiss !== true;
      for (const piece of byteWrites) {
        out += stream.push(piece);
        const { known, admitted } = scope();
        checkAfter(out.slice(prefixLength), false, known, admitted, fail, startCheck);
        stateBound();
      }
      out += stream.flush();
      let { known, admitted } = scope();
      checkAfter(out.slice(prefixLength), true, known, admitted, fail, startCheck);
      stateBound();
      for (const piece of byteLate) {
        out += stream.push(piece) + stream.flush();
        ({ known, admitted } = scope());
        checkAfter(out.slice(prefixLength), true, known, admitted, fail, startCheck);
        stateBound();
      }
      // JSON mode: a line holding a key-character value (no quote, backslash or
      // control byte: the parse promise's domain, decided from the generated value, not the masker) stays parseable;
      // any other value is still masked, and the line either parses or the stream failed closed ("unparseable-json").
      // The closed outcome this case is independently expected to take, else none.
      let closedExpected = false;
      if (generated.json === true) {
        const inDomain = !/["\\\u0000-\u001f]/u.test(generated.value);
        let parses = true;
        try {
          JSON.parse(Buffer.from(out.slice(prefixLength), "latin1").toString("utf8"));
        } catch {
          parses = false;
        }
        // A number token is quoted only when the store was read (and readable) and no protected spelling holds a quote
        // (contract r6, fi-security). The case grammar identifies the one in-domain closed case independently: the record's
        // number equals the value (written exactly) and no read happened before it (none happened at all: a closed failure
        // withholds the rest, so no read follows it). Every other in-domain JSON case must parse with no failure.
        const numberCase = /^[1-9][0-9]*$/u.test(generated.value) && JSON.stringify(Number(generated.value)) === generated.value;
        // Whether a read must happen before the number, from the input alone: a candidate run (16+ key characters with a
        // letter and a digit; the generator's other fields hold none) in the line before the "n" field, or the warm setup.
        const joinedLine = generated.writes.join("");
        const beforeNumber = joinedLine.slice(0, Math.max(0, joinedLine.search(/"n": ?[0-9]/u)));
        const readRequired = generated.cls === "warm" || (beforeNumber.match(/[A-Za-z0-9+/=_-]{16,}/gu) ?? []).some((run) => /[A-Za-z]/u.test(run) && /[0-9]/u.test(run));
        const numberBeforeRead = inDomain && numberCase && !readRequired;
        if (numberBeforeRead && stream.failure !== "unparseable-json") fail("P-I5J", "a number equal to the value before any read did not take the closed failure");
        if (numberBeforeRead && gatedCalls !== 0) fail("P-READ", "a read the input did not call for happened before the closed number case");
        if (inDomain && numberCase && readRequired && gatedCalls === 0) fail("P-READ", "the read the input calls for before the number did not happen");
        if (inDomain && !numberBeforeRead && !parses) fail("P-I5J", "a JSON line holding a key-character value no longer parses");
        if (!inDomain && !parses && stream.failure !== "unparseable-json") fail("P-I5J", "malformed JSON written without the closed failure");
        // Out of the domain (a quote, backslash or control byte in the value) the closed outcome is always allowed.
        closedExpected = numberBeforeRead || !inDomain;
      }
      // Allowed insertions (supplementary; contract r5): the output, every placeholder removed, is a subsequence of the
      // input bytes. The only bytes the masker may add are the quotes around a whole number token it replaced in JSON
      // mode, and the oracle knows from its own case grammar where those are (the generated record's "n" field).
      if (generated.cls !== "unreadable") {
        let written = out.slice(prefixLength);
        if (generated.json === true && /^[1-9][0-9]*$/u.test(generated.value)) written = written.replaceAll(`"n":"${PLACEHOLDER}"`, `"n":${PLACEHOLDER}`).replaceAll(`"n": "${PLACEHOLDER}"`, `"n": ${PLACEHOLDER}`);
        const stray = notAnInputSubsequence(written.replaceAll(PLACEHOLDER, ""), toBytes(generated.writes.join("") + generated.late.join("")));
        if (stray !== undefined) fail("P-I7", `output byte ${stray} is not an input byte in order`);
      }
      // Unrelated output written after a whole value at the end is kept (r21 review OPS-02).
      if (generated.unrelatedLate === true && !out.endsWith(toBytes(generated.late.join("")))) fail("P-I5", "unrelated output after the end was lost");
      if (entry.fixed !== undefined && entry.expect !== undefined && out !== toBytes(entry.expect)) fail("P-I5", `expected ${JSON.stringify(entry.expect)}, got ${JSON.stringify(out)}`);
      // P-I5: ordinary output passes byte for byte (readable, absent or empty store; no protected value inserted).
      if (generated.noiseOnly && generated.cls !== "unreadable" && out !== (generated.cls === "warm" ? "id run_01HF8Z5K3Q9V7N2M4X\n" : "") + toBytes(generated.writes.join("") + generated.late.join(""))) {
        fail("P-I5", "ordinary output changed");
      }
      // P-FC (contract r6, fi-security): a closed failure is never a normal PASS. A generated case may end in a failure only
      // where it was independently expected (above): unparseable-json for a number before any read, or for an
      // out-of-domain value. Any other failure (an in-domain string value, too-many-matches,
      // too-large, too-much-work, any non-JSON case) fails the property run. Outcomes are counted apart (coverage).
      const failure = (stream as { readonly failure?: string }).failure;
      if (failure !== undefined && !(closedExpected && failure === "unparseable-json")) fail("P-FC", `unexpected closed failure ${failure}`);
      tally(`outcome:${failure !== undefined ? (closedExpected ? "expected-closed-failure" : "unexpected-failure") : generated.cls === "unreadable" ? "unreadable-fail-closed-fixture" : "normal"}`);
    }
    console.log(`OMEGA_MASK_PROPERTY_COVERAGE ${JSON.stringify({ layer: "class", seed: SEED, executed: cases.length, mandatory: cases.length - CLASS_CASES, generated: CLASS_CASES, byKind: counts })}`);
    expect(failures.slice(0, 5), JSON.stringify(failures.slice(0, 5), null, 1)).toEqual([]);
  });
});

/** The cases tonight's reviews found, replayed in every run (seed 0 marks them). */
function mandatoryRegressions(): { seed: number; fixed: Case; expect?: string }[] {
  const make = (cls: ValueClass, value: string, writes: string[], late: string[] = [], expect?: string): { seed: number; fixed: Case; expect?: string } => ({ seed: 0, fixed: { cls, value, writes, late, noiseOnly: false }, ...(expect === undefined ? {} : { expect }) });
  const hexFirst = "Babc1234567890XYZ";
  const BOOKENDED = '"B04eb9eFf8DEd5BDCAf5DE69eF0"';
  const twice = (value: string): string => JSON.stringify(JSON.stringify(value).slice(1, -1)).slice(1, -1);
  const encodable = "Ab1+Cd2/Ef3=Gh4+Ij5";
  return [
    make("env", hexFirst, ["%2", `${hexFirst}\n`]),
    make("warm", hexFirst, [`%${hexFirst.slice(0, 5)}`, `${hexFirst.slice(5)}\n`]),
    make("env", hexFirst, [`abc${hexFirst.slice(0, 3)}`], [hexFirst.slice(3, 9), "", `${hexFirst.slice(9)}\n`]),
    make("env", hexFirst, [`abc${hexFirst.slice(0, 10)}`], [`${hexFirst.slice(10)} done\n`]),
    make("cold", encodable, [`key ${encodeURIComponent(encodable).slice(0, 7)}`, `${encodeURIComponent(encodable).slice(7)}\n`]),
    make("cold", encodable, [`key ${encodeURIComponent(encodable).toLowerCase().slice(0, 9)}`, `${encodeURIComponent(encodable).toLowerCase().slice(9)}\n`]),
    make("warm", 'Kl6"Mn7\\Op8"Qr9St0', [`{"k":"${JSON.stringify(JSON.stringify('Kl6"Mn7\\Op8"Qr9St0').slice(1, -1)).slice(1, -1)}"}\n`]),
    make("env", "aaaaaaaa", ["a".repeat(20_000), "\n"]),
    make("env", `A1${"B".repeat(8998)}`, [`x A1${"B".repeat(4498)}`, `${"B".repeat(4500)}\n`]),
    make("unreadable", "unused-value-0123456789", ["commit 3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8b9c0d1e2f\n"]),
    make("env", "12345678", ['{"count":', "12345678", ',"ok":true}\n']),
    // Found by this test (seed 700154, 4200298): a key's start right after another replaced copy, at the end.
    make("cold", "G933SS+27f3D4DBa9B9B0DcbB45FD8B4CDF5FD2F", [`)qu:py)k!sw%2${encodeURIComponent("G933SS+27f3D4DBa9B9B0DcbB45FD8B4CDF5FD2F")}G`], ["933SS%2B27f3D4DBa9B9B0DcbB45FD8B4", "", "CDF5FD2F5%2F%3D1<xio\n"]),
    make("cold", "M8PGXR+93CdB4/=1", [";;m!t yrj.token=M8PGXR%2b93CdB4%2f%3d1M"], ["8PGXR%2b93CdB4%2f%3d", "1):>,). g:!!ojg\n"]),
    // fi-security amendment 5: a write that briefly continues a 1-byte exempt start and diverges is ordinary text.
    make("warm", "Zq3vT8bLm2Xr7Kp1+Wn5Yc9Hd4Gf6Js0A==", ["fizZ"], ["qX!\n"], "id run_01HF8Z5K3Q9V7N2M4X\nfizZqX!\n"),
    // ...and one that keeps continuing reaches [redacted] at 4 bytes, the exposed start never growing past 3.
    make("warm", "Zq3vT8bLm2Xr7Kp1+Wn5Yc9Hd4Gf6Js0A==", ["fizZ"], ["q", "", "3vT8bLm2Xr7Kp1+Wn5Yc9Hd4Gf6Js0A== done\n"], "id run_01HF8Z5K3Q9V7N2M4X\nfizZ[redacted] done\n"),
    // Found by this test (r21 rework, seeds 65537/2024 at 20000 cases): an exempt longer start (three backslashes glued after a word)
    // with a shorter replaced start inside it; the later write continues the longer one and must not be written.
    make("warm", BOOKENDED, [`)yiuo.w${twice(BOOKENDED).slice(0, 3)}`], [`${twice(BOOKENDED).slice(3)} r\n`]),
    // Found by this test (seed 110100026): failing closed, the pending run stays bounded.
    make("unreadable", "Ea4Ze8Y5fcbdYce9", ["p", "yr>)kmrt%Ea4Ze8Y5f", "cbdYce9(q", "t,uphwpabcEa4Z", "e8Y5f"], ["", "cbdYce9p\n"])
  ];
}

// ---- [wrapper] layer -------------------------------------------------------------------------------------------------

const reads = vi.hoisted(() => ({ store: 0, read: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  // `store` counts every touch (stat or read: P-I6 zero-touch); `read` counts retrievals of the saved set only (P-READ).
  const counted = <F extends (...args: never[]) => unknown>(run: F, retrieval: boolean): F => ((...args: Parameters<F>) => {
    if (String(args[0]).endsWith("connect.json")) {
      reads.store += 1;
      if (retrieval) reads.read += 1;
    }
    return run(...args);
  }) as F;
  const readFileSync = counted(actual.readFileSync, true);
  const statSync = counted(actual.statSync, false);
  const lstatSync = counted(actual.lstatSync, false);
  const openSync = counted(actual.openSync, true);
  return { ...actual, readFileSync, statSync, lstatSync, openSync, default: { ...actual, readFileSync, statSync, lstatSync, openSync } };
});

const VARIABLES = ["HOME", "OMEGA_HOME", "OMEGA_PROFILE", "USERPROFILE", "OMEGA_PROPERTY_TEST_TOKEN"] as const;
let saved: Record<string, string | undefined> = {};
let home = "";
beforeEach(async () => {
  saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of VARIABLES) delete process.env[name];
  home = await mkdtemp(path.join(tmpdir(), "omega-mask-property-"));
  process.env.OMEGA_HOME = home;
  reads.store = 0;
});
afterEach(async () => {
  for (const name of VARIABLES) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(home, { recursive: true, force: true });
});

const wrap = (cliMain as unknown as { readonly withTypedEchoMaskedOnOutput?: <T>(args: readonly string[], run: () => Promise<T>) => Promise<T> }).withTypedEchoMaskedOnOutput;
const bytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

describe("[wrapper] property: the real stdout/stderr boundary, with the exit-hook order", () => {
  it(`P-I1..P-I3 hold through the wrapper for ${WRAPPER_CASES} seeded cases (seed ${SEED}), byte for byte`, async () => {
    expect(typeof wrap).toBe("function");
    const failures: Failure[] = [];
    // Eligible cases are generated until WRAPPER_CASES have run, under a finite attempt cap; child and unreadable cases are
    // skipped here and counted (they have their own fixtures: bench-child-output-mask.test.ts, echo-boundary-mask.test.ts).
    let executed = 0;
    let attempts = 0;
    const skipped: Record<string, number> = {};
    const byClass: Record<string, number> = {};
    for (let index = 0; executed < WRAPPER_CASES && index < WRAPPER_CASES * 4; index += 1) {
      attempts += 1;
      const seed = SEED * 100_000 + 50_000 + index;
      const random = generator(seed);
      const generated = makeCase(random);
      if (generated.cls === "child" || generated.cls === "unreadable") {
        skipped[generated.cls] = (skipped[generated.cls] ?? 0) + 1;
        continue;
      }
      executed += 1;
      byClass[generated.cls] = (byClass[generated.cls] ?? 0) + 1;
      const spellings = oracleSpellings(generated.value).map(bytes);
      if (generated.cls === "env") process.env.OMEGA_PROPERTY_TEST_TOKEN = generated.value;
      else delete process.env.OMEGA_PROPERTY_TEST_TOKEN;
      // Each case its own store (a fresh path, so the reader's identity cache cannot stand in for a read), and its own
      // counts (review R26-OPS-WRAPPER-READ-ORACLE-ACCEPTS-STALE-OR-STAT-ONLY-EVIDENCE).
      const caseHome = path.join(home, `case-${index}`);
      await mkdir(caseHome, { recursive: true });
      process.env.OMEGA_HOME = caseHome;
      reads.store = 0;
      reads.read = 0;
      await writeFile(path.join(caseHome, "connect.json"), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: generated.cls === "env" ? {} : { groq: { vendor: "groq", authMode: "apiKey", secret: generated.value } } }), { mode: 0o600 });
      const target = random() < 0.5 ? process.stdout : process.stderr;
      const savedWrites = [process.stdout.write, process.stderr.write] as const;
      const chunks: Buffer[] = [];
      const record = (mine: boolean) => ((chunk: unknown) => {
        if (mine) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array));
        return true;
      }) as typeof process.stdout.write;
      process.stdout.write = record(target === process.stdout);
      process.stderr.write = record(target === process.stderr);
      const before = new Set(process.listeners("exit"));
      const fail = (invariant: string, detail: string): void => {
        failures.push({ layer: "wrapper", invariant, seed, detail: `${detail} | cls=${generated.cls} stream=${target === process.stdout ? "stdout" : "stderr"} out=${JSON.stringify(Buffer.concat(chunks).toString("latin1").slice(-120))}` });
      };
      const known = generated.cls === "cold" ? spellings : spellings;
      try {
        await wrap!(["status"], async () => {
          if (generated.cls === "warm") {
            target.write("id run_01HF8Z5K3Q9V7N2M4X\n");
            // The required warm read, observed at the fixture's file layer (fi-security), not the masker's flag: a retrieval
            // of this case's own store, not a stat or an earlier case's read.
            if (reads.read === 0) fail("P-READ", "the warm setup read of this case's store did not happen at the wrapper");
          }
          const skip = Buffer.concat(chunks).length;
          const view = (): string => Buffer.concat(chunks).toString("latin1").slice(skip);
          for (const piece of generated.writes) {
            target.write(random() < 0.5 ? piece : Buffer.from(piece));
            checkAfter(view(), false, generated.cls === "cold" ? [] : known, generated.cls === "cold" ? known : [], fail, generated.nearMiss !== true);
          }
          // The real exit order: the process-exit hook ends both streams, then other exit handlers still write.
          for (const listener of process.listeners("exit")) if (!before.has(listener)) (listener as () => void)();
          checkAfter(view(), true, known, [], fail, generated.nearMiss !== true);
          for (const piece of generated.late) {
            target.write(piece);
            checkAfter(view(), true, known, [], fail, generated.nearMiss !== true);
          }
          // Ordinary output (near misses included) passes the real boundary byte for byte.
          if (generated.noiseOnly && view() !== bytes(generated.writes.join("") + generated.late.join(""))) fail("P-I5", "ordinary output changed at the wrapper");
        });
      } finally {
        process.stdout.write = savedWrites[0];
        process.stderr.write = savedWrites[1];
      }
      // P-FC at the wrapper: these cases run as free text with no resource cap in reach, so no masking failure (which sets
      // exit code 1) is expected; one is never counted as a normal pass.
      if (process.exitCode === 1) fail("P-FC", "a masking failure (exit code 1) in a wrapper case");
      byClass[process.exitCode === 1 ? "outcome:unexpected-failure" : "outcome:normal"] = (byClass[process.exitCode === 1 ? "outcome:unexpected-failure" : "outcome:normal"] ?? 0) + 1;
      process.exitCode = undefined;
    }
    console.log(`OMEGA_MASK_PROPERTY_COVERAGE ${JSON.stringify({ layer: "wrapper", seed: SEED, requested: WRAPPER_CASES, executed, attempts, skipped, byClass })}`);
    expect(executed, "wrapper cases executed").toBe(WRAPPER_CASES);
    expect(failures.slice(0, 5), JSON.stringify(failures.slice(0, 5), null, 1)).toEqual([]);
  });

  it("P-I6: no output, and output with no trigger and nothing held at the end, read no store; B10 through runMain reads none", async () => {
    expect(typeof wrap).toBe("function");
    await writeFile(path.join(home, "connect.json"), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: "e3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8" } } }), { mode: 0o600 });
    const savedWrites = [process.stdout.write, process.stderr.write] as const;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      reads.store = 0;
      await wrap!(["status"], async () => undefined);
      await wrap!(["status"], async () => { process.stdout.write("Proceed? [y/N] "); process.stdout.write("the quick brown fox 0123\n"); });
      expect(reads.store).toBe(0);
      const runMain = (cliMain as unknown as { readonly runMain: (args: readonly string[]) => Promise<void> }).runMain;
      await runMain(["first-run", "evidence", "--secret=OMEGA_MODEL_API_KEY"]).catch(() => undefined);
      expect(reads.store).toBe(0);
    } finally {
      process.stdout.write = savedWrites[0];
      process.stderr.write = savedWrites[1];
    }
  });
});

// fi-security on contract r2: the oracle's own end checks, tested on outputs it is handed (no masker involved).
describe("oracle self-test", () => {
  const verdicts = (out: string, final: boolean, known: readonly string[]): string[] => {
    const found: string[] = [];
    checkAfter(out, final, known, [], (invariant) => found.push(invariant));
    return found;
  };
  const QUOTED = '"Abc1234xyz"';
  it("a data-origin quote (a quote-starting value's first byte) after a placeholder at an end fails P-I3", () => {
    expect(verdicts("x [redacted]\"", true, [QUOTED])).toContain("P-I3");
  });
  it("a structural quote followed by JSON structure, and a placeholder at the end, pass", () => {
    expect(verdicts('{"a":"[redacted]"}\n', true, [QUOTED])).toEqual([]);
    expect(verdicts('{"a":[redacted]', true, [QUOTED])).toEqual([]);
  });
  it("the allowed-insertion check: a byte the masker would add (a quote, a backslash) is caught; placeholders removed, input order passes", () => {
    expect(notAnInputSubsequence('{"a":x"y}', '{"a":xy}')).toBe(6);
    expect(notAnInputSubsequence('{"a":\\x}', '{"a":x}')).toBe(5);
    expect(notAnInputSubsequence('{"a":}', '{"a":12345678}')).toBeUndefined();
  });
  it("a malformed percent sequence's letters must match in case; a valid escape's hex may differ", () => {
    expect(occurs("x Ab1%qaCdef y", "Ab1%qACdef")).toBe(false);
    expect(occurs("x Ab1%2bCdef y", "Ab1%2BCdef")).toBe(true);
  });
  it("a released 4-byte start anywhere, a full spelling, and a 4-byte start at the end fail", () => {
    expect(verdicts(`x ${QUOTED.slice(0, 4)}[redacted] y`, false, [QUOTED])).toContain("P-I2");
    expect(verdicts(`x ${QUOTED} y`, false, [QUOTED])).toContain("P-I1");
    expect(verdicts(`x ${QUOTED.slice(0, 6)}`, true, [QUOTED])).toContain("P-I2");
  });
});
