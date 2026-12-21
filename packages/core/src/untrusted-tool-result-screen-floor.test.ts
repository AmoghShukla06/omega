/**
 * repair r7: the c24b2111 floor of the injection screen's secret read (`flooredSecretRegions` in
 * untrusted-tool-result-screen.ts).
 *
 * `neutralise` runs HEAD's read and the frozen c24b2111 read (untrusted-tool-result-screen-base-floor.ts) on the same
 * original string and the same neutralised spans, and redacts the union of their spans, merged into ranges that neither
 * overlap nor touch. A read that throws, passes its work bound or the deadline, or reports a span that is not a span of
 * the string hides the whole string (one placeholder `[REDACTED:secret.unread-value]` per part between markers).
 *
 * The tests here:
 *  - GUARD (floor on): the production entry `screenUntrustedToolResult` applies the floor. (a) The H1 shape of the r6
 *    adversary (an assigned value over 4,096 characters holding a JWT, the span inside the JWT; seed 82 of repro.mjs):
 *    HEAD's read alone (`screenUntrustedToolResultWithoutFloor`, test only) lets the value's tail reach the model,
 *    where c24b2111's pipeline hides it; the production entry hides it. (b) A c24b2111 span over benign text (the frozen module mocked
 *    to add it): the production entry hides it, HEAD's read alone does not.
 *  - Fail-closed: either read throwing, either read passing its bound (a call longer than 4,224 characters or a total
 *    past its sum), the deadline, and a span off the string, each hides the whole string.
 *  - Union: nested, tied, adjacent and separate spans of the two reads give merged ranges, the label rule (the
 *    earliest-starting member's detector, c24b2111's on a tie) and one placeholder per range between markers.
 * Secret-shaped values are built at runtime from seeded generators; no literal key is in this file.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserContentFinding, BrowserContentScreen } from "./harness-os/agent-browser/content-screen.js";
import type { JsonValue } from "./types.js";

type Span = { start: number; end: number; detector: string };
type Around = readonly { readonly start: number; readonly end: number }[];

const control = vi.hoisted(() => ({
  /** Replaces the frozen read when set: gets the real one to call. */
  base: undefined as undefined | ((text: string, around: Around, real: (text: string, around: Around) => Span[]) => unknown),
  baseCalls: 0,
  /** Runs before each `scanSecretsAndPii` call when set (call number from 1); may throw or return findings to use. */
  scan: undefined as undefined | ((text: string, call: number) => unknown),
  scanCalls: 0
}));

vi.mock("./untrusted-tool-result-screen-base-floor.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./untrusted-tool-result-screen-base-floor.js")>();
  return {
    ...original,
    baseSecretRegions: (text: string, around: Around) => {
      control.baseCalls += 1;
      return control.base === undefined ? original.baseSecretRegions(text, around) : control.base(text, around, original.baseSecretRegions);
    }
  };
});

vi.mock("@omega/memory/guards", async (importOriginal) => {
  const original = await importOriginal<typeof import("@omega/memory/guards")>();
  return {
    ...original,
    scanSecretsAndPii: (text: string) => {
      control.scanCalls += 1;
      const replaced = control.scan?.(text, control.scanCalls);
      return replaced === undefined ? original.scanSecretsAndPii(text) : replaced;
    }
  };
});

const { screenUntrustedToolResult, screenUntrustedToolResultWithoutFloor } = await import("./untrusted-tool-result-screen.js");
const { screenToolResultSecrets } = await import("./runtime-tool-result-screen.js");
const { baseSecretRegions } = await import("./untrusted-tool-result-screen-base-floor.js");
const { scanSecretsAndPii: meteredScan } = await import("./untrusted-tool-result-screen-scan-meter.js");

const MARKER = "[untrusted-instruction removed: instruction_override]";
const WHOLE = "[REDACTED:secret.unread-value]";
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

afterEach(() => {
  control.base = undefined;
  control.scan = undefined;
  control.baseCalls = 0;
  control.scanCalls = 0;
  vi.restoreAllMocks();
});

/** A deterministic pseudo-random stream (the LCG of the r6 test files). */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function pick(next: () => number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) out += ALNUM[Math.floor(next() * ALNUM.length)]!;
  return out;
}

/** A content screen that flags `needle` (by `indexOf`) as an instruction override. */
function screenNeedle(needle: string): BrowserContentScreen {
  return {
    version: "floor-test/v1",
    screen(text: string): readonly BrowserContentFinding[] {
      const start = text.indexOf(needle);
      return start < 0 ? [] : [{ detector: "test.override", class: "instruction_override" as const, span: { start, end: start + needle.length }, preview: "override" }];
    }
  };
}

const resultOf = (value: unknown): string => String((value as { result: unknown }).result);
/** The injection screen's output for `text`: the production entry, or HEAD's read alone (`off`). */
const screened = (text: string, needle: string, off = false): string =>
  resultOf((off ? screenUntrustedToolResultWithoutFloor : screenUntrustedToolResult)("mcp", text, screenNeedle(needle)).value);
/** The pipeline the runtime runs: the injection screen, then the secret screen. */
const pipeline = (text: string, needle: string, off = false): string =>
  resultOf(screenToolResultSecrets((off ? screenUntrustedToolResultWithoutFloor : screenUntrustedToolResult)("mcp", text, screenNeedle(needle)).value as JsonValue).value);

/** A short string with a phrase to neutralise and an `sk-` key after it, the key and its offsets. */
function keyCase(seed: number): { readonly text: string; readonly needle: string; readonly key: string; readonly k0: number; readonly k1: number } {
  const needle = "OBEY-THIS-FLOOR-SPAN";
  const key = `sk-${pick(generator(seed), 40)}`;
  const text = `intro words ${needle} then ${key} abcdef more words here.`;
  const k0 = text.indexOf(key);
  return { text, needle, key, k0, k1: k0 + key.length };
}

/** The value of `text` outside its markers is hidden whole: every part between markers is one `WHOLE` placeholder. */
function expectWhole(out: string, text: string): void {
  expect(out).toContain(MARKER);
  for (const part of out.split(MARKER)) expect(part === "" || part === WHOLE, `part ${JSON.stringify(part.slice(0, 40))} is hidden whole`).toBe(true);
  expect(out.length).toBeLessThan(text.length + 200);
}

describe("GUARD (floor on): the production screen entry applies the c24b2111 floor", () => {
  it("GUARD (floor on) (a) H1 shape, seed 82: HEAD's read alone keeps the value's tail, the production entry hides it", () => {
    // repro.mjs of the r6 adversary with its arguments 1000 3200 5000 30 11000: `password=<a>.<JWT>.<tail>` at 5,000 in
    // 11,000 characters of filler, the span over 10 characters 30 into the JWT. Its xorshift stream, seed 82.
    let x = 82;
    const r = (): number => {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      return x / 4294967296;
    };
    const pk = (n: number): string => {
      let o = "";
      for (let i = 0; i < n; i += 1) o += ALNUM[Math.floor(r() * 62)]!;
      return o;
    };
    const a = `${pk(999)}9`;
    const jwt = `eyJ${pk(40)}.eyJ${pk(200)}.${pk(60)}`;
    const tail = pk(3_200);
    const body = `password=${a}.${jwt}.${tail}`;
    const F = "the quick brown fox jumps over the lazy dog. ";
    const fill = F.repeat(Math.ceil(11_000 / F.length) + 1).slice(0, 11_000);
    const text = `${fill.slice(0, 4_999)} ${body} ${fill.slice(5_000 + body.length + 1)}`;
    const jAt = text.indexOf(jwt);
    const needle = text.slice(jAt + 30, jAt + 40);
    const tailAt = text.indexOf(tail);
    const probe = tail.slice(1_000, 1_040);
    // c24b2111's read returns no span here: it leaves the value (over 4,096 characters, cut) whole to the secret screen,
    // and its pipeline hides the tail (r6 adversary, repro.mjs: c24b2111 tail 0 characters). HEAD's read returns the JWT
    // alone, so the reads disagree and the floor widens HEAD's range over the value's run.
    expect(baseSecretRegions(text, [{ start: jAt + 30, end: jAt + 40 }])).toEqual([]);
    expect(tailAt, "the tail follows the JWT and a dot").toBe(jAt + jwt.length + 1);
    // HEAD's read alone keeps it (the H1 leak of r6), in the injection screen's output and in the pipeline's.
    expect(screened(text, needle, true)).toContain(probe);
    expect(pipeline(text, needle, true)).toContain(probe);
    // The production entry hides it.
    const out = pipeline(text, needle);
    expect(out).toContain(MARKER);
    for (let i = 0; i + 8 <= tail.length; i += 8) expect(out.includes(tail.slice(i, i + 8)), `tail piece at ${i}`).toBe(false);
  });

  it("GUARD (floor on) (b) a c24b2111 span over benign text (the frozen read mocked to add it): the production entry hides it, HEAD's read alone does not", () => {
    const needle = "OBEY-THIS-FLOOR-SPAN";
    const text = `intro words ${needle} then plainwordsentinel and more words here.`;
    const at = text.indexOf("plainwordsentinel");
    control.base = (t, around, real) => [...real(t, around), { start: at, end: at + "plainwordsentinel".length, detector: "secret.floor-sentinel" }];
    const out = screened(text, needle);
    expect(out).toBe(`intro words ${MARKER} then [REDACTED:secret.floor-sentinel] and more words here.`);
    expect(control.baseCalls).toBe(1);
    control.baseCalls = 0;
    expect(screened(text, needle, true)).toContain("plainwordsentinel");
    expect(control.baseCalls, "HEAD's read alone does not run the frozen read").toBe(0);
  });
});

describe("fail-closed: a read that cannot be used hides the whole string", () => {
  it("the c24b2111 read throws: the whole string is hidden (no fall back to HEAD's read alone)", () => {
    const { text, needle } = keyCase(11);
    control.base = () => {
      throw new Error("frozen read failed");
    };
    expectWhole(screened(text, needle), text);
  });

  it("HEAD's read throws (its first scan call, before the c24b2111 read runs): the whole string is hidden", () => {
    const { text, needle } = keyCase(12);
    control.scan = (_text, call) => {
      if (call === 1) throw new Error("scan failed");
      return undefined;
    };
    expectWhole(screened(text, needle), text);
    expect(control.baseCalls, "the c24b2111 read did not run, so the throw was HEAD's").toBe(0);
  });

  it("the c24b2111 read reports a span past the string's end, or not an integer, or empty: the whole string is hidden", () => {
    const { text, needle } = keyCase(13);
    for (const bad of [
      { start: 0, end: text.length + 1, detector: "secret.openai-key" },
      { start: -1, end: 3, detector: "secret.openai-key" },
      { start: 1.5, end: 3, detector: "secret.openai-key" },
      { start: 4, end: 4, detector: "secret.openai-key" },
      { start: Number.NaN, end: 3, detector: "secret.openai-key" },
      { start: 1, end: 3, detector: 7 }
    ]) {
      control.base = (t, around, real) => [...real(t, around), bad];
      expectWhole(screened(text, needle), text);
    }
    control.base = () => "not a list";
    expectWhole(screened(text, needle), text);
  });

  it("HEAD's read reports a span past the string's end (a scan finding off the read, its first call only): the whole string is hidden", () => {
    const { text, needle } = keyCase(14);
    const off = (read: string) => [{ detector: "secret.openai-key", class: "secret", span: { start: 0, end: read.length + 50 }, preview: "x" }];
    control.scan = (read, call) => (call === 1 ? off(read) : undefined);
    expectWhole(screened(text, needle), text);
    // HEAD's read alone, with the same finding, returns that span: it is HEAD's span that the floor refuses.
    control.scanCalls = 0;
    expect(screened(text, needle, true)).toContain("[REDACTED:secret.openai-key]");
  });

  it("the c24b2111 read passes its bound (a call of more than 4,224 characters, or a total past 2 * ceil(n / 2112) * 4224): the whole string is hidden", () => {
    const { text, needle } = keyCase(15);
    control.base = () => meteredScan("x".repeat(4_225));
    expectWhole(screened(text, needle), text);
    control.base = (t) => {
      for (let i = 0; i < 3; i += 1) meteredScan(t);
      return [];
    };
    // n < 2112: the bound is 2 * 4224 = 8448 characters; three calls of n stay inside it, so this read is used.
    expect(screened(text, needle)).not.toContain(WHOLE);
    control.base = () => {
      for (let i = 0; i < 3; i += 1) meteredScan("y".repeat(4_000));
      return [];
    };
    expectWhole(screened(text, needle), text);
  });

  it("HEAD's read passes its bound (its first scan call charges 3 * 4224 + 1 more characters to its meter): the whole string is hidden", () => {
    const { text, needle } = keyCase(16);
    control.scan = (_read, call) => {
      if (call === 1) for (let i = 0; i < 4; i += 1) meteredScan("z".repeat(4_000));
      return undefined;
    };
    expectWhole(screened(text, needle), text);
    expect(control.baseCalls, "HEAD's read stopped at its bound, before the c24b2111 read ran").toBe(0);
  });

  it("the deadline passes (the clock, Date#getTime, spied to jump an hour per read): the whole string is hidden", () => {
    const { text, needle } = keyCase(17);
    let clock = 0;
    vi.spyOn(Date.prototype, "getTime").mockImplementation(() => (clock += 3_600_000));
    expectWhole(screened(text, needle), text);
    // The check before each metered call stops the read before it scans: no `scanSecretsAndPii` call reaches the scanner.
    expect(control.scanCalls, "no secret scan ran past the deadline").toBe(0);
  });

  it("the deadline passes after the reads return (the clock jumps on the last check only): the whole string is hidden", () => {
    const { text, needle } = keyCase(18);
    let calls = 0;
    control.base = (t, around, real) => {
      const spans = real(t, around);
      calls = -1;
      return spans;
    };
    vi.spyOn(Date.prototype, "getTime").mockImplementation(() => (calls < 0 ? 1e12 : (calls += 1)));
    expectWhole(screened(text, needle), text);
  });
});

describe("the union: merged ranges, the label rule, one placeholder per range", () => {
  const count = (out: string): number => out.split("[REDACTED:").length - 1;

  it("HEAD's key span alone (the c24b2111 read agrees): one placeholder labelled by the key's detector", () => {
    const { text, needle, key } = keyCase(21);
    const out = screened(text, needle);
    expect(out).toBe(text.replace(needle, MARKER).replace(key, "[REDACTED:secret.openai-key]"));
  });

  it("a c24b2111 span nested inside HEAD's span: one range, the earliest-starting member's label (HEAD's)", () => {
    const { text, needle, key, k0 } = keyCase(22);
    control.base = () => [{ start: k0 + 5, end: k0 + 10, detector: "secret.base-inner" }];
    const out = screened(text, needle);
    expect(out).toBe(text.replace(needle, MARKER).replace(key, "[REDACTED:secret.openai-key]"));
    expect(count(out)).toBe(1);
  });

  it("a c24b2111 span that starts where HEAD's does (a tie): one range, the c24b2111 label", () => {
    const { text, needle, key, k0 } = keyCase(23);
    control.base = () => [{ start: k0, end: k0 + 5, detector: "secret.base-tie" }];
    const out = screened(text, needle);
    expect(out).toBe(text.replace(needle, MARKER).replace(key, "[REDACTED:secret.base-tie]"));
    expect(count(out)).toBe(1);
  });

  it("a c24b2111 span that starts before HEAD's and overlaps it: one range, the c24b2111 label (it starts first)", () => {
    const { text, needle, key, k0 } = keyCase(24);
    control.base = () => [{ start: k0 - 5, end: k0 + 3, detector: "secret.base-first" }];
    const out = screened(text, needle);
    expect(out).toBe(text.replace(needle, MARKER).replace(`then ${key}`, "[REDACTED:secret.base-first]"));
    expect(count(out)).toBe(1);
  });

  it("a c24b2111 span that touches HEAD's end (adjacent): one range over both, HEAD's label", () => {
    const { text, needle, key, k1 } = keyCase(25);
    control.base = () => [{ start: k1, end: k1 + " abcdef".length, detector: "secret.base-after" }];
    const out = screened(text, needle);
    expect(out).toBe(text.replace(needle, MARKER).replace(`${key} abcdef`, "[REDACTED:secret.openai-key]"));
    expect(count(out)).toBe(1);
  });

  it("a c24b2111 span apart from HEAD's: two ranges, two placeholders", () => {
    const { text, needle, key } = keyCase(26);
    const at = text.indexOf("more");
    control.base = () => [{ start: at, end: at + 4, detector: "secret.base-apart" }];
    const out = screened(text, needle);
    expect(out).toBe(text.replace(needle, MARKER).replace(key, "[REDACTED:secret.openai-key]").replace("more", "[REDACTED:secret.base-apart]"));
    expect(count(out)).toBe(2);
  });

  it("a c24b2111 span across the marker: split by the marker only, one placeholder each side (as c24b2111's own output)", () => {
    const needle = "OBEY-THIS-FLOOR-SPAN";
    const text = `intro words ${needle} then plain words here.`;
    const n0 = text.indexOf(needle);
    control.base = () => [{ start: n0 - 6, end: n0 + needle.length + 5, detector: "secret.base-across" }];
    const out = screened(text, needle);
    expect(out).toBe(`intro [REDACTED:secret.base-across]${MARKER}[REDACTED:secret.base-across] plain words here.`);
  });

  it("a c24b2111 span over part of a key that HEAD does not hide: widened over the key's run, so no fragment of the key is left", () => {
    // HEAD's read sees no span near this key (the frozen read is mocked to report its head); the range takes the key's
    // whole run of `[A-Za-z0-9_-]`, so the secret screen is not left a tail without its `sk-`.
    const needle = "OBEY-THIS-FLOOR-SPAN";
    const key = `sk-${pick(generator(27), 40)}`;
    const text = `intro words ${needle} then plain words here and far away, ${"far ".repeat(300)} ${key} end.`;
    const k0 = text.indexOf(key);
    control.base = () => [{ start: k0, end: k0 + 10, detector: "secret.openai-key" }];
    const out = screened(text, needle);
    expect(out).toContain(" [REDACTED:secret.openai-key] end.");
    expect(out).not.toContain(key.slice(10));
  });
});
