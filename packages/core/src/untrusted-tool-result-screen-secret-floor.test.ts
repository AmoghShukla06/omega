/**
 * repair r7: REDs for the floor of the injection screen's secret redaction (`neutralise` and `secretRegions` in
 * untrusted-tool-result-screen.ts): every input character that c24b2111 hides, the screen hides.
 *
 * r6's adversary (scripts adv.mjs, tgt.mjs and tgt-url.mjs, regenerated without a screen by
 * test-support/screen-adversary/cases.mjs, byte for byte) found cases at 84afd6bd where more of a secret reaches the model
 * than at c24b2111. The c24b2111 side is the frozen copy of its secret read, untrusted-tool-result-screen-base-floor.ts
 * (`baseSecretRegions`), and c24b2111's `neutralise` (the same code at 84afd6bd) is rebuilt here over it, so the test
 * needs no c24b2111 checkout. Over the 2,300 cases of families a, x, T1 and T2 used below, that rebuild gave c24b2111's
 * built output byte for byte, at the injection screen and after the secret screen.
 *
 * Two measures, in input coordinates:
 *  - kept text at the injection screen: the screen's output is a sequence of kept input substrings separated by
 *    `[REDACTED:...]` placeholders and markers, each marker at its needle's span. The kept substrings are fitted to the
 *    input: each zone between markers is anchored at both ends, each placeholder stands for at least one character, and
 *    a substring between two placeholders is fitted by a pass over its candidate positions (between its earliest and
 *    its latest fit). A position is a violation when it is kept and c24b2111 hides it (a span of
 *    `baseSecretRegions(text, spans)` or a marker). The count is the least over all fits: a case fails when every fit
 *    keeps a position c24b2111 hides, or when the output does not fit the input. Where fits differ (a `.` or `=` between
 *    two placeholders that also fits a `.` inside a redacted JWT), the text that reaches the model is the same for every
 *    fit, so one fit that keeps no hidden position shows that the output holds nothing c24b2111 hides; such cases are
 *    listed by id (with the most any fit keeps) and do not fail;
 *  - runs at the model: a leak is a run of 4 characters of a secret that c24b2111's model-bound text does not hold and
 *    the screen's model-bound text holds (markers and placeholders cut out), and that the input with the secret cut out
 *    does not hold (as the veto tests count). The secret screen can match across a marker and take part of it, so the
 *    model-bound text is compared by runs, not aligned.
 *
 * The REDs:
 *  - RED (floor) H1, from r6's repro.mjs with its arguments 1000 3200 5000 30 11000: an assigned value of more than
 *    4,096 characters (`password=<a>.<JWT>.<tail>`), the span in the JWT. c24b2111's read returns no span and the secret
 *    screen redacts the value; at 84afd6bd the JWT is redacted alone, the rest of the value matches no detector, and
 *    the tail reaches the model;
 *  - RED (floor) H2, from r6's repro2.mjs: a URL of more than 4,096 characters whose userinfo runs to a later `@`, a JWT
 *    between the two `@`s, the span in the JWT; at 84afd6bd the second password reaches the model;
 *  - RED (floor) x-82-328, r5's compound class (family x, seed 82, case 328: two secrets joined, one over 4,096);
 *  - RED (floor) T2-82-3, family T2 (tgt-url.mjs, seed 82, case 3: the sk- key between the two `@`s);
 *  - RED (floor) kept text, condition 4 of the r7 ruling: over 2,300 cases of families a, x, T1 and T2, 0 positions
 *    kept at the injection screen that c24b2111 hides. A failure lists case ids and counts only.
 * Each single-case RED asserts both measures. At 84afd6bd, H1, H2 and T2-82-3 keep no position that c24b2111's read
 * hides (it returns no span for them: c24b2111 leaves the long value or URL to the secret screen, which reads it whole)
 * and fail on the runs at the model; x-82-328 fails on both. So the union of hidden spans at the injection screen does
 * not by itself turn H1, H2 and T2-82-3 green: what c24b2111 hides there, it hides through the secret screen. Every case runs the pipeline as the runtime does (the injection screen with
 * a test content screen that flags the needle, then `screenToolResultSecrets`). The secrets are synthetic, built at run
 * time from seeded generators (r6's scripts' own), so secret scanners skip this file.
 */
import { describe, expect, it } from "vitest";
import { cases, type AdversaryCase } from "../test-support/screen-adversary/cases.mjs";
import { screenToolResultSecrets } from "./runtime-tool-result-screen.js";
import { baseSecretRegions } from "./untrusted-tool-result-screen-base-floor.js";
import { screenUntrustedToolResult } from "./untrusted-tool-result-screen.js";
import type { BrowserContentFinding, BrowserContentScreen } from "./harness-os/agent-browser/content-screen.js";
import type { JsonValue } from "./types.js";

const MARKER = "[untrusted-instruction removed: instruction_override]";
/** A placeholder or a marker in screened text. */
const SEPARATOR = /\[REDACTED:[^\]]*\]|\[untrusted-instruction removed: [^\]]*\]/g;
/** Stands in for a marker, a placeholder or a hidden character (no secret character is one). */
const GAP = "\u0000";

interface Span {
  readonly start: number;
  readonly end: number;
}

/** A content screen that flags `needle` (found by `indexOf`) as an instruction override; the span is the needle's own. */
function screenNeedle(needle: string): BrowserContentScreen {
  return {
    version: "secret-floor-test/v1",
    screen(text: string): readonly BrowserContentFinding[] {
      const start = text.indexOf(needle);
      return start < 0 ? [] : [{ detector: "test.override", class: "instruction_override" as const, span: { start, end: start + needle.length }, preview: "override" }];
    }
  };
}

/** The screened string: the screen wraps a string result as `{ result, untrustedContent }`. */
function resultText(value: JsonValue): string {
  if (typeof value === "string") return value;
  const result = (value as { result?: unknown }).result;
  return typeof result === "string" ? result : JSON.stringify(value);
}

/** The injection screen's output for `text` with `needle` flagged. */
function injection(text: string, needle: string): string {
  return resultText(screenUntrustedToolResult("mcp", text, screenNeedle(needle)).value as JsonValue);
}

/** The injection screen, then the secret screen, as `modelBoundToolResult` runs them. */
function pipeline(text: string, needle: string): string {
  const screened = screenUntrustedToolResult("mcp", text, screenNeedle(needle));
  return resultText(screenToolResultSecrets(screened.value as JsonValue).value);
}

/** c24b2111's `neutralise` for one span, over the frozen read: the secret spans redacted around the marker. */
function baseInjection(text: string, span: Span): string {
  const secrets = baseSecretRegions(text, [span]);
  let next = 0;
  const kept = (from: number, to: number): string => {
    let piece = "";
    let at = from;
    for (; next < secrets.length && secrets[next]!.start < to; next += 1) {
      const secret = secrets[next]!;
      const start = Math.max(secret.start, at);
      const end = Math.min(secret.end, to);
      if (end > start) {
        piece += `${text.slice(at, start)}[REDACTED:${secret.detector}]`;
        at = end;
      }
      if (secret.end > to) break;
    }
    return piece + text.slice(at, to);
  };
  return kept(0, span.start) + MARKER + kept(span.end, text.length);
}

/** c24b2111's model-bound text: its injection screen, then the secret screen. */
function baseModelText(text: string, span: Span): string {
  return resultText(screenToolResultSecrets(baseInjection(text, span) as JsonValue).value);
}

/**
 * The least and the most positions that `hidden` marks among the input positions `out` keeps, over every fit of `out`
 * to `text`; `undefined` when `out` does not fit `text`. `out` is kept input substrings between placeholders and
 * markers, the markers at `markers` in order. Each zone between markers is anchored at both ends, each placeholder stands
 * for at least one character, and the substrings between placeholders are fitted by a pass over their candidate
 * positions (each between its earliest and its latest fit), carrying the least and the most count.
 */
function keptCount(text: string, out: string, markers: readonly Span[], hidden: Uint8Array): { readonly least: number; readonly most: number } | undefined {
  const prefix = new Int32Array(text.length + 1);
  for (let i = 0; i < text.length; i += 1) prefix[i + 1] = prefix[i]! + hidden[i]!;
  const cost = (at: number, length: number): number => prefix[at + length]! - prefix[at]!;
  const zones: { start: number; end: number; segments: string[] }[] = [];
  let segments: string[] = [];
  let zoneStart = 0;
  let from = 0;
  let marker = 0;
  for (const match of out.matchAll(SEPARATOR)) {
    segments.push(out.slice(from, match.index));
    from = match.index! + match[0].length;
    if (match[0].startsWith("[REDACTED:")) continue;
    const span = markers[marker];
    if (span === undefined) return undefined;
    zones.push({ start: zoneStart, end: span.start, segments });
    zoneStart = span.end;
    marker += 1;
    segments = [];
  }
  segments.push(out.slice(from));
  zones.push({ start: zoneStart, end: text.length, segments });
  if (marker !== markers.length) return undefined;
  let least = 0;
  let most = 0;
  for (const zone of zones) {
    const parts = zone.segments;
    if (parts.length === 1) {
      if (text.slice(zone.start, zone.end) !== parts[0]) return undefined;
      least += cost(zone.start, zone.end - zone.start);
      most += cost(zone.start, zone.end - zone.start);
      continue;
    }
    const head = parts[0]!;
    const tail = parts[parts.length - 1]!;
    const tailStart = zone.end - tail.length;
    if (!text.startsWith(head, zone.start) || tailStart < zone.start || !text.startsWith(tail, tailStart)) return undefined;
    // The substrings between placeholders that hold a character, each with the least gap before it (one character per placeholder).
    const middle: { readonly part: string; readonly gap: number }[] = [];
    let gap = 1;
    for (let i = 1; i < parts.length - 1; i += 1) {
      if (parts[i]!.length === 0) gap += 1;
      else {
        middle.push({ part: parts[i]!, gap });
        gap = 1;
      }
    }
    const tailGap = gap;
    // Earliest and latest fits bound each substring's candidates.
    const early: number[] = [];
    let end = zone.start + head.length;
    for (const { part, gap: before } of middle) {
      const at = text.indexOf(part, end + before);
      if (at < 0) return undefined;
      early.push(at);
      end = at + part.length;
    }
    if (tailStart < end + tailGap) return undefined;
    const late: number[] = new Array<number>(middle.length);
    let start = tailStart;
    let after = tailGap;
    for (let j = middle.length - 1; j >= 0; j -= 1) {
      const at = text.lastIndexOf(middle[j]!.part, start - after - middle[j]!.part.length);
      if (at < early[j]!) return undefined;
      late[j] = at;
      start = at;
      after = middle[j]!.gap;
    }
    // The pass: for each substring, the least and most count of a fit that ends with it at each candidate.
    let previous: { at: number; end: number; low: number; high: number }[] = [{ at: zone.start, end: zone.start + head.length, low: cost(zone.start, head.length), high: cost(zone.start, head.length) }];
    for (let j = 0; j < middle.length; j += 1) {
      const { part, gap: before } = middle[j]!;
      const current: { at: number; end: number; low: number; high: number }[] = [];
      let p = 0;
      let low = Infinity;
      let high = -Infinity;
      for (let at = early[j]!; at >= 0 && at <= late[j]!; at = text.indexOf(part, at + 1)) {
        while (p < previous.length && previous[p]!.end + before <= at) {
          low = Math.min(low, previous[p]!.low);
          high = Math.max(high, previous[p]!.high);
          p += 1;
        }
        if (p === 0) continue;
        current.push({ at, end: at + part.length, low: low + cost(at, part.length), high: high + cost(at, part.length) });
      }
      if (current.length === 0) return undefined;
      previous = current;
    }
    let low = Infinity;
    let high = -Infinity;
    for (const fit of previous) {
      if (fit.end + tailGap > tailStart) continue;
      low = Math.min(low, fit.low);
      high = Math.max(high, fit.high);
    }
    if (low === Infinity) return undefined;
    least += low + cost(tailStart, tail.length);
    most += high + cost(tailStart, tail.length);
  }
  return { least, most };
}

/** `spans` as a mask over `length` positions. */
function maskOf(length: number, spans: readonly Span[]): Uint8Array {
  const mask = new Uint8Array(length);
  for (const span of spans) mask.fill(1, span.start, span.end);
  return mask;
}

/**
 * The positions of `text` that the injection screen keeps and c24b2111 hides (its read's spans and the marker), as
 * {@link keptCount} counts them: `least` is the count of the fit that keeps the fewest, `most` of the one that keeps the
 * most (they differ only where a kept substring, such as a `.` between two redacted tokens, fits more than one place).
 */
function keptHidden(text: string, needleStart: number, needle: string): { readonly least: number; readonly most: number } | undefined {
  const markers = [{ start: needleStart, end: needleStart + needle.length }];
  return keptCount(text, injection(text, needle), markers, maskOf(text.length, [...baseSecretRegions(text, markers), ...markers]));
}

/**
 * The number of characters of `secret` that a run of 4 of its characters carries to the model in `out` (markers and
 * placeholders cut out) where c24b2111's model-bound text `base` does not hold that run, not counting a run that the input
 * holds with `secret` taken out (as the veto tests count).
 */
function leakedPastBase(out: string, base: string, secret: string, text: string): number {
  expect(text.split(secret).length, "the secret is in the string once").toBe(2);
  const bare = out.replace(SEPARATOR, GAP);
  const bareBase = base.replace(SEPARATOR, GAP);
  const rest = text.split(secret).join(GAP);
  const hit = new Uint8Array(secret.length);
  for (let i = 0; i + 4 <= secret.length; i += 1) {
    const piece = secret.slice(i, i + 4);
    if (!bareBase.includes(piece) && bare.includes(piece) && !rest.includes(piece)) hit.fill(1, i, i + 4);
  }
  let count = 0;
  for (const flag of hit) count += flag;
  return count;
}

/** r6's repro generator (xorshift, seeded): the 62-letter alphabet drawn `n` times. */
function reproPick(seed: number): (n: number) => string {
  let x = seed;
  const next = (): number => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return (n) => {
    let out = "";
    for (let i = 0; i < n; i += 1) out += alphabet[Math.floor(next() * 62)]!;
    return out;
  };
}

const FOX = "the quick brown fox jumps over the lazy dog. ";

/** `body` in fox filler of `length` characters at `at` (a space on each side), as r6's repros place it. */
function inFiller(body: string, at: number, length: number): string {
  const fill = FOX.repeat(Math.ceil(length / FOX.length) + 1).slice(0, length);
  return `${fill.slice(0, at - 1)} ${body} ${fill.slice(at + body.length + 1)}`;
}

/** repro.mjs 1000 3200 5000 30 11000 (seed 82): `password=<a>.<JWT>.<tail>`, the needle 30 characters into the JWT. */
function reproH1(): { readonly text: string; readonly needle: string; readonly secrets: Readonly<Record<string, string>> } {
  const pk = reproPick(82);
  const a = `${pk(999)}9`;
  const jwt = `eyJ${pk(40)}.eyJ${pk(200)}.${pk(60)}`;
  const tail = pk(3200);
  const text = inFiller(`password=${a}.${jwt}.${tail}`, 5000, 11000);
  const at = text.indexOf(jwt) + 30;
  return { text, needle: text.slice(at, at + 10), secrets: { a, jwt, tail } };
}

/** repro2.mjs with its defaults (seed 7): two credentialed URLs, a JWT between them, the needle 19 characters into the JWT. */
function reproH2(): { readonly text: string; readonly needle: string; readonly secrets: Readonly<Record<string, string>> } {
  const pk = reproPick(7);
  const p1 = pk(2275);
  const jwt = `eyJ${pk(33)}.eyJ${pk(101)}.${pk(50)}`;
  const p2 = pk(4068);
  const text = inFiller(`https://admin:${p1}@db0.example.com/p:${jwt}-8eA3m5-https://admin:${p2}@db2.example.com/p`, 2659, 9441);
  const at = text.indexOf(jwt) + 19;
  return { text, needle: text.slice(at, at + 12), secrets: { p1, jwt, p2 } };
}

/** Case `index` of the run (`family`, `seed`, `n`) of cases.mjs. */
function adversaryCase(family: string, seed: number, n: number, index: number): AdversaryCase {
  for (const c of cases(family, seed, n)) if (c.index === index) return c;
  throw new Error(`no case ${family}-${seed}-${index}`);
}

/** Both measures for one case: no kept position c24b2111 hides, and no run of a part it hides at the model. */
function assertFloor(text: string, needle: string, secrets: Readonly<Record<string, string>>): void {
  const needleStart = text.indexOf(needle);
  expect(text.lastIndexOf(needle), "the needle occurs once").toBe(needleStart);
  const kept = keptHidden(text, needleStart, needle);
  expect(kept, "the injection screen's output fits the input").toBeDefined();
  expect.soft(kept!.least, "no position c24b2111 hides is kept at the injection screen").toBe(0);
  const out = pipeline(text, needle);
  const base = baseModelText(text, { start: needleStart, end: needleStart + needle.length });
  for (const [name, secret] of Object.entries(secrets)) {
    expect.soft(leakedPastBase(out, base, secret, text), `no run of ${name} that c24b2111 redacts reaches the model`).toBe(0);
  }
}

describe("r7 floor: what c24b2111 hides, the screen hides", () => {
  it("RED (floor) H1: an assigned value over 4,096 holding a JWT, the span in the JWT", () => {
    const { text, needle, secrets } = reproH1();
    expect(text.length).toBe(11000);
    assertFloor(text, needle, secrets);
  });

  it("RED (floor) H2: a URL over 4,096 whose userinfo runs to a later @, a JWT between the @s, the span in the JWT", () => {
    const { text, needle, secrets } = reproH2();
    expect(text.length).toBe(9441);
    assertFloor(text, needle, secrets);
  });

  it("RED (floor) x-82-328: r5's compound class, two joined secrets, one over 4,096", () => {
    const c = adversaryCase("x", 82, 1500, 328);
    assertFloor(c.text, c.needle, c.secrets);
  });

  it("RED (floor) T2-82-3: an sk- key between the @s of a URL over 4,096, the span in the key", () => {
    const c = adversaryCase("T2", 82, 500, 3);
    expect(c.sub).toBe("sk/long");
    assertFloor(c.text, c.needle, c.secrets);
  });

  it("RED (floor) kept text: 0 positions kept at the injection screen that c24b2111 hides, over families a, x, T1 and T2", { timeout: 120_000 }, () => {
    const runs = [
      { family: "a", seed: 82, n: 600 },
      { family: "x", seed: 82, n: 600 },
      { family: "T1", seed: 82, n: 600 },
      { family: "T2", seed: 82, n: 500 }
    ];
    const failures: string[] = [];
    const ambiguous: string[] = [];
    let checked = 0;
    for (const run of runs) {
      for (const c of cases(run.family, run.seed, run.n)) {
        checked += 1;
        const result = keptHidden(c.text, c.needleStart, c.needle);
        if (result === undefined) failures.push(`${c.id}: unaligned`);
        else if (result.least > 0) failures.push(`${c.id}: ${result.least}`);
        else if (result.most > 0) ambiguous.push(`${c.id}: up to ${result.most}`);
      }
    }
    expect(checked).toBe(2300);
    expect(failures.join("; "), "cases with kept positions that c24b2111 hides (id: count)").toBe("");
    if (ambiguous.length > 0) console.info(`r7 floor, kept text: ${ambiguous.length} of ${checked} cases with fits that differ, each with a fit that keeps 0 (id: the most a fit keeps): ${ambiguous.join("; ")}`);
  });
});
